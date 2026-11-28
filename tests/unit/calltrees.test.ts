import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
	buildGraph,
	childrenOf,
	entriesBetween,
	leafOf,
	scan,
	tree
} from '../../experiments/aot-oracle/scripts/calltrees.ts';
import { type Block, type Ins, opNumbers } from '../../experiments/aot-oracle/scripts/functions.ts';
import { MARK, parseStream } from '../../experiments/aot-oracle/scripts/stream.ts';

const op = opNumbers(readFileSync('src/gmux/katybug/kb.h', 'utf8'));
const T1 = 33;
const T5 = 37;
const ins = (name: string, a = 0, b = 0, c = 0, imm = 0n): Ins => ({
	op: op[name]!,
	w: 8,
	a,
	b,
	c,
	imm
});
const call = (to: bigint, back: bigint) => [
	ins('MOVI', T1, 0, 0, back),
	ins('ST', T1, 4),
	ins('MOVI', T5, 0, 0, to),
	ins('JMP', 0, T5)
];
const ret = [ins('LD', T1, 4), ins('JMP', 0, T1)];
const block = (pc: bigint, next: bigint, runs: bigint, body: Ins[]): Block => ({
	pc,
	next,
	target: 0n,
	runs,
	ins: body
});

// a calls b, b calls c, c and b return: the direct calls and their returns are the ones lift.ts --calls keeps inside
const blocks = [
	block(0x1000n, 0x1010n, 1n, call(0x2000n, 0x1010n)),
	block(0x1010n, 0x1011n, 1n, ret),
	block(0x2000n, 0x2010n, 1n, call(0x3000n, 0x2010n)),
	block(0x2010n, 0x2011n, 1n, ret),
	block(0x3000n, 0x3001n, 1n, ret)
];
const pcs = [0x1000, 0x2000, 0x3000, 0x2010, 0x1010];
const stream = { pcs: Uint32Array.from(pcs), entries: [] };
const g = buildGraph(blocks, op, 0x1000n);
const A = g.blockFn[0]!;
const B = g.blockFn[2]!;
const C = g.blockFn[4]!;
const all = g.fns.map(() => true);

describe('calltrees', () => {
	it('leaves a direct call into a region and its return out of the entries', () => {
		const sc = scan(
			stream,
			g,
			g.fns.map((f) => f.blocks.length > 0),
			'direct-call'
		);
		expect(sc.entries).toBe(0);
		expect(sc.calls.get(A * 1_000_000 + B)).toBe(1);
		expect(sc.calls.get(B * 1_000_000 + C)).toBe(1);
	});

	it('keeps a call-only stream inside under direct-edge, as direct-call does', () => {
		const sc = scan(
			stream,
			g,
			g.fns.map((f) => f.blocks.length > 0),
			'direct-edge'
		);
		expect(sc.entries).toBe(0);
		expect(sc.calls.get(A * 1_000_000 + B)).toBe(1);
		expect(sc.calls.get(B * 1_000_000 + C)).toBe(1);
	});

	it('counts every step into a region from another function under fn-change', () => {
		const sc = scan(stream, g, all, 'fn-change');
		expect(sc.entries).toBe(4);
		expect(entriesBetween(sc, A, B)).toBe(2);
		expect(entriesBetween(sc, B, C)).toBe(2);
	});

	it('clones each callee within the depth and counts the entries on the tree edges', () => {
		const sc = scan(stream, g, all, 'fn-change');
		const children = childrenOf(sc);
		expect(children.get(A)).toEqual([B]);
		const one = tree(sc, g, A, 1, children);
		expect(one.callees).toEqual([B]);
		expect(one.entries).toBe(2);
		const two = tree(sc, g, A, 2, children);
		expect(two.callees.sort()).toEqual([B, C].sort());
		expect(two.ops).toBe(g.fnOps[B]! + g.fnOps[C]!);
		expect(two.entries).toBe(4);
	});

	it('reports a leaf with its callers and the entries it has with them', () => {
		const sc = scan(stream, g, all, 'fn-change');
		const leaf = leafOf(sc, g, C);
		expect(leaf.callers).toEqual([B]);
		expect(leaf.entries).toBe(2);
		expect(leaf.ops).toBe(g.fnOps[C]!);
	});
});

describe('stream', () => {
	it('reads the pc of each dispatch and the rdi that follows the entry mark', () => {
		const buf = new Uint8Array(4 * 3 + 4 + 8);
		const view = new DataView(buf.buffer);
		view.setUint32(0, 0x1000, true);
		view.setUint32(4, 0x2000, true);
		view.setUint32(8, MARK, true);
		view.setBigUint64(12, 5n, true);
		view.setUint32(20, 0x3000, true);
		const s = parseStream(buf);
		expect(Array.from(s.pcs)).toEqual([0x1000, 0x2000, 0x3000]);
		expect(s.entries).toEqual([{ at: 1, rdi: 5n }]);
	});
});
