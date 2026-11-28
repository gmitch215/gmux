import { fromStreams, type RawSocket } from 'edgeport/core';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
	COALESCE_MAX,
	GUEST_BUFFER,
	OUTBOUND_ID,
	Outbound,
	PEER_BUFFER,
	SUBREQUEST_LIMIT,
	errnoOf,
	type OutboundOptions
} from '../../src/worker/machine/outbound.ts';

const DATA = 2;
const SHUT = 3;
const OUT_UP = 6;
const OUT_FAIL = 7;
const RESET = 8;
const COPIED = 0x4000_0000;
const FIN = 0;
const ABORTED = 1;
const HOLD = 2;
const RELEASE = 3;
const UP = 4;
const ENETUNREACH = 101;
const ECONNRESET = 104;
const ETIMEDOUT = 110;
const ECONNREFUSED = 111;

const EVENT = 0x100;
const BUF = 0x10000;

const ip = (text: string) => text.split('.').reduce((a, p) => ((a << 8) | Number(p)) >>> 0, 0);
const tick = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/** the far end of a stream pair: what the guest writes comes out of `received`, what `send` writes goes to the guest */
function pair() {
	const toGuest = new TransformStream<Uint8Array, Uint8Array>();
	const fromGuest = new TransformStream<Uint8Array, Uint8Array>();
	const socket = fromStreams(toGuest.readable, fromGuest.writable);
	const writes = vi.spyOn(socket, 'write');
	const abort = vi.spyOn(socket, 'abort');
	const reader = fromGuest.readable.getReader();
	const writer = toGuest.writable.getWriter();
	const received: Uint8Array[] = [];
	let ended = false;
	void (async () => {
		try {
			for (;;) {
				const { value, done } = await reader.read();
				if (done) return void (ended = true);
				received.push(value);
			}
		} catch {
			ended = true;
		}
	})();
	return {
		socket,
		writes,
		abort,
		received,
		get ended() {
			return ended;
		},
		bytes: () => Buffer.concat(received).toString('latin1'),
		send: (data: string | Uint8Array) =>
			writer.write(typeof data === 'string' ? new TextEncoder().encode(data) : data),
		end: () => writer.close(),
		reset: (error = Object.assign(new Error('reset'), { code: 'ECONNRESET' })) =>
			writer.abort(error)
	};
}
type Peer = ReturnType<typeof pair>;

/** a table with a factory that hands out `peers` in order, and the guest's side of the relay */
function rig(options: OutboundOptions = {}, peers: Peer[] = []) {
	const memory = new WebAssembly.Memory({ initial: 2 });
	const raised = { n: 0 };
	const dials: [string, number][] = [];
	const log: string[] = [];
	const out = new Outbound({
		factory: async (host, port) => {
			dials.push([host, port]);
			const peer = peers.shift();
			if (!peer) throw new Error('no peer');
			return peer.socket;
		},
		log: (line) => log.push(line),
		...options
	});
	out.bind(() => raised.n++);
	let id = OUTBOUND_ID;
	const next = (cap = 4096) => {
		const got = out.next(memory, EVENT, BUF, cap);
		const view = new DataView(memory.buffer);
		const arg = view.getUint32(EVENT + 8, true);
		return {
			got,
			op: view.getUint32(EVENT, true),
			id: view.getUint32(EVENT + 4, true),
			arg,
			bytes: got ? new Uint8Array(memory.buffer, BUF, arg).slice() : new Uint8Array(0)
		};
	};
	const guestSends = (stream: number, data: string | Uint8Array) => {
		const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : data;
		new Uint8Array(memory.buffer, BUF + 0x8000, bytes.length).set(bytes);
		return out.lend(memory, stream, BUF + 0x8000, bytes.length);
	};
	/** the kernel's side of a connect that went through: the stream is open and the guest's socket paired */
	const open = async (addr = '192.0.2.1', port = 80) => {
		const stream = ++id;
		expect(out.connect(stream, ip(addr), port)).toBe(0);
		await tick();
		expect(next()).toMatchObject({ got: 1, op: OUT_UP, id: stream });
		out.end(stream, UP);
		return stream;
	};
	return {
		out,
		memory,
		raised,
		dials,
		log,
		next,
		guestSends,
		open,
		connect: (addr: string, port = 80) => out.connect(++id, ip(addr), port),
		id: () => id
	};
}

afterEach(() => {
	vi.useRealTimers();
});

describe('outbound policy', () => {
	it.each([
		['127.0.0.1', 80, 'loopback'],
		['127.1.2.3', 80, 'loopback'],
		['10.0.0.1', 80, 'private'],
		['172.16.5.5', 80, 'private'],
		['192.168.1.1', 80, 'private'],
		['169.254.1.1', 80, 'link-local'],
		['104.16.132.229', 443, 'cloudflare'],
		['172.66.147.243', 443, 'cloudflare'],
		['192.0.2.1', 25, 'port-25']
	])('refuses %s:%d as %s and logs the reason', (host, port, reason) => {
		const { out, log, dials, connect } = rig();
		expect(connect(host, port)).toBe(-ECONNREFUSED);
		expect(log).toEqual([`outbound refused ${host}:${port}: ${reason}`]);
		expect(out.stats.refused).toBe(1);
		expect(out.open).toBe(0);
		expect(dials).toEqual([]);
	});

	it('answers a documentation address', async () => {
		const peer = pair();
		const { connect, dials, out } = rig({}, [peer]);
		expect(connect('192.0.2.1', 8080)).toBe(0);
		await tick();
		expect(dials).toEqual([['192.0.2.1', 8080]]);
		expect(out.open).toBe(1);
	});

	it('refuses every connect with no factory as no route, and says so', () => {
		const log: string[] = [];
		const out = new Outbound({ log: (line) => log.push(line) });
		expect(out.connect(OUTBOUND_ID + 1, ip('192.0.2.1'), 80)).toBe(-ENETUNREACH);
		expect(log).toEqual(['outbound refused 192.0.2.1:80: no factory']);
	});

	it('lets a rig lift the private and link-local refusals and nothing else', async () => {
		const { connect, dials } = rig({ allow: ['10.0.0.0/8', '169.254.0.0/16', '127.0.0.0/8'] }, [
			pair(),
			pair()
		]);
		expect(connect('10.1.2.3')).toBe(0);
		expect(connect('169.254.9.9')).toBe(0);
		await tick();
		expect(dials.length).toBe(2);
		// a rig that names loopback, Cloudflare or port 25 still has them refused
		expect(connect('127.0.0.1')).toBe(-ECONNREFUSED);
		expect(connect('10.1.2.3', 25)).toBe(-ECONNREFUSED);
		expect(rig({ allow: ['104.16.0.0/13'] }).connect('104.16.132.229', 443)).toBe(
			-ECONNREFUSED
		);
		// outside the widened ranges the private refusal stands
		expect(connect('192.168.0.1')).toBe(-ECONNREFUSED);
	});

	it('refuses a rig CIDR that is not IPv4', () => {
		expect(() => new Outbound({ allow: ['fe80::/10'] })).toThrow(/not an IPv4 CIDR/);
	});

	it('counts connects per event: the 50th passes, the 51st is refused, a new event starts over', async () => {
		const peers = Array.from({ length: SUBREQUEST_LIMIT + 1 }, () => pair());
		const { out, connect, log } = rig({}, peers);
		for (let i = 0; i < SUBREQUEST_LIMIT; i++) expect(connect('192.0.2.1')).toBe(0);
		expect(connect('192.0.2.1')).toBe(-ECONNREFUSED);
		expect(log.at(-1)).toBe('outbound refused 192.0.2.1:80: subrequests');
		out.newEvent();
		expect(connect('192.0.2.1')).toBe(0);
		await tick();
	});

	it('does not count a refused destination against the event', () => {
		const { out, connect } = rig({ limit: 1 });
		expect(connect('10.0.0.1')).toBe(-ECONNREFUSED);
		expect(out.stats.connects).toBe(0);
	});
});

describe('outbound connect', () => {
	it('fails the connect with ECONNREFUSED when the factory rejects an allowed address', async () => {
		const { out, next, log, connect, id } = rig({
			factory: async () => {
				throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
			}
		});
		expect(connect('192.0.2.1')).toBe(0);
		await tick();
		expect(next()).toMatchObject({ op: OUT_FAIL, id: id(), arg: ECONNREFUSED });
		expect(out.open).toBe(0);
		expect(log[0]).toMatch(/192\.0\.2\.1:80 failed/);
	});

	it('maps a failure that names a code to its errno and one that names none to a refusal', () => {
		expect(errnoOf({ code: 'ETIMEDOUT' })).toBe(ETIMEDOUT);
		expect(errnoOf({ cause: { code: 'EHOSTUNREACH' } })).toBe(113);
		expect(errnoOf({ code: 'ENETUNREACH' })).toBe(101);
		expect(errnoOf({ name: 'TimeoutError' })).toBe(ETIMEDOUT);
		expect(errnoOf(new Error('proxy request failed'))).toBe(ECONNREFUSED);
		expect(errnoOf(null)).toBe(ECONNREFUSED);
	});

	it('times the connect out with ETIMEDOUT and closes a stream that arrives late', async () => {
		vi.useFakeTimers();
		const late = pair();
		let open!: (socket: RawSocket) => void;
		const { out, next, connect, id } = rig({
			connectTimeoutMs: 1000,
			factory: () => new Promise<RawSocket>((resolve) => (open = resolve))
		});
		expect(connect('192.0.2.1')).toBe(0);
		await vi.advanceTimersByTimeAsync(999);
		expect(next().got).toBe(0);
		await vi.advanceTimersByTimeAsync(2);
		expect(next()).toMatchObject({ op: OUT_FAIL, id: id(), arg: ETIMEDOUT });
		expect(out.open).toBe(0);
		open(late.socket);
		await vi.advanceTimersByTimeAsync(0);
		expect(late.abort).toHaveBeenCalledTimes(1);
	});

	it('drops a connect the guest cancelled before it completed, and the stream that arrives later', async () => {
		let open!: (socket: RawSocket) => void;
		const late = pair();
		const { out, next, connect, id } = rig({
			factory: () => new Promise<RawSocket>((resolve) => (open = resolve))
		});
		expect(connect('192.0.2.1')).toBe(0);
		await tick();
		expect(out.open).toBe(1);
		// the kernel noticed the program closed the socket
		out.end(id(), ABORTED);
		expect(out.open).toBe(0);
		open(late.socket);
		await tick();
		expect(late.abort).toHaveBeenCalledTimes(1);
		expect(next().got).toBe(0);
	});
});

describe('outbound streams', () => {
	it('exchanges bytes both ways', async () => {
		const peer = pair();
		const { open, next, guestSends, out } = rig({}, [peer]);
		const id = await open();
		expect(guestSends(id, 'GET / HTTP/1.1\r\n\r\n')).toBe(18 | COPIED);
		await tick();
		expect(peer.bytes()).toBe('GET / HTTP/1.1\r\n\r\n');
		await peer.send('HTTP/1.1 200 OK\r\n\r\nhello');
		await tick();
		const event = next();
		expect(event).toMatchObject({ op: DATA, id });
		expect(Buffer.from(event.bytes).toString()).toBe('HTTP/1.1 200 OK\r\n\r\nhello');
		expect(out.stats).toMatchObject({ bytesToPeer: 18, bytesToGuest: 24 });
	});

	it('holds a peer that sends before the guest is paired', async () => {
		const peer = pair();
		const { out, memory, next } = rig({}, [peer]);
		expect(out.connect(OUTBOUND_ID + 1, ip('192.0.2.1'), 22)).toBe(0);
		await tick();
		await peer.send('SSH-2.0-banner\r\n');
		await tick();
		expect(next()).toMatchObject({ op: OUT_UP });
		expect(next().got).toBe(0);
		out.end(OUTBOUND_ID + 1, UP);
		const event = next();
		expect(event).toMatchObject({ op: DATA });
		expect(Buffer.from(event.bytes).toString()).toBe('SSH-2.0-banner\r\n');
		expect(memory.buffer.byteLength).toBeGreaterThan(0);
	});

	it('writes ten small guest writes and a read as at most two socket writes', async () => {
		const peer = pair();
		const { open, guestSends, out } = rig({}, [peer]);
		const id = await open();
		for (let i = 0; i < 10; i++) guestSends(id, `line ${i}\r\n`);
		expect(peer.writes).not.toHaveBeenCalled();
		await tick();
		expect(peer.writes.mock.calls.length).toBeLessThanOrEqual(2);
		expect(peer.bytes()).toBe(Array.from({ length: 10 }, (_, i) => `line ${i}\r\n`).join(''));
		expect(out.stats.socketWrites).toBe(peer.writes.mock.calls.length);
	});

	it('delivers a stream that only writes without waiting for a read', async () => {
		const peer = pair();
		const { open, guestSends } = rig({}, [peer]);
		const id = await open();
		const chunk = new Uint8Array(COALESCE_MAX).fill(7);
		// at the bound the write goes at once, in the same turn
		guestSends(id, chunk);
		expect(peer.writes).toHaveBeenCalledTimes(1);
		await tick();
		expect(peer.received.reduce((n, c) => n + c.length, 0)).toBe(COALESCE_MAX);
	});

	it('tells a guest whose peer is behind to wait, and raises the interrupt when the write drains', async () => {
		// nothing reads this one until the test does, so the socket's first write waits inside it
		const slow = new TransformStream<Uint8Array, Uint8Array>();
		const quiet = new TransformStream<Uint8Array, Uint8Array>();
		const socket = fromStreams(quiet.readable, slow.writable);
		const { open, guestSends, raised } = rig({ factory: async () => socket });
		const id = await open();
		const chunk = new Uint8Array(COALESCE_MAX).fill(1);
		let accepted = 0;
		// the first write blocks inside the socket; the rest queue until the guest is told to wait
		for (let i = 0; i < 20; i++) {
			const taken = guestSends(id, chunk);
			if (!taken) break;
			accepted += chunk.length;
		}
		expect(guestSends(id, chunk)).toBe(0);
		expect(accepted).toBeLessThanOrEqual(GUEST_BUFFER + 2 * COALESCE_MAX);
		const before = raised.n;
		const sink = slow.readable.getReader();
		let got = 0;
		while (got < accepted) {
			const { value } = await sink.read();
			got += value!.length;
		}
		expect(got).toBe(accepted);
		await tick();
		expect(raised.n).toBeGreaterThan(before);
		expect(guestSends(id, chunk)).toBe(chunk.length | COPIED);
	});

	it('holds a slow reader without loss: the peer is read only as the guest takes bytes', async () => {
		const peer = pair();
		const { open, next } = rig({}, [peer]);
		const id = await open();
		const total = PEER_BUFFER * 3;
		const sent = new Uint8Array(total).map((_, i) => i % 251);
		void (async () => {
			for (let at = 0; at < total; at += 16_384)
				await peer.send(sent.subarray(at, at + 16_384));
			await peer.end();
		})();
		await tick();
		const got: Uint8Array[] = [];
		let size = 0;
		for (let spins = 0; size < total && spins < 1000; spins++) {
			const event = next(1000);
			if (!event.got) {
				await tick();
				continue;
			}
			expect(event).toMatchObject({ op: DATA, id });
			got.push(event.bytes);
			size += event.arg;
		}
		expect(Buffer.concat(got).equals(sent)).toBe(true);
		await tick();
		expect(next()).toMatchObject({ op: SHUT, id });
	});

	it('stops the peer while the kernel holds the guest and resumes it on release', async () => {
		const peer = pair();
		const { open, next, out, raised } = rig({}, [peer]);
		const id = await open();
		out.end(id, HOLD);
		await peer.send('held');
		await tick();
		expect(next().got).toBe(0);
		const before = raised.n;
		out.end(id, RELEASE);
		expect(raised.n).toBeGreaterThan(before);
		expect(Buffer.from(next().bytes).toString()).toBe('held');
	});

	it('gives the guest the end of file after the peer ends, then the guest closes', async () => {
		const peer = pair();
		const { open, next, out } = rig({}, [peer]);
		const id = await open();
		await peer.send('bye');
		await peer.end();
		await tick();
		expect(next()).toMatchObject({ op: DATA });
		expect(next()).toMatchObject({ op: SHUT, id });
		// the guest may still write after the peer's end, and closes its own end last
		expect(out.open).toBe(1);
		out.end(id, FIN);
		await tick();
		expect(peer.ended).toBe(true);
		expect(out.open).toBe(0);
	});

	it('sends the guest end to the peer, which can still reply', async () => {
		const peer = pair();
		const { open, next, guestSends, out } = rig({}, [peer]);
		const id = await open();
		guestSends(id, 'request');
		out.end(id, FIN);
		await tick();
		expect(peer.bytes()).toBe('request');
		expect(peer.ended).toBe(true);
		// a guest close while the host's read is pending leaves that read running
		await peer.send('late reply');
		await tick();
		expect(Buffer.from(next().bytes).toString()).toBe('late reply');
		await peer.end();
		await tick();
		expect(next()).toMatchObject({ op: SHUT, id });
		expect(out.open).toBe(0);
	});

	it('flushes the guest bytes before its end', async () => {
		const peer = pair();
		const { open, guestSends, out } = rig({}, [peer]);
		const id = await open();
		guestSends(id, 'a');
		guestSends(id, 'b');
		out.end(id, FIN);
		await tick();
		expect(peer.bytes()).toBe('ab');
		expect(peer.ended).toBe(true);
	});

	it('resets the guest when the peer resets, after the bytes it had sent', async () => {
		const peer = pair();
		const { open, next, out } = rig({}, [peer]);
		const id = await open();
		await peer.send('partial');
		await tick();
		await peer.reset();
		await tick();
		expect(Buffer.from(next().bytes).toString()).toBe('partial');
		expect(next()).toMatchObject({ op: RESET, id });
		expect(out.open).toBe(0);
		expect(next().got).toBe(0);
	});

	it('resets the guest when a write to the peer fails', async () => {
		const peer = pair();
		const { open, next, out, guestSends } = rig({}, [peer]);
		const id = await open();
		peer.writes.mockRejectedValueOnce(new Error('broken pipe'));
		guestSends(id, 'x');
		await tick();
		expect(next()).toMatchObject({ op: RESET, id });
		expect(out.open).toBe(0);
	});

	it('aborts the peer when the guest resets', async () => {
		const peer = pair();
		const { open, out, guestSends } = rig({}, [peer]);
		const id = await open();
		out.end(id, ABORTED);
		expect(peer.abort).toHaveBeenCalledTimes(1);
		expect(out.open).toBe(0);
		expect(guestSends(id, 'x')).toBe(-1);
		await tick();
		expect(peer.received).toEqual([]);
	});

	it('knows nothing of a stream that is gone or never was', () => {
		const { out, memory } = rig();
		expect(out.lend(memory, OUTBOUND_ID + 99, BUF, 4)).toBe(-1);
		out.end(OUTBOUND_ID + 99, FIN);
		expect(out.owns(OUTBOUND_ID + 1)).toBe(true);
		expect(out.owns(7)).toBe(false);
	});

	it('takes turns between streams', async () => {
		const a = pair();
		const b = pair();
		const { open, next } = rig({}, [a, b]);
		const ida = await open();
		const idb = await open();
		await a.send('a1');
		await a.send('a2');
		await b.send('b1');
		await tick();
		const seen = [next().id, next().id, next().id];
		expect(new Set(seen)).toEqual(new Set([ida, idb]));
		expect(seen[0]).not.toBe(seen[1]);
	});
});

describe('outbound reset at a checkpoint', () => {
	it('resets every live stream: the guest gets ECONNRESET and the table empties', async () => {
		const open1 = pair();
		const open2 = pair();
		const waiting = pair();
		let release!: (socket: RawSocket) => void;
		const peers = [open1, open2];
		const { out, next, open, connect, id } = rig({
			factory: (host) =>
				host === '192.0.2.9'
					? new Promise<RawSocket>((resolve) => (release = resolve))
					: Promise.resolve(peers.shift()!.socket)
		});
		const a = await open('192.0.2.1');
		const b = await open('192.0.2.2');
		expect(connect('192.0.2.9')).toBe(0);
		const c = id();
		await tick();
		expect(out.open).toBe(3);
		out.reset();
		const ops: Record<number, [number, number]> = {};
		for (let e = next(); e.got; e = next()) ops[e.id] = [e.op, e.arg];
		expect(ops[a]![0]).toBe(RESET);
		expect(ops[b]![0]).toBe(RESET);
		// a connect the factory has not answered fails instead, since the guest never saw it succeed
		expect(ops[c]).toEqual([OUT_FAIL, ECONNRESET]);
		expect(out.open).toBe(0);
		expect(open1.abort).toHaveBeenCalledTimes(1);
		release(waiting.socket);
		await tick();
		expect(waiting.abort).toHaveBeenCalledTimes(1);
	});

	it('resets a stream whose guest socket the kernel has not paired yet once it is paired', async () => {
		const peer = pair();
		const { out, next } = rig({}, [peer]);
		expect(out.connect(OUTBOUND_ID + 1, ip('192.0.2.1'), 80)).toBe(0);
		await tick();
		expect(next()).toMatchObject({ op: OUT_UP });
		out.reset();
		expect(next().got).toBe(0);
		expect(out.open).toBe(1);
		out.end(OUTBOUND_ID + 1, UP);
		expect(next()).toMatchObject({ op: RESET, id: OUTBOUND_ID + 1 });
		expect(out.open).toBe(0);
	});

	it('has nothing to reset on an empty table', () => {
		const { out, next } = rig();
		out.reset();
		expect(next().got).toBe(0);
	});
});
