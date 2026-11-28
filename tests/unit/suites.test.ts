import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { same } from '../suites/account.ts';
import { statuses as bbStatuses, tally } from '../suites/busybox-diff.ts';
import * as bb from '../suites/busybox-gmux.ts';
import { command, pairs, results, settle } from '../suites/coreutils-gmux.ts';
import { statuses } from '../suites/lua-diff.ts';

describe('tests/suites, the upstream suite runner', () => {
	it("reads the driver's lines from a machine's console, CRs and log lines and all", () => {
		const console =
			'~ # sh /coreutils-test.sh tests/a.sh tests/b/c.sh\r\nPASS tests/a.sh\r\n| a log line\r\n' +
			'SKIP tests/b/c.sh\r\nFAIL tests/not-a-line\r\nFAIL: tests/x.sh\r\nERROR tests/d.sh\r\nEND-42\r\n';
		expect([...results(console)]).toEqual([
			['tests/a.sh', 'PASS'],
			['tests/b/c.sh', 'SKIP'],
			['tests/not-a-line', 'FAIL'],
			['tests/d.sh', 'ERROR']
		]);
	});

	it('types one line per batch, ending with a marker the command itself does not echo', () => {
		const c = command(['tests/a.sh', 'tests/b.sh']);
		expect(c).toBe('sh /coreutils-test.sh tests/a.sh tests/b.sh 2>&1; echo END-$((6*7))');
		expect(c).not.toContain('END-42');
		expect(command(['tests/a.sh'], true)).toMatch(/^CU_LOG=1 sh /);
	});

	it('ends a hung test as TIMEOUT and runs the rest of its batch again, or reports LOST', () => {
		const got = new Map([
			['a', 'PASS'],
			['b', 'FAIL']
		]);
		expect(settle(['a', 'b'], got, true)).toEqual({ lines: ['PASS a', 'FAIL b'], rest: [] });
		expect(settle(['a', 'b', 'c', 'd'], got, true)).toEqual({
			lines: ['PASS a', 'FAIL b', 'TIMEOUT c'],
			rest: ['d']
		});
		expect(settle(['a', 'b', 'c', 'd'], got, false)).toEqual({
			lines: ['PASS a', 'FAIL b', 'LOST c', 'LOST d'],
			rest: []
		});
		expect(settle(['c'], new Map(), true)).toEqual({ lines: ['TIMEOUT c'], rest: [] });
	});

	it('puts the tree under /cu with its bash and the driver', () => {
		const cu = mkdtempSync(join(tmpdir(), 'gmux-suite-'));
		mkdirSync(join(cu, 'tests/misc'), { recursive: true });
		writeFileSync(join(cu, 'tests/misc/echo.sh'), '');
		writeFileSync(join(cu, 'links.txt'), '');
		expect(pairs(cu, '/b/bash', '/d/test.sh').sort()).toEqual(
			[
				`/cu/links.txt=${cu}/links.txt`,
				`/cu/tests/misc/echo.sh=${cu}/tests/misc/echo.sh`,
				'/bin/bash=/b/bash',
				'/coreutils-test.sh=/d/test.sh'
			].sort()
		);
	});

	it("compares two runs' lines, TIMEOUT and LOST included, and skips log lines", () => {
		const text = 'PASS tests/a.sh\nTIMEOUT tests/b.sh\n| log\nLOST tests/c.sh\nok 3 of 3\n';
		expect([...statuses(text)]).toEqual([
			['tests/a.sh', 'PASS'],
			['tests/b.sh', 'TIMEOUT'],
			['tests/c.sh', 'LOST']
		]);
	});

	it('compares an account with what it held before, whatever the order', () => {
		const before = { workers: ['a', 'b'], namespaces: ['n'], kv: ['x', 'y'] };
		expect(same(before, { workers: ['b', 'a'], namespaces: ['n'], kv: ['y', 'x'] })).toBe(true);
		expect(same(before, { ...before, workers: ['a', 'b', 'gmux-suite'] })).toBe(false);
		expect(same(before, { ...before, namespaces: [] })).toBe(false);
		expect(same(before, { ...before, kv: ['x'] })).toBe(false);
	});
});

describe("tests/suites, BusyBox's testsuite runner", () => {
	it('reads status lines and finished applets from a console and settles a hung applet', () => {
		const console =
			'~ # cp /bin/busybox /bb/busybox; sh /busybox-test.sh cat wc\r\nPASS cat cat -e\r\n' +
			'| ====\r\nFAIL cat cat-prints a file\r\nDONE cat\r\nUNTESTED wc wc-counts\r\nEND-42\r\n';
		const out = bb.results(console);
		expect(out.lines).toEqual([
			'PASS cat cat -e',
			'FAIL cat cat-prints a file',
			'UNTESTED wc wc-counts'
		]);
		expect([...out.done]).toEqual(['cat']);
		expect(bb.settle(['cat', 'wc', 'sed'], out, true)).toEqual({
			lines: [...out.lines, 'TIMEOUT wc (applet)'],
			rest: ['sed']
		});
		expect(bb.settle(['cat', 'wc', 'sed'], out, false).lines.slice(3)).toEqual([
			'LOST wc (applet)',
			'LOST sed (applet)'
		]);
		expect(bb.command(['cat'])).toBe(
			'cp /bin/busybox /bb/busybox; sh /busybox-test.sh cat 2>&1; echo END-$((6*7))'
		);
	});

	it('stages the suite under /bb/testsuite with the config and the driver, and lists applets', () => {
		const dir = mkdtempSync(join(tmpdir(), 'gmux-bb-'));
		mkdirSync(join(dir, 'cat'));
		writeFileSync(join(dir, 'cat/cat-a'), '');
		writeFileSync(join(dir, 'cat.tests'), '');
		writeFileSync(join(dir, 'sed.tests'), '');
		writeFileSync(join(dir, 'awk_t1.tar.bz2'), '');
		expect(bb.applets(dir)).toEqual(['cat', 'sed']);
		expect(bb.pairs(dir, '/c/.config', '/d/t.sh')).toContain(
			`/bb/testsuite/cat/cat-a=${dir}/cat/cat-a`
		);
		expect(bb.pairs(dir, '/c/.config', '/d/t.sh').slice(-2)).toEqual([
			'/bb/.config=/c/.config',
			'/busybox-test.sh=/d/t.sh'
		]);
	});

	it('keys each test by applet and name, numbers a repeat, and tallies per status', () => {
		const text =
			'PASS seq seq (exit with error)\nFAIL seq seq (exit with error)\nSKIPPED a b\nDONE a\nTIMEOUT c (applet)\n';
		const map = bbStatuses(text);
		expect([...map]).toEqual([
			['seq seq (exit with error)', 'PASS'],
			['seq seq (exit with error) #2', 'FAIL'],
			['a b', 'SKIPPED'],
			['c (applet)', 'TIMEOUT']
		]);
		expect(tally(map)).toEqual({ PASS: 1, FAIL: 1, SKIPPED: 1, TIMEOUT: 1 });
	});
});
