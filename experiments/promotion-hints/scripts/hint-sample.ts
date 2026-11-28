import { readFileSync, writeFileSync } from 'node:fs';
import { cellOf, dist, hintsOf, type Arm, type Cell } from './arms.ts';

/**
 * One sample of one arm of one cell, timed under node against V8 on the same guest in the same process.
 *
 * `hint-sample.ts <ladder dir> <counts.json> <out.json> <arm> <label> [--cap <pages|none>] [--threshold <share>] [--rounds <n>]`
 *
 * Arms: `interp` (the interpreted guest), `v8` (the guest under V8), `none` and `copy` (the promoted module with no hint
 * section), `profile` and `inverse` (the section from the counts), `profile-nohint` (profile's bytes; the driver runs node
 * with `--no-experimental-wasm-branch-hinting`). Each round times run(2n) less run(n) for the arm and for V8; every round's
 * result must equal V8's or the sample throws. env: BURROW_DIST, N (units per round pair, default 2), WASM3 (the interpreter
 * build, a path).
 */
const args = process.argv.slice(2);
const take = (name: string, fallback?: string): string | undefined => {
	const i = args.indexOf(name);
	return i < 0 ? fallback : args.splice(i, 2)[1];
};
const cap = take('--cap', 'none')!;
const threshold = Number(take('--threshold', '0'));
const rounds = Number(take('--rounds', '5'));
const [dir = '', countsPath = '', outPath = '', arm = '', label = ''] = args;
const wasm3Path = process.env.WASM3;
if (!dir || !countsPath || !outPath || !arm || !label || !wasm3Path)
	throw new Error('usage: WASM3=<wasm3.wasm> BURROW_DIST=<dist> hint-sample.ts <ladder dir> <counts.json> <out.json> <arm> <label> [options]');
const n = Number(process.env.N ?? 2);
const cell: Cell = { label, cap: cap === 'none' ? undefined : Number(cap), threshold };

const api = {
	...(await dist('wasm-module.js')),
	...(await dist('promote.js')),
	...(await dist('interpret.js'))
};
const { decode, promote, pairPromotion, createInterpreter } = api;
const { guest, options } = cellOf(dir, cell, decode);
const counts = JSON.parse(readFileSync(countsPath, 'utf8')).sites as {
	fn: number;
	site: number;
	op: 'if' | 'br_if';
	taken: number;
	fall: number;
}[];
const wasm3 = new WebAssembly.Module(readFileSync(wasm3Path));

const v8 = new WebAssembly.Instance(new WebAssembly.Module(guest)).exports as Record<string, (n: number) => number>;
const reference = v8.run!(2 * n) >>> 0;
const time = (f: () => number) => {
	const t = performance.now();
	const v = f() >>> 0;
	return { ms: performance.now() - t, v };
};
// one untimed pass of each length first, so the first timed call is not a cold one
v8.run!(n);
v8.run!(2 * n);
const v8ms: number[] = [];
for (let k = 0; k < rounds; k++) v8ms.push(time(() => v8.run!(2 * n)).ms - time(() => v8.run!(n)).ms);

let runner: { call: (name: string, ...a: number[]) => number };
let row: Record<string, unknown> = {};
if (arm === 'v8') {
	runner = { call: (name, ...a) => v8[name]!(...a) };
} else if (arm === 'interp') {
	const vm = await createInterpreter({ module: wasm3 });
	const plain = vm.load(guest);
	runner = { call: (name, ...a) => plain.call(name, ...a) };
} else {
	const mode = hintsOf(arm as Arm);
	const pm = promote(guest, {
		...options,
		hints: mode,
		branchCounts: mode === 'none' ? undefined : counts
	});
	const vm = await createInterpreter({ module: wasm3 });
	runner = pairPromotion(vm, pm, guest, new WebAssembly.Module(pm.native), {});
	row = {
		promoted: pm.manifest.promoted.length,
		entered: pm.manifest.entered.length,
		cold: pm.manifest.cold.length,
		pages: pm.manifest.pages,
		coverage: pm.manifest.coverage,
		hints: pm.manifest.hints,
		nativeBytes: pm.native.length,
		valid: WebAssembly.validate(pm.native)
	};
}
runner.call('run', n);
runner.call('run', 2 * n);
const ms: number[] = [];
for (let k = 0; k < rounds; k++) {
	const one = time(() => runner.call('run', n));
	const two = time(() => runner.call('run', 2 * n));
	if (two.v !== reference) throw new Error(`${arm}: ${two.v.toString(16)} against v8 ${reference.toString(16)}`);
	ms.push(two.ms - one.ms);
}

const out = {
	kind: 'hints',
	cell,
	arm,
	node: process.version,
	v8: process.versions.v8,
	execArgv: process.execArgv,
	n,
	rounds,
	value: reference,
	ms,
	v8ms,
	row,
	maxRssKb: process.resourceUsage().maxRSS
};
writeFileSync(outPath, JSON.stringify(out, null, '\t'));
console.log(`${arm} ${label}: ${ms.map((x) => x.toFixed(2)).join(' ')} ms; v8 ${v8ms.map((x) => x.toFixed(2)).join(' ')}; value ${reference.toString(16)}`);
