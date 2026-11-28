// bash 5.2.37 symbols grouped by the source file that defines them, and guest instructions per group from a KATYBUG_HOT dump.
// usage: bashprof.ts --nm=<nm -n output> --src=<bash source dir> [--hot=<dump>...] [--top=15]

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export const GROUPS = [
	'parsing',
	'expansion',
	'variables',
	'execution',
	'builtins',
	'libc',
	'syscalls',
	'other'
] as const;
export type Group = (typeof GROUPS)[number];

// keys are paths relative to the source root; builtins/*.def not listed here are builtins
const FILE_GROUP: Record<string, Group> = {
	'y.tab.c': 'parsing',
	'make_cmd.c': 'parsing',
	'copy_cmd.c': 'parsing',
	'dispose_cmd.c': 'parsing',
	'input.c': 'parsing',
	'syntax.c': 'parsing',
	'alias.c': 'parsing',
	'subst.c': 'expansion',
	'expr.c': 'expansion',
	'braces.c': 'expansion',
	'bracecomp.c': 'expansion',
	'pathexp.c': 'expansion',
	'variables.c': 'variables',
	'array.c': 'variables',
	'array2.c': 'variables',
	'arrayfunc.c': 'variables',
	'assoc.c': 'variables',
	'hashlib.c': 'variables',
	'execute_cmd.c': 'execution',
	'eval.c': 'execution',
	'redir.c': 'execution',
	'jobs.c': 'execution',
	'sig.c': 'execution',
	'trap.c': 'execution',
	'unwind_prot.c': 'execution',
	'findcmd.c': 'execution',
	'test.c': 'execution',
	'builtins/test.def': 'execution',
	'hashcmd.c': 'builtins',
	'stringlib.c': 'libc',
	'xmalloc.c': 'libc'
};

// musl wrappers around system calls; any other symbol no bash source file defines is musl's libc
const SYSCALL =
	/^(__)?(syscall|syscall_ret|syscall_cp|restore|clone|fork|wait4|waitpid|sigaction|rt_sigaction|sigprocmask|ioctl|fcntl|stat|fstat|lstat|statx|lseek|getdents|getpid|getppid|getuid|geteuid|getgid|getegid|getpgrp|getpgid|dup|dup2|pipe|pipe2|execve|kill|readlink|getcwd|access|umask|gettimeofday|clock_gettime|times|getrlimit|setrlimit|getrusage|isatty|tcgetattr|tcsetattr|select|pselect|poll|nanosleep|open|openat|close|read|write|exit|exit_group|sysinfo|uname|mmap|munmap|brk|mprotect|madvise)$/;

const SUFFIX = /\.(cold|part\.\d+|constprop\.\d+|isra\.\d+|lto_priv\.\d+|localalias)(\.\d+)?$/;

const KEYWORDS = new Set(['if', 'while', 'for', 'switch', 'return', 'sizeof', 'else', 'do', 'case']);

export interface Sym {
	addr: number;
	type: string;
	name: string;
}

export function parseNm(text: string): Sym[] {
	const out: Sym[] = [];
	for (const line of text.split('\n')) {
		const f = line.trim().split(/\s+/);
		if (f.length !== 3) continue;
		out.push({ addr: parseInt(f[0], 16), type: f[1], name: f[2] });
	}
	return out;
}

// names of the functions a C source defines: an identifier at column 0 and '(' on a line that is not a
// statement, then K&R parameter declarations and a '{' at column 0 (a call at column 0 has no such body)
// blocks under a TEST macro are test drivers, not part of the binary; the #else branch is kept
export function definedNames(source: string): Set<string> {
	const names = new Set<string>();
	const lines = source.split('\n');
	const re = /^(?:[A-Za-z_][\w \t*]*?[ \t*])?\**([A-Za-z_]\w*)[ \t]*\(/;
	const ifs: { test: boolean; inElse: boolean }[] = [];
	for (let i = 0; i < lines.length; i++) {
		const line = lines[i];
		if (/^#\s*if/.test(line)) {
			ifs.push({ test: /TEST/.test(line), inElse: false });
			continue;
		}
		if (/^#\s*else/.test(line) && ifs.length) {
			ifs[ifs.length - 1].inElse = true;
			continue;
		}
		if (/^#\s*endif/.test(line)) {
			ifs.pop();
			continue;
		}
		if (ifs.some((e) => e.test && !e.inElse)) continue;
		if (/^[#\s{}/*]/.test(line) || /;\s*$/.test(line)) continue;
		const m = re.exec(line);
		if (!m || KEYWORDS.has(m[1])) continue;
		const end = signatureEnd(lines, i);
		if (hasBody(lines, end + 1)) names.add(m[1]);
	}
	return names;
}

// the line a signature ends on: a parameter list may wrap onto following lines
function signatureEnd(lines: string[], i: number): number {
	let depth = 0;
	for (let j = i; j < Math.min(lines.length, i + 4); j++) {
		for (const c of lines[j]) depth += c === '(' ? 1 : c === ')' ? -1 : 0;
		if (depth <= 0) return j;
	}
	return i;
}

function hasBody(lines: string[], from: number): boolean {
	for (let j = from; j < Math.min(lines.length, from + 12); j++) {
		if (lines[j].startsWith('{')) return true;
		if (!/^\s+\S.*;\s*$/.test(lines[j]) && !/^\s*$/.test(lines[j])) return false;
	}
	return false;
}

// build tools that run at build time and are not part of the shipped binary
const BUILD_TOOLS = new Set(['mksyntax.c', 'builtins/mkbuiltins.c', 'builtins/gen-helpfiles.c', 'builtins/psize.c']);

// source files under the root and builtins/, keyed by path relative to the root
export function readSources(root: string): Map<string, string> {
	const out = new Map<string, string>();
	const take = (dir: string, prefix: string) => {
		for (const f of readdirSync(dir)) {
			if (!/\.(c|h|def)$/.test(f) || BUILD_TOOLS.has(prefix + f)) continue;
			out.set(prefix + f, readFileSync(join(dir, f), 'utf8'));
		}
	};
	take(root, '');
	take(join(root, 'builtins'), 'builtins/');
	return out;
}

export function fileGroup(path: string): Group {
	if (FILE_GROUP[path]) return FILE_GROUP[path];
	if (path.startsWith('builtins/')) return 'builtins';
	return 'other';
}

export interface Owner {
	group: Group;
	file: string | undefined;
}

// the group of a symbol; a name two files define with different groups is 'other' (listed by the CLI)
export function ownerIndex(sources: Map<string, string>): Map<string, string[]> {
	const idx = new Map<string, string[]>();
	for (const [path, src] of sources) {
		for (const name of definedNames(src)) {
			const list = idx.get(name) ?? [];
			list.push(path);
			idx.set(name, list);
		}
	}
	return idx;
}

export function ownerOf(name: string, idx: Map<string, string[]>): Owner {
	const base = name.replace(SUFFIX, '');
	const files = idx.get(base);
	if (files) {
		const groups = new Set(files.map(fileGroup));
		if (groups.size === 1) return { group: fileGroup(files[0]), file: files[0] };
		return { group: 'other', file: `ambiguous: ${files.join(' ')}` };
	}
	if (SYSCALL.test(base)) return { group: 'syscalls', file: undefined };
	return { group: 'libc', file: undefined };
}

// the work the script asks for (arithmetic, comparison, assignment) against the bookkeeping around it
export const ROLES = ['arithmetic', 'comparison', 'assignment', 'lookup', 'interpreting', 'libc'] as const;
export type Role = (typeof ROLES)[number];

const ASSIGN_NAME = /^(bind_|assign_|var_setvalue|set_|make_new_)/;
const VAR_FILES = new Set(['variables.c', 'arrayfunc.c', 'array.c', 'array2.c', 'assoc.c', 'hashlib.c']);

export function roleOf(name: string, o: Owner): Role {
	if (o.group === 'libc' || o.group === 'syscalls') return 'libc';
	if (o.file === 'expr.c') return 'arithmetic';
	if (o.file === 'test.c' || o.file === 'builtins/test.def') return 'comparison';
	if (o.file && (o.file === 'variables.c' || o.file === 'arrayfunc.c') && ASSIGN_NAME.test(name)) return 'assignment';
	if (o.file && VAR_FILES.has(o.file)) return 'lookup';
	return 'interpreting';
}

export interface Block {
	pc: number;
	runs: number;
	pcs: number[]; // guest pc of each op, as offsets from pc
	n: number;
}

// guest instructions in a block execution: distinct guest pcs among its ops (one op run per guest instruction start)
export function parseHot(text: string): Block[] {
	const blocks: Block[] = [];
	let cur: Block | undefined;
	for (const line of text.split('\n')) {
		if (line.startsWith('block ')) {
			const f = line.split(' ');
			cur = { pc: parseInt(f[1], 16), runs: Number(f[5]), pcs: [], n: Number(f[4]) };
			blocks.push(cur);
		} else if (line.startsWith('pcs ') && cur) {
			cur.pcs = line.slice(4).trim().split(' ').map(Number);
		}
	}
	return blocks;
}

export function guestInsns(b: Block): number {
	let distinct = 0;
	let last = -1;
	for (const off of b.pcs) {
		if (off !== last) distinct++;
		last = off;
	}
	return distinct;
}

// the text symbol holding a guest address: the last text symbol at or below it
export function funcAt(textSyms: Sym[], pc: number): Sym | undefined {
	let lo = 0;
	let hi = textSyms.length - 1;
	let found: Sym | undefined;
	while (lo <= hi) {
		const mid = (lo + hi) >> 1;
		if (textSyms[mid].addr <= pc) {
			found = textSyms[mid];
			lo = mid + 1;
		} else hi = mid - 1;
	}
	return found;
}

export function textSyms(syms: Sym[]): Sym[] {
	return syms.filter((s) => /^[Tt]$/.test(s.type)).sort((a, b) => a.addr - b.addr);
}

function main(argv: string[]): void {
	const arg = (k: string, d: string) => argv.find((a) => a.startsWith(`--${k}=`))?.slice(k.length + 3) ?? d;
	const hots = argv.filter((a) => a.startsWith('--hot=')).map((a) => a.slice(6));
	const top = Number(arg('top', '15'));
	const syms = parseNm(readFileSync(arg('nm', ''), 'utf8'));
	const sources = readSources(arg('src', ''));
	const idx = ownerIndex(sources);
	const text = textSyms(syms);
	const perGroup = new Map<Group, number>(GROUPS.map((g) => [g, 0]));
	const others: string[] = [];
	for (const s of text) {
		const o = ownerOf(s.name, idx);
		perGroup.set(o.group, (perGroup.get(o.group) ?? 0) + 1);
		if (o.group === 'other') others.push(`${s.name}${o.file ? ` (${o.file})` : ''}`);
	}
	console.log('symbols by group (text symbols of the nm listing)');
	for (const g of GROUPS) console.log(`${g}\t${perGroup.get(g)}`);
	console.log(`other names: ${others.join(' ')}`);
	if (hots.length === 0) return;
	const insns = new Map<string, number>();
	const byFn = new Map<string, number>();
	let total = 0;
	const fnOf = new Map<string, string>();
	for (const h of hots) {
		for (const b of parseHot(readFileSync(h, 'utf8'))) {
			const n = guestInsns(b) * b.runs;
			total += n;
			const f = funcAt(text, b.pc);
			const name = f ? f.name : '?';
			byFn.set(name, (byFn.get(name) ?? 0) + n);
			if (f) fnOf.set(name, ownerOf(name, idx).group);
		}
	}
	console.log(`guest instructions in blocks: ${total}`);
	const roles = new Map<Role, number>();
	for (const [name, n] of byFn) {
		const g = fnOf.get(name) ?? 'other';
		insns.set(g, (insns.get(g) ?? 0) + n);
		const r = roleOf(name, ownerOf(name, idx));
		roles.set(r, (roles.get(r) ?? 0) + n);
	}
	for (const g of GROUPS) {
		const n = insns.get(g) ?? 0;
		console.log(`group\t${g}\t${n}\t${((100 * n) / total).toFixed(3)}%`);
	}
	for (const r of ROLES) {
		const n = roles.get(r) ?? 0;
		console.log(`role\t${r}\t${n}\t${((100 * n) / total).toFixed(3)}%`);
	}
	const ranked = [...byFn].sort((a, b) => b[1] - a[1]).slice(0, top);
	for (const [name, n] of ranked) {
		console.log(`fn\t${name}\t${fnOf.get(name) ?? '?'}\t${n}\t${((100 * n) / total).toFixed(3)}%`);
	}
}

if (process.argv[1] && process.argv[1].endsWith('bashprof.ts')) main(process.argv.slice(2));
