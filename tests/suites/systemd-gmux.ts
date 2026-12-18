import { createHash } from 'node:crypto';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { appendCpio } from '../../scripts/wasm/cpio-append.ts';
import { Machine } from '../../src/worker/machine/machine.ts';

/**
 * The systemd transcript on gmux: a machine whose PID 1 is the census systemd (the multicall binary,
 * `rdinit=` it), whose systemctl, journalctl and systemd-journald are the census helpers, with the
 * fixture's own units. The transcript runs as a unit (fx-transcript.service) and the machine prints
 * it on the console. Nothing here replaces a systemd component: the programs are the build's own.
 * `node --experimental-strip-types tests/suites/systemd-gmux.ts <stage dir> <systemd source tree>`;
 * the stage dir holds systemd.wasm, systemctl.wasm, journalctl.wasm and systemd-journald.wasm with
 * a .fuel.wasm beside each. PAGES sets the machine's memory (default 1200), SECONDS the limit
 * (default 240), RAW=<file> the whole console, GMUX_BUILD another build.
 */
export const HELPERS = ['systemctl', 'journalctl'];
export const CMDLINE =
	'maxcpus=3 root=/dev/ram0 rootfstype=ramfs rdinit=/usr/lib/systemd/systemd console=hvc console=ttyS0 systemd.log_target=journal-or-kmsg systemd.log_color=0';
// the upstream files the fixture takes as they are, from the systemd source tree's units/
export const UPSTREAM = [
	'basic.target',
	'final.target',
	'local-fs.target',
	'multi-user.target',
	'paths.target',
	'shutdown.target',
	'slices.target',
	'sockets.target',
	'swap.target',
	'sysinit.target',
	'timers.target',
	'systemd-journald.socket',
	'systemd-journald-dev-log.socket'
];
const SUITE = join(import.meta.dirname, 'systemd');

/** the fixture's files, as path=source pairs: units, scripts and the machine id; both arms get these */
export function fixture(sdSrc: string): string[] {
	const sys = '/usr/lib/systemd/system';
	const list = (dir: string) => readdirSync(join(SUITE, dir)).sort();
	return [
		...UPSTREAM.map((u) => `${sys}/${u}=${join(sdSrc, 'units', u)}`),
		...list('units').map((u) => `${sys}/${u}=${join(SUITE, 'units', u)}`),
		...list('fx').map((f) => `/fx/${f}=${join(SUITE, 'fx', f)}`),
		`/etc/machine-id=${join(SUITE, 'machine-id')}`
	];
}

/** the initramfs pairs (path in the machine=local file): the census programs, then the fixture's files */
export function pairs(stage: string, sdSrc: string): string[] {
	return [
		`/usr/lib/systemd/systemd=${join(stage, 'systemd.wasm')}`,
		`/usr/lib/systemd/systemd-journald=${join(stage, 'systemd-journald.wasm')}`,
		...HELPERS.map((h) => `/usr/bin/${h}=${join(stage, `${h}.wasm`)}`),
		...fixture(sdSrc)
	];
}

/** the transcript from a machine's console: from its first step to the end marker, or what was printed */
export function transcriptOf(console: string): string {
	const text = console.replace(/\r/g, '');
	const at = text.indexOf('## facts');
	if (at < 0) return '';
	const end = text.indexOf('TRANSCRIPT-END', at);
	return `${text.slice(at, end < 0 ? undefined : end)}TRANSCRIPT-END\n`;
}

const sha256 = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');

async function run(stage: string, sdSrc: string, raw?: string) {
	const root = new URL('../../', import.meta.url).pathname;
	const build = process.env.GMUX_BUILD ?? join(root, 'build');
	const read = (p: string) => new Uint8Array(readFileSync(p));
	const kdir = join(build, 'kernel');
	const manifest = JSON.parse(readFileSync(join(kdir, 'manifest.json'), 'utf8'));
	const initrd = join(mkdtempSync(join(tmpdir(), 'gmux-systemd-')), 'initramfs.cpio');
	appendCpio(join(kdir, 'initramfs.bin'), initrd, pairs(stage, sdSrc));
	const registry = new Map<string, WebAssembly.Module>([
		[manifest.busybox as string, new WebAssembly.Module(read(join(kdir, 'busybox.wasm')))]
	]);
	if (manifest.katybug)
		registry.set(manifest.katybug, new WebAssembly.Module(read(join(kdir, 'katybug.wasm'))));
	for (const p of ['systemd', 'systemd-journald', ...HELPERS])
		registry.set(
			sha256(read(join(stage, `${p}.wasm`))),
			new WebAssembly.Module(read(join(stage, `${p}.fuel.wasm`)))
		);
	let output = '';
	const started = Date.now();
	const limit = Number(process.env.SECONDS ?? 240) * 1000;
	if (raw) writeFileSync(raw, '');
	const machine = new Machine({
		vmlinux: new WebAssembly.Module(read(join(kdir, 'vmlinux.wasm'))),
		initrd: read(initrd),
		cmdline: CMDLINE,
		registry,
		maximumPages: Number(process.env.PAGES ?? 1200),
		sha256,
		sharedKernel: true,
		write: (text) => {
			output += text;
			if (raw) appendFileSync(raw, text);
		}
	});
	const outcome = await machine.run(
		() => output.includes('TRANSCRIPT-END') || Date.now() - started > limit,
		(ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50)))
	);
	const initLine = /Run \/usr\/lib\/systemd\/systemd as init process/.test(output);
	return { output, outcome, initLine, ms: Date.now() - started };
}

if (import.meta.main && process.argv[2] === '--fixture') {
	console.log(fixture(process.argv[3]!).join('\n'));
} else if (import.meta.main) {
	const [stage, sdSrc] = process.argv.slice(2);
	if (!stage || !sdSrc)
		throw new Error('usage: systemd-gmux.ts <stage dir> <systemd source tree>');
	const { output, outcome, initLine, ms } = await run(stage, sdSrc, process.env.RAW);
	process.stdout.write(transcriptOf(output));
	console.error(`outcome=${outcome} init-line=${initLine} ms=${ms}`);
	process.exit(0);
}
