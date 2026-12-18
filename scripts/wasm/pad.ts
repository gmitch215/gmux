import { readFileSync, writeFileSync } from 'node:fs';
import { concat, readLeb, sections, uleb } from './binary.ts';

// a body under this many bytes is small to V8's inlining budget (inlining-tree.h)
const SMALL = 50;
// size 2: no locals, then end
const EMPTY_BODY = Uint8Array.of(2, 0, 0x0b);

/** each defined function's body size, in code-section order */
export function bodySizes(b: Uint8Array): number[] {
	for (const [id, , start] of sections(b)) {
		if (id !== 10) continue;
		const [count, first] = readLeb(b, start);
		let i = first;
		const sizes: number[] = [];
		for (let f = 0; f < count; f++) {
			const [size, at] = readLeb(b, i);
			sizes.push(size);
			i = at + size;
		}
		return sizes;
	}
	return [];
}

export function smallShare(b: Uint8Array): { functions: number; small: number } {
	const sizes = bodySizes(b);
	return { functions: sizes.length, small: sizes.filter((s) => s < SMALL).length };
}

/** index of the first () -> () type in a type section's contents at `start`, or -1 */
function voidType(b: Uint8Array, start: number): number {
	const [count, first] = readLeb(b, start);
	let i = first;
	for (let t = 0; t < count; t++) {
		if (b[i] !== 0x60) throw new Error(`type ${t} is not a func type`);
		const [np, ps] = readLeb(b, i + 1);
		const [nr, rs] = readLeb(b, ps + np);
		if (np === 0 && nr === 0) return t;
		i = rs + nr;
	}
	return -1;
}

// appends empty () -> () functions until `target` of them are small; other sections copy byte for byte
export function padShare(b: Uint8Array, target = 0.6): Uint8Array {
	if (!(target >= 0 && target < 1)) throw new Error(`target ${target} must be in [0, 1)`);
	const { functions: n, small: s } = smallShare(b);
	if (n === 0) throw new Error('module has no defined functions');
	let k = Math.max(0, Math.ceil((target * n - s) / (1 - target)));
	while (k > 0 && (s + k) / (n + k) < target) k++;
	if (k === 0) return b;

	const found = [...sections(b)];
	const typeSec = found.find(([id]) => id === 1);
	if (!typeSec) throw new Error('module has functions but no type section');
	const [, , tStart, tEnd] = typeSec;
	let t = voidType(b, tStart);
	let typeContents: Uint8Array;
	if (t >= 0) typeContents = b.subarray(tStart, tEnd);
	else {
		const [count, after] = readLeb(b, tStart);
		t = count;
		typeContents = concat([
			uleb(count + 1),
			b.subarray(after, tEnd),
			Uint8Array.of(0x60, 0, 0)
		]);
	}

	const fnSec = found.find(([id]) => id === 3);
	const codeSec = found.find(([id]) => id === 10)!;
	const [, , fStart, fEnd] = fnSec!;
	const [, fAfter] = readLeb(b, fStart);
	const fnContents = concat([
		uleb(n + k),
		b.subarray(fAfter, fEnd),
		...Array.from({ length: k }, () => uleb(t))
	]);
	const [, , cStart, cEnd] = codeSec;
	const [, cAfter] = readLeb(b, cStart);
	const codeContents = concat([
		uleb(n + k),
		b.subarray(cAfter, cEnd),
		...Array.from({ length: k }, () => EMPTY_BODY)
	]);

	const rewritten = new Map<number, Uint8Array>([
		[1, typeContents],
		[3, fnContents],
		[10, codeContents]
	]);
	const parts = [b.subarray(0, 8)];
	for (const [id, at, , end] of found) {
		const contents = rewritten.get(id);
		parts.push(
			contents
				? concat([Uint8Array.of(id), uleb(contents.length), contents])
				: b.subarray(at, end)
		);
	}
	return concat(parts);
}

if (process.argv[1]?.endsWith('pad.ts')) {
	const [src, dst, share] = process.argv.slice(2);
	if (!src || !dst) throw new Error('usage: pad.ts <in.wasm> <out.wasm> [share=0.6]');
	const before = new Uint8Array(readFileSync(src));
	const a = smallShare(before);
	const after = padShare(before, share === undefined ? 0.6 : Number(share));
	const c = smallShare(after);
	writeFileSync(dst, after);
	console.log(
		`fns ${a.functions} -> ${c.functions}, small ${((100 * a.small) / a.functions).toFixed(1)}% -> ${((100 * c.small) / c.functions).toFixed(1)}%, bytes ${before.length} -> ${after.length}`
	);
}
