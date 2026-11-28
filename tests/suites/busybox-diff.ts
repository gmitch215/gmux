import { readFileSync } from 'node:fs';

/**
 * BusyBox's testsuite on two arms: each test's PASS, FAIL, SKIPPED, UNTESTED, TIMEOUT or LOST
 * natively and in gmux, a tally per status for each, and where they differ.
 * `busybox-diff.ts native.txt gmux.txt` (lines of tests/suites/busybox-test.sh)
 */
const LINE = /^(PASS|FAIL|SKIPPED|UNTESTED|TIMEOUT|LOST) (\S+) (.+?)\r?$/;

/** the status printed for each "applet name"; a name an applet prints twice gets "#2", "#3" in order */
export function statuses(text: string): Map<string, string> {
	const out = new Map<string, string>();
	const seen = new Map<string, number>();
	for (const line of text.split('\n')) {
		const m = LINE.exec(line);
		if (!m) continue;
		const key = `${m[2]} ${m[3]}`;
		const n = (seen.get(key) ?? 0) + 1;
		seen.set(key, n);
		out.set(n === 1 ? key : `${key} #${n}`, m[1]!);
	}
	return out;
}

export function tally(map: Map<string, string>): Record<string, number> {
	const out: Record<string, number> = {};
	for (const v of map.values()) out[v] = (out[v] ?? 0) + 1;
	return out;
}

if (import.meta.main) {
	const [first, second] = process.argv.slice(2);
	const native = statuses(readFileSync(first!, 'utf8'));
	const gmux = statuses(readFileSync(second!, 'utf8'));
	const names = [...new Set([...native.keys(), ...gmux.keys()])].sort();
	let agree = 0;
	for (const name of names) {
		const n = native.get(name) ?? '-';
		const g = gmux.get(name) ?? '-';
		if (n === g) agree++;
		else console.log(`${n.padEnd(9)} ${g.padEnd(9)} ${name}`);
	}
	console.log(`native ${JSON.stringify(tally(native))}`);
	console.log(`gmux   ${JSON.stringify(tally(gmux))}`);
	console.log(`agree on ${agree}/${names.length}`);
}
