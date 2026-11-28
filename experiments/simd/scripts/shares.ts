import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/**
 * The SSE share of a workload under a native Katybug build whose kb_sse counts its calls by
 * (prefix, opcode): per workload, the IR ops run (the `ops run` figure of KATYBUG_STATS less the
 * ops the plan dropped), the kb_sse calls, their share, the heaviest opcodes, and the most the
 * calls can take of the wall when one call costs `ns`.
 * `shares.ts <dir of <name>.counts, <name>.err, <name>.ms> [ns per call]`
 */
const NAMES: Record<number, Record<number, string>> = {
	0x10: { 0: 'movups', 0x66: 'movupd', 0xf3: 'movss', 0xf2: 'movsd' },
	0x11: { 0: 'movups st', 0x66: 'movupd st', 0xf3: 'movss st', 0xf2: 'movsd st' },
	0x28: { 0: 'movaps', 0x66: 'movapd' },
	0x29: { 0: 'movaps st', 0x66: 'movapd st' },
	0x6f: { 0x66: 'movdqa', 0xf3: 'movdqu' },
	0x7f: { 0x66: 'movdqa st', 0xf3: 'movdqu st' },
	0x6e: { 0x66: 'movd/movq' },
	0x7e: { 0x66: 'movd/movq st', 0xf3: 'movq' },
	0xd6: { 0x66: 'movq st' },
	0x12: { 0: 'movlps/movhlps', 0x66: 'movlpd' },
	0x16: { 0: 'movhps/movlhps', 0x66: 'movhpd' },
	0x14: { 0: 'unpcklps', 0x66: 'unpcklpd' },
	0x54: { 0: 'andps', 0x66: 'andpd' },
	0x57: { 0: 'xorps', 0x66: 'xorpd' },
	0x58: { 0xf2: 'addsd', 0xf3: 'addss', 0: 'addps', 0x66: 'addpd' },
	0x59: { 0xf2: 'mulsd', 0xf3: 'mulss', 0: 'mulps', 0x66: 'mulpd' },
	0x2a: { 0xf2: 'cvtsi2sd', 0xf3: 'cvtsi2ss' },
	0x2c: { 0xf2: 'cvttsd2si', 0xf3: 'cvttss2si' },
	0x2e: { 0x66: 'ucomisd', 0: 'ucomiss' },
	0x60: { 0x66: 'punpcklbw' },
	0x61: { 0x66: 'punpcklwd' },
	0x62: { 0x66: 'punpckldq' },
	0x6c: { 0x66: 'punpcklqdq' },
	0x68: { 0x66: 'punpckhbw' },
	0x70: { 0x66: 'pshufd', 0xf2: 'pshuflw', 0xf3: 'pshufhw' },
	0x71: { 0x66: 'pshiftw imm' },
	0x72: { 0x66: 'pshiftd imm' },
	0x73: { 0x66: 'pshiftq/pslldq imm' },
	0x74: { 0x66: 'pcmpeqb' },
	0x75: { 0x66: 'pcmpeqw' },
	0x76: { 0x66: 'pcmpeqd' },
	0x64: { 0x66: 'pcmpgtb' },
	0xd7: { 0x66: 'pmovmskb' },
	0xda: { 0x66: 'pminub' },
	0xde: { 0x66: 'pmaxub' },
	0xdb: { 0x66: 'pand' },
	0xdf: { 0x66: 'pandn' },
	0xeb: { 0x66: 'por' },
	0xef: { 0x66: 'pxor' },
	0xfc: { 0x66: 'paddb' },
	0xfd: { 0x66: 'paddw' },
	0xfe: { 0x66: 'paddd' },
	0xd4: { 0x66: 'paddq' },
	0xf8: { 0x66: 'psubb' },
	0xfa: { 0x66: 'psubd' },
	0xf4: { 0x66: 'pmuludq' },
	0xe7: { 0x66: 'movntdq' },
	0xae: { 0: 'fxsave/ldmxcsr/fence' },
	0xc6: { 0: 'shufps', 0x66: 'shufpd' },
	0xc5: { 0x66: 'pextrw' },
	0xc4: { 0x66: 'pinsrw' }
};
export const opName = (pre: number, code: number) => NAMES[code]?.[pre] ?? `${pre ? pre.toString(16) + ' ' : ''}0f ${code.toString(16)}`;

export interface Share {
	name: string;
	wallMs: number | null;
	ops: number;
	calls: number;
	share: number;
	top: [string, number][];
}

/** the counts files of one workload may hold one block per process: lines are summed */
export function parseCounts(text: string) {
	const out = new Map<string, number>();
	for (const line of text.split('\n')) {
		const [pre, code, n] = line.trim().split(/\s+/);
		if (!n) continue;
		const key = `${parseInt(pre!, 16)}:${parseInt(code!, 16)}`;
		out.set(key, (out.get(key) ?? 0) + Number(n));
	}
	return out;
}

/** the ops run, less the ops the plan dropped, summed over the processes' stats lines */
export function parseOps(text: string) {
	let ops = 0;
	for (const m of text.matchAll(/(\d+) of (\d+) ops run/g)) ops += Number(m[2]) - Number(m[1]);
	return ops;
}

export function share(name: string, counts: string, err: string, ms: string): Share {
	const by = parseCounts(counts);
	const calls = [...by.values()].reduce((a, b) => a + b, 0);
	const ops = parseOps(err);
	const top = [...by.entries()]
		.sort((a, b) => b[1] - a[1])
		.slice(0, 4)
		.map(([key, n]): [string, number] => {
			const [pre, code] = key.split(':').map(Number);
			return [opName(pre!, code!), n];
		});
	const wall = Number(ms.trim().split(/\s+/)[1]);
	return { name, wallMs: Number.isNaN(wall) ? null : wall, ops, calls, share: ops ? calls / ops : 0, top };
}

export function render(rows: Share[], ns?: number) {
	const head = `| workload | wall ms | IR ops run | kb_sse calls | share of IR ops | heaviest opcodes |${ns ? ` bound on share of wall at ${ns} ns a call |` : ''}`;
	const lines = [head, `| --- | --- | --- | --- | --- | --- |${ns ? ' --- |' : ''}`];
	for (const r of rows)
		lines.push(
			`| ${r.name} | ${r.wallMs ?? 'n/a'} | ${r.ops.toLocaleString('en-US')} | ${r.calls.toLocaleString('en-US')} | ${(100 * r.share).toFixed(4)}% | ${r.top.map(([n, c]) => `${n} ${c.toLocaleString('en-US')}`).join(', ')} |${ns ? ` ${r.wallMs ? ((100 * r.calls * ns) / (r.wallMs * 1e6)).toFixed(3) : 'n/a'}% |` : ''}`
		);
	return lines.join('\n');
}

if (import.meta.main) {
	const [dir = '', nsArg] = process.argv.slice(2);
	const names = readdirSync(dir)
		.filter((f) => f.endsWith('.counts'))
		.map((f) => f.slice(0, -'.counts'.length));
	const read = (name: string, ext: string) => (existsSync(join(dir, `${name}.${ext}`)) ? readFileSync(join(dir, `${name}.${ext}`), 'utf8') : '');
	console.log(render(names.map((n) => share(n, read(n, 'counts'), read(n, 'err'), read(n, 'ms'))), nsArg ? Number(nsArg) : undefined));
}
