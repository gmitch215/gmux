import { mkdirSync, writeFileSync } from 'node:fs';
import { encodeSnapshot } from '../../../src/worker/durable.ts';
import { Machine, options, sleep } from './lib.ts';

// node capture.ts OUTDIR: boots the machine and writes five successive checkpoints (image and host state)
const out = process.argv[2];
if (!out) throw new Error('usage: capture.ts OUTDIR');
mkdirSync(out, { recursive: true });

let output = '';
const opts = options((text) => (output += text));
const wait = (m: InstanceType<typeof Machine>, done: () => boolean, ms: number) => {
	const t = Date.now();
	return m.run(() => done() || Date.now() - t > ms, sleep);
};
const prompts = () => (output.match(/# /g) ?? []).length;

let machine = new Machine(opts);
await wait(machine, () => prompts() >= 1, 60000);
console.error(`booted, prompts ${prompts()}`);

interface Step {
	name: string;
	cmd: string | null;
	until: string | null;
	settleMs: number;
}
const BYTES = 100000000;
const steps: Step[] = [
	{ name: 'idle', cmd: null, until: null, settleMs: 500 },
	{
		name: 'after-command',
		cmd: 'echo hello > /f; ls -l / > /ls.txt; cat /proc/meminfo > /meminfo.txt; echo DONE$((1+1))\n',
		until: 'DONE2',
		settleMs: 500
	},
	{
		name: 'mid-pipeline',
		cmd: `yes | head -c ${BYTES} | sha256sum > /sum &\n`,
		until: null,
		settleMs: 3000
	},
	{
		name: 'after-wait',
		cmd: 'wait; cat /sum; seq 1 30000 | sort -r | head -3 > /s; echo DONE$((2+2))\n',
		until: 'DONE4',
		settleMs: 500
	},
	{
		name: 'after-files',
		cmd: 'for i in 1 2 3 4 5 6; do seq 1 8000 > /g$i; done; ls /g* | wc -l; echo DONE$((5+1))\n',
		until: 'DONE6',
		settleMs: 500
	}
];

const meta: Record<string, unknown>[] = [];
for (const [i, step] of steps.entries()) {
	if (step.cmd) machine.type(step.cmd);
	const before = output.length;
	const until = step.until;
	await wait(machine, () => (until ? output.slice(before).includes(until) : false), 120000);
	if (until && !output.slice(before).includes(until)) throw new Error(`${step.name}: no ${until}`);
	await wait(machine, () => false, step.settleMs);
	const mark = output.length;
	const t0 = performance.now();
	const snapshot = await machine.checkpoint();
	const ms = performance.now() - t0;
	const memory = snapshot.memory.slice();
	const state = encodeSnapshot(snapshot);
	writeFileSync(`${out}/ck${i}.mem`, memory);
	writeFileSync(`${out}/ck${i}.state.json`, state);
	meta.push({
		index: i,
		name: step.name,
		memoryBytes: memory.byteLength,
		stateBytes: Buffer.byteLength(state),
		runners: snapshot.runners.length,
		checkpointMs: Math.round(ms),
		output: output.slice(before, mark).slice(-120)
	});
	console.error(JSON.stringify(meta.at(-1)));
	// the machine that checkpointed is spent; continue from a restore, nothing carried but the snapshot
	machine = await Machine.restore(opts, { ...snapshot, memory });
}
writeFileSync(`${out}/chain.json`, JSON.stringify({ steps: meta, pages: Number(process.env.PAGES ?? 2048) }, null, 1));
console.error('captured');
process.exit(0);
