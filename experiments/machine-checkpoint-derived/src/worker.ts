import { DurableObject } from 'cloudflare:workers';
import { createHash } from 'node:crypto';
import busyboxAsync from '../../../build/kernel/busybox.async.wasm';
import initrd from '../../../build/kernel/initramfs.bin';
import manifest from '../../../build/kernel/manifest.json';
import vmlinuxAsync from '../../../build/kernel/vmlinux.async.wasm';
import { decodeSnapshot, encodeSnapshot } from '../../../src/worker/durable.ts';
import { Machine, type MachineOptions } from '../../../src/worker/machine/machine.ts';
import {
	sqlDerivedCheckpointStore,
	type DerivedCheckpointStore
} from '../../../../js/folio/src/derived/checkpoint.ts';
import { createPageCodec } from '../../../../js/folio/src/derived/codec.ts';
import type { SqlStorage } from '../../../../js/folio/src/memory/continuation.ts';
import { commitViews, restoreChunked } from './path.ts';

// Workers compile Wasm from bytes at module scope only
const codec = createPageCodec();
const CMDLINE = 'maxcpus=3 root=/dev/ram0 rootfstype=ramfs init=/init console=hvc console=ttyS0';
const POOL = new Map<string, WeakRef<WebAssembly.Memory>>();

interface Env {
	MACHINE: DurableObjectNamespace<MachineDO>;
}

export class MachineDO extends DurableObject<Env> {
	private readonly instance = crypto.randomUUID();
	private machine: Machine | null = null;
	private output = '';
	private log: string[] = [];
	private written = 0;
	private read = 0;
	private reuse = true;
	private readonly store: DerivedCheckpointStore;
	private readonly initWritten: number;

	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		// every statement runs through this wrapper, so the runtime's own counters add up here
		const sql = ctx.storage.sql;
		const counted = {
			exec: (query: string, ...bindings: (string | number | null | ArrayBuffer)[]) => {
				const cursor = sql.exec(query, ...bindings);
				const rows = cursor.toArray();
				this.written += cursor.rowsWritten;
				this.read += cursor.rowsRead;
				return { toArray: () => rows };
			}
		} as unknown as SqlStorage;
		this.store = sqlDerivedCheckpointStore(counted, {
			codec,
			module: new Uint8Array(0),
			objective: 'fast'
		});
		this.initWritten = this.written;
	}

	private options(maximumPages: number): MachineOptions {
		return {
			vmlinux: vmlinuxAsync,
			initrd: new Uint8Array(initrd),
			cmdline: CMDLINE,
			registry: new Map([[manifest.busybox, busyboxAsync]]),
			maximumPages,
			sharedKernel: true,
			asyncify: true,
			sha256: (bytes) => createHash('sha256').update(bytes).digest('hex'),
			log: (line) => this.log.push(line),
			write: (text) => (this.output += text),
			memory: this.reuse ? POOL.get(this.ctx.id.toString())?.deref() : undefined
		};
	}

	private pool(machine: Machine) {
		POOL.set(this.ctx.id.toString(), new WeakRef(machine.memory));
		return machine;
	}

	private mark() {
		return { w: this.written, r: this.read };
	}

	private since(m: { w: number; r: number }) {
		return { rowsWritten: this.written - m.w, rowsRead: this.read - m.r };
	}

	private sizes() {
		const n = (q: string) => Number(this.ctx.storage.sql.exec(q).toArray()[0]?.n ?? 0);
		return {
			rows: n('SELECT count(*) AS n FROM derived_rows'),
			rowBytes: n('SELECT sum(length(bytes)) AS n FROM derived_rows'),
			manifestRows: n('SELECT count(*) AS n FROM derived_manifest'),
			manifestBytes: n(
				'SELECT sum(length(hashes) + length(CAST(globals AS BLOB)) + length(CAST(state AS BLOB))) AS n FROM derived_manifest'
			)
		};
	}

	private async settle(mark: number, wallMs: number) {
		const started = Date.now();
		const outcome = await this.machine!.run(
			() =>
				(this.output.length > mark && /[#$] $/.test(this.output)) ||
				Date.now() - started > wallMs,
			(ms) => scheduler.wait(Math.min(ms, 50))
		);
		return { outcome, wallMs: Date.now() - started };
	}

	override async fetch(request: Request): Promise<Response> {
		const url = new URL(request.url);
		const q = (name: string) => url.searchParams.get(name);
		const who = { instance: this.instance };
		try {
			switch (url.pathname) {
				case '/boot': {
					this.reuse = q('reuse') !== '0';
					const m0 = this.mark();
					this.machine ??= this.pool(new Machine(this.options(Number(q('pages') ?? 800))));
					const result = await this.settle(0, Number(q('wall') ?? 20000));
					return Response.json({
						op: 'boot',
						...result,
						...this.since(m0),
						initWritten: this.initWritten,
						memoryBytes: this.machine.memory.buffer.byteLength,
						tail: this.output.slice(-80),
						...who
					});
				}
				case '/exec': {
					if (!this.machine) return Response.json({ op: 'exec', ok: false, ...who });
					const mark = this.output.length;
					this.machine.type((q('cmd') ?? '') + '\n');
					const result = await this.settle(mark + 1, Number(q('wall') ?? 15000));
					return Response.json({
						op: 'exec',
						...result,
						out: this.output.slice(mark),
						...who
					});
				}
				case '/run': {
					if (!this.machine) return Response.json({ op: 'run', ok: false, ...who });
					const mark = this.output.length;
					const until = q('until');
					const wall = Number(q('wall') ?? 20000);
					const started = Date.now();
					const outcome = await this.machine.run(
						() =>
							(until !== null && this.output.slice(mark).includes(until)) ||
							Date.now() - started > wall,
						(ms) => scheduler.wait(Math.min(ms, 50))
					);
					return Response.json({
						op: 'run',
						outcome,
						wallMs: Date.now() - started,
						out: this.output.slice(mark),
						...who
					});
				}
				case '/checkpoint': {
					if (!this.machine) return Response.json({ op: 'checkpoint', ok: false, ...who });
					const m0 = this.mark();
					const before = this.store.stats();
					const snapshot = await this.machine.checkpoint();
					const state = encodeSnapshot(snapshot);
					const memory = this.machine.memory;
					commitViews(this.store, memory, state);
					await this.ctx.storage.sync();
					const cost = this.since(m0);
					const after = this.store.stats();
					this.machine = null;
					return Response.json({
						op: 'checkpoint',
						...cost,
						epoch: this.store.latest()?.epoch,
						groupRows: after.rowsWritten - before.rowsWritten,
						rowsDeleted: after.rowsDeleted - before.rowsDeleted,
						blockBytes: after.bytesWritten - before.bytesWritten,
						stateBytes: Buffer.byteLength(state),
						memoryBytes: snapshot.memory.byteLength,
						runners: snapshot.runners.length,
						sizes: this.sizes(),
						...who
					});
				}
				case '/abort':
					this.ctx.abort('forced eviction');
					return new Response('unreachable');
				case '/restore': {
					this.reuse = q('reuse') !== '0';
					const m0 = this.mark();
					const latest = this.store.latest();
					if (!latest) return Response.json({ op: 'restore', ok: false, ...who });
					const snapshot = decodeSnapshot(latest.state!);
					const image = {
						byteLength: latest.byteLength,
						write: (into: Uint8Array) => void restoreChunked(this.store, into)
					};
					this.machine = this.pool(
						await Machine.restore(this.options(Number(q('pages') ?? 800)), snapshot, image)
					);
					return Response.json({
						op: 'restore',
						ok: true,
						epoch: latest.epoch,
						runners: snapshot.runners.length,
						...this.since(m0),
						...who
					});
				}
				case '/sizes':
					return Response.json({
						op: 'sizes',
						...this.sizes(),
						stats: this.store.stats(),
						...who
					});
				case '/who':
					return Response.json({
						op: 'who',
						booted: !!this.machine,
						initWritten: this.initWritten,
						...who
					});
			}
			return new Response('unknown', { status: 404 });
		} catch (error) {
			return Response.json(
				{ error: String(error), stack: (error as Error).stack, log: this.log.slice(-10), ...who },
				{ status: 500 }
			);
		}
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		const url = new URL(request.url);
		return env.MACHINE.get(env.MACHINE.idFromName(url.searchParams.get('do') ?? 'default')).fetch(
			request
		);
	}
} satisfies ExportedHandler<Env>;
