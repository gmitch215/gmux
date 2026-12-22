import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { opNumbers } from '../../experiments/aot-oracle/scripts/functions.ts';

const op = opNumbers(readFileSync('src/gmux/katybug/kb.h', 'utf8'));
const T5 = 37;

// A (0x1000) adds and falls into B (0x2000), which adds, then ends in the given op
const dump = (end: string) =>
	[
		'arch 0',
		'block 1000 2000 0 1 5',
		`${op.ADD} 8 1 1 2 0`,
		'block 2000 2001 0 2 5',
		`${op.ADD} 8 3 3 4 0`,
		`${op[end]} 8 0 ${end === 'JMP' ? T5 : 0} 0 0`,
		''
	].join('\n');

function lift(args: string[], env: Record<string, string> = {}, end = 'JMP') {
	const dir = mkdtempSync(join(tmpdir(), 'lift-'));
	const hot = join(dir, 'd.hot');
	writeFileSync(hot, dump(end));
	const out = join(dir, 'out.c');
	const run = spawnSync(
		process.execPath,
		[
			'--no-warnings',
			'--experimental-strip-types',
			'experiments/aot-oracle/scripts/lift.ts',
			'--temps',
			'--windows',
			'--regs',
			...args,
			out,
			'1',
			`${hot}@0x1000-0x2000`,
			`${hot}@0x2000-0x2001`
		],
		{ env: { ...process.env, ...env }, encoding: 'utf8' }
	);
	expect(run.status).toBe(0);
	return { c: readFileSync(out, 'utf8'), stderr: run.stderr, out };
}

describe('lift --parts', () => {
	it('writes the regions into files of their own, regions that call each other into one', () => {
		const one = lift([]).c;
		const { c, out, stderr } = lift(['--parts=2', '--epochs']);
		const parts = [1, 2].map((k) => readFileSync(out.replace(/\.c$/, `-p${k}.c`), 'utf8'));
		expect(stderr).toMatch(/wrote \S+out\.c \S+out-p1\.c \S+out-p2\.c:/);
		expect(c).toMatch(/^#define AOT_MAIN 1\n#define AOT_EPOCHS 1\n/);
		expect(c).toContain('static const struct kb_ins r0_i0[] = {');
		expect(c).toContain('AOT_SHARED unsigned char r0_ok[1];');
		expect(c).toContain(
			'__attribute__((visibility("hidden"))) uint64_t r1p_run(struct kb_cpu* cpu, uint64_t pc);'
		);
		expect(c).toContain('static const struct aot_entry aot_table[] = {');
		expect(c).not.toContain('r0p_run(struct kb_cpu* cpu, uint64_t pc) {');
		for (const p of parts) {
			expect(p).toMatch(/^#define AOT_PART 1\n#define AOT_EPOCHS 1\n/);
			expect(p).not.toContain('aot_table');
			expect(p).not.toContain('_i0[] = {');
		}
		expect(
			parts.filter((p) =>
				p.includes(
					'__attribute__((visibility("hidden"))) uint64_t r0p_run(struct kb_cpu* cpu, uint64_t pc) {'
				)
			)
		).toHaveLength(1);
		expect(one).not.toMatch(/AOT_SHARED|AOT_MAIN|visibility/);
		expect(one).toContain('static uint64_t r0p_run(struct kb_cpu* cpu, uint64_t pc) {');
		// a region and the one it calls stay together
		const calls = lift(['--parts=2', '--calls']);
		expect(calls.stderr).toMatch(/wrote \S+out\.c \S+out-p1\.c:/);
		expect(readFileSync(calls.out.replace(/\.c$/, '-p1.c'), 'utf8')).toContain(
			'pc = r1p_go(cpu, 0x2000ull, &io);'
		);
		const cc = spawnSync('clang', [
			'-fsyntax-only',
			'-std=c11',
			'-D_DEFAULT_SOURCE',
			'-D_DARWIN_C_SOURCE',
			'-DKB_AOT',
			'-DKB_COUNT',
			'-DKB_EPOCH=1',
			'-Isrc/gmux/katybug',
			out,
			...[1, 2].map((k) => out.replace(/\.c$/, `-p${k}.c`))
		]);
		expect(cc.stderr.toString()).toBe('');
		expect(cc.status).toBe(0);
	});
});

describe('lift --cap', () => {
	// six blocks of two ops falling into each other, then a branch back from the fourth to the second
	const chain = () =>
		[
			'arch 0',
			...[0, 1, 2, 3, 4, 5].flatMap((k) => [
				`block ${(0x1000 + k * 0x10).toString(16)} ${(0x1010 + k * 0x10).toString(16)} ${k === 3 ? '1010' : '0'} 2 9`,
				`${op.ADD} 8 1 1 2 0`,
				k === 3 ? `${op.BR} 8 0 0 0 0` : `${op.ADD} 8 3 3 4 0`
			]),
			''
		].join('\n');
	function liftChain(args: string[]) {
		const dir = mkdtempSync(join(tmpdir(), 'lift-'));
		const hot = join(dir, 'd.hot');
		writeFileSync(hot, chain());
		const out = join(dir, 'out.c');
		const run = spawnSync(
			process.execPath,
			[
				'--no-warnings',
				'--experimental-strip-types',
				'experiments/aot-oracle/scripts/lift.ts',
				'--temps',
				'--windows',
				'--epochs',
				...args,
				out,
				'1',
				`${hot}@0x1000-0x1060`
			],
			{ encoding: 'utf8' }
		);
		expect(run.stderr).not.toMatch(/Error/);
		expect(run.status).toBe(0);
		return { c: readFileSync(out, 'utf8'), stderr: run.stderr, out };
	}

	it('leaves a region under the cap whole, and the output as it was', () => {
		const none = liftChain([]);
		const roomy = liftChain(['--cap=12']);
		expect(roomy.stderr).not.toContain('--cap=');
		expect(roomy.stderr).toContain('wrote');
		expect(roomy.c).toBe(none.c);
		expect(none.c).toContain('static unsigned char* const aot_ok[] = {r0_ok};');
	});

	it('cuts a region over the cap into regions of at most that many ops, in code order', () => {
		const { c, stderr } = liftChain(['--cap=4']);
		expect(stderr).toMatch(
			/--cap=4: a region of 12 IR ops \(6 blocks\) cut into 3 of 4 4 4 ops/
		);
		expect(stderr).toContain('6 blocks in 3 regions');
		expect(c).toContain('{r0_run, r1_run, r2_run}');
		for (const [r, pcs] of [
			[0, ['0x1000', '0x1010']],
			[1, ['0x1020', '0x1030']],
			[2, ['0x1040', '0x1050']]
		] as const)
			for (const pc of pcs)
				expect(c).toContain(
					`{${pc}ull, ${(BigInt(pc) + 0x10n).toString(16).replace(/^/, '0x')}ull, `
				);
		expect(c).toMatch(/aot_n\[\] = \{2, 2, 2\}/);
	});

	it('calls between the pieces when the regions may call each other, and every file compiles', () => {
		const { c, out, stderr } = liftChain(['--cap=4', '--calls', '--noinline', '--parts=3']);
		expect(stderr).toMatch(/cut into 3 of/);
		expect(c).toContain('AOT_MAIN');
		const files = [
			out,
			...[1, 2, 3].flatMap((k) =>
				stderr.includes(`out-p${k}.c`) ? [out.replace(/\.c$/, `-p${k}.c`)] : []
			)
		];
		const cc = spawnSync('clang', [
			'-fsyntax-only',
			'-std=c11',
			'-D_DEFAULT_SOURCE',
			'-D_DARWIN_C_SOURCE',
			'-DKB_AOT',
			'-DKB_EPOCH=1',
			'-Isrc/gmux/katybug',
			...files
		]);
		expect(cc.stderr.toString()).toBe('');
		expect(cc.status).toBe(0);
	});

	it('keeps each block whole under a cap below one block, the last one too', () => {
		expect(liftChain(['--cap=1']).stderr).toContain('cut into 6 of 2 2 2 2 2 2 ops');
	});

	it('cuts where the fewest runs cross, not at the middle', () => {
		// the fourth block branches back to the second and falls on to the fifth, each edge with half its runs; the middle cut
		// would split the loop, the one after the fourth block crosses half of that block's runs
		const { stderr } = liftChain(['--cap=8']);
		expect(stderr).toContain('cut into 2 of 8 4 ops, 5 of 54 block runs cross a cut');
	});

	it('refuses a cap that is not a count', () => {
		const run = spawnSync(
			process.execPath,
			[
				'--no-warnings',
				'--experimental-strip-types',
				'experiments/aot-oracle/scripts/lift.ts',
				'--cap=x',
				'/tmp/none.c',
				'1'
			],
			{ encoding: 'utf8' }
		);
		expect(run.status).not.toBe(0);
		expect(run.stderr).toContain('--cap takes a count');
	});
});

describe('lift --calls', () => {
	it('leaves a region at an edge into another region by default', () => {
		const { c } = lift([]);
		expect(c).not.toContain('_go(');
		expect(c).toContain('pc = 0x2000ull; goto out;');
	});

	it('runs the other region inline from that block, and hands its registers back', () => {
		const { c, stderr } = lift(['--calls']);
		expect(stderr).toContain('1 of the leaving go straight into another region');
		expect(c).toContain('struct r1_io {');
		expect(c).toContain('pc = r1p_go(cpu, 0x2000ull, &io);');
		expect(c).toContain('g3 = io.g3;');
		expect(c).toContain('goto K0_2000;');
		// the callee is emitted first, with the inline body and the entry the interpreter uses
		expect(c.indexOf('r1p_go(struct kb_cpu')).toBeLessThan(c.indexOf('r0p_run('));
		expect(c).toContain('return r1p_go(cpu, pc, NULL);');
	});

	it('calls the other region out of line under --noinline', () => {
		const inline = lift(['--calls']).c;
		const out = lift(['--calls', '--noinline']).c;
		expect(inline).toContain('static inline __attribute__((always_inline)) uint64_t r1p_go(');
		expect(out).toContain('static __attribute__((noinline)) uint64_t r1p_go(');
		expect(out).toContain('pc = r1p_go(cpu, 0x2000ull, &io);');
	});

	it('is unsound on purpose under LIFT_MUTATE=noreturn: the caller keeps its own registers', () => {
		const { c } = lift(['--calls'], { LIFT_MUTATE: 'noreturn' });
		expect(c).toContain('pc = r1p_go(cpu, 0x2000ull, &io);');
		expect(c).not.toContain('g3 = io.g3;');
	});

	it('does not call into a region that has a syscall', () => {
		expect(lift(['--calls'], {}, 'SYSCALL').c).not.toContain('_go(');
	});

	it('calls a region that has a syscall out of line, whose called frame leaves before the block with it', () => {
		const { c } = lift(['--calls', '--noinline'], {}, 'SYSCALL');
		expect(c).toContain('pc = r1p_go(cpu, 0x2000ull, &io);');
		expect(c).toContain('if (io) { pc = 0x2000ull; goto out; }');
		expect(c).toContain('kb_syscall(cpu);');
		expect(
			lift(['--calls', '--noinline'], { LIFT_MUTATE: 'nosyscalls' }, 'SYSCALL').c
		).not.toContain('_go(');
	});
});

describe('lift --ranges', () => {
	function liftRaw(args: string[], spec: (hot: string) => string) {
		const dir = mkdtempSync(join(tmpdir(), 'lift-'));
		const hot = join(dir, 'd.hot');
		writeFileSync(hot, dump('JMP'));
		return spawnSync(
			process.execPath,
			[
				'--no-warnings',
				'--experimental-strip-types',
				'experiments/aot-oracle/scripts/lift.ts',
				...args,
				join(dir, 'out.c'),
				'1',
				spec(hot)
			],
			{ encoding: 'utf8' }
		);
	}

	it('refuses an empty range instead of lifting the whole program', () => {
		for (const run of [
			liftRaw(['--ranges='], (h) => h),
			liftRaw([], (h) => `${h}@`),
			liftRaw(['--ranges=0x1000-0x2000,'], (h) => h),
			liftRaw(['--ranges=0x1000-'], (h) => h)
		]) {
			expect(run.status).not.toBe(0);
			expect(run.stderr).toContain('empty or malformed code range');
		}
	});

	it('lifts the whole dump when no range is given', () => {
		const run = liftRaw([], (h) => h);
		expect(run.status).toBe(0);
		expect(run.stderr).toContain('2 blocks, 2 lifted');
	});
});

describe('lift --only', () => {
	const only = (n: number) => lift([`--only=${n}`, '--slots', '--calls', '--noinline']).c;

	it('keeps all three tables and every form without it', () => {
		const { c } = lift(['--slots']);
		expect(c).toContain('aot_runp[]');
		expect(c).toContain('aot_runs[]');
		expect(c).toContain('aot_regs()');
	});

	it('emits one run per region, no runp or runs table, and never reads aot_regs', () => {
		for (const n of [0, 1, 2]) {
			const c = only(n);
			expect(c.match(/^static uint64_t r\d+_run\(/gm)).toHaveLength(2);
			expect(c).not.toMatch(/aot_runp|aot_runs|aot_regs|r\dp_run|r\ds_run/);
			expect(c).toContain('b->aot = aot_run[e->region];');
		}
	});

	it('calls the callee by its one name', () => {
		for (const n of [0, 1, 2]) {
			const c = only(n);
			expect(c).toContain('pc = r1_go(cpu, 0x2000ull, &io);');
			expect(c).not.toMatch(/r1[ps]_go/);
		}
	});

	it('picks the form: plain for 0, the precise body for 1, and for 2 where a region has no slot plan', () => {
		expect(only(0)).not.toContain('uint64_t gfs =');
		expect(only(1)).toContain('uint64_t gfs =');
		expect(only(2)).toContain('uint64_t gfs =');
	});

	const fails = (flags: string[]) =>
		spawnSync(
			process.execPath,
			[
				'--no-warnings',
				'--experimental-strip-types',
				'experiments/aot-oracle/scripts/lift.ts',
				...flags,
				'/dev/null',
				'1',
				'/dev/null'
			],
			{ encoding: 'utf8' }
		);

	it('errors without its prerequisite or with another value', () => {
		const base = ['--temps', '--windows'];
		expect(fails([...base, '--only=1']).stderr).toContain('--only=1 needs --regs');
		expect(fails([...base, '--regs', '--only=2']).stderr).toContain('--only=2 needs --slots');
		expect(fails([...base, '--regs', '--only=3']).stderr).toContain('--only takes 0, 1 or 2');
		expect(fails([...base, '--regs', '--only']).stderr).toContain('--only takes 0, 1 or 2');
		for (const f of [['--only=1'], ['--regs', '--only=2'], ['--regs', '--only=3']])
			expect(fails([...base, ...f]).status).not.toBe(0);
	});
});

describe('lift --bounds', () => {
	// a block that masks rcx to 0..255, scales it by 8 and loads from rdi plus that
	const indexed = [
		'arch 0',
		'block 1000 1001 0 7 5',
		`${op.MOVI} 8 32 0 0 255`,
		`${op.AND} 8 33 1 32 0`,
		`${op.MOVI} 8 34 0 0 3`,
		`${op.SHL} 8 35 33 34 0`,
		`${op.ADD} 8 36 7 35 0`,
		`${op.LD} 8 8 36 0 0`,
		`${op.JMP} 8 0 37 0 0`,
		''
	].join('\n');

	function run(args: string[], env: Record<string, string> = {}) {
		const dir = mkdtempSync(join(tmpdir(), 'lift-'));
		const hot = join(dir, 'd.hot');
		writeFileSync(hot, indexed);
		const out = join(dir, 'out.c');
		const res = spawnSync(
			process.execPath,
			[
				'--no-warnings',
				'--experimental-strip-types',
				'experiments/aot-oracle/scripts/lift.ts',
				'--temps',
				'--windows',
				...args,
				out,
				'1',
				hot
			],
			{ env: { ...process.env, ...env }, encoding: 'utf8' }
		);
		expect(res.status).toBe(0);
		return { c: readFileSync(out, 'utf8'), stderr: res.stderr };
	}

	it('leaves an indexed access checked without it', () => {
		const { c, stderr } = run([]);
		expect(stderr).toContain('0 in windows');
		expect(c).not.toContain('va0');
	});

	it('runs it in a window from the base to the end of the index range, at its own distance in', () => {
		const { c, stderr } = run(['--bounds']);
		expect(stderr).toContain(
			'1 in windows resolved once per block entry (1 with an index bound)'
		);
		// 255 elements of 8 bytes and the last one's width
		expect(c).toContain('va, 2048u, KB_R)');
		expect(c).toContain('memcpy(&v, w0 + (');
		expect(c).toContain('- va0)');
		expect(c).toContain('AOT_WINCHK(');
		// a window that does not resolve falls back for its own accesses, so the block has no checked copy
		expect(c).toContain('if (__builtin_expect(w0 != 0, 1))');
		expect(c).not.toContain('goto S0;');
	});

	it('takes no window wider than the size it is given', () => {
		const { stderr } = run(['--bounds=1024']);
		expect(stderr).toContain('0 in windows');
	});

	it('moves the end of the window under the mutants', () => {
		expect(run(['--bounds'], { LIFT_MUTATE: 'shortwindow' }).c).toContain('va, 2040u, KB_R)');
		expect(run(['--bounds'], { LIFT_MUTATE: 'longwindow' }).c).toContain('va, 2056u, KB_R)');
	});
});

function liftDump(text: string, args: string[], env: Record<string, string> = {}) {
	const dir = mkdtempSync(join(tmpdir(), 'lift-'));
	const hot = join(dir, 'd.hot');
	writeFileSync(hot, text);
	const out = join(dir, 'out.c');
	const res = spawnSync(
		process.execPath,
		[
			'--no-warnings',
			'--experimental-strip-types',
			'experiments/aot-oracle/scripts/lift.ts',
			...args,
			out,
			'1',
			hot
		],
		{ env: { ...process.env, ...env }, encoding: 'utf8' }
	);
	return {
		status: res.status,
		c: res.status === 0 ? readFileSync(out, 'utf8') : '',
		stderr: res.stderr
	};
}

describe('lift --bounds=two', () => {
	// a 15-bit index on 2-byte entries from rdi: a window the width of a piece
	const wide = [
		'arch 0',
		'block 1000 1001 0 7 5',
		`${op.MOVI} 8 32 0 0 32767`,
		`${op.AND} 8 33 1 32 0`,
		`${op.MOVI} 8 34 0 0 1`,
		`${op.SHL} 8 35 33 34 0`,
		`${op.ADD} 8 36 7 35 0`,
		`${op.LD} 2 8 36 0 0`,
		`${op.JMP} 8 0 37 0 0`,
		''
	].join('\n');
	const base = ['--temps', '--windows'];

	it('resolves one piece for a window that is a piece wide, which fails from an unaligned base', () => {
		const { c } = liftDump(wide, [...base, '--bounds']);
		expect(c).toContain('va, 65536u, KB_R)');
		expect(c).not.toContain('aot_open2');
	});

	it('resolves the base piece and the next, and picks the piece by one compare at the access', () => {
		const { c, stderr } = liftDump(wide, [...base, '--bounds=two']);
		expect(stderr).toContain('1 in windows');
		expect(c).toContain(
			'w0 = aot_open2(cpu, &r0_win[0], &r0_win[1], gen, va, 65536u, KB_R, &x0, &bd0);'
		);
		expect(c).toContain('uint8_t* wp = AOT_PICK2(va, 2, va0, w0, x0, bd0);');
		expect(c).toContain('if (__builtin_expect(wp != 0, 1))');
		expect(c).toContain('memcpy(&v, wp, 2)');
		// a window that does not resolve leaves the access to its checked path, so there is no checked copy of the block
		expect(c).not.toContain('goto S0;');
	});

	it('leaves narrow windows as they were and keeps the default output without the flag', () => {
		const narrow = liftDump(wide, [...base, '--bounds=4080']);
		expect(narrow.stderr).toContain('0 in windows');
		const plain = liftDump(wide, [...base]);
		expect(plain.c).not.toContain('AOT_PICK2');
		expect(plain.c).not.toContain('aot_open2');
	});

	it('moves the window end under the mutants', () => {
		expect(
			liftDump(wide, [...base, '--bounds=two'], { LIFT_MUTATE: 'shortwindow' }).c
		).toContain('65534u, KB_R, &x0');
		expect(
			liftDump(wide, [...base, '--bounds=two'], { LIFT_MUTATE: 'longwindow' }).c
		).toContain('65538u, KB_R, &x0');
	});

	it('picks the pieces the wrong way round under the swappieces mutant', () => {
		const { c } = liftDump(wide, [...base, '--bounds=two'], { LIFT_MUTATE: 'swappieces' });
		expect(c).toContain('AOT_PICK2(va, 2, va0, x0, w0, bd0)');
	});

	it('refuses --identity, which has no windows', () => {
		expect(liftDump(wide, [...base, '--bounds=two', '--identity']).status).not.toBe(0);
	});

	it('opens the two pieces without a generation under --epochs, which makes the caches cold at entry', () => {
		const { c } = liftDump(wide, [...base, '--bounds=two', '--epochs']);
		expect(c).toContain('#define AOT_EPOCHS 1');
		expect(c).toMatch(/aot_open2\(cpu, &r0_win\[\d+\], &r0_win\[\d+\], 0, va, 65536u/);
		expect(c).not.toMatch(/->gen == gen|uint32_t gen|gen = /);
		expect(c).toContain('r0_cold()');
	});
});

describe('lift --loop-guards', () => {
	const RDI = 7;
	const ld = (dst: number, off: number) => `${op.LD} 8 ${dst} ${RDI} 0 ${off}`;
	// one block that loops on itself: two loads off rdi, with a syscall between them
	const self = [
		'arch 0',
		'block 1000 1001 1000 4 5',
		ld(8, 16),
		`${op.SYSCALL} 8 0 0 0 0`,
		ld(9, 24),
		`${op.BR} 8 0 0 0 0`,
		''
	].join('\n');
	// the same loop over two blocks, the second branching back to the first
	const pair = [
		'arch 0',
		'block 1000 2000 0 1 5',
		ld(8, 16),
		'block 2000 3000 1000 2 5',
		ld(9, 24),
		`${op.BR} 8 0 0 0 0`,
		''
	].join('\n');
	const flags = ['--temps', '--windows', '--regs', '--loop-guards'];

	it('needs --temps and --windows', () => {
		expect(liftDump(self, ['--loop-guards']).status).not.toBe(0);
	});

	it('resolves a window of the base register once when the loop is entered, and keeps it in locals', () => {
		const { c, stderr } = liftDump(self, flags);
		expect(stderr).toContain(
			'1 loops, 1 with windows, 1 loop windows, 2 loads and stores through them'
		);
		expect(c).toContain('uint8_t *lw0 = 0;');
		expect(c).toContain('uint64_t lva0 = 0;');
		expect(c).toContain('case 0x1000ull: if (r0_ok[0]) goto LB0; goto out;');
		expect(c).toContain('LB0: {');
		expect(c).toContain('memcpy(&v, lw0 + 0, 8)');
		expect(c).toContain('memcpy(&v, lw0 + 8, 8)');
		// the back edge stays in the loop: no new resolve
		expect(c).toContain('goto B0; pc = 0x1000ull; goto out;');
		// a window that did not resolve leaves the access checked, so it faults at its own instruction
		expect(c).toContain('if (__builtin_expect(lw0 != 0, 1))');
	});

	it('resolves the windows again after a syscall inside the loop, and not under the noreval mutant', () => {
		const good = liftDump(self, flags).c;
		const after = good.slice(
			good.indexOf('kb_syscall(cpu);'),
			good.indexOf('memcpy(&v, lw0 + 8, 8)')
		);
		expect(after).toContain('lw0 = q->gen == gen');
		expect(after).toContain('AOT_STAT(reval, 1);');
		const bad = liftDump(self, flags, { LIFT_MUTATE: 'noreval' }).c;
		expect(
			bad.slice(bad.indexOf('kb_syscall(cpu);'), bad.indexOf('memcpy(&v, lw0 + 8, 8)'))
		).not.toContain('lw0 = q->gen == gen');
		expect(bad).not.toContain('AOT_STAT(reval, 1);');
	});

	it('takes no loop window for a register the loop writes', () => {
		const moves = self
			.replace(`${op.BR} 8 0 0 0 0`, `${op.ADD} 8 ${RDI} ${RDI} 10 0\n${op.BR} 8 0 0 0 0`)
			.replace('block 1000 1001 1000 4 5', 'block 1000 1001 1000 5 5');
		const { c, stderr } = liftDump(moves, flags);
		expect(stderr).toContain('0 loop windows');
		expect(c).not.toContain('lw0');
	});

	it('takes none when the syscall writes the base register on an arch that is not x86', () => {
		const { c } = liftDump(self.replace('arch 0', 'arch 1'), flags);
		expect(c).not.toContain('lw0');
	});

	it('enters a loop of two blocks through its stubs from outside, and moves between them directly', () => {
		const { c } = liftDump(pair, flags);
		// the lifter orders blocks by weight: 0x2000 is block 0
		expect(c).toContain('case 0x2000ull: if (r0_ok[0]) goto LB0; goto out;');
		expect(c).toContain('case 0x1000ull: if (r0_ok[1]) goto LB1; goto out;');
		expect(c).toContain('LB1: {');
		expect(c).toMatch(/AOT_CONTINUE\(r0_ok\[1\], 1\)\) goto B1;/);
		expect(c).toMatch(/AOT_CONTINUE\(r0_ok\[0\], 0\)\) goto B0;/);
	});

	it('leaves a default lift without a loop stub', () => {
		const { c } = liftDump(self, ['--temps', '--windows', '--regs']);
		expect(c).not.toContain('LB0');
		expect(c).not.toContain('lw0');
	});

	it('resolves loop windows without a generation under --epochs, and the noepoch mutant never makes a cache cold', () => {
		const ok = liftDump(pair, [...flags, '--epochs']);
		expect(ok.status).toBe(0);
		expect(ok.c).toContain('lw0 = ');
		expect(ok.c).not.toMatch(/->gen == gen|uint32_t gen|gen = /);
		expect(ok.c).toContain('r0_cold()');
		const bad = liftDump(pair, [...flags, '--epochs'], { LIFT_MUTATE: 'noepoch' });
		expect(bad.c).not.toContain('r0_cold()');
	});
});

describe('lift --flags and --identity', () => {
	const ADD = 0;
	const SUB = 1;
	const ADC = 5;
	const Z = 4;

	// blocks as [pc, next, target, ops]; an op is [name, imm, a, b, c]
	type B = [number, number, number, [string, number, number?, number?, number?][]];
	function build(blocks: B[], region: string, args: string[], env: Record<string, string> = {}) {
		const dir = mkdtempSync(join(tmpdir(), 'lift-'));
		const hot = join(dir, 'd.hot');
		const text = ['arch 0'];
		for (const [pc, next, target, ops] of blocks) {
			text.push(
				`block ${pc.toString(16)} ${next.toString(16)} ${target.toString(16)} ${ops.length} 5`
			);
			for (const [name, imm, a = 0, b = 0, c = 0] of ops)
				text.push(`${op[name]} 8 ${a} ${b} ${c} ${imm}`);
		}
		writeFileSync(hot, `${text.join('\n')}\n`);
		const out = join(dir, 'out.c');
		const run = spawnSync(
			process.execPath,
			[
				'--no-warnings',
				'--experimental-strip-types',
				'experiments/aot-oracle/scripts/lift.ts',
				'--temps',
				'--windows',
				'--regs',
				'--only=0',
				...args,
				out,
				'1',
				region.startsWith('#') ? `${hot}${region}` : `${hot}@${region}`
			],
			{ env: { ...process.env, ...env }, encoding: 'utf8' }
		);
		return {
			status: run.status,
			stderr: run.stderr,
			c: run.status === 0 ? readFileSync(out, 'utf8') : ''
		};
	}
	// the checked copy of a block (S<n>) repeats the fast one
	const kinds = (c: string) =>
		[...c.split(/^S0: \{/m)[0]!.matchAll(/aot_lflags\(&f, (\d+),/g)].map((m) => Number(m[1]));

	// A computes flags and falls into C, which is in the dump but outside the region
	const into = (a: B[3], c: B[3]): B[] => [
		[0x1000, 0x3000, 0, a],
		[0x3000, 0x3001, 0, c]
	];
	const lifted = (blocks: B[], args: string[], env?: Record<string, string>) => {
		const r = build(blocks, '0x1000-0x2000', args, env);
		expect(r.status).toBe(0);
		return kinds(r.c);
	};

	it('drops the flag writes nothing reads by default, and --flags=all keeps every one', () => {
		const blocks = into(
			[
				['FLAGS', ADD],
				['FLAGS', SUB]
			],
			[
				['FLAGS', ADD],
				['JMP', 0]
			]
		);
		expect(lifted(blocks, [])).toEqual(lifted(blocks, ['--flags=live']));
		expect(lifted(blocks, ['--flags=all'])).toEqual([ADD, SUB]);
	});

	it('drops a write that a later write in the block covers, and keeps the one a branch reads', () => {
		const blocks = into(
			[
				['FLAGS', ADD],
				['FLAGS', SUB],
				['BR', Z]
			],
			[
				['LD', 0],
				['JMP', 0]
			]
		);
		expect(lifted(blocks, ['--flags=live'])).toEqual([SUB]);
	});

	it('keeps a write before a load, a fault point, and drops it under --identity', () => {
		const blocks = into(
			[
				['FLAGS', ADD],
				['LD', 0, 1, 2],
				['FLAGS', SUB],
				['BR', Z]
			],
			[
				['LD', 0],
				['JMP', 0]
			]
		);
		expect(lifted(blocks, ['--flags=live'])).toEqual([ADD, SUB]);
		expect(lifted(blocks, ['--flags=live', '--identity'])).toEqual([SUB]);
		expect(lifted(blocks, ['--flags=live'], { LIFT_MUTATE: 'faultdead' })).toEqual([SUB]);
	});

	it('drops the last write when the exit lands on a block that writes all five first', () => {
		const kills = into(
			[['FLAGS', SUB]],
			[
				['FLAGS', ADD],
				['JMP', 0]
			]
		);
		expect(lifted(kills, ['--flags=live'])).toEqual([]);
		const reads = into(
			[['FLAGS', SUB]],
			[
				['LD', 0],
				['FLAGS', ADD],
				['JMP', 0]
			]
		);
		expect(lifted(reads, ['--flags=live'])).toEqual([SUB]);
		const branch = into(
			[['FLAGS', SUB]],
			[
				['BR', Z],
				['FLAGS', ADD],
				['JMP', 0]
			]
		);
		expect(lifted(branch, ['--flags=live'])).toEqual([SUB]);
	});

	it('keeps the last write when the exit target is not in the dump', () => {
		const r = build([[0x1000, 0x3000, 0, [['FLAGS', SUB]]]], '0x1000-0x2000', ['--flags=live']);
		expect(kinds(r.c)).toEqual([SUB]);
	});

	it('counts a read before a write against it: a carry-in keeps the write that feeds it', () => {
		const used = into(
			[
				['FLAGS', ADD],
				['FLAGS', ADC],
				['BR', Z]
			],
			[
				['LD', 0],
				['JMP', 0]
			]
		);
		expect(lifted(used, ['--flags=live'])).toEqual([ADD, ADC]);
		const unused = into(
			[
				['FLAGS', ADD],
				['FLAGS', ADC]
			],
			[
				['FLAGS', ADD],
				['JMP', 0]
			]
		);
		expect(lifted(unused, ['--flags=live'])).toEqual([]);
	});

	it('follows flags across a block edge inside the region', () => {
		const two: B[] = [
			[0x1000, 0x2000, 0, [['FLAGS', SUB]]],
			[0x2000, 0x3000, 0, [['BR', Z]]],
			[
				0x3000,
				0x3001,
				0,
				[
					['LD', 0],
					['JMP', 0]
				]
			]
		];
		const r = build(two, '0x1000-0x3000', ['--flags=live']);
		expect(kinds(r.c)).toEqual([SUB]);
	});

	it('is unsound on purpose under LIFT_MUTATE=exitdead: an exit no longer reads the flags', () => {
		const blocks = into(
			[['FLAGS', SUB]],
			[
				['LD', 0],
				['JMP', 0]
			]
		);
		expect(lifted(blocks, ['--flags=live'], { LIFT_MUTATE: 'exitdead' })).toEqual([]);
	});

	it('--flags=none keeps only the writes a later op of the region reads', () => {
		const blocks = into(
			[
				['FLAGS', ADD],
				['LD', 0, 1, 2],
				['FLAGS', SUB],
				['BR', Z],
				['FLAGS', ADD]
			],
			[
				['LD', 0],
				['JMP', 0]
			]
		);
		expect(lifted(blocks, ['--flags=none'])).toEqual([SUB]);
	});

	it('leaves the output alone when a dump has no flag writes', () => {
		const blocks = into([['MOVI', 7, 1]], [['JMP', 0]]);
		const base = build(blocks, '0x1000-0x2000', []).c;
		expect(build(blocks, '0x1000-0x2000', ['--flags=live']).c).toBe(base);
		expect(build(blocks, '0x1000-0x2000', ['--flags=none']).c).toBe(base);
	});

	it('takes all, live or none and nothing else', () => {
		for (const f of ['--flags=maybe', '--flags']) {
			const r = build(into([['FLAGS', ADD]], [['JMP', 0]]), '0x1000-0x2000', [f]);
			expect(r.status).not.toBe(0);
			expect(r.stderr).toContain('--flags takes all, live or none');
		}
	});

	it('runs every load and store through AOT_HOST under --identity, with no window or cache call', () => {
		const blocks = into(
			[
				['LD', 0, 1, 2],
				['ST', 8, 3, 2]
			],
			[['JMP', 0]]
		);
		const plain = build(blocks, '0x1000-0x2000', []).c;
		expect(plain).not.toContain('AOT_HOST');
		expect(plain).toContain('aot_win_at');
		const { c } = build(blocks, '0x1000-0x2000', ['--identity']);
		expect(c.match(/AOT_HOST\(/g)).toHaveLength(2);
		expect(c).not.toMatch(/kb_load_ic|kb_store_ic|kb_host_ic/);
	});

	it('reports each access under --classes and runs the checked ones plain under --plainchk', () => {
		// r1 is written before the access, so the access has no window and is checked one by one
		const blocks = into(
			[
				['ADD', 0, 1, 1, 2],
				['LD', 0, 3, 1],
				['ST', 0, 3, 1]
			],
			[['JMP', 0]]
		);
		const plain = build(blocks, '0x1000-0x2000', []).c;
		expect(plain).toContain('kb_load_ic');
		expect(plain).toContain('kb_store_ic');
		expect(plain).not.toMatch(/AOT_CLS|AOT_HOST/);
		const classes = build(blocks, '0x1000-0x2000', ['--classes']).c;
		expect(classes).toMatch(/AOT_CLS\(\d+, 2, 0, va, 8\);/);
		expect(classes).toMatch(/AOT_CLS\(\d+, 2, 1, va, 8\);/);
		const chk = build(blocks, '0x1000-0x2000', ['--plainchk']).c;
		expect(chk.match(/AOT_HOST\(/g)).toHaveLength(2);
		expect(chk).not.toMatch(/kb_load_ic|kb_store_ic/);
	});

	it('tests a bound checked site against its mapping first, in locals or as constants, and leaves a store site on a read-only mapping alone', () => {
		const blocks = into(
			[
				['ADD', 0, 1, 1, 2],
				['LD', 0, 3, 1],
				['ST', 0, 3, 1]
			],
			[['JMP', 0]]
		);
		const classes = build(blocks, '0x1000-0x2000', ['--classes']).c;
		const ld = Number(/AOT_CLS\((\d+), 2, 0, va, 8\);/.exec(classes)![1]);
		const st = Number(/AOT_CLS\((\d+), 2, 1, va, 8\);/.exec(classes)![1]);
		const count = join(mkdtempSync(join(tmpdir(), 'bind-')), 'c.count');
		const row = (start: string, end: string, prot: number, kind: number, st: number) =>
			`katybug cls: kind ${kind} st ${st} start ${start} end ${end} prot ${prot} bits 16 n 5000 straddle 0 cross 0`;
		const site = (id: number, st: number, map: string) =>
			`katybug site: id ${id} kind 2 st ${st} w 8 n 5000 page 0 same 0 multi 0 map ${map}`;
		writeFileSync(
			count,
			[
				row('100000', '120000', 3, 2, 0),
				row('200000', '210000', 1, 2, 1),
				site(ld, 0, '100000'),
				site(st, 1, '200000')
			].join('\n')
		);
		const locals = build(blocks, '0x1000-0x2000', [`--bind=${count}`]);
		expect(locals.stderr).toContain('--bind: 1 checked sites in 1 mappings');
		expect(locals.c).toContain('uint64_t flo0 = aot_flat[0][0], fsp0 = aot_flat[0][1];');
		expect(locals.c).toContain('va - flo0 <= fsp0 - 8');
		expect(locals.c).toContain('aot_flat[0][1] = 0x20000ull;');
		expect(locals.c).toContain('kb_load_ic');
		expect(locals.c).toContain('kb_store_ic');
		expect(locals.c).not.toMatch(/memcpy\(fh0/);
		const consts = build(blocks, '0x1000-0x2000', [`--bind=${count}`, '--bindconst']).c;
		expect(consts).toContain('va - 0x100000ull <= 0x20000ull - 8');
		expect(consts).not.toContain('aot_flat');
		const exit = build(blocks, '0x1000-0x2000', [`--bind=${count}`, '--bindexit']).c;
		expect(exit).toMatch(
			/va - flo0 <= fsp0 - 8, 1\)\) memcpy\(&v, fh0 \+ \(va - flo0\), 8\); else \{ cpu->ipc/
		);
		expect(exit).not.toContain('kb_load_ic');
		expect(exit).toContain('kb_store_ic');
		const none = build(blocks, '0x1000-0x2000', []).c;
		expect(none).not.toMatch(/flo0|aot_flat/);
		for (const f of ['--bindconst', '--bindexit']) {
			const bad = build(blocks, '0x1000-0x2000', [f]);
			expect(bad.status).not.toBe(0);
			expect(bad.stderr).toContain('need --bind=');
		}
	});

	it('finds the mappings of --flat again at run time, and binds only sites on one-block mappings with the right they need', () => {
		const blocks = into(
			[
				['ADD', 0, 1, 1, 2],
				['LD', 0, 3, 1],
				['ST', 0, 3, 1]
			],
			[['JMP', 0]]
		);
		const classes = build(blocks, '0x1000-0x2000', ['--classes']).c;
		const ld = Number(/AOT_CLS\((\d+), 2, 0, va, 8\);/.exec(classes)![1]);
		const st = Number(/AOT_CLS\((\d+), 2, 1, va, 8\);/.exec(classes)![1]);
		const dir = mkdtempSync(join(tmpdir(), 'flat-'));
		const census = (name: string, ldBits: number, stProt: number) => {
			const file = join(dir, name);
			const row = (start: string, end: string, prot: number, bits: number, st: number) =>
				`katybug cls: kind 2 st ${st} start ${start} end ${end} prot ${prot} bits ${bits} n 5000 straddle 0 cross 0`;
			const site = (id: number, st: number, map: string) =>
				`katybug site: id ${id} kind 2 st ${st} w 8 n 5000 page 0 same 0 multi 0 map ${map}`;
			writeFileSync(
				file,
				[
					row('100000', '120000', 3, ldBits, 0),
					row('300000', '310000', stProt, 63, 1),
					site(ld, 0, '100000'),
					site(st, 1, '300000')
				].join('\n')
			);
			return file;
		};
		const flat = (file: string, env: Record<string, string> = {}) =>
			build(blocks, '0x1000-0x2000', ['--epochs', `--flat=${file}`], env);
		const ok = flat(census('ok.count', 63, 3));
		expect(ok.stderr).toContain('--flat: 2 checked sites in 2 mappings');
		expect(ok.c).toContain('{{0x100000ull, KB_R}, {0x300000ull, KB_W}}');
		expect(ok.c).toContain('kb_flat_open(cpu, aot_fhint[k][0]');
		expect(ok.c).toMatch(
			/\{ AOT_STAT\(ep_slow, 1\);[^}]*\} aot_flat_sync\(cpu\); \w+_ep = ep; \}/
		);
		// a site reads the table itself: no copy of the bounds at entry
		expect(ok.c).not.toMatch(/flo\d|fsp\d/);
		expect(ok.c).toContain('va - aot_flat[0].lo < aot_flat[0].lim');
		expect(ok.c).toContain('aot_flat[0].host + (va - aot_flat[0].lo)');
		expect(ok.c).toContain('va - aot_flat[1].lo < aot_flat[1].lim');
		expect(ok.c).toContain('aot_flat_mg != cpu->mapgen || !aot_flat_ok');
		expect(ok.c).toContain('kb_load_ic');
		expect(ok.c).toContain('kb_store_ic');
		expect(ok.c).not.toMatch(/<= aot_flat\[\d\]\.lim - 8/);
		expect(flat(census('pieces.count', 16, 3)).stderr).toContain(
			'--flat: 1 checked sites in 1 mappings'
		);
		expect(flat(census('wx.count', 63, 7)).stderr).toContain(
			'--flat: 1 checked sites in 1 mappings'
		);
		expect(flat(census('ro.count', 63, 1)).stderr).toContain(
			'--flat: 1 checked sites in 1 mappings'
		);
		expect(flat(census('ok.count', 63, 3), { LIFT_MUTATE: 'flatrights' }).c).toContain(
			'{{0x100000ull, KB_R}, {0x300000ull, KB_R}}'
		);
		expect(flat(census('ok.count', 63, 3), { LIFT_MUTATE: 'noflatsync' }).c).toContain(
			'__builtin_expect(aot_flat[0].lim == 0 || aot_flat[1].lim == 0 || !aot_flat_ok, 0)'
		);
		expect(flat(census('ok.count', 63, 3), { LIFT_MUTATE: 'flatlow32' }).c).toContain(
			'(uint32_t) (va - aot_flat[0].lo) < aot_flat[0].lim'
		);
		// a dump marked noflat keeps its sites on their caches and never makes the table again
		const off = build(blocks, '#0,noflat@0x1000-0x2000', [
			'--epochs',
			`--flat=${census('ok.count', 63, 3)}`
		]);
		expect(off.status).toBe(0);
		expect(off.stderr).toContain('--flat: 2 checked sites in 2 mappings');
		expect(off.c).not.toContain('aot_flat');
		expect(off.c).toContain('kb_load_ic');
		expect(off.c).toContain('kb_store_ic');
		const twoForms = build(blocks, '#0,1@0x1000-0x2000', []);
		expect(twoForms.status).not.toBe(0);
		expect(twoForms.stderr).toContain('a dump takes one form, noflat and prog=<name>');
		// --flatexit: a table site that misses leaves at its own instruction with no fault set, and has no cache
		const at = into(
			[
				['ADD', 0, 1, 1, 2],
				['PC', 0x1004],
				['LD', 0, 3, 1],
				['ST', 0, 3, 1]
			],
			[['JMP', 0]]
		);
		const exit = (env: Record<string, string> = {}) =>
			build(
				at,
				'0x1000-0x2000',
				['--epochs', `--flat=${census('ok.count', 63, 3)}`, '--flatexit'],
				env
			);
		const left = exit();
		const leaves = left.c;
		expect(left.stderr).toContain('--flat: 2 checked sites in 2 mappings');
		expect(leaves).toContain(
			'else { AOT_STAT(flat_miss, 1); kb_aot_miss = 1; cpu->ipc = 0x1004ull; pc = 0x1004ull; goto out; }'
		);
		expect(leaves).toContain('va - aot_flat[0].lo < aot_flat[0].lim');
		expect(leaves).toContain('va - aot_flat[1].lo < aot_flat[1].lim');
		expect(leaves).not.toMatch(/kb_load_ic|kb_store_ic|AOT_SLOW/);
		expect(leaves).not.toContain('cpu->fault = ');
		expect(exit({ LIFT_MUTATE: 'flatblock' }).c).toContain(
			'cpu->ipc = 0x1004ull; pc = 0x1000ull;'
		);
		const plain = exit({ LIFT_MUTATE: 'flatplain' }).c;
		expect(plain).not.toContain('va - aot_flat[0].lo < aot_flat[0].lim');
		expect(plain).toContain('__builtin_expect(1, 1)');
		expect(
			build(at, '0x1000-0x2000', [
				'--epochs',
				`--flat=${census('ok.count', 63, 3)}`,
				'--classes',
				'--flatexit'
			]).c
		).toMatch(/AOT_CLS\(\d+, 5, 0, va, 8\);/);
		const noflat = build(at, '0x1000-0x2000', ['--flatexit']);
		expect(noflat.status).not.toBe(0);
		expect(noflat.stderr).toContain('--flatexit needs --flat');
		const bad = build(blocks, '0x1000-0x2000', [`--flat=${census('ok.count', 63, 3)}`]);
		expect(bad.status).not.toBe(0);
		expect(bad.stderr).toContain('--flat needs --epochs');
		const both = build(blocks, '0x1000-0x2000', [
			'--epochs',
			`--flat=${census('ok.count', 63, 3)}`,
			`--bind=${census('ok.count', 63, 3)}`
		]);
		expect(both.status).not.toBe(0);
		expect(both.stderr).toContain('replaces --bind');
	});

	it('resolves a window that holds a store for writing and one that only loads for reading', () => {
		const stores = into(
			[
				['LD', 0, 1, 2],
				['ST', 8, 3, 2]
			],
			[['JMP', 0]]
		);
		const rw = build(stores, '0x1000-0x2000', []).c;
		expect(rw).toMatch(/aot_win_at\(cpu, q, &r0_wl\[\d+\], va, \d+u, KB_W\)/);
		expect(rw).not.toMatch(/aot_win_at\([^)]*KB_R\)/);
		const loads = build(into([['LD', 0, 1, 2]], [['JMP', 0]]), '0x1000-0x2000', []).c;
		expect(loads).toMatch(/aot_win_at\(cpu, q, &r0_wl\[\d+\], va, \d+u, KB_R\)/);
		expect(loads).not.toContain('KB_W');
		const mutant = build(stores, '0x1000-0x2000', [], { LIFT_MUTATE: 'storeread' }).c;
		expect(mutant).not.toContain('KB_W');
	});
});

describe('lift tables', () => {
	const files = (texts: string[]) => {
		const dir = mkdtempSync(join(tmpdir(), 'lift-'));
		return {
			dir,
			paths: texts.map((t, k) => {
				const p = join(dir, `d${k}.hot`);
				writeFileSync(p, t);
				return p;
			})
		};
	};
	const run = (
		flags: string[],
		specs: string[],
		texts: string[],
		env: Record<string, string> = {}
	) => {
		const { dir, paths } = files(texts);
		const out = join(dir, 'out.c');
		const r = spawnSync(
			process.execPath,
			[
				'--no-warnings',
				'--experimental-strip-types',
				'experiments/aot-oracle/scripts/lift.ts',
				...flags,
				out,
				'1',
				...specs.map((s) => s.replace(/D(\d)/g, (_, k) => paths[Number(k)]!))
			],
			{ env: { ...process.env, ...env }, encoding: 'utf8' }
		);
		return {
			status: r.status,
			stderr: r.stderr,
			c: r.status === 0 ? readFileSync(out, 'utf8') : ''
		};
	};
	const withPcs = (pcs: string | undefined) =>
		[
			'arch 0',
			'block 1000 1006 0 2 1',
			`${op.LD} 8 1 2 0 0`,
			`${op.ADD} 8 3 3 4 0`,
			...(pcs ? [`pcs ${pcs}`] : []),
			''
		].join('\n');

	it('puts each block of a dump with instruction offsets in the table and compares them when attaching', () => {
		const { c } = run(['--temps', '--windows'], ['D0'], [withPcs('2 5')]);
		expect(c).toContain('static const uint32_t r0_p0[] = {2u, 5u};');
		expect(c).toMatch(
			/aot_table\[\] = \{\n\t\{0x1000ull?, 0x1006ull?, 0x0ull?, 2, 0, 0, r0_i0, r0_p0\}/
		);
		expect(c).toContain('memcmp(e->pcs, b->pcs, (size_t) e->n * sizeof *e->pcs)');
	});

	it('leaves a block of a dump with no offsets without a list', () => {
		const { c } = run(['--temps', '--windows'], ['D0'], [withPcs(undefined)]);
		expect(c).not.toContain('r0_p0');
		expect(c).toMatch(/r0_i0, NULL\}/);
	});

	it('takes the form of each dump from its own #form, and points aot_run at that body', () => {
		const { c } = run(
			['--temps', '--windows', '--regs', '--slots'],
			['D0#0', 'D1#1'],
			[withPcs('0 0'), withPcs('0 0')]
		);
		expect(c.match(/^static uint64_t r\d+_run\(/gm)).toHaveLength(2);
		expect(c).not.toMatch(/aot_runp|aot_runs|aot_regs|r\dp_run/);
		expect(c.split('uint64_t gfs =').length - 1).toBe(1);
	});

	it('takes the one form of every dump from --only, and refuses a form on some dumps only', () => {
		const flags = ['--temps', '--windows', '--regs'];
		expect(
			run([...flags, '--only=0'], ['D0', 'D1#1'], [withPcs('0 0'), withPcs('0 0')]).status
		).toBe(0);
		const some = run(flags, ['D0', 'D1#1'], [withPcs('0 0'), withPcs('0 0')]);
		expect(some.status).not.toBe(0);
		expect(some.stderr).toContain('needs every dump to have one');
		expect(run(flags, ['D0#3'], [withPcs('0 0')]).status).not.toBe(0);
		const noRegs = run(['--temps', '--windows'], ['D0#1'], [withPcs('0 0')]);
		expect(noRegs.status).not.toBe(0);
		expect(noRegs.stderr).toContain('--only=1 needs --regs');
	});

	it('calls only a region of its own dump, though another dump has a block at that pc', () => {
		const a = dump('JMP');
		const b = ['arch 0', 'block 2000 2001 0 1 1', `${op.ADD} 8 5 5 6 0`, ''].join('\n');
		const { c } = run(
			['--temps', '--windows', '--regs', '--calls'],
			['D1@0x2000-0x2001', 'D0@0x1000-0x2000', 'D0@0x2000-0x2001'],
			[a, b]
		);
		expect(c).toContain('pc = r2p_go(cpu, 0x2000ull, &io);');
		expect(c).not.toContain('r0p_go(cpu, 0x2000ull');
	});

	it('lists the owner of a pc first though a region it calls holds the pc too, and attaches both', () => {
		// A (0x1000) falls into B (0x2000), which falls into C (0x3000); r0 holds A and B, r1 holds B and C
		const text = [
			'arch 0',
			'block 1000 2000 0 1 1',
			`${op.ADD} 8 1 1 2 0`,
			'block 2000 3000 0 1 1',
			`${op.ADD} 8 3 3 4 0`,
			'block 3000 3001 0 2 1',
			`${op.ADD} 8 5 5 6 0`,
			`${op.JMP} 8 0 ${T5} 0 0`,
			''
		].join('\n');
		const { c } = run(
			['--temps', '--windows', '--regs', '--calls'],
			['D0@0x1000-0x2001', 'D0@0x2000-0x3001'],
			[text]
		);
		// r1 is emitted first, as r0 calls it
		expect(c.indexOf('r1p_go(struct kb_cpu* cpu')).toBeLessThan(
			c.indexOf('r0p_run(struct kb_cpu* cpu')
		);
		expect(c).toContain('pc = r1p_go(cpu, 0x3000ull, &io);');
		const rows = c.split('\n').filter((l) => l.startsWith('\t{0x2000ull,'));
		expect(rows).toHaveLength(2);
		expect(rows[0]).toMatch(/, 0, \d+, r0_i\d+,/);
		expect(rows[1]).toMatch(/, 1, \d+, r1_i\d+,/);
		expect(c.slice(c.indexOf('void kb_aot_attach'))).not.toContain('return;');
		// a fault in the callee leaves the caller, which holds the block the callee faulted in
		expect(c).toContain('if (__builtin_expect(cpu->fault != NULL, 0)) goto out;');
	});

	it('breaks a cycle between regions on the edge fewer block runs take', () => {
		// A (0x1000, 1 run) falls into B (0x2000, 100 runs), which branches back to A
		const text = [
			'arch 0',
			'block 1000 2000 0 1 1',
			`${op.ADD} 8 1 1 2 0`,
			'block 2000 3000 1000 2 100',
			`${op.ADD} 8 3 3 4 0`,
			`${op.BR} 8 0 0 0 0`,
			''
		].join('\n');
		const lifted = (env: Record<string, string> = {}) =>
			run(
				['--temps', '--windows', '--regs', '--calls'],
				['D0@0x1000-0x1001', 'D0@0x2000-0x2001'],
				[text],
				env
			);
		const cutAt = (runs: number) =>
			`--calls: 1 edges into another region left to the interpreter to break a cycle between regions, blocks that take them ran ${runs} times`;
		const weighed = lifted();
		expect(weighed.stderr).toContain(cutAt(1));
		expect(weighed.c).toContain('pc = r0p_go(cpu, 0x1000ull, &io);');
		expect(weighed.c).not.toContain('r1p_go(cpu, 0x2000ull');
		// the old rule cuts where a walk from the first region closes the cycle
		const walked = lifted({ LIFT_MUTATE: 'oldcalls' });
		expect(walked.stderr).toContain(cutAt(100));
		expect(walked.c).toContain('pc = r1p_go(cpu, 0x2000ull, &io);');
	});

	it('calls both ways out of line, returning to a region above that holds the block, and the file compiles', () => {
		const text = [
			'arch 0',
			'block 1000 2000 0 1 1',
			`${op.ADD} 8 1 1 2 0`,
			'block 2000 3000 1000 2 100',
			`${op.ADD} 8 3 3 4 0`,
			`${op.BR} 8 0 0 0 0`,
			''
		].join('\n');
		const lifted = (env: Record<string, string> = {}) =>
			run(
				['--temps', '--windows', '--regs', '--calls', '--noinline', '--epochs'],
				['D0@0x1000-0x1001', 'D0@0x2000-0x2001'],
				[text],
				env
			);
		const both = lifted();
		expect(both.stderr).toContain('--calls: 0 edges');
		expect(both.c).toContain('pc = r0p_go(cpu, 0x1000ull, &io);');
		expect(both.c).toContain('pc = r1p_go(cpu, 0x2000ull, &io);');
		// each frame knows the regions above it, and an edge into one of them returns instead of calling
		expect(both.c).toContain('uint32_t am = (io ? io->am : 0) | 0x1u;');
		expect(both.c).toContain(', .am = am};');
		expect(both.c).toMatch(/AOT_CONTINUE\(r1_ok\[0\], 0\) && !\(am & 0x2u\)\) goto K0_2000;/);
		// the region called before it is emitted is declared first
		expect(both.c).toMatch(
			/static __attribute__\(\(noinline\)\) uint64_t r\dp_go\(struct kb_cpu\* cpu, uint64_t pc, struct r\d_io\* io\);/
		);
		const dir = mkdtempSync(join(tmpdir(), 'lift-'));
		const file = join(dir, 'both.c');
		writeFileSync(file, both.c);
		const cc = spawnSync('clang', [
			'-fsyntax-only',
			'-std=c11',
			'-D_DEFAULT_SOURCE',
			'-D_DARWIN_C_SOURCE',
			'-DKB_AOT',
			'-DKB_EPOCH=1',
			'-Isrc/gmux/katybug',
			file
		]);
		expect(cc.stderr.toString()).toBe('');
		expect(cc.status).toBe(0);
		expect(lifted({ LIFT_MUTATE: 'onecall' }).stderr).toContain('--calls: 1 edges');
	});

	it('gives the hottest of more than 32 calling regions a bit each and shares only between the coolest', () => {
		// 34 one-block regions in a chain, each calling the next, so all of them can be on the stack at once; the last is hottest
		const pc = (k: number) => ((k + 1) * 0x1000).toString(16);
		const text = [
			'arch 0',
			...Array.from({ length: 34 }, (_, k) => [
				`block ${pc(k)} ${pc(k + 1)} 0 1 ${k + 1}`,
				`${op.ADD} 8 1 1 2 0`
			]).flat(),
			''
		].join('\n');
		const lifted = (env: Record<string, string> = {}) =>
			run(
				['--temps', '--windows', '--regs', '--calls', '--noinline', '--epochs'],
				Array.from(
					{ length: 34 },
					(_, k) => `D0@0x${pc(k)}-0x${((k + 1) * 0x1000 + 1).toString(16)}`
				),
				[text],
				env
			);
		// the first region is only entered from the interpreter, so it is a _run function with no io
		const am = (c: string, r: number) =>
			/uint32_t am = (?:\(io \? io->am : 0\) \| )?(0x[0-9a-f]+u);/.exec(
				c.slice(
					c.search(
						new RegExp(
							`uint64_t r${r}p_(go|run)\\(struct kb_cpu\\* cpu, uint64_t pc[^;]*\\{`
						)
					)
				)
			)?.[1];
		const heat = lifted();
		expect(heat.stderr).toContain(
			'--calls: 34 regions call or are called, 2 share a bit with a region they can meet'
		);
		expect(am(heat.c, 33)).toBe('0x1u');
		expect(am(heat.c, 2)).toBe('0x80000000u');
		expect(am(heat.c, 1)).toBe('0x80000000u');
		expect(am(heat.c, 0)).toBe('0x40000000u');
		const mod = lifted({ LIFT_MUTATE: 'modbits' });
		expect(mod.stderr).not.toContain('regions call or are called');
		expect(am(mod.c, 33)).toBe('0x2u');
	});

	it('takes the dumps that share a prog name as one program, as --same-program takes them all', () => {
		const d0 = [
			'arch 0',
			'block 1000 2000 0 1 1',
			`${op.ADD} 8 1 1 2 0`,
			'block 2000 3000 0 1 1',
			`${op.ADD} 8 3 3 4 0`,
			''
		];
		const d1 = [
			'arch 0',
			'block 2000 3000 0 1 1',
			`${op.ADD} 8 3 3 4 0`,
			'block 3000 3004 2000 2 1',
			`${op.ADD} 8 5 5 6 0`,
			`${op.BR} 8 0 0 0 0`,
			''
		];
		const lifted = (prog: string) =>
			run(
				['--temps', '--windows', '--regs', '--calls'],
				[`D0#1${prog}@0x1000-0x2001`, `D1#1${prog}@0x2000-0x3001`],
				[d0.join('\n'), d1.join('\n')]
			);
		const same = lifted(',prog=s');
		expect(same.status).toBe(0);
		expect(same.c).toContain('pc = r1_go(cpu, 0x3000ull, &io);');
		expect(lifted('').c).not.toContain('r1_go(cpu, 0x3000ull');
		expect(run(['--temps'], ['D0#1,prog=@0x1000-0x2001'], [d0.join('\n')]).stderr).toContain(
			'a dump takes one form'
		);
	});

	it('calls another dump of the same program for a block it does not hold, and never for one it holds', () => {
		// D0: A (0x1000) falls into B (0x2000); D1: B falls into C (0x3000), which branches back to B
		const d0 = [
			'arch 0',
			'block 1000 2000 0 1 1',
			`${op.ADD} 8 1 1 2 0`,
			'block 2000 3000 0 1 1',
			`${op.ADD} 8 3 3 4 0`,
			''
		];
		const d1 = [
			'arch 0',
			'block 2000 3000 0 1 1',
			`${op.ADD} 8 3 3 4 0`,
			'block 3000 3004 2000 2 1',
			`${op.ADD} 8 5 5 6 0`,
			`${op.BR} 8 0 0 0 0`,
			''
		];
		const lifted = (flags: string[], env: Record<string, string> = {}) =>
			run(
				['--temps', '--windows', '--regs', '--calls', ...flags],
				['D0@0x1000-0x2001', 'D1@0x2000-0x3001'],
				[d0.join('\n'), d1.join('\n')],
				env
			);
		const same = lifted(['--same-program']);
		expect(same.c).toContain('pc = r1p_go(cpu, 0x3000ull, &io);');
		// C's branch back to B is a goto in r1's own copy, so r0 is never called and no cycle is cut
		expect(same.c).not.toContain('struct r0_io');
		expect(same.stderr).toContain('--calls: 0 edges');
		const rows = same.c.split('\n').filter((l) => l.startsWith('\t{0x2000ull,'));
		expect(rows[0]).toMatch(/, 0, \d+, r0_i\d+,/);
		expect(rows[1]).toMatch(/, 1, \d+, r1_i\d+,/);
		expect(lifted(['--same-program'], { LIFT_MUTATE: 'oldcalls' }).stderr).toContain(
			'--calls: 1 edges'
		);
		// without the flag a pc names a block of its own dump only
		expect(lifted([]).c).not.toContain('r1p_go(cpu, 0x3000ull');
	});
});

describe('lift --clone', () => {
	// A (0x1000) pushes the return address 0x3000 and calls B (0x2000), which returns through a register; C (0x3000) is where
	// the call comes back to, in a region of its own
	const dumpOf = (arch: number, end = 'JMP') =>
		[
			`arch ${arch}`,
			'block 1000 1010 2000 4 100000',
			`${op.MOVI} 8 37 0 0 0x3000`,
			`${op.ST} 8 37 4 0 0`,
			`${op.MOVI} 8 38 0 0 0x2000`,
			`${op.JMP} 8 0 38 0 0`,
			'block 2000 2001 0 2 100000',
			`${op.ADD} 8 3 3 4 0`,
			`${op.JMP} 8 0 5 0 0`,
			'block 3000 3004 0 2 100000',
			`${op.ADD} 8 3 3 4 0`,
			`${op[end]} 8 0 ${end === 'JMP' ? 5 : 0} 0 0`,
			''
		].join('\n');
	const lift = (flags: string[], env: Record<string, string> = {}, arch = 0, end = 'JMP') => {
		const dir = mkdtempSync(join(tmpdir(), 'lift-'));
		const hot = join(dir, 'd.hot');
		writeFileSync(hot, dumpOf(arch, end));
		const out = join(dir, 'out.c');
		const r = spawnSync(
			process.execPath,
			[
				'--no-warnings',
				'--experimental-strip-types',
				'experiments/aot-oracle/scripts/lift.ts',
				'--temps',
				'--windows',
				'--regs',
				'--calls',
				'--noinline',
				...flags,
				out,
				'1',
				`${hot}@0x1000-0x1010`,
				`${hot}@0x2000-0x2001`,
				`${hot}@0x3000-0x3004`
			],
			{ env: { ...process.env, ...env }, encoding: 'utf8' }
		);
		expect(r.status).toBe(0);
		return { c: readFileSync(out, 'utf8'), stderr: r.stderr };
	};
	const rows = (c: string) => c.split('\n').filter((l) => l.startsWith('\t{0x3000ull,'));
	const adds = (c: string) => c.split('g3 = g3 + g4;').length - 1;

	it('leaves the return of the call for the interpreter without it', () => {
		const { c, stderr } = lift([]);
		expect(stderr).not.toContain('--clone');
		expect(rows(c)).toHaveLength(1);
		expect(c).not.toContain('pc == 0x3000ull');
		// every region that holds a block is attached, copies or not; the first listed runs the entry
		expect(c).toContain('if (!b->aot)');
		expect(c.slice(c.indexOf('void kb_aot_attach'))).not.toContain('return;');
	});

	it('copies the block the call returns to, and continues there when the callee returns', () => {
		const { c, stderr } = lift(['--clone']);
		expect(stderr).toContain(
			'--clone: region 0 returns to 0x3000 100000 times, copied 1 blocks, 2 IR ops'
		);
		expect(stderr).toContain('--clone: 1 tails, 1 blocks, 2 IR ops copied into 1 regions');
		expect(c).toMatch(/if \(pc == 0x3000ull && AOT_CONTINUE\(r0_ok\[1\], 0\)\) goto B1;/);
	});

	it('lists the region that owns the pc first and attaches every copy, the owner running the entry', () => {
		const { c } = lift(['--clone']);
		const r = rows(c);
		expect(r).toHaveLength(2);
		expect(r[0]).toContain('2, 2, 0, r2_i0');
		expect(r[1]).toContain('2, 0, 1, r0_i1');
		expect(c).toContain(
			'\t\tif (!b->aot) b->aot = aot_regs() ? aot_runp[e->region] : aot_run[e->region];'
		);
		const attach = c.slice(c.indexOf('void kb_aot_attach'));
		expect(attach).not.toContain('return;');
	});

	it('takes the minimum number of runs and the most IR ops it is given', () => {
		expect(lift(['--clone=100001']).stderr).toContain('--clone: 0 tails');
		expect(lift(['--clone=100000']).stderr).toContain('--clone: 1 tails');
		expect(lift(['--clone=1:1']).stderr).toContain('--clone: 0 tails');
		expect(lift(['--clone=1:2']).stderr).toContain('--clone: 1 tails');
	});

	it('leaves the output as it was when nothing is copied', () => {
		expect(lift(['--clone=100001']).c).toBe(lift([]).c);
		expect(lift(['--clone'], {}, 1).c).toBe(lift([], {}, 1).c);
	});

	it('does not copy for a dump that is not x86-64', () => {
		const { c, stderr } = lift(['--clone'], {}, 1);
		expect(stderr).toContain('--clone: 0 tails');
		expect(rows(c)).toHaveLength(1);
	});

	it('does not copy a block with a syscall, which would make the region that holds it uncallable', () => {
		const { c, stderr } = lift(['--clone'], {}, 0, 'SYSCALL');
		expect(stderr).toContain('--clone: 0 tails');
		expect(rows(c)).toHaveLength(1);
	});

	it('does not count a copy as a call into its owner', () => {
		const { c } = lift(['--clone']);
		expect(c).not.toContain('r2p_go(cpu, 0x3000ull');
		expect(c).not.toContain('K0_3000');
	});

	it('is unsound or slower on purpose under the mutants', () => {
		const base = lift(['--clone']).c;
		const skip = lift(['--clone'], { LIFT_MUTATE: 'cloneskip' }).c;
		expect(rows(skip)).toHaveLength(1);
		expect(adds(skip)).toBe(adds(base));
		const state = lift(['--clone'], { LIFT_MUTATE: 'clonestate' }).c;
		expect(rows(state)).toHaveLength(2);
		expect(adds(state)).toBe(adds(base) - 2);
	});
});

describe('lift string moves', () => {
	// rsi, rdi, rcx and rax in locals, then a movsb and a rep stosq; or the two string ops alone
	const string = [`${op.X86STR} 1 0 0 0 0`, `${op.X86STR} 8 0 0 1 1`];
	const text = [
		'arch 0',
		'block 1000 1004 0 4 5',
		`${op.ADD} 8 6 6 7 0`,
		`${op.ADD} 8 1 1 0 0`,
		...string,
		''
	].join('\n');
	const alone = ['arch 0', 'block 1000 1004 0 2 5', ...string, ''].join('\n');
	const compiles = (c: string) => {
		const dir = mkdtempSync(join(tmpdir(), 'lift-'));
		const file = join(dir, 'str.c');
		writeFileSync(file, c);
		const cc = spawnSync('clang', [
			'-fsyntax-only',
			'-std=c11',
			'-D_DEFAULT_SOURCE',
			'-D_DARWIN_C_SOURCE',
			'-DKB_AOT',
			'-DKB_EPOCH=1',
			'-DKB_COUNT',
			'-Isrc/gmux/katybug',
			file
		]);
		expect(cc.stderr.toString()).toBe('');
		expect(cc.status).toBe(0);
	};

	it('runs one element through the load and store caches, and calls string on a miss or a longer rep', () => {
		const { c } = liftDump(text, ['--temps', '--windows', '--regs', '--epochs']);
		const movs =
			'\tif (aot_str1(cpu, 0, 1, g6, g7, 0)) { g7 += df ? (uint64_t) -1 : 1u; g6 += df ? (uint64_t) -1 : 1u; AOT_STAT(str_in, 1); } else { AOT_STAT(str_call, 1);';
		const stos =
			'\tif (!g1) AOT_STAT(str_in, 1); else if (g1 == 1 && aot_str1(cpu, 1, 8, g6, g7, g0)) { g7 += df ? (uint64_t) -8 : 8u; g1 = 0; AOT_STAT(str_in, 1); } else { AOT_STAT(str_call, 1);';
		// the plain and the precise form, each with string behind the miss
		expect(c.split(movs)).toHaveLength(3);
		expect(c.split(stos)).toHaveLength(3);
		expect(c).toMatch(
			/AOT_STAT\(str_call, 1\);\n(\t[^\n]*\n)*?\tkb_aot_string\(cpu, 0, 1, 0\);/
		);
		const strcall = liftDump(text, ['--temps', '--windows', '--regs', '--epochs'], {
			LIFT_MUTATE: 'strcall'
		}).c;
		expect(strcall).not.toContain('aot_str1');
		expect(strcall.split('kb_aot_string(cpu, 1, 8, 1);')).toHaveLength(3);
		compiles(c);
	});

	it('reads a register the region holds only for string where string reads it', () => {
		const { c } = liftDump(alone, ['--temps', '--windows', '--regs', '--epochs']);
		expect(c).toContain(
			'\tif (aot_str1(cpu, 0, 1, cpu->r[6], cpu->r[7], 0)) { cpu->r[7] += df ? (uint64_t) -1 : 1u;'
		);
		expect(c).toContain(
			'\tif (!cpu->r[1]) AOT_STAT(str_in, 1); else if (cpu->r[1] == 1 && aot_str1(cpu, 1, 8, cpu->r[6], cpu->r[7], '
		);
		compiles(c);
	});
});

describe('lift --lines', () => {
	it('adds only #line lines, and writes the category as the file and the guest pc as the line', () => {
		const plain = lift([]).c;
		const lines = lift(['--lines']).c;
		expect(plain).not.toContain('#line');
		expect(
			lines
				.split('\n')
				.filter((l) => !l.startsWith('#line '))
				.join('\n')
		).toBe(plain);
		expect(lines).toMatch(/#line 4096 "arith"\n\t[^\n]*= [^\n]* \+ [^\n]*;\n/);
		expect(lines).toMatch(/#line 8192 "arith"\n/);
	});

	it('puts a branch under dispatch and a flag write under flags', () => {
		const lines = lift(['--lines'], {}, 'BRZ').c;
		expect(lines).toMatch(/#line \d+ "dispatch"\n[^\n]*goto/);
	});
});

describe('lift flags and dispatch', () => {
	it('keeps z, n and p as values that read back what aot_flags and aot_cond give', () => {
		const dir = mkdtempSync(join(tmpdir(), 'lift-'));
		const src = join(dir, 'lf.c');
		writeFileSync(
			src,
			`#include "aot.h"
static uint64_t s = 88172645463325252ull;
static uint64_t rnd(void) { s ^= s << 13; s ^= s >> 7; s ^= s << 17; return s; }
static const uint64_t edge[] = {0, 1, 0x7f, 0x80, 0xff, 0x7fff, 0x8000, 0xffff, 0x7fffffff, 0x80000000ull, 0xffffffffull,
	0x7fffffffffffffffull, 0x8000000000000000ull, ~0ull};
int main(void) {
	long n = 0, bad = 0;
	for (int kind = KB_F_ADD; kind <= KB_F_ROR; kind++)
		for (int w = 1; w <= 8; w *= 2)
			for (int i = 0; i < 4000; i++) {
				uint64_t a = i < 196 ? edge[i % 14] : rnd(), b = i < 196 ? edge[i / 14] : rnd() >> (rnd() & 63), r = i < 196 ? a - b : rnd();
				int in = (int) rnd();
				struct aot_fl f = {in & 1, (in >> 1) & 1, (in >> 2) & 1, (in >> 3) & 1, (in >> 4) & 1};
				struct aot_lf g = AOT_LF(f.n, f.z, f.c, f.v, f.p);
				aot_flags(&f, kind, a, b, r, w);
				aot_lflags(&g, kind, a, b, r, w);
				n++;
				bad += f.n != AOT_LN(g) || f.z != AOT_LZ(g) || f.c != g.c || f.v != g.v || f.p != AOT_LP(g);
				for (int c = 0; c < 32; c++) bad += aot_cond(&f, c) != aot_lcond(&g, c);
				uint64_t x0 = a, d0 = b, x1 = a, d1 = b;
				int e0 = aot_muldiv(&x0, &d0, &f, 4 + (i & 3), w, r | 1), e1 = aot_lmuldiv(&x1, &d1, &g, 4 + (i & 3), w, r | 1);
				bad += e0 != e1 || x0 != x1 || d0 != d1 || f.c != g.c || f.v != g.v;
			}
	printf("%ld %ld\\n", n, bad);
	return bad != 0;
}
`
		);
		const bin = join(dir, 'lf');
		const cc = spawnSync('clang', [
			'-std=c11',
			'-D_DEFAULT_SOURCE',
			'-DKB_AOT',
			'-O1',
			'-Isrc/gmux/katybug',
			'-o',
			bin,
			src
		]);
		expect(cc.stderr.toString()).toBe('');
		const run = spawnSync(bin, { encoding: 'utf8' });
		expect(run.stdout.trim()).toBe(`${21 * 4 * 4000} 0`);
		expect(run.status).toBe(0);
	});

	// one region of 24 blocks, each adding and going on to the next, the last jumping through a register
	const many = () => {
		const text = ['arch 0'];
		for (let k = 0; k < 24; k++) {
			const pc = 0x1000 + 0x40 * k;
			text.push(
				`block ${pc.toString(16)} ${(pc + 0x40).toString(16)} 0 ${k === 23 ? 2 : 1} 5`,
				`${op.ADD} 8 1 1 2 0`
			);
			if (k === 23) text.push(`${op.JMP} 8 0 ${T5} 0 0`);
		}
		return `${text.join('\n')}\n`;
	};

	it('switches a region of more than 16 blocks on a table of block numbers, one slot per pc', () => {
		const dir = mkdtempSync(join(tmpdir(), 'lift-'));
		const hot = join(dir, 'd.hot');
		writeFileSync(hot, many());
		const out = join(dir, 'out.c');
		const args = [
			'--no-warnings',
			'--experimental-strip-types',
			'experiments/aot-oracle/scripts/lift.ts',
			'--temps',
			'--windows',
			'--regs'
		];
		const run = spawnSync(process.execPath, [...args, out, '1', `${hot}@0x1000-0x1600`], {
			encoding: 'utf8'
		});
		expect(run.status).toBe(0);
		const c = readFileSync(out, 'utf8');
		const tab = /static const uint16_t r0_hs\[(\d+)\] = \{([\d,]+)\};/.exec(c);
		const sw = /switch \(r0_hs\[\(\(uint32_t\) pc \* (\d+)u\) >> (\d+)\]\) \{/.exec(c);
		expect(tab).not.toBeNull();
		expect(sw).not.toBeNull();
		const slots = tab![2]!.split(',').map(Number);
		expect(slots).toHaveLength(Number(tab![1]));
		const k = Number(sw![1]);
		const shift = Number(sw![2]);
		expect(1 << (32 - shift)).toBe(slots.length);
		// every block's pc lands on its own number, and each case checks the pc
		const cases = [
			...c.matchAll(
				/case (\d+): if \(pc == 0x([0-9a-f]+)ull && r0_ok\[(\d+)\]\) goto B(\d+); goto out;/g
			)
		];
		expect(new Set(cases.map((m) => Number.parseInt(m[2]!, 16)))).toEqual(
			new Set(Array.from({ length: 24 }, (_, j) => 0x1000 + 0x40 * j))
		);
		for (const [, n, pc, ok, to] of cases) {
			expect(slots[(Math.imul(Number.parseInt(pc!, 16), k) >>> 0) >>> shift]).toBe(Number(n));
			expect([Number(ok), Number(to)]).toEqual([Number(n) - 1, Number(n) - 1]);
		}
		expect(slots.filter((s) => s > 0)).toHaveLength(24);
		const cc = spawnSync('clang', [
			'-fsyntax-only',
			'-std=c11',
			'-D_DEFAULT_SOURCE',
			'-D_DARWIN_C_SOURCE',
			'-DKB_AOT',
			'-Isrc/gmux/katybug',
			out
		]);
		expect(cc.stderr.toString()).toBe('');
		// 16 blocks or fewer keep the switch on the pc
		const small = spawnSync(process.execPath, [...args, out, '1', `${hot}@0x1000-0x1400`], {
			encoding: 'utf8'
		});
		expect(small.status).toBe(0);
		expect(readFileSync(out, 'utf8')).toContain('\tswitch (pc) {');
	});
});

describe('lift --windows over several regions', () => {
	const load = (n: number) => [
		`${op.LD} 8 8 7 0 ${n}`,
		`${op.LD} 8 9 6 0 ${n + 8}`,
		`${op.JMP} 8 0 37 0 0`
	];
	const text = [
		'arch 0',
		'block 1000 2000 0 3 5',
		...load(16),
		'block 2000 3000 0 3 5',
		...load(32),
		'block 3000 3001 0 3 5',
		...load(48),
		''
	].join('\n');

	it('sizes each region window array by its own windows, not by the windows lifted before it', () => {
		const dir = mkdtempSync(join(tmpdir(), 'lift-'));
		const hot = join(dir, 'd.hot');
		writeFileSync(hot, text);
		const out = join(dir, 'out.c');
		const run = spawnSync(
			process.execPath,
			[
				'--no-warnings',
				'--experimental-strip-types',
				'experiments/aot-oracle/scripts/lift.ts',
				'--temps',
				'--windows',
				'--regs',
				out,
				'1',
				`${hot}@0x1000-0x2000`,
				`${hot}@0x2000-0x3000`,
				`${hot}@0x3000-0x3001`
			],
			{ encoding: 'utf8' }
		);
		expect(run.status).toBe(0);
		const c = readFileSync(out, 'utf8');
		expect(c).toContain('static struct kb_ic r0_win[2];');
		expect(c).toContain('static struct kb_ic r1_win[2];');
		expect(c).toContain('static struct kb_ic r2_win[2];');
		expect(run.stderr).toContain('6 windows');
	});
});

describe('lift windows across edges, constant jumps and exits', () => {
	// A (0x1000) loads 8 bytes at r5 + 8 and r5 + 16 and falls into B (0x1010), which loads r5 + 16 and branches back
	// to A or falls into C (0x1020); `write` makes A write r5 after its loads, so B's window is no longer A's
	const text = (write = false) =>
		[
			'arch 0',
			`block 1000 1010 0 ${write ? 4 : 3} 9`,
			`${op.LD} 8 1 5 0 8`,
			`${op.LD} 8 6 5 0 16`,
			`${op.ADD} 8 3 3 4 0`,
			...(write ? [`${op.ADD} 8 5 5 4 0`] : []),
			'block 1010 1020 1000 3 9',
			`${op.LD} 8 2 5 0 16`,
			`${op.ADD} 8 3 3 4 0`,
			`${op.BR} 8 0 0 0 0`,
			'block 1020 1021 0 2 5',
			`${op.ADD} 8 3 3 4 0`,
			`${op.JMP} 8 0 ${T5} 0 0`,
			''
		].join('\n');
	const run = (dump: string, env: Record<string, string> = {}, extra: string[] = []) => {
		const dir = mkdtempSync(join(tmpdir(), 'lift-'));
		const hot = join(dir, 'd.hot');
		writeFileSync(hot, dump);
		const out = join(dir, 'out.c');
		const r = spawnSync(
			process.execPath,
			[
				'--no-warnings',
				'--experimental-strip-types',
				'experiments/aot-oracle/scripts/lift.ts',
				'--temps',
				'--windows',
				'--regs',
				'--epochs',
				...extra,
				out,
				'1',
				`${hot}@0x1000-0x1fff`
			],
			{ env: { ...process.env, ...env }, encoding: 'utf8' }
		);
		expect(r.status).toBe(0);
		return { c: readFileSync(out, 'utf8'), out };
	};
	const syntax = (out: string) =>
		spawnSync('clang', [
			'-fsyntax-only',
			'-std=c11',
			'-D_DEFAULT_SOURCE',
			'-D_DARWIN_C_SOURCE',
			'-DKB_AOT',
			'-DKB_COUNT',
			'-DKB_EPOCH=1',
			'-Isrc/gmux/katybug',
			out
		]).stderr.toString();

	it('hands a block the window of the block before it when the root register is unchanged', () => {
		const { c, out } = run(text());
		// A's window starts 8 bytes before B's, so B takes A's pointer plus 8 and enters past its resolve
		expect(c).toContain(
			'{ if (AOT_CONTINUE(r0_ok[1], 0)) { hc1_0 = w0 + 8; goto H1; } pc = 0x1010ull; goto out; }'
		);
		expect(c).toMatch(
			/H1:\n\tic = r0_blk\[1\]->ic;\n\tAOT_COUNT_BLOCK\(r0_blk\[1\]\);\n\tw0 = hc1_0;\n\tAOT_STAT\(win_enter, 0\);\nT1: ;/
		);
		// B's window does not cover A's, so the branch back resolves A's again
		expect(c).toContain('if (AOT_CONTINUE(r0_ok[0], 1)) goto B0;');
		expect(syntax(out)).toBe('');
	});

	it('resolves the window again when the block before writes its root, or under noinherit', () => {
		for (const c of [run(text(true)).c, run(text(), { LIFT_MUTATE: 'noinherit' }).c]) {
			expect(c).not.toContain('goto H1');
			expect(c).not.toContain('hc1_0');
			expect(c).toContain(
				'{ if (AOT_CONTINUE(r0_ok[1], 0)) goto B1; pc = 0x1010ull; goto out; }'
			);
		}
	});

	it('hits a one-piece window with one compare against the offsets kept beside its cache', () => {
		const { c } = run(text());
		expect(c).toContain('static uint64_t r0_wl[2];');
		expect(c).toContain('\tmemset(r0_wl, 0, sizeof r0_wl);');
		expect(c).toContain(
			'w0 = va - q->lo < r0_wl[0] ? q->host + (va - q->lo) : aot_win_at(cpu, q, &r0_wl[0], va, 16u, KB_R); }'
		);
		const old = run(text(), { LIFT_MUTATE: 'nolim' }).c;
		expect(old).toContain(
			'w0 = 16u <= q->span && va - q->lo <= q->span - 16u ? q->host + (va - q->lo) : kb_host_ic_at(cpu, q, va, 16u, KB_R); }'
		);
	});

	it('goes to a block of its own region through a constant jump without the switch', () => {
		const dump = text()
			.replace(
				`${op.JMP} 8 0 ${T5} 0 0`,
				`${op.MOVI} 8 ${T5} 0 0 4096\n${op.JMP} 8 0 ${T5} 0 0`
			)
			.replace('block 1020 1021 0 2 5', 'block 1020 1021 0 3 5');
		const { c, out } = run(dump);
		expect(c).toContain(
			'\t{ if (AOT_CONTINUE(r0_ok[0], 1)) goto B0; pc = 0x1000ull; goto out; }'
		);
		expect(c).not.toContain(`pc = g${T5};`);
		expect(run(text()).c).toContain(
			`pc = g${T5}; if (AOT_CONTINUE(1, pc <= 0x1020ull)) goto dispatch; goto out;`
		);
		expect(syntax(out)).toBe('');
	});

	it('counts each exit with the region that left', () => {
		const { c } = run(text());
		expect(c).toContain('AOT_COUNT_EXIT(pc, 0);');
	});
});
