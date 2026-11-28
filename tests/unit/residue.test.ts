import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { opNumbers, parse } from '../../experiments/aot-oracle/scripts/functions.ts';
import {
	parseRanges,
	selectBlocks,
	selectShape
} from '../../experiments/aot-oracle/scripts/region-ir.ts';
import {
	census,
	guestCensus,
	liftedIn,
	parseCount,
	parseGuest,
	parseTable
} from '../../experiments/aot-oracle/scripts/residue.ts';

const op = opNumbers(readFileSync('src/gmux/katybug/kb.h', 'utf8'));

// a dump block: its header, then one line per op
const block = (pc: number, runs: number, ops: string[], next = pc + 8) =>
	[
		`block ${pc.toString(16)} ${next.toString(16)} ${next.toString(16)} ${ops.length} ${runs}`,
		...ops.map((n) => `${op[n]} 8 0 0 0 0`)
	].join('\n');

// a table entry as lift.ts writes it
const entry = (pc: number, next: number, n: number) =>
	`\t{0x${pc.toString(16)}ull, 0x${next.toString(16)}ull, 0x${next.toString(16)}ull, ${n}, 0, 0, r0_i0, NULL},`;

const dump = parse(
	[block(0x1000, 10, ['MOVI', 'ADD', 'MOVI', 'ADD']), block(0x2000, 5, ['MOVI', 'ADD'])].join(
		'\n'
	) + '\n'
);
const table = [
	'int x;',
	'static const struct aot_entry aot_table[] = {',
	entry(0x1000, 0x1008, 4),
	'};',
	'static int y;'
].join('\n');

describe('residue census', () => {
	it('splits the ir ops of a dump into lifted and residue, and both add up to the total', () => {
		const c = census(dump, liftedIn(dump, parseTable(table)), op, 0x1000n);
		expect(c.total).toBe(50n);
		expect(c.lifted).toBe(40n);
		expect(c.residue).toBe(10n);
		expect(c.residue + c.lifted).toBe(c.total);
	});

	it('reads the counts of a KATYBUG_COUNT file, summed over its lines', () => {
		expect(
			parseCount(
				'katybug count: insns 20 blocks 2 lifted 20 entries 3\nkatybug count: insns 5 blocks 1 lifted 0 entries 0\n'
			)
		).toEqual({ insns: 25n, lifted: 20n, entries: 3n });
	});

	it('puts a residue block in its own function and shape', () => {
		const c = census(dump, liftedIn(dump, parseTable(table)), op, 0x1000n);
		expect(c.byFunction).toEqual([{ entry: 0x2000n, residue: 10n, blocks: 1 }]);
		expect([...c.byShape]).toEqual([['fall, in no lifted function', 10n]]);
	});

	it('does not lift a dump block whose header differs from the entry', () => {
		const other = parse(block(0x1000, 10, ['MOVI', 'ADD', 'MOVI'], 0x1010) + '\n');
		expect(liftedIn(other, parseTable(table)).size).toBe(0);
	});

	it('counts the guest residue from the residue lines and adds it to the lifted count to the insns', () => {
		const lines = 'residue 2000 5 2\n';
		const count = parseCount('katybug count: insns 50 blocks 15 lifted 40 entries 3\n');
		const g = guestCensus(
			dump,
			parseGuest(lines),
			liftedIn(dump, parseTable(table)),
			op,
			0x1000n
		);
		expect(g.residue).toBe(10n);
		expect(g.residue + count.lifted).toBe(count.insns);
		expect(g.byFunction).toEqual([{ entry: 0x2000n, residue: 10n, blocks: 1 }]);
	});
});

// a dump block with its final branch's counts; `branch` is the line the hot dump prints after the ops
const branchy = (
	pc: number,
	next: number,
	target: number,
	runs: number,
	ops: string[],
	branch?: [number, number]
) =>
	[
		`block ${pc.toString(16)} ${next.toString(16)} ${target.toString(16)} ${ops.length} ${runs}`,
		...ops.map((n) => `${op[n]} 8 0 0 0 0`),
		...(branch ? [`branch ${branch[0]} ${branch[1]}`] : [])
	].join('\n');

// A (0x1000) branches to D (0x2000) 95 times in 100 and falls to B (0x1008), which falls to C (0x1010)
const shaped = (aBranch: [number, number] | undefined) => {
	const dir = mkdtempSync(join(tmpdir(), 'shape-'));
	const path = join(dir, 'shape.hot');
	writeFileSync(
		path,
		[
			branchy(0x1000, 0x1008, 0x2000, 100, ['ADD', 'BR'], aBranch),
			branchy(0x1008, 0x1010, 0x1010, 5, ['ADD', 'ADD']),
			branchy(0x1010, 0x1018, 0x1018, 5, ['ADD', 'ADD']),
			branchy(0x2000, 0x2008, 0x2008, 95, ['ADD', 'ADD'])
		].join('\n') + '\n'
	);
	return path;
};

describe('shape selection', () => {
	it('takes the hot arm of a branch and leaves the cold arm out, so the region exits there', () => {
		const s = selectShape(shaped([95, 5]), 0.9);
		expect(s.chosen.map((b) => b.pc)).toEqual([0x1000n, 0x2000n]);
	});

	it('takes both arms when the cut is at or below an even split', () => {
		const s = selectShape(shaped([95, 5]), 0.04);
		expect(s.chosen.map((b) => b.pc)).toEqual([0x1000n, 0x1008n, 0x1010n, 0x2000n]);
	});

	it('refuses a dump with no branch counts', () => {
		expect(() => selectShape(shaped(undefined), 0.9)).toThrow(/branch counts/);
	});

	it('gives lift.ts the chosen blocks as ranges, and the default coverage cut is unchanged', () => {
		const path = shaped([95, 5]);
		const ranged = selectBlocks(path, parseRanges('0x2000-0x2001'), 0.5);
		expect(ranged.chosen.map((b) => b.pc)).toEqual([0x2000n]);
		const cover = selectBlocks(path, undefined, 0.5);
		expect(cover.chosen.map((b) => b.pc)).toEqual([0x1000n, 0x2000n]);
	});
});
