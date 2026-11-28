import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * One sample of one promotion cell, timed under node against V8 on the same module.
 *
 * `promote-sample.ts <ladder dir> <re-entry wasm3.wasm> <out.json> [--cap <pages|none>] [--threshold <share>]
 *   [--rounds <n>] [--bounds] [--rungs <r,...>]`
 *
 * Each selected rung is emitted by burrow's `promote` (the set minus what falls below threshold x total
 * instructions, capped at the page count), paired, and timed as run(2n) less run(n), median over the rounds.
 * Every rung's checksum must equal V8's, or the sample throws. env: BURROW_DIST (burrow's built dist, with a
 * package.json of type module beside it), N (units per round pair, default 2).
 */
const args = process.argv.slice(2);
const take = (name: string, fallback?: string): string | undefined => {
	const i = args.indexOf(name);
	return i < 0 ? fallback : args.splice(i, 2)[1];
};
const bounds = args.includes('--bounds');
if (bounds) args.splice(args.indexOf('--bounds'), 1);
const cap = take('--cap', 'none')!;
const threshold = Number(take('--threshold', '0'));
const rounds = Number(take('--rounds', '5'));
const rungSel = take('--rungs');
const [ladderDir = '', wasm3Path = '', outPath = ''] = args;
const dist = process.env.BURROW_DIST;
if (!dist || !ladderDir || !wasm3Path || !outPath)
	throw new Error('usage: BURROW_DIST=<dist> promote-sample.ts <ladder dir> <wasm3.wasm> <out.json> [options]');
const n = Number(process.env.N ?? 2);
const load = (file: string) => import(pathToFileURL(join(dist, file)).href);
const { promote, pairPromotion } = await load('promote.js');
const { createInterpreter } = await load('interpret.js');
const { decode } = await load('wasm-module.js');

const guest = new Uint8Array(readFileSync(join(ladderDir, 'guest.wasm')));
type Rung = { rung: number; label: string; promoted: string[] };
const manifest = JSON.parse(readFileSync(join(ladderDir, 'rungs.json'), 'utf8')) as {
	total: number;
	counts: Record<string, number>;
	rungs: Rung[];
};
const mod = decode(guest);
const byName = new Map<string, number>();
for (const [i, name] of mod.names) byName.set(name, i);
// the ladder names a function it could not name from the name section as _func<index>_<name>
const indexOf = (name: string): number => {
	const found = byName.get(name) ?? Number(name.match(/^_func(\d+)_/)?.[1]);
	if (!Number.isInteger(found)) throw new Error(`no function index for ${name}`);
	return found;
};
const counts = Object.fromEntries(
	Object.entries(manifest.counts).map(([name, c]) => [indexOf(name), c])
);
const wanted = rungSel
	? new Set(rungSel.split(',').map(Number))
	: new Set(manifest.rungs.filter((r) => /^(interpreted|open@|native)/.test(r.label)).map((r) => r.rung));
const minCount = threshold * manifest.total;
const capPages = cap === 'none' ? undefined : Number(cap);

const wasm3 = new WebAssembly.Module(readFileSync(wasm3Path));
const v8 = new WebAssembly.Instance(new WebAssembly.Module(guest)).exports as Record<
	string,
	(n: number) => number
>;
const reference = v8.run!(2 * n) >>> 0;
const time = (f: () => number) => {
	const t = performance.now();
	const v = f() >>> 0;
	return { ms: performance.now() - t, v };
};
const median = (xs: number[]) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)]!;
// one untimed pass of each length first, so the first timed call is not a cold one
v8.run!(n);
v8.run!(2 * n);
const v8ms = median(
	Array.from({ length: rounds }, () => time(() => v8.run!(2 * n)).ms - time(() => v8.run!(n)).ms)
);

const rows: Record<string, unknown>[] = [];
for (const r of manifest.rungs.filter((x) => wanted.has(x.rung))) {
	const vm = await createInterpreter({ module: wasm3 });
	const row: Record<string, unknown> = { rung: r.rung, label: r.label };
	let dn = 0;
	let upn = 0;
	let runner: { call: (name: string, ...a: number[]) => number };
	if (r.promoted.length) {
		const pm = promote(guest, {
			native: r.promoted.map(indexOf),
			profile: { counts },
			minCount,
			capPages,
			boundsCheck: bounds
		});
		const t0 = performance.now();
		const nativeModule = new WebAssembly.Module(pm.native);
		row.compileMs = performance.now() - t0;
		row.promoted = pm.manifest.promoted.length;
		row.entered = pm.manifest.entered.length;
		row.cold = pm.manifest.cold.length;
		row.dropped = pm.manifest.dropped.length;
		row.coverage = pm.manifest.coverage;
		row.pages = pm.manifest.pages;
		row.boundsCheck = pm.manifest.boundsCheck;
		row.interpBytes = pm.interp.length;
		row.nativeBytes = pm.native.length;
		row.valid = WebAssembly.validate(pm.interp) && WebAssembly.validate(pm.native);
		runner = pairPromotion(vm, pm, guest, nativeModule, {
			onCross: () => upn++,
			onEnter: () => dn++
		});
	} else {
		const plain = vm.load(guest);
		runner = { call: (name, ...a) => plain.call(name, ...a) };
		row.promoted = 0;
	}
	runner.call('run', n);
	runner.call('run', 2 * n);
	const diffs: number[] = [];
	let down = 0;
	let up = 0;
	for (let k = 0; k < rounds; k++) {
		dn = 0;
		upn = 0;
		const one = time(() => runner.call('run', n));
		const d1 = dn;
		const u1 = upn;
		const two = time(() => runner.call('run', 2 * n));
		if (two.v !== reference)
			throw new Error(
				`rung ${r.rung} (${r.label}): ${two.v.toString(16)} against v8 ${reference.toString(16)}`
			);
		diffs.push(two.ms - one.ms);
		// the counts after run(2n) less twice the count after run(n) leave run(2n) less run(n), per unit
		down = (dn - 2 * d1) / n;
		up = (upn - 2 * u1) / n;
	}
	row.ms = median(diffs);
	row.down = down;
	row.up = up;
	rows.push(row);
}

const out = {
	kind: 'promote',
	node: process.version,
	v8: process.versions.v8,
	cap,
	threshold,
	minCount,
	boundsCheck: bounds,
	n,
	rounds,
	v8ms,
	total: manifest.total,
	maxRssKb: process.resourceUsage().maxRSS,
	rows
};
writeFileSync(outPath, JSON.stringify(out, null, '\t'));
console.log(`V8 ${out.v8} (node ${out.node}): ${v8ms.toFixed(1)} ms per ${n} units; ${rows.length} rungs; cap ${cap}; threshold ${threshold}; bounds ${bounds}`);
