import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { copyFileSync, mkdtempSync, readFileSync } from 'node:fs';
import { Session } from 'node:inspector/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendCpio } from '../../../scripts/wasm/cpio-append.ts';
import { hostRuntime } from '../../../scripts/wasm/router-modules.ts';
import { Machine } from '../../../src/worker/machine/machine.ts';

/**
 * host nanoseconds per call for the syscalls src/cost.c loops over, timed between its markers as the
 * console delivers them, minus the empty loop. `cost.wasm` is src/cost.c built like a tests/c probe.
 * PROFILE=getdents instead samples a run of only the directory loop and prints the functions with the
 * most samples (VMLINUX names a kernel built with its name section, for kernel function names).
 * GMUX_BUILD picks the build, as tests/c/run.ts does. CACHE=1 answers repeated absolute statx from the
 * host (MachineOptions.syscallCache, with a kernel that has patch 0022), CACHE=verify checks it.
 * SPAWN=1 times the process-start calls instead (failing execve, vfork and exit, vfork and exec).
 * COSTMODE=shell times the calls a shell makes around a child and a redirection (waitid, dup3, close).
 * EXECCACHE=1 or verify sets MachineOptions.execCache, as the site's machine has it on.
 * `node --experimental-strip-types experiments/syscall-cost/scripts/cost.ts <cost.wasm> [n] [rounds]`
 */
const root = new URL('../../../', import.meta.url).pathname;
const [plain, n = '20000', rounds = '3'] = process.argv.slice(2);
if (!plain) throw new Error('usage: cost.ts <cost.wasm> [n] [rounds]');
const kernel = join(process.env.GMUX_BUILD ?? join(root, 'build'), 'kernel');
const work = mkdtempSync(join(tmpdir(), 'gmux-syscall-cost-'));
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const manifest = JSON.parse(readFileSync(join(kernel, 'manifest.json'), 'utf8'));
// INSTRUMENTED names an instrument.sh output made elsewhere, for a host without wabt
if (process.env.INSTRUMENTED) copyFileSync(process.env.INSTRUMENTED, join(work, 'cost.fuel.wasm'));
else execFileSync(join(root, 'scripts/wasm/instrument.sh'), [plain, join(work, 'cost.fuel.wasm')]);
// DSYNC_OPEN=1: /bin/osync (DSYNC_PROGRAM, programs/osync.wat with O_SYNC) runs before cost, so writes take the hook
const dsyncProgram = process.env.DSYNC_OPEN === '1' ? process.env.DSYNC_PROGRAM : undefined;
if (process.env.DSYNC_OPEN === '1' && !dsyncProgram) throw new Error('DSYNC_OPEN=1 needs DSYNC_PROGRAM');
appendCpio(join(kernel, 'initramfs.bin'), join(work, 'initramfs.cpio'), [
	`/bin/cost=${plain}`,
	...(dsyncProgram ? [`/bin/osync=${dsyncProgram}`] : [])
]);
// NEGATIVE=0|1|2 sets fs.gmux_negative_lookup (kernel patch 0050) before the rounds
const negative = process.env.NEGATIVE ? `echo ${process.env.NEGATIVE} > /proc/sys/fs/gmux_negative_lookup; ` : '';
const prefix = negative + (dsyncProgram ? 'mkdir -p /data; /bin/osync; rm -f /data/osync; ' : '');

let output = '';
let pending = '';
const marks: [string, number, number][] = [];
const machine = new Machine({
	vmlinux: new WebAssembly.Module(readFileSync(process.env.VMLINUX ?? join(kernel, 'vmlinux.wasm'))),
	initrd: new Uint8Array(readFileSync(join(work, 'initramfs.cpio'))),
	cmdline:
		'maxcpus=3 root=/dev/ram0 rootfstype=ramfs init=/init console=hvc console=ttyS0',
	registry: new Map([
		[manifest.busybox, new WebAssembly.Module(readFileSync(join(kernel, 'busybox.wasm')))],
		[sha256(new Uint8Array(readFileSync(plain))), new WebAssembly.Module(readFileSync(join(work, 'cost.fuel.wasm')))],
		...(dsyncProgram ? [[sha256(readFileSync(dsyncProgram)), new WebAssembly.Module(readFileSync(dsyncProgram))] as const] : [])
	]),
	maximumPages: 4096,
	sha256,
	sharedKernel: true,
	// the O_SYNC open changes nothing without a file sync handler (the site's machine has one)
	...(dsyncProgram ? { fileSync: async () => {} } : {}),
	runtime: hostRuntime(undefined, { core: process.env.CORE !== '0' }),
	syscallCache: process.env.CACHE === "verify" ? "verify" : process.env.CACHE === "1",
	execCache: process.env.EXECCACHE === 'verify' ? 'verify' : process.env.EXECCACHE === '1',
	write: (text) => {
		const at = performance.now();
		output += text;
		// the console may deliver a line in pieces; a mark counts when its line is whole
		pending += text;
		for (let nl = pending.indexOf('\n'); nl >= 0; nl = pending.indexOf('\n')) {
			const m = /mark (\S+) (\d+)/.exec(pending.slice(0, nl));
			if (m) marks.push([m[1]!, Number(m[2]), at]);
			pending = pending.slice(nl + 1);
		}
	}
});
const run = async (until: () => boolean) => {
	const t = Date.now();
	await machine.run(
		() => until() || Date.now() - t > Number(process.env.STUCK_MS ?? 120_000),
		(ms) => new Promise((r) => setTimeout(r, Math.min(ms, 5)))
	);
	if (!until()) throw new Error(`stuck: ${output.match(/mark \S+ \d+/g)?.join(" | ")} ${output.slice(-300)}`);
};

await run(() => output.includes('# '));
if (process.env.PROFILE === 'getdents') {
	const session = new Session();
	session.connect();
	await session.post('Profiler.enable');
	await session.post('Profiler.setSamplingInterval', { interval: 100 });
	const start = output.length;
	const t0 = performance.now();
	await session.post('Profiler.start');
	machine.type(`cost ${n} getdents\n`);
	await run(() => output.slice(start).includes('cost done'));
	const { profile } = await session.post('Profiler.stop');
	const ms = performance.now() - t0;
	const byId = new Map(profile.nodes.map((node) => [node.id, node]));
	const self = new Map<string, number>();
	for (const id of profile.samples ?? []) {
		const frame = byId.get(id)!.callFrame;
		const name = frame.url.startsWith('wasm://') ? frame.functionName : `(host) ${frame.functionName || frame.url}`;
		self.set(name, (self.get(name) ?? 0) + 1);
	}
	const total = [...self.values()].reduce((a, b) => a + b, 0);
	const entries = Number(/cost done (\d+)/.exec(output.slice(start))?.[1] ?? 0) / Number(n);
	console.log(JSON.stringify({ directories: Number(n), entriesPerDirectory: entries, usPerDirectory: +((ms * 1000) / Number(n)).toFixed(2), samples: total }));
	for (const [name, count] of [...self].sort((a, b) => b[1] - a[1]).slice(0, 25))
		console.log(`| ${name} | ${((100 * count) / total).toFixed(1)}% |`);
	process.exit(0);
}
const perCall = new Map<string, number[]>();
const mode = process.env.COSTMODE ?? (process.env.SPAWN ? 'spawn' : '');
let redo = 0;
for (let r = 0; r < Number(rounds); r++) {
	marks.length = 0;
	const start = output.length;
	machine.type(`${prefix}cost ${n}${mode ? ` ${mode}` : ''}\n`);
	await run(() => output.slice(start).includes('cost done'));
	// a start where the guest reads its count as 0 times nothing: run the round again
	if (marks.some(([name, count]) => name !== 'end' && count === 0)) {
		if (++redo > 50) throw new Error('the guest keeps reading a count of 0');
		r--;
		continue;
	}
	let loop = 0;
	for (let i = 0; i + 1 < marks.length; i += 2) {
		const [name, count, begin] = marks[i]!;
		const ns = ((marks[i + 1]![2] - begin) * 1e6) / count;
		if (name === 'loop') loop = ns;
		else perCall.set(name, [...(perCall.get(name) ?? []), ns - loop]);
	}
}
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[xs.length >> 1]!;
console.log(
	JSON.stringify(Object.fromEntries([...perCall].map(([k, v]) => [k, Math.round(median(v))])))
);
if (mode) console.log(JSON.stringify({ rounds: Object.fromEntries(perCall) }));
console.log(JSON.stringify({ unit: 'host ns per call, median of rounds', crashed: String(machine.crashed) }));
const { statxHits, statxMisses, statxFills, statxMismatches, writeHooks, flagReads, execHits, execMisses, execRefused, execMismatches } = machine.stats;
console.log(JSON.stringify({ statxHits, statxMisses, statxFills, statxMismatches, writeHooks, flagReads, execHits, execMisses, execRefused, execMismatches }));
