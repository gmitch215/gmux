import { readFileSync } from 'node:fs';

/**
 * Reads the samples file of a V8 sweep (region-wasm's tab-separated lines: host, workload, arm,
 * process, round, attempt, ms, quiet, load1, rc) where the arms are `binary` and `<family><layout>`
 * (scalar0, simd2), and prints per workload the ratio of two families three ways with the spread
 * over the link orders that decides whether it counts.
 * `table.ts <samples.tsv> [base family] [other family]`
 */
export interface Sample {
	workload: string;
	arm: string;
	round: string;
	ms: number | null;
	quiet: number | null;
	load: number | null;
	rc: number;
}

export function parseSamples(text: string): Sample[] {
	const num = (v: string | undefined) => (v === undefined || v === '-' || v === '?' || v === '' ? null : Number(v));
	return text
		.split('\n')
		.filter((line) => line.trim())
		.map((line) => {
			const f = line.split('\t');
			return { workload: f[1]!, arm: f[2]!, round: f[4]!, ms: num(f[6]), quiet: num(f[7]), load: num(f[8]), rc: Number(f[9]) };
		});
}

export const median = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	const mid = s.length >> 1;
	return s.length % 2 ? s[mid]! : (s[mid - 1]! + s[mid]!) / 2;
};

// the timed rounds of one arm: the warm and first runs are left out, as are failed ones
const timed = (s: Sample) => /^\d+$/.test(s.round) && s.rc === 0 && s.ms !== null;

export const split = (arm: string) => {
	const m = /^([a-z]+)(\d+)$/.exec(arm);
	return m ? { family: m[1]!, layout: m[2]! } : null;
};

function random(seed: number) {
	return () => {
		seed = (seed + 0x6d2b79f5) | 0;
		let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
		t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
		return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
	};
}

/** 95% bootstrap interval of the median of xs */
export function bootstrap(xs: number[], resamples = 2000, seed = 8): [number, number] {
	const next = random(seed);
	const meds = Array.from({ length: resamples }, () => median(xs.map(() => xs[Math.floor(next() * xs.length)]!))).sort((a, b) => a - b);
	return [meds[Math.floor(0.025 * resamples)]!, meds[Math.floor(0.975 * resamples)]!];
}

export interface Row {
	workload: string;
	base: string;
	other: string;
	spread: Record<string, number>;
	layoutMedians: Record<string, number[]>;
	binary: number | null;
	r: Record<string, number | null>;
	all: number;
	quietOk: number | null;
	paired: { ratio: number; low: number; high: number; n: number } | null;
	counts: boolean;
	labelled: { above05: number; above11: number; failed: number; load: [number, number] | null };
}

export function summarize(samples: Sample[], workload: string, base = 'scalar', other = 'simd', quietLimit = 1.1): Row {
	const mine = samples.filter((s) => s.workload === workload);
	const ok = mine.filter(timed);
	const by = (family: string) => ok.filter((s) => split(s.arm)?.family === family);
	const layouts = [...new Set(ok.map((s) => split(s.arm)?.layout).filter((l): l is string => l !== undefined))].sort();
	const layoutMedians: Record<string, number[]> = {};
	const spread: Record<string, number> = {};
	for (const family of [base, other]) {
		layoutMedians[family] = layouts.map((l) => median(by(family).filter((s) => split(s.arm)!.layout === l).map((s) => s.ms!)));
		const m = layoutMedians[family]!.filter((x) => !Number.isNaN(x));
		spread[family] = (Math.max(...m) - Math.min(...m)) / median(m);
	}
	const binary = ok.filter((s) => s.arm === 'binary').map((s) => s.ms!);
	const pool = (family: string, keep: (s: Sample) => boolean = () => true) => median(by(family).filter(keep).map((s) => s.ms!));
	const q = (s: Sample) => s.quiet !== null && s.quiet <= quietLimit;
	const quietOk = by(base).some(q) && by(other).some(q) ? pool(other, q) / pool(base, q) : null;
	// each round of a layout samples both families: the pair shares its load
	const pairs: number[] = [];
	for (const l of layouts)
		for (const s of by(base).filter((x) => split(x.arm)!.layout === l)) {
			const t = by(other).find((x) => split(x.arm)!.layout === l && x.round === s.round);
			if (t) pairs.push(t.ms! / s.ms!);
		}
	const [low, high] = pairs.length ? bootstrap(pairs) : [NaN, NaN];
	const all = pool(other) / pool(base);
	const loads = mine.map((s) => s.load).filter((x): x is number => x !== null);
	const mb = binary.length ? median(binary) : null;
	return {
		workload,
		base,
		other,
		spread,
		layoutMedians,
		binary: mb,
		r: Object.fromEntries([base, other].map((f) => [f, mb ? pool(f) / mb : null])),
		all,
		quietOk,
		paired: pairs.length ? { ratio: median(pairs), low, high, n: pairs.length } : null,
		counts: Math.abs(all - 1) > Math.max(spread[base]!, spread[other]!),
		labelled: {
			above05: mine.filter((s) => s.quiet !== null && s.quiet > 0.5).length,
			above11: mine.filter((s) => s.quiet !== null && s.quiet > 1.1).length,
			failed: mine.filter((s) => s.rc !== 0).length,
			load: loads.length ? [Math.min(...loads), Math.max(...loads)] : null
		}
	};
}

const f = (x: number | null, digits = 3) => (x === null || Number.isNaN(x) ? 'n/a' : x.toFixed(digits));
export function render(row: Row): string {
	const { base, other, spread } = row;
	const lines = [
		`### ${row.workload}`,
		'',
		`| family | median ms per link order | spread over link orders | r (median over the binary's) |`,
		'| --- | --- | --- | --- |',
		...[base, other].map((fam) => `| ${fam} | ${row.layoutMedians[fam]!.map((x) => f(x, 0)).join(', ')} | ${f(100 * spread[fam]!, 1)}% | ${f(row.r[fam]!, 1)} |`),
		'',
		`binary median ${f(row.binary, 1)} ms.`,
		`${other} over ${base}: all samples ${f(row.all)}; quiet <= 1.1 ${f(row.quietOk)}; load-adjusted pairs ${row.paired ? `${f(row.paired.ratio)} [${f(row.paired.low)}, ${f(row.paired.high)}] (n ${row.paired.n})` : 'n/a'}.`,
		`The difference ${row.counts ? 'is beyond' : 'is inside'} the larger spread (${f(100 * Math.max(spread[base]!, spread[other]!), 1)}%).`,
		`Samples with a reading above 0.5: ${row.labelled.above05}; above 1.1: ${row.labelled.above11}; failed: ${row.labelled.failed}; load1 ${row.labelled.load ? `${row.labelled.load[0]} to ${row.labelled.load[1]}` : 'n/a'}.`
	];
	return lines.join('\n');
}

if (import.meta.main) {
	const [file = '', base = 'scalar', other = 'simd'] = process.argv.slice(2);
	const samples = parseSamples(readFileSync(file, 'utf8'));
	for (const w of [...new Set(samples.map((s) => s.workload))]) console.log(`${render(summarize(samples, w, base, other))}\n`);
}
