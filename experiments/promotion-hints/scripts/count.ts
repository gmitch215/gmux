import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { cellOf, dist, type Cell } from './arms.ts';

/**
 * Branch counts for the promoted functions of one cell, from one counted run under node.
 *
 * The counted copy is the guest, not the native module: decode() refuses the native module's imported globals, and
 * the promotion keeps each body's `if` and `br_if` ops in order (rebasing rewrites loads, stores, calls and globals
 * only), so a site numbered by its position among the body's `if` and `br_if` ops is the same site in both. The
 * hint pass checks each count's op against the native body it writes into, so a mismatch throws there.
 *
 * `count.ts <ladder dir> <counts.json> <label> [--cap <pages|none>] [--threshold <share>]`
 * `count.ts --self-test` checks the counts against a loop whose branches are known.
 * env: BURROW_DIST, N (units, default 2).
 */

const I32 = 0x7f;
const uleb = (n: number) => {
	const out: number[] = [];
	do {
		let b = n % 128;
		n = Math.floor(n / 128);
		if (n) b |= 0x80;
		out.push(b);
	} while (n);
	return out;
};

interface Api {
	promote: (guest: Uint8Array, o: unknown) => { manifest: { promoted: number[] } };
	decode: (b: Uint8Array) => any;
	encode: (m: any) => Uint8Array;
	instrs: (b: Uint8Array, from?: number, to?: number) => { op: number; start: number; end: number }[];
}

const api = async (): Promise<Api> => ({
	...(await dist('promote.js')),
	...(await dist('wasm-module.js'))
});

/**
 * the guest with two counter globals per branch site of each function in `fns`: `c<2k>` counts the condition's
 * nonzero runs, `c<2k+1>` the zero runs. A counter is bumped before the op and leaves the condition on the stack.
 */
function instrument(a: Api, guest: Uint8Array, fns: Set<number>) {
	const mod = a.decode(guest);
	const sites: { fn: number; site: number; op: 'if' | 'br_if'; k: number }[] = [];
	const bump = (g: number) => [0x23, ...uleb(g), 0x41, 0x01, 0x6a, 0x24, ...uleb(g)];
	const base = mod.globals.length;
	mod.codes = mod.codes.map((code: { locals: [number, number][]; body: Uint8Array }, fn: number) => {
		if (!fns.has(fn)) return code;
		const tee = mod.types[mod.funcs[fn]].params.length + code.locals.reduce((t, [n]) => t + n, 0);
		const out: number[] = [];
		let site = 0;
		for (const ins of a.instrs(code.body)) {
			if (ins.op === 0x04 || ins.op === 0x0d) {
				const k = sites.length;
				sites.push({ fn, site, op: ins.op === 0x04 ? 'if' : 'br_if', k });
				out.push(
					0x22, ...uleb(tee), 0x20, ...uleb(tee), 0x04, 0x40,
					...bump(base + 2 * k), 0x05, ...bump(base + 2 * k + 1), 0x0b
				);
				site++;
			}
			out.push(...code.body.subarray(ins.start, ins.end));
		}
		return { locals: [...code.locals, [1, I32]], body: Uint8Array.from(out) };
	});
	for (const s of sites) {
		for (const j of [0, 1]) {
			mod.globals.push({ type: I32, mut: 1, init: Uint8Array.from([0x41, 0x00, 0x0b]) });
			mod.exports.push({ name: `c${2 * s.k + j}`, kind: 3, index: base + 2 * s.k + j });
		}
	}
	return { bytes: a.encode(mod), sites };
}

/** counts of the promoted functions of one cell, after the counted run's result equals V8's on the same input */
export async function countCell(guest: Uint8Array, options: unknown, run: string, args: number[]) {
	const a = await api();
	const promoted = new Set<number>(a.promote(guest, { ...(options as object), hints: 'none' }).manifest.promoted);
	const inst = instrument(a, guest, promoted);
	const ref = new WebAssembly.Instance(new WebAssembly.Module(guest)).exports as Record<string, (...x: number[]) => number>;
	const want = ref[run]!(...args) >>> 0;
	const counted = new WebAssembly.Instance(new WebAssembly.Module(inst.bytes)).exports as Record<string, WebAssembly.Global | ((...x: number[]) => number)>;
	const got = (counted[run] as (...x: number[]) => number)(...args) >>> 0;
	if (got !== want) throw new Error(`counted run ${got} against v8 ${want}`);
	return inst.sites.map((s) => ({
		fn: s.fn,
		site: s.site,
		op: s.op,
		taken: (counted[`c${2 * s.k}`] as WebAssembly.Global).value as number,
		fall: (counted[`c${2 * s.k + 1}`] as WebAssembly.Global).value as number
	}));
}

if (process.argv[2] === '--self-test') {
	const dir = mkdtempSync(join(tmpdir(), 'count-self-'));
	writeFileSync(
		join(dir, 'loop.wat'),
		`(module (func (export "run") (param $n i32) (result i32) (local $i i32) (local $acc i32)
	(loop $l
		(if (i32.eqz (i32.and (local.get $i) (i32.const 3)))
			(then (local.set $acc (i32.add (local.get $acc) (i32.const 1)))))
		(local.set $i (i32.add (local.get $i) (i32.const 1)))
		(br_if $l (i32.lt_u (local.get $i) (local.get $n))))
	(local.get $acc)))`
	);
	execFileSync('wat2wasm', [join(dir, 'loop.wat'), '-o', join(dir, 'loop.wasm')]);
	const guest = new Uint8Array(readFileSync(join(dir, 'loop.wasm')));
	const got = await countCell(guest, { native: [0], profile: { counts: { 0: 1 } }, minCount: 0 }, 'run', [400]);
	// i runs 0..399: the if's condition is nonzero for i&3 == 0 (100 times); the back edge's for i+1 < 400 (399 times)
	const want = [
		{ fn: 0, site: 0, op: 'if', taken: 100, fall: 300 },
		{ fn: 0, site: 1, op: 'br_if', taken: 399, fall: 1 }
	];
	const same = JSON.stringify(got.map(({ fn, site, op, taken, fall }) => ({ fn, site, op, taken, fall }))) === JSON.stringify(want);
	console.log(same ? 'PASS counts equal the known ones' : `FAIL ${JSON.stringify(got)}`);
	process.exit(same ? 0 : 1);
}

if (import.meta.main) {
	const [dir = '', out = '', label = '', ...rest] = process.argv.slice(2);
	const opt = (name: string, fallback?: string) => {
		const i = rest.indexOf(name);
		return i < 0 ? fallback : rest[i + 1];
	};
	if (!dir || !out || !label) throw new Error('count.ts <ladder dir> <counts.json> <label> [--cap <pages|none>] [--threshold <share>]');
	const a = await api();
	const cap = opt('--cap', 'none');
	const cell: Cell = { label, cap: cap === 'none' ? undefined : Number(cap), threshold: Number(opt('--threshold', '0')) };
	const { guest, options } = cellOf(dir, cell, a.decode);
	const n = Number(process.env.N ?? 2);
	const sites = await countCell(guest, options, 'run', [2 * n]);
	writeFileSync(out, JSON.stringify({ label, cap: cell.cap ?? null, threshold: cell.threshold, n, sites }, null, '\t'));
	const runs = sites.reduce((t, s) => t + s.taken + s.fall, 0);
	console.log(`${sites.length} sites; ${runs} branch runs; counted checksum equal to V8's; ${out}`);
}
