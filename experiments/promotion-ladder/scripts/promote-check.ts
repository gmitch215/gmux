import { readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Exactness of burrow's promotion emitter against V8 and against the never-promoted run.
 *
 * `promote-check.ts <burrow repo> <ladder dir> <reenter wasm3.wasm> <rung...> [--n N] [--json out]`
 *
 * For each rung of the ladder directory, the emitter builds the interp and native modules for the rung's promoted
 * set and the ladder's counts, mapped from the ladder's names to function indices. Both modules must validate; the
 * paired run's checksum must equal V8's run and the interpreted run's. The rung's set and counts come from the
 * ladder's rungs.json; the guest is the ladder's guest.wasm.
 */
const args = process.argv.slice(2);
const flag = (name: string) => {
	const i = args.indexOf(name);
	return i >= 0 ? args.splice(i, 2)[1] : undefined;
};
const n = Number(flag('--n') ?? 2);
const jsonOut = flag('--json');
const [burrow = '', ladderDir = '', wasm3Path = '', ...rungArgs] = args;
if (!burrow || !ladderDir || !wasm3Path) throw new Error('usage: promote-check.ts <burrow repo> <ladder dir> <wasm3.wasm> <rung...>');

const { promote, pairPromotion } = await import(join(burrow, 'src/promote.ts'));
const { createInterpreter } = await import(join(burrow, 'src/interpret.ts'));
const { decode } = await import(join(burrow, 'src/wasm-module.ts'));

const guestBytes = new Uint8Array(readFileSync(join(ladderDir, 'guest.wasm')));
const manifest = JSON.parse(readFileSync(join(ladderDir, 'rungs.json'), 'utf8')) as {
	total: number;
	counts: Record<string, number>;
	rungs: { rung: number; label: string; promoted: string[] }[];
};
const mod = decode(guestBytes);
const byName = new Map<string, number>();
for (const [i, name] of mod.names) byName.set(name, i);
// the ladder names a function it could not name from the name section as _func<index>_<name>
const indexOf = (name: string): number => {
	const found = byName.get(name) ?? Number(name.match(/^_func(\d+)_/)?.[1]);
	if (!Number.isInteger(found)) throw new Error(`no function index for ${name}`);
	return found;
};
const counts = Object.fromEntries(Object.entries(manifest.counts).map(([name, c]) => [indexOf(name), c]));

const wasm3 = new WebAssembly.Module(readFileSync(wasm3Path));
const v8 = new WebAssembly.Instance(new WebAssembly.Module(guestBytes)).exports as Record<string, (n: number) => number>;
const reference = v8.run!(2 * n) >>> 0;

const rows: Record<string, unknown>[] = [];
for (const r of rungArgs.map(Number)) {
	const rung = manifest.rungs[r];
	if (!rung) throw new Error(`no rung ${r}`);
	if (!rung.promoted.length) {
		rows.push({ rung: r, label: rung.label, promoted: 0, note: 'interpreted rung, no native half' });
		continue;
	}
	const t0 = performance.now();
	const pm = promote(guestBytes, { native: rung.promoted.map(indexOf), profile: { counts } });
	const emitMs = performance.now() - t0;
	const interpValid = WebAssembly.validate(pm.interp);
	const nativeValid = WebAssembly.validate(pm.native);
	const vm = await createInterpreter({ module: wasm3 });
	const pair = pairPromotion(vm, pm, guestBytes, new WebAssembly.Module(pm.native));
	const paired = pair.call('run', 2 * n) >>> 0;
	const vm0 = await createInterpreter({ module: wasm3 });
	const plain = vm0.load(guestBytes).call('run', 2 * n) >>> 0;
	rows.push({
		rung: r,
		label: rung.label,
		promoted: pm.manifest.promoted.length,
		entered: pm.manifest.entered.length,
		cold: pm.manifest.cold.length,
		dropped: pm.manifest.dropped.length,
		coverage: Number(pm.manifest.coverage.toFixed(5)),
		pages: pm.manifest.pages,
		interpBytes: pm.interp.length,
		nativeBytes: pm.native.length,
		interpValid,
		nativeValid,
		emitMs: Math.round(emitMs),
		paired: paired.toString(16),
		plain: plain.toString(16),
		v8: reference.toString(16),
		equal: paired === reference && plain === reference
	});
}
const out = { n, v8: reference.toString(16), rows };
console.log(JSON.stringify(out, null, '\t'));
if (jsonOut) await Bun.write(jsonOut, JSON.stringify(out, null, '\t'));
