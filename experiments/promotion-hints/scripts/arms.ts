import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

/**
 * The arms of burrow's promoted native module for one headline cell, shared by count.ts (the counted run) and
 * hint-sample.ts (the timed samples). A cell is one ladder rung's promotion set after the threshold and the cap,
 * so every arm of a cell emits the same bodies and differs only in its branch hint section.
 *
 * env: BURROW_DIST, the built burrow dist (with a package.json of type module beside it).
 */

export type Arm = 'interp' | 'v8' | 'none' | 'copy' | 'profile' | 'inverse' | 'profile-nohint';
export const ARMS: Arm[] = ['interp', 'v8', 'none', 'copy', 'profile', 'inverse', 'profile-nohint'];

/** the hint mode an arm builds with; `copy` is `none` under another name, `profile-nohint` is `profile` run with V8's hints off */
export const hintsOf = (arm: Arm) =>
	arm === 'profile' || arm === 'profile-nohint' ? 'profile' : arm === 'inverse' ? 'inverse' : 'none';

export const dist = (file: string) => {
	const d = process.env.BURROW_DIST;
	if (!d) throw new Error("set BURROW_DIST to burrow's built dist");
	return import(pathToFileURL(join(d, file)).href);
};

interface Rung {
	rung: number;
	label: string;
	promoted: string[];
}
interface Ladder {
	total: number;
	counts: Record<string, number>;
	rungs: Rung[];
}

export interface Cell {
	/** the ladder rung whose set the cell promotes; a headline is always `native` */
	label: string;
	/** the most 4 KiB pages of promoted bodies; undefined for no cap */
	cap?: number;
	/** share of the guest's dynamic instructions a function needs to be promoted */
	threshold: number;
}

/** the guest and the promote() options of a cell, read from a ladder directory (guest.wasm and rungs.json) */
export function cellOf(dir: string, cell: Cell, decode: (b: Uint8Array) => { names: Map<number, string> }) {
	const guest = new Uint8Array(readFileSync(join(dir, 'guest.wasm')));
	const manifest = JSON.parse(readFileSync(join(dir, 'rungs.json'), 'utf8')) as Ladder;
	const names = new Map<string, number>();
	for (const [i, name] of decode(guest).names) names.set(name, i);
	// the ladder names a function it could not name from the name section as _func<index>_<name>
	const indexOf = (name: string): number => {
		const found = names.get(name) ?? Number(name.match(/^_func(\d+)_/)?.[1]);
		if (!Number.isInteger(found)) throw new Error(`no function index for ${name}`);
		return found;
	};
	const rung = manifest.rungs.find((r) => r.label === cell.label);
	if (!rung) throw new Error(`${dir}: no rung labelled ${cell.label}`);
	const counts = Object.fromEntries(Object.entries(manifest.counts).map(([n, c]) => [indexOf(n), c]));
	return {
		guest,
		options: {
			native: rung.promoted.map(indexOf),
			profile: { counts },
			minCount: cell.threshold * manifest.total,
			capPages: cell.cap
		}
	};
}
