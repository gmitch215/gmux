import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync,
	writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { appendCpio } from '../../scripts/wasm/cpio-append.ts';
import { Machine } from '../../src/worker/machine/machine.ts';

/**
 * sudo on gmux, in two modes. `transcript` (default): the test users and sudo set up as root on the
 * console, then each user's transcript through su, printed as the lines the native half prints
 * (sudo-diff.ts compares them); FORM=guarded runs the guarded builds a non-root exec used before
 * kernel.gmux_own_exec, and each lookup of a program's build is counted by hash.
 * `node --experimental-strip-types tests/suites/sudo-gmux.ts <sudo.wasm> <sudo evacuated.wasm> <who.wasm>`.
 * `check`: sudo's check recipes (sudo-data/check.sh) over a tree of built programs and regress data in
 * sudo's layout, a fresh machine per group, one status line per test.
 * `MODE=check node --experimental-strip-types tests/suites/sudo-gmux.ts <tree> [group...]`.
 * FORM=own|guarded (default own), GMUX_BUILD another build, PAGES the machine's memory (default 2400),
 * WALL the seconds a machine may run (default 600), RAW=<file> the console, EXTRA=<file> shell lines
 * typed in place of the transcripts, FUEL_CACHE=<dir> where instrumented programs are kept
 */
const check = process.env.MODE === 'check';
const args = process.argv.slice(2);
const root = new URL('../../', import.meta.url).pathname;
const build = process.env.GMUX_BUILD ?? join(root, 'build');
const data = join(root, 'tests/suites/sudo-data');
const form = process.env.FORM ?? 'own';
const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const read = (path: string) => new Uint8Array(readFileSync(join(build, path)));
const scratch = mkdtempSync(join(tmpdir(), 'gmux-sudo-'));
const cache = process.env.FUEL_CACHE;
if (cache) mkdirSync(cache, { recursive: true });
const hashOf = (path: string) => sha256(new Uint8Array(readFileSync(path)));
const isWasm = (path: string) => {
	const head = readFileSync(path).subarray(0, 4);
	return head[0] === 0 && head[1] === 0x61 && head[2] === 0x73 && head[3] === 0x6d;
};

/** a Map that counts the builds the host looks up, by program name */
class Counting extends Map<string, WebAssembly.Module> {
	seen = new Map<string, number>();
	kind: string;
	names: Map<string, string>;
	constructor(kind: string, names: Map<string, string>) {
		super();
		this.kind = kind;
		this.names = names;
	}
	override get(hash: string) {
		const key = `${this.names.get(hash) ?? hash.slice(0, 8)} ${this.kind}`;
		this.seen.set(key, (this.seen.get(key) ?? 0) + 1);
		return super.get(hash);
	}
}

const fuel = (src: string, name: string) => {
	const kept = cache ? join(cache, `${hashOf(src)}.${name}.wasm`) : '';
	if (kept && existsSync(kept)) return new WebAssembly.Module(readFileSync(kept));
	const out = kept || join(scratch, `${name}.fuel.wasm`);
	execFileSync(join(root, 'scripts/wasm/instrument.sh'), [src, out]);
	return new WebAssembly.Module(readFileSync(out));
};

/** the guarded build of a program, as tests/c/run.ts makes the isolation probe's */
const guard = (src: string, name: string) => {
	const wat = join(scratch, `${name}.wat`);
	execFileSync('wasm2wat', [
		'--enable-threads',
		'--enable-exceptions',
		'--generate-names',
		src,
		'-o',
		wat
	]);
	execFileSync(join(root, 'scripts/ts'), [
		join(root, 'scripts/wasm/guard-pass.ts'),
		wat,
		`${wat}.guard`,
		'--inline'
	]);
	const wasm = join(scratch, `${name}.guard.wasm`);
	execFileSync('wat2wasm', [
		'--enable-threads',
		'--enable-exceptions',
		'--enable-multi-memory',
		`${wat}.guard`,
		'-o',
		wasm
	]);
	return fuel(wasm, `${name}.guard`);
};

const manifest = JSON.parse(readFileSync(join(build, 'kernel/manifest.json'), 'utf8'));
const names = new Map([[manifest.busybox as string, 'busybox']]);
const registry = new Counting('plain', names);
const guarded = new Counting('guarded', names);
registry.set(manifest.busybox, new WebAssembly.Module(read('kernel/busybox.wasm')));
guarded.set(manifest.busybox, new WebAssembly.Module(read('kernel/busybox.guard.wasm')));

/** one machine: the initramfs pairs, the lines typed at its root prompt, until END-42 or the wall */
async function boot(pairs: string[], lines: string[]) {
	const initrd = join(scratch, 'initramfs.cpio');
	appendCpio(join(build, 'kernel/initramfs.bin'), initrd, pairs);
	let output = '';
	let typed = false;
	const machine = new Machine({
		vmlinux: new WebAssembly.Module(read('kernel/vmlinux.wasm')),
		initrd: new Uint8Array(readFileSync(initrd)),
		cmdline: 'maxcpus=3 root=/dev/ram0 rootfstype=ramfs init=/init console=hvc console=ttyS0',
		registry,
		guarded,
		maximumPages: Number(process.env.PAGES ?? 2400),
		sha256,
		sharedKernel: true,
		write: (text) => {
			output += text;
			if (!typed && output.includes('# ')) {
				typed = true;
				machine.type(`stty -echo\n${lines.join('\n')}\n`);
			}
		}
	});
	const started = Date.now();
	const wall = Number(process.env.WALL ?? 600) * 1000;
	await machine.run(
		() => output.includes('END-42') || Date.now() - started > wall,
		(ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50)))
	);
	if (process.env.RAW) writeFileSync(process.env.RAW, output);
	return {
		output: output.replace(/\r/g, '').replace(/^(~ # )+/gm, ''),
		machine,
		ms: Date.now() - started
	};
}

function report(machine: Machine, ms: number) {
	const s = machine.stats;
	console.log(
		`BUILDS ${form}: ${[...registry.seen, ...guarded.seen].map(([k, n]) => `${k} x${n}`).join(', ')}`
	);
	console.log(
		`STATS ${form}: userExecs ${s.userExecs}, guardedExecs ${s.guardedExecs}, userCopies ${s.userCopies}, unknown ${JSON.stringify(s.unknownExecutables)}`
	);
	console.log(`WALL ${form}: ${ms} ms`);
}

if (check) {
	const [tree, ...groups] = args;
	if (!tree) throw new Error('usage: MODE=check sudo-gmux.ts <tree> [group...]');
	const walk = (dir: string): string[] =>
		readdirSync(dir).flatMap((n) => {
			const p = join(dir, n);
			return statSync(p).isDirectory() ? walk(p) : [p];
		});
	const files = walk(tree);
	for (const f of files)
		if (isWasm(f)) {
			names.set(hashOf(f), relative(tree, f));
			registry.set(hashOf(f), fuel(f, relative(tree, f).replace(/\W/g, '_')));
		}
	const pairs = [
		...files.map((f) => `/sc/sudo-1.9.17p2/${relative(tree, f)}=${f}`),
		`/sudo-data/check.sh=${join(data, 'check.sh')}`
	];
	for (const group of groups.length ? groups : ['util', 'sudoers', 'src']) {
		const { output, machine, ms } = await boot(pairs, [
			'mkdir -p /tmp /run; chmod 1777 /tmp',
			`sh /sudo-data/check.sh /sc/sudo-1.9.17p2 ${group} 2>&1`,
			'echo END-$((6*7))'
		]);
		console.log(output);
		report(machine, ms);
	}
	process.exit(0);
}

const [sudoPath, sudoRun, whoPath] = args;
if (!sudoPath || !sudoRun || !whoPath)
	throw new Error('usage: sudo-gmux.ts <sudo.wasm> <sudo evacuated.wasm> <who.wasm>');
names.set(hashOf(sudoPath), 'sudo');
names.set(hashOf(whoPath), 'who');
registry.set(hashOf(sudoPath), new WebAssembly.Module(readFileSync(sudoRun)));
registry.set(hashOf(whoPath), fuel(whoPath, 'who'));
guarded.set(hashOf(whoPath), guard(whoPath, 'who'));

const lines = [
	'cp /sudo-data/passwd /sudo-data/group /sudo-data/shadow /sudo-data/sudoers /etc/',
	'chmod 600 /etc/shadow; chmod 440 /etc/sudoers',
	'echo "root secret" > /etc/rootonly; chmod 600 /etc/rootonly',
	'chmod 4755 /usr/bin/sudo',
	'cp /usr/local/bin/sudo-who /usr/local/bin/sudo-who-suid; chmod 4755 /usr/local/bin/sudo-who-suid',
	'mkdir -p /run/sudo /var/run /var/db/sudo /usr/sbin; chmod 711 /run/sudo; chmod 1777 /tmp',
	'ln -s "$(which busybox)" /usr/sbin/sendmail',
	form === 'guarded' ? 'echo 0 > /proc/sys/kernel/gmux_own_exec' : 'true',
	'echo "== setup done"',
	'echo "own_exec=$(cat /proc/sys/kernel/gmux_own_exec)"',
	'W=$(/usr/local/bin/sudo-who window); echo "window $W"',
	'echo "== root: sudo -V"; sudo -V 2>&1',
	...(process.env.EXTRA
		? [readFileSync(process.env.EXTRA, 'utf8')]
		: ['alice', 'bob', 'carol'].map(
				(u) =>
					`echo; su -s /bin/sh ${u} -c "KINDARGS='kind $W' sh /sudo-data/transcript.sh ${u}" 2>&1`
			)),
	'echo "== end"; echo END-$((6*7))'
];
const { output, machine, ms } = await boot(
	[
		`/usr/bin/sudo=${sudoPath}`,
		`/usr/local/bin/sudo-who=${whoPath}`,
		...['passwd', 'group', 'shadow', 'sudoers', 'transcript.sh', 'bob-password'].map(
			(f) => `/sudo-data/${f}=${join(data, f)}`
		)
	],
	lines
);
const at = output.indexOf('== setup done');
console.log(output.slice(at < 0 ? 0 : at));
report(machine, ms);
process.exit(0);
