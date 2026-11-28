import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { check, loadDir, table, type Rec } from '../suites/evidence/manifest.ts';

const HEX = 'a'.repeat(64);
const dir = mkdtempSync(join(tmpdir(), 'evidence-'));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

function strict(over: Partial<Rec> = {}): Rec {
	return {
		case: 'good',
		fixture: 'digest',
		status: 'strict-cell',
		arm: 'katybug',
		partial: false,
		reference: 'native',
		subjects: ['gmux'],
		environment: { host: 'paisley-park', module_sha256: HEX, manifest_inputs: HEX },
		inputs: [{ name: 'd8', sha256: null, note: 'eight files, hashes not kept' }],
		outputs: [{ name: 'digest', sha256: null, note: 'prefix only' }],
		wall_s: { native: [1, 1, 1, 1, 1], gmux: [0.5, 0.6, 0.7, 0.8, 0.9] },
		quiet: [0.1, 0.1, 0.1, 0.1, 0.1],
		load: { native: [0, 0, 0, 0, 0], gmux: [0, 0, 0, 0, 0] },
		files: ['samples.tsv'],
		equal: [true, true, true, true, true],
		memory: { m_delta: null, status: 'unseparated', note: 'rss noise above the difference' },
		...over
	};
}

function load(recs: Rec[]): Rec[] {
	const sub = mkdtempSync(join(dir, 'case-'));
	recs.forEach((r, i) => writeFileSync(join(sub, `${i}.json`), JSON.stringify(r)));
	return loadDir(sub);
}

function errorsOf(rec: Rec): string[] {
	return check(rec).errs;
}

describe('evidence manifest', () => {
	it('accepts a good strict cell and prints its memory clause', () => {
		const [rec] = load([strict()]);
		expect(errorsOf(rec)).toEqual([]);
		expect(table([rec])).toContain('strict, memory bar unseparated');
	});

	it('refuses a strict cell with a missing native sample', () => {
		const rec = strict({
			wall_s: { native: [1, 1], gmux: [0.5, 0.6, 0.7] },
			quiet: [0.1, 0.1]
		});
		expect(errorsOf(rec).join('\n')).toContain('missing native sample');
	});

	it('refuses a strict cell with a pair above 1.0', () => {
		const rec = strict({
			wall_s: { native: [1, 1, 1, 1, 1], gmux: [0.5, 0.6, 0.7, 0.8, 1.1] }
		});
		expect(errorsOf(rec).join('\n')).toContain('a pair is above 1.0');
	});

	it('refuses a strict cell whose output hashes differ from native in one sample', () => {
		const rec = strict({ equal: [true, true, false, true, true] });
		expect(errorsOf(rec).join('\n')).toContain('output hashes equal to native in every sample');
	});

	it('keeps a noisy sample and refuses a Mac sample above load 4 under strict', () => {
		const kept = strict({ quiet: [0.9, 0.1, 0.1, 0.1, 0.1] });
		expect(errorsOf(kept)).toEqual([]);
		expect(table([{ ...kept, file: 'x.json' }])).toContain('(noisy 1)');
		const mac = strict({
			environment: { host: 'Mac', module_sha256: HEX, manifest_inputs: HEX },
			load: { native: [0, 0, 0, 0, 0], gmux: [0, 0, 0, 0, 5] }
		});
		expect(errorsOf(mac).join('\n')).toContain('above 4');
	});

	it('refuses a strict cell with no load average on paisley-park samples', () => {
		const rec = strict({ load: undefined });
		expect(errorsOf(rec).join('\n')).toContain('no load average per sample');
	});

	it('refuses complete without a Free pass', () => {
		const rec = strict({
			status: 'complete',
			agree: { differ: [] },
			free: { status: 'fail', note: 'sha224 at 64 MiB' }
		});
		expect(errorsOf(rec).join('\n')).toContain('free.status pass');
	});

	it('refuses not-passing when nothing differs', () => {
		const rec = strict({
			status: 'not-passing',
			wall_s: undefined,
			quiet: undefined,
			load: undefined,
			equal: [true],
			agree: { differ: [] }
		});
		expect(errorsOf(rec).join('\n')).toContain('nothing differs');
	});

	it('refuses blocked without an owner', () => {
		const rec = strict({
			status: 'blocked',
			owner: undefined,
			blocker: 'perl does not build',
			log: 'build.log'
		});
		expect(errorsOf(rec).join('\n')).toContain('blocked needs an owner');
	});

	it('refuses a sha256 that is not 64 hex', () => {
		const rec = strict({ outputs: [{ name: 'digest', sha256: 'abc' }] });
		expect(errorsOf(rec).join('\n')).toContain('sha256 is not 64 lowercase hex');
	});

	it('refuses a strict cell whose memory bar is exceeded', () => {
		const rec = strict({ memory: { m_delta: 1.4, status: 'exceeded', note: 'pages' } });
		expect(errorsOf(rec).join('\n')).toContain('memory exceeded refuses strict-cell');
	});

	it('marks a fixture measured on one arm only', () => {
		const census = strict({
			case: 'lighttpd',
			fixture: 'serving',
			status: 'correctness-only',
			arm: 'census-wasm32',
			wall_s: undefined,
			quiet: undefined,
			load: undefined,
			equal: [true, true]
		});
		expect(table([{ ...census, file: 'c.json' }])).toContain(
			'- serving: rests on one arm (census-wasm32)'
		);
	});
});
