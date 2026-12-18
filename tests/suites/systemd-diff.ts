import { readFileSync } from 'node:fs';

/**
 * The systemd transcript (tests/suites/systemd/fx/transcript.sh) from two arms, step by step: the
 * normalizer, the comparison, and the check that each step is backed by state systemd itself holds.
 * `systemd-diff.ts native.txt gmux.txt` prints each step as equal, differ or not-passing.
 */

const TIME = [
	// a date, with or without a weekday and a zone
	/(?:(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) )?\d{4}-\d\d-\d\d(?: \d\d:\d\d:\d\d(?:\.\d+)?)?(?: [A-Z]{3,4})?/g,
	/\b\d\d:\d\d:\d\d(?:\.\d+)?\b/g,
	// "2s ago", "1min 3s ago", "in 4s"
	/\b(?:\d+(?:\.\d+)?(?:min|ms|us|s|h|d|w|y|month)\s?)+ ago\b/g
];
const IDS = [
	// a boot, machine or invocation id: 32 lowercase hex digits
	/\b[0-9a-f]{32}\b/g
];
const PIDS = [
	/(Main PID: )\d+/g,
	/(MainPID=)\d+/g,
	/(\[)\d+(\])/g,
	/(└─|├─)\d+/g,
	/(\bprocess )\d+/g,
	/(@\d+-)\d+(-\d+)/g
];
// resource counters keep their label, so a line one arm lacks still differs; only the values go
const COUNTERS = [
	[/^(\s+CPU: ).+$/, '<time>'],
	[/^(\s+Memory: ).+$/, '<size>'],
	[/^(\s+Tasks: )\d+ \(limit: \d+\)$/, '<count> (limit: <limit>)']
] as const;
const VERSION = /^(systemctl|journalctl): systemd \d+.*$/;

/** a transcript with the times, PIDs, boot, machine and invocation ids and the version line replaced */
export function normalize(text: string): string {
	return text
		.replace(/\r/g, '')
		.split('\n')
		.map((line) => {
			const v = VERSION.exec(line);
			if (v) return `${v[1]}: <version>`;
			let l = line;
			for (const [re, to] of COUNTERS) l = l.replace(re, `$1${to}`);
			for (const re of TIME) l = l.replace(re, '<time>');
			for (const re of IDS) l = l.replace(re, '<id>');
			for (const re of PIDS)
				l = l.replace(
					re,
					(_m, a: string, b: unknown) => `${a}<pid>${typeof b === 'string' ? b : ''}`
				);
			return l;
		})
		.join('\n');
}

/** the steps of a transcript, "## name" to the lines before the next one, from the first step */
export function steps(text: string): Map<string, string[]> {
	const out = new Map<string, string[]>();
	let at: string[] | null = null;
	for (const line of normalize(text).split('\n')) {
		const m = /^## (\S+)$/.exec(line);
		if (m) {
			at = [];
			out.set(m[1]!, at);
		} else if (at && line !== 'TRANSCRIPT-END') at.push(line);
	}
	return out;
}

const hasAll = (lines: string[], ...want: string[]) =>
	want.filter((w) => !lines.some((l) => l === w));
const own = (lines: string[], re: RegExp) => (lines.some((l) => re.test(l)) ? [] : [`${re}`]);

/**
 * the evidence a step needs from systemd's own state, checked on each arm's normalized lines: what
 * `systemctl show` reported after the step (ActiveState, SubState, NRestarts, Result) and what the
 * journal holds for the unit's own processes. It returns what is missing; a step whose text matches
 * native's while this is not empty is not passing
 */
export function backing(step: string, lines: string[]): string[] {
	const state = (unit: string, ...props: string[]) => {
		const at = lines.lastIndexOf(`# state ${unit}`);
		const block = at < 0 ? [] : lines.slice(at + 1, at + 8);
		return props.filter((p) => !block.includes(p)).map((p) => `${unit} ${p}`);
	};
	switch (step) {
		case 'start':
			return [
				...state('fx-simple.service', 'ActiveState=active', 'SubState=running'),
				...own(lines, /^simple-up$/)
			];
		case 'status':
			return own(lines, /^\s*Active: active \(running\)/);
		case 'stop':
			return state('fx-simple.service', 'ActiveState=inactive', 'SubState=dead');
		case 'oneshot':
			return [
				...state(
					'fx-once.service',
					'ActiveState=active',
					'SubState=exited',
					'Result=success'
				),
				...own(lines, /^once-done$/)
			];
		case 'enable':
			return hasAll(lines, 'enabled', 'disabled');
		case 'restart':
			return [
				...state('fx-retry.service', 'ActiveState=active', 'NRestarts=1'),
				...own(lines, /^retry-fail$/),
				...own(lines, /^retry-ok$/)
			];
		case 'kill':
			return state('fx-retry.service', 'ActiveState=active', 'NRestarts=2');
		case 'socket':
			return [
				...state('fx-sock.service', 'ActiveState=active', 'SubState=running'),
				...own(lines, /^socket-activated LISTEN_FDS=1 pid-match=yes$/)
			];
		case 'missing':
			return [
				...state('fx-missing.service', 'ActiveState=failed'),
				...hasAll(lines, 'ExecMainStatus=203')
			];
		default:
			return [];
	}
}

export type StepStatus = {
	step: string;
	status: 'equal' | 'differ' | 'not-passing' | 'missing';
	first?: string;
	unbacked?: string[];
};

/** the facts a machine arm must show: systemd's own PID 1 and the census helpers' versions */
export function facts(lines: string[]): string[] {
	const missing = hasAll(lines, 'pid1=systemd');
	for (const h of ['systemctl', 'journalctl'])
		if (!lines.some((l) => l === `${h}: <version>`)) missing.push(`${h} version line`);
	return missing;
}

/**
 * the lines of a step with each journal section sorted: the manager and an exec child write entries
 * at nearly one time, so their order is a race on native as well; the entries themselves still count
 */
export function sortJournals(lines: string[]): string[] {
	const out: string[] = [];
	let run: string[] | null = null;
	for (const line of lines) {
		if (line.startsWith('# ')) {
			if (run) out.push(...run.sort());
			run = line.startsWith('# journal') ? [] : null;
			out.push(line);
		} else if (run) run.push(line);
		else out.push(line);
	}
	if (run) out.push(...run.sort());
	return out;
}

/** each native step against the machine's: equal, differ (with the first differing line), or not-passing */
export function compare(native: string, gmux: string): StepStatus[] {
	const n = steps(native);
	const g = steps(gmux);
	return [...n.keys()]
		.filter((s) => s !== 'facts')
		.map((step) => {
			const a = sortJournals(n.get(step)!);
			const raw = g.get(step);
			const b = raw && sortJournals(raw);
			if (!raw || !b) return { step, status: 'missing' as const };
			const at = a.findIndex((l, i) => l !== b[i]);
			const first = at >= 0 ? at : a.length !== b.length ? a.length : -1;
			const unbacked = backing(step, b);
			if (first >= 0)
				return {
					step,
					status: 'differ' as const,
					first: `native: ${a[first] ?? '(end)'} | gmux: ${b[first] ?? '(end)'}`,
					unbacked
				};
			if (unbacked.length) return { step, status: 'not-passing' as const, unbacked };
			return { step, status: 'equal' as const };
		});
}

if (import.meta.main) {
	const [first, second] = process.argv.slice(2);
	const native = readFileSync(first!, 'utf8');
	const gmux = readFileSync(second!, 'utf8');
	const miss = facts(steps(gmux).get('facts') ?? []);
	if (miss.length) console.log(`facts missing on the machine arm: ${miss.join(', ')}`);
	const rows = compare(native, gmux);
	for (const r of rows)
		console.log(
			`${r.status.padEnd(12)} ${r.step}${r.first ? `  ${r.first}` : ''}${r.unbacked?.length ? `  unbacked: ${r.unbacked.join('; ')}` : ''}`
		);
	console.log(`equal ${rows.filter((r) => r.status === 'equal').length}/${rows.length}`);
}
