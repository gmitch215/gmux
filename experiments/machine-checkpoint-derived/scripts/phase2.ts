import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { setTimeout as pause } from 'node:timers/promises';
import { readMeter } from '../../../../js/folio/experiments/consumer/drive.ts';
import {
	createApi,
	credentials,
	inventory,
	inventoryDiff,
	retire,
	spawnWrangler,
	stopTail,
	wranglerPath
} from '../../../../js/folio/experiments/lib/cloudflare.ts';

// node phase2.ts OUT.json TAILLOG [--dry]
// Needs FOLIO_CLOUDFLARE_ACCOUNT_ID and FOLIO_CLOUDFLARE_API_TOKEN (the STUDENT account, through the
// wrapper). The worker URL and the account id are never printed or written; TAILLOG holds the URL
// and stays outside the repositories.
const [outFile, tailLog] = process.argv.slice(2);
const dry = process.argv.includes('--dry');
if (!outFile || !tailLog) throw new Error('usage: phase2.ts OUT.json TAILLOG [--dry]');
const OBJECTS = Number(process.env.OBJECTS ?? 5);
const ROW_LIMIT = 3000;
const EXPECTED = '504832ca4f576454c1e2393b2cab3942a54fcd26faf099128cf9c05cd11641b8';
const price = {
	objects: OBJECTS,
	checkpointsPerObject: 2,
	rowsWrittenExpected: 950,
	rowsWrittenStop: ROW_LIMIT,
	rowsWrittenSpecCap: 20000,
	requestsAbout: OBJECTS * 22
};
console.log(JSON.stringify({ price }));
if (dry) process.exit(0);

const local = process.env.LOCAL_URL;
const creds = local
	? ({ account: '', token: '', label: 'Free plan' } as ReturnType<typeof credentials>)
	: credentials({
	FOLIO_CLOUDFLARE_ACCOUNT_ID: process.env.FOLIO_CLOUDFLARE_ACCOUNT_ID,
	FOLIO_CLOUDFLARE_API_TOKEN: process.env.FOLIO_CLOUDFLARE_API_TOKEN
});
const api = createApi(creds);
const stamp = Math.floor(Date.now() / 1000);
const name = `cfw-g1-gmux-derived-${stamp}`;
const here = new URL('..', import.meta.url);
const clean = (text: string) => text.replace(/https:\/\/\S+\.workers\.dev\S*/g, '<url>');

const mine = (e: Record<string, unknown>) =>
	String(e.name ?? '').startsWith('cfw-g1-gmux-derived') ||
	String(e.script ?? '').startsWith('cfw-g1-gmux-derived');

interface Call {
	obj: string;
	tag: string;
	op: string;
	status: number | string;
	driverMs: number;
	body: Record<string, unknown>;
}
const calls: Call[] = [];
let rowsWritten = 0;
let base = '';

async function call(obj: string, tag: string, path: string, extra = ''): Promise<Call> {
	const started = performance.now();
	let status: number | string = 0;
	let body: Record<string, unknown> = {};
	try {
		const response = await fetch(`${base}${path}?do=${obj}&tag=${tag}${extra}`, {
			signal: AbortSignal.timeout(120_000)
		});
		status = response.status;
		const text = await response.text();
		try {
			body = JSON.parse(text);
		} catch {
			body = { text: text.slice(0, 120) };
		}
	} catch (error) {
		status = 'fetch-error';
		body = { error: String(error).slice(0, 160) };
	}
	const c: Call = {
		obj,
		tag,
		op: path.slice(1),
		status,
		driverMs: Math.round(performance.now() - started),
		body
	};
	calls.push(c);
	rowsWritten += Number(body.rowsWritten ?? 0);
	if (rowsWritten > ROW_LIMIT) throw new Error(`stop: ${rowsWritten} rows written passes ${ROW_LIMIT}`);
	return c;
}

const q = (s: string) => `&${s}`;
const enc = encodeURIComponent;

async function cycle(n: number) {
	const obj = `g1-${stamp}-${n}`;
	const t = (s: string) => `o${n}-${s}`;
	const out: Record<string, unknown> = { obj: n };
	await call(obj, t('boot'), '/boot', q('pages=800&wall=20000'));
	await call(obj, t('exec'), '/exec', q(`cmd=${enc('yes | head -c 100000000 | sha256sum > /sum &')}&wall=3000`));
	const run = await call(obj, t('run'), '/run', q('wall=3000'));
	out.midRun = !String(run.body.out ?? '').includes(EXPECTED);
	const ck1 = await call(obj, t('ckpt1'), '/checkpoint');
	out.ckpt1 = ck1.status;
	const instance1 = ck1.body.instance;
	await call(obj, t('abort1'), '/abort');
	const who1 = await call(obj, t('who1'), '/who');
	out.newInstance1 = who1.body.instance !== instance1;
	await call(obj, t('restore1'), '/restore', q('pages=800'));
	let text = '';
	const wait = await call(obj, t('wait'), '/exec', q(`cmd=${enc('wait; cat /sum; echo ALIVE-$((6*7))')}&wall=8000`));
	text += String(wait.body.out ?? '');
	for (let i = 0; i < 20 && !text.includes('ALIVE-42'); i++) {
		const r = await call(obj, t(`finish${i}`), '/run', q('until=ALIVE-42&wall=8000'));
		text += String(r.body.out ?? '');
	}
	out.exact1 = text.match(/([0-9a-f]{64})/)?.[1] === EXPECTED;
	out.alive1 = text.includes('ALIVE-42');
	const ck2 = await call(obj, t('ckpt2'), '/checkpoint');
	out.ckpt2 = ck2.status;
	const instance2 = ck2.body.instance;
	await call(obj, t('abort2'), '/abort');
	const who2 = await call(obj, t('who2'), '/who');
	out.newInstance2 = who2.body.instance !== instance2;
	await call(obj, t('restore2'), '/restore', q('pages=800'));
	let live = '';
	const e3 = await call(obj, t('live'), '/exec', q(`cmd=${enc('echo LIVE-$((6*7))')}&wall=8000`));
	live += String(e3.body.out ?? '');
	for (let i = 0; i < 10 && !live.includes('LIVE-42'); i++) {
		const r = await call(obj, t(`live${i}`), '/run', q('until=LIVE-42&wall=8000'));
		live += String(r.body.out ?? '');
	}
	out.alive2 = live.includes('LIVE-42');
	await call(obj, t('sizes'), '/sizes');
	return out;
}

if (local) {
	base = local;
	const done: Record<string, unknown>[] = [];
	for (let n = 1; n <= OBJECTS; n++) {
		done.push(await cycle(n));
		console.log(JSON.stringify({ object: n, rowsWritten, ...done.at(-1) }));
	}
	writeFileSync(outFile, JSON.stringify({ local: true, summaries: done, workerRowsWritten: rowsWritten, calls }, null, 1));
	process.exit(0);
}

const counts = (i: Awaited<ReturnType<typeof inventory>>) =>
	Object.fromEntries(Object.entries(i).map(([k, v]) => [k, v === null ? null : v.length]));
const inventoryBefore = await inventory(api);
const meterBefore = await readMeter(creds.account, creds.token);
console.log(JSON.stringify({ meterBefore, scripts: inventoryBefore.scripts?.length }));
if (meterBefore.error) throw new Error(`meter unreadable: ${meterBefore.error}`);
if (meterBefore.rowsWritten > 80_000) throw new Error(`${meterBefore.rowsWritten} rows already written today`);

const summaries: Record<string, unknown>[] = [];
let tail: ReturnType<typeof spawnWrangler> | undefined;
let failure = '';
const deployed = Date.now();
try {
	const out = execFileSync(
		process.execPath,
		[wranglerPath(), 'deploy', '--config', new URL('wrangler.jsonc', here).pathname, '--name', name],
		{
			cwd: here,
			env: {
				...process.env,
				CLOUDFLARE_ACCOUNT_ID: creds.account,
				CLOUDFLARE_API_TOKEN: creds.token,
				WRANGLER_SEND_METRICS: 'false'
			},
			encoding: 'utf8',
			stdio: ['ignore', 'pipe', 'pipe'],
			maxBuffer: 1 << 26
		}
	);
	base = /https:\/\/\S+\.workers\.dev/.exec(out)?.[0] ?? '';
	if (!base) throw new Error('could not read the worker URL');
	console.log('deployed');
	tail = spawnWrangler(creds, ['tail', name, '--format', 'json'], new URL(`file://${tailLog}`), {
		cwd: here
	});
	for (let i = 0; i < 40; i++) {
		await pause(1000);
		try {
			if (readFileSync(tailLog, 'utf8').includes('Connected')) break;
		} catch {}
	}
	await pause(2000);
	for (let n = 1; n <= OBJECTS; n++) {
		summaries.push(await cycle(n));
		console.log(JSON.stringify({ object: n, rowsWritten, ...summaries.at(-1) }));
	}
	await pause(8000);
} catch (error) {
	failure = clean(String(error));
	console.log(`failure: ${failure.slice(0, 400)}`);
} finally {
	await stopTail(tail);
	let retired = 'ok';
	try {
		await retire(api, name, ['MachineDO']);
	} catch (error) {
		retired = clean(String(error)).slice(0, 200);
	}
	const inventoryAfter = await inventory(api);
	const diff = inventoryDiff(inventoryBefore, inventoryAfter, mine);
	console.log(JSON.stringify({ retired, inventoryDiff: diff, equal: diff.length === 0 }));
	// the meter lags the writes by a few minutes: read until it moves, at most 8 minutes
	let meterAfter = await readMeter(creds.account, creds.token);
	for (let i = 0; i < 8 && meterAfter.rowsWritten === meterBefore.rowsWritten; i++) {
		await pause(60_000);
		meterAfter = await readMeter(creds.account, creds.token);
	}
	console.log(JSON.stringify({ meterAfter }));
	writeFileSync(
		outFile,
		JSON.stringify(
			{
				name,
				deployedAt: new Date(deployed).toISOString(),
				price,
				failure,
				summaries,
				workerRowsWritten: rowsWritten,
				meterBefore,
				meterAfter,
				retired,
				inventoryDiff: diff,
				inventoryCounts: { before: counts(inventoryBefore), after: counts(inventoryAfter) },
				calls
			},
			null,
			1
		)
	);
}
