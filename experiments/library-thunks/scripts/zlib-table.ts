import { readFileSync } from 'node:fs';

/**
 * The table of zlib-wasm.ts's samples. First, per op and arm: the samples kept, the median wall, its spread (highest
 * over lowest), the highest quiet reading, the count of samples above 0.5 and the failed checks. Then each arm's r
 * against native three ways: all samples; the samples with quiet reading 1.1 or less; and load-adjusted (each wall
 * divided by its own quiet reading, floored at 1.0, as run6's readout3.ts does). Each r has a bootstrap 95% interval
 * where each side has three samples or more. The last line says whether the headline (all samples) moved: a
 * subset's r lies outside the all-samples interval.
 * `node --experimental-strip-types zlib-table.ts <samples.tsv>`
 */
const median = (v: number[]) => [...v].sort((a, b) => a - b)[Math.floor(v.length / 2)]!;
const f = (n: number, d = 3) => (Number.isFinite(n) ? n.toFixed(d) : '-');

interface Sample {
	arm: string;
	op: string;
	iters: string;
	wall: number;
	quiet: number;
	ok: boolean;
}

const parse = (tsv: string): Sample[] =>
	tsv
		.trim()
		.split('\n')
		.slice(1)
		.map((line) => {
			const [arm, op, iters, , ms, q0, q1, ok] = line.split('\t') as string[];
			return {
				arm: arm!,
				op: op!,
				iters: iters!,
				wall: Number(ms) / 1000,
				quiet: Math.max(Number(q0), Number(q1)),
				ok: ok === '1'
			};
		});

const groups = (samples: Sample[]) => {
	const m = new Map<string, Sample[]>();
	for (const s of samples) {
		const key = [s.op, s.iters, s.arm].join('\t');
		m.set(key, [...(m.get(key) ?? []), s]);
	}
	return m;
};

/** a deterministic bootstrap 95% interval of median(arm) / median(base) */
function interval(arm: number[], base: number[]): [number, number] | undefined {
	if (arm.length < 3 || base.length < 3) return undefined;
	let seed = 1;
	const rnd = () => {
		seed = (seed * 1664525 + 1013904223) >>> 0;
		return seed / 4294967296;
	};
	const pick = (v: number[]) => Array.from({ length: v.length }, () => v[Math.floor(rnd() * v.length)]!);
	const rs: number[] = [];
	for (let i = 0; i < 1000; i++) rs.push(median(pick(arm)) / median(pick(base)));
	rs.sort((a, b) => a - b);
	return [rs[24]!, rs[974]!];
}

type Form = { name: string; point: Map<string, number>; ci: Map<string, [number, number] | undefined>; n: Map<string, number> };

/** the r of each non-native arm against native, for the samples a form keeps */
function form(name: string, samples: Sample[]): Form {
	const g = groups(samples);
	const point = new Map<string, number>();
	const ci = new Map<string, [number, number] | undefined>();
	const n = new Map<string, number>();
	for (const [key, cell] of g) {
		const [op, iters, arm] = key.split('\t') as [string, string, string];
		if (arm === 'native') continue;
		const base = g.get([op, iters, 'native'].join('\t'));
		if (!base) continue;
		const walls = (v: Sample[]) => v.map((s) => (name === 'load-adjusted' ? s.wall / Math.max(1, s.quiet) : s.wall));
		point.set(key, median(walls(cell)) / median(walls(base)));
		ci.set(key, interval(walls(cell), walls(base)));
		n.set(key, cell.length);
	}
	return { name, point, ci, n };
}

// an absent reference fails: a process that runs no native arm must not compare against nothing
export const sampleOk = (digest: string, status: string, want: string | undefined) =>
	Number(want !== undefined && digest === want && (status === '-' || status === '0'));

export function zlibReport(tsv: string): string[] {
	const samples = parse(tsv);
	const g = groups(samples);
	const order = [...g.keys()];
	const out = [
		'| op | iterations | arm | n | wall median s | highest over lowest | max quiet | smoke | failed |',
		'| --- | --- | --- | --- | --- | --- | --- | --- | --- |'
	];
	for (const key of order) {
		const [op, iters, arm] = key.split('\t') as [string, string, string];
		const cell = g.get(key)!;
		const walls = cell.map((s) => s.wall);
		const quiet = Math.max(...cell.map((s) => s.quiet));
		const smoke = cell.filter((s) => s.quiet > 0.5).length;
		const failed = cell.filter((s) => !s.ok).length;
		out.push(
			`| ${op} | ${iters} | ${arm} | ${cell.length} | ${f(median(walls))} | ${f(Math.max(...walls) / Math.min(...walls), 2)} | ${f(quiet, 2)} | ${smoke} | ${failed} |`
		);
	}
	const forms = [
		form('all samples', samples),
		form('q <= 1.1', samples.filter((s) => s.quiet <= 1.1)),
		form('load-adjusted', samples)
	];
	const all = forms[0]!;
	out.push('', '| form | op | iterations | arm | n | wall r | 95% interval |', '| --- | --- | --- | --- | --- | --- | --- |');
	for (const fm of forms) {
		for (const [key, r] of fm.point) {
			const [op, iters, arm] = key.split('\t') as [string, string, string];
			const i = fm.ci.get(key);
			out.push(`| ${fm.name} | ${op} | ${iters} | ${arm} | ${fm.n.get(key)} | ${f(r, 2)} | ${i ? `${f(i[0], 2)} to ${f(i[1], 2)}` : 'n too small'} |`);
		}
	}
	for (const [key, r] of all.point) {
		const [op, iters, arm] = key.split('\t') as [string, string, string];
		const i = all.ci.get(key);
		const moved = forms
			.slice(1)
			.filter((fm) => fm.point.has(key) && i && (fm.point.get(key)! < i[0] || fm.point.get(key)! > i[1]))
			.map((fm) => fm.name);
		out.push(`${op} ${iters} ${arm}: headline r ${f(r, 2)}; headline moved: ${moved.length ? `yes (${moved.join(', ')})` : 'no'}`);
	}
	return out;
}

if (import.meta.main) {
	const path = process.argv[2];
	if (!path) {
		console.error('usage: zlib-table.ts <samples.tsv>');
		process.exit(2);
	}
	console.log(zlibReport(readFileSync(path, 'utf8')).join('\n'));
}
