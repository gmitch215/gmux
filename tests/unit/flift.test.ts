import { spawnSync } from 'node:child_process';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
	bySymbols,
	effect,
	elfCode,
	emit,
	emitFiles,
	flagsDeadAt,
	mergeDumps,
	names,
	plan,
	readNames,
	tableTargets
} from '../../experiments/aot-oracle/scripts/flift.ts';
import { FK, op, type Block, type Ins } from '../../experiments/aot-oracle/scripts/region-ir.ts';

const T1 = 33;
const T5 = 37;
const [RAX, RCX, RSP, RDI, R8] = [0, 1, 4, 7, 8];
const ins = (name: string, a = 0, b = 0, c = 0, imm = 0n): Ins => ({
	op: op[name]!,
	w: 8,
	a,
	b,
	c,
	imm
});
const call = (to: bigint, back: bigint) => [
	ins('MOVI', T1, 0, 0, back),
	ins('ST', T1, RSP),
	ins('MOVI', T5, 0, 0, to),
	ins('JMP', 0, T5)
];
const ret = [ins('LD', T1, RSP), ins('JMP', 0, T1)];
const block = (pc: bigint, next: bigint, body: Ins[], target = 0n, runs = 10n): Block => ({
	pc,
	next,
	target,
	runs,
	ins: body
});
const sub = ins('FLAGS', T1, RAX, RCX, BigInt(FK.indexOf('SUB')));
const byName = (blocks: Block[], syms: Record<string, bigint>) => {
	const ps = plan(blocks, new Map(Object.entries(syms).map(([k, v]) => [v, k])));
	return (n: string) => ps.find((p) => p.name === n)!;
};

describe('flift plan', () => {
	// main calls g; g loads through rdi (a fault point), then writes rcx, then returns
	const leaf = [
		block(0x1000n, 0x1010n, call(0x2000n, 0x1010n)),
		block(0x1010n, 0x1011n, ret),
		block(0x2000n, 0x2001n, [ins('LD', RAX, RDI), ins('MOVI', RCX, 0, 0, 5n), ...ret])
	];
	const syms = { main: 0x1000n, g: 0x2000n };

	it('hands a frame every register it stores at a fault under the static rule', () => {
		const g = byName(leaf, syms)('g');
		expect(names(g.taken)).toBe('rax rcx rsp rdi');
		// rcx is written after the load that can fault: reading first ({rsp rdi}) is not enough
		expect(names(g.params.static)).toBe('rax rcx rsp rdi');
		expect(names(g.params.mask)).toBe('rsp rdi');
	});

	it('returns every register a callee may write, read after or not', () => {
		const p = byName(leaf, syms);
		expect(names(p('g').write)).toBe('rax rcx');
		// main reads neither, yet a later fault in main stores both
		expect(names(p('main').write)).toBe('rax rcx');
	});

	it('needs a register written on some paths before a fault point under the mask rule', () => {
		const forked = [
			block(
				0x2000n,
				0x2010n,
				[ins('MOV', T1, RDI), { ...sub, b: T1, c: T1 }, ins('BR')],
				0x2020n
			),
			block(0x2010n, 0x2020n, [ins('MOVI', R8, 0, 0, 1n)]),
			block(0x2020n, 0x2021n, [ins('LD', RAX, RDI), ...ret])
		];
		const g = byName(forked, { g: 0x2000n })('g');
		expect(names(g.params.mask)).toBe('rsp rdi r8');
	});

	it('counts what a callee returns as written after the call', () => {
		const twice = [
			block(0x1000n, 0x1010n, call(0x2000n, 0x1010n)),
			block(0x1010n, 0x1020n, [ins('LD', R8, RCX), ...call(0x2000n, 0x1020n)]),
			block(0x1020n, 0x1021n, ret),
			...leaf.slice(2)
		];
		const main = byName(twice, syms)('main');
		// rcx comes back from the first call, so main need not be handed it for the load or the second call
		expect(names(main.params.mask)).toBe('rsp rdi');
		expect(names(main.taken)).toBe('rax rcx rsp rdi r8');
	});

	it('takes a tail call into the caller, and treats a syscall or an unknown callee as an unwind', () => {
		const tail = [
			block(0x1000n, 0x1001n, [ins('MOVI', T5, 0, 0, 0x2000n), ins('JMP', 0, T5)], 0x2000n),
			...leaf.slice(2),
			block(0x3000n, 0x3010n, [ins('MOVI', RAX, 0, 0, 60n), ins('SYSCALL')]),
			block(0x3010n, 0x3011n, ret),
			block(0x4000n, 0x4010n, call(0x9000n, 0x4010n)),
			block(0x4010n, 0x4011n, ret)
		];
		const p = byName(tail, { f: 0x1000n, g: 0x2000n, s: 0x3000n, u: 0x4000n });
		expect(p('f').fn.callees.has(0x2000n)).toBe(true);
		expect(names(p('f').taken)).toBe('rax rcx rsp rdi');
		expect(p('s').unwinds).toBe(10n);
		expect(names(p('s').taken)).toBe('rax rsp');
		expect(p('u').unwinds).toBe(10n);
		expect(names(p('u').params.mask)).toBe('rsp');
	});

	it('takes a jump into another function entry as a tail call without symbols', () => {
		// main calls g and f; f, found after g, jumps to g's entry
		const blocks = [
			block(0x1000n, 0x1010n, call(0x2000n, 0x1010n)),
			block(0x1010n, 0x1020n, call(0x3000n, 0x1020n)),
			block(0x1020n, 0x1021n, ret),
			...leaf.slice(2),
			block(0x3000n, 0x3001n, [ins('MOVI', T5, 0, 0, 0x2000n), ins('JMP', 0, T5)], 0x2000n)
		];
		const f = plan(blocks).find((p) => p.fn.entry === 0x3000n)!;
		expect(f.fn.callees.has(0x2000n)).toBe(true);
		expect(names(f.taken)).toBe('rax rcx rsp rdi');
	});

	it('follows a jump table read from the binary into its targets', () => {
		// g: a branch to 0x2020 or 0x2010, which writes r8 and jumps through rdi by the table at 0x5000 (to 0x2020)
		const table = [
			block(0x2000n, 0x2010n, [{ ...sub, a: RDI, b: RDI, c: RDI }, ins('BR')], 0x2020n),
			block(0x2010n, 0x2020n, [
				ins('MOVI', R8, 0, 0, 1n),
				ins('MOVI', T1, 0, 0, 0x5000n),
				ins('JMP', 0, RDI)
			]),
			block(0x2020n, 0x2021n, [ins('LD', RAX, RDI), ...ret])
		];
		const bytes = new Uint8Array(8);
		new DataView(bytes.buffer).setInt32(0, 0x2020 - 0x5000, true);
		new DataView(bytes.buffer).setInt32(4, 0x7000, true);
		const data = (lo: bigint, hi: bigint) =>
			lo >= 0x5000n && hi <= 0x5008n
				? bytes.subarray(Number(lo - 0x5000n), Number(hi - 0x5000n))
				: undefined;
		const m = new Map([[0x2000n, 'g']]);
		const g = plan(table, m, { data }).find((p) => p.name === 'g')!;
		expect(tableTargets(table[1]!, g.fn, data)).toEqual([0x2020n]);
		expect(names(g.at.get(0x2020n)![1])).toBe('r8 flags');
		expect(
			names(
				plan(table, m)
					.find((p) => p.name === 'g')!
					.at.get(0x2020n)![1]
			)
		).toBe('flags');
		const o = { inline: new Set<string>(), code: () => new Uint8Array([0xc3]) };
		expect(emit(table, [g], o)).toContain('switch (g7) {\n\t\tcase 0x2020ull: goto B2020;');
		expect(emit(table, plan(table, m), o)).toContain('switch (g7) {\n\t\tdefault:');
	});

	it('leaves out a function the dump never entered at its start', () => {
		// g's symbol is at 0x1ff0, its only block run starts at 0x2000
		const m = new Map([
			[0x1000n, 'main'],
			[0x1ff0n, 'g']
		]);
		const c = emit(leaf, plan(leaf, m), {
			inline: new Set(),
			code: () => new Uint8Array([0xc3])
		});
		expect(c).toContain('fl_0_main(');
		expect(c).not.toContain('_g(');
	});

	it('leaves out a function of more IR ops than the cap, and says so', () => {
		const ps = plan(leaf, new Map(Object.entries(syms).map(([k, v]) => [v, k])));
		const o = { inline: new Set<string>(), code: () => new Uint8Array([0xc3]) };
		const said: string[] = [];
		const log = console.error;
		console.error = (m: string) => said.push(m);
		let c: string;
		try {
			// main has 6 ops in two blocks, g has 4
			c = emit(leaf, ps, { ...o, cap: 5 });
		} finally {
			console.error = log;
		}
		expect(said).toEqual(['flift: left out main: 6 IR ops in 2 blocks, over the cap of 5']);
		expect(c).toContain('fl_0_g(');
		expect(c).not.toContain('main');
		expect(emit(leaf, ps, { ...o, cap: 6 })).toBe(emit(leaf, ps, o));
		expect(emit(leaf, ps, { ...o, cap: 0 })).toBe(emit(leaf, ps, o));
	});

	it('enters no block whose first op after its instruction markers is a syscall', () => {
		const s = [
			block(0x3000n, 0x3010n, [ins('PC', 0, 0, 0, 0x3000n), ins('SYSCALL')]),
			block(0x3010n, 0x3011n, ret)
		];
		const c = emit(s, plan(s, new Map([[0x3000n, 's']])), {
			inline: new Set(),
			code: () => new Uint8Array([0xc3])
		});
		expect(c).toContain('\t\tcase 0x3010ull: goto B3010;');
		expect(c).not.toContain('case 0x3000ull');
	});

	it('keeps a callee flags only where a return site can leave or read before writing all five', () => {
		expect(flagsDeadAt(block(0, 1, [sub, ins('LD', RAX, RDI)]))).toBe(true);
		expect(flagsDeadAt(block(0, 1, [ins('LD', RAX, RDI), sub]))).toBe(false);
		expect(flagsDeadAt(undefined)).toBe(false);
		const flagged = [
			block(0x1000n, 0x1010n, call(0x2000n, 0x1010n)),
			block(0x1010n, 0x1011n, ret),
			block(0x2000n, 0x2001n, [sub, ...ret])
		];
		expect(byName(flagged, syms)('g').flags).toBe(true);
		const dead = [flagged[0]!, block(0x1010n, 0x1011n, [sub, ...ret]), flagged[2]!];
		expect(byName(dead, syms)('g').flags).toBe(false);
	});

	it('marks loads, stores, helpers and syscalls as points a frame can leave at', () => {
		expect(effect(ins('LD', RAX, RDI)).exit).toBe(true);
		expect(effect(ins('ST', RAX, RSP)).exit).toBe(true);
		expect(effect(ins('ADD', RAX, RAX, RCX)).exit).toBe(false);
		expect(effect(ins('SYSCALL'))).toEqual({ r: 0, w: 0, exit: true });
	});

	it('hands in a register a return gives back but some path does not write', () => {
		const some = [
			block(0x1000n, 0x1010n, call(0x2000n, 0x1010n)),
			block(0x1010n, 0x1011n, ret),
			block(0x2000n, 0x2010n, [{ ...sub, b: RDI, c: RDI }, ins('BR')], 0x2020n),
			// two returns: the one that did not write r8 still gives r8 back
			block(0x2010n, 0x2011n, [ins('MOVI', R8, 0, 0, 1n), ...ret]),
			block(0x2020n, 0x2021n, ret)
		];
		const g = byName(some, syms)('g');
		expect(names(g.write)).toBe('r8 flags');
		expect(names(g.params.mask)).toBe('rsp rdi r8');
	});

	it('hands in every result a prim at the entry gives back as it was', () => {
		const prim = [
			block(0x1000n, 0x1010n, call(0x2000n, 0x1010n)),
			block(0x1010n, 0x1011n, ret),
			block(0x2000n, 0x2001n, [ins('PRIM', 0, 0, 0, 1n), ins('MOVI', 10, 0, 0, 1n), ...ret])
		];
		const g = byName(prim, syms)('g');
		expect(names(g.write)).toBe('rax rdx rbx rsp r10');
		// the runtime's return leaves r10, which only the function's own code writes
		expect(names(g.params.mask)).toBe('rax rcx rdx rbx rsp rsi rdi r8 r9 r10 r14');
	});

	it('hands in what some path writes before a jump through a register', () => {
		const table = [
			block(0x2000n, 0x2010n, [{ ...sub, b: RDI, c: RDI }, ins('BR')], 0x2020n),
			block(0x2010n, 0x2020n, [ins('MOVI', R8, 0, 0, 1n)]),
			block(0x2020n, 0x2021n, [ins('JMP', 0, RDI)])
		];
		expect(names(byName(table, { g: 0x2000n })('g').params.mask)).toBe('rdi r8');
	});

	it('reads the flags an op leaves alone, and keeps flags back through a tail call', () => {
		const inc = ins('FLAGS', T1, RAX, RCX, BigInt(FK.indexOf('INC')));
		expect(effect(inc).r & (1 << 16)).toBeTruthy();
		expect(effect(sub).r & (1 << 16)).toBeFalsy();
		const tail = [
			block(0x1000n, 0x1010n, call(0x2000n, 0x1010n)),
			block(0x1010n, 0x1011n, [ins('SETCC', RAX), ...ret]),
			block(0x2000n, 0x2001n, [ins('MOVI', T5, 0, 0, 0x3000n), ins('JMP', 0, T5)], 0x3000n),
			block(0x3000n, 0x3001n, [inc, ...ret])
		];
		const p = byName(tail, { main: 0x1000n, f: 0x2000n, h: 0x3000n });
		expect(p('h').flags).toBe(true);
		// inc's operands, and the carry it keeps
		expect(names(p('h').params.mask)).toBe('rax rcx rsp flags');
	});

	it('reads code bytes through an ELF file program headers', () => {
		const file = new Uint8Array(0x200);
		const dv = new DataView(file.buffer);
		dv.setBigUint64(32, 64n, true);
		dv.setUint16(54, 56, true);
		dv.setUint16(56, 1, true);
		dv.setUint32(64, 1, true);
		dv.setBigUint64(64 + 8, 0x100n, true);
		dv.setBigUint64(64 + 16, 0x401000n, true);
		dv.setBigUint64(64 + 32, 0x100n, true);
		file.set([0xc3, 0x90], 0x104);
		const code = elfCode(file);
		expect([...code(0x401004n, 0x401006n)!]).toEqual([0xc3, 0x90]);
		expect(code(0x500000n, 0x500001n)).toBeUndefined();
	});

	it('emits a direct form with the results as one struct, an entry form and the guard', () => {
		const ps = plan(leaf, new Map(Object.entries(syms).map(([k, v]) => [v, k])));
		const c = emit(leaf, ps, { inline: new Set(), code: () => new Uint8Array([0xc3]) });
		expect(c).toContain(
			'struct fl_1_g_res {\n\tuint64_t pc;\n\tuint64_t g0;\n\tuint64_t g1;\n};'
		);
		expect(c).toContain('fl_1_g(cpu, g4, g7);');
		expect(c).toContain(
			'if (__builtin_expect(r.pc != 0x1010ull, 0)) { if (fl_unwind) goto V0;'
		);
		expect(c).toContain('kb_code_is(cpu, 0x2000ull, 1u, 0xaf647e4c8602ffd2ull)');
		expect(c).toContain('static uint64_t fl_0_main_at(struct kb_cpu* cpu, uint64_t pc) {');
		expect(() => emit(leaf, ps, { inline: new Set(), code: () => undefined })).toThrow(
			/no code bytes/
		);
	});

	it('writes the functions across files that share their state, the tables in the first', () => {
		const ps = plan(leaf, new Map(Object.entries(syms).map(([k, v]) => [v, k])));
		const o = { inline: new Set<string>(), code: () => new Uint8Array([0xc3]), identity: true };
		expect(emitFiles(leaf, ps, o)).toEqual([emit(leaf, ps, o)]);
		const [main, ...rest] = emitFiles(leaf, ps, { ...o, parts: 2 });
		expect(rest).toHaveLength(2);
		expect(main).toMatch(/^#define AOT_MAIN 1\n#include "flift.h"\n/);
		expect(main).toContain('void kb_aot_attach(struct kb_cpu* cpu, struct kb_block* b) {');
		expect(main).toContain('AOT_SHARED struct kb_ic fl_ic[');
		expect(main).not.toMatch(/fl_\d_\w+_at\(struct kb_cpu\* cpu, uint64_t pc\) {/);
		for (const f of rest) {
			expect(f).toMatch(/^#define AOT_PART 1\n#include "flift.h"\n/);
			expect(f).toContain(
				'extern __attribute__((visibility("hidden"))) uint32_t fl_1_g_gen;'
			);
		}
		for (const n of ['fl_0_main', 'fl_1_g'])
			expect(
				rest.filter((f) =>
					f.includes(
						`__attribute__((visibility("hidden"))) uint64_t ${n}_at(struct kb_cpu* cpu, uint64_t pc) {`
					)
				)
			).toHaveLength(1);
		// an inline leaf goes into every file
		const inl = emitFiles(leaf, ps, { ...o, inline: new Set(['g']), parts: 2 });
		expect(
			inl
				.slice(1)
				.every((f) =>
					f.includes(
						'static inline __attribute__((always_inline)) struct fl_1_g_res fl_1_g(struct kb_cpu* cpu'
					)
				)
		).toBe(true);
		// every file compiles on its own
		const dir = mkdtempSync(join(tmpdir(), 'flift-'));
		[main!, ...rest, ...inl].forEach((text, k) => writeFileSync(join(dir, `f${k}.c`), text));
		const cc = spawnSync('clang', [
			'-fsyntax-only',
			'-std=c11',
			'-D_DEFAULT_SOURCE',
			'-D_DARWIN_C_SOURCE',
			'-DKB_AOT',
			'-DKB_COUNT',
			'-DKB_IDENTITY',
			'-DKB_WINDOW=16777216',
			'-Isrc/gmux/katybug',
			...[0, 1, 2, 3, 4, 5].map((k) => join(dir, `f${k}.c`))
		]);
		expect(cc.stderr.toString()).toBe('');
		expect(cc.status).toBe(0);
	});

	it('enters the entry form of the caller at a return the entry form takes under chain', () => {
		const ps = plan(leaf, new Map(Object.entries(syms).map(([k, v]) => [v, k])));
		const o = { inline: new Set<string>(), code: () => new Uint8Array([0xc3]) };
		const c = emit(leaf, ps, { ...o, chain: true });
		expect(c).toContain('goto RA; }');
		expect(c).toContain('\treturn fl_chain(cpu, fpc);');
		expect(c).toContain(
			'if (__builtin_expect(*kb_pending_flag, 0) || fl_depth >= FLIFT_DEPTH || lo == '
		);
		expect(emit(leaf, ps, o)).not.toContain('fl_chain');
	});

	it('sends loads and stores through flift.h with the identity window check of their page', () => {
		const ps = plan(leaf, new Map(Object.entries(syms).map(([k, v]) => [v, k])));
		const o = { inline: new Set<string>(), code: () => new Uint8Array([0xc3]) };
		const c = emit(leaf, ps, { ...o, identity: true });
		expect(c).toMatch(/int slow = FL_LD\(\d+, va, 8, &v, FL_ID\(va, 8, 1\)\);/);
		expect(c).toMatch(/if \(FL_ST\(\d+, va, 8, &v, FL_ID\(va, 8, 2\)\) && cpu->fault\)/);
		expect(c).toContain('\tFL_COUNT(3, 1);\n\tFL_PAGES(cpu);\n');
		expect(emit(leaf, ps, o)).not.toMatch(/FL_ID|FL_PAGES|AOT_HOST|FL_LD|FL_ST\(/);
	});

	it('runs a call through a register in the form when asked, every register passed through an array', () => {
		// main calls through r8; g writes rcx
		const ind = [
			block(0x1000n, 0x1010n, [
				ins('MOVI', T1, 0, 0, 0x1010n),
				ins('ST', T1, RSP),
				ins('JMP', 0, R8)
			]),
			block(0x1010n, 0x1011n, ret),
			block(0x2000n, 0x2001n, [ins('MOVI', RCX, 0, 0, 5n), ...ret])
		];
		const m = new Map([
			[0x1000n, 'main'],
			[0x2000n, 'g']
		]);
		const ps = plan(ind, m, { indirect: true });
		const main = ps.find((p) => p.name === 'main')!;
		expect([main.indirect, main.taken, main.write]).toEqual([
			true,
			(1 << 17) - 1,
			(1 << 17) - 1
		]);
		expect(plan(ind, m).find((p) => p.name === 'main')!.indirect).toBe(false);
		const c = emit(ind, ps, { inline: new Set(), code: () => new Uint8Array([0xc3]) });
		expect(c).toContain('static const uint64_t fl_fpc[2] = {0x1000ull, 0x2000ull};');
		// main's return site leaves before it writes the flags and main is entered with no direct call, so it hands them
		// back; g writes none, so its caller keeps its own
		expect(main.flags).toBe(true);
		expect(c).toContain('static const uint8_t fl_fout[2] = {1, 1};');
		expect(c).toContain('return lo < 2 && fl_fpc[lo] == pc ? lo : -1;');
		expect(c).toContain('{ uint64_t t = g8; int k = fl_find(t);');
		expect(c).toContain('uint64_t rpc = fl_ind[k](cpu, ga, &fa);');
		expect(c).toContain(
			'struct fl_1_g_res r = fl_1_g(cpu, g[4]);\n\tif (__builtin_expect(fl_unwind, 0)) return 0;\n\tg[1] = r.g1;\n'
		);
	});

	it('merges the dumps of several runs by block, adding their runs', () => {
		const a = [block(0x1000n, 0x1010n, ret, 0n, 3n), block(0x2000n, 0x2001n, ret, 0n, 1n)];
		const b = [block(0x2000n, 0x2001n, ret, 0n, 4n), block(0x3000n, 0x3001n, ret, 0n, 2n)];
		expect(mergeDumps([a, b]).map((x) => [x.pc, x.runs])).toEqual([
			[0x1000n, 3n],
			[0x2000n, 5n],
			[0x3000n, 2n]
		]);
		expect(b[0]!.runs).toBe(4n);
	});

	it('splits by symbol and reads nm output', () => {
		const m = readNames(
			'0000000000002000 t g\n0000000000001000 T main\n0000000000003000 D data\n'
		);
		expect([...m]).toEqual([
			[0x2000n, 'g'],
			[0x1000n, 'main']
		]);
		expect(bySymbols(leaf, m).map((f) => [f.entry, f.blocks.length])).toEqual([
			[0x1000n, 2],
			[0x2000n, 1]
		]);
	});
});
