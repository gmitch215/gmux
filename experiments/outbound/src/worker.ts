import { DurableObject } from 'cloudflare:workers';
import { createHash } from 'node:crypto';
import { connectRaw } from 'edgeport/core';
import busybox from '../vendor/busybox.wasm';
import initrd from '../vendor/initramfs.bin';
import manifest from '../vendor/manifest.json';
import vmlinux from '../vendor/vmlinux.wasm';
import { Machine } from './machine';
import { Outbound } from './outbound';

interface Env {
	MACHINE: DurableObjectNamespace<MachineDO>;
	/** the address the guest connects to, ip:port; required */
	OUTBOUND_ADDR: string;
	/** the request the guest sends, with \r and \n written out; required */
	OUTBOUND_REQUEST: string;
	/** host:port the factory reaches instead of OUTBOUND_ADDR (a local peer under wrangler dev) */
	OUTBOUND_MAP?: string;
}

const CMDLINE = 'maxcpus=3 root=/dev/ram0 rootfstype=ramfs init=/init console=hvc console=ttyS0';

/** one machine whose connect leaves through edgeport's connectRaw; every request runs the guest's nc once */
export class MachineDO extends DurableObject<Env> {
	override async fetch(request: Request): Promise<Response> {
		if (new URL(request.url).pathname !== '/run') return new Response('unknown', { status: 404 });
		const { OUTBOUND_ADDR: addr, OUTBOUND_REQUEST: raw, OUTBOUND_MAP: map } = this.env;
		const [ip, port] = [addr.split(':')[0]!, addr.split(':')[1] ?? '80'];
		const text = raw.replaceAll('\\r', '\r').replaceAll('\\n', '\n');
		const escaped = text
			.replace(/\\/g, '\\\\')
			.replace(/\r/g, '\\r')
			.replace(/\n/g, '\\n')
			.replace(/'/g, `'\\''`);
		const log: string[] = [];
		const outbound = new Outbound({
			factory: (host, portNumber) => {
				const to = map && `${host}:${portNumber}` === addr ? map.split(':') : null;
				return connectRaw({ hostname: to ? to[0]! : host, port: to ? Number(to[1]) : portNumber });
			},
			log: (line) => log.push(line)
		});
		// the platform's own count: one request here is one event
		outbound.newEvent();
		let output = '';
		let typed = false;
		const script = [
			'stty -echo',
			`{ printf '${escaped}'; sleep 4; } | nc ${ip} ${port} > /tmp/r; echo "RC $?"`,
			`head -n 1 /tmp/r | tr -d '\\r' | { read -r l; echo "STATUS $l"; }`,
			`n=$(sed -n '/^\\r$/q;p' /tmp/r | wc -c); tail -c +$((n + 3)) /tmp/r > /tmp/body`,
			'echo "BODY $(sha256sum < /tmp/body | cut -d" " -f1) $(wc -c < /tmp/body)"',
			'echo "== DONE-$((6*7))"'
		].join('\n');
		const machine: Machine = new Machine({
			vmlinux,
			initrd: new Uint8Array(initrd),
			cmdline: CMDLINE,
			registry: new Map([[manifest.busybox, busybox]]),
			maximumPages: 2048,
			sharedKernel: true,
			sha256: (bytes) => createHash('sha256').update(bytes).digest('hex'),
			outbound,
			log: (line) => console.log(line),
			write: (chunk) => {
				output += chunk;
				if (!typed && output.includes('# ')) {
					typed = true;
					machine.type(`${script}\n`);
				}
			}
		});
		const started = Date.now();
		await machine.run(
			() => output.includes('== DONE-42') || Date.now() - started > 60_000,
			(ms) => scheduler.wait(Math.min(ms, 50))
		);
		return Response.json({
			status: /\bSTATUS (.*)$/m.exec(output)?.[1]?.trim(),
			body: /\bBODY (\w+) (\d+)/m.exec(output)?.slice(1, 3),
			rc: /\bRC (\d+)/m.exec(output)?.[1],
			wallMs: Date.now() - started,
			stats: outbound.stats,
			log,
			tail: output.slice(-500)
		});
	}
}

export default {
	async fetch(request: Request, env: Env): Promise<Response> {
		return env.MACHINE.get(env.MACHINE.idFromName('outbound')).fetch(request);
	}
} satisfies ExportedHandler<Env>;
