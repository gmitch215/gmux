import { describe, expect, it } from 'vitest';
import {
	opName,
	parseCounts,
	parseOps,
	render as renderShares,
	share
} from '../../experiments/simd/scripts/shares.ts';
import {
	bootstrap,
	median,
	parseSamples,
	render,
	split,
	summarize
} from '../../experiments/simd/scripts/table.ts';

const line = (arm: string, round: string, ms: number, quiet = 0.2, rc = 0) =>
	['v8', 'entry', arm, '1', round, '1', String(ms), String(quiet), '2.5', String(rc)].join('\t');

// two families over three link orders, three rounds each; simd is 20% faster at every link order
const rows = (scalar: number[], simd: number[]) =>
	[
		line('binary', '1', 50),
		line('binary', '2', 52),
		line('binary', 'first', 900),
		...['0', '1', '2'].flatMap((l, i) =>
			['1', '2', '3'].flatMap((r) => [
				line(`scalar${l}`, r, scalar[i]! + Number(r)),
				line(`simd${l}`, r, simd[i]! + Number(r))
			])
		),
		line('scalar0', 'first', 99999)
	].join('\n');

describe('simd table', () => {
	it('splits an arm label into family and link order', () => {
		expect(split('simd2')).toEqual({ family: 'simd', layout: '2' });
		expect(split('binary')).toBeNull();
	});

	it('takes the median of an even count as the mean of the middle two', () => {
		expect(median([3, 1, 2, 10])).toBe(2.5);
		expect(median([5])).toBe(5);
	});

	it('leaves the first and warm runs out and reads the spread over link orders', () => {
		const row = summarize(parseSamples(rows([2000, 2100, 2200], [1600, 1680, 1760])), 'entry');
		expect(row.layoutMedians.scalar).toEqual([2002, 2102, 2202]);
		expect(row.spread.scalar).toBeCloseTo(200 / 2102, 6);
		expect(row.binary).toBe(51);
		expect(row.all).toBeCloseTo(1682 / 2102, 3);
		expect(row.counts).toBe(true);
	});

	it('does not count a difference inside the spread', () => {
		const row = summarize(parseSamples(rows([2000, 2200, 2400], [1990, 2190, 2390])), 'entry');
		expect(row.counts).toBe(false);
	});

	it('pairs the families round by round and reads the readings as labels, dropping nothing', () => {
		const text = [
			rows([2000, 2000, 2000], [1000, 1000, 1000]),
			line('simd1', '4', 5000, 3, 0)
		].join('\n');
		const row = summarize(parseSamples(text), 'entry');
		expect(row.paired!.n).toBe(9);
		expect(row.paired!.ratio).toBeCloseTo(0.5, 2);
		expect(row.labelled.above05).toBe(1);
		expect(row.labelled.above11).toBe(1);
		expect(row.quietOk).toBeCloseTo(0.5, 2);
	});

	it('counts a failed run and leaves it out of the medians', () => {
		const text = [
			rows([2000, 2000, 2000], [1000, 1000, 1000]),
			line('simd0', '5', 1, 0.1, 1)
		].join('\n');
		const row = summarize(parseSamples(text), 'entry');
		expect(row.labelled.failed).toBe(1);
		expect(row.layoutMedians.simd![0]).toBe(1002);
	});

	it('bootstraps an interval that holds a constant', () => {
		expect(bootstrap([0.8, 0.8, 0.8])).toEqual([0.8, 0.8]);
		const [low, high] = bootstrap([0.7, 0.8, 0.9, 0.8, 0.75, 0.85]);
		expect(low).toBeLessThanOrEqual(0.8);
		expect(high).toBeGreaterThanOrEqual(0.8);
	});

	it('renders the verdict and the labels', () => {
		const out = render(
			summarize(parseSamples(rows([2000, 2100, 2200], [1600, 1680, 1760])), 'entry')
		);
		expect(out).toContain('### entry');
		expect(out).toContain('is beyond the larger spread');
		expect(out).toContain('Samples with a reading above 0.5: 0');
	});
});

describe('simd shares', () => {
	const stats =
		'katybug: 75 blocks; plan dropped 7 of 31 flag writes decoded, 5 of 3320 run; grouped 2 of 3 accesses decoded; dropped 2 of 27598 pure ops decoded, 100 of 3000 ops run; 1 traces\n' +
		'katybug: 4 blocks; plan dropped 0 of 1 flag writes decoded, 0 of 1 run; grouped 0 of 0 accesses decoded; dropped 0 of 9 pure ops decoded, 0 of 50 ops run; 0 traces\n';
	it('sums the counts of every process and names the opcodes', () => {
		const counts = parseCounts('66 fe 10\n66 ef 5\n00 11 2\n66 fe 30\n');
		expect(counts.get('102:254')).toBe(40);
		expect(opName(0x66, 0xfe)).toBe('paddd');
		expect(opName(0xf2, 0x58)).toBe('addsd');
		expect(opName(0x66, 0x38)).toBe('66 0f 38');
	});

	it('reads the ops run as the executed ops of every process', () => {
		expect(parseOps(stats)).toBe(2900 + 50);
	});

	it('gives the share and the bound on the wall', () => {
		const row = share('gzip', '66 fe 59\n66 ef 1\n', stats, '0 2000\n');
		expect(row.calls).toBe(60);
		expect(row.share).toBeCloseTo(60 / 2950, 8);
		expect(row.top[0]).toEqual(['paddd', 59]);
		const out = renderShares([row], 50);
		expect(out).toContain('| gzip | 2000 | 2,950 | 60 |');
		expect(out).toContain('bound on share of wall at 50 ns a call');
	});

	it('leaves the wall column out when no ns is given', () => {
		expect(renderShares([share('x', '', '', '')])).not.toContain('bound on share');
	});
});
