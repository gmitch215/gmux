import binaryen from 'binaryen';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateRawSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { uleb } from '../../scripts/wasm/binary.ts';
import { stub } from '../../scripts/wasm/exec-stubs.ts';
import { hostRuntime } from '../../scripts/wasm/router-modules.ts';
import { DlProcess } from '../../src/worker/machine/dl.ts';
import { nodeInflater } from '../../src/worker/machine/inflate.ts';
import { Ingress, READ_BUFFER, type NetStats } from '../../src/worker/machine/ingress.ts';
import {
	Machine,
	forkPoolDefaults,
	statxHash,
	stubHash,
	type MachineOptions,
	type SyncedFile
} from '../../src/worker/machine/machine.ts';
import {
	FS_CHAIN,
	FS_COUNTERS,
	FS_MOVES,
	FS_PATH,
	MISS,
	ROUTE_HOOK,
	ROUTE_KERNEL,
	ROUTE_WATCH,
	ROUTE_WRITES,
	STATX_GUARDS,
	STATX_PATH_MAX,
	statxBucket
} from '../../src/worker/machine/router.ts';

const RUNTIME = hostRuntime();

const PARK_IMPORTS = [
	'wasm_serialize_tasks',
	'wasm_create_and_run_task',
	'wasm_idle_wait',
	'wasm_cpu_relax',
	'wasm_halt',
	'wasm_user_mode_tail'
];

/**
 * tests/fixtures/toy-kernel.wat speaks linux-wasm's host ABI with two tasks: init boots, forks a
 * child and idles on a 1 ms deadline polling the console; input "s" switches to the child and back,
 * "q" halts. Both tasks print whether `current` still holds their own id after every switch
 */
function toyKernel(asyncify: boolean): WebAssembly.Module {
	const module = parse('toy-kernel.wat');
	module.setFeatures(
		binaryen.Features.Atomics |
			binaryen.Features.MutableGlobals |
			binaryen.Features.BulkMemory |
			binaryen.Features.BulkMemoryOpt
	);
	if (asyncify) {
		binaryen.setPassArgument(
			'asyncify-imports',
			PARK_IMPORTS.map((name) => `env.${name}`).join(',')
		);
		module.runPasses(['asyncify']);
	}
	const bytes = module.emitBinary();
	module.dispose();
	return new WebAssembly.Module(bytes);
}

/** the toy kernel as one built before kernel patch 0044 is: it imports wasm_load_executable and reports no length */
function legacyToyKernel(): WebAssembly.Module {
	const text = readFileSync(new URL('../fixtures/toy-kernel.wat', import.meta.url), 'utf8')
		.replace(
			'"wasm_load_program" (func $load (param i32 i32 i32 i32 i32)',
			'"wasm_load_executable" (func $load (param i32 i32 i32 i32)'
		)
		.replaceAll(' (i32.load (i32.const 0x868))', '');
	const module = binaryen.parseText(text);
	module.setFeatures(
		binaryen.Features.Atomics |
			binaryen.Features.MutableGlobals |
			binaryen.Features.BulkMemory |
			binaryen.Features.BulkMemoryOpt
	);
	const bytes = module.emitBinary();
	module.dispose();
	return new WebAssembly.Module(bytes);
}

function parse(name: string) {
	return binaryen.parseText(
		readFileSync(new URL(`../fixtures/${name}`, import.meta.url), 'utf8')
	);
}

/**
 * tests/fixtures/toy-user.wat ("u" on the toy kernel's console), toy-vfork.wat ("v"),
 * toy-fault.wat ("f"), toy-spin.wat ("i"), toy-overflow.wat ("o") or toy-mmu.wat ("m")
 */
function toyUser(name = 'toy-user.wat', asyncify = false, data?: number): WebAssembly.Module {
	const module = parse(name);
	module.setFeatures(
		binaryen.Features.Atomics | binaryen.Features.MutableGlobals | binaryen.Features.MultiMemory
	);
	// instrument.sh's gmux.data note
	if (data !== undefined)
		module.addCustomSection('gmux.data', new Uint8Array(new Uint32Array([data]).buffer));
	if (asyncify) {
		binaryen.setPassArgument('asyncify-imports', 'env.__wasm_syscall_*');
		module.runPasses(['asyncify']);
	}
	const bytes = module.emitBinary();
	module.dispose();
	return new WebAssembly.Module(bytes);
}

/** tests/fixtures/toy-shared.wat with share.ts's mark: 16 bytes of data; asyncified as asyncify.sh builds BusyBox */
function toyShared(asyncify = false): WebAssembly.Module {
	const module = parse('toy-shared.wat');
	module.setFeatures(binaryen.Features.Atomics | binaryen.Features.MutableGlobals);
	module.addCustomSection('gmux.share', new Uint8Array([16, 0, 0, 0]));
	if (asyncify) {
		binaryen.setPassArgument('asyncify-imports', 'env.__wasm_syscall_*');
		module.runPasses(['asyncify']);
	}
	const bytes = module.emitBinary();
	module.dispose();
	return new WebAssembly.Module(bytes);
}

/** a toy user program that throws or catches wasm exceptions, as C++ compiles to: toy-catch.wat has catch_all handlers, toy-ctor.wat throws from its constructors, toy-abort.wat aborts inside a handler */
function toyThrow(name: 'toy-catch.wat' | 'toy-ctor.wat' | 'toy-abort.wat'): WebAssembly.Module {
	const module = parse(name);
	module.setFeatures(
		binaryen.Features.Atomics |
			binaryen.Features.MutableGlobals |
			binaryen.Features.ExceptionHandling
	);
	const bytes = module.emitBinary();
	module.dispose();
	return new WebAssembly.Module(bytes);
}

/** toy-late.wat, with or without the export that says its _start runs the constructors */
function toyLate(marker: boolean): WebAssembly.Module {
	const module = parse('toy-late.wat');
	module.setFeatures(binaryen.Features.Atomics | binaryen.Features.MutableGlobals);
	if (!marker) module.removeExport('__gmux_ctors_late');
	const bytes = module.emitBinary();
	module.dispose();
	return new WebAssembly.Module(bytes);
}

/** a toy user program built with experiments/evacuation/scripts/evacuate.ts --resume */
function evacuated(name: string, share?: number): WebAssembly.Module {
	const module = parse(name);
	module.setFeatures(
		binaryen.Features.Atomics |
			binaryen.Features.MutableGlobals |
			binaryen.Features.ExceptionHandling
	);
	// share.ts runs before evacuate.ts: the note and the exported globals are in the input
	if (share !== undefined)
		module.addCustomSection('gmux.share', new Uint8Array(new Uint32Array([share]).buffer));
	const dir = mkdtempSync(join(tmpdir(), 'gmux-evac-'));
	writeFileSync(join(dir, 'in.wasm'), module.emitBinary());
	module.dispose();
	const script = new URL('../../experiments/evacuation/scripts/evacuate.ts', import.meta.url);
	execFileSync(process.execPath, [
		script.pathname,
		join(dir, 'in.wasm'),
		join(dir, 'out.wasm'),
		'--resume',
		'--as-written'
	]);
	return new WebAssembly.Module(readFileSync(join(dir, 'out.wasm')));
}

/** a machine on a clock that moves only when the pump sleeps */
function rig(options: Partial<MachineOptions> = {}) {
	const clock = { ns: 0n };
	let output = '';
	const machineOptions: MachineOptions = {
		vmlinux: toyKernel(!!options.asyncify),
		initrd: new Uint8Array(16),
		cmdline: 'toy',
		registry: new Map(),
		maximumPages: 64,
		// the toy kernel marks each executable with a one-byte name
		sha256: (bytes) => String.fromCharCode(bytes[0] ?? 0),
		now: () => clock.ns,
		write: (text) => (output += text),
		runtime: RUNTIME,
		...options
	};
	const sleep = async (ms: number) => {
		clock.ns += BigInt(Math.max(ms, 1)) * 1_000_000n;
	};
	const run = (machine: Machine, until: () => boolean) => machine.run(until, sleep, 20_000);
	return { clock, machineOptions, run, output: () => output };
}

/**
 * a program whose dylink.0 names `memory` bytes of data, as an exec stub the kernel hands over; `pad`
 * bytes of an unknown dylink subsection make the stub longer
 */
function stubOf(memory: number, tag: number, pad = 0): Uint8Array {
	const info = [...uleb(memory), 2, 3, 0];
	const name = [8, ...Buffer.from('dylink.0')];
	const body = [
		...name,
		1,
		info.length,
		...info,
		...(pad ? [5, ...uleb(pad), ...new Uint8Array(pad)] : [])
	];
	const program = new Uint8Array([
		0,
		0x61,
		0x73,
		0x6d,
		1,
		0,
		0,
		0,
		0,
		...uleb(body.length),
		...body,
		// a data section distinguishes the programs by hash
		11,
		3,
		1,
		0,
		tag
	]);
	return stub(program)!;
}

describe('Machine', () => {
	for (const sharedKernel of [false, true]) {
		describe(
			sharedKernel ? 'one kernel instance for every task' : 'an instance per task',
			() => {
				it('boots, forks, and keeps each task its own globals across switches', async () => {
					const r = rig({ sharedKernel });
					const machine = new Machine(r.machineOptions);
					await r.run(machine, () => r.output().includes('parent ok'));
					expect(r.output()).toBe('boot\nchild\nparent ok\n');
					machine.type('s');
					await r.run(machine, () => r.output().includes('parent back ok'));
					expect(r.output()).toContain('echo:schild ok\nparent back ok\n');
					expect(r.output()).not.toContain('bad');
					expect(machine.stats.instances).toBe(sharedKernel ? 1 : 2);
				});

				it('halts on request', async () => {
					const r = rig({ sharedKernel });
					const machine = new Machine(r.machineOptions);
					await r.run(machine, () => r.output().includes('parent ok'));
					machine.type('q');
					expect(await r.run(machine, () => false)).toBe('halted');
				});
			}
		);
	}

	it("keeps kernel time moving when the host clock stands still, as a deployed Worker's does", async () => {
		const r = rig();
		const frozen: MachineOptions = { ...r.machineOptions, now: () => 0n };
		const machine = new Machine(frozen);
		const sleep = async () => {};
		await machine.run(() => r.output().includes('parent ok'), sleep, 20_000);
		machine.type('x');
		await machine.run(() => r.output().includes('echo:x'), sleep, 20_000);
		expect(r.output()).toContain('echo:x');
	});

	it('reaches an idle deadline in one wait when the host clock stands still', async () => {
		const r = rig();
		let waits = 0;
		const machine = new Machine({ ...r.machineOptions, now: () => 0n });
		const sleep = async () => {
			waits++;
		};
		await machine.run(() => r.output().includes('parent ok'), sleep, 20_000);
		waits = 0;
		machine.type('x');
		await machine.run(() => r.output().includes('echo:x'), sleep, 20_000);
		expect(r.output()).toContain('echo:x');
		// the toy polls its console on a 1 ms deadline: stepping 50 us at a time would take 20 waits
		expect(waits).toBeLessThanOrEqual(2);
	});

	it('never waits 0 ms for a timer that is still ahead, so the host can count the time skipped', async () => {
		const r = rig();
		const machine = new Machine({ ...r.machineOptions, now: () => 0n });
		const seen: number[] = [];
		const sleep = async (ms: number) => void seen.push(ms);
		await machine.run(() => r.output().includes('parent ok'), sleep, 20_000);
		seen.length = 0;
		machine.type('x');
		await machine.run(() => r.output().includes('echo:x'), sleep, 20_000);
		// the pump's own yield every yieldEvery steps is the only 0
		expect(seen.filter((ms) => ms > 0).length).toBeGreaterThan(0);
		expect(seen.every((ms) => Number.isInteger(ms))).toBe(true);
	});

	it('moves a standing clock by the time the kernel charges, and not by reading it', async () => {
		const r = rig();
		const machine = new Machine({ ...r.machineOptions, now: () => 0n });
		const sleep = async () => {};
		await machine.run(() => r.output().includes('parent ok'), sleep, 20_000);
		machine.type('c');
		await machine.run(() => r.output().includes('clock'), sleep, 20_000);
		expect(r.output()).toContain('clock moves');
	});

	it('does not charge a host stall to the task that is running', async () => {
		// the same run with and without 3 ms of host time passing partway through it
		const kernelTime = async (stallAt: number) => {
			const r = rig();
			let stall = 0n;
			let calls = 0;
			const machine = new Machine({ ...r.machineOptions, now: () => r.clock.ns + stall });
			const sleep = async (ms: number) => {
				r.clock.ns += BigInt(Math.max(ms, 1)) * 1_000_000n;
			};
			await machine.run(() => r.output().includes('parent ok'), sleep, 20_000);
			machine.type('x');
			const before = machine.clockNs;
			await machine.run(
				() => {
					if (++calls === stallAt) stall = 3_000_000n;
					return r.output().includes('echo:x');
				},
				sleep,
				20_000
			);
			return { kernel: machine.clockNs - before, calls };
		};
		const stalled = await kernelTime(2);
		const control = await kernelTime(-1);
		expect(stalled.calls).toBeGreaterThan(2);
		expect(stalled.kernel).toBe(control.kernel);
	});

	// a machine whose host clock jumped 40 ms inside a run, so its clock lags the host's
	async function lagged(options: Partial<MachineOptions> = {}) {
		const r = rig();
		let stall = 0n;
		const host = () => r.clock.ns + stall;
		const machine = new Machine({
			...r.machineOptions,
			virtualClock: true,
			...options,
			now: host
		});
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('x');
		let calls = 0;
		await r.run(machine, () => {
			if (++calls === 2) stall = 40_000_000n;
			return r.output().includes('echo:x');
		});
		const noop = async () => {};
		return {
			r,
			machine,
			lag: () => host() - machine.clockNs,
			start: () => machine.run(() => true, noop)
		};
	}

	it('does not catch the clock up to the host at a run start, only across the gap since the last run', async () => {
		const virtual = await lagged();
		expect(virtual.lag()).toBeGreaterThan(30_000_000n);
		const before = virtual.machine.clockNs;
		await virtual.start();
		expect(virtual.machine.clockNs).toBe(before);
		const caught = await lagged({ virtualClock: false });
		const was = caught.machine.clockNs;
		await caught.start();
		expect(caught.machine.clockNs - was).toBeGreaterThan(30_000_000n);
		expect(caught.lag()).toBe(0n);
	});

	it('slews the lag away across a gap by at most slew times the gap, and never moves the clock back', async () => {
		for (const [slew, gap, moved] of [
			[1, 10_000_000n, 20_000_000n],
			[0, 10_000_000n, 10_000_000n],
			[3, 5_000_000n, 20_000_000n]
		] as const) {
			const m = await lagged({ slew });
			const before = m.machine.clockNs;
			m.r.clock.ns += gap;
			await m.start();
			expect(m.machine.clockNs - before).toBe(moved);
		}
		const m = await lagged();
		m.r.clock.ns += 1_000_000_000n;
		await m.start();
		expect(m.lag()).toBe(0n);
	});

	it('reaches an idle deadline early by the lag, at most slew times the time slept', async () => {
		const run = async (slew: number) => {
			const m = await lagged({ slew });
			// the toy polls on a 1 ms deadline; stretch it so the wait is longer than the rounding
			const real = (m.machine as any).nextDeadline.bind(m.machine);
			(m.machine as any).nextDeadline = () => {
				const deadline = real();
				return deadline === null ? null : deadline + 9_000_000n;
			};
			const seen: number[] = [];
			const lag = m.lag();
			m.machine.type('y');
			await m.machine.run(
				() => m.r.output().includes('echo:y'),
				async (ms) => {
					seen.push(ms);
					m.r.clock.ns += BigInt(Math.max(ms, 1)) * 1_000_000n;
				},
				20_000
			);
			return { seen: seen.filter((ms) => ms > 0), lag, after: m.lag() };
		};
		const still = await run(0);
		const slewed = await run(1);
		expect(Math.min(...still.seen)).toBe(10);
		expect(Math.min(...slewed.seen)).toBe(5);
		expect(slewed.after).toBeLessThan(still.after);
		expect(slewed.after).toBeGreaterThanOrEqual(0n);
	});

	it('charges a user loop that ran out of fuel the host time its slice took, up to a stall', async () => {
		const advance = async (step: bigint, options: Partial<MachineOptions>) => {
			let t = 0n;
			const r = rig({
				sharedKernel: true,
				registry: new Map([['I', toyUser('toy-spin.wat')]]),
				...options
			});
			const machine = new Machine({ ...r.machineOptions, now: () => (t += step) });
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('i');
			let from: { clock: bigint; yields: number } | undefined;
			await r.run(machine, () => {
				const yields = machine.stats.fuelYields;
				if (!from && yields >= 4) from = { clock: machine.clockNs, yields };
				return yields >= 9;
			});
			return (
				(machine.clockNs - from!.clock) / BigInt(machine.stats.fuelYields - from!.yields)
			);
		};
		const virtual = await advance(1_000_000n, { virtualClock: true });
		const option1 = await advance(1_000_000n, { virtualClock: false });
		expect(virtual).toBeGreaterThan(900_000n);
		expect(option1).toBeLessThan(200_000n);
	});

	// a spinning user loop on a host where each read of the clock takes `cost`, and `stall` more on read number `jumpAt`;
	// the clock and the host across yields 24 to 48, and the highest share of host time the clock added
	async function spinClock(
		cost: bigint,
		options: Partial<MachineOptions> = {},
		jumpAt = 0,
		stall = 500_000_000n
	) {
		let t = 0n;
		let reads = 0;
		const r = rig({
			sharedKernel: true,
			registry: new Map([['I', toyUser('toy-spin.wat')]]),
			virtualClock: true,
			...options
		});
		const machine = new Machine({
			...r.machineOptions,
			now: () => {
				t += cost;
				if (++reads === jumpAt) t += stall;
				return t;
			}
		});
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('i');
		let from: { clock: bigint; host: bigint } | undefined;
		let rate = 0;
		await r.run(machine, () => {
			rate = Math.max(rate, machine.stats.stepRate);
			const yields = machine.stats.fuelYields;
			if (!from && yields >= 24) from = { clock: machine.clockNs, host: t };
			return yields >= 48;
		});
		return { rate, clock: machine.clockNs - from!.clock, host: t - from!.host };
	}

	it('adds to the clock the share of host time that recent pump iterations took beyond what it counted', async () => {
		// each iteration reads the clock three times, so the host spends 3 ms where the clock counts 1
		const slow = await spinClock(1_000_000n);
		expect(slow.rate).toBeGreaterThan(43_500);
		expect(slow.rate).toBeLessThan(43_900);
		expect(Number(slow.clock) / Number(slow.host)).toBeGreaterThan(0.97);
		expect(Number(slow.clock) / Number(slow.host)).toBeLessThan(1.03);
		expect((await spinClock(0n)).rate).toBe(0);
		expect((await spinClock(1_000_000n, { virtualClock: false })).rate).toBe(0);
	});

	it('charges one host stall no more than a few ordinary iterations, wherever it lands', async () => {
		const clocks: number[] = [];
		for (let at = 96; at < 126; at++) {
			const stalled = await spinClock(1_000_000n, {}, at);
			expect(stalled.rate).toBeLessThan(44_000);
			clocks.push(Number(stalled.clock));
		}
		// 24 iterations of 3 ms; a stall inside a slice adds the slice cap and the iteration's capped share
		expect(Math.max(...clocks)).toBeLessThan(72_000_000 + 36_000_000);
		expect(Math.max(...clocks)).toBeGreaterThan(72_000_000 + 25_000_000);
	});

	it('restores a clock that continues from the checkpoint', async () => {
		const r = rig({ asyncify: true, sharedKernel: true });
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		const snapshot = await machine.checkpoint();
		const restored = await Machine.restore(r.machineOptions, snapshot);
		expect(restored.clockNs).toBe(BigInt(snapshot.now));
	});

	it('raises the console interrupt on the interrupt cpu when input arrives, instead of waiting for a poll', async () => {
		const r = rig({ sharedKernel: true });
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('k');
		await r.run(machine, () => r.output().includes('echo:k'));
		await r.run(machine, () => false);
		expect(machine.stats.consoleRaises).toBe(0);
		machine.type('z');
		await r.run(machine, () => r.output().includes('console irq'));
		expect(r.output()).toContain('console irq');
		expect(machine.stats.consoleRaises).toBe(1);
	});

	it('keeps input typed before the first run for the console to read once the kernel is up', async () => {
		const r = rig({ sharedKernel: true });
		const machine = new Machine(r.machineOptions);
		machine.type('k');
		await r.run(machine, () => r.output().includes('echo:k'));
		expect(r.output()).toContain('echo:k');
		expect(machine.crashed).toBeNull();
	});

	describe('console ring', () => {
		// the kernel's three puts while it boots
		const BOOT = 'boot\nchild\nparent ok\n';
		const words = (m: Machine) => new Uint32Array(m.memory.buffer, 0x1e000, 4);
		const bytes = (m: Machine) => new Uint8Array(m.memory.buffer, 0x1e010, 0x400);
		const boot = async (options: Partial<MachineOptions> = {}) => {
			const r = rig(options);
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			return { r, machine };
		};

		it('takes the kernel puts into the ring and writes them from the host without a put call', async () => {
			const { r, machine } = await boot();
			expect(r.output()).toBe(BOOT);
			expect(machine.stats.consolePuts).toBe(0);
			expect(machine.stats.consoleDrains).toBeGreaterThan(0);
			expect(machine.stats.consoleDrainBytes).toBe(BOOT.length);
			expect(words(machine)[2]).toBe(1);
		});

		it('writes the same bytes with the ring off, one put each', async () => {
			const on = await boot();
			const off = await boot({ consoleRing: false });
			expect(off.r.output()).toBe(on.r.output());
			expect(off.machine.stats.consolePuts).toBe(3);
			expect(off.machine.stats.consoleDrains).toBe(0);
			expect(words(off.machine)[2]).toBe(0);
		});

		it('counts head and tail in bytes, and leaves the ring empty after every run', async () => {
			const { r, machine } = await boot();
			expect(words(machine)[0]).toBe(BOOT.length);
			expect(words(machine)[1]).toBe(BOOT.length);
			machine.type('k');
			await r.run(machine, () => r.output().includes('echo:k'));
			expect(words(machine)[0]).toBe(BOOT.length + 6);
			expect(words(machine)[1]).toBe(BOOT.length + 6);
		});

		it('sends a put that does not fit to the host after the queued bytes, and queues the next', async () => {
			const { r, machine } = await boot();
			const start = r.output().length;
			machine.type('g');
			await r.run(machine, () => r.output().includes('C'.repeat(600)));
			expect(r.output().slice(start)).toBe(
				`echo:g${'A'.repeat(600)}${'B'.repeat(600)}${'C'.repeat(600)}`
			);
			expect(machine.stats.consolePuts).toBe(1);
			expect(machine.stats.consolePutBytes).toBe(600);
			expect(machine.stats.consoleDrainPeak).toBeGreaterThanOrEqual(606);
		});

		it('wraps a put around the end of the ring', async () => {
			const r = rig();
			const machine = new Machine(r.machineOptions);
			words(machine)[0] = 1020;
			words(machine)[1] = 1020;
			await r.run(machine, () => r.output().includes('parent ok'));
			expect(r.output()).toBe(BOOT);
			expect(words(machine)[0]).toBe(1020 + BOOT.length);
			expect(words(machine)[1]).toBe(1020 + BOOT.length);
			expect(bytes(machine)[0]).toBe('\n'.charCodeAt(0));
		});

		it('drains what the kernel queued when run returns, even for a step that ended the run', async () => {
			const { r, machine } = await boot();
			machine.type('k');
			expect(await r.run(machine, () => r.output().includes('echo:k'))).toBe('until');
			expect(words(machine)[0]).toBe(words(machine)[1]);
		});

		it('writes the queued bytes before it halts', async () => {
			const { r, machine } = await boot();
			machine.type('q');
			expect(await r.run(machine, () => false)).toBe('halted');
			expect(r.output()).toBe(`${BOOT}echo:q`);
		});

		it('keeps the output queued before a panic', async () => {
			const { r, machine } = await boot();
			machine.type('e');
			await r.run(machine, () => r.output().includes('before panic'));
			expect(r.output()).toBe(`${BOOT}echo:ebefore panic\n`);
			expect(words(machine)[0]).toBe(words(machine)[1]);
		});

		it('drains before a checkpoint, so a restore neither loses nor repeats a byte', async () => {
			const { r, machine } = await boot({ asyncify: true });
			const text = 'queued just before the checkpoint\n';
			const ring = words(machine);
			bytes(machine).set(new TextEncoder().encode(text), ring[0]! & 0x3ff);
			ring[0] = ring[0]! + text.length;
			const snapshot = await machine.checkpoint();
			expect(r.output()).toBe(`${BOOT}${text}`);
			const view = new DataView(snapshot.memory.buffer, snapshot.memory.byteOffset);
			expect(view.getUint32(0x1e000, true)).toBe(view.getUint32(0x1e004, true));
			const restored = await Machine.restore(r.machineOptions, snapshot);
			restored.type('s');
			await r.run(restored, () => r.output().includes('parent back ok'));
			expect(r.output()).toBe(`${BOOT}${text}echo:schild ok\nparent back ok\n`);
		});

		it('turns the ring off on a restore into a machine that asks for none', async () => {
			const { r, machine } = await boot({ asyncify: true });
			const snapshot = await machine.checkpoint();
			const restored = await Machine.restore(
				{ ...r.machineOptions, consoleRing: false },
				snapshot
			);
			restored.type('k');
			await r.run(restored, () => r.output().includes('echo:k'));
			expect(words(restored)[2]).toBe(0);
			expect(restored.stats.consolePuts).toBe(snapshot.stats.consolePuts + 2);
			expect(restored.stats.consoleDrains).toBe(snapshot.stats.consoleDrains);
		});
	});

	it('delivers a signal whose handler blocks, to a program that links no clone code', async () => {
		const r = rig({ sharedKernel: true, registry: new Map([['U', toyUser()]]) });
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('u');
		await r.run(machine, () => r.output().includes('handled'));
		machine.type('r');
		await r.run(machine, () => r.output().includes('user back'));
		expect(r.output()).toContain('handled\necho:ruser back\n');
		expect(machine.stats.signals).toBe(1);
	});

	it('delivers a second signal the way it did the first, the signal-return trap being one shared object', async () => {
		const r = rig({ sharedKernel: true, registry: new Map([['U', toyUser()]]) });
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		for (const round of [1, 2]) {
			machine.type('u');
			await r.run(machine, () => (r.output().match(/handled/g) ?? []).length === round);
			machine.type('r');
			await r.run(machine, () => (r.output().match(/user back/g) ?? []).length === round);
			expect(machine.stats.signals).toBe(round);
		}
		expect(machine.crashed).toBeNull();
	});

	it("never runs a guest catch_all on the stack of a task the kernel released, but catches the guest's own throw", async () => {
		const r = rig({
			sharedKernel: true,
			registry: new Map([['U', toyThrow('toy-catch.wat')]])
		});
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('u');
		const flags = new Uint32Array(machine.memory.buffer, 0x8f0, 2);
		await r.run(machine, () => flags[1] === 1);
		await r.run(machine, () => false);
		new DataView(machine.memory.buffer).setUint32(0x854, 3, true);
		machine.type(' ');
		await r.run(machine, () => r.output().includes('echo: '));
		await new Promise((done) => setTimeout(done, 5));
		expect(machine.stats.abandonedStacks).toBe(1);
		// the handler around the park set 0x8f0; the handler around the guest's own throw set 0x8f4
		expect([...flags]).toEqual([0, 1]);
		expect(r.output()).not.toContain('user back');
		expect(machine.crashed).toBeNull();
	});

	it('runs a vfork child on the parent stack, then hands it back with the pid after execve', async () => {
		const registry = new Map([
			['U', toyUser()],
			['V', toyUser('toy-vfork.wat')]
		]);
		const r = rig({ sharedKernel: true, registry });
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('v');
		await r.run(machine, () => r.output().includes('handled'));
		machine.type('r');
		await r.run(machine, () => r.output().includes('user back'));
		expect(r.output()).toContain('vfork child\nvfork parent\nhandled\necho:ruser back\n');
		expect(r.output()).not.toContain('vfork bad');
	});

	for (const shareInstances of [true, false]) {
		it(`runs two processes of a program ${shareInstances ? 'on one instance' : 'on an instance each'}, each keeping its own base, globals and data`, async () => {
			const r = rig({
				sharedKernel: true,
				shareInstances,
				registry: new Map([['S', toyShared()]])
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('w');
			await r.run(machine, () => (r.output().match(/shared (ok|bad)/g) ?? []).length === 2);
			expect(r.output()).toContain('shared ok\nshared ok\n');
			expect(r.output()).not.toContain('shared bad');
			expect(machine.stats.userExecs).toBe(shareInstances ? 1 : 2);
			expect(machine.stats.sharedEntries).toBe(shareInstances ? 1 : 0);
			if (shareInstances)
				await expect(machine.checkpoint()).rejects.toThrow(/shared program instances/);
		});
	}

	describe('recycled instances', () => {
		const setup = (options: Partial<MachineOptions> = {}) => {
			const r = rig({
				sharedKernel: true,
				registry: new Map([['S', toyShared()]]),
				...options
			});
			const machine = new Machine(r.machineOptions);
			let echoes = 0;
			// the kernel releases the task at 0x854 when input next arrives; its stack unwinds in a few ticks
			const release = async (id: number, on = machine) => {
				new DataView(on.memory.buffer).setUint32(0x854, id, true);
				on.type(' ');
				echoes++;
				await r.run(on, () => (r.output().match(/echo: /g) ?? []).length === echoes);
				await new Promise((done) => setTimeout(done, 5));
			};
			const spawn = async (key: string, total: number, on = machine) => {
				on.type(key);
				await r.run(
					on,
					() => (r.output().match(/shared (ok|bad)/g) ?? []).length === total
				);
			};
			return { r, machine, release, spawn };
		};

		for (const size of [8, 0]) {
			it(`${size ? 'hands a finished process its instance again' : 'instantiates every exec when the pool is off'}, with the same transcript`, async () => {
				const { r, machine, release, spawn } = setup({ recycleInstances: size });
				await r.run(machine, () => r.output().includes('parent ok'));
				await spawn('w', 2);
				await release(3);
				await release(5);
				await spawn('w', 4);
				expect(r.output().match(/shared ok\n/g)).toHaveLength(4);
				expect(r.output()).not.toContain('shared bad');
				expect(machine.stats.userExecs).toBe(size ? 2 : 4);
				expect(machine.stats.recycledStarts).toBe(size ? 2 : 0);
				expect(machine.stats.recycleReturns).toBe(size ? 2 : 0);
			});
		}

		for (const execCache of [false, true, 'verify'] as const) {
			it(`runs the same transcript and counts with the exec memo ${execCache === 'verify' ? 'verifying' : execCache ? 'on' : 'off'}`, async () => {
				const { r, machine, release, spawn } = setup({ execCache });
				await r.run(machine, () => r.output().includes('parent ok'));
				await spawn('w', 2);
				await release(3);
				await release(5);
				await spawn('w', 4);
				expect(r.output().match(/shared ok\n/g)).toHaveLength(4);
				expect(machine.stats.userExecs).toBe(2);
				expect(machine.stats.recycledStarts).toBe(2);
				expect(machine.stats.recycleReturns).toBe(2);
				// the toy kernel's executables are one-byte names, never stubs: each exec is a miss that is not kept
				const on = execCache ? 4 : 0;
				expect(machine.stats.execMisses).toBe(on);
				expect(machine.stats.execRefused.file).toBe(on);
				expect(machine.stats.execHits).toBe(0);
				expect(machine.stats.execMismatches).toBe(0);
			});
		}

		it('keeps no more idle instances than the pool size', async () => {
			const { r, machine, release, spawn } = setup({ recycleInstances: 1 });
			await r.run(machine, () => r.output().includes('parent ok'));
			await spawn('w', 2);
			await release(3);
			await release(5);
			await spawn('w', 4);
			expect(machine.stats.recycleReturns).toBe(1);
			expect(machine.stats.recycledStarts).toBe(1);
			expect(machine.stats.userExecs).toBe(3);
			expect(r.output()).not.toContain('shared bad');
		});

		it('leaves an instance made for another table start in the pool and instantiates', async () => {
			const { r, machine, release, spawn } = setup();
			await r.run(machine, () => r.output().includes('parent ok'));
			await spawn('p', 1);
			await release(3);
			await spawn('w', 3);
			expect(machine.stats.recycledStarts).toBe(0);
			expect(machine.stats.userExecs).toBe(3);
			expect(r.output()).not.toContain('shared bad');
		});

		it('copies the pristine data image to an exec and leaves a clone, which shares live data, alone, each on an instance of its own kind', async () => {
			const { r, machine, release, spawn } = setup();
			await r.run(machine, () => r.output().includes('parent ok'));
			await spawn('w', 2);
			await release(3);
			await release(5);
			const bytes = new Uint8Array(machine.memory.buffer);
			const enter = (clone: boolean) => {
				const runner = (machine as any).runner('t', { kind: 'secondary', idle: 0 });
				runner.instance = (machine as any).shared;
				runner.user = {
					module: (machine as any).options.registry.get('S'),
					hash: 'S',
					dataStart: 0x10000,
					tableStart: 0
				};
				(machine as any).enterProgram(runner, clone);
				return runner;
			};
			bytes.fill(0xaa, 0x10000, 0x10010);
			// a clone starts on an instance of its own kind: none is idle yet, so this one is new
			const first = enter(true);
			expect(first.recycled.clone).toBe(true);
			expect(machine.stats.recycledStarts).toBe(0);
			expect(bytes.subarray(0x10000, 0x10010)).toEqual(new Uint8Array(16).fill(0xaa));
			const clones = first.recycled;
			(machine as any).retire(first);
			// an exec takes one of the two exec instances, never the clone's, and gets the pristine image
			const exec = enter(false);
			expect(exec.recycled.clone).toBe(false);
			expect(machine.stats.recycledStarts).toBe(1);
			// the image the first process started from, then toy-shared's data relocation of it
			expect(bytes[0x10000]).toBe(0);
			expect(new DataView(machine.memory.buffer).getUint32(0x10004, true)).toBe(0x10000);
			// and the next clone takes the clone's, leaving the live data alone
			bytes.fill(0xaa, 0x10000, 0x10010);
			const again = enter(true);
			expect(again.recycled).toBe(clones);
			expect(machine.stats.recycledStarts).toBe(2);
			expect(bytes.subarray(0x10000, 0x10010)).toEqual(new Uint8Array(16).fill(0xaa));
		});

		describe('a data mapping the kernel left unzeroed', () => {
			const [start, size] = [0x10000, 0x3000];
			const booted = async (options: Partial<MachineOptions> = {}) => {
				const s = setup(options);
				await s.r.run(s.machine, () => s.r.output().includes('parent ok'));
				return { ...s, bytes: new Uint8Array(s.machine.memory.buffer) };
			};
			// an exec's first return to user mode, over a mapping the kernel left as it found it
			const enter = (machine: Machine, bytes: Uint8Array, unzeroed = size) => {
				const runner = (machine as any).runner('t', { kind: 'secondary', idle: 0 });
				runner.instance = (machine as any).shared;
				runner.user = {
					module: (machine as any).options.registry.get('S'),
					hash: 'S',
					dataStart: start,
					tableStart: 0
				};
				bytes.fill(0xaa, start, start + size);
				runner.unzeroed = unzeroed;
				(machine as any).enterProgram(runner, false);
				return runner;
			};
			// toy-shared's 16 bytes of data come first; the rest of the mapping is bss and the page tail
			const dirty = (bytes: Uint8Array) =>
				bytes.subarray(start + 16, start + size).some((b) => b !== 0);
			const image = [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 2, 0, 0, 0];

			it('zeroes the whole mapping before a new instance starts, and takes the pristine image from it', async () => {
				const { machine, bytes } = await booted();
				const runner = enter(machine, bytes);
				expect(dirty(bytes)).toBe(false);
				expect(runner.unzeroed).toBe(0);
				expect(machine.stats.dataZeroedBytes).toBe(size);
				// the start function found its flag word zero and set it
				const saved = (machine as any).pristine.get(runner.user.module);
				expect([...saved]).toEqual(image);
			});

			it('copies the image over a reused instance and zeroes the rest of the mapping', async () => {
				const { machine, bytes } = await booted();
				const first = enter(machine, bytes);
				const pooled = first.recycled;
				(machine as any).retire(first);
				const again = enter(machine, bytes);
				expect(again.recycled).toBe(pooled);
				expect(machine.stats.recycledStarts).toBe(1);
				expect(dirty(bytes)).toBe(false);
				const view = new DataView(machine.memory.buffer);
				expect(view.getUint32(start + 12, true)).toBe(2);
				expect(view.getUint32(start + 4, true)).toBe(start);
				expect(machine.stats.dataZeroedBytes).toBe(size + size - 16);
			});

			it("gives a shared instance's later process its template and zeroes the rest of the mapping", async () => {
				const { machine, bytes } = await booted({ shareInstances: true });
				enter(machine, bytes);
				expect(dirty(bytes)).toBe(false);
				enter(machine, bytes);
				expect(machine.stats.sharedEntries).toBe(1);
				expect(dirty(bytes)).toBe(false);
				expect(new DataView(machine.memory.buffer).getUint32(start + 12, true)).toBe(2);
				expect(machine.stats.dataZeroedBytes).toBe(size + size - 16);
			});

			it('zeroes the whole mapping for every exec when the pool is off', async () => {
				const { machine, bytes } = await booted({ recycleInstances: 0 });
				enter(machine, bytes);
				expect(dirty(bytes)).toBe(false);
				enter(machine, bytes);
				expect(dirty(bytes)).toBe(false);
				expect(new DataView(machine.memory.buffer).getUint32(start + 12, true)).toBe(2);
				expect(machine.stats.userExecs).toBe(2);
				expect(machine.stats.dataZeroedBytes).toBe(size * 2);
			});

			it('writes nothing when the kernel zeroed the mapping', async () => {
				const { machine, bytes } = await booted();
				const runner = enter(machine, bytes, 0);
				expect(machine.stats.dataZeroedBytes).toBe(0);
				// the pattern is still there: the host counts on a zeroed mapping, so only the start function wrote
				expect(bytes[start + size - 1]).toBe(0xaa);
				expect(runner.unzeroed).toBe(0);
			});

			it('records the length wasm_load_program reports, and counts only the execs that report one', async () => {
				const { r, machine } = await booted({ registry: new Map([['X', toyUser()]]) });
				const task = () => (machine as any).runners.get(1);
				for (const [i, length] of [size, 0].entries()) {
					new DataView(machine.memory.buffer).setUint32(0x868, length, true);
					machine.type('x');
					await r.run(machine, () => r.output().split('exec taken\n').length === i + 2);
					expect(task().unzeroed).toBe(length);
					expect(machine.stats.dataUnzeroedExecs).toBe(1);
				}
			});

			it('serves a kernel built before the length, which zeroes the mapping itself', async () => {
				const r = rig({
					sharedKernel: true,
					vmlinux: legacyToyKernel(),
					registry: new Map([['X', toyUser()]])
				});
				const machine = new Machine(r.machineOptions);
				await r.run(machine, () => r.output().includes('parent ok'));
				machine.type('x');
				await r.run(machine, () => /exec (refused|taken)/.test(r.output()));
				expect(r.output()).toContain('exec taken\n');
				expect(machine.stats.dataUnzeroedExecs).toBe(0);
				expect((machine as any).runners.get(1).unzeroed).toBe(0);
			});

			it('keeps a length no instance has consumed across a checkpoint and restore', async () => {
				const { r, machine } = await booted({ asyncify: true });
				(machine as any).runners.get(1).unzeroed = size;
				const snapshot = await machine.checkpoint();
				expect(snapshot.runners.find((x) => x.id === 1)?.unzeroed).toBe(size);
				const restored = await Machine.restore(r.machineOptions, snapshot);
				expect((restored as any).runners.get(1).unzeroed).toBe(size);
			});
		});

		it("never gives a process on a fork child's own memory a pooled instance", async () => {
			const { r, machine, release, spawn } = setup();
			await r.run(machine, () => r.output().includes('parent ok'));
			await spawn('w', 2);
			await release(3);
			await release(5);
			// the program's start function reads its data's flag word, so the memory reaches the data
			(machine as any).privateMemories.set(
				1,
				new WebAssembly.Memory({ initial: 8, maximum: 64, shared: true })
			);
			await spawn('w', 4);
			expect(machine.stats.recycledStarts).toBe(0);
			expect(machine.stats.userExecs).toBe(4);
		});

		it('checkpoints with idle instances pooled, saves none, and refills after a restore', async () => {
			const { r, machine, release, spawn } = setup({ asyncify: true });
			await r.run(machine, () => r.output().includes('parent ok'));
			await spawn('w', 2);
			await release(3);
			await release(5);
			expect(machine.stats.recycleReturns).toBe(2);
			const snapshot = await machine.checkpoint();
			const restored = await Machine.restore(r.machineOptions, snapshot);
			await spawn('w', 4, restored);
			// the pool did not travel: both processes instantiated, then went back to it
			expect(restored.stats.userExecs).toBe(4);
			expect(restored.stats.recycledStarts).toBe(0);
			await release(3, restored);
			await release(5, restored);
			expect(restored.stats.recycleReturns).toBe(4);
			await spawn('w', 6, restored);
			expect(restored.stats.recycledStarts).toBe(2);
			expect(r.output()).not.toContain('shared bad');
		});

		const unwinding = [
			['asyncified', () => toyShared(true)],
			['evacuable', () => evacuated('toy-shared.wat', 16)]
		] as const;
		for (const [kind, build] of unwinding) {
			describe(`an ${kind} share build`, () => {
				let module: WebAssembly.Module | undefined;
				const made = (options: Partial<MachineOptions> = {}) =>
					setup({
						asyncify: true,
						registry: new Map([['S', (module ??= build())]]),
						...options
					});
				// a process the host started by hand on the machine's own instance, as enterProgram does for an exec
				const enter = (machine: Machine, clone = false) => {
					const runner = (machine as any).runner('t', { kind: 'secondary', idle: 0 });
					runner.instance = (machine as any).shared;
					runner.user = {
						module: (machine as any).options.registry.get('S'),
						hash: 'S',
						dataStart: 0x10000,
						tableStart: 0
					};
					(machine as any).enterProgram(runner, clone);
					return runner;
				};
				const idle = (machine: Machine) =>
					(machine as any).pool.get((machine as any).options.registry.get('S')) ?? [];
				const rounds = async (options: Partial<MachineOptions>) => {
					const { r, machine, release, spawn } = made(options);
					await r.run(machine, () => r.output().includes('parent ok'));
					await spawn('w', 2);
					await release(3);
					await release(5);
					await spawn('w', 4);
					return { r, machine };
				};

				it('is recyclable and hands a finished process its instance again, with the same transcript and counts', async () => {
					const pooled = await rounds({});
					const plain = await rounds({ recycleInstances: 0 });
					expect(pooled.r.output()).toBe(plain.r.output());
					expect(pooled.r.output()).not.toContain('shared bad');
					expect(pooled.machine.stats.userExecs).toBe(2);
					expect(plain.machine.stats.userExecs).toBe(4);
					expect(pooled.machine.stats.recycledStarts).toBe(2);
					expect(pooled.machine.stats.recycleReturns).toBe(2);
					expect(plain.machine.stats.recycleReturns).toBe(0);
					expect(
						Object.values(pooled.machine.stats.recycleRefused).every((n) => n === 0)
					).toBe(true);
				});

				it('never retires a parked process', async () => {
					const { r, machine, spawn } = made();
					await r.run(machine, () => r.output().includes('parent ok'));
					await spawn('w', 2);
					expect(machine.stats.recycleReturns).toBe(0);
					expect(idle(machine)).toHaveLength(0);
					const parked = [...(machine as any).runners.values()].find(
						(x: any) => x.recycled && x.resume
					);
					expect(parked).toBeDefined();
					(machine as any).retire(parked);
					expect(idle(machine)).toHaveLength(0);
					expect(machine.stats.recycleReturns).toBe(0);
					expect(machine.stats.recycleRefused.parked).toBe(1);
				});

				it('resets every exported global, and the frame pointer, when it hands an instance on', async () => {
					const { r, machine, release, spawn } = made();
					await r.run(machine, () => r.output().includes('parent ok'));
					await spawn('w', 2);
					await release(3);
					await release(5);
					// the pool hands out its last entry first
					const pooled = idle(machine).at(-1);
					expect(pooled.globals.length).toBeGreaterThan(1);
					pooled.globals.forEach((g: WebAssembly.Global) => (g.value = 99));
					if (pooled.fp) pooled.fp.value = 12345;
					const runner = enter(machine);
					expect(runner.recycled).toBe(pooled);
					// gmux_g4 is the GOT global, which the relocations set; gmux_g5 only a reset does
					expect(pooled.exports.gmux_g5.value).toBe(0);
					expect(pooled.fp === null).toBe(kind === 'asyncified');
					if (pooled.fp) expect(pooled.exports.gmux_fp.value).toBe(pooled.fpInitial);
				});

				it('refuses an instance retired in the middle of an unwind, and counts it', async () => {
					const { r, machine, release, spawn } = made();
					await r.run(machine, () => r.output().includes('parent ok'));
					await spawn('w', 2);
					await release(3);
					await release(5);
					const runner = enter(machine);
					expect(idle(machine)).toHaveLength(1);
					const p = runner.recycled;
					if (kind === 'asyncified') {
						// the data struct asyncify_start_unwind reads: the next free byte and the end
						const at = 0x1e000;
						const words = new DataView(machine.memory.buffer);
						words.setUint32(at, at + 8, true);
						words.setUint32(at + 4, at + 0x100, true);
						p.exports.asyncify_start_unwind(at);
						expect(p.exports.asyncify_get_state()).toBe(1);
					} else p.exports.gmux_unwinding.value = 1;
					(machine as any).retire(runner);
					expect(idle(machine)).toHaveLength(1);
					expect(
						machine.stats.recycleRefused[
							kind === 'asyncified' ? 'asyncify' : 'unwinding'
						]
					).toBe(1);
					// the same instance with its state back at 0 is taken
					if (kind === 'asyncified') p.exports.asyncify_stop_unwind();
					else p.exports.gmux_unwinding.value = 0;
					runner.recycled = p;
					(machine as any).retire(runner);
					expect(idle(machine)).toHaveLength(2);
				});

				it('refuses an instance whose frames a checkpoint holds', async () => {
					const { r, machine, release, spawn } = made();
					await r.run(machine, () => r.output().includes('parent ok'));
					await spawn('w', 2);
					await release(3);
					await release(5);
					const runner = enter(machine);
					runner.checkpointed = true;
					(machine as any).retire(runner);
					expect(idle(machine)).toHaveLength(1);
					expect(machine.stats.recycleRefused.checkpointed).toBe(1);
				});

				it('keeps no more idle instances than the pool size, and counts the one it drops', async () => {
					const { r, machine, release, spawn } = made({ recycleInstances: 1 });
					await r.run(machine, () => r.output().includes('parent ok'));
					await spawn('w', 2);
					await release(3);
					await release(5);
					expect(machine.stats.recycleReturns).toBe(1);
					expect(machine.stats.recycleRefused.full).toBe(1);
				});

				it("never gives a process on a fork child's own memory a pooled instance", async () => {
					const { r, machine, release, spawn } = made();
					await r.run(machine, () => r.output().includes('parent ok'));
					await spawn('w', 2);
					await release(3);
					await release(5);
					(machine as any).privateMemories.set(
						1,
						new WebAssembly.Memory({ initial: 8, maximum: 64, shared: true })
					);
					await spawn('w', 4);
					expect(machine.stats.recycledStarts).toBe(0);
					expect(machine.stats.userExecs).toBe(4);
					expect(idle(machine)).toHaveLength(2);
				});

				it('keeps its pool through an executable the host refuses', async () => {
					const { r, machine, release, spawn } = made();
					await r.run(machine, () => r.output().includes('parent ok'));
					await spawn('w', 2);
					await release(3);
					await release(5);
					machine.type('x');
					await r.run(machine, () => /exec (refused|taken)/.test(r.output()));
					expect(machine.stats.unknownExecutables).toEqual(['X (4 bytes)']);
					expect(idle(machine)).toHaveLength(2);
					await spawn('w', 4);
					expect(machine.stats.recycledStarts).toBe(2);
				});

				it('checkpoints with live processes on recycled instances and idle entries, restores empty, and counts only later execs', async () => {
					const transcript = async (options: Partial<MachineOptions>) => {
						const { r, machine, release, spawn } = made(options);
						await r.run(machine, () => r.output().includes('parent ok'));
						await spawn('w', 2);
						await release(3);
						await release(5);
						await spawn('w', 4);
						// one back in the pool, one still running on a recycled instance
						await release(3);
						const before = { ...machine.stats };
						const snapshot = await machine.checkpoint();
						const restored = await Machine.restore(r.machineOptions, snapshot);
						expect(idle(restored)).toHaveLength(0);
						expect(restored.stats.recycledStarts).toBe(before.recycledStarts);
						await release(5, restored);
						await spawn('w', 6, restored);
						expect(restored.stats.recycledStarts).toBe(before.recycledStarts);
						await release(3, restored);
						await release(5, restored);
						await spawn('w', 8, restored);
						return { r, restored, before };
					};
					const pooled = await transcript({});
					const plain = await transcript({ recycleInstances: 0 });
					expect(pooled.restored.stats.recycledStarts).toBe(
						pooled.before.recycledStarts + 2
					);
					expect(plain.restored.stats.recycledStarts).toBe(0);
					expect(pooled.r.output()).toBe(plain.r.output());
					expect(pooled.r.output()).not.toContain('shared bad');
					expect(pooled.r.output().match(/shared ok\n/g)).toHaveLength(8);
				});
			});
		}

		describe('instances made ahead', () => {
			const ahead = async (options: Partial<MachineOptions> = {}) => {
				const made = setup({ recycleInstances: 4, prefillInstances: 4, ...options });
				await made.r.run(made.machine, () => made.r.output().includes('parent ok'));
				await made.spawn('w', 2);
				return made;
			};
			const idle = (machine: Machine) =>
				(machine as any).pool.get((machine as any).options.registry.get('S'));
			const sentinel = (machine: Machine) => {
				const at = (machine as any).sentinel;
				return new Uint32Array(machine.memory.buffer, at, 0x4000);
			};

			it('fills the pool while the pump idles, writes nothing, and hands the instances to the next execs', async () => {
				const { r, machine, release, spawn } = await ahead();
				expect(machine.stats.userExecs).toBe(2);
				await r.run(machine, () => machine.stats.prefilled === 2);
				expect(machine.stats.prefilled).toBe(2);
				expect(idle(machine)).toHaveLength(2);
				expect(sentinel(machine).every((word) => word === 2)).toBe(true);
				await release(3);
				await release(5);
				// the two running processes' places were left free for their instances
				expect(machine.stats.recycleReturns).toBe(2);
				expect(idle(machine)).toHaveLength(4);
				await spawn('w', 4);
				expect(machine.stats.recycledStarts).toBe(2);
				expect(machine.stats.userExecs).toBe(4);
				expect(r.output().match(/shared ok\n/g)).toHaveLength(4);
				expect(r.output()).not.toContain('shared bad');
			});

			it('leaves the places of running processes free, so no instance it makes is dropped on return', async () => {
				const { r, machine, release } = await ahead({
					recycleInstances: 2,
					prefillInstances: 2
				});
				await r.run(machine, () => false);
				// two processes run and the limit is two
				expect(machine.stats.prefilled).toBe(0);
				await release(3);
				await r.run(machine, () => false);
				// one is back in the pool and one still runs
				expect(machine.stats.prefilled).toBe(0);
				expect(idle(machine)).toHaveLength(1);
			});

			it('gives the same transcript as no pool at all', async () => {
				const transcript = async (options: Partial<MachineOptions>) => {
					const { r, machine, release, spawn } = await ahead(options);
					await r.run(machine, () =>
						options.prefillInstances ? machine.stats.prefilled === 2 : true
					);
					await release(3);
					await release(5);
					await spawn('w', 4);
					return r.output();
				};
				const plain = await transcript({ recycleInstances: 0, prefillInstances: 0 });
				expect(await transcript({})).toBe(plain);
			});

			it('makes none by default', async () => {
				const { r, machine } = await ahead({ prefillInstances: undefined });
				await r.run(machine, () => false);
				expect(machine.stats.prefilled).toBe(0);
				expect((machine as any).sentinel).toBe(0);
			});

			it('makes none while a fork child has memory of its own', async () => {
				const { r, machine } = await ahead();
				(machine as any).privateMemories.set(
					1,
					new WebAssembly.Memory({ initial: 8, maximum: 64, shared: true })
				);
				await r.run(machine, () => false);
				expect(machine.stats.prefilled).toBe(0);
			});

			it('saves none in a checkpoint, and a restored machine makes none', async () => {
				const { r, machine, release } = await ahead({ asyncify: true });
				await r.run(machine, () => machine.stats.prefilled === 2);
				await release(3);
				await release(5);
				const snapshot = await machine.checkpoint();
				const restored = await Machine.restore(r.machineOptions, snapshot);
				expect(idle(restored) ?? []).toHaveLength(0);
				// the counters travel in the snapshot; a restored machine adds none
				const before = restored.stats.prefilled;
				await r.run(restored, () => false);
				expect(restored.stats.prefilled).toBe(before);
				expect(idle(restored) ?? []).toHaveLength(0);
			});
		});

		it('leaves a program that is not a share build to its own instance each time', async () => {
			const r = rig({ sharedKernel: true, registry: new Map([['U', toyUser()]]) });
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('u');
			await r.run(machine, () => r.output().includes('user back'));
			expect(machine.stats.recycledStarts).toBe(0);
			expect(machine.stats.recycleReturns).toBe(0);
		});
	});

	it('kills a task whose code traps with the signal Linux sends, and keeps the machine running', async () => {
		const r = rig({ sharedKernel: true, registry: new Map([['F', toyUser('toy-fault.wat')]]) });
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('f');
		await r.run(machine, () => r.output().includes('fatal signal'));
		const view = new DataView(machine.memory.buffer);
		// SIGILL for unreachable, unblocked first
		expect(view.getUint32(0x800, true)).toBe(4);
		expect(view.getUint32(0x804, true)).toBe(1 << 3);
		machine.type('s');
		expect(await r.run(machine, () => r.output().includes('parent back ok'))).not.toBe(
			'crashed'
		);
		expect(machine.crashed).toBeNull();
	});

	it('ends a task whose static constructors throw with SIGABRT, as std::terminate does, and keeps the machine running', async () => {
		const r = rig({
			sharedKernel: true,
			registry: new Map([['F', toyThrow('toy-ctor.wat')]])
		});
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('f');
		await r.run(machine, () => r.output().includes('fatal signal'));
		const view = new DataView(machine.memory.buffer);
		expect(view.getUint32(0x800, true)).toBe(6);
		expect(view.getUint32(0x804, true)).toBe(1 << 5);
		machine.type('s');
		expect(await r.run(machine, () => r.output().includes('parent back ok'))).not.toBe(
			'crashed'
		);
		expect(machine.crashed).toBeNull();
	});

	it.each([
		[
			'runs the constructors from _start, not before it, when the program says so',
			true,
			[1, 0]
		],
		['runs the constructors once before _start for a program that does not', false, [2, 1]]
	])('%s', async (_name, marker, counts) => {
		const r = rig({ sharedKernel: true, registry: new Map([['F', toyLate(marker)]]) });
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('f');
		await r.run(machine, () => r.output().includes('user back'));
		// the count the constructors reached, then the count _start found when it began
		expect([...new Uint32Array(machine.memory.buffer, 0x8f0, 2)]).toEqual(counts);
		expect(machine.crashed).toBeNull();
	});

	it("ends a task with SIGABRT when the host's abort fires inside a guest catch_all, whose handler never runs", async () => {
		const r = rig({
			sharedKernel: true,
			registry: new Map([['F', toyThrow('toy-abort.wat')]])
		});
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('f');
		await r.run(machine, () => r.output().includes('fatal signal'));
		expect(new DataView(machine.memory.buffer).getUint32(0x800, true)).toBe(6);
		expect(new Uint32Array(machine.memory.buffer, 0x8f0, 1)[0]).toBe(0);
		machine.type('s');
		expect(await r.run(machine, () => r.output().includes('parent back ok'))).not.toBe(
			'crashed'
		);
		expect(machine.crashed).toBeNull();
	});

	it('ends a task whose stack overflows with SIGSEGV, first undoing a syscall the trap unwound', async () => {
		const logs: string[] = [];
		const r = rig({
			sharedKernel: true,
			registry: new Map([['O', toyUser('toy-overflow.wat')]]),
			log: (line) => logs.push(line)
		});
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		new DataView(machine.memory.buffer).setUint32(0x810, 1, true);
		machine.type('o');
		await r.run(machine, () => r.output().includes('fatal signal'));
		expect(new DataView(machine.memory.buffer).getUint32(0x800, true)).toBe(11);
		expect(logs.some((line) => line.includes('unwound a syscall'))).toBe(true);
		expect(machine.crashed).toBeNull();
	});

	it("maps the next stack segment through promising, as the kernel's every-256th-syscall yield parks the call", async () => {
		const r = rig({
			sharedKernel: true,
			registry: new Map([['K', toyUser('toy-stack.wat')]])
		});
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		const view = new DataView(machine.memory.buffer);
		// RLIMIT_STACK as the kernel writes it into the new segment, and the yield in its mmap
		view.setBigUint64(0xa0000, 8n << 20n, true);
		view.setUint32(0x870, 1, true);
		machine.type('b');
		await r.run(machine, () => r.output().includes('user back'));
		expect(machine.crashed).toBeFalsy();
		expect(machine.stats.stackSegments).toBe(1);
	});

	it('lets the interrupt run at a yield park its cpu, as a kernel entry of its own', async () => {
		const r = rig({ sharedKernel: true, registry: new Map([['I', toyUser('toy-spin.wat')]]) });
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('i');
		await r.run(machine, () => machine.stats.fuelYields > 3);
		const view = new DataView(machine.memory.buffer);
		view.setUint32(0x814, 1, true);
		view.setUint32(0x80c, 1, true);
		await r.run(machine, () => machine.stats.fuelYields > 10);
		expect(machine.crashed).toBeFalsy();
		expect(r.output().match(/user interrupt/g)).toHaveLength(1);
	});

	it('passes a spinning task through the kernel at its next yield when work waits for it', async () => {
		const r = rig({ sharedKernel: true, registry: new Map([['I', toyUser('toy-spin.wat')]]) });
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('i');
		await r.run(machine, () => machine.stats.fuelYields > 3);
		expect(r.output()).not.toContain('user interrupt');
		new DataView(machine.memory.buffer).setUint32(0x80c, 1, true);
		await r.run(machine, () => machine.stats.fuelYields > 10);
		expect(r.output().match(/user interrupt/g)).toHaveLength(1);
	});

	it("parks a program on an absent page until it is brought in, and asks for its start function's pages without waiting", async () => {
		const asked: [number, boolean][] = [];
		const r = rig({
			sharedKernel: true,
			registry: new Map([['M', toyUser('toy-mmu.wat')]]),
			pageIn: (page, canWait) => {
				asked.push([page, canWait]);
				if (page !== 10) return undefined;
				// brought in after the program has parked: the word only exists once the page is in
				return new Promise<void>((resolve) =>
					setTimeout(() => {
						new DataView(machine.memory.buffer).setUint32(0xa000, 0x1234abcd, true);
						resolve();
					}, 0)
				);
			}
		});
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('m');
		await r.run(machine, () => r.output().includes('user back'));
		expect(asked).toEqual([
			[9, false],
			[10, true]
		]);
		expect(new DataView(machine.memory.buffer).getUint32(0x830, true)).toBe(0x1234abcd);
		expect(machine.stats.pageFaults).toBe(1);
	});

	it("sizes its memory from the kernel's gmux.memory note", () => {
		const bytes = new Uint8Array(parse('toy-kernel.wat').emitBinary());
		// a custom section: id 0, size, name "gmux.memory", u32 pages = 20
		const name = new TextEncoder().encode('gmux.memory');
		const section = new Uint8Array([0, 1 + name.length + 4, name.length, ...name, 20, 0, 0, 0]);
		const noted = new Uint8Array([...bytes, ...section]);
		const r = rig({ vmlinux: new WebAssembly.Module(noted) });
		expect(new Machine(r.machineOptions).memory.buffer.byteLength).toBe(20 * 0x10000);
		expect(new Machine(rig().machineOptions).memory.buffer.byteLength).toBe(15 * 0x10000);
	});

	it("boots into a dead machine's memory, zeroed, instead of allocating a second one", async () => {
		const dead = new WebAssembly.Memory({ initial: 15, maximum: 64, shared: true });
		new Uint8Array(dead.buffer).fill(0xa5);
		const r = rig({ sharedKernel: true, memory: dead });
		const machine = new Machine(r.machineOptions);
		expect(machine.memory).toBe(dead);
		expect(new Uint8Array(machine.memory.buffer).every((b) => b === 0)).toBe(true);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('s');
		await r.run(machine, () => r.output().includes('parent back ok'));
		expect(r.output()).toBe('boot\nchild\nparent ok\necho:schild ok\nparent back ok\n');
	});

	it('declines a memory larger than it starts with, since the kernel takes the rest as RAM', () => {
		const grown = new WebAssembly.Memory({ initial: 40, maximum: 64, shared: true });
		const machine = new Machine(rig({ memory: grown }).machineOptions);
		expect(machine.memory).not.toBe(grown);
		expect(machine.memory.buffer.byteLength).toBe(15 * 0x10000);
	});

	it('refuses a program that imports anything outside the syscall surface', async () => {
		const reach = new WebAssembly.Module(parse('toy-reach.wat').emitBinary());
		const r = rig({ sharedKernel: true, registry: new Map([['U', reach]]) });
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('u');
		expect(await r.run(machine, () => false)).toBe('crashed');
		expect(String(machine.crashed)).toMatch(/LinkError.*fetch/);
	});

	it('refuses to load an executable it holds no build of, and keeps the machine running', async () => {
		const r = rig({ sharedKernel: true, registry: new Map([['U', toyUser()]]) });
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		machine.type('x');
		await r.run(machine, () => /exec (refused|taken)/.test(r.output()));
		expect(r.output()).toContain('exec refused\n');
		expect(machine.stats.unknownExecutables).toEqual(['X (4 bytes)']);
		machine.type('s');
		await r.run(machine, () => r.output().includes('parent back ok'));
		expect(machine.crashed).toBeNull();
	});

	describe('a recorded dlopen miss', () => {
		const exec = async (options: Partial<MachineOptions>) => {
			const r = rig({
				sharedKernel: true,
				registry: new Map([['U', toyUser()]]),
				...options
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('u');
			const end = await r.run(machine, () => r.output().includes('handled'));
			return { machine, end };
		};

		it('starts the next run of that executable on the interpreted tier', async () => {
			const asked: [string, string[]][] = [];
			const reach = new WebAssembly.Module(parse('toy-reach.wat').emitBinary());
			const { machine } = await exec({
				dlMisses: new Map([['U', new Set(['L'])]]),
				interpret: (exe, libs) => {
					asked.push([exe, libs]);
					return reach;
				}
			});
			expect(asked).toEqual([['U', ['L']]]);
			expect(machine.stats.interpretedStarts).toEqual(['U']);
			expect(String(machine.crashed)).toMatch(/LinkError.*fetch/);
		});

		it('leaves an executable with no miss, and one the tier cannot take, on the registry build', async () => {
			let asked = 0;
			const clean = await exec({
				interpret: () => {
					asked++;
					return undefined;
				}
			});
			expect(asked).toBe(0);
			expect(clean.machine.stats.interpretedStarts).toEqual([]);
			const refused = await exec({
				dlMisses: new Map([['U', new Set(['L'])]]),
				interpret: () => {
					asked++;
					return undefined;
				}
			});
			expect(asked).toBe(1);
			expect(refused.machine.stats.interpretedStarts).toEqual([]);
			expect(refused.machine.crashed).toBeNull();
			const none = await exec({ dlMisses: new Map([['U', new Set(['L'])]]) });
			expect(none.machine.stats.interpretedStarts).toEqual([]);
		});
	});

	describe('an exec whose module outgrows its stub', () => {
		function lookup(stubbed: Uint8Array, module: WebAssembly.Module) {
			const r = rig({ registry: new Map([[stubHash(stubbed)!, module]]) });
			const machine = new Machine(r.machineOptions);
			const at = 0x20000;
			new Uint8Array(machine.memory.buffer).set(stubbed, at);
			const found = (machine as any).lookup(null, at, at + stubbed.length, 0x10000, 0);
			return { found, machine };
		}

		it('refuses a module of 32,992 bytes under a stub that maps 31,664', () => {
			const { found, machine } = lookup(
				stubOf(31664, 1),
				toyUser('toy-user.wat', false, 32992)
			);
			expect(found).toBeUndefined();
			expect(machine.stats.unknownExecutables).toHaveLength(1);
			expect(machine.stats.unknownExecutables[0]).toMatch(
				/needs 32992 bytes of data, stub maps 31664/
			);
		});

		it('runs a module its stub maps, the stub rounded up to whole pages', () => {
			for (const [stubbed, data] of [
				[31664, 31664],
				[31664, 32768],
				[32992, 32992]
			] as const) {
				const { found, machine } = lookup(
					stubOf(stubbed, 2),
					toyUser('toy-user.wat', false, data)
				);
				expect(found).toBeDefined();
				expect(machine.stats.unknownExecutables).toEqual([]);
			}
		});

		it('runs a module with no note, as an older build has none', () => {
			expect(lookup(stubOf(100, 3), toyUser()).found).toBeDefined();
		});
	});

	describe('the exec memo', () => {
		const AT = 0x20000;
		const root = { instance: { exports: { wasm_current_euid: () => 0 } } };
		const user = { instance: { exports: { wasm_current_euid: () => 1000 } } };

		function memoRig(options: Partial<MachineOptions> = {}, stubs: Uint8Array[] = []) {
			const registry = new Map(stubs.map((s) => [stubHash(s)!, toyUser()]));
			const r = rig({ registry, execCache: true, ...options });
			const machine = new Machine(r.machineOptions);
			// the stub the kernel hands over sits in the machine's memory at an address of the caller's choosing
			const exec = (stubbed: Uint8Array, caller: unknown = root, at = AT) => {
				new Uint8Array(machine.memory.buffer).set(stubbed, at);
				return (machine as any).lookup(caller, at, at + stubbed.length, 0x10000, 0) as
					{ module: WebAssembly.Module; hash: string } | undefined;
			};
			return { registry, machine, exec, r };
		}

		it("answers a repeat exec of a stub from the memo and reads the registry's answer each time", () => {
			const a = stubOf(100, 1);
			const { registry, machine, exec } = memoRig({}, [a]);
			const first = exec(a);
			const second = exec(a);
			expect(second).toEqual(first);
			expect(machine.stats.execMisses).toBe(1);
			expect(machine.stats.execHits).toBe(1);
			// the memo holds no module: a registry entry swapped under the hash is what the next exec gets
			const other = toyUser('toy-user.wat', false, 64);
			registry.set(stubHash(a)!, other);
			expect(exec(a)!.module).toBe(other);
			registry.delete(stubHash(a)!);
			expect(exec(a)).toBeUndefined();
			expect(machine.stats.unknownExecutables).toHaveLength(1);
			expect(machine.stats.execHits).toBe(3);
		});

		it('takes a stub rewritten at the same address for the stub it now is, each way', () => {
			const [a, b] = [stubOf(100, 1), stubOf(100, 2)];
			const { machine, exec } = memoRig({}, [a, b]);
			expect(exec(a)!.hash).toBe(stubHash(a));
			expect(exec(b)!.hash).toBe(stubHash(b));
			expect(exec(a)!.hash).toBe(stubHash(a));
			expect(exec(b)!.hash).toBe(stubHash(b));
			expect(machine.stats.execMisses).toBe(2);
			expect(machine.stats.execHits).toBe(2);
			// a stub that keeps its key and maps less: only the bytes before the key tell it from the first
			const wide = stubOf(40000, 1);
			const narrow = stubOf(31664, 1);
			narrow.set(wide.subarray(wide.length - 32), narrow.length - 32);
			expect(narrow.length).toBe(wide.length);
			expect(stubHash(narrow)).toBe(stubHash(wide));
			const same = memoRig(
				{ registry: new Map([[stubHash(wide)!, toyUser('toy-user.wat', false, 32992)]]) },
				[wide]
			);
			expect(same.exec(wide)).toBeDefined();
			expect(same.exec(narrow)).toBeUndefined();
			expect(same.exec(wide)).toBeDefined();
			expect(same.machine.stats.execHits).toBe(1);
			// two stubs of one length that differ in the size they map and in their key
			const [c, d] = [stubOf(100, 3), stubOf(101, 3)];
			expect(c.length).toBe(d.length);
			const second = memoRig({
				registry: new Map([
					[stubHash(c)!, toyUser()],
					[stubHash(d)!, toyUser()]
				])
			});
			expect(second.exec(c)!.hash).toBe(stubHash(c));
			expect(second.exec(d)!.hash).toBe(stubHash(d));
			expect(second.machine.stats.execHits).toBe(0);
		});

		it('gives a root caller the plain build and a non-root caller of the same stub the guarded one', () => {
			const a = stubOf(100, 1);
			const [plain, guard] = [toyUser(), toyUser('toy-user.wat', false, 16)];
			for (const execCache of [true, 'verify'] as const) {
				const { machine, exec } = memoRig(
					{
						registry: new Map([[stubHash(a)!, plain]]),
						guarded: new Map([[stubHash(a)!, guard]]),
						execCache
					},
					[a]
				);
				expect(exec(a, root)!.module).toBe(plain);
				expect(exec(a, user)!.module).toBe(guard);
				expect(exec(a, root)!.module).toBe(plain);
				expect(exec(a, user)!.module).toBe(guard);
				expect(machine.stats.execHits).toBe(3);
				expect(machine.stats.execMismatches).toBe(0);
			}
		});

		it('never keeps a refused executable and counts it on every exec', () => {
			const a = stubOf(100, 1);
			const { machine, exec } = memoRig({ registry: new Map() });
			expect(exec(a)).toBeUndefined();
			expect(exec(a)).toBeUndefined();
			expect(machine.stats.unknownExecutables).toHaveLength(2);
			expect(machine.stats.execRefused.unknown).toBe(2);
			expect(machine.stats.execHits).toBe(0);
			// a non-root exec with no guarded build is refused on a hit as well
			const b = stubOf(100, 2);
			const guarded = memoRig({ guarded: new Map() }, [b]);
			expect(guarded.exec(b, root)).toBeDefined();
			expect(guarded.exec(b, user)).toBeUndefined();
			expect(guarded.exec(b, user)).toBeUndefined();
			expect(guarded.machine.stats.unknownExecutables).toHaveLength(2);
			expect(guarded.machine.stats.execHits).toBe(2);
		});

		it('refuses a module that outgrows the stub on every exec, a hit or not', () => {
			const a = stubOf(31664, 1);
			const { machine, exec } = memoRig(
				{ registry: new Map([[stubHash(a)!, toyUser('toy-user.wat', false, 32992)]]) },
				[a]
			);
			expect(exec(a)).toBeUndefined();
			expect(exec(a)).toBeUndefined();
			expect(machine.stats.execHits).toBe(1);
			expect(machine.stats.unknownExecutables).toHaveLength(2);
			expect(machine.stats.unknownExecutables[1]).toMatch(
				/needs 32992 bytes of data, stub maps 31664/
			);
		});

		it('sends an executable with a recorded dlopen miss down the interpreted path on a hit', () => {
			const a = stubOf(100, 1);
			const dlMisses = new Map<string, Set<string>>();
			const reach = new WebAssembly.Module(parse('toy-reach.wat').emitBinary());
			const { machine, exec } = memoRig({ dlMisses, interpret: () => reach }, [a]);
			expect(exec(a)!.module).not.toBe(reach);
			dlMisses.set(stubHash(a)!, new Set(['L']));
			expect(exec(a)!.module).toBe(reach);
			expect(machine.stats.execHits).toBe(1);
			expect(machine.stats.interpretedStarts).toEqual([stubHash(a)]);
		});

		it('keeps no full file, no stub past the length limit and no more than 64 stubs', () => {
			const bytes = new Uint8Array(4).fill(0x55);
			const full = memoRig({ registry: new Map([['U', toyUser()]]), sha256: () => 'U' });
			for (let i = 0; i < 2; i++) {
				new Uint8Array(full.machine.memory.buffer).set(bytes, AT);
				expect((full.machine as any).lookup(root, AT, AT + 4, 0x10000, 0)).toBeDefined();
			}
			expect(full.machine.stats.execRefused.file).toBe(2);
			expect(full.machine.stats.execHits).toBe(0);
			const long = stubOf(100, 1, 5000);
			const big = memoRig({}, [long]);
			expect(long.length).toBeGreaterThan(4096);
			expect(big.exec(long)).toBeDefined();
			expect(big.exec(long)).toBeDefined();
			expect(big.machine.stats.execRefused.long).toBe(2);
			expect(big.machine.stats.execHits).toBe(0);
			const stubs = Array.from({ length: 66 }, (_, i) => stubOf(1000 + i, 9));
			const many = memoRig({}, stubs);
			for (const s of stubs) expect(many.exec(s)!.hash).toBe(stubHash(s));
			for (const s of stubs) expect(many.exec(s)!.hash).toBe(stubHash(s));
			expect(many.machine.stats.execRefused.full).toBe(2 * 2);
			expect(many.machine.stats.execHits).toBe(64);
		});

		it('is off by default and counts nothing', () => {
			const a = stubOf(100, 1);
			const { machine, exec } = memoRig({ execCache: undefined }, [a]);
			exec(a);
			exec(a);
			expect(machine.stats.execHits + machine.stats.execMisses).toBe(0);
			expect((machine as any).execMemoSize).toBe(0);
		});

		it('counts a memo answer the full computation contradicts, and answers from the full one', () => {
			const a = stubOf(100, 1);
			const { machine, exec } = memoRig({ execCache: 'verify' }, [a]);
			exec(a);
			expect(exec(a)!.hash).toBe(stubHash(a));
			expect(machine.stats.execMismatches).toBe(0);
			expect(machine.stats.execHits).toBe(1);
			const entry = (machine as any).execMemo.get(a.length)[0];
			entry.hash = 'wrong';
			expect(exec(a)!.hash).toBe(stubHash(a));
			expect(machine.stats.execMismatches).toBe(1);
			entry.hash = stubHash(a);
			entry.mapped = 7;
			expect(exec(a)!.hash).toBe(stubHash(a));
			expect(machine.stats.execMismatches).toBe(2);
		});

		it('saves nothing of the memo in a checkpoint, and a restored machine starts with none', async () => {
			const a = stubOf(100, 1);
			const { machine, exec, r } = memoRig({ asyncify: true }, [a]);
			await r.run(machine, () => r.output().includes('parent ok'));
			exec(a);
			exec(a);
			expect(machine.stats.execHits).toBe(1);
			const snapshot = await machine.checkpoint();
			const restored = await Machine.restore(r.machineOptions, snapshot);
			expect((restored as any).execMemoSize).toBe(0);
			expect(restored.stats.execHits).toBe(1);
			new Uint8Array(restored.memory.buffer).set(a, AT);
			const again = () => (restored as any).lookup(root, AT, AT + a.length, 0x10000, 0);
			expect(again().hash).toBe(stubHash(a));
			expect(restored.stats.execMisses).toBe(2);
			expect(restored.stats.execHits).toBe(1);
			again();
			expect(restored.stats.execHits).toBe(2);
		});
	});

	it("gives each machine its own memory, which another machine's tasks cannot reach", async () => {
		const [a, b] = [rig({ sharedKernel: true }), rig({ sharedKernel: true })];
		const [one, two] = [new Machine(a.machineOptions), new Machine(b.machineOptions)];
		await a.run(one, () => a.output().includes('parent ok'));
		await b.run(two, () => b.output().includes('parent ok'));
		expect(one.memory).not.toBe(two.memory);
		new DataView(one.memory.buffer).setUint32(0x81c, 0xdeadbeef, true);
		expect(new DataView(two.memory.buffer).getUint32(0x81c, true)).toBe(0);
		one.type('s');
		two.type('q');
		await a.run(one, () => a.output().includes('parent back ok'));
		await b.run(two, () => two.halted);
		expect(one.halted).toBe(false);
		expect(one.crashed).toBeNull();
	});

	it('refuses a non-root exec of a program with no guarded build', async () => {
		const r = rig({
			sharedKernel: true,
			registry: new Map([['X', toyUser()]]),
			guarded: new Map()
		});
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		new DataView(machine.memory.buffer).setUint32(0x81c, 1000, true);
		machine.type('x');
		await r.run(machine, () => /exec (refused|taken)/.test(r.output()));
		expect(r.output()).toContain('exec refused\n');
		expect(machine.stats.unknownExecutables).toEqual(['X (4 bytes, no guarded build)']);
		expect(machine.crashed).toBeNull();
	});

	it('runs a non-root exec on its own memory under the plain build', async () => {
		const r = rig({
			sharedKernel: true,
			registry: new Map([['X', toyUser()]]),
			guarded: new Map()
		});
		const machine = new Machine(r.machineOptions);
		await r.run(machine, () => r.output().includes('parent ok'));
		new DataView(machine.memory.buffer).setUint32(0x81c, 1000, true);
		// the toy kernel's current mm is 1
		(machine as any).privateMemories.set(
			1,
			new WebAssembly.Memory({ initial: 8, maximum: 64, shared: true })
		);
		machine.type('x');
		await r.run(machine, () => /exec (refused|taken)/.test(r.output()));
		expect(r.output()).toContain('exec taken\n');
		expect(machine.stats.unknownExecutables).toEqual([]);
	});

	describe('checkpoint and restore', () => {
		async function checkpointed(
			beforeCheckpoint: (r: ReturnType<typeof rig>) => void = () => {}
		) {
			const r = rig({ asyncify: true });
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			beforeCheckpoint(r);
			const snapshot = await machine.checkpoint();
			const restored = await Machine.restore(r.machineOptions, snapshot);
			return { r, machine, snapshot, restored };
		}

		it('continues every task exactly in fresh instances', async () => {
			const { r, restored, snapshot } = await checkpointed();
			expect(snapshot.runners.filter((s) => s.kernelStack)).toHaveLength(2);
			restored.type('s');
			await r.run(restored, () => r.output().includes('parent back ok'));
			expect(r.output()).toContain('echo:schild ok\nparent back ok\n');
			expect(r.output()).not.toContain('bad');
			restored.type('q');
			expect(await r.run(restored, () => false)).toBe('halted');
		});

		it('leaves memory as the snapshot recorded it until the machine runs again, but for the reseed', async () => {
			const { restored, snapshot } = await checkpointed();
			const now = new Uint8Array(restored.memory.buffer);
			const [from, to] = [snapshot.scratch, snapshot.scratch + 32 * 0x10000];
			const reseed = (i: number) => i >= 0x1200 && i < 0x1220;
			let changed = 0;
			for (let i = 0; i < snapshot.memory.byteLength; i++)
				if ((i < from || i >= to) && !reseed(i) && now[i] !== snapshot.memory[i]) changed++;
			expect(changed).toBe(0);
		});

		it('restores through a lazy reader with no process pages to defer', async () => {
			const r = rig({ asyncify: true });
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			const snapshot = await machine.checkpoint();
			const saved = snapshot.memory.slice();
			const restored = await Machine.restore(
				r.machineOptions,
				{ ...snapshot, memory: new Uint8Array(0), owners: undefined },
				undefined,
				{ byteLength: saved.byteLength, read: (s, e) => saved.slice(s, e) }
			);
			// the toy runs on zeroed memory too (its data segments), so the bytes are the check
			const now = new Uint8Array(restored.memory.buffer);
			const [from, to] = [snapshot.scratch, snapshot.scratch + 32 * 0x10000];
			let changed = 0;
			for (let i = 0; i < saved.byteLength; i++)
				if ((i < from || i >= to) && (i < 0x1200 || i >= 0x1220) && now[i] !== saved[i])
					changed++;
			expect(changed).toBe(0);
			restored.type('s');
			await r.run(restored, () => r.output().includes('parent back ok'));
			expect(r.output()).not.toContain('bad');
		});

		it('rekeys the kernel random numbers of every restored copy, and not on a resume', async () => {
			const r = rig({ asyncify: true });
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			const snapshot = await machine.checkpoint();
			const copy = () => ({ ...snapshot, memory: snapshot.memory.slice() });
			const key = (m: Machine) =>
				new Uint8Array(m.memory.buffer).slice(0x1200, 0x1220).join();
			const a = await Machine.restore(r.machineOptions, copy());
			const b = await Machine.restore(r.machineOptions, copy());
			expect([a.stats.restoreHooks, b.stats.restoreHooks]).toEqual([1, 1]);
			expect(key(a)).not.toBe(key(b));
			expect(key(a)).not.toBe(snapshot.memory.slice(0x1200, 0x1220).join());
			const again = await a.checkpoint();
			const before = key(a);
			const resumed = await Machine.resume({ ...r.machineOptions, memory: a.memory }, again);
			expect(resumed.stats.restoreHooks).toBe(1);
			expect(key(resumed)).toBe(before);
		});

		it('zeroes the pages the kernel reports free, within its frame count', async () => {
			const r = rig({ asyncify: true });
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			const bytes = new Uint8Array(machine.memory.buffer);
			bytes.set(new TextEncoder().encode('free page'), 120 * 0x1000);
			bytes.set(new TextEncoder().encode('past count'), 200 * 0x1000);
			const snapshot = await machine.checkpoint();
			const page = (n: number) => snapshot.memory.subarray(n * 0x1000, (n + 1) * 0x1000);
			expect(page(120).every((b) => b === 0)).toBe(true);
			expect(new TextDecoder().decode(page(200).subarray(0, 10))).toBe('past count');
			expect(snapshot.stats.freePages).toBe(1);
		});

		it("restores into its own predecessor's memory", async () => {
			const r = rig({ asyncify: true });
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			const snapshot = await machine.checkpoint();
			const saved = { ...snapshot, memory: snapshot.memory.slice() };
			const restored = await Machine.restore(
				{ ...r.machineOptions, memory: machine.memory },
				saved
			);
			expect(restored.memory).toBe(machine.memory);
			restored.type('s');
			await r.run(restored, () => r.output().includes('parent back ok'));
			expect(r.output()).not.toContain('bad');
			restored.type('q');
			expect(await r.run(restored, () => false)).toBe('halted');
		});

		it('restores from an image written straight into its memory', async () => {
			const r = rig({ asyncify: true });
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			const snapshot = await machine.checkpoint();
			const saved = snapshot.memory.slice();
			const image = {
				byteLength: saved.byteLength,
				write: (into: Uint8Array) => into.set(saved)
			};
			const restored = await Machine.restore(
				r.machineOptions,
				{ ...snapshot, memory: new Uint8Array(0) },
				image
			);
			restored.type('s');
			await r.run(restored, () => r.output().includes('parent back ok'));
			expect(r.output()).not.toContain('bad');
		});

		it('evacuates a program parked in the kernel and resumes it without asyncify', async () => {
			const r = rig({
				asyncify: true,
				sharedKernel: true,
				registry: new Map([['I', evacuated('toy-evac.wat')]])
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('i');
			await r.run(machine, () => machine.stats.fuelYields >= 40);
			await r.run(machine, () => false);
			const snapshot = await machine.checkpoint();
			const user = snapshot.runners.find((s) => s.program);
			expect(user?.userStack?.byteLength).toBeGreaterThan(0);
			const saved = { ...snapshot, memory: snapshot.memory.slice() };
			const restored = await Machine.restore(r.machineOptions, saved);
			const before = r.output().length;
			restored.type('r');
			await r.run(restored, () => r.output().includes('user back'));
			expect(r.output().slice(before)).toContain('handled\nvfork child\nuser back\n');
			expect(restored.crashed).toBeFalsy();
		});

		it('re-enters restored frames in their own instance at a fuel yield', async () => {
			const r = rig({
				asyncify: true,
				sharedKernel: true,
				registry: new Map([['I', evacuated('toy-evac.wat')]])
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('i');
			await r.run(machine, () => machine.stats.fuelYields >= 10);
			const snapshot = await machine.checkpoint();
			expect(snapshot.runners.find((s) => s.program)?.where).toBe('user');
			const saved = { ...snapshot, memory: snapshot.memory.slice() };
			const restored = await Machine.restore(
				{ ...r.machineOptions, reenterAfterRestore: 0 },
				saved
			);
			await r.run(restored, () => restored.stats.reentries > 0);
			// the count's local survived the second spill: the loop still ends at 40
			await r.run(restored, () => false);
			expect(restored.stats.fuelYields - snapshot.stats.fuelYields).toBe(
				40 - snapshot.stats.fuelYields
			);
			const before = r.output().length;
			restored.type('r');
			await r.run(restored, () => r.output().includes('user back'));
			expect(r.output().slice(before)).toContain('handled\nvfork child\nuser back\n');
			expect(restored.stats.reentries).toBe(1);
			expect(restored.crashed).toBeFalsy();
		});

		it("re-enters through promising when the spill mapping's syscall hands the host thread over", async () => {
			const r = rig({
				asyncify: true,
				sharedKernel: true,
				registry: new Map([['I', evacuated('toy-evac.wat')]])
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('i');
			await r.run(machine, () => machine.stats.fuelYields >= 10);
			const snapshot = await machine.checkpoint();
			const saved = { ...snapshot, memory: snapshot.memory.slice() };
			const restored = await Machine.restore(
				{ ...r.machineOptions, reenterAfterRestore: 0 },
				saved
			);
			new DataView(restored.memory.buffer).setUint32(0x870, 1, true);
			await r.run(restored, () => restored.stats.reentries > 0);
			await r.run(restored, () => false);
			expect(restored.stats.reentries).toBe(1);
			expect(restored.crashed).toBeFalsy();
		});

		it('checkpoints a signal handler parked on its own stack, and the frames it interrupted', async () => {
			const r = rig({
				asyncify: true,
				sharedKernel: true,
				registry: new Map([['U', evacuated('toy-user.wat')]])
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('u');
			await r.run(machine, () => r.output().includes('handled'));
			await r.run(machine, () => false);
			const snapshot = await machine.checkpoint();
			const user = snapshot.runners.find((s) => s.program);
			expect(user?.signal?.user.byteLength).toBeGreaterThan(0);
			expect(user?.userStack?.byteLength).toBeGreaterThan(0);
			const restored = await Machine.restore(r.machineOptions, {
				...snapshot,
				memory: snapshot.memory.slice()
			});
			const before = r.output().length;
			restored.type('r');
			await r.run(restored, () => r.output().includes('user back'));
			expect(r.output().slice(before)).toBe('echo:ruser back\n');
			expect(restored.crashed).toBeFalsy();
		});

		it("rebuilds a program without its start function rewriting the data image, which an exited task's region may no longer hold", async () => {
			const r = rig({
				asyncify: true,
				sharedKernel: true,
				registry: new Map([['I', evacuated('toy-evac.wat', 64)]])
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('i');
			await r.run(machine, () => machine.stats.fuelYields >= 10);
			const snapshot = await machine.checkpoint();
			const at = snapshot.runners.find((s) => s.program)!.user!.dataStart;
			const saved = { ...snapshot, memory: snapshot.memory.slice() };
			// the instance's start function writes its data segments as it is made
			const proto = Machine.prototype as any;
			const instantiate = proto.instantiateUser;
			proto.instantiateUser = function (...args: unknown[]) {
				const instance = instantiate.apply(this, args);
				new Uint8Array(this.memory.buffer).fill(0xaa, at, at + 64);
				return instance;
			};
			try {
				const restored = await Machine.restore(r.machineOptions, saved);
				const span = new Uint8Array(restored.memory.buffer).subarray(at, at + 64);
				expect([...span]).toEqual([...saved.memory.subarray(at, at + 64)]);
			} finally {
				proto.instantiateUser = instantiate;
			}
		});

		it('finishes a task inside a user-mode interrupt before it checkpoints, so a restore never skips its kernel half', async () => {
			const r = rig({
				asyncify: true,
				sharedKernel: true,
				registry: new Map([['I', evacuated('toy-evac.wat')]])
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('i');
			await r.run(machine, () => machine.stats.fuelYields >= 5);
			const view = new DataView(machine.memory.buffer);
			view.setUint32(0x814, 1, true);
			view.setUint32(0x80c, 1, true);
			const inside = () =>
				[
					...(
						machine as unknown as { runners: Map<number, { interrupting?: boolean }> }
					).runners.values()
				].some((runner) => runner.interrupting);
			await r.run(machine, inside);
			expect(inside()).toBe(true);
			const snapshot = await machine.checkpoint();
			expect(r.output().match(/user interrupt/g)).toHaveLength(1);
			const restored = await Machine.restore(r.machineOptions, {
				...snapshot,
				memory: snapshot.memory.slice()
			});
			await r.run(restored, () => false);
			const before = r.output().length;
			restored.type('r');
			await r.run(restored, () => r.output().includes('user back'));
			expect(r.output().slice(before)).toContain('handled\nvfork child\nuser back\n');
			expect(restored.crashed).toBeFalsy();
		});

		it("restores lazily: a parked process's pages come in only when one of its tasks runs", async () => {
			const r = rig({
				asyncify: true,
				sharedKernel: true,
				registry: new Map([['I', evacuated('toy-evac.wat')]])
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('i');
			await r.run(machine, () => machine.stats.fuelYields >= 40);
			await r.run(machine, () => false);
			new Uint8Array(machine.memory.buffer).set([1, 2, 3, 4], 0x10000);
			const snapshot = await machine.checkpoint();
			expect(snapshot.runners.find((s) => s.program)?.tag).toBe(7);
			const saved = snapshot.memory.slice();
			const reads: [number, number][] = [];
			const restored = await Machine.restore(
				r.machineOptions,
				{ ...snapshot, memory: new Uint8Array(0) },
				undefined,
				{
					byteLength: saved.byteLength,
					read: (start, end) => {
						reads.push([start, end]);
						return saved.slice(start, end);
					}
				}
			);
			expect(restored.stats.deferredPages).toBe(1);
			expect([...new Uint8Array(restored.memory.buffer, 0x10000, 4)]).toEqual([0, 0, 0, 0]);
			const before = r.output().length;
			restored.type('r');
			await r.run(restored, () => r.output().includes('user back'));
			expect(r.output().slice(before)).toContain('handled\nvfork child\nuser back\n');
			expect(restored.stats.filledPages).toBe(1);
			expect(reads.at(-1)).toEqual([0x10000, 0x11000]);
			expect([...new Uint8Array(restored.memory.buffer, 0x10000, 4)]).toEqual([1, 2, 3, 4]);
			expect(restored.crashed).toBeFalsy();
		});

		it('wakes an idle cpu whose deadline was already overdue at checkpoint time', async () => {
			// the clock passes the 1 ms idle deadline without the pump running
			const { r, restored } = await checkpointed((rr) => (rr.clock.ns += 5_000_000n));
			restored.type('q');
			expect(await r.run(restored, () => false)).toBe('halted');
		});

		it('refuses to run the machine that checkpointed, whose stacks are now bytes', async () => {
			const { r, machine, restored } = await checkpointed();
			await expect(r.run(machine, () => true)).rejects.toThrow(
				/continue from Machine.restore/
			);
			restored.type('s');
			await r.run(restored, () => r.output().includes('parent back ok'));
			expect(r.output()).not.toContain('bad');
		});

		it('refuses a second checkpoint while one unwinds, and after one', async () => {
			const r = rig({ asyncify: true });
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			const first = machine.checkpoint();
			await expect(machine.checkpoint()).rejects.toThrow('checkpointed already');
			const snapshot = await first;
			expect(snapshot.runners.some((s) => s.kernelStack)).toBe(true);
			await expect(machine.checkpoint()).rejects.toThrow('checkpointed already');
		});

		it('refuses while the pump runs or without asyncify', async () => {
			const plain = rig();
			const machine = new Machine(plain.machineOptions);
			await plain.run(machine, () => plain.output().includes('parent ok'));
			await expect(machine.checkpoint()).rejects.toThrow('checkpoint needs asyncify');
		});

		it('keeps a task the kernel released while its turn in the ready queue was still to come', async () => {
			const r = rig({ asyncify: true });
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('s');
			await r.run(machine, () => r.output().includes('echo:s'));
			// task 1 switched to task 2, which waits for its turn; the kernel releases it before then
			new DataView(machine.memory.buffer).setUint32(0x854, 2, true);
			machine.type(' ');
			const snapshot = await machine.checkpoint();
			expect(snapshot.runners.find((s) => s.id === 2)?.released).toBe(true);
			const restored = await Machine.restore(r.machineOptions, snapshot);
			await r.run(restored, () => r.output().includes('parent back ok'));
			expect(r.output()).toContain('child ok\nparent back ok');
			// that turn's switch was its last: its stack is unwound, not left parked
			expect(restored.stats.abandonedStacks).toBe(1);
		});

		it('unwinds the parked stack of a task the kernel released, and runs on', async () => {
			const r = rig({ asyncify: true });
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			// task 2 parked in its switch back to task 1; releasing it leaves nothing to resume it
			new DataView(machine.memory.buffer).setUint32(0x854, 2, true);
			machine.type(' ');
			await r.run(machine, () => r.output().includes('echo: '));
			expect(machine.stats.abandonedStacks).toBe(1);
			expect(machine.crashed).toBeNull();
			const snapshot = await machine.checkpoint();
			expect(snapshot.runners.some((s) => s.id === 2)).toBe(false);
		});

		it('refuses, and can still run, while a program without asyncify is parked', async () => {
			const r = rig({
				asyncify: true,
				registry: new Map([['Z', toyUser('toy-sync-writes.wat')]])
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('n');
			await r.run(machine, () => r.output().includes('user back'));
			await expect(machine.checkpoint()).rejects.toThrow('a program without asyncify');
			machine.type('s');
			await r.run(machine, () => r.output().includes('parent back ok'));
			expect(r.output()).toContain('parent back ok');
		});
	});

	describe('host digests', () => {
		const sha256abc = 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad';
		const word = (m: Machine, at: number) => new DataView(m.memory.buffer).getInt32(at, true);
		const hex = (m: Machine) =>
			Buffer.from(m.memory.buffer.slice(0x14100, 0x14120)).toString('hex');
		const started = async (options: Partial<MachineOptions> = {}) => {
			const r = rig({
				asyncify: true,
				registry: new Map([['Y', toyUser('toy-digest.wat', true)]]),
				digest: (algorithm) => createHash(algorithm),
				...options
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('y');
			await r.run(machine, () => word(machine, 0x1420c) !== 0);
			return { r, machine };
		};

		it('refuses a checkpoint while a program has one open, and finishes it after', async () => {
			const { r, machine } = await started();
			expect(word(machine, 0x14200)).toBeGreaterThan(0);
			await expect(machine.checkpoint()).rejects.toThrow('a host digest is open');
			machine.type('r');
			await r.run(machine, () => r.output().includes('user back'));
			expect(word(machine, 0x14204)).toBe(32);
			expect(hex(machine)).toBe(sha256abc);
			expect(machine.stats.digests).toBe(1);
			expect(machine.stats.digestBytes).toBe(3);
			const snapshot = await machine.checkpoint();
			expect(snapshot.runners.some((s) => s.program)).toBe(true);
		});

		it('answers an id the task did not open, and an address past the memory, with an error', async () => {
			const { machine } = await started();
			expect(word(machine, 0x14208)).toBe(-1);
			expect(word(machine, 0x1420c)).toBe(-1);
		});

		it('opens every algorithm of the family and refuses an id past it', async () => {
			const { machine } = await started();
			new Uint8Array(machine.memory.buffer).set(Buffer.from('abc'), 0x14400);
			const me = { id: 3 } as never;
			const family = [
				['md5', 16],
				['sha1', 20],
				['sha256', 32],
				['sha512', 64],
				['sha224', 28],
				['sha384', 48],
				['blake2b512', 64]
			] as const;
			for (const [i, [name, length]] of family.entries()) {
				const id = machine['hostDigest'](me, 0, i + 1, 0, 0);
				expect(id).toBeGreaterThan(0);
				expect(machine['hostDigest'](me, 1, id, 0x14400, 3)).toBe(0);
				expect(machine['hostDigest'](me, 2, id, 0x14500, 0)).toBe(length);
				const got = Buffer.from(machine.memory.buffer.slice(0x14500, 0x14500 + length));
				expect(got.toString('hex')).toBe(createHash(name).update('abc').digest('hex'));
			}
			expect(machine['hostDigest'](me, 0, 8, 0, 0)).toBe(-1);
		});

		it('takes the bytes and writes the result with no subarray of the memory (Workers throw on one past 128 MiB)', async () => {
			const { machine } = await started();
			new Uint8Array(machine.memory.buffer).set(Buffer.from('abc'), 0x14400);
			const me = { id: 3 } as never;
			const subarray = Uint8Array.prototype.subarray;
			Uint8Array.prototype.subarray = function (this: Uint8Array, ...args: [number, number]) {
				if (this.buffer === machine.memory.buffer)
					throw new RangeError('Invalid array buffer length');
				return subarray.apply(this, args);
			} as never;
			try {
				const id = machine['hostDigest'](me, 0, 3, 0, 0);
				expect(machine['hostDigest'](me, 1, id, 0x14400, 3)).toBe(0);
				expect(machine['hostDigest'](me, 2, id, 0x14500, 0)).toBe(32);
			} finally {
				Uint8Array.prototype.subarray = subarray;
			}
			expect(Buffer.from(machine.memory.buffer.slice(0x14500, 0x14520)).toString('hex')).toBe(
				sha256abc
			);
		});

		it('declines to open one without a digest option', async () => {
			const { r, machine } = await started({ digest: undefined });
			expect(word(machine, 0x14200)).toBe(-1);
			machine.type('r');
			await r.run(machine, () => r.output().includes('user back'));
			expect(word(machine, 0x14204)).toBe(-1);
			expect(machine.stats.digests).toBe(0);
			await machine.checkpoint();
		});

		it('copies an open digest for a fork child, which only a child of the owner can claim', async () => {
			const { r, machine } = await started();
			const call = (
				me: { id: number; parent?: number },
				op: number,
				a: number,
				b = 0,
				c = 0
			) => machine['hostDigest'](me as never, op, a, b, c);
			const owner = { id: 3 };
			const id = word(machine, 0x14200);
			const ticket = call(owner, 4, id);
			expect(ticket).toBeGreaterThan(id);
			expect(call({ id: 7 }, 5, ticket)).toBe(-1);
			expect(call({ id: 8, parent: 4 }, 5, ticket)).toBe(-1);
			expect(call(owner, 5, ticket)).toBe(-1);
			expect(call(owner, 1, ticket, 0x14000, 3)).toBe(-1);
			expect(call({ id: 9, parent: 3 }, 4, id)).toBe(-1);
			const child = { id: 9, parent: 3 };
			expect(call(child, 5, ticket)).toBe(ticket);
			expect(call(child, 5, ticket)).toBe(-1);
			expect(call(child, 2, ticket, 0x14300)).toBe(32);
			expect(Buffer.from(machine.memory.buffer.slice(0x14300, 0x14320)).toString('hex')).toBe(
				sha256abc
			);
			machine.type('r');
			await r.run(machine, () => r.output().includes('user back'));
			expect(hex(machine)).toBe(sha256abc);
			expect(machine.stats.digests).toBe(2);
		});

		it('stops a task copying digests for forks nobody claims, and drops them with it', async () => {
			const { machine } = await started();
			const id = word(machine, 0x14200);
			const tickets = Array.from({ length: 16 }, () =>
				machine['hostDigest']({ id: 3 } as never, 4, id, 0, 0)
			);
			expect(tickets.every((t) => t > 0)).toBe(true);
			expect(machine['hostDigest']({ id: 3 } as never, 4, id, 0, 0)).toBe(-1);
			machine['release'](3);
			expect(machine['digests'].size).toBe(0);
		});

		it('refuses a task a 65th open digest, which is host memory the machine does not bound', async () => {
			const { machine } = await started();
			const open = () => machine['hostDigest']({ id: 3 } as never, 0, 3, 0, 0);
			const held = machine['digests'].size;
			const ids = Array.from({ length: 64 - held }, open);
			expect(ids.every((id) => id > 0)).toBe(true);
			expect(open()).toBe(-1);
			expect(machine['hostDigest']({ id: 4 } as never, 0, 3, 0, 0)).toBeGreaterThan(0);
			machine['release'](3);
			expect([...machine['digests'].values()].every((d) => d.owner !== 3)).toBe(true);
		});

		it('provides every host import the program build allows (cc-strict)', () => {
			const strict = readFileSync(
				new URL('../../scripts/cc-strict', import.meta.url),
				'utf8'
			);
			const allowed = /allowed='\^\((.*)\)\$'/.exec(strict)![1].split('|');
			const hosts = allowed.filter((name) => /^__gmux_[a-z_]+$/.test(name));
			const machine = readFileSync(
				new URL('../../src/worker/machine/machine.ts', import.meta.url),
				'utf8'
			);
			expect(hosts).toContain('__gmux_digest');
			for (const name of hosts) expect(machine).toContain(`'${name}'`);
		});

		it("drops a task's digests when the kernel releases it", async () => {
			const { machine } = await started();
			expect(machine['digests'].size).toBe(1);
			machine['release'](3);
			expect(machine['digests'].size).toBe(0);
		});
	});

	describe('host inflate', () => {
		const started = async (options: Partial<MachineOptions> = {}) => {
			const r = rig({
				asyncify: true,
				registry: new Map([['Y', toyUser('toy-digest.wat', true)]]),
				digest: (algorithm) => createHash(algorithm),
				inflate: nodeInflater,
				...options
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			return machine;
		};
		const me = { id: 3 } as never;
		const call = (m: Machine, op: number, a = 0, b = 0, c = 0, who = me) =>
			m['hostDigest'](who, op, a, b, c);
		let seed = 7;
		const data = Buffer.from(
			Array.from(
				{ length: 100000 },
				() => 97 + (((seed = Math.imul(seed, 1103515245) + 12345) >>> 24) % 13)
			)
		);
		const raw = deflateRawSync(data);
		const FEED = 0x14400;
		const OUT = 0x16000;
		const feed = (m: Machine, id: number, bytes: Uint8Array, who = me) => {
			new Uint8Array(m.memory.buffer).set(bytes, FEED);
			return call(m, 9, id, FEED, bytes.length, who);
		};

		it('decodes a stream fed in pieces, with each window and the input it took', async () => {
			const m = await started();
			const id = call(m, 8);
			expect(id).toBeGreaterThan(0);
			const input = Buffer.concat([raw, Buffer.from('trailer!')]);
			let result = 0;
			for (let at = 0; !result && at < input.length; at += 4000)
				result = feed(m, id, input.subarray(at, Math.min(at + 4000, input.length)));
			expect(result).toBe(1);
			const words = () => {
				call(m, 10, id, FEED);
				return [...new Uint32Array(m.memory.buffer.slice(FEED, FEED + 16))];
			};
			expect(words()).toEqual([data.length, raw.length, Math.floor(data.length / 32768), 1]);
			const parts: Buffer[] = [];
			for (let k = 0; k * 32768 < data.length; k++) {
				const n = call(m, 12, id, OUT, k);
				expect(n).toBe(Math.min(32768, data.length - k * 32768));
				parts.push(Buffer.from(m.memory.buffer.slice(OUT, OUT + n)));
			}
			expect(Buffer.concat(parts).equals(data)).toBe(true);
			const marks = [0, 1, 2].map((k) => call(m, 11, id, k));
			expect(marks[0]).toBeGreaterThan(0);
			expect(marks[0]).toBeLessThan(marks[1]);
			expect(marks[1]).toBeLessThan(marks[2]);
			expect(marks[2]).toBeLessThanOrEqual(raw.length);
			expect(call(m, 11, id, 3)).toBe(-1);
			expect(call(m, 12, id, OUT, 4)).toBe(-1);
			expect(m.stats.inflates).toBe(1);
			expect(m.stats.inflateBytes).toBe(data.length);
			expect(call(m, 13, id)).toBe(0);
			expect(call(m, 10, id, FEED)).toBe(-1);
		});

		it('says an input that stops early wants more, and hands nothing back before the end', async () => {
			const m = await started();
			const id = call(m, 8);
			expect(feed(m, id, raw.subarray(0, 500))).toBe(0);
			expect(call(m, 12, id, OUT, 0)).toBe(-1);
			expect(feed(m, id, Buffer.concat([raw.subarray(500), Buffer.alloc(9)]))).toBe(1);
			expect(call(m, 12, id, OUT, 0)).toBe(32768);
		});

		it('fails a data error for good and answers a stranger, a closed id and a bad address with -1', async () => {
			const m = await started();
			const id = call(m, 8);
			expect(feed(m, id, Buffer.from([7, 7, 7, 7, 7]))).toBe(-1);
			expect(feed(m, id, raw)).toBe(-1);
			const other = call(m, 8);
			expect(feed(m, other, raw, { id: 4 } as never)).toBe(-1);
			expect(call(m, 9, other, 0x7ffffff0, 64)).toBe(-1);
			expect(call(m, 9, other, FEED, 5 << 20)).toBe(-1);
			expect(call(m, 13, 99)).toBe(-1);
			expect(call(m, 14, other)).toBe(-1);
		});

		it('refuses a fifth open stream per task, and holds no more decoded bytes than its limit', async () => {
			const m = await started();
			const ids = Array.from({ length: 4 }, () => call(m, 8));
			expect(ids.every((id) => id > 0)).toBe(true);
			expect(call(m, 8)).toBe(-1);
			expect(call(m, 8, 0, 0, 0, { id: 4 } as never)).toBeGreaterThan(0);
			new Uint8Array(m.memory.buffer).set(raw.subarray(0, 4000), FEED);
			const stream = m['inflates'].get(ids[0])!;
			const view = new Uint8Array(m.memory.buffer, FEED, 4000);
			expect(stream.feed(view, 40000)).toBe(0);
			expect(stream.feed(raw.subarray(4000), 40000)).toBe(-2);
			expect(stream.feed(raw.subarray(4000), 1 << 30)).toBe(-1);
		});

		it('takes a stream that decodes to exactly the bound and refuses one byte past it', async () => {
			const PIECE = 1 << 20;
			const stream = (size: number) =>
				Buffer.concat([deflateRawSync(Buffer.alloc(size, 'bound ')), Buffer.alloc(9)]);
			const m = await started({ maximumInflateBytes: 2 * PIECE });
			const exact = call(m, 8);
			expect(feed(m, exact, stream(2 * PIECE))).toBe(1);
			call(m, 10, exact, FEED);
			expect(new Uint32Array(m.memory.buffer.slice(FEED, FEED + 16))[0]).toBe(2 * PIECE);
			expect(call(m, 12, exact, OUT, 63)).toBe(32768);
			const n = await started({ maximumInflateBytes: 2 * PIECE });
			expect(feed(n, call(n, 8), stream(2 * PIECE + 1))).toBe(-2);
			expect(n.stats.inflates).toBe(0);
		});

		it('holds no more pieces across tasks than the machine total, and gives them back when a task is released', async () => {
			const m = await started({ maximumInflateBytes: 3 << 20 });
			const PIECE = 1 << 20;
			const long = Buffer.concat([
				deflateRawSync(Buffer.alloc((3 * PIECE) / 2, 'machine total ')),
				Buffer.alloc(9)
			]);
			const t4 = { id: 4 } as never;
			const t5 = { id: 5 } as never;
			const streams = () => [...m['inflates'].values()];
			const held = () => streams().reduce((n, s) => n + s.held, 0);
			const a = call(m, 8);
			const b = call(m, 8, 0, 0, 0, t4);
			const c = call(m, 8, 0, 0, 0, t5);
			expect(feed(m, a, long)).toBe(1);
			expect(held()).toBe(2 * PIECE);
			expect(feed(m, b, long, t4)).toBe(-2);
			expect(held()).toBe(3 * PIECE);
			expect(feed(m, c, long, t5)).toBe(-2);
			expect(held()).toBe(3 * PIECE);
			expect(streams().every((s) => s.held - s.length < PIECE)).toBe(true);
			m['dropDigests'](3);
			expect(held()).toBe(PIECE);
			const fresh = call(m, 8, 0, 0, 0, t5);
			expect(feed(m, fresh, long, t5)).toBe(1);
			expect(held()).toBe(3 * PIECE);
		});

		it('declines to open one without an inflate option', async () => {
			const m = await started({ inflate: undefined });
			expect(call(m, 8)).toBe(-1);
		});

		it('refuses a checkpoint while a stream is open, and drops it when the kernel releases the task', async () => {
			const m = await started();
			call(m, 8);
			await expect(m.checkpoint()).rejects.toThrow('a host inflate stream is open');
			m['dropDigests'](3);
			expect(m['inflates'].size).toBe(0);
			await m.checkpoint();
		});
	});

	describe('syscall counting', () => {
		const counted = async (countSyscalls: MachineOptions['countSyscalls']) => {
			const r = rig({
				sharedKernel: true,
				registry: new Map([['Y', toyUser('toy-sync.wat')]]),
				countSyscalls
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('y');
			await r.run(machine, () => r.output().includes('user back'));
			return machine;
		};

		it('counts every call of a program by number and still reaches the kernel', async () => {
			const machine = await counted(true);
			// toy-sync.wat: fsync, fdatasync, then calls 2 and 4
			expect(machine.stats.syscalls).toMatchObject({ 82: 1, 83: 1, 2: 1, 4: 1 });
			const word = new DataView(machine.memory.buffer).getUint32(0x830, true);
			expect(word).toBe(2);
		});

		it('hands a function each call with its arguments and what the kernel returned', async () => {
			const calls: [number, number[], number | null][] = [];
			await counted((call) => calls.push([call.nr, call.args, call.ret]));
			const sync = calls.filter(([nr]) => nr === 82);
			expect(sync).toEqual([[82, [3], expect.any(Number)]]);
			expect(calls.every(([, , ret]) => ret !== null)).toBe(true);
		});

		it('counts nothing without the option', async () => {
			const machine = await counted(undefined);
			expect(machine.stats.syscalls).toEqual({});
		});
	});

	describe('file syncs', () => {
		const word = (m: Machine, at: number) => new DataView(m.memory.buffer).getUint32(at, true);

		it('hands an fsynced file to fileSync before the kernel syncs it, and routes everything else past', async () => {
			const synced: SyncedFile[] = [];
			const kernelSyncsSeen: number[] = [];
			let machine: Machine;
			const r = rig({
				sharedKernel: true,
				registry: new Map([['Y', toyUser('toy-sync.wat')]]),
				fileSync: async (file) => {
					await Promise.resolve();
					kernelSyncsSeen.push(word(machine, 0x830));
					synced.push(file);
				}
			});
			machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('y');
			await r.run(machine, () => r.output().includes('user back'));
			expect(synced.map((f) => [f.path, f.mode, new TextDecoder().decode(f.bytes)])).toEqual([
				['/toy/file', 0o644, 'hello']
			]);
			// the kernel's own sync had not run when fileSync did; both reached it after
			expect(kernelSyncsSeen).toEqual([0]);
			expect(word(machine, 0x830)).toBe(2);
			expect(r.output()).toContain('handled\nuser back');
			expect(machine.stats).toMatchObject({
				fileSyncs: 1,
				fileSyncBytes: 5,
				fileSyncsSkipped: 1
			});
			// both syncs used one scratch mapping
			expect(word(machine, 0x84c)).toBe(1);
		});

		it('maps a new scratch region when the cached address now starts a smaller mapping', async () => {
			const r = rig({
				sharedKernel: true,
				registry: new Map([['Y', toyUser('toy-sync.wat')]]),
				fileSync: async () => {}
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			// as when a dead process's mm and mapping addresses come back for a new one
			new DataView(machine.memory.buffer).setUint32(0x850, 0x1000, true);
			machine.type('y');
			await r.run(machine, () => r.output().includes('user back'));
			expect(word(machine, 0x84c)).toBe(2);
		});

		it("maps its scratch region through promising, as the kernel's every-256th-syscall yield parks the call", async () => {
			const r = rig({
				sharedKernel: true,
				registry: new Map([['Y', toyUser('toy-sync.wat')]]),
				fileSync: async () => {}
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			new DataView(machine.memory.buffer).setUint32(0x870, 1, true);
			machine.type('y');
			await r.run(machine, () => r.output().includes('user back'));
			expect(machine.crashed).toBeFalsy();
			expect(word(machine, 0x84c)).toBe(1);
			expect(machine.stats.fileSyncs).toBe(1);
		});

		it("writes a restore's files back at the first syscall, before it runs, and checkpoints only after", async () => {
			const r = rig({ asyncify: true, registry: new Map([['Y', toyUser('toy-sync.wat')]]) });
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			const snapshot = await machine.checkpoint();
			const file = { path: '/a/b', mode: 0o600, bytes: new TextEncoder().encode('xyz') };
			const gone = { path: '/gone', mode: 0, bytes: new Uint8Array(0), removed: true };
			const restored = await Machine.restore(
				{ ...r.machineOptions, restoreFiles: [file, gone] },
				snapshot
			);
			await expect(restored.checkpoint()).rejects.toThrow(/wrote its files back/);
			restored.type('y');
			await r.run(restored, () => r.output().includes('user back'));
			const bytes = new Uint8Array(restored.memory.buffer);
			expect(new TextDecoder().decode(bytes.subarray(0x2800, 0x2803))).toBe('xyz');
			// one directory made on the way, then O_WRONLY | O_CREAT | O_TRUNC | O_CLOEXEC
			expect(word(restored, 0x838)).toBe(1);
			expect(word(restored, 0x834)).toBe(0o2001101);
			// the removed one unlinked
			expect(word(restored, 0x848)).toBe(1);
			expect(restored.stats).toMatchObject({ filesRestored: 2, fileRestoreErrors: [] });
			// without fileSync the program's fsyncs go straight to the kernel
			expect(word(restored, 0x830)).toBe(2);
		});

		it('flushes a synchronous write, an MS_SYNC msync and a sync walk, and reports what a sync found gone', async () => {
			const synced: [string, string, boolean][] = [];
			const r = rig({
				asyncify: true,
				registry: new Map([['Z', toyUser('toy-sync-writes.wat', true)]]),
				fileSync: async (file) => {
					synced.push([file.path, new TextDecoder().decode(file.bytes), !!file.removed]);
				}
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('n');
			await r.run(machine, () => r.output().includes('user back'));
			expect(synced).toEqual([
				// the O_SYNC write to fd 5; the write to fd 6 and the MS_ASYNC msync flush nothing
				['/toy/file', 'hello', false],
				// the MS_SYNC msync, by the mapping's file in /proc/self/maps
				['/toy/file', 'hello', false],
				// sync walks / and finds /file, and /toy/file no longer there
				['/file', 'hello', false],
				['/toy/file', '', true]
			]);
			// both writes reached the kernel, and the program's openat kept O_SYNC
			expect(word(machine, 0x840)).toBe(6);
			expect(machine.stats).toMatchObject({ fileSyncs: 3, syncWalks: 1, fileRemovals: 1 });
			const snapshot = await machine.checkpoint();
			expect(snapshot.syncWrites).toBe(true);
		});

		it("hands a sync walk's files to fileSync before any is answered, so one commit can take them", async () => {
			const gates: (() => void)[] = [];
			const r = rig({
				asyncify: true,
				registry: new Map([['Z', toyUser('toy-sync-writes.wat', true)]]),
				fileSync: () => new Promise<void>((resolve) => gates.push(resolve))
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('n');
			const done = r.run(machine, () => r.output().includes('user back'));
			const arrived = async (n: number) => {
				for (let i = 0; i < 2000 && gates.length < n; i++)
					await new Promise((resolve) => setTimeout(resolve, 1));
				expect(gates).toHaveLength(n);
			};
			// the O_SYNC write and the msync each wait alone; the walk's file and removal arrive together
			await arrived(1);
			gates[0]!();
			await arrived(2);
			gates[1]!();
			await arrived(4);
			gates[2]!();
			gates[3]!();
			await done;
			expect(machine.stats).toMatchObject({ syncWalks: 1, fileRemovals: 1 });
		});

		it('asks for the runtime option when a feature needs the router', () => {
			for (const option of [
				{ syscallCache: true as const },
				{ countSyscalls: true },
				{ fileSync: async () => {} }
			])
				expect(
					() => new Machine({ ...rig(option).machineOptions, runtime: undefined })
				).toThrow(/MachineOptions\.runtime/);
		});

		it('refuses a statx cache over a kernel with no wasm_fs_block', async () => {
			const r = rig({
				sharedKernel: true,
				syscallCache: true,
				registry: new Map([['T', toyUser('toy-statx.wat')]])
			});
			const machine = new Machine(r.machineOptions);
			const exp = (machine as any).exp.bind(machine);
			(machine as any).exp = (runner: unknown) => ({
				...exp(runner),
				wasm_fs_block: undefined
			});
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('t');
			expect(await r.run(machine, () => r.output().includes('handled'))).toBe('crashed');
			expect(String(machine.crashed)).toMatch(/patch 0036/);
		});

		it('builds the router once per process memory under a shared kernel, not once per exec', async () => {
			const r = rig({
				sharedKernel: true,
				syscallCache: true,
				registry: new Map([['T', toyUser('toy-statx.wat')]])
			});
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('t');
			await r.run(machine, () => r.output().includes('handled'));
			const task = [...(machine as any).runners.values()].find((x: any) => x.user);
			const global = () => new WebAssembly.Global({ value: 'i32', mutable: true }, 0);
			const first = (machine as any).userEnv(task, global(), global(), global());
			const again = (machine as any).userEnv(task, global(), global(), global());
			expect(machine.stats.routeBuilds).toBe(1);
			expect(again.__wasm_syscall_5).toBe(first.__wasm_syscall_5);
		});

		it('writes the route global only when its value changes', async () => {
			const r = rig({
				sharedKernel: true,
				syscallCache: true,
				registry: new Map([['T', toyUser('toy-statx.wat')]])
			});
			const machine = new Machine(r.machineOptions);
			const route = (machine as any).route as WebAssembly.Global;
			const real = Object.getOwnPropertyDescriptor(WebAssembly.Global.prototype, 'value')!;
			const writes: number[] = [];
			Object.defineProperty(route, 'value', {
				get: () => real.get!.call(route),
				set: (v: number) => (writes.push(v), real.set!.call(route, v))
			});
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('t');
			await r.run(machine, () => r.output().includes('handled'));
			machine.type('r');
			await r.run(machine, () => r.output().includes('user back'));
			// the machine resumed tasks all along, and no write repeated the value before it
			expect(writes.every((v, i) => v !== (i ? writes[i - 1] : ROUTE_WATCH))).toBe(true);
			writes.length = 0;
			const set = (value: number) => (machine as any).setRoute(value);
			set(ROUTE_HOOK);
			set(ROUTE_HOOK);
			set(ROUTE_WATCH);
			set(ROUTE_WATCH);
			expect(writes).toEqual([ROUTE_HOOK, ROUTE_WATCH]);
			expect(real.get!.call(route)).toBe(ROUTE_WATCH);
		});

		describe.each([
			['through the hook', false],
			['directly', true]
		])('statx cache, filled %s', (_form, directFill) => {
			const statxRig = (syscallCache: true | 'verify') => {
				const r = rig({
					sharedKernel: true,
					syscallCache,
					directFill,
					registry: new Map([['T', toyUser('toy-statx.wat')]])
				});
				const machine = new Machine(r.machineOptions);
				const set = (at: number, v: number) =>
					new DataView(machine.memory.buffer).setUint32(at, v, true);
				return { r, machine, set };
			};
			// the toy kernel's wasm_fs_block: the generation, the mount count and the inode counters
			const BLOCK = 0x18000;
			const MOUNTS = BLOCK + FS_MOVES;
			const counter = (ino: number) => BLOCK + FS_COUNTERS + statxBucket(ino) * 4;

			it('holds an answer on the inodes its path crossed, and not on the generation', async () => {
				const { r, machine, set } = statxRig(true);
				await r.run(machine, () => r.output().includes('parent ok'));
				machine.type('t');
				await r.run(machine, () => r.output().includes('handled'));
				// the kernel's answer and the relative path; the fill walks the path in one call
				expect(word(machine, 0x860)).toBe(2);
				expect(new DataView(machine.memory.buffer).getBigUint64(0x3000 + 40, true)).toBe(
					5n
				);
				expect(machine.stats).toMatchObject({
					statxHits: 1,
					statxMisses: 2,
					statxFills: 1,
					statxFineFills: 1,
					statxChains: 1
				});
				// the toy's view is 1, and the program asks with no flags and the basic mask
				const hash = statxHash(new Uint8Array(machine.memory.buffer), 0x750, 1, 0, 0x7ff)!;
				const held = (machine as any).fsCache.get(hash);
				expect(held.guards.map(([index]: number[]) => index)).toEqual(
					[10, 11, 12].map(statxBucket)
				);
				// a write anywhere, and a change to an inode that is not on the path
				set(BLOCK, 7);
				set(counter(99), 1);
				machine.type('r');
				await r.run(machine, () => r.output().includes('user back'));
				expect(word(machine, 0x860)).toBe(2);
				expect(machine.stats).toMatchObject({
					statxHits: 3,
					statxMisses: 2,
					statxFills: 1,
					statxMismatches: 0
				});
			});

			it('sends a relative path to the kernel with no hook and no query', async () => {
				const { r, machine } = statxRig(true);
				const asked: string[] = [];
				const host = machine as any;
				const hook = host.syscallHook.bind(host);
				host.syscallHook = (...a: unknown[]) => (
					a[3] === 291 && asked.push('hook'),
					hook(...a)
				);
				const prepare = host.statxPrepare.bind(host);
				host.statxPrepare = (...a: unknown[]) => (asked.push('query'), prepare(...a));
				await r.run(machine, () => r.output().includes('parent ok'));
				machine.type('t');
				await r.run(machine, () => r.output().includes('handled'));
				// the kernel saw all three statx calls; only the cold absolute path was asked of the host
				expect(word(machine, 0x860)).toBe(2);
				expect(asked).toEqual([directFill ? 'query' : 'hook']);
				expect(machine.stats).toMatchObject({
					statxHits: 1,
					statxMisses: 2,
					statxFills: 1
				});
			});

			it.each([
				['the file', () => counter(12)],
				['a directory above it', () => counter(11)],
				['the root', () => counter(10)],
				['the mount tree', () => MOUNTS]
			])('refills an answer once a counter of %s moves', async (_name, at) => {
				const { r, machine, set } = statxRig(true);
				await r.run(machine, () => r.output().includes('parent ok'));
				machine.type('t');
				await r.run(machine, () => r.output().includes('handled'));
				set(at(), 1);
				machine.type('r');
				await r.run(machine, () => r.output().includes('user back'));
				// the refill asks the kernel once and walks the path once
				expect(word(machine, 0x860)).toBe(3);
				expect(machine.stats).toMatchObject({
					statxHits: 2,
					statxMisses: 3,
					statxFills: 2,
					statxFineFills: 2,
					statxChains: 2
				});
			});

			describe('the inodes a lookup depends on', () => {
				const DIR = 0o040755;
				const FILE = 0o100644;
				const LINK = 0o120777;
				const AT_SYMLINK_NOFOLLOW = 0x100;
				const root = { mount: 1, ino: 2, mode: DIR };
				type Probe = { mount: number; ino: number; mode: number } | undefined | null;
				// what a statx of each prefix answers: a directory or file, a symlink, none, or an error
				const entry = (ino: number, mode = DIR, mount = 1): Probe => ({ mount, ino, mode });
				const chain = (
					name: string,
					result: number,
					probes: Record<string, Probe>,
					flags = AT_SYMLINK_NOFOLLOW
				) => {
					const memory = new WebAssembly.Memory({ initial: 1 });
					const bytes = new Uint8Array(memory.buffer);
					const view = new DataView(memory.buffer);
					const asked: string[] = [];
					// what wasm_fs_chain writes: the root, then each prefix up to a missing one, a
					// file or another mount; an unanswered prefix is not one the dcache can answer
					const kernel = {
						wasm_fs_chain(len: number) {
							const parts = new TextDecoder()
								.decode(bytes.subarray(FS_PATH, FS_PATH + len))
								.split('/')
								.filter(Boolean);
							const links = [root];
							for (let i = 1; i <= parts.length; i++) {
								const path = `/${parts.slice(0, i).join('/')}`;
								asked.push(path);
								const probe = probes[path];
								if (probe === undefined) break;
								if (probe === null) return -11;
								links.push(probe);
								if (
									(probe.mode & 0o170000) !== 0o040000 ||
									probe.mount !== root.mount
								)
									break;
							}
							links.forEach((link, i) => {
								view.setUint32(FS_CHAIN + i * 12, link.mount, true);
								view.setUint32(FS_CHAIN + i * 12 + 4, link.ino, true);
								view.setUint32(FS_CHAIN + i * 12 + 8, link.mode, true);
							});
							return links.length;
						}
					};
					const host = {
						stats: { statxChains: 0 },
						fsBlockAt: 0,
						memory,
						viewsOf: () => ({ bytes, view }),
						exp: () => kernel
					};
					const walk = (Machine.prototype as any).statxChain as Function;
					const path = new TextEncoder().encode(name);
					return { inos: walk.call(host, null, { path, flags }, result), asked };
				};
				const tree = {
					'/usr': entry(3),
					'/usr/lib': entry(4),
					'/usr/lib/x': entry(5, FILE),
					'/usr/link': entry(6, LINK),
					'/usr/file': entry(7, FILE)
				};

				it('is the root and each prefix of the path', async () => {
					expect(await chain('/usr/lib/x', 0, tree)).toEqual({
						inos: [2, 3, 4, 5],
						asked: ['/usr', '/usr/lib', '/usr/lib/x']
					});
					expect((await chain('/', 0, tree)).inos).toEqual([2]);
					expect((await chain('//usr//lib/', 0, tree)).inos).toEqual([2, 3, 4]);
				});

				it('ends at the last prefix that exists for a missing path', async () => {
					expect((await chain('/usr/lib/none', -2, tree)).inos).toEqual([2, 3, 4]);
					expect((await chain('/usr/none/deeper', -2, tree)).inos).toEqual([2, 3]);
					// the kernel said missing and every prefix is there: not an answer to hold
					expect((await chain('/usr/lib/x', -2, tree)).inos).toBeNull();
					// and the kernel found it where a prefix is missing
					expect((await chain('/usr/none', 0, tree)).inos).toBeNull();
				});

				it('ends at a file that has more path after it, or a slash', async () => {
					expect((await chain('/usr/file/x', -20, tree)).inos).toEqual([2, 3, 7]);
					expect((await chain('/usr/file/', -20, tree)).inos).toEqual([2, 3, 7]);
					expect((await chain('/usr/file/x', 0, tree)).inos).toBeNull();
				});

				it('gives up on a dot, a dotdot or a symlink it would follow', async () => {
					expect((await chain('/usr/../usr/lib', 0, tree)).inos).toBeNull();
					expect((await chain('/usr/./lib', 0, tree)).inos).toBeNull();
					expect((await chain('/usr/link/x', 0, tree)).inos).toBeNull();
					expect((await chain('/usr/link', 0, tree, 0)).inos).toBeNull();
					expect((await chain('/usr/link/', 0, tree)).inos).toBeNull();
					// a final symlink asked about itself is an inode like another
					expect((await chain('/usr/link', 0, tree)).inos).toEqual([2, 3, 6]);
				});

				it('gives up on another mount, an unanswered prefix or too long a path', async () => {
					expect(
						(await chain('/usr/lib', 0, { ...tree, '/usr/lib': entry(4, DIR, 9) })).inos
					).toBeNull();
					expect(
						(await chain('/usr/lib', 0, { ...tree, '/usr/lib': null })).inos
					).toBeNull();
					const deep = (parts: number) => {
						const probes: Record<string, Probe> = {};
						let path = '';
						for (let i = 1; i <= parts; i++) probes[(path += `/d${i}`)] = entry(10 + i);
						return chain(path, 0, probes);
					};
					expect((await deep(STATX_GUARDS - 1)).inos).toHaveLength(STATX_GUARDS);
					expect((await deep(STATX_GUARDS)).inos).toBeNull();
				});
			});

			it('leaves a buffer outside the memory to the kernel instead of throwing', async () => {
				const { r, machine } = statxRig(true);
				await r.run(machine, () => r.output().includes('parent ok'));
				machine.type('t');
				await r.run(machine, () => r.output().includes('handled'));
				const me = [...(machine as any).runners.values()].find((x: any) => x.instance);
				const kernel = (machine as any).exp(me);
				const hit = new WebAssembly.Instance(RUNTIME.statx, {
					env: {
						user: machine.memory,
						table: (machine as any).fsCache.memory,
						machine: machine.memory
					},
					kernel: { block: kernel.wasm_fs_block, view: kernel.wasm_fs_view }
				}).exports.hit as (...args: number[]) => number;
				const ask = (buf: number) => hit(0, 0, 291, -100, 0x750, 0, 0x7ff, buf);
				const size = machine.memory.buffer.byteLength;
				expect(ask(0x3000)).toBe(0);
				expect(ask(size - 255)).toBe(MISS);
				expect(ask(0xffffff80)).toBe(MISS);
				expect(ask(size - 256)).toBe(0);
			});

			it('asks the kernel for a task whose view is not cacheable', async () => {
				const { r, machine, set } = statxRig(true);
				await r.run(machine, () => r.output().includes('parent ok'));
				set(0x85c, 0);
				machine.type('t');
				await r.run(machine, () => r.output().includes('handled'));
				expect(word(machine, 0x860)).toBe(3);
				expect(machine.stats).toMatchObject({ statxHits: 0, statxFills: 0 });
			});

			it('verifies every answer it would give against the kernel', async () => {
				const { r, machine, set } = statxRig('verify');
				await r.run(machine, () => r.output().includes('parent ok'));
				machine.type('t');
				await r.run(machine, () => r.output().includes('handled'));
				// the size changes with no generation step: a stale answer the kernel contradicts
				set(0x864, 9);
				machine.type('r');
				await r.run(machine, () => r.output().includes('user back'));
				expect(machine.stats.statxHits).toBe(0);
				expect(machine.stats.statxMismatches).toBe(1);
			});

			// the two imports of the direct form, driven by hand on a machine that has run
			const prepared = async () => {
				const { r, machine } = statxRig(true);
				await r.run(machine, () => r.output().includes('parent ok'));
				machine.type('t');
				await r.run(machine, () => r.output().includes('handled'));
				const me = [...(machine as any).runners.values()].find((x: any) => x.instance);
				const bytes = new Uint8Array(machine.memory.buffer);
				const view = new DataView(machine.memory.buffer);
				const put = (at: number, text: string) => {
					bytes.set(new TextEncoder().encode(`${text}\0`), at);
					return at;
				};
				// a regular file's answer, as the kernel builds one: the stx_mask bit 0 and mode at 28
				const answer = (mode = 0o100644) => {
					bytes.fill(0, 0x5000, 0x5100);
					bytes[0x5000] = 1;
					view.setUint16(0x5000 + 28, mode, true);
				};
				const ask = (path: number, result: number, mode?: number, flags = 0) => {
					answer(mode);
					const id = (machine as any).statxPrepare(me, [
						-100,
						path,
						flags,
						0x7ff,
						0x5000
					]);
					if (id >= 0) (machine as any).statxFinish(id, result);
					return id;
				};
				return { machine, put, ask, view };
			};

			it('keeps an answer it fills, and only one the table may hold', async () => {
				const { machine, put, ask } = await prepared();
				const before = machine.stats.statxFills;
				// a relative path has no query at all
				expect(ask(put(0x4000, 'toy/file'), 0)).toBe(-1);
				// the kernel's EFAULT, a path over the longest slot, a socket and a device are not kept
				expect(ask(put(0x4000, '/toy/file'), -14)).toBeGreaterThan(0);
				expect(ask(put(0x4000, `/${'p'.repeat(STATX_PATH_MAX)}`), 0)).toBeGreaterThan(0);
				expect(ask(put(0x4000, '/toy/file'), 0, 0o140000)).toBeGreaterThan(0);
				expect(ask(put(0x4000, '/toy/file'), 0, 0o060000)).toBeGreaterThan(0);
				expect(machine.stats.statxFills).toBe(before);
				// a regular file's is
				expect(ask(put(0x4000, '/toy/file'), 0)).toBeGreaterThan(0);
				expect(machine.stats.statxFills).toBe(before + 1);
			});

			it('drops an answer when the generation moved while the kernel was asked', async () => {
				const { machine, put, view } = await prepared();
				const host = machine as any;
				const me = [...host.runners.values()].find((x: any) => x.instance);
				put(0x4000, '/toy/file');
				new Uint8Array(machine.memory.buffer)[0x5000] = 1;
				view.setUint16(0x5000 + 28, 0o100644, true);
				const before = machine.stats.statxFills;
				const id = host.statxPrepare(me, [-100, 0x4000, 0, 0x7ff, 0x5000]);
				view.setUint32(BLOCK, view.getUint32(BLOCK, true) + 1, true);
				host.statxFinish(id, 0);
				expect(machine.stats.statxFills).toBe(before);
				// asked again at the new generation it is kept
				const again = host.statxPrepare(me, [-100, 0x4000, 0, 0x7ff, 0x5000]);
				host.statxFinish(again, 0);
				expect(machine.stats.statxFills).toBe(before + 1);
			});

			it('ignores a result whose query was dropped, and one it never gave out', async () => {
				const { machine } = await prepared();
				const host = machine as any;
				const before = machine.stats.statxFills;
				host.statxFinish(0x3fffffff, 0);
				host.statxFinish(5, 0);
				expect(machine.stats.statxFills).toBe(before);
				expect(host.statxPending.filter(Boolean)).toHaveLength(0);
			});

			it('lets the pool lap an abandoned query without mistaking it for a later one', async () => {
				const { machine, put } = await prepared();
				const host = machine as any;
				const me = [...host.runners.values()].find((x: any) => x.instance);
				put(0x4000, '/toy/file');
				const first = host.statxPrepare(me, [-100, 0x4000, 0, 0x7ff, 0x5000]);
				// a task killed in the kernel never finishes; 64 more queries reach its slot again
				let last = first;
				for (let i = 0; i < 64; i++)
					last = host.statxPrepare(me, [-100, 0x4000, 0, 0x7ff, 0x5000]);
				expect(last & 63).toBe(first & 63);
				const before = machine.stats.statxFills;
				host.statxFinish(first, 0);
				expect(machine.stats.statxFills).toBe(before);
				expect(host.statxPending[first & 63]?.id).toBe(last);
			});
		});

		it('refuses a direct fill beside asyncify or without the cache', () => {
			expect(
				() =>
					new Machine({
						...rig({ syscallCache: true, directFill: true, asyncify: true })
							.machineOptions
					})
			).toThrow(/directFill cannot be combined with asyncify/);
			expect(() => new Machine(rig({ directFill: true }).machineOptions)).toThrow(
				/directFill needs syscallCache/
			);
			expect(
				() => new Machine(rig({ syscallCache: true, directFill: true }).machineOptions)
			).not.toThrow();
		});

		describe("a fork child's own memory", () => {
			const childRig = () => {
				const machine = new Machine(rig().machineOptions);
				const child = new WebAssembly.Memory({ initial: 2, maximum: 64, shared: true });
				// the toy kernel's current mm is 1
				(machine as any).privateMemories.set(1, child);
				const runner = { instance: { exports: { wasm_current_mm: () => 1 } } };
				const imports = (machine as any).rawImports(() => runner);
				return {
					machine,
					child: new Uint8Array(child.buffer),
					kernel: new Uint8Array(machine.memory.buffer),
					copy: imports.wasm_user_copy as (
						k: number,
						u: number,
						n: number,
						m: number
					) => number,
					atomic: imports.wasm_user_atomic as (...a: number[]) => number,
					string: imports.wasm_user_string as (
						k: number,
						u: number,
						count: number,
						mode: number
					) => number
				};
			};

			it('copies to and from the kernel through the host and counts the crossings', () => {
				const { machine, child, kernel, copy } = childRig();
				kernel.set([1, 2, 3, 4, 5], 0x1000);
				expect(copy(0x1000, 0x200, 5, 1)).toBe(0);
				expect(child.subarray(0x200, 0x205)).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
				expect(kernel[0x200]).toBe(0);
				expect(copy(0x2000, 0x200, 5, 0)).toBe(0);
				expect(kernel.subarray(0x2000, 0x2005)).toEqual(new Uint8Array([1, 2, 3, 4, 5]));
				expect(copy(0, 0x200, 3, 2)).toBe(0);
				expect(child.subarray(0x200, 0x205)).toEqual(new Uint8Array([0, 0, 0, 4, 5]));
				expect(machine.stats).toMatchObject({ userCopies: 3, userCopyBytes: 13 });
			});

			it('reports the bytes it could not reach for a span past the child memory', () => {
				const { child, copy } = childRig();
				const size = child.length;
				for (const mode of [0, 1, 2]) {
					expect(copy(0x1000, size - 4, 8, mode)).toBe(8);
					expect(copy(0x1000, 0xfffffffc, 8, mode)).toBe(8);
				}
				expect(child.subarray(size - 4).every((b) => b === 0)).toBe(true);
			});

			it('reads a string in one crossing, as strncpy_from_user and strnlen_user do', () => {
				const { machine, child, kernel, string } = childRig();
				const put = (at: number, text: string) =>
					child.set(
						Array.from(text, (c) => c.charCodeAt(0)),
						at
					);
				put(0x201, 'hello\0world');
				kernel.fill(0xaa, 0x1000, 0x1010);
				expect(string(0x1000, 0x201, 16, 0)).toBe(5);
				expect(kernel.subarray(0x1000, 0x1007)).toEqual(
					new Uint8Array([104, 101, 108, 108, 111, 0, 0xaa])
				);
				expect(string(0, 0x201, 16, 1)).toBe(6);
				// no NUL within count: count (strnlen_user: count + 1), and only count bytes copied
				put(0x300, 'abcdefgh');
				kernel.fill(0xaa, 0x1100, 0x1110);
				expect(string(0x1100, 0x300, 4, 0)).toBe(4);
				expect(kernel.subarray(0x1100, 0x1105)).toEqual(
					new Uint8Array([97, 98, 99, 100, 0xaa])
				);
				expect(string(0, 0x300, 4, 1)).toBe(5);
				// the NUL is the last byte counted
				put(0x400, 'abc\0');
				expect(string(0x1200, 0x400, 4, 0)).toBe(3);
				expect(string(0, 0x400, 4, 1)).toBe(4);
				expect(string(0, 0x400, 3, 1)).toBe(4);
				expect(machine.stats).toMatchObject({ userStrings: 7, userStringBytes: 6 + 4 + 4 });
			});

			it('fails a string that runs out of the child memory as Linux does', () => {
				const { child, string } = childRig();
				const size = child.length;
				child.fill(120, size - 16);
				// -EFAULT from strncpy_from_user, 0 from strnlen_user, the NUL at the very end is read
				expect(string(0x1000, size - 16, 64, 0)).toBe(-14);
				expect(string(0, size - 16, 64, 1)).toBe(0);
				expect(string(0x1000, size, 8, 0)).toBe(-14);
				expect(string(0, size, 8, 1)).toBe(0);
				expect(string(0x1000, 0xfffffff0, 8, 0)).toBe(-14);
				// count reached exactly at the end is not a fault
				expect(string(0x1000, size - 16, 16, 0)).toBe(16);
				expect(string(0, size - 16, 16, 1)).toBe(17);
				child[size - 1] = 0;
				expect(string(0x1000, size - 16, 64, 0)).toBe(15);
				expect(string(0, size - 16, 64, 1)).toBe(16);
			});

			it('refuses a futex word outside the child memory or unaligned with EFAULT', () => {
				const { child, atomic } = childRig();
				const at = (uaddr: number) => atomic(1, uaddr, 5, 0, 0x1000);
				expect(at(0x100)).toBe(0);
				expect(new Int32Array(child.buffer)[0x40]).toBe(5);
				expect(at(child.length)).toBe(-14);
				expect(at(child.length - 2)).toBe(-14);
				expect(at(0x101)).toBe(-14);
			});
		});

		describe("a fork child's pooled instance and memory", () => {
			const empty = [0, 0x61, 0x73, 0x6d, 1, 0, 0, 0];
			// a custom section `gmux.data` with a four-byte word, as a program that names the data it needs
			const withData = [...empty, 0, 14, 9, ...Buffer.from('gmux.data'), 0x20, 0, 0, 0];
			const poolRig = (bytes = empty, options: Record<string, unknown> = {}) => {
				const machine = new Machine({ ...rig().machineOptions, ...options });
				const inner = machine as any;
				inner.shared = {};
				const module = new WebAssembly.Module(new Uint8Array(bytes));
				const loader = { libs: [] as unknown[], slots: [] as unknown[] };
				inner.dls.set(0x2000, loader);
				const memory = () =>
					new WebAssembly.Memory({ initial: 2, maximum: 64, shared: true });
				const pair = (mm: number, extra: Record<string, unknown> = {}) => ({
					module,
					memory: memory(),
					exports: {},
					stackPointer: new WebAssembly.Global({ value: 'i32', mutable: true }, 0),
					loader,
					dl: {},
					dataStart: 0x2000,
					tableStart: 8,
					fp: null,
					unwinding: null,
					asyncState: null,
					mm,
					started: true,
					ended: false,
					gone: false,
					...extra
				});
				const user = { module, hash: 'x', dataStart: 0x2000, tableStart: 8 };
				const runner = { instance: { exports: { wasm_current_mm: () => 1 } }, user };
				const imports = inner.rawImports(() => runner);
				const fork = (top = 0) => ({
					parent: runner,
					top,
					sp: 0,
					entry: 'start',
					globals: []
				});
				return { machine, inner, module, loader, pair, runner, imports, fork, memory };
			};
			const zeroed = (memory: WebAssembly.Memory, from: number, to: number) =>
				new Uint8Array(memory.buffer).subarray(from, to).every((b) => b === 0);

			it.each(['its program ends first', 'its mm is forgotten first'])(
				'keeps a pair once its program is over and its mm forgotten, when %s, with the mapped spans noted stale',
				(order) => {
					const { machine, inner, pair, imports } = poolRig();
					const p = pair(5);
					new Uint8Array(p.memory.buffer).fill(0xaa, 0x100, 0x300);
					inner.memSpans.set(p.memory, [0x100, 0x200, 0x200, 0x300]);
					inner.forkBundles.set(5, p);
					const ended = () => inner.forkEnded({}, p);
					const forgotten = () => imports.wasm_user_forget(5);
					const [first, second] = order.includes('program')
						? [ended, forgotten]
						: [forgotten, ended];
					first();
					expect(inner.forkPool.get(p.module) ?? []).toEqual([]);
					expect(inner.memStale.get(p.memory)).toBeUndefined();
					second();
					expect(inner.forkPool.get(p.module)).toEqual([p]);
					expect(inner.memStale.get(p.memory)).toEqual([0x100, 0x300]);
					expect(inner.memSpans.has(p.memory)).toBe(false);
					expect(inner.forkBundles.size).toBe(0);
					expect(machine.stats.forkRecycleReturns).toBe(1);
				}
			);

			it('zeroes only the stale spans its next fork does not copy over, before the child runs', () => {
				const { machine, inner, pair, fork, imports } = poolRig();
				const p = pair(5, { ended: true, gone: true });
				const bytes = new Uint8Array(p.memory.buffer);
				bytes.fill(0xaa, 0x100, 0x300);
				bytes.fill(0xbb, 0x1000, 0x1100);
				bytes.fill(0xcc, 0x2000, 0x2100);
				inner.memSpans.set(p.memory, [0x100, 0x300, 0x1000, 0x1100, 0x2000, 0x2100]);
				inner.forkSettle(p);
				expect(zeroed(p.memory, 0x100, 0x300)).toBe(false);
				expect(inner.memStale.get(p.memory)).toEqual([
					0x100, 0x300, 0x1000, 0x1100, 0x2000, 0x2100
				]);
				// the fork copies 0x100 to 0x200 over its first span and nothing over the others
				new Uint8Array(machine.memory.buffer).fill(0x5a, 0x100, 0x200);
				const f = fork();
				inner.pendingFork = f;
				imports.wasm_user_mapped(7, 0x100, 0x200);
				inner.pendingFork = null;
				expect(inner.privateMemories.get(7)).toBe(p.memory);
				expect(inner.memStale.get(p.memory)).toEqual([
					0x200, 0x300, 0x1000, 0x1100, 0x2000, 0x2100
				]);
				expect(machine.stats.forkMappedBytes).toBe(0x100);
				inner.forkScrub(p.memory);
				expect(machine.stats.forkScrubbedBytes).toBe(0x300);
				expect(inner.memStale.has(p.memory)).toBe(false);
				const after = new Uint8Array(p.memory.buffer);
				expect(after.subarray(0x100, 0x200).every((b) => b === 0x5a)).toBe(true);
				// nothing of the last child's is left anywhere else
				expect(after.every((b, i) => (i >= 0x100 && i < 0x200) || b === 0)).toBe(true);
			});

			it('zeroes the stale spans when the child starts, whether or not the pair still fits', async () => {
				const { inner, pair, fork, runner } = poolRig();
				const p = pair(5);
				new Uint8Array(p.memory.buffer).fill(0xaa, 0x100, 0x200);
				inner.memStale.set(p.memory, [0x100, 0x200]);
				inner.dls.set(0x2000, { libs: [], slots: [] });
				const child = { ...runner, forkOf: { ...fork(), pooled: p } };
				// no kernel behind the child: it fails once past the scrub
				await expect(inner.forkChildStarts(child)).rejects.toThrow();
				expect(zeroed(p.memory, 0x100, 0x200)).toBe(true);
				expect(inner.memStale.has(p.memory)).toBe(false);
			});

			it('keeps the stale spans of a pair whose child never started until a later fork takes it', () => {
				const { inner, pair } = poolRig();
				const p = pair(5, { started: false, gone: true });
				new Uint8Array(p.memory.buffer).fill(0xaa, 0x100, 0x200);
				inner.memStale.set(p.memory, [0x100, 0x200]);
				new Uint8Array(p.memory.buffer).fill(0xbb, 0x180, 0x400);
				inner.memSpans.set(p.memory, [0x180, 0x400]);
				inner.forkSettle(p);
				expect(inner.memStale.get(p.memory)).toEqual([0x100, 0x400]);
				inner.forkScrub(p.memory);
				expect(zeroed(p.memory, 0, p.memory.buffer.byteLength)).toBe(true);
			});

			it('drops the oldest idle pairs past the byte cap, across programs, and keeps none under a cap of zero', () => {
				const page = 0x10000;
				const { machine, inner, pair } = poolRig(empty, { recyclePoolBytes: 5 * page });
				const other = new WebAssembly.Module(new Uint8Array(withData));
				const kept = [
					pair(1, { ended: true, gone: true }),
					pair(2, { ended: true, gone: true, module: other }),
					pair(3, { ended: true, gone: true })
				];
				kept.forEach((p, i) => {
					// each memory is two pages: two pairs fit in the cap, a third does not
					inner.forkSettle(p);
					expect(inner.forkPool.get(p.module)).toContain(p);
					expect(machine.stats.forkRecycleEvictions).toBe(i < 2 ? 0 : 1);
				});
				expect(inner.forkPool.get(kept[1]!.module)).toEqual([kept[1]]);
				expect(inner.forkPool.get(kept[0]!.module)).toEqual([kept[2]]);
				expect(machine.stats.forkRecycleEvictions).toBe(1);
				const none = poolRig(empty, { recyclePoolBytes: 0 });
				none.inner.forkSettle(none.pair(1, { ended: true, gone: true }));
				expect(none.inner.forkPool.get(none.module)).toEqual([]);
				expect(none.machine.stats.forkRecycleEvictions).toBe(1);
			});

			it('keeps a pair whose child never started, once its mm is forgotten', () => {
				const { inner, pair, imports } = poolRig();
				const p = pair(5, { started: false });
				inner.forkBundles.set(5, p);
				imports.wasm_user_forget(5);
				expect(inner.forkPool.get(p.module)).toEqual([p]);
			});

			const spoiled: [string, (p: any, loader: any) => unknown, Record<string, unknown>][] = [
				['an unwind under way', (p) => (p.unwinding = { value: 1 }), {}],
				['an asyncify state', (p) => (p.asyncState = () => 2), {}],
				['a parked program', () => {}, { resume: () => {} }],
				['a checkpoint holding it', () => {}, { checkpointed: true }],
				['a loaded library', (_p, loader) => loader.libs.push({}), {}]
			];
			it.each(spoiled)('never keeps a pair left with %s', (_name, spoil, runner) => {
				const { machine, inner, loader, pair, imports } = poolRig();
				const p = pair(5);
				spoil(p, loader);
				inner.forkBundles.set(5, p);
				inner.forkEnded(runner, p);
				imports.wasm_user_forget(5);
				expect(inner.forkPool.get(p.module) ?? []).toEqual([]);
				expect(machine.stats.forkRecycleReturns).toBe(0);
			});

			it('keeps two pairs of a program at most, the newest, and drops one made for a loader the process no longer has', () => {
				const { machine, inner, loader, pair } = poolRig();
				const kept = [1, 2, 3].map((mm) => pair(mm, { ended: true, gone: true }));
				for (const p of kept) inner.forkSettle(p);
				expect(inner.forkPool.get(kept[0]!.module)).toEqual(kept.slice(1, 3));
				expect(machine.stats.forkRecycleReturns).toBe(3);
				const other = { libs: [], slots: [] };
				inner.dls.set(0x2000, other);
				const fresh = pair(4, { loader: other, ended: true, gone: true });
				inner.forkSettle(fresh);
				expect(inner.forkPool.get(fresh.module)).toEqual([fresh]);
				expect(loader).not.toBe(other);
			});

			it('hands a pair to a fork of the same program, data start and table start with the same loader, and to no other', () => {
				const { inner, pair, runner, fork } = poolRig();
				const p = pair(0);
				inner.forkPool.set(p.module, [p]);
				const of = (user: Record<string, unknown>) => ({
					...fork(),
					parent: { ...runner, user: { ...runner.user, ...user } }
				});
				expect(inner.takeForkPooled(of({ tableStart: 9 }), 7)).toBeUndefined();
				expect(inner.takeForkPooled(of({ dataStart: 0x3000 }), 7)).toBeUndefined();
				inner.dls.set(0x2000, { libs: [], slots: [] });
				expect(inner.takeForkPooled(of({}), 7)).toBeUndefined();
				inner.dls.set(0x2000, p.loader);
				p.loader.libs.push({});
				expect(inner.takeForkPooled(of({}), 7)).toBeUndefined();
				p.loader.libs.length = 0;
				const f = of({});
				expect(inner.takeForkPooled(f, 7)).toBe(p);
				expect(p).toMatchObject({ mm: 7, started: false, ended: false, gone: false });
				expect(inner.forkBundles.get(7)).toBe(p);
				expect((f as any).pooled).toBe(p);
				expect(inner.forkPool.get(p.module)).toEqual([]);
			});

			it('gives a fork child the pooled memory for its mm and copies a mapping into it', () => {
				const { machine, inner, pair, fork, imports } = poolRig();
				const p = pair(0);
				inner.forkPool.set(p.module, [p]);
				new Uint8Array(machine.memory.buffer).fill(0x5a, 0x2000, 0x2040);
				const f = fork();
				inner.pendingFork = f;
				imports.wasm_user_mapped(2, 0x2000, 0x3000);
				inner.pendingFork = null;
				expect(inner.privateMemories.get(2)).toBe(p.memory);
				expect(inner.forkChildren.get(2)).toBe(f);
				expect(inner.memSpans.get(p.memory)).toEqual([0x2000, 0x3000]);
				expect(
					new Uint8Array(p.memory.buffer)
						.subarray(0x2000, 0x2040)
						.every((b) => b === 0x5a)
				).toBe(true);
				expect(machine.stats.forkRecycledStarts).toBe(0);
			});

			it("copies a fork parent's spill mapping only up to the frames it holds", () => {
				const { machine, inner, fork, imports } = poolRig();
				new Uint8Array(machine.memory.buffer).fill(0xaa, 0x1000, 0x3000);
				new Uint8Array(machine.memory.buffer).fill(0xbb, 0x4000, 0x5000);
				inner.forkSpills.set(1, 0x1000);
				inner.pendingFork = fork(0x1100);
				imports.wasm_user_mapped(2, 0x1000, 0x3000);
				imports.wasm_user_mapped(2, 0x4000, 0x5000);
				inner.pendingFork = null;
				const child = new Uint8Array(inner.privateMemories.get(2).buffer);
				expect(child.subarray(0x1000, 0x1100).every((b) => b === 0xaa)).toBe(true);
				expect(child.subarray(0x1100, 0x3000).every((b) => b === 0)).toBe(true);
				expect(child.subarray(0x4000, 0x5000).every((b) => b === 0xbb)).toBe(true);
				expect(machine.stats.forkMappedBytes).toBe(0x100 + 0x1000);
			});

			it('hands a fork child the spill mapping its frames spilled into, for the forks it makes', () => {
				const { inner, runner, fork } = poolRig();
				const child = {
					instance: { exports: { wasm_current_mm: () => 2 } },
					user: runner.user
				};
				inner.forkChildren.set(2, { ...fork(0x1100), spill: 0x1000 });
				expect(inner.adoptForkChild(child)).toBe(true);
				expect(inner.forkSpills.get(2)).toBe(0x1000);
				// a parent that never spilled leaves the child to map its own
				const other = {
					instance: { exports: { wasm_current_mm: () => 3 } },
					user: runner.user
				};
				inner.forkChildren.set(3, fork(0x1100));
				expect(inner.adoptForkChild(other)).toBe(true);
				expect(inner.forkSpills.has(3)).toBe(false);
			});

			it('keeps the loader of an image that loaded nothing across an exec at its data start, and drops any other', () => {
				const { machine, inner } = poolRig();
				const loader = new DlProcess(machine.memory, new Map(), () => '', 0x2000);
				loader.exe = { hash: 'old' };
				inner.dls.set(0x2000, loader);
				inner.freshDl(0x2000, machine.memory);
				expect(inner.dls.get(0x2000)).toBe(loader);
				expect(loader.exe).toBeNull();
				// another memory, a refused library, or a loaded one: a new loader at the next program
				inner.freshDl(
					0x2000,
					new WebAssembly.Memory({ initial: 1, maximum: 2, shared: true })
				);
				expect(inner.dls.has(0x2000)).toBe(false);
				loader.fail('no');
				inner.dls.set(0x2000, loader);
				inner.freshDl(0x2000, machine.memory);
				expect(inner.dls.has(0x2000)).toBe(false);
			});

			it('makes a pair for a build whose start function leaves the parent data alone, and for no other', () => {
				const make = (clobber: boolean) => {
					const rigged = poolRig(withData);
					const { inner, module, memory, pair } = rigged;
					const mem = memory();
					const child = { ...rigged.runner, user: rigged.runner.user };
					inner.privateMemories.set(1, mem);
					const before = inner.forkProbe(child);
					expect(before).toHaveLength(0x20);
					if (clobber) new Uint8Array(mem.buffer)[0x2004] = 9;
					const made = {
						ux: { gmux_ckpt: {}, gmux_fp: {}, gmux_unwinding: {} },
						global: pair(0).stackPointer,
						dl: {}
					};
					inner.forkKeep(child, made, before);
					return { inner, child, module };
				};
				const kept = make(false);
				expect(kept.inner.forkChecked.get(kept.module)).toBe(true);
				expect(kept.child.forkProgram).toMatchObject({
					module: kept.module,
					mm: 1,
					started: true
				});
				expect(kept.inner.forkBundles.get(1)).toBe(kept.child.forkProgram);
				const clobbered = make(true);
				expect(clobbered.inner.forkChecked.get(clobbered.module)).toBe(false);
				expect(clobbered.child.forkProgram).toBeUndefined();
				// no data note, nothing to compare: never kept
				const bare = poolRig();
				const child = { ...bare.runner };
				bare.inner.privateMemories.set(1, bare.memory());
				expect(bare.inner.forkProbe(child)).toBeNull();
				bare.inner.forkKeep(
					child,
					{ ux: { gmux_ckpt: {} }, global: bare.pair(0).stackPointer, dl: {} },
					null
				);
				expect((child as any).forkProgram).toBeUndefined();
			});

			// a module that exports one mutable i32 global under each name
			const globalsModule = (...names: string[]) =>
				new WebAssembly.Module(
					new Uint8Array([
						...empty,
						6,
						1 + names.length * 5,
						names.length,
						...names.flatMap(() => [0x7f, 1, 0x41, 0, 0x0b]),
						7,
						1 + names.reduce((n, k) => n + k.length + 3, 0),
						names.length,
						...names.flatMap((k, i) => [k.length, ...Buffer.from(k), 3, i])
					])
				);

			it('names the exported globals of a module once, for every instance of it', () => {
				const { inner } = poolRig();
				const a = globalsModule('gmux_g1', 'other', 'gmux_g22');
				const b = globalsModule('gmux_g3');
				const ins = (module: WebAssembly.Module) =>
					new WebAssembly.Instance(module).exports as Record<string, any>;
				const [one, two, three] = [ins(a), ins(a), ins(b)];
				const same = (list: unknown[], want: unknown[]) =>
					list.length === want.length && list.every((g, i) => g === want[i]);
				expect(same(inner.globalList(a, one), [one.gmux_g1, one.gmux_g22])).toBe(true);
				expect(inner.globalList(a, one)).toBe(inner.globalList(a, one));
				expect(same(inner.globalList(a, two), [two.gmux_g1, two.gmux_g22])).toBe(true);
				expect(same(inner.globalList(b, three), [three.gmux_g3])).toBe(true);
			});

			it('lists the globals themselves once, in name order, and sets a child by index', async () => {
				const { inner, loader, pair, fork, runner } = poolRig();
				const global = (value: number) =>
					new WebAssembly.Global({ value: 'i32', mutable: true }, value);
				const module = globalsModule('gmux_g1', 'gmux_g22');
				const exports = new WebAssembly.Instance(module).exports as Record<string, any>;
				const list = inner.globalList(module, exports);
				expect(list).toEqual([exports.gmux_g1, exports.gmux_g22]);
				expect(inner.globalList(module, exports)).toBe(list);
				const ux = {
					gmux_g1: global(0),
					gmux_g22: global(0),
					gmux_fp: global(0),
					gmux_unwinding: global(1)
				};
				const p = pair(5, { exports: ux });
				inner.dls.set(0x2000, loader);
				const child = {
					...runner,
					user: { module },
					forkOf: { ...fork(0x1234), globals: [11, 22], pooled: p }
				};
				// no kernel behind the child: it fails once past the setup
				await expect(inner.forkChildStarts(child)).rejects.toThrow();
				expect(ux.gmux_g1.value).toBe(11);
				expect(ux.gmux_g22.value).toBe(22);
				expect(ux.gmux_fp.value).toBe(0x1234);
				expect(ux.gmux_unwinding.value).toBe(0);
			});

			it('keeps as many idle pairs as the most children alive at once over the last 32 forks, up to the seam', () => {
				const { inner, pair } = poolRig();
				inner.forkPairs = 4;
				const live = (n: number) => {
					inner.forkBundles.clear();
					for (let i = 1; i <= n; i++) inner.forkBundles.set(i, pair(i));
				};
				const forks = () => {
					for (let i = 0; i < 32; i++) inner.forkFollow();
				};
				expect(inner.forkWant).toBe(2);
				live(3);
				forks();
				expect(inner.forkWant).toBe(3);
				live(1);
				forks();
				expect(inner.forkWant).toBe(3);
				forks();
				expect(inner.forkWant).toBe(1);
				const kept = [1, 2, 3].map((mm) => pair(mm, { ended: true, gone: true }));
				for (const p of kept) inner.forkSettle(p);
				expect(inner.forkPool.get(kept[0]!.module)).toEqual([kept[2]]);
				inner.forkWant = 4;
				inner.forkPairs = 2;
				for (const p of kept) inner.forkSettle(p);
				expect(inner.forkPool.get(kept[0]!.module)).toEqual(kept.slice(1, 3));
			});

			it("copies a mapping past the child memory's end by growing it, and into the grown view", () => {
				const { machine, inner, fork, imports } = poolRig();
				new Uint8Array(machine.memory.buffer).fill(0x11, 0x1000, 0x1100);
				new Uint8Array(machine.memory.buffer).fill(0x22, 0x20000, 0x20100);
				inner.pendingFork = fork();
				imports.wasm_user_mapped(2, 0x1000, 0x1100);
				const mem = inner.privateMemories.get(2);
				expect(mem.buffer.byteLength).toBe(0x10000);
				imports.wasm_user_mapped(2, 0x20000, 0x20100);
				inner.pendingFork = null;
				expect(mem.buffer.byteLength).toBe(0x30000);
				const child = new Uint8Array(mem.buffer);
				expect(child.subarray(0x1000, 0x1100).every((b) => b === 0x11)).toBe(true);
				expect(child.subarray(0x20000, 0x20100).every((b) => b === 0x22)).toBe(true);
			});

			it('wants more idle pairs as soon as more children are alive', () => {
				const { inner, pair } = poolRig();
				for (const mm of [1, 2, 3, 4]) inner.forkBundles.set(mm, pair(mm));
				inner.forkFollow();
				expect(inner.forkWant).toBe(4);
				expect(inner.forkPairs).toBe(3);
			});

			it('zeroes a stale span that ends past the memory as far as the memory goes', () => {
				const { inner, pair } = poolRig();
				const p = pair(5);
				const size = p.memory.buffer.byteLength;
				new Uint8Array(p.memory.buffer).fill(0xaa, size - 0x100, size);
				inner.memStale.set(p.memory, [size - 0x100, size + 0x4000]);
				inner.forkScrub(p.memory);
				expect(zeroed(p.memory, size - 0x100, size)).toBe(true);
			});
		});

		it('routes each syscall by the route global', () => {
			const seen: string[] = [];
			const route = new WebAssembly.Global({ value: 'i32', mutable: true }, ROUTE_WATCH);
			const k: Record<string, unknown> = {};
			const h: Record<string, unknown> = {};
			for (let n = 0; n <= 6; n++) {
				k[n] = (_sp: number, _tls: number, nr: number) => (seen.push(`k${nr}`), 0);
				h[n] = (_sp: number, _tls: number, nr: number) => (seen.push(`h${nr}`), 0);
			}
			const router = (cache: boolean | 2, answer: number) =>
				new WebAssembly.Instance(RUNTIME.route, {
					k: k as WebAssembly.ModuleImports,
					h: h as WebAssembly.ModuleImports,
					c: {
						5: (_sp: number, _tls: number, nr: number) => (seen.push(`c${nr}`), answer)
					},
					q: { 5: (_sp: number, _tls: number, nr: number) => (seen.push(`q${nr}`), 9) },
					f: { 5: (id: number) => void seen.push(`f${id}`) },
					env: {
						memory: new WebAssembly.Memory({ initial: 1, maximum: 1, shared: true }),
						route,
						cache: new WebAssembly.Global(
							{ value: 'i32', mutable: true },
							cache === 2 ? 2 : cache ? 1 : 0
						)
					}
				}).exports as Record<string, (...a: number[]) => number>;
			let s = router(false, MISS);
			const calls = () => {
				s.s0!(0, 0, 81);
				s.s1!(0, 0, 82, 3);
				s.s3!(0, 0, 64, 5, 0, 1);
				s.s4!(0, 0, 56, -100, 0, 1, 0);
				s.s4!(0, 0, 56, -100, 0, 0o4010001, 0);
				s.s3!(0, 0, 63, 5, 0, 1);
				s.s5!(0, 0, 291, -100, 0, 0, 0, 0);
			};
			calls();
			route.value = ROUTE_WRITES;
			calls();
			route.value = ROUTE_KERNEL;
			calls();
			route.value = ROUTE_HOOK;
			calls();
			expect(seen).toEqual([
				...['h81', 'h82', 'k64', 'k56', 'h56', 'k63', 'k291'],
				...['h81', 'h82', 'h64', 'k56', 'h56', 'k63', 'k291'],
				...['k81', 'k82', 'k64', 'k56', 'k56', 'k63', 'k291'],
				...['h81', 'h82', 'h64', 'h56', 'h56', 'h63', 'h291']
			]);
			// with the cache: a miss fills through the hook, a hit answers alone
			seen.length = 0;
			route.value = ROUTE_WATCH;
			s = router(true, MISS);
			expect(s.s5!(0, 0, 291, -100, 0, 0, 0, 0)).toBe(0);
			s = router(true, -2);
			expect(s.s5!(0, 0, 291, -100, 0, 0, 0, 0)).toBe(-2);
			route.value = ROUTE_KERNEL;
			s.s5!(0, 0, 291, -100, 0, 0, 0, 0);
			route.value = ROUTE_HOOK;
			s.s5!(0, 0, 291, -100, 0, 0, 0, 0);
			expect(seen).toEqual(['c291', 'h291', 'c291', 'k291', 'h291']);
			// the direct form: a miss is asked about, answered by the kernel, then filled; a hit answers alone
			seen.length = 0;
			route.value = ROUTE_WATCH;
			s = router(2, MISS);
			expect(s.s5!(0, 0, 291, -100, 0, 0, 0, 0)).toBe(0);
			s = router(2, -2);
			expect(s.s5!(0, 0, 291, -100, 0, 0, 0, 0)).toBe(-2);
			route.value = ROUTE_HOOK;
			s.s5!(0, 0, 291, -100, 0, 0, 0, 0);
			expect(seen).toEqual(['c291', 'q291', 'k291', 'f9', 'c291', 'h291']);
		});

		it('reports the earliest Linux deadline an idle task waits for, on the kernel clock', async () => {
			const r = rig();
			const machine = new Machine(r.machineOptions);
			expect(machine.deadline).toBeNull();
			await r.run(machine, () => r.output().includes('parent ok'));
			// init idles on a 1 ms deadline
			expect(machine.deadline! - machine.clockNs).toBeLessThanOrEqual(1_000_000n);
			expect(machine.deadline).not.toBeNull();
		});
	});

	describe('the stream relay', () => {
		/** the toy kernel with its interrupt cpu up and a program listening on port 80 */
		async function listening() {
			const r = rig({ asyncify: true, sharedKernel: true });
			const machine = new Machine(r.machineOptions);
			await r.run(machine, () => r.output().includes('parent ok'));
			machine.type('k');
			await r.run(machine, () => r.output().includes('echo:k'));
			expect(machine.listening(80)).toBe(false);
			expect(() => machine.ingress(80)).toThrow('nothing listens on port 80');
			machine.type('l');
			await r.run(machine, () => r.output().includes('echo:l'));
			const drive = async <T>(work: Promise<T>) => {
				let done = false;
				const result = work.finally(() => (done = true));
				await r.run(machine, () => done);
				return result;
			};
			return { r, machine, drive };
		}

		it('carries bytes both ways to a listening program and empties its table at the close', async () => {
			const { machine, drive } = await listening();
			expect(machine.listening(80)).toBe(true);
			const stream = machine.ingress(80);
			const reader = stream.readable.getReader();
			const echoed = await drive(
				(async () => {
					await stream.write('hello');
					return new TextDecoder().decode((await reader.read()).value);
				})()
			);
			expect(echoed).toBe('hello');
			expect(machine.openStreams).toBe(1);
			stream.end();
			expect((await drive(reader.read())).done).toBe(true);
			expect(machine.openStreams).toBe(0);
			expect(machine.stats).toMatchObject({
				netOpens: 1,
				netBytesIn: 5,
				netBytesOut: 5,
				netSends: 1
			});
			expect(machine.stats.netEvents).toBe(3);
		});

		it('refuses a checkpoint while a request is in flight on a stream and takes it once the stream is gone', async () => {
			const { r, machine, drive } = await listening();
			const stream = machine.ingress(80);
			await expect(machine.checkpoint()).rejects.toThrow(
				`a request is in flight on stream ${stream.id}`
			);
			stream.abort();
			await drive(new Promise((resolve) => setTimeout(resolve, 0)));
			expect(machine.openStreams).toBe(0);
			const snapshot = await machine.checkpoint();
			expect(snapshot.ports).toEqual([80]);
			expect(snapshot).not.toHaveProperty('streams');
			expect(snapshot).not.toHaveProperty('streamNext');
			const restored = await Machine.restore(r.machineOptions, snapshot);
			expect(restored.listening(80)).toBe(true);
			expect(restored.listening(81)).toBe(false);
			expect(restored.restoredStreams).toEqual([]);
		});

		it('saves a stream its owner parked between two requests, and the restored machine serves the next one on it', async () => {
			const { r, machine, drive } = await listening();
			const stream = machine.ingress(80);
			const reader = stream.readable.getReader();
			const echo = async (
				text: string,
				on: typeof stream,
				from: typeof reader,
				to: Machine
			) => {
				let done = false;
				const work = (async () => {
					await on.write(text);
					return new TextDecoder().decode((await from.read()).value);
				})().finally(() => (done = true));
				await r.run(to, () => done);
				return work;
			};
			expect(await echo('first', stream, reader, machine)).toBe('first');
			stream.parked = true;
			const snapshot = await machine.checkpoint();
			expect(snapshot.streams).toEqual([{ id: stream.id, port: 80, borrows: false }]);
			expect(snapshot.streamNext).toBe(stream.id + 1);
			const restored = await Machine.restore(r.machineOptions, snapshot);
			// the table, the parked flag and the open count agree
			expect(restored.restoredStreams).toHaveLength(1);
			const again = restored.restoredStreams[0]!;
			expect(again).toMatchObject({ id: stream.id, parked: true, closed: false });
			expect(restored.openStreams).toBe(1);
			const opens = restored.stats.netOpens;
			again.parked = false;
			const second = again.readable.getReader();
			expect(await echo('second', again, second, restored)).toBe('second');
			// the same stream, the same connection in the guest: no new open event
			expect(restored.stats.netOpens).toBe(opens);
			expect(restored.openStreams).toBe(1);
			expect(restored.ingress(80).id).toBe(stream.id + 1);
		});

		it('wakes the relay for buffers a reader gave back, so a checkpoint takes them first and is not refused', async () => {
			const { r, machine, drive } = await listening();
			const stream = machine.ingress(80);
			const reader = stream.readable.getReader();
			await drive(
				(async () => {
					await stream.write('x');
					await reader.read();
				})()
			);
			stream.parked = true;
			// given back with no wake, as a borrowing reader does when its body ends
			const net = (
				machine as unknown as {
					net: { reclaim(t: number[], now: boolean): void; owes(): boolean };
				}
			).net;
			net.reclaim([], false);
			net.reclaim([4096], false);
			expect(net.owes()).toBe(true);
			const snapshot = await machine.checkpoint();
			expect(snapshot.streams).toEqual([{ id: stream.id, port: 80, borrows: false }]);
			expect(net.owes()).toBe(false);
			void r;
		});

		it('waits for a stream with a request in flight, even one the guest has answered', async () => {
			const { machine, drive } = await listening();
			const stream = machine.ingress(80);
			const reader = stream.readable.getReader();
			await drive(
				(async () => {
					await stream.write('x');
					await reader.read();
				})()
			);
			// answered, but nobody parked it: the owner may still be reading
			await expect(machine.checkpoint()).rejects.toThrow('in flight');
			stream.parked = true;
			await expect(machine.checkpoint()).resolves.toMatchObject({
				streams: [{ id: stream.id }]
			});
		});

		it('keeps a port that two programs listen on until both have stopped', () => {
			const net = new Ingress(netStats(), () => {});
			net.listen(80, true);
			net.listen(80, true);
			expect(net.listeners).toEqual([80, 80]);
			net.listen(80, false);
			expect(net.listening(80)).toBe(true);
			net.listen(80, false);
			net.listen(80, false);
			expect(net.listening(80)).toBe(false);
			net.restore([8080, 8080, 80]);
			expect(net.listeners.sort()).toEqual([80, 8080, 8080]);
		});

		describe('the host end', () => {
			const EVENT = 0x100;
			const BUF = 0x200;
			function rigNet() {
				const memory = new WebAssembly.Memory({ initial: 1 });
				const stats = netStats();
				const raised = { n: 0 };
				const net = new Ingress(stats, () => raised.n++);
				net.listen(80, true);
				const next = (cap = 64) => {
					const got = net.next(memory, EVENT, BUF, cap);
					const view = new DataView(memory.buffer);
					return {
						got,
						op: view.getUint32(EVENT, true),
						id: view.getUint32(EVENT + 4, true),
						arg: view.getUint32(EVENT + 8, true),
						bytes: new Uint8Array(
							memory.buffer,
							BUF,
							view.getUint32(EVENT + 8, true)
						).slice()
					};
				};
				return { net, stats, raised, next };
			}

			it('hands the kernel an open, then the bytes in pieces no bigger than it asked for, then the end', async () => {
				const { net, stats, raised, next } = rigNet();
				const stream = net.connect(80);
				expect(raised.n).toBe(1);
				expect(next()).toMatchObject({ op: 1, id: stream.id, arg: 80 });
				let taken = false;
				const wrote = stream.write(new Uint8Array(150).fill(7)).then(() => (taken = true));
				expect(next(64)).toMatchObject({ op: 2, arg: 64 });
				expect(next(64)).toMatchObject({ op: 2, arg: 64 });
				await Promise.resolve();
				expect(taken).toBe(false);
				expect(next(64)).toMatchObject({ op: 2, arg: 22 });
				await wrote;
				expect(next().got).toBe(0);
				stream.end();
				expect(next()).toMatchObject({ op: 3, id: stream.id });
				expect(stats.netBytesIn).toBe(150);
				expect(net.open).toBe(1);
				net.end(stream.id, 0);
				expect(net.open).toBe(0);
			});

			it('holds back a stream the kernel asks it to, and wakes the kernel when it is let go', () => {
				const { net, raised, next } = rigNet();
				const first = net.connect(80);
				const second = net.connect(80);
				next();
				next();
				first.write('aa').catch(() => {});
				second.write('bb').catch(() => {});
				net.end(first.id, 2);
				const before = raised.n;
				expect(next()).toMatchObject({ op: 2, id: second.id });
				expect(next().got).toBe(0);
				net.end(first.id, 3);
				expect(raised.n).toBe(before + 1);
				expect(next()).toMatchObject({ op: 2, id: first.id });
			});

			it('calls a stream quiet only while its owner has parked it and nothing waits either way', () => {
				const { net, next } = rigNet();
				expect(net.blocker()).toBeNull();
				expect(net.saved).toBeNull();
				const stream = net.connect(80);
				stream.parked = true;
				// the kernel has not been told of it yet
				expect(net.blocker()).toBe(`a request is in flight on stream ${stream.id}`);
				next();
				expect(net.blocker()).toBeNull();
				expect(net.owes()).toBe(false);
				expect(net.saved).toEqual({
					streams: [{ id: stream.id, port: 80, borrows: false }],
					next: stream.id + 1
				});
				stream.parked = false;
				expect(net.blocker()).toContain('in flight');
				stream.parked = true;
				stream.write('aa').catch(() => {});
				expect(net.blocker()).toContain('in flight');
				expect(net.owes()).toBe(true);
				next();
				expect(net.blocker()).toBeNull();
				// buffers the reader gave back are the kernel's to hear of before a checkpoint
				net.reclaim([4096, 8192], false);
				expect(net.blocker()).toBeNull();
				expect(net.owes()).toBe(true);
				expect(next()).toMatchObject({ op: 5, arg: 2 });
				expect(net.owes()).toBe(false);
				stream.end();
				expect(net.blocker()).toContain('in flight');
			});

			it('rebuilds a saved table as parked streams and numbers the next one after them', () => {
				const { net, next } = rigNet();
				const a = net.connect(80, true);
				const b = net.connect(80);
				next();
				next();
				a.parked = b.parked = true;
				const saved = net.saved!;
				const fresh = new Ingress(netStats(), () => {});
				const streams = fresh.restore([80], saved.streams, saved.next);
				expect(streams.map((s) => [s.id, s.parked, s.closed])).toEqual([
					[a.id, true, false],
					[b.id, true, false]
				]);
				expect(fresh.open).toBe(2);
				expect(fresh.blocker()).toBeNull();
				expect(fresh.saved).toEqual(saved);
				expect(fresh.connect(80).id).toBe(saved.next);
				// a snapshot with no streams starts the numbering over, as it always did
				fresh.restore([80]);
				expect(fresh.open).toBe(0);
				expect(fresh.connect(80).id).toBe(1);
			});

			it('takes what the reader has room for, then answers 0 and raises the interrupt once it reads', async () => {
				const { net, stats, raised } = rigNet();
				const stream = net.connect(80);
				expect(net.send(stream.id, new Uint8Array(READ_BUFFER + 10))).toBe(READ_BUFFER);
				expect(net.send(stream.id, new Uint8Array(10))).toBe(0);
				expect(stats.netBackpressure).toBe(2);
				expect(stats.netBytesOut).toBe(READ_BUFFER);
				const before = raised.n;
				const reader = stream.readable.getReader();
				expect((await reader.read()).value).toHaveLength(READ_BUFFER);
				expect(raised.n).toBe(before + 1);
				expect(net.send(stream.id, new Uint8Array(10))).toBe(10);
			});

			it('wakes the kernel from a poll for a starved stream whose reader has room though no pull said so', async () => {
				const { net, raised } = rigNet();
				const stream = net.connect(80) as unknown as {
					id: number;
					starved: boolean;
					readable: ReadableStream<Uint8Array>;
				};
				net.send(stream.id, new Uint8Array(READ_BUFFER + 10));
				const before = raised.n;
				net.poll();
				expect(raised.n).toBe(before);
				await stream.readable.getReader().read();
				expect(raised.n).toBe(before + 1);
				stream.starved = true;
				net.poll();
				expect(raised.n).toBe(before + 2);
				net.poll();
				expect(raised.n).toBe(before + 2);
			});

			it('delivers an abort once, rejects what was waiting, and answers a late send with closed', async () => {
				const { net, next } = rigNet();
				const stream = net.connect(80);
				next();
				const waiting = stream.write('late');
				stream.abort();
				await expect(waiting).rejects.toThrow('aborted');
				await expect(stream.write('more')).rejects.toThrow('closed');
				expect(next()).toMatchObject({ op: 4, id: stream.id });
				expect(net.open).toBe(0);
				expect(net.send(stream.id, new Uint8Array(1))).toBe(-1);
				expect(next().got).toBe(0);
			});

			it('never tells the kernel of a stream it aborted before the kernel saw it', () => {
				const { net, next } = rigNet();
				net.connect(80).abort();
				expect(net.open).toBe(0);
				expect(next().got).toBe(0);
			});

			it('errors the reader and the writes at a reset, and drops the stream', async () => {
				const { net, next } = rigNet();
				const stream = net.connect(80);
				next();
				const reader = stream.readable.getReader();
				const waiting = stream.write('x');
				net.end(stream.id, 1);
				await expect(waiting).rejects.toThrow('reset');
				await expect(reader.read()).rejects.toThrow('reset');
				expect(net.open).toBe(0);
			});

			it('keeps a stream whose guest ended until the host has ended too', async () => {
				const { net, next } = rigNet();
				const stream = net.connect(80);
				next();
				const reader = stream.readable.getReader();
				net.end(stream.id, 0);
				expect((await reader.read()).done).toBe(true);
				expect(net.open).toBe(1);
				stream.end();
				next();
				expect(net.open).toBe(0);
			});
		});

		describe('lent buffers', () => {
			const EVENT = 0x100;
			const DATA = 0x200;
			const SIZE = 8192;
			const COPIED = 0x4000_0000;
			const RECLAIM = 5;
			const at = (i: number) => 0x4000 + i * 0x2000;

			function rigLend(borrows = true) {
				const memory = new WebAssembly.Memory({ initial: 2, maximum: 8, shared: true });
				const stats = netStats();
				const raised = { n: 0 };
				const net = new Ingress(stats, () => raised.n++);
				net.listen(80, true);
				const stream = net.connect(80, borrows);
				// the kernel's first call takes the open
				net.next(memory, EVENT, DATA, 64);
				const fill = (i: number, value: number) =>
					new Uint8Array(memory.buffer).fill(value, at(i), at(i) + SIZE);
				const lend = (i: number, n = SIZE) => net.lend(memory, stream.id, at(i), n);
				/** the addresses of the next reclaim event, empty when the kernel is owed none */
				const reclaimed = (cap = 4096) => {
					if (!net.next(memory, EVENT, DATA, cap)) return [];
					const view = new DataView(memory.buffer);
					expect(view.getUint32(EVENT, true)).toBe(RECLAIM);
					expect(view.getUint32(EVENT + 4, true)).toBe(0);
					return Array.from({ length: view.getUint32(EVENT + 8, true) }, (_, i) =>
						view.getUint32(DATA + i * 4, true)
					);
				};
				const reader = stream.readable.getReader();
				return { memory, stats, raised, net, stream, reader, fill, lend, reclaimed };
			}

			it('hands the reader the machine memory itself for a large buffer, and nothing is released by a read', async () => {
				const { memory, stats, reader, fill, lend, reclaimed } = rigLend();
				fill(0, 7);
				expect(lend(0)).toBe(SIZE);
				const { value } = await reader.read();
				expect(value).toHaveLength(SIZE);
				expect(value!.buffer).toBe(memory.buffer);
				fill(0, 9);
				expect(value![0]).toBe(9);
				expect(stats.netBorrowed).toBe(SIZE);
				expect(reclaimed()).toEqual([]);
			});

			it('copies a buffer under 4 KiB and tells the kernel the buffer is its own again', async () => {
				const { stats, reader, fill, lend, reclaimed } = rigLend();
				fill(0, 7);
				expect(lend(0, 100)).toBe(100 | COPIED);
				fill(0, 9);
				const { value } = await reader.read();
				expect([...value!.subarray(0, 3)]).toEqual([7, 7, 7]);
				expect(stats.netBorrowed).toBe(0);
				expect(reclaimed()).toEqual([]);
			});

			it('copies for a stream that does not borrow, however large the buffer', async () => {
				const { memory, stats, reader, fill, lend } = rigLend(false);
				fill(0, 7);
				expect(lend(0)).toBe(SIZE | COPIED);
				fill(0, 9);
				const { value } = await reader.read();
				expect(value![0]).toBe(7);
				expect(value!.buffer).not.toBe(memory.buffer);
				expect(stats.netBorrowed).toBe(0);
			});

			it('takes a buffer whole or not at all, and a refused buffer can be filled again and offered again', async () => {
				const { net, stream, stats, raised, reader, fill, lend, reclaimed } = rigLend();
				for (let i = 0; i < 8; i++) {
					fill(i, 10 + i);
					expect(lend(i)).toBe(SIZE);
				}
				fill(8, 1);
				expect(lend(8)).toBe(0);
				expect(stats.netBackpressure).toBe(1);
				const before = raised.n;
				expect((await reader.read()).value![0]).toBe(10);
				expect(raised.n).toBe(before + 1);
				// the kernel reuses the refused buffer for newer bytes
				fill(8, 2);
				// eight buffers are kept (seven queued, one taken): the ninth is copied
				expect(lend(8)).toBe(SIZE | COPIED);
				fill(8, 3);
				for (let i = 1; i < 8; i++) expect((await reader.read()).value![0]).toBe(10 + i);
				expect((await reader.read()).value![0]).toBe(2);
				expect(net.send(stream.id, new Uint8Array(1))).toBe(1);
				expect(reclaimed()).toEqual([]);
			});

			it('keeps no more than eight buffers per stream and borrows again once some are released', async () => {
				const { stats, stream, reader, fill, lend } = rigLend();
				for (let i = 0; i < 8; i++) {
					fill(i, 1);
					expect(lend(i)).toBe(SIZE);
					await reader.read();
				}
				expect(lend(8)).toBe(SIZE | COPIED);
				stream.recycle();
				expect(lend(9)).toBe(SIZE);
				expect(stats.netBorrowed).toBe(9 * SIZE);
			});

			it('gives back only the chunks the reader has read, and only when it recycles', async () => {
				const { net, stream, raised, reader, fill, lend, reclaimed } = rigLend();
				for (let i = 0; i < 3; i++) {
					fill(i, i);
					lend(i);
				}
				await reader.read();
				await reader.read();
				expect(reclaimed()).toEqual([]);
				stream.recycle();
				expect(net.open).toBe(2);
				expect(reclaimed()).toEqual([at(0), at(1)]);
				expect(net.open).toBe(1);
				const before = raised.n;
				stream.releaseAll();
				expect(raised.n).toBe(before + 1);
				expect(reclaimed()).toEqual([at(2)]);
			});

			it('names an address once: a second recycle or release repeats nothing', async () => {
				const { stream, reader, fill, lend, reclaimed } = rigLend();
				for (let i = 0; i < 3; i++) {
					fill(i, i);
					lend(i);
				}
				await reader.read();
				stream.recycle();
				stream.recycle();
				stream.releaseAll();
				stream.releaseAll();
				const all = [...reclaimed(), ...reclaimed()];
				expect(all.sort()).toEqual([at(0), at(1), at(2)]);
				expect(reclaimed()).toEqual([]);
			});

			it('splits a long list of addresses over events of the size the kernel asked for', async () => {
				const { stream, reader, fill, lend, reclaimed } = rigLend();
				for (let i = 0; i < 3; i++) {
					fill(i, i);
					lend(i);
					await reader.read();
				}
				stream.recycle();
				expect(reclaimed(8)).toEqual([at(0), at(1)]);
				expect(reclaimed(8)).toEqual([at(2)]);
			});

			it('gives the queued buffers back at a reset and the held ones at the release', async () => {
				const { net, stream, reader, fill, lend, reclaimed } = rigLend();
				for (let i = 0; i < 3; i++) {
					fill(i, i);
					lend(i);
				}
				await reader.read();
				net.end(stream.id, 1);
				await expect(reader.read()).rejects.toThrow('reset');
				expect(reclaimed()).toEqual([at(1), at(2)]);
				stream.releaseAll();
				expect(reclaimed()).toEqual([at(0)]);
			});

			it('gives the queued buffers back when the reader aborts the stream', async () => {
				const { stream, fill, lend, reclaimed } = rigLend();
				fill(0, 1);
				fill(1, 2);
				lend(0);
				lend(1);
				stream.abort();
				// the abort event comes first, then the release of what nobody read
				expect(reclaimed()).toEqual([at(0), at(1)]);
			});

			it('ends the reader after the chunks that are queued when the guest closes', async () => {
				const { net, stream, reader, fill, lend } = rigLend();
				fill(0, 1);
				fill(1, 2);
				lend(0);
				lend(1);
				net.end(stream.id, 0);
				expect((await reader.read()).value![0]).toBe(1);
				expect((await reader.read()).value![0]).toBe(2);
				expect((await reader.read()).done).toBe(true);
			});

			it('keeps a view valid when the memory grows during the transfer', async () => {
				const { memory, reader, fill, lend } = rigLend();
				fill(0, 5);
				lend(0);
				const { value } = await reader.read();
				memory.grow(2);
				new Uint8Array(memory.buffer)[at(0)] = 6;
				expect(value![0]).toBe(6);
				expect(value![1]).toBe(5);
				expect(value).toHaveLength(SIZE);
			});

			it('answers a lend for a stream that is gone with -1', async () => {
				const { net, memory, stream, lend } = rigLend();
				net.end(stream.id, 1);
				expect(lend(0)).toBe(-1);
				expect(net.lend(memory, 999, at(0), SIZE)).toBe(-1);
			});

			it('still takes bytes through the older send import on a borrowing stream', async () => {
				const { net, stream, reader } = rigLend();
				expect(net.send(stream.id, new Uint8Array(READ_BUFFER + 10).fill(3))).toBe(
					READ_BUFFER
				);
				expect((await reader.read()).value).toHaveLength(READ_BUFFER);
			});
		});
	});
});

function netStats(): NetStats {
	return {
		netOpens: 0,
		netEvents: 0,
		netSends: 0,
		netBytesIn: 0,
		netBytesOut: 0,
		netBackpressure: 0,
		netBorrowed: 0
	};
}

describe('fork pool defaults by host', () => {
	it('keeps one pair in 16 MiB on Cloudflare', () => {
		expect(forkPoolDefaults('Cloudflare-Workers')).toEqual({ pairs: 1, bytes: 16 << 20 });
	});
	it('keeps three pairs in 64 MiB off Cloudflare', () => {
		expect(forkPoolDefaults('Node.js/26')).toEqual({ pairs: 3, bytes: 64 << 20 });
		expect(forkPoolDefaults(undefined)).toEqual({ pairs: 3, bytes: 64 << 20 });
	});
});
