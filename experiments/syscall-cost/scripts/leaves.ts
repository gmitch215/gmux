import { readFileSync } from 'node:fs';

/**
 * Self time by function of a V8 CPU profile (`node --cpu-prof`): the leaves a run's samples sit in.
 * Each sample counts for the gap to the next one. Prints one JSON object with the total sampled
 * microseconds and the top functions by self time.
 * `node --experimental-strip-types experiments/syscall-cost/scripts/leaves.ts <file.cpuprofile> [top]`
 */
interface Node {
	id: number;
	callFrame: { functionName: string; url: string; lineNumber: number };
}
interface Profile {
	nodes: Node[];
	samples: number[];
	timeDeltas: number[];
}

const [file, top = '25'] = process.argv.slice(2);
const profile = JSON.parse(readFileSync(file!, 'utf8')) as Profile;
const byId = new Map(profile.nodes.map((node) => [node.id, node]));
const self = new Map<string, number>();
let total = 0;
profile.samples.forEach((id, i) => {
	const { callFrame } = byId.get(id)!;
	const key = `${callFrame.functionName || '(anonymous)'} ${callFrame.url.split('/').pop()}:${callFrame.lineNumber + 1}`;
	const us = profile.timeDeltas[i + 1] ?? 0;
	self.set(key, (self.get(key) ?? 0) + us);
	total += us;
});
const leaves = [...self]
	.sort((a, b) => b[1] - a[1])
	.slice(0, Number(top))
	.map(([fn, us]) => ({ fn, us, share: +((100 * us) / total).toFixed(2) }));
console.log(JSON.stringify({ file, totalUs: total, leaves }));
