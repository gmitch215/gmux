import { spawnSync } from 'node:child_process';
import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const dir = mkdtempSync(join(tmpdir(), 'cxx-strict-'));
const stub = join(dir, 'cc-strict');
writeFileSync(
	stub,
	'#!/usr/bin/env bash\nprintf "libs=%s\\n" "$GMUX_CXX_LIBS"\nprintf "%s\\n" "$@"\n[ -n "$STUB_FAIL" ] && { echo "cc-strict: unresolved: missing" >&2; exit 1; }\nexit 0\n'
);
chmodSync(stub, 0o755);

const run = (args: string[], env: Record<string, string> = {}) =>
	spawnSync('scripts/c++-strict', args, {
		encoding: 'utf8',
		env: { PATH: process.env.PATH, CC_STRICT: stub, CXX_PREFIX: '/p', ...env }
	});

describe('scripts/c++-strict', () => {
	it('gives a compile the libc++ headers and wasm exceptions, and no libraries', () => {
		const out = run(['-c', 'a.cc', '-o', 'a.o']).stdout.trim().split('\n');
		expect(out).toEqual(
			expect.arrayContaining(['-nostdinc++', '/p/include/c++/v1', '-fwasm-exceptions'])
		);
		expect(out.slice(-3)).toEqual(['a.cc', '-o', 'a.o']);
		expect(out.some((a) => a.startsWith('-l'))).toBe(false);
	});

	it('hides symbols, since wasm-ld -shared imports every weak default one', () => {
		const out = run(['-c', 'a.cc']).stdout;
		expect(out).toContain('-fvisibility=hidden');
		expect(out).toContain('-D_LIBCPP_DISABLE_VISIBILITY_ANNOTATIONS');
	});

	it('links libc++, libc++abi and libunwind after the caller arguments', () => {
		const out = run(['a.o', '-o', 'a.out', '-lssl']).stdout.trim().split('\n');
		expect(out.slice(-4)).toEqual(['-L/p/lib', '-lc++', '-lc++abi', '-lunwind']);
		expect(out.indexOf('-lssl')).toBeLessThan(out.indexOf('-lc++'));
	});

	it('hands cc-strict the libraries again for its entry stub on a link only', () => {
		expect(run(['a.o']).stdout).toContain('libs=-L/p/lib -lc++ -lc++abi -lunwind\n');
		expect(run(['-c', 'a.cc']).stdout).toContain('libs=\n');
	});

	it('adds no libraries to a version or target query', () => {
		for (const flag of ['--version', '-dumpmachine', '-print-search-dirs', '-E'])
			expect(run([flag]).stdout).not.toContain('-lc++');
	});

	it('passes cc-strict refusal of an undefined symbol through', () => {
		const result = run(['a.o'], { STUB_FAIL: '1' });
		expect(result.status).toBe(1);
		expect(result.stderr).toContain('cc-strict: unresolved');
	});

	it('refuses to run without the prefix holding libc++', () => {
		const result = run(['a.o'], { CXX_PREFIX: '' });
		expect(result.status).not.toBe(0);
		expect(result.stderr).toContain('CXX_PREFIX');
	});
});
