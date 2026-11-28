import { workersRefusal, type RawSocket } from 'edgeport/core';

/** what wasm_net_next hands the kernel's relay thread for an outbound stream (kernel patch 0047) */
const DATA = 2;
const SHUT = 3;
const OUT_UP = 6;
const OUT_FAIL = 7;
const RESET = 8;
/** wasm_net_lend answers the count with this bit set when it copied the bytes, so the buffer is the kernel's again */
const COPIED = 0x4000_0000;
/** what wasm_net_end tells the host: the guest's end is done, or the stream is gone; up says the guest's socket is paired */
const FIN = 0;
const ABORTED = 1;
const HOLD = 2;
const RELEASE = 3;
const UP = 4;

/** the kernel picks an outbound stream's id from here up, so no id collides with an ingress stream's */
export const OUTBOUND_ID = 0x1000_0000;

/** the errnos a failed connect reaches the guest as */
const ECONNRESET = 104;
const ETIMEDOUT = 110;
const ECONNREFUSED = 111;
const ENETUNREACH = 101;
const EHOSTUNREACH = 113;
const CODES: Record<string, number> = {
	ECONNREFUSED,
	ECONNRESET,
	ETIMEDOUT,
	ENETUNREACH,
	EHOSTUNREACH
};

/** subrequests one event may make on the Free plan, shared by fetch, connect and ASSETS.fetch */
export const SUBREQUEST_LIMIT = 50;
/** what one read of the peer takes */
const READ_CHUNK = 16_384;
/** what the peer may have queued toward the guest before the host stops reading it */
export const PEER_BUFFER = 65_536;
/** what the guest may have queued toward the peer before it is told to wait */
export const GUEST_BUFFER = 65_536;
/** guest bytes held for the next flush at most, so a stream that only writes still delivers */
export const COALESCE_MAX = 16_384;

/** opens a stream to a destination the policy allowed; edgeport's connectRaw on a Worker */
export type OutboundFactory = (host: string, port: number) => Promise<RawSocket>;

export interface OutboundOptions {
	/** without one every connect is refused */
	factory?: OutboundFactory;
	/** CIDRs that lift the private and link-local refusals; loopback, Cloudflare and port 25 stay refused */
	allow?: string[];
	/** connects per event, 50 by default */
	limit?: number;
	/** milliseconds the factory has to open a stream, 30,000 by default */
	connectTimeoutMs?: number;
	/** every refusal and every failed connect, with its reason */
	log?: (line: string) => void;
}

export interface OutboundStats {
	connects: number;
	refused: number;
	bytesToPeer: number;
	bytesToGuest: number;
	/** calls of the socket's write, which the coalescing keeps below the guest's write count */
	socketWrites: number;
}

type Phase = 'connecting' | 'failed' | 'ready' | 'paired' | 'open';

interface Cidr {
	base: number;
	mask: number;
}

function parseCidr(text: string): Cidr {
	const [addr = '', bits = '32'] = text.split('/');
	const parts = addr.split('.').map(Number);
	const n = Number(bits);
	if (parts.length !== 4 || parts.some((p) => !(p >= 0 && p <= 255)) || !(n >= 0 && n <= 32))
		throw new Error(`not an IPv4 CIDR: ${text}`);
	const base = parts.reduce((a, p) => ((a << 8) | p) >>> 0, 0);
	const mask = n === 0 ? 0 : (0xffff_ffff << (32 - n)) >>> 0;
	return { base: (base & mask) >>> 0, mask };
}

/** the errno a failed connect reaches the guest as; a failure with no code of its own is a refusal */
export function errnoOf(error: unknown): number {
	const e = error as { code?: unknown; name?: unknown; cause?: { code?: unknown } } | null;
	for (const code of [e?.code, e?.cause?.code])
		if (typeof code === 'string' && code in CODES) return CODES[code]!;
	return e?.name === 'TimeoutError' ? ETIMEDOUT : ECONNREFUSED;
}

class Conn {
	phase: Phase = 'connecting';
	socket: RawSocket | null = null;
	errno = 0;
	/** a reset the guest is owed: the peer reset, a write failed, or a checkpoint asked for one */
	resetting = false;
	dead = false;
	held = false;
	/** the guest sent its end */
	guestEnded = false;
	/** the guest's end is on the socket */
	closedWrite = false;
	peerEnded = false;
	peerError: unknown = null;
	shutSent = false;
	/** a lend found no room: the host raises the interrupt once a write makes some */
	starved = false;
	readonly chunks: Uint8Array[] = [];
	queued = 0;
	readonly pending: Uint8Array[] = [];
	pendingBytes = 0;
	writing = false;
	flushing = false;
	private room: (() => void) | null = null;

	readonly id: number;
	readonly host: string;
	readonly port: number;
	private readonly table: Outbound;

	constructor(id: number, host: string, port: number, table: Outbound) {
		this.id = id;
		this.host = host;
		this.port = port;
		this.table = table;
	}

	/** the factory's stream arrived; the guest's socket may connect now */
	opened(socket: RawSocket) {
		if (this.dead || this.phase !== 'connecting') {
			void socket.abort().catch(() => {});
			return;
		}
		this.socket = socket;
		this.phase = 'ready';
		void this.pump(socket);
		this.table.wake();
	}

	failed(errno: number) {
		if (this.dead || this.phase !== 'connecting') return;
		this.phase = 'failed';
		this.errno = errno;
		this.table.wake();
	}

	/** reads the peer while the guest has room for what it sends */
	private async pump(socket: RawSocket) {
		while (!this.dead) {
			if (this.queued >= PEER_BUFFER) {
				await new Promise<void>((resolve) => (this.room = resolve));
				continue;
			}
			let chunk: Uint8Array | null;
			try {
				chunk = await socket.readSome(READ_CHUNK);
			} catch (error) {
				this.peerError = error;
				this.table.wake();
				return;
			}
			if (this.dead) return;
			if (chunk === null) {
				this.peerEnded = true;
				this.table.wake();
				return;
			}
			this.chunks.push(chunk);
			this.queued += chunk.length;
			this.table.wake();
		}
	}

	/** the guest took bytes: the pump may read more */
	drained() {
		const resume = this.room;
		this.room = null;
		resume?.();
	}

	/** the guest's bytes, held until the relay's pass is over, go to the peer in one write */
	schedule() {
		if (this.flushing) return;
		this.flushing = true;
		queueMicrotask(() => {
			this.flushing = false;
			this.flush();
		});
	}

	flush() {
		const socket = this.socket;
		if (!socket || this.dead || this.writing) return;
		if (!this.pendingBytes) {
			this.finishWrite(socket);
			return;
		}
		const data = new Uint8Array(this.pendingBytes);
		let at = 0;
		for (const part of this.pending.splice(0)) {
			data.set(part, at);
			at += part.length;
		}
		this.pendingBytes = 0;
		this.writing = true;
		this.table.stats.socketWrites++;
		this.table.stats.bytesToPeer += data.length;
		socket.write(data).then(
			() => {
				this.writing = false;
				if (this.starved && this.pendingBytes < GUEST_BUFFER / 2) {
					this.starved = false;
					this.table.wake();
				}
				this.flush();
			},
			(error) => {
				this.writing = false;
				this.peerError = error;
				this.resetting = true;
				this.table.wake();
			}
		);
	}

	/** the guest's end goes to the peer once every byte before it has */
	private finishWrite(socket: RawSocket) {
		if (!this.guestEnded || this.closedWrite) return;
		this.closedWrite = true;
		void socket.closeWrite().catch(() => {});
		this.table.settle(this);
	}

	/** nothing more flows to or from the peer and its socket is dropped */
	abortSocket() {
		this.chunks.length = 0;
		this.pending.length = 0;
		this.queued = this.pendingBytes = 0;
		this.drained();
		const socket = this.socket;
		this.socket = null;
		void socket?.abort().catch(() => {});
	}

	/** the stream is over: the guest reset it, or the kernel was told of its end */
	kill() {
		this.dead = true;
		this.abortSocket();
	}

	/** what the kernel is owed on this stream, if it may take it now */
	ready(): boolean {
		if (this.phase === 'failed' || this.phase === 'ready') return true;
		// connecting: the factory has not answered; paired: the kernel has not accepted the guest's socket
		if (this.phase !== 'open') return false;
		if (this.resetting) return true;
		if (this.peerError !== null && !this.chunks.length) return true;
		if (this.chunks.length && !this.held) return true;
		return this.peerEnded && !this.chunks.length && !this.shutSent;
	}
}

/**
 * The host's end of the kernel's outbound connects (kernel patch 0047): a program's connect to an
 * address outside the machine asks `connect` first, and the host answers with a refusal or opens a
 * stream through the factory. From the pairing on the stream is the relay the listeners use: the
 * kernel reads the guest's socket into `lend` and takes the peer's bytes from `next`. A refusal
 * list that is a pure function of the destination decides inside `connect`, before any handshake,
 * so connect itself returns the error; a stream the factory could not open fails the connect
 * with the errno the failure names, and one that ended later reaches the guest as the end of
 * the stream or as a reset, as a native socket's would
 */
export class Outbound {
	readonly stats: OutboundStats = {
		connects: 0,
		refused: 0,
		bytesToPeer: 0,
		bytesToGuest: 0,
		socketWrites: 0
	};
	/** counts what a waiting request cares about: bytes from the peer, its end, a reset */
	activity = 0;

	private readonly conns = new Map<number, Conn>();
	private readonly allow: Cidr[];
	private readonly limit: number;
	private readonly timeoutMs: number;
	private readonly factory: OutboundFactory | undefined;
	private readonly log: (line: string) => void;
	private raise: () => void = () => {};
	private connects = 0;

	constructor(options: OutboundOptions = {}) {
		this.factory = options.factory;
		this.allow = (options.allow ?? []).map(parseCidr);
		this.limit = options.limit ?? SUBREQUEST_LIMIT;
		this.timeoutMs = options.connectTimeoutMs ?? 30_000;
		this.log = options.log ?? (() => {});
	}

	/** the machine gives the table the relay's interrupt */
	bind(raise: () => void) {
		this.raise = raise;
	}

	/** a new event begins: its connect count starts over (the owner of the event loop calls this) */
	newEvent() {
		this.connects = 0;
	}

	owns(id: number): boolean {
		return id >= OUTBOUND_ID;
	}

	/** streams the kernel or the host has not finished with */
	get open(): number {
		return this.conns.size;
	}

	wake() {
		this.activity++;
		this.raise();
	}

	/** why a destination is refused, or null; widening lifts only the private and link-local reasons */
	refusal(host: string, port: number): string | null {
		const found = workersRefusal(host, port);
		if (!found) return null;
		// the list names one reason per destination, so a private address on port 25 reads as private
		if (port === 25) return 'port-25';
		if ((found.reason === 'private' || found.reason === 'link-local') && this.allowed(host))
			return null;
		return found.reason;
	}

	private allowed(host: string): boolean {
		const n = host.split('.').reduce((a, p) => ((a << 8) | Number(p)) >>> 0, 0);
		return this.allow.some((c) => (n & c.mask) >>> 0 === c.base);
	}

	private refuse(host: string, port: number, reason: string, errno = ECONNREFUSED): number {
		this.stats.refused++;
		this.log(`outbound refused ${host}:${port}: ${reason}`);
		return -errno;
	}

	/**
	 * wasm_net_connect: the kernel names the stream's id and the destination (host order). Answers 0
	 * when the connect may go on, a negative errno when it is refused
	 */
	connect(id: number, addr: number, port: number): number {
		const host = `${addr >>> 24}.${(addr >>> 16) & 255}.${(addr >>> 8) & 255}.${addr & 255}`;
		const factory = this.factory;
		// no route, which is what the guest got before there was a table
		if (!factory) return this.refuse(host, port, 'no factory', ENETUNREACH);
		const reason = this.refusal(host, port);
		if (reason) return this.refuse(host, port, reason);
		if (this.connects >= this.limit) return this.refuse(host, port, 'subrequests');
		this.connects++;
		this.stats.connects++;
		const conn = new Conn(id, host, port, this);
		this.conns.set(id, conn);
		let settled = false;
		const timer = setTimeout(() => {
			settled = true;
			this.log(`outbound ${host}:${port} failed: timed out after ${this.timeoutMs} ms`);
			conn.failed(ETIMEDOUT);
		}, this.timeoutMs);
		Promise.resolve()
			.then(() => factory(host, port))
			.then(
				(socket) => {
					clearTimeout(timer);
					// a socket that arrives after the timeout or the guest's cancel has no one to serve
					if (settled) void socket.abort().catch(() => {});
					else conn.opened(socket);
					settled = true;
				},
				(error) => {
					clearTimeout(timer);
					if (settled) return;
					settled = true;
					this.log(`outbound ${host}:${port} failed: ${String(error)}`);
					conn.failed(errnoOf(error));
				}
			);
		return 0;
	}

	/**
	 * every live stream is reset: the guest's socket gets ECONNRESET, a connect still waiting on the
	 * factory fails with it, and the sockets are dropped. The kernel takes the resets from `next`, so
	 * `open` reaches 0 once it has
	 */
	reset() {
		for (const conn of this.conns.values()) {
			if (conn.phase === 'failed') continue;
			conn.abortSocket();
			// the guest's connect has not completed, so it fails; a paired one is reset once the kernel has paired it
			if (conn.phase === 'connecting' || conn.phase === 'ready') {
				conn.phase = 'failed';
				conn.errno = ECONNRESET;
			} else conn.resetting = true;
		}
		this.raise();
	}

	/** wasm_net_next: the next event for the kernel, written like the ingress table's; 0 when there is none */
	next(memory: WebAssembly.Memory, event: number, buf: number, cap: number): number {
		for (const conn of this.conns.values()) {
			if (!conn.ready()) continue;
			const view = new DataView(memory.buffer);
			let op: number;
			let arg = 0;
			if (conn.phase === 'failed') {
				op = OUT_FAIL;
				arg = conn.errno;
				this.conns.delete(conn.id);
			} else if (conn.phase === 'ready') {
				op = OUT_UP;
				conn.phase = 'paired';
			} else if (conn.resetting || (conn.peerError !== null && !conn.chunks.length)) {
				op = RESET;
				conn.kill();
				this.conns.delete(conn.id);
			} else if (conn.chunks.length) {
				op = DATA;
				const chunk = conn.chunks[0]!;
				arg = Math.min(cap, chunk.length);
				new Uint8Array(memory.buffer, buf, arg).set(chunk.subarray(0, arg));
				if (arg === chunk.length) conn.chunks.shift();
				else conn.chunks[0] = chunk.subarray(arg);
				conn.queued -= arg;
				conn.drained();
				this.stats.bytesToGuest += arg;
			} else {
				op = SHUT;
				conn.shutSent = true;
				this.settle(conn);
			}
			view.setUint32(event, op, true);
			view.setUint32(event + 4, conn.id, true);
			view.setUint32(event + 8, arg, true);
			this.activity++;
			// the next call starts with the others
			if (this.conns.delete(conn.id)) this.conns.set(conn.id, conn);
			return 1;
		}
		return 0;
	}

	/**
	 * wasm_net_lend: bytes the guest sent on a stream. They are copied and held for the peer until the
	 * relay's pass has nothing more from the guest. Answers the count with `COPIED` set, 0 when the
	 * peer is behind (the kernel offers the buffer again after the interrupt) and -1 when the stream
	 * is gone
	 */
	lend(memory: WebAssembly.Memory, id: number, buf: number, n: number): number {
		const conn = this.conns.get(id);
		if (!conn || conn.dead || conn.resetting || !conn.socket) return -1;
		if (conn.pendingBytes >= GUEST_BUFFER) {
			conn.starved = true;
			return 0;
		}
		conn.pending.push(new Uint8Array(memory.buffer, buf, n).slice());
		conn.pendingBytes += n;
		this.activity++;
		if (conn.pendingBytes >= COALESCE_MAX) conn.flush();
		else conn.schedule();
		return n | COPIED;
	}

	/** wasm_net_end */
	end(id: number, how: number) {
		const conn = this.conns.get(id);
		if (!conn) return;
		if (how === UP) {
			conn.phase = 'open';
			this.wake();
		} else if (how === FIN) {
			conn.guestEnded = true;
			this.activity++;
			conn.flush();
		} else if (how === ABORTED) {
			this.activity++;
			conn.kill();
			this.conns.delete(id);
		} else if (how === HOLD) {
			conn.held = true;
		} else if (how === RELEASE) {
			conn.held = false;
			if (conn.ready()) this.raise();
		}
	}

	/** a stream whose two ends are both done leaves the table and closes its socket */
	settle(conn: Conn) {
		if (!conn.closedWrite || !conn.shutSent) return;
		this.conns.delete(conn.id);
		const socket = conn.socket;
		conn.dead = true;
		conn.socket = null;
		void socket?.close().catch(() => {});
	}
}
