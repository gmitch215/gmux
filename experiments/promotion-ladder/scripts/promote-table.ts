import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The table for a promote-sweep.sh output dir: per cell and rung, the ratio to V8 on the same module in three forms
 * (all samples; samples with both quiet readings at or below 1.1; samples at or below the cell's median 1-minute load),
 * the ratio to native -O2 and -O3native, the boundary share, the crossings a unit, the compile cost, and the node RSS of
 * each headline cell against the all-interpreted process. A bootstrap 95% interval of the median where n is at least 5.
 *
 * `promote-table.ts <sweep out dir>`. Boundary bounds as plan-table.ts: 11.3 ns down and 14.2 ns up lower, 107 ns each way upper.
 * The tie band for the headline is the larger of 1.5% and the spread of its same-code copy's ratio.
 */
const dir = process.argv[2] ?? '';
const DOWN_LO = 11.3e-9;
const UP_LO = 14.2e-9;
const PRICE_HI = 107e-9;
const HEADLINE: Record<string, string> = { zlib: 'pe-zlib-cap1-t0.1', zstd: 'pe-zstd-cap5-t0.1' };
const COPY: Record<string, string> = { zlib: 'pe-zlib-cap1-t0.1-copy', zstd: 'pe-zstd-cap5-t0.1-copy' };
const RI: Record<string, string> = { zlib: 'ri-zlib', zstd: 'ri-zstd' };

const num = (s: string | undefined) => (s !== undefined && s !== '' && Number.isFinite(Number(s)) ? Number(s) : NaN);
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
const minOf = (xs: number[]) => Math.min(...xs);
const maxOf = (xs: number[]) => Math.max(...xs);
const fmt = (x: number, d = 3) => (Number.isFinite(x) ? x.toFixed(d) : 'n/a');
const pct = (x: number) => (Number.isFinite(x) ? `${(100 * x).toFixed(2)}%` : 'n/a');

// a percentile bootstrap of the median with a fixed seed, so the table is the same for the same samples
function ci(xs: number[]): string {
	if (xs.length < 5) return 'CI n/a';
	let seed = 12345;
	const rand = () => {
		seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
		return seed / 2 ** 32;
	};
	const meds: number[] = [];
	for (let b = 0; b < 2000; b++) {
		const pick = Array.from({ length: xs.length }, () => xs[Math.floor(rand() * xs.length)]!);
		meds.push(median(pick));
	}
	meds.sort((a, b) => a - b);
	return `CI [${fmt(meds[50]!)}-${fmt(meds[1949]!)}]`;
}

type Tsv = {
	name: string;
	cell: string;
	q0: number;
	q1: number;
	l0: number;
	rc: number;
	engine: number;
};
const tsv: Tsv[] = readFileSync(join(dir, 'samples.tsv'), 'utf8')
	.trim()
	.split('\n')
	.slice(1)
	.map((line) => {
		const f = line.split('\t');
		return {
			name: f[0]!,
			cell: f[1]!,
			q0: num(f[2]),
			q1: num(f[3]),
			l0: num(f[4]),
			rc: num(f[10]),
			engine: num(f[8])
		};
	});

type Row = { label: string; ms: number; down: number; up: number; share: number; compileMs?: number };
type Sample = Tsv & { n: number; v8ms: number; maxRssKb: number; rows: Row[]; nat: Record<string, number> };

// a promote sample names rows by coverage and counts per unit; a mixed.ts sample names them by closed share and raw counts
function load(t: Tsv): Sample | undefined {
	const file = join(dir, `${t.name}.json`);
	if (!existsSync(file)) return undefined;
	const nat: Record<string, number> = {};
	if (t.cell.startsWith('en-')) {
		for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
			const v = JSON.parse(line) as { variant: string; ms: number };
			nat[v.variant] = v.ms;
		}
		return undefined;
	}
	const j = JSON.parse(readFileSync(file, 'utf8')) as {
		n: number;
		v8ms: number;
		maxRssKb?: number;
		rows: Record<string, unknown>[];
	};
	const mixed = !('kind' in j);
	const rows: Row[] = j.rows.map((r) => {
		const down = Number(r.down);
		const up = Number(r.up);
		// mixed.ts counts only in its counted builds; the sweep's rig copy has none, so its counts are not measured
		const perUnit = (x: number) => (mixed ? NaN : x);
		return {
			label: String(r.label),
			ms: Number(r.ms),
			down: perUnit(down),
			up: perUnit(up),
			share: Number(mixed ? r.share : r.coverage),
			compileMs: r.compileMs === undefined ? undefined : Number(r.compileMs)
		};
	});
	return { ...t, n: j.n, v8ms: j.v8ms, maxRssKb: j.maxRssKb ?? NaN, rows, nat };
}

// the native controls of the same sample index, read from the en cell
function nativeOf(name: string): Record<string, number> {
	const i = name.split('-').at(-1);
	const g = name.split('-')[1];
	const file = join(dir, `en-${g}-${i}.json`);
	const nat: Record<string, number> = {};
	if (!existsSync(file)) return nat;
	for (const line of readFileSync(file, 'utf8').split('\n').filter(Boolean)) {
		const v = JSON.parse(line) as { variant: string; ms: number };
		nat[v.variant] = v.ms;
	}
	return nat;
}

const cells = [...new Set(tsv.map((t) => t.cell))].filter((c) => !c.startsWith('en-'));
const byCell = (cell: string) =>
	tsv
		.filter((t) => t.cell === cell && t.rc === 0)
		.map((t) => load(t))
		.filter((s): s is Sample => !!s)
		.map((s) => ({ ...s, nat: nativeOf(s.name) }));
const spreadOf = (xs: number[]) => (xs.length ? (maxOf(xs) - minOf(xs)) / median(xs) : NaN);

console.log(`# promote sweep table: ${dir}\n`);
const headlines: string[] = [];
for (const cell of cells) {
	const all = byCell(cell);
	const t = tsv.filter((x) => x.cell === cell);
	const kept = all.length;
	const labelled = t.filter((x) => (Number.isFinite(x.q0) && x.q0 > 0.5) || (Number.isFinite(x.q1) && x.q1 > 0.5)).length;
	const failed = t.filter((x) => x.rc !== 0).length;
	const q = (xs: number[]) => xs.filter((x) => Number.isFinite(x));
	console.log(`## ${cell}`);
	console.log(`samples kept ${kept}, labelled (quiet above 0.5) ${labelled}, failed ${failed}`);
	console.log(
		`quiet min/median/max ${fmt(minOf(q(t.map((x) => x.q0))), 2)}/${fmt(median(q(t.map((x) => x.q0))), 2)}/${fmt(maxOf(q(t.map((x) => x.q0))), 2)}; ` +
			`load min/median/max ${fmt(minOf(q(t.map((x) => x.l0))), 2)}/${fmt(median(q(t.map((x) => x.l0))), 2)}/${fmt(maxOf(q(t.map((x) => x.l0))), 2)}; ` +
			`engine cores median ${fmt(median(q(t.map((x) => x.engine))), 2)}`
	);
	if (!kept) {
		console.log('no kept samples\n');
		continue;
	}
	const loadMedian = median(all.map((s) => tsv.find((x) => x.name === s.name)!.l0));
	const form = {
		all: (_: Sample) => true,
		quiet: (s: Sample) => {
			const x = tsv.find((y) => y.name === s.name)!;
			return x.q0 <= 1.1 && x.q1 <= 1.1;
		},
		loadAdj: (s: Sample) => tsv.find((y) => y.name === s.name)!.l0 <= loadMedian
	};
	const labels = [...new Set(all.flatMap((s) => s.rows.map((r) => r.label)))];
	console.log(
		'\n| rung | label | closed share | r vs V8, all | r vs V8, q <= 1.1 | r vs V8, load-adjusted | r vs native -O2 | r vs native -O3native | boundary lower to upper | down a unit | up a unit | compile ms |'
	);
	console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
	const rOf = (subset: Sample[], label: string) =>
		subset
			.map((s) => {
				const r = s.rows.find((x) => x.label === label);
				return r ? r.ms / s.v8ms : NaN;
			})
			.filter((x) => Number.isFinite(x));
	const cellR: Record<string, Record<string, number[]>> = {};
	labels.forEach((label, k) => {
		const cell3 = (f: (s: Sample) => boolean) => {
			const subset = all.filter(f);
			const xs = rOf(subset, label);
			if (!xs.length) return 'n/a';
			return `${fmt(median(xs), 3)} [${fmt(minOf(xs), 3)}-${fmt(maxOf(xs), 3)}] n=${xs.length} ${ci(xs)}`;
		};
		const rowsAll = all.map((s) => s.rows.find((x) => x.label === label)).filter((x): x is Row => !!x);
		const share = rowsAll.length ? median(rowsAll.map((r) => r.share)) : NaN;
		const native = (variant: string) => {
			const xs = all
				.map((s) => {
					const r = s.rows.find((x) => x.label === label);
					return r && s.nat[variant] ? r.ms / s.nat[variant]! : NaN;
				})
				.filter((x) => Number.isFinite(x));
			return xs.length ? `${fmt(median(xs), 3)} [${fmt(minOf(xs), 3)}-${fmt(maxOf(xs), 3)}]` : 'n/a';
		};
		const bounds = all.flatMap((s) => {
			const r = s.rows.find((x) => x.label === label);
			if (!r) return [];
			const unitS = r.ms / s.n / 1e3;
			return [
				{
					lo: (r.down * DOWN_LO + r.up * UP_LO) / unitS,
					hi: ((r.down + r.up) * PRICE_HI) / unitS
				}
			];
		});
		const lo = bounds.length ? median(bounds.map((b) => b.lo)) : NaN;
		const hi = bounds.length ? median(bounds.map((b) => b.hi)) : NaN;
		const down = median(rowsAll.map((r) => r.down));
		const up = median(rowsAll.map((r) => r.up));
		const compile = rowsAll.map((r) => r.compileMs).filter((x): x is number => x !== undefined);
		cellR[label] = { all: rOf(all, label), quiet: rOf(all.filter(form.quiet), label), load: rOf(all.filter(form.loadAdj), label) };
		console.log(
			`| ${k} | ${label} | ${pct(share)} | ${cell3(form.all)} | ${cell3(form.quiet)} | ${cell3(form.loadAdj)} | ${native('O2')} | ${native('O3native')} | ${pct(lo)} to ${pct(hi)} | ${fmt(down, 0)} | ${fmt(up, 0)} | ${compile.length ? fmt(median(compile), 2) : 'n/a'} |`
		);
	});
	if (HEADLINE[cell.split('-')[1]!] === cell) {
		headlines.push(cell);
		const copy = byCell(COPY[cell.split('-')[1]!]!);
		const ri = byCell(RI[cell.split('-')[1]!]!);
		console.log('\nheadline check (the tie band is the larger of 1.5% and the copy spread):');
		for (const label of labels) {
			const band = Math.max(0.015, spreadOf(rOf(copy, label)) || 0);
			const all3 = cellR[label]!;
			const m = (xs: number[]) => (xs.length ? median(xs) : NaN);
			const moved = [m(all3.quiet), m(all3.load)].some(
				(x) => Number.isFinite(x) && Number.isFinite(m(all3.all)) && Math.abs(x - m(all3.all)) / m(all3.all) > band
			);
			console.log(
				`- ${label}: all ${fmt(m(all3.all))}, q <= 1.1 ${fmt(m(all3.quiet))}, load-adjusted ${fmt(m(all3.load))}, band ${pct(band)}, moved ${moved ? 'yes' : 'no'}`
			);
		}
		const headRss = median(all.map((s) => s.maxRssKb).filter(Number.isFinite));
		const riRss = median(ri.map((s) => s.maxRssKb).filter(Number.isFinite));
		console.log(
			`- m_delta (node max RSS, headline over all-interpreted process): ${Number.isFinite(headRss) && Number.isFinite(riRss) ? fmt(headRss / riRss, 3) : 'n/a'} (${fmt(headRss / 1024, 1)} MiB over ${fmt(riRss / 1024, 1)} MiB)`
		);
	}
	console.log('');
}
if (!headlines.length) console.log('no headline cell in this dir\n');
