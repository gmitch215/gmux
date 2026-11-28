import { readFileSync } from 'node:fs';

/**
 * An upstream suite's two columns (Lua's files, coreutils' tests): each one's PASS, FAIL, SKIP,
 * ERROR, TIMEOUT or LOST natively and in gmux, and where they differ. `lua-diff.ts native.txt gmux.txt`
 */
const STATUS = new Set(['PASS', 'FAIL', 'SKIP', 'ERROR', 'TIMEOUT', 'LOST']);

/** the status the driver printed for each file; lines that are not a status and a file are ignored */
export function statuses(text: string): Map<string, string> {
	const out = new Map<string, string>();
	for (const line of text.split('\n')) {
		const [status, file] = line.trim().split(/\s+/);
		if (status && STATUS.has(status) && file) out.set(file, status);
	}
	return out;
}

if (import.meta.main) {
	const [first, second] = process.argv.slice(2);
	const native = statuses(readFileSync(first!, 'utf8'));
	const gmux = statuses(readFileSync(second!, 'utf8'));
	const files = [...new Set([...native.keys(), ...gmux.keys()])].sort();
	const width = Math.max(18, ...files.map((f) => f.length + 1));
	let agree = 0;
	console.log(`${'file'.padEnd(width)} ${'native'.padEnd(7)} ${'gmux'.padEnd(7)}`);
	for (const f of files) {
		const n = native.get(f) ?? '-';
		const g = gmux.get(f) ?? '-';
		if (n === g) agree++;
		console.log(
			`${f.padEnd(width)} ${n.padEnd(7)} ${g.padEnd(7)}${n === g ? '' : '  differs'}`
		);
	}
	const passes = (m: Map<string, string>) => [...m.values()].filter((v) => v === 'PASS').length;
	console.log(
		`native ${passes(native)}/${native.size}, gmux ${passes(gmux)}/${gmux.size}, agree on ${agree}/${files.length}`
	);
}
