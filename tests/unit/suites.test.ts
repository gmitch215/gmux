import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { same } from '../suites/account.ts';
import { statuses as bbStatuses, tally } from '../suites/busybox-diff.ts';
import * as bb from '../suites/busybox-gmux.ts';
import { command, pairs, results, settle } from '../suites/coreutils-gmux.ts';
import { statuses } from '../suites/lua-diff.ts';
import * as sudo from '../suites/sudo-diff.ts';
import * as sd from '../suites/systemd-diff.ts';
import * as sdm from '../suites/systemd-gmux.ts';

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

describe('tests/suites, the systemd transcript', () => {
	const id = 'bdbd1f16c29444f7b8765ad79e8e6aa9';

	it('removes times, PIDs, ids and the version line and nothing else', () => {
		const text = [
			'systemctl: systemd 262 (262-3.fc44)',
			`     Active: active (running) since Fri 2026-12-18 06:17:33 UTC; 2s ago`,
			` Invocation: ${id}`,
			'      Tasks: 1 (limit: 5568)',
			'     Memory: 184K (peak: 548K)',
			'        CPU: 1ms',
			'   Main PID: 20 (sleep)',
			'             \u2514\u250020 /bin/sleep 3600',
			'fx-simple.service: Sent signal SIGKILL to main process 75 (sleep) on client request.',
			'simple-up at 17:33:01.123456',
			'Started Simple test service.',
			'ActiveState=active'
		].join('\n');
		expect(sd.normalize(text).split('\n')).toEqual([
			'systemctl: <version>',
			'     Active: active (running) since <time>; <time>',
			' Invocation: <id>',
			'      Tasks: <count> (limit: <limit>)',
			'     Memory: <size>',
			'        CPU: <time>',
			'   Main PID: <pid> (sleep)',
			'             \u2514\u2500<pid> /bin/sleep 3600',
			'fx-simple.service: Sent signal SIGKILL to main process <pid> (sleep) on client request.',
			'simple-up at <time>',
			'Started Simple test service.',
			'ActiveState=active'
		]);
		// the task limit scales with RAM, so the two arms' limits differ
		expect(sd.normalize('      Tasks: 1 (limit: 340)')).toBe(
			sd.normalize('      Tasks: 1 (limit: 5568)')
		);
	});

	const native = [
		'## facts',
		'pid1=systemd',
		'systemctl: systemd 262 (262)',
		'journalctl: systemd 262 (262)',
		'## start',
		'rc=0',
		'# state fx-simple.service',
		'ActiveState=active',
		'SubState=running',
		'# journal own fx-simple.service',
		'simple-up',
		'## stop',
		'rc=0',
		'# state fx-simple.service',
		'ActiveState=inactive',
		'SubState=dead',
		''
	].join('\n');

	it('splits a transcript into steps and takes one from a machine console', () => {
		expect([...sd.steps(native).keys()]).toEqual(['facts', 'start', 'stop']);
		const console = 'boot noise\r\n## facts\r\npid1=systemd\r\nTRANSCRIPT-END\r\nlater\r\n';
		expect(sdm.transcriptOf(console)).toBe('## facts\npid1=systemd\nTRANSCRIPT-END\n');
		expect(sdm.transcriptOf('no steps here')).toBe('');
	});

	it('calls a step equal only when its text matches and systemd holds the state behind it', () => {
		const same = native.replace('systemd 262 (262)', 'systemd 262 (262-x)');
		expect(sd.compare(native, same).map((r) => r.status)).toEqual(['equal', 'equal']);
		const activating = native.replace('ActiveState=active', 'ActiveState=activating');
		const rows = sd.compare(native, activating);
		expect(rows[0]).toMatchObject({ step: 'start', status: 'differ' });
		expect(rows[0]!.first).toContain('ActiveState=activating');
		const printed = native.replace('simple-up', 'simple-up-elsewhere');
		expect(sd.compare(printed, printed)[0]).toMatchObject({
			status: 'not-passing',
			unbacked: ['/^simple-up$/']
		});
	});

	it('compares the entries of a journal section as a set, and still sees a missing one', () => {
		const step = (entries: string[]) =>
			[
				'## missing',
				'rc=0',
				'# journal -u x',
				...entries,
				'# state x',
				'ActiveState=failed'
			].join('\n');
		const a = step(['Started X.', 'x: Unable to locate executable']);
		const swapped = step(['x: Unable to locate executable', 'Started X.']);
		expect(sd.compare(a, swapped)[0]!.status).not.toBe('differ');
		const lost = step(['x: Unable to locate executable']);
		expect(sd.compare(a, lost)[0]).toMatchObject({ status: 'differ' });
		expect(
			sd.sortJournals(['rc=0', '# journal own x', 'b', 'a', '# state x', 'z', 'y'])
		).toEqual(['rc=0', '# journal own x', 'a', 'b', '# state x', 'z', 'y']);
	});

	it('checks the facts and a unit whose binary does not exist', () => {
		expect(sd.facts(sd.steps(native).get('facts')!)).toEqual([]);
		expect(sd.facts(['pid1=busybox'])).toContain('pid1=systemd');
		const missing = ['# state fx-missing.service', 'ActiveState=failed', 'ExecMainStatus=203'];
		expect(sd.backing('missing', missing)).toEqual([]);
		expect(sd.backing('missing', ['# state fx-missing.service', 'ActiveState=active'])).toEqual(
			['fx-missing.service ActiveState=failed', 'ExecMainStatus=203']
		);
	});

	it('puts the census programs and the fixture at their paths in the machine', () => {
		const list = sdm.pairs('/s', '/u');
		expect(list.slice(0, 4)).toEqual([
			'/usr/lib/systemd/systemd=/s/systemd.wasm',
			'/usr/lib/systemd/systemd-journald=/s/systemd-journald.wasm',
			'/usr/bin/systemctl=/s/systemctl.wasm',
			'/usr/bin/journalctl=/s/journalctl.wasm'
		]);
		expect(list).toContain(
			'/usr/lib/systemd/system/multi-user.target=/u/units/multi-user.target'
		);
		expect(list.some((p) => p.startsWith('/fx/transcript.sh='))).toBe(true);
		expect(list.some((p) => p.startsWith('/usr/lib/systemd/system/fx-missing.service='))).toBe(
			true
		);
		expect(sdm.CMDLINE).toContain('rdinit=/usr/lib/systemd/systemd');
		expect(sdm.CMDLINE).toContain('systemd.log_target=journal-or-kmsg');
	});
});

describe('tests/suites, the sudo transcript', () => {
	it('keys each step by user and label, drops the console prompts and lists KIND lines apart', () => {
		const text = [
			'~ # == alice: sudo -u nobody id',
			'uid=65534(nobody) gid=65534(nobody)',
			'KIND own',
			'rc=0',
			'== bob: sudo -l',
			'rc=1',
			'== end',
			'END-42'
		].join('\r\n');
		const got = sudo.steps(text);
		expect([...got.steps]).toEqual([
			['alice: sudo -u nobody id', 'uid=65534(nobody) gid=65534(nobody)\nrc=0'],
			['bob: sudo -l', 'rc=1']
		]);
		expect(got.kinds).toEqual(['alice: sudo -u nobody id: KIND own']);
	});

	it('normalizes times, process ids and the host, and only the cross build part of the options', () => {
		expect(sudo.normalize('Mon Dec 14 22:03:11 sudo[412]: pid=77 at 10:11:12')).toBe(
			'DATE TIME sudo[PID]: pid=PID at TIME'
		);
		expect(sudo.normalize('Matching Defaults entries for alice on (none):')).toBe(
			'Matching Defaults entries for alice on HOST:'
		);
		expect(sudo.normalize('Sorry, user carol may not run sudo on abc123.')).toBe(
			'Sorry, user carol may not run sudo on HOST'
		);
		const options = 'Configure options: --disable-shared --without-pam';
		expect(
			sudo.normalize(
				`${options.replace('options: ', 'options: --host=wasm32-unknown-linux-musl --build=x86_64-linux-gnu ')} LDFLAGS=--target=wasm-linux-musl -Wl,-Bsymbolic`
			)
		).toBe(options);
		expect(sudo.normalize('Configure options: --without-pam --with-pam-login')).toBe(
			'Configure options: --without-pam --with-pam-login'
		);
	});
});
