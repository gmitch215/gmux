import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { hostRuntime } from '../../../scripts/wasm/router-modules.ts';
import { Keeper, type KeeperHost, type Policy } from '../../../src/worker/keeper.ts';
import { Machine } from '../../../src/worker/machine/machine.ts';
import { sqlite } from './sqlite.ts';

// DIFF=1: the pages an in-place resume changes (it should change none outside the unwind scratch)
if (process.env.DIFF) {
	const resume = Machine.resume.bind(Machine);
	Machine.resume = async (options, snapshot) => {
		const before = snapshot.memory.slice();
		const machine = await resume(options, snapshot);
		const after = new Uint8Array(options.memory!.buffer);
		const pages: number[] = [];
		for (let at = 0; at < before.length; at += 4096) {
			for (let i = at; i < at + 4096; i += 8) {
				if (
					before[i] !== after[i] ||
					before[i + 1] !== after[i + 1] ||
					before[i + 2] !== after[i + 2] ||
					before[i + 3] !== after[i + 3] ||
					before[i + 4] !== after[i + 4] ||
					before[i + 5] !== after[i + 5] ||
					before[i + 6] !== after[i + 6] ||
					before[i + 7] !== after[i + 7]
				) {
					pages.push(at >>> 12);
					break;
				}
			}
		}
		console.error(`DIFF pages=${pages.length} ${pages.slice(0, 24).join(',')}`);
		for (const p of pages.filter((p) => p > 1000).slice(0, 60)) {
			const at = p * 4096;
			let changed = 0;
			let first = -1;
			for (let i = 0; i < 4096; i++)
				if (before[at + i] !== after[at + i]) {
					changed++;
					if (first < 0) first = i;
				}
			if (p === pages.filter((q) => q > 1000)[0] || changed > 0 && p % 16 === 0)
				console.error(
					`DIFFPAGE ${p} changed=${changed} first=${first} before=${[...before.subarray(at + first, at + first + 12)]} after=${[...after.subarray(at + first, at + first + 12)]}`
				);
		}
		return machine;
	};
}

/**
 * The site's keeper in node, over build/kernel's asyncified builds: boots, runs the write job for
 * a few quanta with the keeper checkpointing as the site does, drops the keeper as a replaced
 * object would, and opens a new one over the same rows: the machine must come back from storage
 * and keep running the job. Prints the idle machine's next Linux deadline at every quantum, which
 * the alarm follows, and the rows each phase wrote.
 * `node --experimental-strip-types experiments/write-back/scripts/keeper-node.ts`
 *
 * `MODE=width` counts rows, `sync()` calls and bytes per fsync for WIDTH concurrent writers that
 * append and fsync FSYNCS times each. `MODE=repeat` is one writer appending numbered lines
 * (`i` lives in the shell), the machine lost at LOSS (`after` an fsync returned, `mid` quantum,
 * `waiting` at the barrier) and restored; the log must read L0..L59 once each. SYNC picks the
 * keeper's policy (`file`, `quantum`, `fsync`, `pass`).
 */
const root = new URL('../../../', import.meta.url).pathname;
const kernel = (name: string) => new Uint8Array(readFileSync(join(root, 'build/kernel', name)));
const manifest = JSON.parse(readFileSync(join(root, 'build/kernel/manifest.json'), 'utf8'));
const modules = {
	vmlinux: new WebAssembly.Module(kernel('vmlinux.async.wasm')),
	busybox: new WebAssembly.Module(kernel('busybox.async.wasm')),
	guard: new WebAssembly.Module(kernel('busybox.guard.wasm')),
	katybug: new WebAssembly.Module(kernel('katybug.wasm'))
};
const QUANTUM = Number(process.env.QUANTUM ?? 5000);
const QUANTA = Number(process.env.QUANTA ?? 6);

const MODE = process.env.MODE ?? 'job';
const sql = sqlite();
let alarm: number | null = null;
let output = '';
let memory: WebAssembly.Memory | undefined;
const runtime = hostRuntime();
const counts = { syncs: 0 };
const host: KeeperHost = {
	sql,
	alarms: { getAlarm: () => alarm, setAlarm: (at) => void (alarm = at) },
	sync: async () => void counts.syncs++,
	options: () => ({
		runtime,
		vmlinux: modules.vmlinux,
		initrd: kernel('initramfs.bin'),
		cmdline: 'maxcpus=3 root=/dev/ram0 rootfstype=ramfs init=/init console=hvc console=ttyS0',
		registry: new Map([
			[manifest.busybox, modules.busybox],
			[manifest.katybug, modules.katybug]
		]),
		guarded: new Map([[manifest.busybox, modules.guard]]),
		maximumPages: 800,
		sharedKernel: true,
		asyncify: true,
		memory,
		sha256: (bytes) => createHash('sha256').update(bytes).digest('hex'),
		log: process.env.TRACE ? (line) => console.error(line) : undefined,
		trace: !!process.env.TRACE2,
		write: (text) => (output = MODE === 'job' ? (output + text).slice(-4000) : output + text)
	})
};
const run = (m: Machine, ms: number, until: () => boolean = () => false) => {
	const t = Date.now();
	return m.run(
		() => until() || Date.now() - t > ms,
		(x) => new Promise((r) => setTimeout(r, Math.min(x, 20)))
	);
};
const progress = () => Number([...output.matchAll(/W(\d+)/g)].at(-1)?.[1] ?? 0);

const SYNC = (process.env.SYNC ?? 'file') as Policy['sync'];
const QUANTUM_MS = Number(process.env.QUANTUM ?? 5000);
const median = (xs: number[]) => (xs.length ? [...xs].sort((a, b) => a - b)[xs.length >> 1]! : null);

/** a keeper that checkpoints only when asked, or when a barrier wants it; its counters */
function instrument() {
	const cadence = Number(process.env.CADENCE ?? 1e9);
	const keeper = new Keeper(host, { minMs: cadence, maxMs: cadence }, { sync: SYNC });
	const writes = { calls: 0, rows: 0, bytes: 0, maxOpen: 0 };
	let open = 0;
	const write = keeper.store.writeFile.bind(keeper.store);
	keeper.store.writeFile = (file) => {
		const cost = write(file);
		writes.calls++;
		writes.rows += cost.rows;
		writes.bytes += cost.bytes;
		writes.maxOpen = Math.max(writes.maxOpen, ++open);
		queueMicrotask(() => open--);
		return cost;
	};
	return { keeper, writes };
}

/** each runner's state at a checkpoint, for a stalled barrier */
function dumpRunners(machine: Machine) {
	type R = {
		id: number;
		name: string;
		where: string | null;
		barrier?: unknown;
		resume: unknown;
		syncing: boolean;
		halted: boolean;
		started: boolean;
		idle: unknown;
		interrupting?: boolean;
		handlers?: number;
		rewinding?: boolean;
		unwinding?: boolean;
	};
	const m = machine as unknown as {
		runners: Map<number, R>;
		ready: R[];
		barrierReleases: number;
		pendingFiles: unknown;
		applying: unknown;
		privateMemories: Map<unknown, unknown>;
		forkChildren: Map<unknown, unknown>;
		forkSpills: Map<unknown, unknown>;
	};
	const lines = [...m.runners.values()]
		.filter((r) => /^(cpu|sh|init|fsync)/.test(r.name))
		.map(
			(r) =>
				`${r.name}#${r.id} where=${r.where} barrier=${r.barrier ? 1 : 0} ready=${m.ready.includes(r) ? 1 : 0} resume=${r.resume ? 1 : 0} syncing=${r.syncing ? 1 : 0} idle=${r.idle ? 1 : 0}${r.interrupting ? ' INTERRUPTING' : ''}${r.handlers ? ` handlers=${r.handlers}` : ''}`
		);
	console.error(
		`runners releases=${m.barrierReleases} pending=${m.pendingFiles ? 1 : 0} applying=${m.applying ? 1 : 0} priv=${m.privateMemories.size} fc=${m.forkChildren.size} spills=${m.forkSpills.size} ${lines.join(' | ')}`
	);
}

/** the pump as the site runs it: a turn, then the keeper's checkpoint when it is due or wanted */
async function pump(keeper: Keeper, until: () => boolean, ms: number) {
	const t = Date.now();
	let cpu = 0;
	let checkpoints = 0;
	const log: number[] = [];
	const bytes: number[] = [];
	const pages: number[] = [];
	let still = 0;
	let lastFsyncs = -1;
	let lastLine = '';
	let seen = output.length;
	while (!until() && Date.now() - t < ms) {
		const stop = keeper.turn(QUANTUM_MS);
		await keeper.machine!.run(
			() => stop() || until(),
			(x) => new Promise((r) => setTimeout(r, Math.min(x, 20)))
		);
		if (process.env.TRACE) {
			const line = `turn waiters=${keeper.machine!.barrierWaiting} fsyncs=${keeper.counts.fsyncs} checkpoints=${keeper.counts.checkpoints} refused=${keeper.counts.refused > 20 ? 'many' : keeper.counts.refused} ${keeper.last.refused ?? ''}`;
			if (line !== lastLine) console.error(line);
			lastLine = line;
		}
		if (process.env.CONSOLE && output.length > seen) {
			const text = output.slice(seen);
			if (/BUG|Oops|WARNING|stall|Call Trace|\.\.\.|\[<|RIP|pc :/.test(text))
				console.error(`console: ${text.slice(-3000)}`);
			seen = output.length;
		}
		// a loss point the caller wants is reached before the keeper can checkpoint it away
		if (until()) break;
		if (process.env.RUNNERS) {
			still = keeper.counts.fsyncs === lastFsyncs ? still + 1 : 0;
			lastFsyncs = keeper.counts.fsyncs;
			if (process.env.RUNNERS === '2' || (still > 200 && still < 203))
				dumpRunners(keeper.machine!);
			if (process.env.STEPS && still > 200)
				(keeper.machine as unknown as { options: { trace: boolean } }).options.trace =
					still < 202;
		}
		const before = keeper.counts.checkpoints;
		const c = process.cpuUsage();
		await keeper.ran(QUANTUM_MS);
		if (process.env.FORCE) await keeper.checkpoint();
		if (keeper.counts.checkpoints > before) {
			checkpoints++;
			const d = process.cpuUsage(c);
			cpu += (d.user + d.system) / 1000;
			log.push(keeper.last.written?.rows ?? 0);
			bytes.push(keeper.last.written?.bytes ?? 0);
			pages.push(keeper.last.written?.changed ?? 0);
		}
	}
	return { checkpoints, cpuMs: cpu, rows: log, bytes, pages };
}

async function typed(keeper: Keeper, text: string, marker: string, ms = 120_000) {
	const mark = output.length;
	keeper.machine!.type(`${text}; echo ${marker}\n`);
	await pump(keeper, () => output.slice(mark).includes(`\n${marker}`), ms);
	return output.slice(mark).replaceAll('\r', '');
}

async function width() {
	const WIDTH = Number(process.env.WIDTH ?? 1);
	const FSYNCS = Number(process.env.FSYNCS ?? 200);
	const { keeper, writes } = instrument();
	const opened = await keeper.open();
	memory = opened.machine.memory;
	await pump(keeper, () => output.includes('# '), 120_000);
	if (process.env.DEBUG) console.error('booted', output.slice(-200));
	await typed(keeper, 'mkdir -p /data', '@@A@@');
	if (process.env.DEBUG) console.error('mkdir done');
	await keeper.checkpoint();
	if (process.env.DEBUG) console.error('checkpointed');
	const base = { syncs: counts.syncs, rows: sql.written, ckpt: keeper.counts.checkpoints };
	const started = Date.now();
	let cmd = '';
	for (let w = 1; w <= WIDTH; w++)
		cmd += `(i=0; while [ $i -lt ${FSYNCS} ]; do echo "w${w} $i" >> /data/w${w}.log; fsync /data/w${w}.log; i=$((i+1)); done; echo DONE${w}) & `;
	const mark = output.length;
	keeper.machine!.type(`${cmd}\n`);
	const total = WIDTH * FSYNCS;
	const run = await pump(
		keeper,
		() =>
			Array.from({ length: WIDTH }, (_, w) =>
				new RegExp(`DONE${w + 1}\r?\n`).test(output.slice(mark))
			).every(Boolean),
		Number(process.env.LIMIT ?? 600_000)
	);
	const wall = Date.now() - started;
	if (process.env.DEBUG) console.error(output.slice(mark).slice(-600));
	const syncs = counts.syncs - base.syncs;
	const rows = sql.written - base.rows;
	const waits = (keeper as unknown as { waits?: number[] }).waits ?? [];
	console.log(
		JSON.stringify({
			sync: SYNC,
			width: WIDTH,
			fsyncs: total,
			wallMs: wall,
			syncs,
			rows,
			syncsPerFsync: syncs / total,
			rowsPerFsync: rows / total,
			fileWrites: writes.calls,
			fileRows: writes.rows,
			fileBytesPerFsync: writes.bytes / Math.max(writes.calls, 1),
			maxOpenFileSyncs: writes.maxOpen,
			checkpoints: keeper.counts.checkpoints - base.ckpt,
			refused: keeper.counts.refused,
			lastRefusal: keeper.last.refused,
			checkpointCpuMs: run.checkpoints ? run.cpuMs / run.checkpoints : null,
			checkpointRows: median(run.rows),
			checkpointBytes: median(run.bytes),
			checkpointPages: median(run.pages),
			waitsMs: median(waits),
			waitsMaxMs: waits.length ? Math.max(...waits) : null
		})
	);
}

async function repeat() {
	const LOSS = process.env.LOSS ?? 'after';
	const LINES = Number(process.env.LINES ?? 60);
	const KILL = Number(process.env.KILL ?? 12);
	let { keeper } = instrument();
	const opened = await keeper.open();
	memory = opened.machine.memory;
	await pump(keeper, () => output.includes('# '), 120_000);
	await typed(keeper, 'mkdir -p /data', '@@A@@');
	await keeper.checkpoint();
	const mark = output.length;
	keeper.machine!.type(
		`(i=0; while [ $i -lt ${LINES} ]; do echo L$i >> /data/log; fsync /data/log; i=$((i+1)); done; echo FIN$i) &\n`
	);
	// the file arm takes the checkpoint by hand after a few lines; the barrier arms take their own
	if (SYNC === 'file') {
		await pump(keeper, () => keeper.counts.fsyncs >= 5, 60_000);
		await keeper.checkpoint();
	}
	if (LOSS === 'waiting')
		await pump(keeper, () => (keeper.machine?.barrierWaiting ?? 0) > 0 && keeper.counts.fsyncs >= KILL, 60_000);
	else await pump(keeper, () => keeper.counts.fsyncs >= KILL, 60_000);
	if (LOSS === 'mid') await pump(keeper, () => false, 150);
	const before = { fsyncs: keeper.counts.fsyncs, checkpoints: keeper.counts.checkpoints };
	keeper = null as unknown as Keeper;
	output = '';
	({ keeper } = instrument());
	const reopened = await keeper.open();
	memory = reopened.machine.memory;
	await pump(keeper, () => /FIN\d+\r?\n/.test(output), 120_000);
	// the shell has to be at its prompt: a byte typed before it, with a job finishing, is dropped
	keeper.machine!.type('\n');
	await pump(keeper, () => false, 400);
	const log = await typed(keeper, 'cat /data/log', '@@C@@');
	if (process.env.DEBUG) console.error('LOG', JSON.stringify(log.slice(0, 300)));
	const seen = log
		.split('\n')
		.map((l) => /^L(\d+)$/.exec(l.trim())?.[1])
		.filter((n): n is string => n !== undefined)
		.map(Number);
	const want = Array.from({ length: LINES }, (_, i) => i);
	const unique = new Set(seen);
	console.log(
		JSON.stringify({
			sync: SYNC,
			loss: LOSS,
			lost: before,
			reopenedFrom: reopened.from,
			filesRestored: reopened.machine.stats.filesRestored,
			lines: seen.length,
			repeated: seen.length - unique.size,
			missing: want.filter((n) => !unique.has(n)).length,
			exact: seen.length === LINES && seen.every((n, i) => n === i),
			head: seen.slice(0, 20).join(' '),
			tail: seen.slice(-12).join(' ')
		})
	);
}

if (MODE === 'width' || MODE === 'repeat') {
	await (MODE === 'width' ? width() : repeat());
	process.exit(0);
}
const held = () => {
	const gc = (globalThis as { gc?: () => void }).gc;
	if (!gc) return null;
	gc();
	const m = process.memoryUsage();
	return { heap: Math.round(m.heapUsed / 2 ** 20), external: Math.round(m.external / 2 ** 20) };
};
const deadlineMs = (m: Machine) =>
	m.deadline === null ? null : Number(m.deadline - m.clockNs) / 1e6;

const policy = { sync: SYNC } as Partial<Policy>;
let keeper = new Keeper(host, {}, policy);
let { machine, from } = await keeper.open();
memory = machine.memory;
await run(machine, 60_000, () => output.includes('# '));
const bootRows = sql.written;
const idle: (number | null)[] = [];
for (let i = 0; i < 3; i++) {
	await run(machine, 1000);
	idle.push(deadlineMs(machine));
}
machine.type(
	'mkdir -p /data; x=$(seq 1 8000); i=0; while :; do f=/data/f$((i % 16)); echo "$i $x" > $f; ' +
		'[ $((i % 256)) = 0 ] && fsync $f; i=$((i + 1)); [ $((i % 64)) = 0 ] && echo W$i; done &\n'
);
const quanta: object[] = [];
for (let q = 0; q < QUANTA; q++) {
	const before = sql.written;
	const cpuBefore = process.cpuUsage();
	const outcome = await run(keeper.machine!, QUANTUM, keeper.turn(QUANTUM));
	const checkpointsBefore = keeper.counts.checkpoints;
	const written = await keeper.ran(QUANTUM);
	const cpu = process.cpuUsage(cpuBefore);
	quanta.push({
		q,
		outcome,
		rows: sql.written - before,
		checkpoints: keeper.counts.checkpoints - checkpointsBefore,
		fsyncs: keeper.counts.fsyncs,
		commits: keeper.counts.commits,
		cpuMs: Math.round((cpu.user + cpu.system) / 1000),
		checkpoint: written,
		refused: keeper.last.refused,
		progress: progress(),
		deadlineMs: deadlineMs(keeper.machine!),
		alarmInMs: alarm === null ? null : alarm - Date.now(),
		// what V8 holds after a full collection (node --expose-gc): a rough guide to an isolate's
		heldMiB: held()
	});
}
const beforeLoss = progress();
const checkpoints = keeper.counts.checkpoints;
const kept = { fsyncs: keeper.counts.fsyncs, commits: keeper.counts.commits, waits: keeper.waits };
// a replaced object: the machine and keeper are gone, the rows stay
keeper = null as unknown as Keeper;
output = '';
const lossRows = sql.written;
keeper = new Keeper(host, {}, policy);
({ machine, from } = await keeper.open());
await run(machine, QUANTUM * 2);
const after = progress();
const result = {
	bootRows,
	idleDeadlinesMs: idle,
	sync: SYNC,
	quanta,
	checkpoints,
	fsyncs: kept.fsyncs,
	commits: kept.commits,
	waitMedianMs: median(kept.waits),
	waitMaxMs: kept.waits.length ? Math.max(...kept.waits) : null,
	refused: keeper.counts.refused,
	reopenedFrom: from,
	restoreRows: sql.written - lossRows,
	progressBeforeLoss: beforeLoss,
	progressAfterRestore: after,
	filesRestored: machine.stats.filesRestored,
	restoreErrors: machine.stats.fileRestoreErrors,
	tail: output.slice(-200)
};
console.log(JSON.stringify(result, null, 1));
const pass = checkpoints > 0 && from === 'restored' && after > 0;
console.log(pass ? 'PASS keeper restores' : 'FAIL keeper restores');
process.exit(pass ? 0 : 1);
