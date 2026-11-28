import { createHash } from 'node:crypto';
import { pathToFileURL } from 'node:url';
import { join } from 'node:path';
import { cellOf, type Cell } from './arms.ts';

/**
 * The `none` arm against a previous build: the interp and native modules of one cell, from two burrow dists, must
 * be byte-identical. `none-check.ts <ladder dir> <label> [--cap <pages|none>] [--threshold <share>]` with
 * DIST_A (the older dist) and DIST_B (the new one), each a built dist with a package.json of type module beside it.
 */
const [dir = '', label = '', ...rest] = process.argv.slice(2);
const opt = (name: string, fallback: string) => {
	const i = rest.indexOf(name);
	return i < 0 ? fallback : rest[i + 1]!;
};
const dirA = process.env.DIST_A;
const dirB = process.env.DIST_B;
if (!dir || !label || !dirA || !dirB) throw new Error('set DIST_A and DIST_B; none-check.ts <ladder dir> <label> [options]');
const cap = opt('--cap', 'none');
const cell: Cell = { label, cap: cap === 'none' ? undefined : Number(cap), threshold: Number(opt('--threshold', '0')) };
const load = (d: string) => import(pathToFileURL(join(d, 'wasm-module.js')).href);
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

const a = await import(pathToFileURL(join(dirA, 'promote.js')).href);
const b = await import(pathToFileURL(join(dirB, 'promote.js')).href);
const { decode } = await load(dirA);
const { guest, options } = cellOf(dir, cell, decode);
const pa = a.promote(guest, { ...options, hints: 'none' });
const pb = b.promote(guest, { ...options, hints: 'none' });
const same = sha(pa.native) === sha(pb.native) && sha(pa.interp) === sha(pb.interp);
console.log(`native ${sha(pa.native).slice(0, 16)} ${sha(pb.native).slice(0, 16)}; interp ${sha(pa.interp).slice(0, 16)} ${sha(pb.interp).slice(0, 16)}; ${same ? 'IDENTICAL' : 'DIFFER'}`);
process.exit(same ? 0 : 1);
