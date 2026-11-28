import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const STATUSES = ['complete', 'strict-cell', 'correctness-only', 'not-passing', 'blocked'];
export const ARMS = ['katybug', 'census-wasm32', 'mixed'];
export const MIN_STRICT_PAIRS = 3;
const QUIET_LIMIT = 0.5;
const QUIET_FAST = 1.1;
const MAC_LOAD_LIMIT = 4;
const HEX64 = /^[0-9a-f]{64}$/;
const HEX32 = /^[0-9a-f]{32}$/;

export type Hashed = { name: string; sha256: string | null; note?: string };
export type FreeRow = { mib: number; r: number; worst: number; best: number; note?: string };
export type Rec = {
	case: string;
	fixture: string;
	status: string;
	arm: string;
	partial?: boolean;
	reference: string;
	subjects: string[];
	host?: string;
	log?: string;
	blocker?: string;
	owner?: string;
	commands?: Record<string, string>;
	inputs?: Hashed[];
	outputs?: Hashed[];
	environment?: {
		host?: string;
		node?: string;
		module_sha256?: string | null;
		module_md5?: string;
		manifest_inputs?: string | null;
		note?: string;
	};
	tallies?: Record<string, Record<string, number>>;
	agree?: { differ: string[] };
	wall_s?: Record<string, number[]>;
	quiet?: number[];
	load?: Record<string, number[]>;
	files?: string[];
	equal?: boolean[];
	r?: Record<string, { median: number }>;
	memory?: { m_delta: number | null; status: string; note: string };
	free?: { status: string; note: string; rows?: FreeRow[] };
	notes?: string;
};
export type Loaded = Rec & { file: string };
type Summary = { median: number; min: number; max: number; n: number };
export type Report = {
	errs: string[];
	ways: Record<string, { all: Summary | null; fast: Summary | null; adjusted: Summary | null }>;
};

export function median(xs: number[]): number {
	const s = [...xs].sort((a, b) => a - b);
	const m = s.length >> 1;
	return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

function summary(xs: number[]): Summary | null {
	if (!xs.length) return null;
	return { median: median(xs), min: Math.min(...xs), max: Math.max(...xs), n: xs.length };
}

function tallyKey(t: Record<string, number>): string {
	return JSON.stringify(Object.entries(t).sort());
}

function talliesEqual(rec: Rec): boolean {
	const arms = Object.values(rec.tallies ?? {});
	return arms.length > 1 && arms.every((t) => tallyKey(t) === tallyKey(arms[0]));
}

// true when a subject output or tally differs from the reference
export function differs(rec: Rec): boolean {
	if ((rec.agree?.differ ?? []).length > 0) return true;
	if ((rec.equal ?? []).some((x) => !x)) return true;
	const arms = Object.values(rec.tallies ?? {});
	return arms.length > 1 && !talliesEqual(rec);
}

function equalEvidence(rec: Rec): boolean {
	if ((rec.equal ?? []).length > 0 && rec.equal?.every(Boolean)) return true;
	return talliesEqual(rec);
}

export function check(rec: Rec): Report {
	const errs: string[] = [];
	const ways: Report['ways'] = {};
	const need = (ok: boolean, msg: string) => {
		if (!ok) errs.push(msg);
	};
	need(
		STATUSES.includes(rec.status),
		`status ${rec.status} is not one of ${STATUSES.join(', ')}`
	);
	need(ARMS.includes(rec.arm), `arm ${rec.arm} is not one of ${ARMS.join(', ')}`);
	need(!!rec.case, 'case is empty');
	need(!!rec.fixture, 'fixture is empty');
	need(
		rec.free === undefined || ['pass', 'fail', 'not-measured'].includes(rec.free.status),
		'free.status is not pass, fail or not-measured'
	);
	for (const row of [...(rec.inputs ?? []), ...(rec.outputs ?? [])]) {
		if (row.sha256 === null) need(!!row.note, `${row.name}: null sha256 needs a note`);
		else need(HEX64.test(row.sha256), `${row.name}: sha256 is not 64 lowercase hex`);
	}
	const env = rec.environment ?? {};
	if (env.module_sha256 === null)
		need(!!env.note, 'environment.module_sha256 is null and needs a note');
	else if (env.module_sha256 !== undefined)
		need(HEX64.test(env.module_sha256), 'environment.module_sha256 is not 64 lowercase hex');
	if (env.manifest_inputs === null)
		need(!!env.note, 'environment.manifest_inputs is null and needs a note');
	else if (env.manifest_inputs !== undefined)
		need(
			HEX64.test(env.manifest_inputs),
			'environment.manifest_inputs is not 64 lowercase hex'
		);
	if (env.module_md5 !== undefined)
		need(HEX32.test(env.module_md5), 'environment.module_md5 is not 32 hex');

	if (rec.status === 'blocked') {
		need(!!rec.blocker, 'blocked needs a blocker');
		need(!!rec.owner, 'blocked needs an owner');
		need(!!rec.log, 'blocked needs a log line or path');
		return { errs, ways };
	}

	const ref = rec.wall_s?.[rec.reference] ?? [];
	const quiet = rec.quiet ?? [];
	const strict = rec.status === 'strict-cell' || rec.status === 'complete';
	if (strict) need(ref.length > 0, 'strict-cell or complete needs timed native samples');
	if (ref.length > 0)
		need(
			quiet.length === ref.length,
			`quiet has ${quiet.length} readings for ${ref.length} native samples`
		);
	for (const subject of rec.subjects) {
		const sub = rec.wall_s?.[subject] ?? [];
		if (sub.length === 0 && !ref.length) continue;
		if (ref.length < sub.length) {
			need(
				false,
				`${subject}: missing native sample (${ref.length} native against ${sub.length} gmux)`
			);
			continue;
		}
		if (sub.length !== ref.length) {
			need(false, `${subject}: ${sub.length} samples against ${ref.length}`);
			continue;
		}
		const pairs = ref.map((x, i) => sub[i] / x);
		const fast = pairs.filter((_, i) => quiet[i] <= QUIET_FAST);
		const qRef = rec.load?.[rec.reference];
		const qSub = rec.load?.[subject];
		const adjusted =
			qRef && qSub
				? ref.map((x, i) => sub[i] / Math.max(qSub[i], 1) / (x / Math.max(qRef[i], 1)))
				: null;
		ways[subject] = {
			all: summary(pairs),
			fast: summary(fast),
			adjusted: adjusted ? summary(adjusted) : null
		};
		const med = median(pairs);
		if (rec.r?.[subject] && Math.abs(rec.r[subject].median - med) > 1e-9)
			need(false, `${subject}: r.median ${rec.r[subject].median} does not match ${med}`);
		if (strict)
			need(!pairs.some((x) => x > 1), `${subject}: a pair is above 1.0 under ${rec.status}`);
	}

	if (rec.status === 'strict-cell') {
		need(
			ref.length >= MIN_STRICT_PAIRS,
			`strict-cell needs at least ${MIN_STRICT_PAIRS} retained pairs`
		);
		need(
			rec.equal?.length === ref.length && rec.equal.every(Boolean),
			'strict-cell needs output hashes equal to native in every sample'
		);
		const m = rec.memory;
		if (!m) errs.push('strict-cell needs a memory object');
		else {
			need(
				['met', 'exceeded', 'unseparated'].includes(m.status),
				`memory.status ${m.status} is not valid`
			);
			need(m.status !== 'exceeded', 'memory exceeded refuses strict-cell');
			if (m.status === 'met')
				need(m.m_delta !== null && m.m_delta <= 1, 'memory met needs m_delta <= 1.0');
			if (m.status === 'unseparated')
				need(!!m.note, 'memory unseparated needs a note naming the reason');
		}
	}
	if (strict) {
		need((rec.files ?? []).length > 0, 'a timed record names its sample file');
		for (const arm of [rec.reference, ...rec.subjects]) {
			const load = rec.load?.[arm];
			need(
				load !== undefined && load.length === (rec.wall_s?.[arm] ?? []).length,
				`${arm}: no load average per sample`
			);
			if (/mac/i.test(rec.host ?? env.host ?? ''))
				need(
					(load ?? []).every((x) => x <= MAC_LOAD_LIMIT),
					`${arm}: a Mac sample at load above ${MAC_LOAD_LIMIT} is smoke and cannot be retained`
				);
		}
	}
	if (rec.status === 'complete') {
		need(rec.partial === false, 'complete needs partial false');
		need(
			Array.isArray(rec.agree?.differ) && rec.agree.differ.length === 0,
			'complete needs agree.differ empty'
		);
		need(rec.free?.status === 'pass', 'complete needs free.status pass');
	}
	if (rec.status === 'correctness-only')
		need(equalEvidence(rec), 'correctness-only needs outputs or tallies equal to native');
	if (rec.status === 'not-passing')
		need(
			differs(rec),
			'not-passing refused: nothing differs (agree.differ empty and every hash equal)'
		);
	return { errs, ways };
}

export function clause(rec: Rec): string {
	if (rec.status !== 'strict-cell') return rec.status;
	return rec.memory ? `strict, memory bar ${rec.memory.status}` : 'strict, memory not recorded';
}

const fmt = (s: Summary | null) =>
	s ? `${s.median.toFixed(2)} (${s.min.toFixed(2)}-${s.max.toFixed(2)}, n ${s.n})` : 'none';

function row(rec: Loaded): string {
	const subject = rec.subjects[0];
	const ratio = rec.wall_s ? fmt(check(rec).ways[subject]?.all ?? null) : 'not timed';
	const noisy = (rec.quiet ?? []).filter((q) => q > QUIET_LIMIT).length;
	const env = rec.environment ?? {};
	const module = env.module_sha256
		? `sha256 ${env.module_sha256}`
		: env.module_md5
			? `md5 ${env.module_md5}`
			: 'not recorded';
	return [
		rec.case,
		rec.fixture,
		rec.arm,
		clause(rec),
		ratio,
		`${(rec.wall_s?.[subject] ?? []).length} (noisy ${noisy})`,
		rec.free?.status ?? 'not measured',
		rec.memory ? rec.memory.status : 'not recorded',
		module
	].join(' | ');
}

export function table(recs: Loaded[]): string {
	const out: string[] = ['# Evidence table', ''];
	const counts = STATUSES.map((s) => `${s} ${recs.filter((r) => r.status === s).length}`);
	out.push(`${recs.length} record(s): ${counts.join(', ')}`, '');
	const head = [
		'case',
		'fixture',
		'arm',
		'status',
		'r median (range, n)',
		'retained pairs',
		'free',
		'memory',
		'module'
	];
	for (const status of STATUSES) {
		const rows = recs.filter((r) => r.status === status);
		out.push(`## ${status}`, '');
		if (!rows.length) out.push('none', '');
		else
			out.push(
				`| ${head.join(' | ')} |`,
				`| ${head.map(() => '---').join(' | ')} |`,
				...rows.map((r) => `| ${row(r)} |`),
				''
			);
	}
	out.push('## Fixtures that rest on one arm', '');
	const fixtures = [...new Set(recs.map((r) => r.fixture))].sort();
	for (const f of fixtures) {
		const arms = [...new Set(recs.filter((r) => r.fixture === f).map((r) => r.arm))];
		if (arms.length === 1) out.push(`- ${f}: rests on one arm (${arms[0]})`);
	}
	out.push('', '## May be claimed', '');
	const claimable = recs.filter((r) => r.status === 'strict-cell' || r.status === 'complete');
	out.push(
		claimable.length
			? claimable.map((r) => `- ${r.fixture} ${r.case}: ${clause(r)}`).join('\n')
			: 'none',
		''
	);
	return out.join('\n');
}

export function loadDir(dir: string): Loaded[] {
	return readdirSync(dir)
		.filter((f) => f.endsWith('.json'))
		.sort()
		.map((file) => ({ ...(JSON.parse(readFileSync(join(dir, file), 'utf8')) as Rec), file }));
}

function main(argv: string[]) {
	const [cmd, dirArg] = argv;
	const dir = resolve(dirArg ?? join(fileURLToPath(new URL('.', import.meta.url)), 'records'));
	if (cmd === 'table') {
		console.log(table(loadDir(dir)));
		return;
	}
	if (cmd !== 'check') {
		console.error('usage: manifest.ts check|table [dir]');
		process.exitCode = 2;
		return;
	}
	let bad = 0;
	const recs = loadDir(dir);
	for (const rec of recs) {
		const { errs, ways } = check(rec);
		console.log(`${rec.file}: ${rec.status}${rec.partial ? ' (partial)' : ''}`);
		for (const [subject, w] of Object.entries(ways)) {
			console.log(`  ${subject} r all ${fmt(w.all)}`);
			console.log(`  ${subject} r q<=${QUIET_FAST} ${fmt(w.fast)}`);
			console.log(`  ${subject} r load-adjusted ${fmt(w.adjusted)}`);
		}
		for (const e of errs) console.log(`  ERROR ${e}`);
		bad += errs.length;
	}
	console.log(`${recs.length} record(s), ${bad} error(s)`);
	if (bad) process.exitCode = 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url))
	main(process.argv.slice(2));
