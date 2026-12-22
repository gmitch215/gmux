import { readFileSync } from 'node:fs';

/**
 * The sudo transcript's two columns: each step's output natively and in gmux, with the times, process
 * ids and the host name normalized, and where they differ. KIND lines (the memory a process had)
 * exist only in gmux and are listed apart. `sudo-diff.ts native.txt gmux.txt`
 */
export type Steps = Map<string, string>;

/** the step headings are `== user: label`; each one's lines up to the next heading */
export function steps(text: string): { steps: Steps; kinds: string[] } {
	const out: Steps = new Map();
	const kinds: string[] = [];
	let key: string | null = null;
	let lines: string[] = [];
	const close = () => {
		if (key !== null) out.set(key, lines.join('\n'));
		lines = [];
	};
	for (const raw of text
		.replace(/\r/g, '')
		.replace(/^(~ # )+/gm, '')
		.split('\n')) {
		const head = raw.match(/^== (\w+: .+)$/);
		if (head) {
			close();
			key = head[1]!;
			continue;
		}
		if (/^== /.test(raw) || /^END-\d+$/.test(raw)) {
			close();
			key = null;
		}
		if (key === null) continue;
		if (/^KIND /.test(raw)) {
			kinds.push(`${key}: ${raw}`);
			continue;
		}
		lines.push(normalize(raw));
	}
	close();
	return { steps: out, kinds };
}

/**
 * times, dates, process ids and the host name are normalized; so are the cross build's `--host`,
 * `--build` and `LDFLAGS` in the configure options line, the only part of it the two builds do not share
 */
export function normalize(line: string, host = ''): string {
	if (line.startsWith('Configure options:'))
		return line
			.replace(/ --(host|build)=\S+/g, '')
			.replace(/ LDFLAGS=.*$/, '')
			.replace(/ +/g, ' ');
	let out = line
		.replace(/\b\d{2}:\d{2}:\d{2}\b/g, 'TIME')
		.replace(/\b(Mon|Tue|Wed|Thu|Fri|Sat|Sun) [A-Z][a-z]{2} +\d+\b/g, 'DATE')
		.replace(/\bpid[= ]\d+/gi, 'pid=PID')
		.replace(/\[\d+\]/g, '[PID]');
	if (host) out = out.split(host).join('HOST');
	return out
		.replace(/\bmay not run sudo on \S+/, 'may not run sudo on HOST')
		.replace(/ on \S+:$/, ' on HOST:');
}

if (import.meta.main) {
	const [first, second] = process.argv.slice(2);
	const native = steps(readFileSync(first!, 'utf8'));
	const gmux = steps(readFileSync(second!, 'utf8'));
	const keys = [...new Set([...native.steps.keys(), ...gmux.steps.keys()])];
	let agree = 0;
	console.log('step'.padEnd(64), 'native/gmux');
	for (const k of keys) {
		const same = native.steps.get(k) === gmux.steps.get(k);
		if (same) agree++;
		console.log(k.padEnd(64), same ? 'equal' : 'differs');
		if (!same) {
			console.log(`  native: ${JSON.stringify(native.steps.get(k) ?? null)}`);
			console.log(`  gmux:   ${JSON.stringify(gmux.steps.get(k) ?? null)}`);
		}
	}
	for (const line of gmux.kinds) console.log(line);
	console.log(`agree on ${agree}/${keys.length} steps`);
	process.exitCode = agree === keys.length ? 0 : 1;
}
