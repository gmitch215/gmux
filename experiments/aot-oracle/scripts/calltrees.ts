import { readFileSync } from 'node:fs';
import { type Block, type Fn, ending, functions, parse } from './functions.ts';
import { type Stream, parseStream } from './stream.ts';

/** bash's wasm bytes per static IR op (the nio371+o1 arm); other programs pass their own figure */
export const BYTES_PER_OP = 80.1;
/** an indirect call site's target below this share of its calls is unattributed */
export const MIN_TARGET_SHARE = 0.05;
const KEY = 1_000_000;

export interface Graph {
	fns: Fn[];
	/** the function index of each block (-1 when none claims it) */
	blockFn: Int32Array;
	blockEnd: string[];
	/** the fall-through pc of each block (its return site when it ends in a call) */
	blockNext: number[];
	/** the entry pc of each function */
	fnEntry: number[];
	/** static IR ops of each function (its blocks' instructions, each counted once) */
	fnOps: number[];
	/** the block index at a pc, or -1 */
	at: (pc: number) => number;
}

export function buildGraph(blocks: Block[], op: Record<string, number>, program: bigint): Graph {
	const fns = functions(blocks, op, program);
	const pcs = blocks.map((b) => Number(b.pc));
	const lo = Math.min(...pcs);
	const table = new Int32Array(Math.max(...pcs) - lo + 1).fill(-1);
	pcs.forEach((pc, i) => (table[pc - lo] = i));
	const blockFn = new Int32Array(blocks.length).fill(-1);
	fns.forEach((f, fi) => {
		for (const b of f.blocks) blockFn[table[Number(b.pc) - lo]!] = fi;
	});
	return {
		fns,
		blockFn,
		blockEnd: blocks.map((b) => ending(b, op)),
		blockNext: blocks.map((b) => Number(b.next)),
		fnEntry: fns.map((f) => Number(f.entry)),
		fnOps: fns.map((f) => f.blocks.reduce((s, b) => s + b.ins.length, 0)),
		at: (pc) => {
			const k = pc - lo;
			return k >= 0 && k < table.length ? table[k]! : -1;
		}
	};
}

export interface Scan {
	/** dispatches in the stream */
	steps: number;
	/**
	 * region entries: a step into a region block from another function, or after a syscall, except a direct call
	 * into a region and the return that matches it (the arm's measured count; the plain function-change rule gave 3.6 times it)
	 */
	entries: number;
	/** region entries landing on each block */
	landing: Float64Array;
	/** region entries into each function */
	into: Float64Array;
	/** region entries per ordered function pair, key from * KEY + to, from != to */
	pairs: Map<number, number>;
	/** attributed call edges between region functions, key from * KEY + to */
	calls: Map<number, number>;
	/** calls at indirect sites whose target is under MIN_TARGET_SHARE of the site's calls */
	unattributed: number;
	/** functions with any call out */
	caller: Uint8Array;
	region: boolean[];
}

const bump = (m: Map<number, number>, k: number, n = 1) => m.set(k, (m.get(k) ?? 0) + n);

/** one pass over the stream: the region entries for the first `n` functions by self ops, and their call edges */
/**
 * `direct-call` leaves a direct call into a region and its matching return out of the entries (lift.ts --calls);
 * `fn-change` counts every step into a region from another function
 */
export type Model = 'direct-call' | 'direct-edge' | 'fn-change' | 'region-pair';

export function scan(stream: Stream, g: Graph, region: boolean[], model: Model = 'direct-call'): Scan {
	const nf = g.fns.length;
	const out: Scan = {
		steps: stream.pcs.length,
		entries: 0,
		landing: new Float64Array(g.blockEnd.length),
		into: new Float64Array(nf),
		pairs: new Map(),
		calls: new Map(),
		unattributed: 0,
		caller: new Uint8Array(nf),
		region
	};
	const sites = new Map<number, number>();
	const siteTotal = new Map<number, number>();
	const pcs = stream.pcs;
	const block = (pc: number) => {
		const b = g.at(pc);
		if (b < 0) throw new Error(`stream pc 0x${pc.toString(16)} is not in the dump`);
		return b;
	};
	// a direct call into a region and its matching return stay inside the caller's C code (lift.ts --calls)
	const open: { ret: number; direct: boolean }[] = [];
	let prev = block(pcs[0]!);
	for (let i = 1; i < pcs.length; i++) {
		const pc = pcs[i]!;
		const cur = block(pc);
		const fa = g.blockFn[prev]!;
		const fb = g.blockFn[cur]!;
		const end = g.blockEnd[prev]!;
		let inside = false;
		const both = fa >= 0 && region[fa]! && fb >= 0 && region[fb]! && fa !== fb;
		if (end === 'call' || end === 'indirect-call') {
			const direct =
				model === 'direct-edge' ? end === 'call' && both : fb >= 0 && region[fb]! && fa >= 0 && region[fa]! && pc === g.fnEntry[fb];
			open.push({ ret: g.blockNext[prev]!, direct });
			inside = (model === 'direct-call' || model === 'direct-edge') && direct;
			bump(sites, prev * KEY + cur);
			bump(siteTotal, prev);
			out.caller[fa] = 1;
		} else if (end === 'ret') {
			const top = open.pop();
			inside = (model === 'direct-call' || model === 'direct-edge') && top !== undefined && top.direct && top.ret === pc;
		} else if (model === 'direct-edge') {
			inside = both && (end === 'jump' || end === 'branch' || end === 'fall');
		}
		const fromRegion = model !== 'region-pair' || (fa >= 0 && region[fa]!) || end === 'syscall';
		if (!inside && fromRegion && fb >= 0 && region[fb] && (fa !== fb || end === 'syscall')) {
			out.entries++;
			out.landing[cur]!++;
			out.into[fb]!++;
			if (fa !== fb) bump(out.pairs, fa * KEY + fb);
		}
		prev = cur;
	}
	for (const [k, calls] of sites) {
		const from = Math.floor(k / KEY);
		const to = k % KEY;
		if (g.blockEnd[from] === 'indirect-call' && calls / siteTotal.get(from)! < MIN_TARGET_SHARE) {
			out.unattributed += calls;
			continue;
		}
		const fa = g.blockFn[from]!;
		const fb = g.blockFn[to]!;
		if (fa < 0 || fb < 0 || fa === fb || !region[fa] || !region[fb]) continue;
		bump(out.calls, fa * KEY + fb, calls);
	}
	return out;
}

const pairKey = (f: number, h: number) => Math.min(f, h) * KEY + Math.max(f, h);

/** the region entries on the edge f - h, in either direction */
export function entriesBetween(sc: Scan, f: number, h: number): number {
	return (sc.pairs.get(f * KEY + h) ?? 0) + (sc.pairs.get(h * KEY + f) ?? 0);
}

export interface Tree {
	root: number;
	depth: number;
	/** functions the tree clones, the root excluded */
	callees: number[];
	/** edges inside the tree, as pairKey */
	edges: Set<number>;
	entries: number;
	ops: number;
}

/** the callees of each region function, from the attributed call edges */
export function childrenOf(sc: Scan): Map<number, number[]> {
	const children = new Map<number, number[]>();
	for (const k of sc.calls.keys()) {
		const f = Math.floor(k / KEY);
		children.set(f, [...(children.get(f) ?? []), k % KEY]);
	}
	return children;
}

/** the call tree of `root` through at most `depth` call edges */
export function tree(sc: Scan, g: Graph, root: number, depth: number, children: Map<number, number[]>): Tree {
	const level = new Map<number, number>([[root, 0]]);
	let frontier = [root];
	for (let d = 1; d <= depth; d++) {
		const next: number[] = [];
		for (const f of frontier)
			for (const h of children.get(f) ?? [])
				if (!level.has(h)) {
					level.set(h, d);
					next.push(h);
				}
		frontier = next;
	}
	const edges = new Set<number>();
	for (const [f, lf] of level)
		if (lf < depth) for (const h of children.get(f) ?? []) if (level.has(h)) edges.add(pairKey(f, h));
	let entries = 0;
	for (const k of edges) entries += entriesBetween(sc, Math.floor(k / KEY), k % KEY);
	const callees = [...level.keys()].filter((f) => f !== root);
	const ops = callees.reduce((s, f) => s + g.fnOps[f]!, 0);
	return { root, depth, callees, edges, entries, ops };
}

/** the callers of a region function with no call out, its entries with them, and its ops */
export function leafOf(sc: Scan, g: Graph, leaf: number): { callers: number[]; entries: number; ops: number } {
	const callers: number[] = [];
	for (const k of sc.calls.keys()) if (k % KEY === leaf) callers.push(Math.floor(k / KEY));
	const entries = callers.reduce((s, f) => s + entriesBetween(sc, f, leaf), 0);
	return { callers, entries, ops: g.fnOps[leaf]! };
}

/** the function a pc belongs to, or -1 */
export function fnAt(g: Graph, pc: number): number {
	const b = g.at(pc);
	return b < 0 ? -1 : g.blockFn[b]!;
}

/** the region functions of `functions.ts --emit-top=n`: the n functions with the most self ops that have blocks */
export function topRegions(g: Graph, n: number): boolean[] {
	return g.fns.map((f, i) => i < n && f.blocks.length > 0);
}

/**
 * the region functions of a ranges file (one line per function, `0xlo-0xhi,...` as lift.ts takes them): a
 * function is a region when its entry lies in one of its ranges
 */
export function regionsFromRanges(g: Graph, text: string): boolean[] {
	const spans: [number, number][] = [];
	for (const line of text.split('\n'))
		for (const r of line.split(',')) {
			const m = r.trim().match(/^0x([0-9a-f]+)-0x([0-9a-f]+)$/);
			if (m) spans.push([parseInt(m[1]!, 16), parseInt(m[2]!, 16)]);
		}
	return g.fns.map((f) => f.blocks.length > 0 && spans.some(([lo, hi]) => Number(f.entry) >= lo && Number(f.entry) < hi));
}

const FLAGS = new Set(['--header', '--regions', '--ranges', '--model', '--depths', '--exits', '--expect']);

if (process.argv[1]?.endsWith('calltrees.ts')) {
	const args = process.argv.slice(2);
	const opt = (name: string, dflt: string) => (args.includes(name) ? args[args.indexOf(name) + 1]! : dflt);
	const [streamPath, dumpPath] = args.filter((a, i) => !a.startsWith('--') && !FLAGS.has(args[i - 1] ?? ''));
	if (!streamPath || !dumpPath)
		throw new Error('usage: calltrees.ts <stream> <dump.hot> [--header kb.h] [--regions 371] [--depths 1,2,3] [--exits file] [--expect 15693468]');
	const header = readFileSync(opt('--header', 'src/gmux/katybug/kb.h'), 'utf8');
	const op = Object.fromEntries(
		header
			.match(/enum kb_op\s*\{([\s\S]*?)\};/)![1]!
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.split(',')
			.map((s) => s.trim())
			.filter(Boolean)
			.map((name, i) => [name.replace(/^KB_/, ''), i])
	);
	const stream = parseStream(readFileSync(streamPath));
	const g = buildGraph(parse(readFileSync(dumpPath, 'utf8')), op, BigInt(stream.pcs[0]!));
	const ranges = opt('--ranges', '');
	const region = ranges ? regionsFromRanges(g, readFileSync(ranges, 'utf8')) : topRegions(g, Number(opt('--regions', '371')));
	const sc = scan(stream, g, region, opt('--model', 'direct-call') as Model);
	const expect = Number(opt('--expect', '15693468'));
	console.log(`dispatches ${sc.steps}, region entries ${sc.entries}, expected ${expect}, ratio ${(sc.entries / expect).toFixed(4)}`);
	console.log(`attributed call edges ${sc.calls.size}, unattributed indirect calls ${sc.unattributed}`);
	const children = childrenOf(sc);
	const depths = opt('--depths', '1,2,3').split(',').map(Number);
	const exitFile = opt('--exits', '');
	const exits = exitFile
		? readFileSync(exitFile, 'utf8')
				.split('\n')
				.map((l) => l.match(/exit: ([0-9a-f]+) (\d+)/))
				.filter((m): m is RegExpMatchArray => m !== null)
				.slice(0, 15)
				.map((m) => ({ pc: parseInt(m[1]!, 16), count: Number(m[2]) }))
		: [];
	const byEntries = [...sc.into.keys()].filter((f) => sc.region[f]).sort((a, b) => sc.into[b]! - sc.into[a]!);
	const roots = [...new Set([...byEntries.slice(0, 30), ...exits.map((e) => fnAt(g, e.pc)).filter((f) => f >= 0 && sc.region[f])])];
	console.log('kind,entry,depth,callees,tree_edges,entries_removed,cloned_ops,bytes_added,entries_per_kib');
	for (const root of roots)
		for (const d of depths) {
			const t = tree(sc, g, root, d, children);
			const bytes = t.ops * BYTES_PER_OP;
			console.log(`tree,0x${g.fns[root]!.entry.toString(16)},${d},${t.callees.length},${t.edges.size},${t.entries},${t.ops},${bytes.toFixed(0)},${(t.entries / (bytes / 1024)).toFixed(2)}`);
		}
	for (const d of depths)
		for (const k of [5, 15, 30, 100]) {
			const ts = byEntries.slice(0, k).map((r) => tree(sc, g, r, d, children));
			const edges = new Set<number>();
			const once = new Set<number>();
			let perTree = 0;
			for (const t of ts) {
				for (const e of t.edges) edges.add(e);
				for (const c of t.callees) once.add(c);
				perTree += t.ops;
			}
			const removed = [...edges].reduce((s, e) => s + entriesBetween(sc, Math.floor(e / KEY), e % KEY), 0);
			const onceOps = [...once].reduce((s, f) => s + g.fnOps[f]!, 0);
			console.log(`rollup,top ${k},${d},${removed},${((100 * removed) / expect).toFixed(2)}%,${(perTree * BYTES_PER_OP).toFixed(0)},${(onceOps * BYTES_PER_OP).toFixed(0)}`);
		}
	const leaves = [...sc.region.keys()]
		.filter((f) => sc.region[f] && !sc.caller[f])
		.map((f) => ({ f, ...leafOf(sc, g, f) }))
		.filter((l) => l.callers.length > 0)
		.sort((a, b) => b.entries - a.entries)
		.slice(0, 30);
	for (const l of leaves) {
		const bytes = l.ops * l.callers.length * BYTES_PER_OP;
		console.log(`leaf,0x${g.fns[l.f]!.entry.toString(16)},callers ${l.callers.length},${l.entries},${l.ops},${bytes.toFixed(0)},${(l.entries / (bytes / 1024)).toFixed(2)}`);
	}
	for (const e of exits) {
		const b = g.at(e.pc);
		console.log(`exit,0x${e.pc.toString(16)},census ${e.count},landing ${b < 0 ? 'not in dump' : sc.landing[b]}`);
	}
}
