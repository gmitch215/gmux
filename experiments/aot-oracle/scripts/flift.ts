import { readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { ending, functions, type Fn } from './functions.ts';
import { FALL, KB_ZERO, flagEffect, op, opName, parseText, rw, sccs, touches, unliftable, type Block, type Ins } from './region-ir.ts';

/**
 * The function-shaped lifter's plan: one guest function is one wasm function, its registers are locals, a guest call is a
 * direct call and an exit unwinds frame by frame (the contract is in the lift's results). This part reads an unfused,
 * untraced dump (fine-dumps.sh: every block ends at its first branch, call or return), splits it into functions
 * (functions.ts), and gives each function the register sets the contract needs:
 *
 * - `taken`: every general register (0-15) and the flags (16) the function or anything it calls directly reads or writes;
 *   an indirect call, a syscall or an op no lift can run takes all of them
 * - `params`: what a caller hands over, under two unwinding rules. `static`: a frame that unwinds stores all of `taken`,
 *   so it needs a defined value for each at every point it can leave. `mask`: it stores only what it has defined there and
 *   says so in a mask its callers read, so it needs what it reads first and what some path but not every path writes
 *   before a point it can leave
 * - `results`: every register it may write (a later exit of the caller reads them all); `restored` are the callee-saved
 *   ones it reads first and writes, which a guard at the return (loaded value equals entry value) can drop
 * - `flags`: whether some return site reads a flag, or can leave, before it writes all five
 *
 * `flift.ts --plan <fine.hot> [--names=<nm output>] [--pilot=<name|0xaddr>,...] [--callers=<depth>] [--sets] [--indirect]`
 *
 * `--indirect` runs a call through a register in the form when its target is a function of the set: such a function takes
 * and writes every register, hands every one to the callee and has every one defined after the call.
 *
 * `--cap=<IR ops>` (default 10000, 0 for none) leaves out a function of more ops: it runs in the interpreter, or in the lift's
 * regions, so no C function of the form needs more than a fixed compile budget (lift.ts cuts a region instead).
 *
 * `FLIFT_MUTATE` breaks one rule on purpose, so a check can show it fails: `params-rbw` hands a frame only what it reads
 * first under the static rule, `results-live` leaves a callee's writes out of its caller's, `callee-undef` forgets that a
 * callee's results are defined after the call, `prim-ret` that a prim the runtime ran returns what the function did not
 * write, `jump-leave` that a jump through a register can leave.
 */
const mutate = process.env.FLIFT_MUTATE ?? '';

export const FLAGS = 16;
const ALL = (1 << 17) - 1;
const bit = (r: number) => (r >= 0 && r < 16 ? 1 << r : 0);
const bits = (rs: number[]) => rs.reduce((m, r) => m | bit(r), 0);
export const count = (m: number) => {
	let n = 0;
	for (let v = m; v; v &= v - 1) n++;
	return n;
};
const GPR = ['rax', 'rcx', 'rdx', 'rbx', 'rsp', 'rbp', 'rsi', 'rdi', 'r8', 'r9', 'r10', 'r11', 'r12', 'r13', 'r14', 'r15', 'flags'];
export const names = (m: number) => GPR.filter((_, r) => m & (1 << r)).join(' ');
// rbx, rbp, r12-r15
const CALLEE_SAVED = bits([3, 5, 12, 13, 14, 15]);
// what prim.c's rows read (rcx, rdx, rbx, rsp, rsi, rdi, r8, r9, r14) and write (rax, rdx, rbx, rsp) on x86-64
const PRIM_R = bits([1, 2, 3, 4, 6, 7, 8, 9, 14]);
const PRIM_W = bits([0, 2, 3, 4]);
/** a prim at a function's entry is a call the runtime may run whole: then the function returns where it says */
export const primEntry = (b: Block, entry: bigint) => b.pc === entry && opName(b.ins[0]!.op) === 'PRIM';

export interface Effect {
	r: number;
	w: number;
	// an op the frame can leave at: a fault point, a helper, a syscall, an op the form does not lift
	exit: boolean;
}
export function effect(x: Ins): Effect {
	const name = opName(x.op);
	const { r, w } = rw(x);
	let rm = bits(r);
	let wm = bits(w);
	if (name === 'SSE' || name === 'X87' || name === 'X86STR') {
		const t = touches(x);
		rm |= bits(t.r);
		wm |= bits(t.w);
		if (t.flags) wm |= 1 << FLAGS;
	}
	if (name === 'X86MD') {
		rm |= bits([0, 2]);
		wm |= bits([0, 2]) | (1 << FLAGS);
	}
	// a library call the runtime runs itself (prim.c): it reads the argument registers and rsp, writes rax, rdx, rbx and rsp;
	// the frame hands it all of them, so a row that gives up leaves the frame with the values it had
	if (name === 'PRIM') return { r: PRIM_R | PRIM_W, w: PRIM_W, exit: true };
	// a syscall or an op no lift runs is an unwind before it: the interpreter runs it with the cpu complete
	if (name === 'SYSCALL' || unliftable.has(x.op)) return { r: 0, w: 0, exit: true };
	const fe = flagEffect(x, true);
	// a fault point stores the flags, which is a leave, not a read; a write of some flags keeps the others, so it reads them
	if (fe.use || name === 'BR' || (name === 'EXIT' && !(x.imm & 0x100n)) || (fe.may && fe.def !== FALL && mutate !== 'partial-flags')) rm |= 1 << FLAGS;
	if (fe.may) wm |= 1 << FLAGS;
	return { r: rm, w: wm, exit: fe.all };
}

export interface Plan {
	fn: Fn;
	name: string;
	// calls through a register run in the form (every register taken and written)
	indirect: boolean;
	taken: number;
	write: number;
	params: { static: number; mask: number };
	restored: number;
	flags: boolean;
	recursive: boolean;
	// what the mask rule has written on every path (must) and some path (may) where each block starts
	at: Map<bigint, readonly [number, number]>;
	// a jump table's block to the targets read from the binary, edges of the plan
	tables: Map<bigint, bigint[]>;
	backEdges: number;
	unlifted: number;
	callSites: number;
	// runs that unwind on the way: syscalls, calls through a register and calls into functions the dump never ran
	unwinds: bigint;
}

type End = ReturnType<typeof ending>;
const calleeOf = (b: Block) => BigInt.asUintN(64, b.ins.at(-2)!.imm);
const succ = (b: Block, end: End) =>
	end === 'call' || end === 'indirect-call' || end === 'fall' || end === 'syscall' ? [b.next] : end === 'jump' ? [b.target] : end === 'branch' ? [b.target, b.next] : [];

/** the flags at a return site are dead when its block writes all five before it reads one or reaches a point it can leave at */
export function flagsDeadAt(b: Block | undefined) {
	if (!b) return false;
	let def = 0;
	for (const x of b.ins) {
		const fe = flagEffect(x, true);
		if (fe.all || fe.use & ~def) return false;
		def |= fe.def;
		if (def === FALL) return true;
	}
	return false;
}

/**
 * functions by symbol: a block belongs to the last symbol at or below its pc, and a jump or branch to another function is a
 * tail call (in `callees`, so the sets stay transitive). functions.ts follows direct jumps instead, which hands a tail-called
 * function's blocks (musl's malloc and free are reached that way) to whichever caller it walked first
 */
export function bySymbols(blocks: Block[], names: Map<bigint, string>): Fn[] {
	const starts = [...names.keys()].sort((x, y) => (x < y ? -1 : 1));
	const owner = (pc: bigint) => {
		let lo = 0;
		let hi = starts.length;
		while (lo < hi) {
			const mid = (lo + hi) >> 1;
			if (starts[mid]! <= pc) lo = mid + 1;
			else hi = mid;
		}
		return lo ? starts[lo - 1]! : undefined;
	};
	const fns = new Map<bigint, Fn>();
	for (const b of blocks) {
		const entry = owner(b.pc);
		if (entry === undefined) continue;
		const fn = fns.get(entry) ?? fns.set(entry, { entry, blocks: [], self: 0n, lo: b.pc, hi: b.next, calls: 0n, callees: new Map(), indirect: 0n, syscalls: 0n, vector: 0n }).get(entry)!;
		fn.blocks.push(b);
		fn.self += b.runs * BigInt(b.ins.length);
		if (b.pc < fn.lo) fn.lo = b.pc;
		if (b.next > fn.hi) fn.hi = b.next;
		const end = ending(b, op);
		if (end === 'call') {
			fn.calls += b.runs;
			fn.callees.set(calleeOf(b), (fn.callees.get(calleeOf(b)) ?? 0n) + b.runs);
		} else if (end === 'indirect-call') {
			fn.calls += b.runs;
			fn.indirect += b.runs;
		}
		if (end === 'syscall') fn.syscalls += b.runs;
		for (const t of succ(b, end)) if (owner(t) !== entry && names.has(t)) fn.callees.set(t, (fn.callees.get(t) ?? 0n) + b.runs);
	}
	return [...fns.values()].sort((x, y) => (y.self > x.self ? 1 : y.self < x.self ? -1 : 0));
}

export type Bytes = (lo: bigint, hi: bigint) => Uint8Array | undefined;

/**
 * a jump table's targets inside its function: a table at a constant the block names, read as 4-byte offsets from its start
 * or 8-byte addresses until an entry lands outside the function. A wrong guess only adds edges, which keeps the plan sound
 */
export function tableTargets(b: Block, fn: Fn, data: Bytes): bigint[] {
	const inside = new Set(fn.blocks.map((x) => x.pc));
	const out = new Set<bigint>();
	const consts = new Set(b.ins.filter((x) => ['MOVI', 'LD', 'LDS'].includes(opName(x.op)) && x.imm > 0n).map((x) => BigInt.asUintN(64, x.imm)));
	for (const t of consts)
		for (const w of [4, 8])
			for (let i = 0n; i < 4096n; i++) {
				const e = data(t + i * BigInt(w), t + (i + 1n) * BigInt(w));
				if (!e) break;
				const dv = new DataView(e.buffer, e.byteOffset, w);
				const to = w === 4 ? BigInt.asUintN(64, t + BigInt(dv.getInt32(0, true))) : dv.getBigUint64(0, true);
				if (to < fn.lo || to >= fn.hi) break;
				if (inside.has(to)) out.add(to);
			}
	return [...out];
}

export function plan(blocks: Block[], names: Map<bigint, string> = new Map(), opts: { indirect?: boolean; data?: Bytes } = {}): Plan[] {
	const first = [...blocks].sort((x, y) => (x.pc < y.pc ? -1 : 1))[0]!.pc;
	const fns = names.size ? bySymbols(blocks, names) : functions(blocks, op, first);
	const byEntry = new Set(fns.map((f) => f.entry));
	const byPc = new Map(blocks.map((b) => [b.pc, b]));
	const ends = new Map(blocks.map((b) => [b.pc, ending(b, op)]));
	// functions.ts stops at a block another function claimed without naming the jump: one into its entry is a tail call
	if (!names.size)
		for (const fn of fns) {
			const inside = new Set(fn.blocks.map((b) => b.pc));
			for (const b of fn.blocks) for (const t of succ(b, ends.get(b.pc)!)) if (!inside.has(t) && byEntry.has(t)) fn.callees.set(t, (fn.callees.get(t) ?? 0n) + b.runs);
		}
	const plans = new Map<bigint, Plan>();
	for (const fn of fns) {
		// a call through a register in the form can reach any function of the set, so the frame takes every register
		const indirect = !!opts.indirect && fn.blocks.some((b) => ends.get(b.pc) === 'indirect-call');
		const own = indirect ? ALL : fn.blocks.reduce((m, b) => m | b.ins.reduce((n, x) => n | effect(x).r | effect(x).w, 0), 0);
		const wr = indirect ? ALL : fn.blocks.reduce((m, b) => m | b.ins.reduce((n, x) => n | effect(x).w, 0), 0);
		const inside = new Set(fn.blocks.map((b) => b.pc));
		plans.set(fn.entry, {
			fn,
			name: names.get(fn.entry) ?? `0x${fn.entry.toString(16)}`,
			indirect,
			taken: own,
			write: wr,
			params: { static: 0, mask: 0 },
			restored: 0,
			flags: false,
			recursive: fn.callees.has(fn.entry),
			at: new Map(),
			tables: new Map(opts.data ? fn.blocks.filter((b) => ends.get(b.pc) === 'computed-jump').map((b) => [b.pc, tableTargets(b, fn, opts.data!)]) : []),
			backEdges: fn.blocks.reduce((n, b) => n + succ(b, ends.get(b.pc)!).filter((t) => inside.has(t) && t <= b.pc).length, 0),
			unlifted: fn.blocks.reduce((n, b) => n + b.ins.filter((x) => unliftable.has(x.op)).length, 0),
			callSites: fn.blocks.filter((b) => ends.get(b.pc) === 'call' || ends.get(b.pc) === 'indirect-call').length,
			unwinds: fn.blocks.reduce((n, b) => n + b.runs * BigInt(['indirect-call', 'syscall'].includes(ends.get(b.pc)!) || (ends.get(b.pc) === 'call' && !byEntry.has(calleeOf(b))) ? 1 : 0), 0n)
		});
	}
	const callee = (pc: bigint) => plans.get(pc);
	// taken and write are transitive over direct calls; a call into a function the dump never ran unwinds instead
	for (let changed = true; changed; ) {
		changed = false;
		for (const p of plans.values())
			for (const [to] of p.fn.callees) {
				const q = callee(to);
				if (!q) continue;
				const t = p.taken | q.taken;
				const w = mutate === 'results-live' ? p.write : p.write | q.write;
				if (t !== p.taken || w !== p.write) [p.taken, p.write, changed] = [t, w, true];
			}
	}
	// a return site that reads a flag, or can leave, before it writes all five keeps the callee's flags; a tail call returns
	// to its caller's return sites
	const needFlags = new Set<bigint>();
	for (const b of blocks)
		if (ends.get(b.pc) === 'call' && !flagsDeadAt(byPc.get(b.next))) needFlags.add(calleeOf(b));
	// a call through a register that keeps the flags can reach a function entered more often than its direct edges say
	if (opts.indirect && blocks.some((b) => ends.get(b.pc) === 'indirect-call' && !flagsDeadAt(byPc.get(b.next)))) {
		const inflow = new Map<bigint, bigint>();
		for (const b of blocks) for (const t of [...succ(b, ends.get(b.pc)!), ...(ends.get(b.pc) === 'call' ? [calleeOf(b)] : [])]) inflow.set(t, (inflow.get(t) ?? 0n) + b.runs);
		for (const p of plans.values()) if ((byPc.get(p.fn.entry)?.runs ?? 0n) > (inflow.get(p.fn.entry) ?? 0n)) needFlags.add(p.fn.entry);
	}
	for (let changed = true; changed; ) {
		changed = false;
		for (const p of plans.values())
			if (needFlags.has(p.fn.entry))
				for (const t of tailCalls(p.fn, ends))
					if (plans.has(t) && !needFlags.has(t)) changed = !!needFlags.add(t);
	}
	for (const p of plans.values()) p.flags = !!(p.write & (1 << FLAGS)) && needFlags.has(p.fn.entry);
	// params under each rule, to a fixed point: a call reads the callee's params
	for (const rule of ['static', 'mask'] as const)
		for (let changed = true; changed; ) {
			changed = false;
			for (const p of plans.values()) {
				const got = paramsOf(p, rule, ends, callee) | p.params[rule];
				if (got !== p.params[rule]) [p.params[rule], changed] = [got, true];
			}
		}
	for (const p of plans.values()) p.restored = p.write & p.params.mask & CALLEE_SAVED;
	return [...plans.values()];
}

/** a function's params under a rule: forward must- and may-write over its blocks, entry empty */
function paramsOf(p: Plan, rule: 'static' | 'mask', ends: Map<bigint, End>, callee: (pc: bigint) => Plan | undefined) {
	const blocks = p.fn.blocks;
	const inside = new Set(blocks.map((b) => b.pc));
	const must = new Map<bigint, number>();
	const may = new Map<bigint, number>();
	// a syscall, a call through a register or a call into a function the dump never ran unwinds, so the frame does not reach
	// the block after it
	const unwinds = (b: Block) =>
		ends.get(b.pc) === 'syscall' || (ends.get(b.pc) === 'indirect-call' && !p.indirect) || (ends.get(b.pc) === 'call' && !callee(calleeOf(b)));
	const flow = (b: Block) => (unwinds(b) ? [] : (p.tables.get(b.pc) ?? succ(b, ends.get(b.pc)!)));
	const preds = new Map<bigint, bigint[]>();
	for (const b of blocks) for (const t of flow(b)) if (inside.has(t)) (preds.get(t) ?? preds.set(t, []).get(t)!).push(b.pc);
	// the return sites of those calls are entered from the cpu with everything loaded
	const reentry = new Set(blocks.filter(unwinds).map((b) => b.next));
	// a block a back edge enters polls at its start: a point the frame can leave at
	const polls = new Set(blocks.flatMap((b) => flow(b).filter((t) => inside.has(t) && t <= b.pc)));
	let need = 0;
	const leave = (mu: number, ma: number) => {
		if (mutate !== 'params-rbw') need |= (rule === 'static' ? p.taken : ma) & ~mu;
	};
	// a return hands back every result, so each must be defined there: written on every path, or handed in
	const results = resultsOf(p);
	const back = (mu: number) => {
		if (mutate !== 'ret-undef') need |= results & ~mu;
	};
	const walk = (b: Block, mu: number, ma: number, record: boolean) => {
		if (record && polls.has(b.pc)) leave(mu, ma);
		const end = ends.get(b.pc)!;
		const n = end === 'call' ? b.ins.length - 1 : b.ins.length;
		for (let i = 0; i < n; i++) {
			const e = effect(b.ins[i]!);
			if (record) need |= e.r & ~mu;
			if (record && e.exit) leave(mu, ma);
			// a prim the runtime ran returns from here, leaving every other register as it was
			if (record && i === 0 && primEntry(b, p.fn.entry) && mutate !== 'prim-ret') back(mu | e.w);
			mu |= e.w;
			ma |= e.w;
		}
		// a jump through a register to a block the switch below does not take leaves
		if (record && end === 'computed-jump' && mutate !== 'jump-leave') leave(mu, ma);
		const q = end === 'call' ? callee(calleeOf(b)) : undefined;
		if (record && q) need |= q.params[rule] & ~mu;
		// the callee may unwind, or the stack bound stops the call: this frame stores what the callee did not take
		if (record && (end === 'call' || end === 'indirect-call')) leave(mu, ma);
		// a callee returns everything it may write, so all of it is defined here after the call
		if (q) [mu, ma] = [mutate === 'callee-undef' ? mu : mu | q.write, ma | q.write];
		// a call through a register hands any callee every register, so all are defined there and after
		if (end === 'indirect-call' && p.indirect) {
			if (record) need |= p.taken & ~mu;
			[mu, ma] = [mu | p.taken, ma | p.taken];
		}
		if (record && end === 'ret') back(mu);
		// an edge out of the function: a tail call reads the callee's params and returns what it returns; any other leaves
		for (const t of flow(b))
			if (!inside.has(t) && record) {
				const q = callee(t);
				if (q) {
					need |= q.params[rule] & ~mu;
					back(mu | q.write);
				}
				leave(mu, ma);
			}
		return [mu, ma] as const;
	};
	const order = [...blocks].sort((x, y) => (x.pc < y.pc ? -1 : 1));
	const entry = p.fn.entry;
	// a predecessor not yet walked is left out of the meet (optimistic), so the fixed point is the greatest one
	const inputs = (b: Block) => {
		if (b.pc === entry) return [0, 0] as const;
		// no predecessor in the flow: a re-entry from the cpu, or a jump table's target, whose state is not known here
		if (!preds.has(b.pc)) return reentry.has(b.pc) ? ([ALL, 0] as const) : ([0, p.write] as const);
		const ps = preds.get(b.pc)!.filter((q) => must.has(q));
		return [ps.reduce((m, q) => m & must.get(q)!, ALL), ps.reduce((m, q) => m | may.get(q)!, 0)] as const;
	};
	for (let changed = true; changed; ) {
		changed = false;
		for (const b of order) {
			const [mu, ma] = walk(b, ...inputs(b), false);
			if (must.get(b.pc) !== mu || may.get(b.pc) !== ma) {
				must.set(b.pc, mu);
				may.set(b.pc, ma);
				changed = true;
			}
		}
	}
	for (const b of order) walk(b, ...inputs(b), true);
	if (rule === 'mask') p.at = new Map(order.map((b) => [b.pc, inputs(b)]));
	return need & p.taken;
}

/** what a frame hands back at a return: every register it may write, and the flags where a return site needs them */
export const resultsOf = (p: Plan) => p.write & ~(p.flags ? 0 : 1 << FLAGS);

/** the jumps out of a function into another function's entry */
function tailCalls(fn: Fn, ends: Map<bigint, End>) {
	const inside = new Set(fn.blocks.map((b) => b.pc));
	return fn.blocks.flatMap((b) => {
		const e = ends.get(b.pc)!;
		return e === 'call' || e === 'indirect-call' ? [] : succ(b, e).filter((t) => !inside.has(t) && fn.callees.has(t));
	});
}

/** the pilot: named functions, everything they call (a call that leaves the form unwinds), and callers up to depth */
export function pilot(plans: Plan[], roots: string[], depth: number) {
	if (roots.includes('*')) return plans;
	const byEntry = new Map(plans.map((p) => [p.fn.entry, p]));
	const want = new Set(plans.filter((p) => roots.includes(p.name) || roots.includes(`0x${p.fn.entry.toString(16)}`)).map((p) => p.fn.entry));
	const down = [...want];
	while (down.length) for (const [to] of byEntry.get(down.pop()!)?.fn.callees ?? []) if (byEntry.has(to) && !want.has(to)) want.add(to), down.push(to);
	let ring = new Set(want);
	for (let d = 0; d < depth; d++) {
		const up = new Set<bigint>();
		for (const p of plans) if (!want.has(p.fn.entry) && [...p.fn.callees.keys()].some((t) => ring.has(t))) up.add(p.fn.entry);
		up.forEach((e) => want.add(e));
		ring = up;
	}
	return plans.filter((p) => want.has(p.fn.entry));
}

// #region emit
export interface EmitOptions {
	// functions inlined into their callers (leaves only)
	inline: Set<string>;
	// the guest's code bytes in [lo, hi), for the guard; undefined when they are not in the file
	code: (lo: bigint, hi: bigint) => Uint8Array | undefined;
	// lift.ts output built into the same file, whose regions give the lifted functions' blocks up
	lift?: string;
	// loads and stores straight to the identity window where flift.h's page table allows them
	identity?: boolean;
	// files to write the functions across (the first holds the tables), so no one compile holds them all
	parts?: number;
	// the lift's output was lifted with --epochs: the files without it need aot.h's AOT_EPOCHS too
	epochs?: boolean;
	// the entry form's return enters the caller's entry form itself when the return address is one, instead of kb_run
	chain?: boolean;
	// a function of more IR ops than this stays out (the interpreter, or the lift's regions, run it), so no C function of the
	// form needs more than a fixed compile budget; 0 or none keeps every function
	cap?: number;
}

// the same budget as lift.ts's --cap: a C function of 10,000 ops compiles for wasm32 in about 3 GB
const DEFAULT_CAP = 10000;
const hex = (v: bigint) => `0x${BigInt.asUintN(64, v).toString(16)}ull`;
const fnv = (bytes: Uint8Array) => {
	let h = 0xcbf29ce484222325n;
	for (const v of bytes) h = BigInt.asUintN(64, (h ^ BigInt(v)) * 0x100000001b3n);
	return h;
};
const FB = 1 << FLAGS;
const list = (m: number) => [...Array(16).keys()].filter((r) => m & (1 << r));
const FLD = ['n', 'z', 'c', 'v', 'p'];

/**
 * C for the set: per function a direct form (`fl_<k>`: params in, every result and the address its `ret` loaded out as one
 * multi-value struct) and an entry form (`fl_<k>_at`, run.c's `b->aot`: everything it takes loaded from the cpu, entered
 * at any of its blocks). The `kb_aot_attach` it defines wraps lift.ts's, so the regions give the set's blocks up.
 *
 * `identity` runs a load or store inside one page the page table allows through `AOT_HOST` with no cache; the rest take the
 * cached path. Built without -DKB_IDENTITY -DKB_WINDOW=<bytes> no page is allowed and every access takes the cached path.
 *
 * `FLIFT_MUTATE=inband` reads a zero `ret` address as unwinding, `noguard` drops a callee-saved register from the results
 * without comparing it with its entry value; under `identity`, `window` drops the page check, `cross` the check that the
 * access stays in its page, and `wperm` lets a store through a page a load may read; `ind-index` takes the next function
 * for a call through a register to an address that is no function's entry, `ind-results` drops what such a callee returns;
 * under `chain`, `chain-signal` enters the caller's entry form with a signal waiting.
 */
export function emit(all: Block[], set: Plan[], o: EmitOptions) {
	return emitFiles(all, set, { ...o, parts: 1 })[0]!;
}

/**
 * `emit` as `o.parts` files: the first holds the tables, kb_aot_attach and the state every file shares (aot.h's AOT_MAIN),
 * the others (AOT_PART) the functions, spread by size. A function is a hidden symbol instead of a static one; an inline
 * leaf is written into every file
 */
export function emitFiles(all: Block[], set: Plan[], o: EmitOptions): string[] {
	if ((o.parts ?? 1) > 1 && o.lift && o.epochs === undefined) throw new Error('a split with a lift needs to know whether it was lifted with --epochs');
	// a function the form cannot run stays out (and one with no block run, which functions.ts can give without names); a call
	// into it unwinds
	for (let keep = set.filter((p) => p.fn.blocks.length); ; ) {
		try {
			return emitSet(all, keep, o);
		} catch (e) {
			const bad = keep.find((p) => String((e as Error).message).startsWith(`${p.name}: `));
			if (!bad || keep.length === 1) throw e;
			console.error(`flift: left out ${(e as Error).message}`);
			keep = keep.filter((p) => p !== bad);
		}
	}
}

function emitSet(all: Block[], set: Plan[], o: EmitOptions) {
	const ends = new Map(all.map((b) => [b.pc, ending(b, op)]));
	const byPcAll = new Map(all.map((b) => [b.pc, b]));
	// every block is an entry but one that would leave before its first op: kb_run would enter it again at once
	const entry = (b: Block) => {
		const x = b.ins.find((y) => opName(y.op) !== 'PC');
		return !!x && !(opName(x.op) === 'SYSCALL' || unliftable.has(x.op));
	};
	const byEntry = new Map(set.map((p, k) => [p.fn.entry, k]));
	const cname = (k: number) => `fl_${k}_${set[k]!.name.replace(/\W/g, '_')}`;
	// calls inside a cycle of the set count against the depth bound
	const idx = set.map((_, k) => k);
	const comp = new Map<number, number>();
	sccs(
		idx,
		set.map((p) => [...p.fn.callees.keys()].map((t) => byEntry.get(t)).filter((k): k is number => k !== undefined))
	).forEach((c, n) => c.forEach((k) => comp.set(k, n)));
	const cyclic = (from: number, to: number) => comp.get(from) === comp.get(to) && (from !== to || set[from]!.recursive);
	const split = (o.parts ?? 1) > 1;
	const HID = '__attribute__((visibility("hidden")))';
	const ST = split ? HID : 'static';
	// what every file of a split declares, and what only the function files hold
	const decl: string[] = [];
	const partDecl: string[] = [];
	// the lift's output first: it sets the aot.h options (--epochs) it was lifted with
	const out: string[] = [...(split ? ['#define AOT_MAIN 1'] : []), ...(o.lift ? [] : ['#include "flift.h"'])];
	const D = split ? decl : out;
	if (o.lift)
		out.push(
			'#define kb_aot_attach kb_aot_attach_lift',
			'#define kb_aot_detach kb_aot_detach_lift',
			`#include "${o.lift}"`,
			'#undef kb_aot_attach',
			'#undef kb_aot_detach',
			'#include "flift.h"',
			'static void fl_lift_drop(struct kb_block* b) {',
			'\tfor (int r = 0; r < (int) (sizeof aot_n / sizeof *aot_n); r++)',
			'\t\tfor (int i = 0; i < aot_n[r]; i++)',
			'\t\t\tif (aot_blk[r][i] == b) {',
			'\t\t\t\taot_ok[r][i] = 0;',
			'\t\t\t\taot_blk[r][i] = NULL;',
			'\t\t\t}',
			'}',
			''
		);
	else out.push('static void kb_aot_attach_lift(struct kb_cpu* cpu, struct kb_block* b) { (void) cpu; (void) b; }', 'static void kb_aot_detach_lift(struct kb_block* b) { (void) b; }', '');
	const info = set.map((p, k) => {
		const params = list(p.params.mask);
		const res = list(resultsOf(p) & ~p.restored);
		const blocks = [...p.fn.blocks].sort((x, y) => (x.pc < y.pc ? -1 : 1));
		const ops = blocks.reduce((n, b) => n + b.ins.length, 0);
		if (o.cap && ops > o.cap) throw new Error(`${p.name}: ${ops} IR ops in ${blocks.length} blocks, over the cap of ${o.cap}`);
		const lo = blocks[0]!.pc;
		const hi = blocks.reduce((m, b) => (b.next > m ? b.next : m), lo);
		const bytes = o.code(lo, hi);
		if (!bytes) throw new Error(`${p.name}: no code bytes at ${hex(lo)}`);
		// a function the dump only entered past its start (one symbol for two entry points) has no block to call
		if (!blocks.some((b) => b.pc === p.fn.entry)) throw new Error(`${p.name}: no block at its entry`);
		const inline = o.inline.has(p.name) && !p.fn.callees.size;
		return { p, k, params, fin: !!(p.params.mask & FB), res, fout: p.flags, blocks, lo, hi, hash: fnv(bytes), inline };
	});
	const linkage = (inline: boolean) => (inline ? 'static inline __attribute__((always_inline))' : `${ST} __attribute__((noinline))`);
	for (const f of info) {
		const n = cname(f.k);
		D.push(`struct ${n}_res {`, '\tuint64_t pc;', ...f.res.map((r) => `\tuint64_t g${r};`), ...(f.fout ? ['\tint n, z, c, v, p;'] : []), '};');
		const args = ['struct kb_cpu* cpu', ...f.params.map((r) => `uint64_t g${r}`), ...(f.fin ? FLD.map((x) => `int i${x}`) : [])];
		D.push(`${linkage(f.inline)} struct ${n}_res ${n}(${args.join(', ')});`);
		D.push(`${ST} uint64_t ${n}_at(struct kb_cpu* cpu, uint64_t pc);`);
		if (split) decl.push(`extern ${HID} uint32_t ${n}_gen;`, `${HID} int ${n}_ok(struct kb_cpu* cpu);`, '');
		out.push(`${ST} uint32_t ${n}_gen = ~0u;`);
		out.push(`${ST} __attribute__((noinline)) int ${n}_ok(struct kb_cpu* cpu) {`, `\tif (!kb_code_is(cpu, ${hex(f.lo)}, ${f.hi - f.lo}u, ${hex(f.hash)})) return 0;`, `\t${n}_gen = cpu->codegen;`, '\treturn 1;', '}', '');
	}
	if (o.chain) D.push(`${ST} uint64_t fl_chain(struct kb_cpu* cpu, uint64_t pc);`);
	// a call through a register: the set's functions by entry, each behind one signature that passes every register in an array
	const indirect = set.some((p) => p.indirect);
	const byPcInfo = [...info].sort((x, y) => (x.p.fn.entry < y.p.fn.entry ? -1 : 1));
	if (indirect) {
		const N = byPcInfo.length;
		for (const f of info) D.push(`${ST} uint64_t ${cname(f.k)}_ind(struct kb_cpu* cpu, uint64_t* g, struct aot_fl* f);`);
		// a split writes the tables into each function file, where a file with no call through a register leaves them unused
		const S = split ? 'static __attribute__((unused))' : 'static';
		(split ? partDecl : out).push(
			`${S} const uint64_t fl_fpc[${N}] = {${byPcInfo.map((f) => hex(f.p.fn.entry)).join(', ')}};`,
			`${S} uint64_t (*const fl_ind[${N}])(struct kb_cpu*, uint64_t*, struct aot_fl*) = {${byPcInfo.map((f) => `${cname(f.k)}_ind`).join(', ')}};`,
			`${S} uint32_t* const fl_genp[${N}] = {${byPcInfo.map((f) => `&${cname(f.k)}_gen`).join(', ')}};`,
			`${S} int (*const fl_okp[${N}])(struct kb_cpu*) = {${byPcInfo.map((f) => `${cname(f.k)}_ok`).join(', ')}};`,
			`${S} const uint32_t fl_tak[${N}] = {${byPcInfo.map((f) => `${f.p.taken}u`).join(', ')}};`,
			// the flags after the call are known: the callee returns them or never writes them
			`${S} const uint8_t fl_fout[${N}] = {${byPcInfo.map((f) => (f.fout || !(f.p.write & FB) ? 1 : 0)).join(', ')}};`,
			`${S} int fl_find(uint64_t pc) {`,
			`\tint lo = 0, hi = ${N};`,
			'\twhile (lo < hi) {',
			'\t\tint mid = (lo + hi) / 2;',
			'\t\tif (fl_fpc[mid] < pc) lo = mid + 1; else hi = mid;',
			'\t}',
			`\treturn lo < ${N}${mutate === 'ind-index' ? '' : ' && fl_fpc[lo] == pc'} ? lo : -1;`,
			'}',
			''
		);
	}
	let site = 0;
	// the identity window's check: the page allows the access and the access stays in that page
	const idOk = (w: number, k: number) => (mutate === 'window' ? '1' : `FL_ID(va, ${mutate === 'cross' ? 1 : w}, ${k})`);
	const body = (f: (typeof info)[number], at: boolean) => {
		const { p, k } = f;
		const n = cname(k);
		const L: string[] = [];
		const inside = new Set(f.blocks.map((b) => b.pc));
		const taken = list(p.taken);
		const usets = new Map<number, string>();
		const vsets = new Map<number, string>();
		const U = (m: number) => (at ? 'UA' : (usets.get(m) ?? usets.set(m, `U${usets.size}`).get(m)!));
		const V = (m: number) => (at ? 'VA' : (vsets.get(m) ?? vsets.set(m, `V${vsets.size}`).get(m)!));
		const leave = (pc: string, m: number) => `{ fpc = ${pc}; goto ${U(m)}; }`;
		const reg = (r: number) => (r === KB_ZERO ? '(uint64_t) 0' : `g${r}`);
		const dst = (r: number) => (r === KB_ZERO ? 'sink' : `g${r}`);
		const poll = (pc: bigint, m: number) => `if (__builtin_expect(*kb_pending_flag, 0)) ${leave(hex(pc), m)}`;
		// a call into the set: the callee's guard and the depth bound, then the call; a mismatched address is an unwind or a
		// return somewhere else, after which this frame stores what it holds
		const callInto = (to: number, ma: number, back: bigint | undefined) => {
			const q = info[to]!;
			const c = cname(to);
			const deep = cyclic(k, to);
			const lines = [`\tif (__builtin_expect(${c}_gen != cpu->codegen, 0) && !${c}_ok(cpu)) ${leave(hex(q.p.fn.entry), ma)}`];
			if (deep) lines.push(`\tif (__builtin_expect(fl_depth >= FLIFT_DEPTH, 0)) ${leave(hex(q.p.fn.entry), ma)}`, '\tfl_depth++;');
			lines.push(`\tFL_COUNT(1, 1);`, `\t{ struct ${c}_res r = ${c}(${['cpu', ...q.params.map(reg), ...(q.fin ? FLD.map((x) => `f.${x}`) : [])].join(', ')});`);
			if (deep) lines.push('\t  fl_depth--;');
			const take = [...q.res.map((r) => `g${r} = r.g${r};`), ...(q.fout ? [`f = (struct aot_fl) {r.n, r.z, r.c, r.v, r.p};`] : [])].join(' ');
			const after = ma | q.p.write;
			if (back === undefined) return { lines, take, after };
			const unwinding = mutate === 'inband' ? 'r.pc == 0' : 'fl_unwind';
			lines.push(`\t  if (__builtin_expect(r.pc != ${hex(back)}, 0)) { if (${unwinding}) goto ${V(ma)}; ${take} ${leave('r.pc', after)} }`, `\t  ${take} }`);
			return { lines, take, after };
		};
		const tail = (to: number, ma: number) => {
			const { lines, take, after } = callInto(to, ma, undefined);
			lines.push(`\t  if (__builtin_expect(r.pc == 0 && fl_unwind, 0)) goto ${V(ma)};`, `\t  ${take}`, ...ret('r.pc', after).map((l) => `\t ${l}`), '\t}');
			return lines;
		};
		// a return: the callee-saved registers the results leave out must hold what they held on entry
		let chained = false;
		const ret = (ra: string, ma: number) => {
			if (at && o.chain) chained = true;
			if (at) return [`\t{ fpc = ${ra}; goto ${o.chain ? 'RA' : 'UA'}; }`];
			const guard = mutate === 'noguard' ? [] : list(p.restored).map((r) => `g${r} != e${r}`);
			const fields = [ra, ...f.res.map((r) => `g${r}`), ...(f.fout ? FLD.map((x) => `f.${x}`) : [])];
			return [...(guard.length ? [`\tif (__builtin_expect(${guard.join(' || ')}, 0)) ${leave(ra, ma)}`] : []), `\treturn (struct ${n}_res) {${fields.join(', ')}};`];
		};
		const edge = (from: bigint, to: bigint, ma: number) => {
			if (inside.has(to)) return to <= from ? [`\t${poll(to, ma)}`, `\tgoto B${to.toString(16)};`] : [`\tgoto B${to.toString(16)};`];
			const t = byEntry.get(to);
			if (t !== undefined) return tail(t, ma);
			return [`\t${leave(hex(to), ma)}`];
		};
		for (const b of f.blocks) {
			let [mu, ma] = p.at.get(b.pc) ?? [0, p.write];
			const end = ends.get(b.pc)!;
			const last = b.ins.length - 1;
			const drop = end === 'call' || end === 'indirect-call' || end === 'ret' || end === 'computed-jump' || end === 'jump' ? 1 : 0;
			const pcs = b.pcs;
			let ipc = b.pc;
			const insns = pcs ? new Set(pcs).size : Math.max(1, b.ins.filter((x) => opName(x.op) === 'PC').length);
			L.push(`B${b.pc.toString(16)}: {`, `\tFL_COUNT(0, ${insns});`);
			let left = false;
			for (let i = 0; i < b.ins.length - drop && !left; i++) {
				const x = b.ins[i]!;
				if (pcs) ipc = BigInt.asUintN(64, b.pc + BigInt(pcs[i]!));
				const name = opName(x.op);
				const e = effect(x);
				const [A, B, C, W, D] = [reg(x.a), reg(x.b), reg(x.c), x.w, dst(x.a)];
				const first = !pcs || i === 0 || pcs[i - 1] !== pcs[i];
				const fault = (m: number) => `{ cpu->ipc = ${hex(ipc)}; ${leave(hex(b.pc), m)} }`;
				// the ret instruction's first op: a callee that moved the code generation leaves before it
				if (end === 'ret' && !at && first && pcs && pcs[i] === pcs[last]) L.push(`\tif (__builtin_expect(${n}_gen != cpu->codegen, 0)) ${leave(hex(ipc), ma)}`);
				if (name === 'PRIM' && i === 0 && primEntry(b, p.fn.entry)) {
					// the cpu holds what the row reads; a row that gave up leaves them for the function's own code
					const rw = list(PRIM_R | PRIM_W);
					const after = ma | PRIM_W;
					L.push(
						`\t{ uint64_t nx = 0; ${rw.map((r) => `cpu->r[${r}] = g${r};`).join(' ')}`,
						`\t  int done = kb_prim(cpu, ${Number(x.imm)}, &nx);${o.identity ? ' FL_PAGES(cpu);' : ''}`,
						`\t  ${list(PRIM_W).map((r) => `g${r} = cpu->r[${r}];`).join(' ')}`,
						`\t  if (done) {`,
						...(at ? [] : [`\t  if (__builtin_expect(${n}_gen != cpu->codegen, 0)) ${leave('nx', after)}`]),
						...ret('nx', after).map((l) => `\t ${l}`),
						'\t  } }'
					);
					[mu, ma] = [mu | PRIM_W, after];
					continue;
				}
				if (name === 'SYSCALL' || unliftable.has(x.op)) {
					if (!first) throw new Error(`${p.name}: ${name} inside an instruction at ${hex(ipc)}`);
					L.push(`\t${leave(hex(ipc), ma)}`);
					left = true;
					break;
				}
				switch (name) {
					case 'MOVI': L.push(`\t${D} = ${hex(x.imm)};`); break;
					case 'MOV': L.push(`\t${D} = ${B};`); break;
					case 'ADD': L.push(`\t${D} = ${B} + ${C};`); break;
					case 'SUB': L.push(`\t${D} = ${B} - ${C};`); break;
					case 'AND': L.push(`\t${D} = ${B} & ${C};`); break;
					case 'OR': L.push(`\t${D} = ${B} | ${C};`); break;
					case 'XOR': L.push(`\t${D} = ${B} ^ ${C};`); break;
					case 'SHL': L.push(`\t${D} = ${C} >= 64 ? 0 : ${B} << ${C};`); break;
					case 'SHR': L.push(`\t${D} = ${C} >= 64 ? 0 : ${B} >> ${C};`); break;
					case 'SAR': L.push(`\t${D} = (uint64_t) ((int64_t) ${B} >> (${C} >= 64 ? 63 : ${C}));`); break;
					case 'ROR': L.push(`\t{ uint64_t v = ${B} & aot_mask(${W}), s = ${C} % ${8 * W}u; ${D} = s ? ((v >> s) | (v << (${8 * W} - s))) & aot_mask(${W}) : v; }`); break;
					case 'MUL': L.push(`\t${D} = ${B} * ${C};`); break;
					case 'UMULH': L.push(`\t${D} = kb_umulh(${B}, ${C});`); break;
					case 'SMULH': L.push(`\t${D} = kb_smulh(${B}, ${C});`); break;
					case 'UDIV': L.push(`\t${D} = ${C} ? ${B} / ${C} : 0;`); break;
					case 'SDIV': L.push(`\t${D} = ${C} ? ((int64_t) ${B} == INT64_MIN && (int64_t) ${C} == -1 ? ${B} : (uint64_t) ((int64_t) ${B} / (int64_t) ${C})) : 0;`); break;
					case 'UREM': L.push(`\t${D} = ${C} ? ${B} % ${C} : ${B};`); break;
					case 'SREM': L.push(`\t${D} = ${C} ? ((int64_t) ${C} == -1 ? 0 : (uint64_t) ((int64_t) ${B} % (int64_t) ${C})) : ${B};`); break;
					case 'ZEXT': L.push(`\t${D} = ${B} & aot_mask(${W});`); break;
					case 'SEXT': L.push(`\t${D} = (uint64_t) aot_sext(${B}, ${W});`); break;
					case 'INS': L.push(`\t{ uint64_t m = aot_mask(${W}) << ${x.imm}; ${D} = (${A} & ~m) | ((${B} << ${x.imm}) & m); }`); break;
					case 'LD':
					case 'LDS': {
						// the interpreter writes a faulting load's destination before it checks, so the leave stores it
						const v = name === 'LDS' ? `(uint64_t) aot_sext(v, ${W})` : 'v';
						if (o.identity) {
							L.push(
								`\t{ uint64_t va = ${B} + ${hex(x.imm)}, v = 0;`,
								`\t  int slow = FL_LD(${site++}, va, ${W}, &v, ${idOk(W, 1)});`,
								`\t  ${D} = ${v};`,
								`\t  if (slow && cpu->fault) ${fault(ma | e.w)} }`
							);
							break;
						}
						L.push(
							`\t{ uint64_t va = ${B} + ${hex(x.imm)}, v = 0; struct kb_ic* q = &fl_ic[${site++}];`,
							`\t  int slow = __builtin_expect(FL_SLOW(q, gen, va, ${W}), 0);`,
							`\t  if (slow) v = FL_LOAD(cpu, q, va, ${W}); else memcpy(&v, q->host + (va - q->lo), ${W});`,
							`\t  ${D} = ${v};`,
							`\t  if (slow && cpu->fault) ${fault(ma | e.w)} }`
						);
						break;
					}
					case 'ST':
						if (o.identity) {
							L.push(
								`\t{ uint64_t va = ${B} + ${hex(x.imm)}, v = ${A};`,
								`\t  if (FL_ST(${site++}, va, ${W}, &v, ${idOk(W, mutate === 'wperm' ? 1 : 2)}) && cpu->fault) ${fault(ma)} }`
							);
							break;
						}
						L.push(
							`\t{ uint64_t va = ${B} + ${hex(x.imm)}, v = ${A}; struct kb_ic* q = &fl_ic[${site++}];`,
							`\t  if (__builtin_expect(FL_SLOW(q, gen, va, ${W}), 0)) { FL_STORE(cpu, q, va, v, ${W}); if (cpu->fault) ${fault(ma)} }`,
							`\t  else memcpy(q->host + (va - q->lo), &v, ${W}); }`
						);
						break;
					case 'RESOLVE': break;
					case 'FLAGS': L.push(`\taot_flags(&f, ${x.imm}, ${B}, ${C}, ${A}, ${W});`); break;
					case 'SETCC': L.push(`\t${D} = (uint64_t) aot_cond(&f, ${x.imm});`); break;
					case 'SEL': L.push(`\t${D} = aot_cond(&f, ${x.imm}) ? ${B} : ${C};`); break;
					case 'BR': L.push(`\tif (aot_cond(&f, ${x.imm})) {`, ...edge(b.pc, b.target, ma | e.w), '\t}'); break;
					case 'BRZ': L.push(`\tif ((${A} != 0) == ${x.imm !== 0n ? 1 : 0}) {`, ...edge(b.pc, b.target, ma | e.w), '\t}'); break;
					case 'EXIT': {
						const to = BigInt.asUintN(64, b.pc + BigInt.asIntN(32, x.imm >> 16n));
						const cond = x.imm & 0x100n ? `(${A} == 0) == ${x.imm & 1n ? 0 : 1}` : `aot_cond(&f, ${x.imm & 0xffn})`;
						L.push(`\tif (${cond}) {`, ...edge(b.pc, to, ma | e.w), '\t}');
						break;
					}
					case 'JMP': L.push(`\t${leave(B, ma)}`); left = true; break;
					case 'PC': ipc = x.imm; break;
					case 'CARRY': L.push(`\t${D} = (uint64_t) f.c;`); break;
					case 'BSWAP': L.push(`\t${D} = __builtin_bswap64(${B}) >> ${64 - 8 * W};`); break;
					case 'CLZ': L.push(`\t{ uint64_t v = ${B} & aot_mask(${W}); ${D} = v ? (uint64_t) (__builtin_clzll(v) - ${64 - 8 * W}) : ${8 * W}u; }`); break;
					case 'CTZ': L.push(`\t{ uint64_t v = ${B} & aot_mask(${W}); ${D} = v ? (uint64_t) __builtin_ctzll(v) : ${8 * W}u; }`); break;
					case 'POPCNT': L.push(`\t${D} = (uint64_t) __builtin_popcountll(${B} & aot_mask(${W}));`); break;
					case 'FSBASE': L.push(`\t${D} = cpu->fs;`); break;
					case 'X86MD': L.push(`\tif (aot_muldiv(&g0, &g2, &f, ${x.imm}, ${W}, ${B})) { cpu->fault = "divide error"; cpu->fault_sig = 8; ${fault(ma)} }`); break;
					case 'X86SHD':
						L.push(
							`\t{ uint64_t m = aot_mask(${W}), v = ${A} & m, in = ${B} & m, s = ${C}, o, cf;`,
							`\t  if (s) { ${x.imm === 0n ? `o = s == ${8 * W} ? in : ((v << s) | (in >> (${8 * W} - s))) & m; cf = (v >> (${8 * W} - s)) & 1;` : `o = ((v >> s) | (in << (${8 * W} - s))) & m; cf = (v >> (s - 1)) & 1;`}`,
							`\t    ${D} = o; aot_flags(&f, KB_F_LOGIC, o, o, o, ${W}); f.c = (int) cf; } }`
						);
						break;
					case 'X86FLAGS':
						if (x.imm === 0n) L.push(`\t${D} = 0x202 | (uint64_t) f.c | ((uint64_t) f.p << 2) | ((uint64_t) f.z << 6) | ((uint64_t) f.n << 7) | ((uint64_t) cpu->df << 10) | ((uint64_t) f.v << 11);`);
						else if (x.imm === 1n) L.push(`\t{ uint64_t v = ${A}; f.c = (int) (v & 1); f.p = (int) ((v >> 2) & 1); f.z = (int) ((v >> 6) & 1); f.n = (int) ((v >> 7) & 1); f.v = (int) ((v >> 11) & 1); cpu->df = (int) ((v >> 10) & 1); }`);
						else L.push(`\t${['f.c = !f.c;', 'f.c = 0;', 'f.c = 1;', 'cpu->df = 0;'][Number(x.imm) - 2] ?? 'cpu->df = 1;'}`);
						break;
					case 'SSE':
					case 'X87':
					case 'X86STR': {
						// a helper reads and writes the cpu: what it touches goes there and comes back
						const t = touches(x);
						const rs = [...new Set([...t.r, ...t.w])].filter((r) => r !== KB_ZERO);
						const ws = [...new Set(t.w)].filter((r) => r < 16);
						const call = name === 'X86STR' ? `kb_aot_string(cpu, ${x.imm}, ${W}, ${x.c});` : `if (${name === 'SSE' ? 'kb_sse' : 'kb_x87'}(cpu, &fl_ins[${insSite(x)}]) && !cpu->fault) { cpu->fault = "unknown ${name.toLowerCase()} instruction"; cpu->fault_sig = 4; }`;
						L.push(
							`\t${rs.map((r) => `cpu->r[${r}] = g${r};`).join(' ')}${t.flags ? ' cpu->n = f.n; cpu->z = f.z; cpu->c = f.c; cpu->v = f.v; cpu->p = f.p;' : ''}`,
							`\t${call}`,
							`\t${ws.map((r) => `g${r} = cpu->r[${r}];`).join(' ')}${t.flags ? ' f = (struct aot_fl) {cpu->n, cpu->z, cpu->c, cpu->v, cpu->p};' : ''}`,
							`\tif (cpu->fault) ${fault(ma | e.w)}`
						);
						break;
					}
					default:
						throw new Error(`${p.name}: no lifting for ${name}`);
				}
				mu |= e.w;
				ma |= e.w;
			}
			if (left) {
				L.push('}');
				continue;
			}
			const tgt = end === 'call' || end === 'indirect-call' || end === 'jump' || end === 'ret' || end === 'computed-jump' ? b.ins[last]! : undefined;
			if (end === 'call') {
				const to = byEntry.get(calleeOf(b));
				if (to === undefined) L.push(`\t${leave(hex(calleeOf(b)), ma)}`);
				else {
					const { lines, after } = callInto(to, ma, b.next);
					L.push(...lines, ...edge(b.pc, b.next, after));
				}
			} else if (end === 'indirect-call' && p.indirect) {
				// the target is a function of the set that takes no register this frame does not hold, its code is current
				// and the depth bound allows it; every register goes in and comes back through the array
				const T = p.taken;
				const flagsBack = !flagsDeadAt(byPcAll.get(b.next));
				const t = list(T);
				L.push(
					`\t{ uint64_t t = ${reg(tgt!.b)}; int k = fl_find(t);`,
					`\t  if (__builtin_expect(k < 0${T !== ALL ? ` || (fl_tak[k] & ~${T}u)` : ''}${flagsBack ? ' || !fl_fout[k]' : ''}, 0)) ${leave('t', ma)}`,
					`\t  if (__builtin_expect(*fl_genp[k] != cpu->codegen, 0) && !fl_okp[k](cpu)) ${leave('t', ma)}`,
					`\t  if (__builtin_expect(fl_depth >= FLIFT_DEPTH, 0)) ${leave('t', ma)}`,
					'\t  fl_depth++;',
					'\t  FL_COUNT(1, 1);',
					`\t  uint64_t ga[16]; struct aot_fl fa = f; ${t.map((r) => `ga[${r}] = g${r};`).join(' ')}`,
					'\t  uint64_t rpc = fl_ind[k](cpu, ga, &fa);',
					'\t  fl_depth--;',
					`\t  ${t.map((r) => `g${r} = ga[${r}];`).join(' ')}${T & FB ? ' f = fa;' : ''}`,
					`\t  if (__builtin_expect(rpc != ${hex(b.next)}, 0)) { if (fl_unwind) goto ${V(ma)}; ${leave('rpc', ma | T)} } }`,
					...edge(b.pc, b.next, ma | T)
				);
			} else if (end === 'jump') L.push(...edge(b.pc, BigInt.asUintN(64, b.ins.at(-2)!.imm), ma));
			else if (end === 'ret') L.push(...ret(reg(tgt!.b), ma));
			else if (end === 'computed-jump') {
				// a jump table: a block of this function whose entry state this path meets (it has written what the block assumes
				// written, and no more than the block may store), else a leave
				const table = p.tables.get(b.pc);
				const ok = f.blocks.filter((t) => {
					if (table?.length && !table.includes(t.pc)) return false;
					const [tmu, tma] = p.at.get(t.pc) ?? [0, p.write];
					return (mu & tmu) === tmu && (ma & ~tma) === 0;
				});
				L.push(
					`\tswitch (${reg(tgt!.b)}) {`,
					...ok.map((t) => `\t\tcase ${hex(t.pc)}: ${t.pc <= b.pc ? `${poll(t.pc, ma)} ` : ''}goto B${t.pc.toString(16)};`),
					`\t\tdefault: ${leave(reg(tgt!.b), ma)}`,
					'\t}'
				);
			} else if (tgt) L.push(`\t${leave(reg(tgt.b), ma)}`);
			else if (opName(b.ins[last]!.op) !== 'SYSCALL') L.push(...edge(b.pc, b.next, ma));
			L.push('}');
		}
		const store = (m: number, cond: boolean) => [
			...list(m).map((r) => `\t${cond ? `if (!(m & ${1 << r}u)) ` : ''}cpu->r[${r}] = g${r};`),
			...(m & FB ? [`\t${cond ? `if (!(m & ${FB}u)) ` : ''}{ cpu->n = f.n; cpu->z = f.z; cpu->c = f.c; cpu->v = f.v; cpu->p = f.p; }`] : [])
		];
		const all = p.taken;
		if (at) {
			L.push('UA:', ...store(all, false), '\tFL_COUNT(2, 1);', '\treturn fpc;');
			if (chained) L.push('RA:', ...store(all, false), '\treturn fl_chain(cpu, fpc);');
			L.push('VA: {', '\tuint32_t m = fl_mask;', ...store(all, true), '\tfl_mask = 0;', '\tfl_unwind = 0;', '\treturn cpu->pc;', '}');
		} else {
			for (const [m, l] of usets) L.push(`${l}:`, ...store(m, false), '\tFL_COUNT(4, 1);', `\tfl_mask = ${m}u;`, '\tfl_unwind = 1;', '\tcpu->pc = fpc;', `\treturn (struct ${n}_res) {0};`);
			for (const [m, l] of vsets) L.push(`${l}: {`, '\tuint32_t m = fl_mask;', ...store(m, true), `\tfl_mask = m | ${m}u;`, `\treturn (struct ${n}_res) {0};`, '}');
		}
		return L;
	};
	// the SSE and x87 helpers take the instruction itself
	const helperIns: Ins[] = [];
	const insSite = (x: Ins) => helperIns.push(x) - 1;
	// per function its direct form, then its entry form and the form a call through a register takes
	const fns: { direct: string[]; rest: string[]; inline: boolean }[] = [];
	for (const f of info) {
		const n = cname(f.k);
		const p = f.p;
		const others = list(p.taken & ~p.params.mask);
		const temps = [...new Set(f.blocks.flatMap((b) => b.ins.flatMap((x) => [...rw(x).r, ...rw(x).w])))].filter((r) => r >= 16 && r < KB_ZERO).sort((a, b) => a - b);
		const live = tempsLiveIn(f.blocks);
		if (live.size) throw new Error(`${p.name}: temporaries live across blocks: ${[...live].join(' ')}`);
		const args = ['struct kb_cpu* cpu', ...f.params.map((r) => `uint64_t g${r}`), ...(f.fin ? FLD.map((x) => `int i${x}`) : [])];
		const locals = (from: (r: number) => string) => [
			...(others.length || temps.length ? [`\tuint64_t ${[...others.map((r) => `g${r} = ${from(r)}`), ...temps.map((r) => `g${r} = 0`)].join(', ')};`] : []),
			'\tuint64_t sink = 0, fpc = 0;',
			'\tuint32_t gen = cpu->mapgen;',
			'\t(void) sink; (void) fpc; (void) gen;'
		];
		const fn = { direct: [] as string[], rest: [] as string[], inline: f.inline };
		fns.push(fn);
		fn.direct.push(
			`${linkage(f.inline)} struct ${n}_res ${n}(${args.join(', ')}) {`,
			...locals(() => '0'),
			`\tstruct aot_fl f = {${f.fin ? FLD.map((x) => `i${x}`).join(', ') : '0'}};`,
			...list(p.restored).map((r) => `\tuint64_t e${r} = g${r};`),
			`\t${f.blocks.length ? '' : ''}if (__builtin_expect(*kb_pending_flag, 0)) { fpc = ${hex(p.fn.entry)}; goto U_entry; }`,
			`\tgoto B${p.fn.entry.toString(16)};`,
			...body(f, false),
			'U_entry:',
			'\tfl_mask = 0;',
			'\tfl_unwind = 1;',
			'\tcpu->pc = fpc;',
			`\treturn (struct ${n}_res) {0};`,
			'}',
			''
		);
		fn.rest.push(
			`${ST} uint64_t ${n}_at(struct kb_cpu* cpu, uint64_t pc) {`,
			`\tif (__builtin_expect(${n}_gen != cpu->codegen, 0) && !${n}_ok(cpu)) { kb_aot_miss = 1; return pc; }`,
			'\tFL_COUNT(3, 1);',
			...(o.identity ? ['\tFL_PAGES(cpu);'] : []),
			...(list(p.taken).length ? [`\tuint64_t ${list(p.taken).map((r) => `g${r} = cpu->r[${r}]`).join(', ')};`] : []),
			...(temps.length ? [`\tuint64_t ${temps.map((r) => `g${r} = 0`).join(', ')};`] : []),
			'\tuint64_t sink = 0, fpc = pc;',
			'\tuint32_t gen = cpu->mapgen;',
			'\t(void) sink; (void) gen;',
			'\tstruct aot_fl f = {cpu->n, cpu->z, cpu->c, cpu->v, cpu->p};',
			'\tswitch (pc) {',
			...f.blocks.filter(entry).map((b) => `\t\tcase ${hex(b.pc)}: goto B${b.pc.toString(16)};`),
			'\t\tdefault: kb_aot_miss = 1; return pc;',
			'\t}',
			...body(f, true),
			'}',
			''
		);
		if (indirect) {
			const call = `${n}(${['cpu', ...f.params.map((r) => `g[${r}]`), ...(f.fin ? FLD.map((x) => `f->${x}`) : [])].join(', ')})`;
			const back = mutate === 'ind-results' ? [] : [...f.res.map((r) => `g[${r}] = r.g${r};`), ...(f.fout ? ['*f = (struct aot_fl) {r.n, r.z, r.c, r.v, r.p};'] : [])];
			fn.rest.push(
				`${ST} uint64_t ${n}_ind(struct kb_cpu* cpu, uint64_t* g, struct aot_fl* f) {`,
				`\tstruct ${n}_res r = ${call};`,
				'\tif (__builtin_expect(fl_unwind, 0)) return 0;',
				...back.map((l) => `\t${l}`),
				'\t(void) f;',
				'\treturn r.pc;',
				'}',
				''
			);
		}
	}
	const insTable = `static const struct kb_ins fl_ins[${Math.max(1, helperIns.length)}] = {${helperIns.map((x) => `{${x.op}, ${x.w}, ${x.a}, ${x.b}, ${x.c}, (int64_t) ${hex(x.imm)}}`).join(', ') || '{0}'}};`;
	const files: string[][] = [];
	if (split) {
		decl.push(`AOT_SHARED struct kb_ic fl_ic[${Math.max(1, site)}];`, '');
		partDecl.push(insTable.replace('static', 'static __attribute__((unused))'), '');
		// the largest function first into the smallest file
		const n = Math.min(o.parts!, fns.length) || 1;
		const size = (l: string[]) => l.reduce((s, x) => s + x.length + 1, 0);
		const bins = [...Array(n)].map(() => ({ size: 0, fns: [] as number[] }));
		const bySize = fns.map((f, k) => ({ k, s: size(f.direct) + size(f.rest) })).sort((x, y) => y.s - x.s || x.k - y.k);
		for (const { k, s } of bySize) {
			const b = bins.reduce((m, x) => (x.size < m.size ? x : m));
			b.size += s;
			b.fns.push(k);
		}
		for (const b of bins) {
			const own = b.fns.sort((x, y) => x - y);
			const lines = [...(o.epochs ? ['#define AOT_EPOCHS 1'] : []), '#define AOT_PART 1', '#include "flift.h"', '', ...decl, ...partDecl];
			// an inline leaf goes into every file, since any of them may call it
			for (const f of fns) if (f.inline && !own.some((k) => fns[k] === f)) for (const l of f.direct) lines.push(l);
			for (const k of own) for (const l of [...fns[k]!.direct, ...fns[k]!.rest]) lines.push(l);
			files.push(lines);
		}
		out.push(...decl);
	} else {
		out.push(`static struct kb_ic fl_ic[${Math.max(1, site)}];`);
		out.push(insTable, '');
		// a spread of every line overflows the call stack past about a hundred functions
		for (const f of fns) for (const l of [...f.direct, ...f.rest]) out.push(l);
	}
	const entries = info.flatMap((f) => f.blocks.filter(entry).map((b) => ({ pc: b.pc, k: f.k }))).sort((x, y) => (x.pc < y.pc ? -1 : 1));
	const ranges = info.map((f) => ({ lo: f.lo, hi: f.hi })).sort((x, y) => (x.lo < y.lo ? -1 : 1));
	out.push(
		`static const struct { uint64_t pc; uint64_t (*at)(struct kb_cpu*, uint64_t); } fl_entries[${entries.length}] = {${entries.map((e) => `{${hex(e.pc)}, ${cname(e.k)}_at}`).join(', ')}};`,
		`static const uint64_t fl_ranges[${ranges.length}][2] = {${ranges.map((r) => `{${hex(r.lo)}, ${hex(r.hi)}}`).join(', ')}};`,
		'',
		// --chain: a return the entry form took enters the caller's entry form here (bounded by the depth, never with a signal
		// waiting); anything else goes back to kb_run
		...(o.chain
			? [
					`${ST} uint64_t fl_chain(struct kb_cpu* cpu, uint64_t pc) {`,
					`\tint lo = 0, hi = ${entries.length};`,
					'\twhile (lo < hi) {',
					'\t\tint mid = (lo + hi) / 2;',
					'\t\tif (fl_entries[mid].pc < pc) lo = mid + 1; else hi = mid;',
					'\t}',
					`\tif (${mutate === 'chain-signal' ? '' : '__builtin_expect(*kb_pending_flag, 0) || '}fl_depth >= FLIFT_DEPTH || lo == ${entries.length} || fl_entries[lo].pc != pc) { FL_COUNT(2, 1); return pc; }`,
					'\tfl_depth++;',
					'\tpc = fl_entries[lo].at(cpu, pc);',
					'\tfl_depth--;',
					'\treturn pc;',
					'}',
					''
				]
			: []),
		'static void fl_cold(void) {',
		`\tfor (int i = 0; i < ${Math.max(1, site)}; i++) fl_ic[i] = (struct kb_ic) {0, 7, NULL, 0};`,
		'}',
		'',
		'void kb_aot_detach(struct kb_block* b) {',
		'\tkb_aot_detach_lift(b);',
		'}',
		'',
		'void kb_aot_attach(struct kb_cpu* cpu, struct kb_block* b) {',
		'\tstatic int cold;',
		'\tif (!cold) { fl_cold(); cold = 1; }',
		'\tkb_aot_attach_lift(cpu, b);',
		'\tint in = 0;',
		`\tfor (int i = 0; i < ${ranges.length} && !in; i++) in = b->pc >= fl_ranges[i][0] && b->pc < fl_ranges[i][1];`,
		'\tif (!in) return;',
		...(o.lift ? ['\tfl_lift_drop(b);'] : []),
		`\tint lo = 0, hi = ${entries.length};`,
		'\twhile (lo < hi) {',
		'\t\tint mid = (lo + hi) / 2;',
		'\t\tif (fl_entries[mid].pc < b->pc) lo = mid + 1; else hi = mid;',
		'\t}',
		`\tb->aot = lo < ${entries.length} && fl_entries[lo].pc == b->pc ? fl_entries[lo].at : NULL;`,
		'}'
	);
	return [out, ...files].map((l) => `${l.join('\n')}\n`);
}

/** temporaries a block reads before it writes them; an SSE or x87 op names a base only with a memory operand */
function tempsLiveIn(blocks: Block[]) {
	const live = new Set<number>();
	for (const b of blocks) {
		const written = new Set<number>();
		for (const x of b.ins) {
			const helper = ['SSE', 'X87', 'X86STR'].includes(opName(x.op));
			for (const t of helper ? touches(x).r : rw(x).r) if (t >= 16 && t < 62 && !written.has(t)) live.add(t);
			for (const t of rw(x).w) written.add(t);
		}
	}
	return live;
}

/** the bytes of [lo, hi) from an ELF64 file's loaded segments */
export function elfCode(file: Uint8Array) {
	const dv = new DataView(file.buffer, file.byteOffset, file.byteLength);
	const phoff = Number(dv.getBigUint64(32, true));
	const size = dv.getUint16(54, true);
	const count = dv.getUint16(56, true);
	const segs = [...Array(count).keys()].map((i) => {
		const at = phoff + i * size;
		return { type: dv.getUint32(at, true), off: dv.getBigUint64(at + 8, true), va: dv.getBigUint64(at + 16, true), len: dv.getBigUint64(at + 32, true) };
	});
	return (lo: bigint, hi: bigint) => {
		const s = segs.find((g) => g.type === 1 && lo >= g.va && hi <= g.va + g.len);
		return s && file.subarray(Number(s.off + lo - s.va), Number(s.off + hi - s.va));
	};
}
// #endregion

export function readNames(text: string) {
	const m = new Map<bigint, string>();
	for (const line of text.split('\n')) {
		const f = /^([0-9a-f]+) [tTwW] (\S+)$/.exec(line.trim());
		if (f && !m.has(BigInt(`0x${f[1]}`))) m.set(BigInt(`0x${f[1]}`), f[2]!);
	}
	return m;
}

/** dumps of one program's runs as one: a block in several adds their runs (the fine form cuts a pc's block the same way) */
export function mergeDumps(dumps: Block[][]) {
	const by = new Map<bigint, Block>();
	for (const d of dumps)
		for (const b of d) {
			const had = by.get(b.pc);
			if (had) had.runs += b.runs;
			else by.set(b.pc, { ...b });
		}
	return [...by.values()];
}

if (process.argv[1]?.endsWith('flift.ts')) {
	const args = process.argv.slice(2);
	const arg = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
	const dumps = args.filter((a) => !a.startsWith('--'));
	const dump = dumps.join(' ');
	const to = arg('emit');
	if (!(args.includes('--plan') || to) || !dumps.length)
		throw new Error(
			'flift.ts --plan|--emit=<out.c> <fine.hot>... [--names=<nm>] [--pilot=<name|0xaddr>,...] [--callers=<depth>] [--inline=<name>,...] [--elf=<guest>] [--lift=<lift.ts output to include>] [--cached] [--indirect] [--chain] [--parts=<n>: <out>-p1.c... beside out.c] [--cap=<IR ops>: leave out a function over it, 0 for none]'
		);
	const blocks = mergeDumps(dumps.map((d) => parseText(readFileSync(d, 'utf8'))));
	const nm = arg('names');
	const elf = arg('elf');
	const code = elf ? elfCode(readFileSync(elf)) : undefined;
	const plans = plan(blocks, nm ? readNames(readFileSync(nm, 'utf8')) : new Map(), { indirect: args.includes('--indirect'), data: code });
	const total = blocks.reduce((s, b) => s + b.runs * BigInt(b.ins.length), 0n);
	const roots = arg('pilot')?.split(',') ?? [];
	const rows = roots.length ? pilot(plans, roots, Number(arg('callers') ?? 1)) : plans.slice(0, 20);
	if (to) {
		if (!code || !roots.length) throw new Error('--emit needs --elf=<guest> and --pilot');
		const lift = arg('lift');
		const parts = Number(arg('parts') ?? 1);
		// the lift's output is included by path from the output's directory; its first lines say whether it used --epochs
		const epochs = lift ? /^#define AOT_EPOCHS 1$/m.test(readFileSync(join(dirname(to), lift), 'utf8').slice(0, 256)) : undefined;
		const files = emitFiles(blocks, rows, { inline: new Set(arg('inline')?.split(',') ?? []), code, lift, identity: !args.includes('--cached'), chain: args.includes('--chain'), parts, epochs, cap: Number(arg('cap') ?? DEFAULT_CAP) });
		const names = files.map((_, k) => (k ? to.replace(/(\.c)?$/, `-p${k}.c`) : to));
		files.forEach((text, k) => writeFileSync(names[k]!, text));
		console.error(`wrote ${names.join(' ')}: ${rows.length} functions, ${rows.reduce((n, p) => n + p.fn.blocks.length, 0)} blocks`);
		process.exit(0);
	}
	const runs = (p: Plan) => p.fn.blocks.find((b) => b.pc === p.fn.entry)?.runs ?? 0n;
	const pct = (v: bigint) => `${((100 * Number(v)) / Number(total)).toFixed(2)}%`;
	console.log(`${dump}: ${blocks.length} blocks, ${plans.length} functions, ${total} IR ops run`);
	console.log('| function | self | entries | blocks | calls | taken | params static | params mask | results | restorable | flags back | loops | recursive | unwind runs |');
	console.log('| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |');
	for (const p of rows)
		console.log(
			`| ${p.name} | ${pct(p.fn.self)} | ${runs(p)} | ${p.fn.blocks.length} | ${p.callSites} | ${count(p.taken)} | ${count(p.params.static)} | ${count(p.params.mask)} | ${count(p.write)} | ${count(p.restored)} | ${p.flags ? 'yes' : 'no'} | ${p.backEdges} | ${p.recursive ? 'yes' : 'no'} | ${p.unwinds} |`
		);
	const self = rows.reduce((s, p) => s + p.fn.self, 0n);
	console.log(`pilot set: ${rows.length} functions, ${pct(self)} of IR ops run`);
	if (args.includes('--sets'))
		for (const p of rows) console.log(`${p.name}: params mask {${names(p.params.mask)}}; static {${names(p.params.static)}}; results {${names(p.write)}}; restorable {${names(p.restored)}}`);
	const callsIn = (p: Plan) => plans.reduce((n, q) => n + (q.fn.callees.get(p.fn.entry) ?? 0n), 0n);
	for (const p of rows.filter((r) => roots.includes(r.name))) {
		const by = plans.filter((q) => q.fn.callees.has(p.fn.entry)).sort((x, y) => (x.fn.callees.get(p.fn.entry)! > y.fn.callees.get(p.fn.entry)! ? -1 : 1));
		console.log(`${p.name} called by ${by.slice(0, 6).map((q) => `${q.name} x${q.fn.callees.get(p.fn.entry)}`).join(', ')}${by.length > 6 ? `, ${by.length - 6} more` : ''}`);
	}
	if (args.includes('--sets'))
		for (const p of rows) {
			const n = callsIn(p);
			if (n) console.log(`${p.name}: ${n} direct calls in; per call ${count(p.params.mask)} params (mask) or ${count(p.params.static)} (static), ${count(p.write) - count(p.restored)} results after the guard`);
		}
}
