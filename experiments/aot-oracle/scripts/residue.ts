import { readFileSync } from 'node:fs';
import { type Block, ending, functions, opNumbers, parse } from './functions.ts';
import { liftable, selectShape } from './region-ir.ts';

/**
 * Residue of a lifted table, in IR ops: what a workload still runs interpreted, from an unfused hot dump
 * (-DKB_HOT -DKB_FUSE=0 -DKB_TRACE=1, KATYBUG_SEGMENTS=1) minus the blocks the table lifts (the static join). IR ops
 * are the dump's units (runs times ops per block); the counting build's guest `insns` are not in the dump, so the
 * census cannot match `insns` exactly without a per-block guest count.
 *
 * `residue.ts --table=<aot.c> --count=<count.txt> <dump.hot>` prints one census of the dump. `aot.c` is the table
 * (a dump block is lifted when the table has its pc, next, target and op count); `count.txt` is the KATYBUG_COUNT
 * file of the same workload on the counting build.
 *
 * With `--residue=<residue.txt>` (the KATYBUG_RESIDUE lines of the same run) the census is in guest instructions and
 * checks residue + lifted = insns exactly. `--shape=<cut>` prints the lift.ts `@` ranges of selectShape's blocks.
 */
export interface Count {
	insns: bigint;
	lifted: bigint;
	entries: bigint;
}

export interface Census {
	total: bigint;
	residue: bigint;
	lifted: bigint;
	byFunction: { entry: bigint; residue: bigint; blocks: number }[];
	byShape: Map<string, bigint>;
}

// ir ops, not guest instructions: the dump does not print a block's guest count (b->insns in run.c)
const irOps = (b: Block) => BigInt(b.ins.length);

export interface Entry {
	pc: bigint;
	next: bigint;
	target: bigint;
	n: number;
}

/** the entries of lift.ts's aot_table: `{pc, next, target, n, region, idx, name, pcs},` lines */
export function parseTable(aotC: string): Entry[] {
	const out: Entry[] = [];
	let inTable = false;
	for (const line of aotC.split('\n')) {
		if (line.startsWith('static const struct aot_entry aot_table[]')) inTable = true;
		else if (inTable && line === '};') break;
		else if (inTable) {
			const m = line.match(/^\s*\{(0x[0-9a-f]+)ull, (0x[0-9a-f]+)ull, (0x[0-9a-f]+)ull, (\d+),/);
			if (m) out.push({ pc: BigInt(m[1]!), next: BigInt(m[2]!), target: BigInt(m[3]!), n: Number(m[4]) });
		}
	}
	return out;
}

/**
 * The dump blocks the table lifts: a block is lifted when an entry has its pc, next, target and IR op count. The
 * table holds every program's blocks and a pc can name another program's block, so the workload's own dump decides.
 */
export function liftedIn(blocks: Block[], entries: Entry[]): Set<bigint> {
	const key = (pc: bigint, next: bigint, target: bigint, n: number) => `${pc} ${next} ${target} ${n}`;
	const have = new Set(entries.map((e) => key(e.pc, e.next, e.target, e.n)));
	return new Set(blocks.filter((b) => have.has(key(b.pc, b.next, b.target, b.ins.length))).map((b) => b.pc));
}

/** the sum of the `katybug count:` lines of a KATYBUG_COUNT file */
export function parseCount(text: string): Count {
	const out: Count = { insns: 0n, lifted: 0n, entries: 0n };
	for (const line of text.split('\n')) {
		if (!line.startsWith('katybug count:')) continue;
		const f = line.split(/\s+/);
		for (let i = 2; i + 1 < f.length; i += 2) {
			if (f[i] === 'insns') out.insns += BigInt(f[i + 1]!);
			else if (f[i] === 'lifted') out.lifted += BigInt(f[i + 1]!);
			else if (f[i] === 'entries') out.entries += BigInt(f[i + 1]!);
		}
	}
	return out;
}

/** the census of a dump against the lifted pcs; the functions are those of functions.ts */
export function census(blocks: Block[], lifted: Set<bigint>, op: Record<string, number>, entry: bigint): Census {
	const fns = functions(blocks, op, entry);
	const fnOf = new Map<bigint, (typeof fns)[number]>();
	for (const f of fns) for (const b of f.blocks) fnOf.set(b.pc, f);
	const withLifted = new Set(fns.filter((f) => f.blocks.some((b) => lifted.has(b.pc))));
	let total = 0n;
	let residue = 0n;
	let liftedInsns = 0n;
	const byFn = new Map<bigint, { residue: bigint; blocks: number }>();
	const byShape = new Map<string, bigint>();
	for (const b of blocks) {
		const insns = b.runs * irOps(b);
		total += insns;
		if (lifted.has(b.pc)) {
			liftedInsns += insns;
			continue;
		}
		residue += insns;
		const f = fnOf.get(b.pc);
		if (f) {
			const cur = byFn.get(f.entry) ?? { residue: 0n, blocks: 0 };
			cur.residue += insns;
			cur.blocks += 1;
			byFn.set(f.entry, cur);
		}
		const cls = f && withLifted.has(f) ? 'in a lifted function' : 'in no lifted function';
		const key = `${ending(b, op)}, ${cls}`;
		byShape.set(key, (byShape.get(key) ?? 0n) + insns);
	}
	const byFunction = [...byFn].map(([e, v]) => ({ entry: e, ...v })).sort((x, y) => (y.residue > x.residue ? 1 : y.residue < x.residue ? -1 : 0));
	return { total, residue, lifted: liftedInsns, byFunction, byShape };
}

export interface Guest {
	pc: bigint;
	runs: bigint;
	insns: bigint;
}

/** the `residue <pc> <runs> <insns>` lines of a KATYBUG_RESIDUE file, one per block the interpreter ran */
export function parseGuest(text: string): Guest[] {
	return text.split('\n').flatMap((line) => {
		const m = /^residue ([0-9a-f]+) (\d+) (\d+)$/.exec(line);
		return m ? [{ pc: BigInt(`0x${m[1]}`), runs: BigInt(m[2]!), insns: BigInt(m[3]!) }] : [];
	});
}

/** the residue of the counting build in guest instructions: `guest` is the KATYBUG_RESIDUE lines, `lifted` the dump's table blocks */
export function guestCensus(blocks: Block[], guest: Guest[], lifted: Set<bigint>, op: Record<string, number>, entry: bigint) {
	const fns = functions(blocks, op, entry);
	const fnOf = new Map<bigint, (typeof fns)[number]>();
	for (const f of fns) for (const b of f.blocks) fnOf.set(b.pc, f);
	const withLifted = new Set(fns.filter((f) => f.blocks.some((b) => lifted.has(b.pc))));
	const byPc = new Map(blocks.map((b) => [b.pc, b]));
	let residue = 0n;
	let unjoined = 0n;
	let unliftable = 0n;
	let inTable = 0n;
	const byFn = new Map<bigint, { residue: bigint; blocks: number }>();
	const byShape = new Map<string, bigint>();
	for (const g of guest) {
		const w = g.runs * g.insns;
		residue += w;
		const b = byPc.get(g.pc);
		if (!b) {
			unjoined += w;
			continue;
		}
		if (lifted.has(g.pc)) inTable += w;
		if (!liftable(b)) unliftable += w;
		const f = fnOf.get(g.pc);
		if (f) {
			const cur = byFn.get(f.entry) ?? { residue: 0n, blocks: 0 };
			cur.residue += w;
			cur.blocks += 1;
			byFn.set(f.entry, cur);
		}
		const key = `${ending(b, op)}, ${f && withLifted.has(f) ? 'in a lifted function' : 'in no lifted function'}`;
		byShape.set(key, (byShape.get(key) ?? 0n) + w);
	}
	const byFunction = [...byFn].map(([e, v]) => ({ entry: e, ...v })).sort((x, y) => (y.residue > x.residue ? 1 : y.residue < x.residue ? -1 : 0));
	return { residue, unjoined, unliftable, inTable, byFunction, byShape };
}

if (process.argv[1]?.endsWith('residue.ts')) {
	const args = process.argv.slice(2);
	const arg = (k: string) => args.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3);
	const root = new URL('../../../', import.meta.url).pathname;
	const op = opNumbers(readFileSync(`${root}src/gmux/katybug/kb.h`, 'utf8'));
	const dump = args.find((a) => !a.startsWith('--'))!;
	if (arg('shape')) {
		// the lift.ts `@` ranges of the chosen residue blocks (not the table's own): one pc each, so the table holds exactly those
		const s = selectShape(dump, Number(arg('shape')));
		const have = liftedIn(s.all, parseTable(readFileSync(arg('table')!, 'utf8')));
		const chosen = s.chosen.filter((b) => !have.has(b.pc));
		const w = (b: Block) => b.runs * BigInt(b.ins.length);
		const residueOps = s.all.filter((b) => !have.has(b.pc)).reduce((t, b) => t + w(b), 0n);
		const chosenOps = chosen.reduce((t, b) => t + w(b), 0n);
		console.log(chosen.map((b) => `0x${b.pc.toString(16)}-0x${(b.pc + 1n).toString(16)}`).join(','));
		console.error(`shape ${arg('shape')}: ${chosen.length} residue blocks of ${s.all.length - have.size} (${have.size} in the table), ${(100 * Number(chosenOps) / Number(residueOps)).toFixed(3)}% of residue ir ops`);
		process.exit(0);
	}
	const count = parseCount(readFileSync(arg('count')!, 'utf8'));
	const blocks = parse(readFileSync(dump, 'utf8'));
	const entries = parseTable(readFileSync(arg('table')!, 'utf8'));
	const lifted = liftedIn(blocks, entries);
	console.log(`table: ${entries.length} entries, ${lifted.size} blocks of this dump lifted`);
	const first = [...blocks].sort((x, y) => (x.pc < y.pc ? -1 : 1))[0]!.pc;
	const pct = (v: bigint, of: bigint) => `${(100 * Number(v) / Number(of)).toFixed(3)}%`;
	if (arg('residue')) {
		const g = guestCensus(blocks, parseGuest(readFileSync(arg('residue')!, 'utf8')), lifted, op, first);
		const u = Number(g.residue) / Number(count.insns);
		const ul = Number(g.residue - g.unliftable) / Number(count.insns);
		console.log(`## ${dump}`);
		console.log(`guest insns ${count.insns} (count) = residue ${g.residue} + lifted ${count.lifted}: ${g.residue + count.lifted === count.insns ? 'identity holds' : 'IDENTITY FAILS'}`);
		console.log(`lifted share ${pct(count.lifted, count.insns)}; u_residue ${u.toFixed(6)}, ceiling 0.1 / u_residue ${(0.1 / u).toFixed(3)}`);
		console.log(`unliftable residue (PRIM and the other unliftable ops) ${g.unliftable}; u_residue without it ${ul.toFixed(6)}, ceiling ${(0.1 / ul).toFixed(3)}`);
		console.log(`residue not in the dump ${g.unjoined}; residue in a lifted block ${g.inTable}`);
		console.log('| function entry | residue | share of residue | blocks |');
		console.log('| --- | --- | --- | --- |');
		for (const f of g.byFunction.slice(0, 10)) console.log(`| 0x${f.entry.toString(16)} | ${f.residue} | ${pct(f.residue, g.residue)} | ${f.blocks} |`);
		console.log('| shape | residue | share of residue |');
		console.log('| --- | --- | --- |');
		for (const [k, v] of [...g.byShape].sort((x, y) => (y[1] > x[1] ? 1 : -1))) console.log(`| ${k} | ${v} | ${pct(v, g.residue)} |`);
		process.exit(0);
	}
	const c = census(blocks, lifted, op, first);
	const u = Number(c.residue) / Number(c.total);
	console.log(`## ${dump}`);
	console.log(`ir ops ${c.total} (dump, all blocks); lifted ${c.lifted} (dump, table blocks); residue ${c.residue}`);
	console.log(`guest insns ${count.insns} (count), lifted ${count.lifted} (count), lifted share ${pct(count.lifted, count.insns)}`);
	console.log(`lifted share in ir ops (dump) ${pct(c.lifted, c.total)}; the two shares differ by ${(100 * (Number(c.lifted) / Number(c.total) - Number(count.lifted) / Number(count.insns))).toFixed(3)} points`);
	console.log(`u_residue (ir ops) ${u.toFixed(6)}, ceiling 0.1 / u_residue ${(0.1 / u).toFixed(3)}`);
	console.log('| function entry | residue | share of residue | blocks |');
	console.log('| --- | --- | --- | --- |');
	for (const f of c.byFunction.slice(0, 10))
		console.log(`| 0x${f.entry.toString(16)} | ${f.residue} | ${pct(f.residue, c.residue)} | ${f.blocks} |`);
	console.log('| shape | residue | share of residue |');
	console.log('| --- | --- | --- |');
	for (const [k, v] of [...c.byShape].sort((x, y) => (y[1] > x[1] ? 1 : -1)))
		console.log(`| ${k} | ${v} | ${pct(v, c.residue)} |`);
}
