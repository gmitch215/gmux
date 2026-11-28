import { describe, expect, it } from 'vitest';
import { sampleOk, zlibReport } from '../../experiments/library-thunks/scripts/zlib-table.ts';

const head = 'arm\top\titers\trep\tms\tquiet_before\tquiet_after\tok\tdigest\tstatus';
const row = (arm: string, ms: number, q0 = 0.1, ok = 1) =>
	[arm, 'crc', 100, 0, ms, q0, 0.1, ok, 'crc 100 1', arm === 'native' ? '-' : 0].join('\t');

describe('zlib table', () => {
	it('gives r against native and counts smoke and failed samples', () => {
		const tsv = [
			head,
			row('native', 60),
			row('native', 70),
			row('kernel', 130),
			row('kernel', 150, 0.9),
			row('off', 6000, 0.1, 0)
		].join('\n');
		const out = zlibReport(tsv);
		expect(out).toContain('| crc | 100 | native | 2 | 0.070 | 1.17 | 0.10 | 0 | 0 |');
		expect(out).toContain('| crc | 100 | kernel | 2 | 0.150 | 1.15 | 0.90 | 1 | 0 |');
		expect(out).toContain('| crc | 100 | off | 1 | 6.000 | 1.00 | 0.10 | 0 | 1 |');
		expect(out).toContain('| all samples | crc | 100 | kernel | 2 | 2.14 | n too small |');
		expect(out).toContain('| all samples | crc | 100 | off | 1 | 85.71 | n too small |');
	});

	it('prints no r for an arm without a native sample', () => {
		const out = zlibReport([head, row('kernel', 100)].join('\n'));
		expect(out.join('\n')).not.toMatch(/NaN|Infinity/);
		expect(out.filter((l) => l.startsWith('| all samples | crc | 100 | kernel'))).toEqual([]);
	});

	it('drops the samples above quiet 1.1 from the second form and floors the load-adjusted walls at 1.0', () => {
		const tsv = [
			head,
			row('native', 60),
			row('native', 70),
			row('native', 80),
			row('kernel', 130),
			row('kernel', 140),
			row('kernel', 150),
			row('kernel', 900, 2)
		].join('\n');
		const text = zlibReport(tsv).join('\n');
		expect(text).toContain('| all samples | crc | 100 | kernel | 4 | 2.14 | ');
		expect(text).toContain('| q <= 1.1 | crc | 100 | kernel | 3 | 2.00 | ');
		expect(text).toContain('| load-adjusted | crc | 100 | kernel | 4 | 2.14 | ');
		expect(text).toContain('headline moved:');
	});
});

describe('zlib harness check', () => {
	const ref =
		'gzrun c mib 32 level 1 chunk 65536 in 33554432 out 13792192 crc_in 9d80c192 crc_out 9066d0db';

	it('passes a digest equal to its reference with status 0, or native status -', () => {
		expect(sampleOk(ref, '0', ref)).toBe(1);
		expect(sampleOk(ref, '-', ref)).toBe(1);
	});

	it('fails with no reference, so an after-only process cannot pass by comparing with nothing', () => {
		expect(sampleOk(ref, '0', undefined)).toBe(0);
	});

	it('fails a digest that differs from its reference or a nonzero status', () => {
		expect(sampleOk(ref.replace('9066d0db', '9066d0dc'), '0', ref)).toBe(0);
		expect(sampleOk(ref, '1', ref)).toBe(0);
	});
});
