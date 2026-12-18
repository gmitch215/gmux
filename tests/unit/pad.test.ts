import binaryen from 'binaryen';
import { describe, expect, it } from 'vitest';
import { sections } from '../../scripts/wasm/binary.ts';
import { bodySizes, padShare, smallShare } from '../../scripts/wasm/pad.ts';

const big = '(local.set 0 (i32.add (local.get 0) (i32.const 1)))'.repeat(20);

function build(wat: string): Uint8Array {
	const module = binaryen.parseText(wat);
	const bytes = module.emitBinary();
	module.dispose();
	return bytes;
}

// three bodies over 50 bytes and one under: 25% small
const mixed = build(`(module
	(memory (export "memory") 1)
	(func (export "a") (param i32) ${big})
	(func (export "b") (param i32) ${big})
	(func (export "c") (param i32) ${big})
	(func (export "s") (param i32) (local.set 0 (i32.const 1)))
)`);

// a module with no () -> () type, so padding has to add one
const noVoid = build(`(module
	(func (export "f") (param i32) (result i32) (local.get 0))
	(func (export "g") (param i32) (result i32) ${big} (local.get 0))
)`);

function section(b: Uint8Array, id: number): Uint8Array | undefined {
	for (const [sid, start, , end] of sections(b)) if (sid === id) return b.subarray(start, end);
	return undefined;
}

describe('scripts/wasm/pad.ts', () => {
	it('counts bodies under 50 bytes', () => {
		expect(bodySizes(mixed).filter((s) => s >= 50)).toHaveLength(3);
		expect(smallShare(mixed)).toEqual({ functions: 4, small: 1 });
	});

	it('pads the share to the target and keeps exports and imports', () => {
		const out = padShare(mixed, 0.6);
		const { functions, small } = smallShare(out);
		expect(small / functions).toBeGreaterThanOrEqual(0.6);
		expect(WebAssembly.validate(out)).toBe(true);
		const before = new WebAssembly.Module(mixed);
		const after = new WebAssembly.Module(out);
		expect(WebAssembly.Module.exports(after)).toEqual(WebAssembly.Module.exports(before));
		expect(WebAssembly.Module.imports(after)).toEqual(WebAssembly.Module.imports(before));
	});

	it('copies every section other than type, function and code byte for byte', () => {
		const out = padShare(mixed, 0.6);
		for (const id of [0, 2, 4, 5, 6, 7, 8, 9, 11, 12]) {
			expect(section(out, id)).toEqual(section(mixed, id));
		}
	});

	it('reuses an existing () -> () type', () => {
		const withVoid = build(`(module
			(memory (export "memory") 1)
			(func (export "s") (local i32) (local.set 0 (i32.const 1)))
			(func (export "a") (param i32) ${big})
		)`);
		const out = padShare(withVoid, 0.6);
		expect(section(out, 1)).toEqual(section(withVoid, 1));
	});

	it('adds a () -> () type when the module has none', () => {
		const out = padShare(noVoid, 0.6);
		expect(WebAssembly.validate(out)).toBe(true);
		expect(section(out, 1)!.length).toBe(section(noVoid, 1)!.length + 3);
	});

	it('is a no-op on a second pass', () => {
		const once = padShare(mixed, 0.6);
		expect(padShare(once, 0.6)).toEqual(once);
	});

	it('returns the input when it already meets the target', () => {
		expect(padShare(mixed, 0.2)).toBe(mixed);
	});

	it('rejects a target of 1 or more', () => {
		expect(() => padShare(mixed, 1)).toThrow();
	});
});
