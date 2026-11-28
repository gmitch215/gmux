import { createHash } from 'node:crypto';
import {
	appendFileSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	statSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, relative } from 'node:path';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { appendCpio } from '../../scripts/wasm/cpio-append.ts';
import { Machine } from '../../src/worker/machine/machine.ts';

/**
 * BusyBox's own testsuite on gmux, in batches of applets, a fresh machine for each: the build's
 * busybox at /bb/busybox, its .config at /bb/.config, the suite's testsuite/ directory at
 * /bb/testsuite and tests/suites/busybox-test.sh printing a line per test. Runs the machines in
 * Node; --stage writes the initramfs and exits.
 * `node --experimental-strip-types tests/suites/busybox-gmux.ts <testsuite dir> <.config> [--stage F] [applet...]`;
 * BATCH sets the applets per machine (default 6), PAGES the machine's memory (default 1200),
 * BB_LOG=1 the diff of each failing test, RAW=<file> every machine's console, GMUX_BUILD another
 * build, TEST_TIMEOUT the seconds an applet's tests may take without a line before its machine is
 * ended and it prints TIMEOUT (default 300), TIMES=<file> the ms each applet took
 */
const STATUS = /^(PASS|FAIL|SKIPPED|UNTESTED) (\S+) (.*?)\r?$/gm;
const DONE = /^DONE (\S+)\r?$/gm;
const DRIVER = '/busybox-test.sh';

/** the initramfs pairs (path in the machine=local file) for the suite, the build's config and the driver */
export function pairs(suite: string, config: string, driver: string): string[] {
	const walk = (dir: string): string[] =>
		readdirSync(dir).flatMap((n) => {
			const p = join(dir, n);
			return statSync(p).isDirectory() ? walk(p) : [p];
		});
	return [
		...walk(suite).map((f) => `/bb/testsuite/${relative(suite, f)}=${f}`),
		`/bb/.config=${config}`,
		`${DRIVER}=${driver}`
	];
}

/**
 * the command a machine runs for one batch, ending with a marker the runner waits for: the image's
 * /bin/busybox is a stub the machine resolves to the build's BusyBox, and copying it gives /bb/busybox
 */
export const command = (applets: string[], log = false) =>
	`cp /bin/busybox /bb/busybox; ${log ? 'BB_LOG=1 ' : ''}sh ${DRIVER} ${applets.join(' ')} 2>&1; echo END-$((6*7))`;

/** the driver's test lines in a machine's output, "STATUS applet name" in order, and the applets that finished */
export function results(output: string): { lines: string[]; done: Set<string> } {
	return {
		lines: [...output.matchAll(STATUS)].map((m) => `${m[1]} ${m[2]} ${m[3]}`),
		done: new Set([...output.matchAll(DONE)].map((m) => m[1]!))
	};
}

/**
 * the output lines for a batch and the applets still to run: the lines of the applets that finished,
 * then for the first that did not, the lines it printed and, when its machine was ended for it, a
 * TIMEOUT line (the rest run on a new machine), else LOST
 */
export function settle(
	applets: string[],
	out: { lines: string[]; done: Set<string> },
	timedOut: boolean
): { lines: string[]; rest: string[] } {
	const at = applets.findIndex((a) => !out.done.has(a));
	if (at < 0) return { lines: out.lines, rest: [] };
	if (!timedOut)
		return {
			lines: [...out.lines, ...applets.slice(at).map((a) => `LOST ${a} (applet)`)],
			rest: []
		};
	return {
		lines: [...out.lines, `TIMEOUT ${applets[at]} (applet)`],
		rest: applets.slice(at + 1)
	};
}

/** a machine in this thread, sending each chunk of its console to `post` until the batch ends */
async function inMachine(
	initrd: string,
	applets: string[],
	post: (text: string) => void
): Promise<void> {
	const root = new URL('../../', import.meta.url).pathname;
	const build = process.env.GMUX_BUILD ?? join(root, 'build');
	const read = (p: string) => new Uint8Array(readFileSync(join(build, p)));
	const manifest = JSON.parse(readFileSync(join(build, 'kernel/manifest.json'), 'utf8'));
	let output = '';
	let typed = false;
	const machine = new Machine({
		vmlinux: new WebAssembly.Module(read('kernel/vmlinux.wasm')),
		initrd: new Uint8Array(readFileSync(initrd)),
		cmdline: 'maxcpus=3 root=/dev/ram0 rootfstype=ramfs init=/init console=hvc console=ttyS0',
		registry: new Map([
			[manifest.busybox as string, new WebAssembly.Module(read('kernel/busybox.wasm'))],
			[manifest.katybug as string, new WebAssembly.Module(read('kernel/katybug.wasm'))]
		]),
		maximumPages: Number(process.env.PAGES ?? 1200),
		sha256: (b) => createHash('sha256').update(b).digest('hex'),
		sharedKernel: true,
		write: (text) => {
			output += text;
			post(text);
			if (!typed && output.includes('# ')) {
				typed = true;
				machine.type(`${command(applets, !!process.env.BB_LOG)}\n`);
			}
		}
	});
	await machine.run(
		() => output.includes('END-42'),
		(ms) => new Promise((r) => setTimeout(r, Math.min(ms, 50)))
	);
}

/** one batch in a worker thread, ended from here when no applet has finished for the time limit */
function inNode(initrd: string, applets: string[]): Promise<{ output: string; timedOut: boolean }> {
	const limit = Number(process.env.TEST_TIMEOUT ?? 300) * 1000;
	return new Promise((resolve) => {
		const worker = new Worker(new URL(import.meta.url), { workerData: { initrd, applets } });
		let output = '';
		let mark = Date.now();
		const finish = (timedOut: boolean) => {
			clearInterval(watchdog);
			void worker.terminate();
			resolve({ output, timedOut });
		};
		const watchdog = setInterval(() => Date.now() - mark > limit && finish(true), 1000);
		worker.on('message', (text: string | null) => {
			if (text === null) return finish(false);
			output += text;
			for (const m of text.matchAll(DONE)) {
				if (process.env.TIMES)
					appendFileSync(process.env.TIMES, `${Date.now() - mark} ${m[1]}\n`);
				mark = Date.now();
			}
		});
		worker.on('error', () => finish(false));
	});
}

if (!isMainThread && workerData?.initrd) {
	const { initrd, applets } = workerData as { initrd: string; applets: string[] };
	await inMachine(initrd, applets, (text) => parentPort!.postMessage(text));
	parentPort!.postMessage(null);
}

/** every applet the suite has a file or directory for, as the driver lists them */
export function applets(suite: string): string[] {
	const names = readdirSync(suite).flatMap((n) =>
		n.endsWith('.tests')
			? [n.slice(0, -'.tests'.length)]
			: statSync(join(suite, n)).isDirectory()
				? [n]
				: []
	);
	return [...new Set(names)].sort();
}

if (import.meta.main) {
	const args = process.argv.slice(2);
	const flag = (name: string) =>
		args.includes(name) ? args.splice(args.indexOf(name), 2)[1]! : null;
	const stage = flag('--stage');
	const [suite, config, ...only] = args;
	if (!suite || !config)
		throw new Error(
			'usage: busybox-gmux.ts <testsuite dir> <.config> [--stage <initramfs>] [applet...]'
		);
	const all = only.length ? only : applets(suite);
	const size = Number(process.env.BATCH ?? 6);
	const root = new URL('../../', import.meta.url).pathname;
	const build = process.env.GMUX_BUILD ?? join(root, 'build');
	const initrd = stage ?? join(mkdtempSync(join(tmpdir(), 'gmux-busybox-')), 'initramfs.cpio');
	mkdirSync(dirname(initrd), { recursive: true });
	appendCpio(
		join(build, 'kernel/initramfs.bin'),
		initrd,
		pairs(suite, config, join(import.meta.dirname, 'busybox-test.sh'))
	);
	if (stage) process.exit(0);
	let lost = 0;
	for (let i = 0; i < all.length; i += size) {
		// an applet whose tests hang ends its machine; the rest of its batch runs on a new one
		for (let todo = all.slice(i, i + size); todo.length;) {
			let out: string | null = null;
			let timedOut = false;
			for (let attempt = 0; attempt < 3 && out === null; attempt++) {
				({ output: out, timedOut } = await inNode(initrd, todo));
				if (!out.includes('END-42') && !timedOut) out = null;
				if (out === null) lost++;
			}
			if (process.env.RAW) appendFileSync(process.env.RAW, out ?? '');
			const step = settle(todo, results(out ?? ''), timedOut);
			for (const line of step.lines) console.log(line);
			todo = step.rest;
		}
	}
	if (lost) console.error(`machines lost: ${lost}`);
}
