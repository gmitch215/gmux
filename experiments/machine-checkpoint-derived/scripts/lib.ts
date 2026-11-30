import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { Machine, type MachineOptions } from '../../../src/worker/machine/machine.ts';

export const kernelDir = new URL('../../../build/kernel/', import.meta.url);
const read = (name: string) => new Uint8Array(readFileSync(new URL(name, kernelDir)));
const manifest = JSON.parse(readFileSync(new URL('manifest.json', kernelDir), 'utf8'));

export const sha256 = (bytes: Uint8Array) => createHash('sha256').update(bytes).digest('hex');
export const PAGES = Number(process.env.PAGES ?? 2048);

export function options(write: (text: string) => void): MachineOptions {
	return {
		vmlinux: new WebAssembly.Module(read('vmlinux.async.wasm')),
		initrd: read('initramfs.bin'),
		cmdline: 'maxcpus=3 root=/dev/ram0 rootfstype=ramfs init=/init console=hvc console=ttyS0',
		registry: new Map([[manifest.busybox, new WebAssembly.Module(read('busybox.async.wasm'))]]),
		maximumPages: PAGES,
		sha256,
		sharedKernel: true,
		asyncify: true,
		write
	};
}

export { Machine };

export { commitViews, restoreChunked } from '../src/path.ts';

export const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, Math.min(ms, 50)));

export function median(values: number[]): number {
	const s = [...values].sort((a, b) => a - b);
	return s[s.length >> 1]!;
}
