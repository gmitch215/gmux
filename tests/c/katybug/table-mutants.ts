import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';

/**
 * Writes mutants of a pinned binary into a directory: one byte of a table or an immediate that the code a recognizer
 * replaces reads, changed in a copy. digest.sh and inflate.sh run each mutant natively and under katybug; a mutant
 * whose native output differs from the unmutated program's must give native's output in every arm.
 * `node --experimental-strip-types tests/c/katybug/table-mutants.ts digest|gzip <binary> <dir>`
 * writes <dir>/in (or in.gz), <dir>/m00 ... and <dir>/list, one line per mutant: the file, the tool, what it changes
 */
const [mode, path, dir] = process.argv.slice(2);
if ((mode !== 'digest' && mode !== 'gzip') || !path || !dir) {
	console.error('usage: table-mutants.ts digest|gzip <binary> <dir>');
	process.exit(2);
}
mkdirSync(dir, { recursive: true });
const bin = readFileSync(path);
const find = (pattern: Buffer): number[] => {
	const hits: number[] = [];
	for (let at = bin.indexOf(pattern); at >= 0; at = bin.indexOf(pattern, at + 1)) hits.push(at);
	return hits;
};
const lines: string[] = [];
const emit = (tool: string, at: number, what: string) => {
	const file = `m${String(lines.length).padStart(2, '0')}`;
	const copy = Buffer.from(bin);
	copy[at] ^= 1;
	writeFileSync(`${dir}/${file}`, copy, { mode: 0o755 });
	lines.push(`${file} ${tool} ${what}@${at}`);
};

if (mode === 'digest') {
	// 1 MiB and a tail that is no multiple of any block
	const data = Buffer.alloc((1 << 20) + 37);
	let x = 12345;
	for (let i = 0; i < data.length; i++)
		data[i] = (x = (x * 1103515245 + 12345) & 0x7fffffff) >> 16;
	writeFileSync(`${dir}/in`, data);
	// the padding tables the finish functions copy from, 0x80 and zeros, one block long
	for (const [block, tools] of [
		[64, ['md5sum', 'sha1sum', 'sha224sum', 'sha256sum']],
		[128, ['sha384sum', 'sha512sum']]
	] as const) {
		const table = Buffer.alloc(block);
		table[0] = 0x80;
		for (const at of find(table)) for (const tool of tools) emit(tool, at, 'padding');
	}
	// the IV words, in the init table and as immediates in blake2b's compress
	const iv = [
		0x6a09e667f3bcc908n,
		0xbb67ae8584caa73bn,
		0x3c6ef372fe94f82bn,
		0xa54ff53a5f1d36f1n,
		0x510e527fade682d1n,
		0x9b05688c2b3e6c1fn,
		0x1f83d9abfb41bd6bn,
		0x5be0cd19137e2179n
	];
	iv.forEach((word, i) => {
		const b = Buffer.alloc(8);
		b.writeBigUInt64LE(word);
		for (const at of find(b))
			for (const tool of ['b2sum', 'sha512sum']) emit(tool, at + 3, `iv${i}`);
	});
} else {
	let x = 777;
	const rnd = () => (x = (x * 1103515245 + 12345) & 0x7fffffff) >> 8;
	const text = Buffer.alloc(300000);
	const words = [
		'alpha',
		'beta',
		'gamma',
		'delta',
		'epsilon',
		'zeta',
		'eta',
		'theta',
		'iota',
		'kappa'
	];
	for (let at = 0; at < text.length;)
		at += text.write(
			words[rnd() % words.length] + (rnd() % 7 === 0 ? String(rnd() % 1000) : '') + ' ',
			at
		);
	writeFileSync(
		`${dir}/in.gz`,
		Buffer.concat([
			gzipSync(Buffer.from('stored block\n'.repeat(40)), { level: 0 }),
			gzipSync(Buffer.from('tiny fixed block abcabcabc\n'), { level: 9, strategy: 4 }),
			gzipSync(text, { level: 6 }),
			gzipSync(text.subarray(0, 70000), { level: 1 })
		])
	);
	const le16 = (a: number[]) => Buffer.from(a.flatMap((v) => [v & 255, v >> 8]));
	const tables: Record<string, Buffer> = {
		cplens: le16([
			3, 4, 5, 6, 7, 8, 9, 10, 11, 13, 15, 17, 19, 23, 27, 31, 35, 43, 51, 59, 67, 83, 99,
			115, 131, 163, 195, 227, 258, 0, 0
		]),
		cplext: le16([
			0, 0, 0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 2, 2, 2, 2, 3, 3, 3, 3, 4, 4, 4, 4, 5, 5, 5, 5, 0,
			99, 99
		]),
		cpdist: le16([
			1, 2, 3, 4, 5, 7, 9, 13, 17, 25, 33, 49, 65, 97, 129, 193, 257, 385, 513, 769, 1025,
			1537, 2049, 3073, 4097, 6145, 8193, 12289, 16385, 24577
		]),
		cpdext: le16([
			0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6, 7, 7, 8, 8, 9, 9, 10, 10, 11, 11, 12,
			12, 13, 13
		]),
		border: Buffer.from(
			[16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15].flatMap((v) => [
				v,
				0,
				0,
				0
			])
		)
	};
	for (const [name, table] of Object.entries(tables))
		for (const at of find(table))
			for (let i = 1; i < table.length; i += 7) emit('gzip', at + i, name);
	// bytes of the code from inflate_codes up to inflate (file offsets 0x5820 to 0x6e90 in the pinned build), sampled
	// the same way every run
	for (let i = 0; i < 40; i++) emit('gzip', 0x5820 + (rnd() % (0x6e90 - 0x5820)), 'code');
}
writeFileSync(`${dir}/list`, lines.join('\n') + '\n');
console.error(`${lines.length} mutants in ${dir}`);
