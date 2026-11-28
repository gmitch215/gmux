import { readFileSync } from 'node:fs';
import { type Block, ending, opNumbers, parse } from './functions.ts';
import { buildGraph } from './calltrees.ts';
import { parseStream } from './stream.ts';

/** a: traces follow calls and returns; b: they stop at calls and returns; c: they follow dominant indirect jumps */
export type Selector = 'a' | 'b' | 'c';

/** a computed jump's site is dominant when its most common next block takes at least this share of its runs */
export const DOMINANT_SHARE = 0.5;

/** per block index: what the selectors and the measurement read */
export interface Blocks {
	pc: number[];
	ops: number[];
	end: string[];
	/** 1 at a function's entry block */
	entry: Uint8Array;
	/** 1 at an .iplt stub, an indirect jump that does not end a trace under a and b */
	iplt: Uint8Array;
}

const isCall = (end: string) => end === 'call' || end === 'indirect-call';

/** a taken branch to a lower address: its target is a head */
function backward(B: Blocks, from: number, to: number): boolean {
	const e = B.end[from];
	return B.pc[to]! < B.pc[from]! && (e === 'branch' || e === 'jump' || e === 'computed-jump');
}

/** per block: 1 when the computed jump there has one next block with DOMINANT_SHARE of its runs */
export function dominantSites(steps: ArrayLike<number>, B: Blocks): Uint8Array {
	const next = new Map<number, Map<number, number>>();
	for (let i = 1; i < steps.length; i++) {
		const from = steps[i - 1]!;
		if (B.end[from] !== 'computed-jump') continue;
		let m = next.get(from);
		if (!m) next.set(from, (m = new Map()));
		const to = steps[i]!;
		m.set(to, (m.get(to) ?? 0) + 1);
	}
	const dom = new Uint8Array(B.pc.length);
	for (const [site, m] of next) {
		const counts = [...m.values()];
		const total = counts.reduce((s, x) => s + x, 0);
		if (Math.max(...counts) / total >= DOMINANT_SHARE) dom[site] = 1;
	}
	return dom;
}

/**
 * NET traces over a stream of block indices. A head is a function entry or a backward-taken target; it starts
 * recording on its first execution after the H-th arrival. A trace holds at most L blocks and ends before a
 * backward-taken step, after a computed jump the selector does not follow, and (b only) after a call or return.
 */
export function selectTraces(steps: ArrayLike<number>, B: Blocks, selector: Selector, H: number, L: number): number[][] {
	const n = B.pc.length;
	const dom = selector === 'c' ? dominantSites(steps, B) : null;
	const ends = (last: number, cur: number): boolean => {
		if (backward(B, last, cur)) return true;
		const e = B.end[last];
		if (e === 'computed-jump') return dom ? dom[last] === 0 : B.iplt[last] === 0;
		return selector === 'b' && (isCall(e!) || e === 'ret');
	};
	const count = new Uint32Array(n);
	const armed = new Uint8Array(n);
	const has = new Uint8Array(n);
	const out: number[][] = [];
	let seq: number[] | null = null;
	let head = -1;
	for (let i = 0; i < steps.length; i++) {
		const cur = steps[i]!;
		if (seq) {
			if (seq.length < L && !ends(seq[seq.length - 1]!, cur)) {
				seq.push(cur);
				continue;
			}
			out.push(seq);
			has[head] = 1;
			seq = null;
		}
		if (armed[cur] && !has[cur]) {
			armed[cur] = 0;
			seq = [cur];
			head = cur;
			continue;
		}
		const prev = i > 0 ? steps[i - 1]! : -1;
		if (B.entry[cur] || (prev >= 0 && backward(B, prev, cur))) {
			if (++count[cur] === H) armed[cur] = 1;
		}
	}
	if (seq) out.push(seq);
	return out;
}

export interface Measured {
	total: number;
	/** ops executed inside each trace */
	inside: Float64Array;
	/** dispatches that start a trace while the previous block was not inside one */
	entries: number;
	/** a trace left before its last block */
	sideExits: number;
}

/** one pass: the traces' coverage, entries and side exits on a stream (traces given as block indices) */
export function measure(steps: ArrayLike<number>, B: Blocks, traces: number[][]): Measured {
	const headTrace = new Int32Array(B.pc.length).fill(-1);
	traces.forEach((t, k) => {
		if (headTrace[t[0]!] < 0) headTrace[t[0]!] = k;
	});
	const inside = new Float64Array(traces.length);
	let total = 0;
	let entries = 0;
	let sideExits = 0;
	let active = -1;
	let pos = 0;
	for (let i = 0; i < steps.length; i++) {
		const cur = steps[i]!;
		const ops = B.ops[cur]!;
		total += ops;
		if (active >= 0) {
			const t = traces[active]!;
			if (t[pos + 1] === cur) {
				pos++;
				inside[active]! += ops;
				if (pos === t.length - 1) active = -1;
				continue;
			}
			sideExits++;
			active = -1;
		}
		const k = headTrace[cur]!;
		if (k < 0) continue;
		entries++;
		inside[k]! += ops;
		if (traces[k]!.length > 1) {
			active = k;
			pos = 0;
		}
	}
	return { total, inside, entries, sideExits };
}

/** one pass: a function-region set's coverage and entries (an entry is a step into the set from outside it) */
export function measureRegion(steps: ArrayLike<number>, B: Blocks, region: Uint8Array): { total: number; covered: number; entries: number } {
	let total = 0;
	let covered = 0;
	let entries = 0;
	for (let i = 0; i < steps.length; i++) {
		const cur = steps[i]!;
		const ops = B.ops[cur]!;
		total += ops;
		if (!region[cur]) continue;
		covered += ops;
		if (i === 0 || !region[steps[i - 1]!]) entries++;
	}
	return { total, covered, entries };
}

/** a trace's static ops: every block it holds, duplicates counted */
export const staticOps = (B: Blocks, t: number[]) => t.reduce((s, b) => s + B.ops[b]!, 0);

if (process.argv[1]?.endsWith('traces.ts')) {
	const args = process.argv.slice(2);
	const [selSt, selDump, mesSt, mesDump, header, bpoArg] = args;
	if (!mesDump || !bpoArg) throw new Error('usage: traces.ts <select.st> <select.hot> <measure.st> <measure.hot> <kb.h> <bytes per op>');
	const bytesPerOp = Number(bpoArg);
	const op = opNumbers(readFileSync(header!, 'utf8'));
	const load = (st: string, dump: string) => {
		const stream = parseStream(readFileSync(st));
		const blocks: Block[] = parse(readFileSync(dump, 'utf8'));
		const g = buildGraph(blocks, op, BigInt(stream.pcs[0]!));
		const B: Blocks = {
			pc: blocks.map((b) => Number(b.pc)),
			ops: blocks.map((b) => b.ins.length),
			end: blocks.map((b) => ending(b, op)),
			entry: new Uint8Array(blocks.length),
			iplt: new Uint8Array(blocks.length)
		};
		for (const e of g.fnEntry) {
			const k = g.at(e);
			if (k >= 0) B.entry[k] = 1;
		}
		const steps = new Int32Array(stream.pcs.length);
		for (let i = 0; i < steps.length; i++) steps[i] = g.at(stream.pcs[i]!);
		return { g, B, steps };
	};
	const sel = load(selSt!, selDump!);
	const mes = load(mesSt!, mesDump!);
	const K = [10, 50, 200];
	console.log('kind,selector,H,L,k,units,coverage,static_ops,bytes,entries_per_M,side_exits_per_M,unmapped');
	const perM = (x: number, total: number) => ((1e6 * x) / total).toFixed(2);
	for (const s of ['a', 'b', 'c'] as const)
		for (const H of [50, 500])
			for (const L of [64, 256]) {
				const picked = selectTraces(sel.steps, sel.B, s, H, L);
				const mapped: number[][] = [];
				let unmapped = 0;
				for (const t of picked) {
					const m = t.map((b) => mes.g.at(sel.B.pc[b]!));
					if (m.some((x) => x < 0)) unmapped++;
					else mapped.push(m);
				}
				const full = measure(mes.steps, mes.B, mapped);
				const rank = [...mapped.keys()].sort((a, b) => full.inside[b]! - full.inside[a]!);
				for (const k of K) {
					const subset = rank.slice(0, k).map((i) => mapped[i]!);
					const m = measure(mes.steps, mes.B, subset);
					const covered = m.inside.reduce((x, y) => x + y, 0);
					const ops = subset.reduce((x, t) => x + staticOps(mes.B, t), 0);
					const bytes = (ops * bytesPerOp).toFixed(0);
					console.log(`trace,${s},${H},${L},${k},${subset.length},${(covered / m.total).toFixed(4)},${ops},${bytes},${perM(m.entries, m.total)},${perM(m.sideExits, m.total)},${unmapped}`);
				}
			}
	for (const k of K) {
		const top = sel.g.fns.slice(0, k);
		const region = new Uint8Array(mes.B.pc.length);
		let ops = 0;
		for (const f of top)
			for (const b of f.blocks) {
				const idx = mes.g.at(Number(b.pc));
				if (idx >= 0) region[idx] = 1;
				ops += b.ins.length;
			}
		const r = measureRegion(mes.steps, mes.B, region);
		console.log(`fn,-,-,-,${k},${top.length},${(r.covered / r.total).toFixed(4)},${ops},${(ops * bytesPerOp).toFixed(0)},${perM(r.entries, r.total)},0.00,0`);
	}
}
