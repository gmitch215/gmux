import { readFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import {
	matchKernelBlocks,
	op,
	parseText,
	pinnedKernels as sigs,
	type Block
} from '../../experiments/aot-oracle/scripts/region-ir.ts';

const fixture = (name: string): Block[] => {
	const raw = readFileSync(new URL(`../fixtures/katybug-fp/${name}`, import.meta.url));
	return parseText((name.endsWith('.gz') ? gunzipSync(raw) : raw).toString('utf8'));
};

const blockText = (b: Block) =>
	`block ${b.pc.toString(16)} ${b.next.toString(16)} ${b.target.toString(16)} ${b.ins.length} ${b.runs}\n` +
	b.ins.map((x) => `${x.op} ${x.w} ${x.a} ${x.b} ${x.c} ${x.imm}`).join('\n');
const clone = (blocks: Block[]): Block[] => parseText(blocks.map(blockText).join('\n'));

const names = (blocks: Block[]) => matchKernelBlocks(blocks, sigs).map((m) => m.name);

describe('dump parsing', () => {
	it('reads a fused pair from the shipped runtime as its two plain ops', () => {
		const [b] = parseText(
			`block 1000 1008 0 2 5\n${op.PRIM! + 1} 8 33 0 0 16\n${op.ADD} 8 0 0 33 0`
		);
		expect(b!.ins.map((x) => x.op)).toEqual([op.MOVI, op.ADD]);
		expect(b!.ins[0]!.imm).toBe(16n);
	});

	it('refuses an op past the fused pairs', () => {
		expect(() => parseText(`block 1000 1008 0 1 5\n${op.PRIM! + 99} 8 0 0 0 0`)).toThrow(
			/enum kb_super/
		);
	});
});

// a register renamed to its neighbour; rsp and the zero register stay, and a memory group is not a register
const rename = (blocks: Block[]): Block[] => {
	const p = (r: number) => {
		if (r === 4 || r === 5 || r === 62 || r === 63) return r;
		if (r < 16) return r ^ 1;
		if (r >= 32 && r <= 61) return r ^ 1;
		return r;
	};
	for (const b of blocks)
		for (const x of b.ins) {
			const access = x.op === op.LD || x.op === op.LDS || x.op === op.ST;
			if (x.op !== op.RESOLVE) x.a = p(x.a);
			x.b = p(x.b);
			if (!access) x.c = p(x.c);
		}
	return blocks;
};

describe('fingerprint of a loop', () => {
	it('matches the pinned coreutils sha256 compression loop', () => {
		expect(matchKernelBlocks(fixture('sha256-pinned.hot.gz'), sigs)).toEqual([
			{ name: 'sha256-compress', header: 0x49dbe0n, blocks: 39, roles: {} }
		]);
	});

	it('matches SHA-224 over the same compression (same loop, another initial state)', () => {
		expect(names(fixture('sha224-pinned.hot.gz'))).toEqual(['sha256-compress']);
	});

	it('does not match SHA-512 (64-bit words and other rotations)', () => {
		expect(names(fixture('sha512-pinned.hot.gz'))).toEqual([]);
	});

	it('matches the pinned gzip crc loop and names its registers', () => {
		expect(matchKernelBlocks(fixture('gzcrc-pinned.hot'), sigs)).toEqual([
			{
				name: 'gzcrc',
				header: 0x40ad78n,
				blocks: 1,
				roles: { ptr: 2, crc: 0, tab: 8, end: 6 }
			}
		]);
	});

	it('is the same when the compiler names the registers differently', () => {
		expect(names(rename(fixture('gzcrc-pinned.hot')))).toEqual(['gzcrc']);
		expect(names(rename(fixture('sha256-pinned.hot.gz')))).toEqual(['sha256-compress']);
	});

	it('refuses a loop with an op whose operand fields are not known', () => {
		const b = clone(fixture('gzcrc-pinned.hot'));
		b[0]!.ins[0]!.op = op.SSE;
		expect(names(b)).toEqual([]);
	});
});

describe('near misses fall back', () => {
	it('a shift of 7 instead of 8 in the crc loop', () => {
		const b = clone(fixture('gzcrc-pinned.hot'));
		const eights = b.flatMap((k) => k.ins).filter((x) => x.op === op.MOVI && x.imm === 8n);
		expect(eights.length).toBeGreaterThan(0);
		for (const x of eights) x.imm = 7n;
		expect(names(b)).toEqual([]);
	});

	it('one immediate of the sha256 block changed', () => {
		const b = clone(fixture('sha256-pinned.hot.gz'));
		const x = b
			.flatMap((k) => k.ins)
			.find((y) => y.op === op.MOVI && y.imm > 1n && y.imm < 0xffffffffn);
		expect(x).toBeDefined();
		x!.imm += 1n;
		expect(names(b)).toEqual([]);
	});

	it('one access width changed in the sha256 block', () => {
		const b = clone(fixture('sha256-pinned.hot.gz'));
		const x = b.flatMap((k) => k.ins).find((y) => y.op === op.LD && y.w === 4);
		expect(x).toBeDefined();
		x!.w = 8;
		expect(names(b)).toEqual([]);
	});
});
