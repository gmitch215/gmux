import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net, { type Socket } from 'node:net';
import { join } from 'node:path';
import { Duplex } from 'node:stream';
import { fromStreams } from 'edgeport/core';
import { hostRuntime } from '../../../scripts/wasm/router-modules.ts';
import { Machine } from '../../../src/worker/machine/machine.ts';
import { Outbound } from '../../../src/worker/machine/outbound.ts';

/**
 * A machine under node whose connect leaves through edgeport's stream pair over `net.connect`. It
 * sends one HTTP/1.1 request to an IP literal with BusyBox `nc`, and native `nc` and BusyBox `wget`
 * (in a container) send the same request; the status line and the body's sha256 must be the same.
 *
 * `GMUX_BUILD=<dir with kernel/ and router/> OUTBOUND_ADDR=<ip:port> OUTBOUND_REQUEST=<the request,
 * \r and \n written out> node --experimental-strip-types node-arm.ts`. The hostnames are in the
 * request and nowhere else: this file names none
 */
const build = process.env.GMUX_BUILD ?? '';
const addr = process.env.OUTBOUND_ADDR ?? '';
const request = (process.env.OUTBOUND_REQUEST ?? '').replaceAll('\\r', '\r').replaceAll('\\n', '\n');
if (!build || !addr || !request) throw new Error('GMUX_BUILD, OUTBOUND_ADDR and OUTBOUND_REQUEST are required');
const [ip, port] = [addr.split(':')[0]!, Number(addr.split(':')[1] ?? 80)];
// OUTBOUND_NATIVE=<host:port>: the address the factory and the native clients reach when `addr` is a documentation
// address standing for a peer the rig started
const real = process.env.OUTBOUND_NATIVE ?? addr;
const [realIp, realPort] = [real.split(':')[0]!, Number(real.split(':')[1] ?? 80)];

const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
const read = (path: string) => new Uint8Array(readFileSync(join(build, path)));

/** the status line and the body of a raw HTTP response */
function split(raw: Buffer): { status: string; headers: string[]; body: Buffer } {
	const end = raw.indexOf('\r\n\r\n');
	const head = raw.subarray(0, end).toString('latin1').split('\r\n');
	return { status: head[0]!, headers: head.slice(1), body: raw.subarray(end + 4) };
}

// native nc
const nc = split(
	execFileSync('nc', ['-w', '10', realIp, String(realPort)], { input: request, maxBuffer: 1 << 26 })
);

// BusyBox wget, in the gate image
const host = /^Host: (.*)\r$/im.exec(request)?.[1] ?? ip;
const path = /^GET (\S+)/.exec(request)?.[1] ?? '/';
const wgetBody = execFileSync(
	'docker',
	[
		'run',
		'--rm',
		...(process.env.OUTBOUND_NATIVE ? ['--network', 'host'] : []),
		'--memory',
		'256m',
		'--cpus',
		'1',
		process.env.GMUX_GATE_ALPINE ?? 'gmux-gate-alpine',
		'wget',
		'-q',
		'-O',
		'-',
		'--header',
		`Host: ${host}`,
		`http://${realIp}:${realPort}${path}`
	],
	{ maxBuffer: 1 << 26 }
);

// the machine
const manifest = JSON.parse(readFileSync(join(build, 'kernel/manifest.json'), 'utf8'));
const registry = new Map([
	[manifest.busybox as string, new WebAssembly.Module(read('kernel/busybox.wasm'))]
]);
const log: string[] = [];
const outbound = new Outbound({
	factory: (hostname, portNumber) =>
		new Promise((resolve, reject) => {
			const mapped = `${hostname}:${portNumber}` === `${ip}:${port}`;
			const socket: Socket = net.connect({
				host: mapped ? realIp : hostname,
				port: mapped ? realPort : portNumber,
				allowHalfOpen: true
			});
			socket.once('error', reject);
			socket.once('connect', () => {
				socket.off('error', reject);
				const { readable, writable } = Duplex.toWeb(socket);
				resolve(
					fromStreams(readable as ReadableStream<Uint8Array>, writable, {
						close: () => void socket.destroy()
					})
				);
			});
		}),
	log: (line) => log.push(line)
});
let output = '';
let typed = false;
const escaped = request.replace(/\\/g, '\\\\').replace(/\r/g, '\\r').replace(/\n/g, '\\n');
const script = [
	'stty -echo',
	`{ printf '${escaped.replace(/'/g, `'\\''`)}'; sleep 4; } | nc ${ip} ${port} > /tmp/r; echo "RC $?"`,
	`head -n 1 /tmp/r | tr -d '\\r' | { read -r l; echo "STATUS $l"; }`,
	`n=$(sed -n '/^\\r$/q;p' /tmp/r | wc -c); tail -c +$((n + 3)) /tmp/r > /tmp/body`,
	'echo "BODY $(sha256sum < /tmp/body | cut -d" " -f1) $(wc -c < /tmp/body)"',
	'echo "== DONE-$((6*7))"'
].join('\n');
const machine = new Machine({
	vmlinux: new WebAssembly.Module(read('kernel/vmlinux.wasm')),
	initrd: read('kernel/initramfs.bin'),
	cmdline: 'maxcpus=3 root=/dev/ram0 rootfstype=ramfs init=/init console=hvc console=ttyS0',
	registry,
	maximumPages: 4096,
	sha256,
	sharedKernel: true,
	outbound,
	runtime: hostRuntime(join(build, 'router'), { core: true }),
	log: () => {},
	write: (text) => {
		output += text;
		if (!typed && output.includes('# ')) {
			typed = true;
			machine.type(`${script}\n`);
		}
	}
});
const started = Date.now();
await machine.run(
	() => output.includes('== DONE-42') || Date.now() - started > 120_000,
	(ms) => new Promise((resolve) => setTimeout(resolve, Math.min(ms, 50)))
);

const status = /\bSTATUS (.*)$/m.exec(output)?.[1]?.trim();
const body = /\bBODY (\w+) (\d+)/m.exec(output);
const rows = [
	['native nc', nc.status, sha256(nc.body), nc.body.length],
	['busybox wget (container)', '(no status line)', sha256(wgetBody), wgetBody.length],
	['guest busybox nc', status, body?.[1], Number(body?.[2])]
] as const;
for (const [who, line, hash, length] of rows) console.log(`${who}\t${line}\t${hash}\t${length}`);
console.log(`stats ${JSON.stringify(outbound.stats)}; log ${JSON.stringify(log)}`);
console.log(`nc headers other than the body: ${nc.headers.map((h) => h.split(':')[0]).join(', ')}`);
const same = rows.every((r) => r[2] === rows[0][2]) && status === nc.status;
console.log(same ? 'SAME status line and body sha256' : 'DIFFERENT');
process.exit(same ? 0 : 1);
