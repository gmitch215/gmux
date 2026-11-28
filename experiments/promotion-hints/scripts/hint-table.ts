import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The result table for hint-sweep.ts: per guest and arm, each sample's ratio to V8 in its own process (median of the
 * rounds over V8's median), summarised three ways: all samples, samples with both quiet readings at or below 1.1, and
 * samples at or below the arm's median 1-minute load. A difference is a tie inside the larger of 1.5% and the `none`
 * arm's own spread.
 *
 * `hint-table.ts <out dir>`; reads `<out dir>/samples.tsv` and each sample's JSON, prints markdown.
 */
const out = process.argv[2] ?? '';
if (!out) throw new Error('usage: hint-table.ts <out dir>');

const median = (xs: number[]) => {
	const s = [...xs].sort((a, b) => a - b);
	return s.length ? s[Math.floor(s.length / 2)]! : Number.NaN;
};
const fmt = (x: number) => (Number.isFinite(x) ? x.toFixed(3) : 'n/a');

interface Sample {
	cell: string;
	guest: string;
	arm: string;
	ratio: number;
	quiet: number[];
	load: number;
	rc: string;
}

const rows = readFileSync(join(out, 'samples.tsv'), 'utf8').trim().split('\n').slice(1);
const samples: Sample[] = [];
for (const line of rows) {
	const [name, cell, arm, qb, qa, lb, , , , , rc] = line.split('\t') as string[];
	if (rc !== '0') continue;
	const doc = JSON.parse(readFileSync(join(out, `${name}.json`), 'utf8')) as { ms: number[]; v8ms: number[] };
	const guest = cell!.split('-')[0]!;
	samples.push({
		cell: cell!,
		guest,
		arm: arm!,
		ratio: median(doc.ms) / median(doc.v8ms),
		quiet: [Number(qb), Number(qa)],
		load: Number(lb),
		rc: rc!
	});
}

const quietOk = (s: Sample) => s.quiet.every((q) => Number.isFinite(q) && q <= 1.1);
const arms = ['interp', 'v8', 'none', 'copy', 'profile', 'inverse', 'profile-nohint'];
const cellsOf = (guest: string) =>
	arms.map((arm) => ({ arm, xs: samples.filter((s) => s.guest === guest && s.arm === arm) })).filter((c) => c.xs.length);

const lines: string[] = [];
const rc = rows.length - samples.length;
lines.push(`samples kept ${samples.length} of ${rows.length} (rc not 0: ${rc})`);
for (const guest of ['zlib', 'zstd']) {
	const cells = cellsOf(guest);
	if (!cells.length) continue;
	lines.push('', `### ${guest}`, '', '| arm | n | all, median [min-max] | q <= 1.1, n | load-adjusted, median | quiet min-max |', '| --- | --- | --- | --- | --- | --- |');
	const byArm = new Map(cells.map((c) => [c.arm, c.xs]));
	for (const { arm, xs } of cells) {
		const r = xs.map((s) => s.ratio);
		const q = xs.filter(quietOk).map((s) => s.ratio);
		const medLoad = median(xs.map((s) => s.load));
		const la = xs.filter((s) => s.load <= medLoad).map((s) => s.ratio);
		const quiets = xs.flatMap((s) => s.quiet).filter(Number.isFinite);
		lines.push(
			`| ${arm} | ${xs.length} | ${fmt(median(r))} [${fmt(Math.min(...r))}-${fmt(Math.max(...r))}] | ${q.length ? `${fmt(median(q))}, ${q.length}` : 'none (n=0)'} | ${fmt(median(la))} | ${fmt(Math.min(...quiets))}-${fmt(Math.max(...quiets))} |`
		);
	}
	const none = byArm.get('none');
	if (none) {
		const nm = median(none.map((s) => s.ratio));
		const spread = (Math.max(...none.map((s) => s.ratio)) - Math.min(...none.map((s) => s.ratio))) / nm;
		const band = Math.max(0.015, spread);
		const rel = (arm: string) => {
			const xs = byArm.get(arm);
			if (!xs) return 'not run';
			const d = (median(xs.map((s) => s.ratio)) - nm) / nm;
			const verdict = d < -band ? 'faster' : d > band ? 'slower' : 'tie';
			return `${(d * 100).toFixed(1)}% (${verdict}, band ${(band * 100).toFixed(1)}%)`;
		};
		lines.push('', `vs none: profile ${rel('profile')}; inverse ${rel('inverse')}; profile-nohint ${rel('profile-nohint')}; copy ${rel('copy')}`);
		const p = byArm.get('profile');
		const inv = byArm.get('inverse');
		const faster = p && (median(p.map((s) => s.ratio)) - nm) / nm < -band;
		const invSlower = inv && (median(inv.map((s) => s.ratio)) - nm) / nm > band;
		lines.push(`node policy: ${faster && invSlower ? 'profile hints (V8 acts on the section)' : 'no hints'}`);
	}
}
console.log(lines.join('\n'));
