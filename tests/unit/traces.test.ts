import { describe, expect, it } from 'vitest';
import {
	type Blocks,
	dominantSites,
	measure,
	measureRegion,
	selectTraces
} from '../../experiments/aot-oracle/scripts/traces.ts';

// 0 loop head (branch), 1 call to 2, 2 callee (ret), 3 diamond arm (jump), 4 latch (backward to 0), 5 PLT-shaped
// computed jump (iplt), 6 computed jump that is not a stub
const blocks = (): Blocks => ({
	pc: [100, 104, 200, 108, 110, 120, 130],
	ops: [2, 1, 2, 1, 2, 1, 1],
	end: ['branch', 'call', 'ret', 'jump', 'branch', 'computed-jump', 'computed-jump'],
	entry: Uint8Array.from([0, 0, 1, 0, 0, 0, 0]),
	iplt: Uint8Array.from([0, 0, 0, 0, 0, 1, 0])
});

// 100 iterations of the loop: even ones take a call and the 0 - 1 - 2 - 3 - 4 path, odd ones the diamond 0 - 3 - 4
const loop = (): number[] => {
	const s: number[] = [];
	for (let j = 0; j < 100; j++) s.push(...(j % 2 === 0 ? [0, 1, 2, 3, 4] : [0, 3, 4]));
	return [...s, 5, 6];
};

describe('traces', () => {
	// head 0 arrives for the 5th time at j=5 and records from its next execution, j=6 (a call iteration)
	it('selects the loop path and the callee as NET heads under selector a', () => {
		const traces = selectTraces(loop(), blocks(), 'a', 5, 64);
		expect(traces).toEqual([
			[0, 1, 2, 3, 4],
			[2, 3, 4]
		]);
	});

	it('stops a trace after a call or a return under selector b', () => {
		const traces = selectTraces(loop(), blocks(), 'b', 5, 64);
		expect(traces).toEqual([[0, 1], [2]]);
	});

	it('caps a trace at L blocks', () => {
		const traces = selectTraces(loop(), blocks(), 'a', 5, 2);
		expect(traces.every((t) => t.length <= 2)).toBe(true);
	});

	it('follows an .iplt stub but ends at a computed jump that is not one (selector a)', () => {
		const b = blocks();
		const loopStub = Array.from({ length: 60 }, () => [0, 5, 6]).flat();
		expect(selectTraces(loopStub, b, 'a', 50, 64)).toEqual([[0, 5, 6]]);
		b.iplt[5] = 0;
		expect(selectTraces(loopStub, b, 'a', 50, 64)).toEqual([[0, 5]]);
	});

	it('follows a dominant computed jump and ends at one without a dominant target (selector c)', () => {
		const b: Blocks = {
			pc: [100, 110, 120, 130, 140],
			ops: [1, 1, 1, 1, 1],
			end: ['fall', 'computed-jump', 'branch', 'branch', 'branch'],
			entry: Uint8Array.from([0, 0, 0, 0, 0]),
			iplt: Uint8Array.from([0, 0, 0, 0, 0])
		};
		// site 1 always goes to 2: dominant, so the trace continues into 2 and round to 0
		const dominant = Array.from({ length: 60 }, () => [0, 1, 2]).flat();
		expect(dominantSites(dominant, b)[1]).toBe(1);
		expect(selectTraces(dominant, b, 'c', 50, 64)).toEqual([[0, 1, 2]]);
		// site 1 goes to 2, 3 and 4 in turn: no target reaches the share, so the trace ends at the jump
		const spread = Array.from({ length: 60 }, (_, j) => [0, 1, 2 + (j % 3)]).flat();
		expect(dominantSites(spread, b)[1]).toBe(0);
		expect(selectTraces(spread, b, 'c', 50, 64)).toEqual([[0, 1]]);
	});

	it('counts trace entries, ops inside, and side exits on the stream', () => {
		const b = blocks();
		const s = loop();
		const traces = [
			[0, 3, 4],
			[2, 3, 4]
		];
		const m = measure(s, b, traces);
		const total = s.reduce((x, k) => x + b.ops[k]!, 0);
		expect(m.total).toBe(total);
		// 0 starts its trace on every iteration; the even ones leave it at 1
		expect(m.entries).toBe(100 + 50);
		expect(m.sideExits).toBe(50);
		// 0 runs 100 times at 2 ops, 3 and 4 run inside it on the odd iterations (1 + 2 ops)
		expect(m.inside[0]).toBe(100 * 2 + 50 * (1 + 2));
	});

	it('counts a function region by the steps into it from outside', () => {
		const b = blocks();
		const region = Uint8Array.from([0, 0, 1, 0, 0, 0, 0]);
		const r = measureRegion(loop(), b, region);
		expect(r.covered).toBe(50 * 2);
		expect(r.entries).toBe(50);
	});
});
