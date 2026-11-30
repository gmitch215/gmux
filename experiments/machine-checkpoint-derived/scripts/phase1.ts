import { readFileSync, writeFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { DurableStore, decodeSnapshot, type Sql } from '../../../src/worker/durable.ts';
import { createPageCodec } from '../../../../js/folio/src/derived/codec.ts';
import {
	sqlDerivedCheckpointStore,
	type DerivedStoreOptions
} from '../../../../js/folio/src/derived/checkpoint.ts';
import { moduleImage } from '../../../../js/folio/src/derived/module-image.ts';
import { loadCheckpoint, type SqlStorage } from '../../../../js/folio/src/memory/continuation.ts';
import { commitViews, kernelDir, median, restoreChunked } from './lib.ts';

// node phase1.ts CHAINDIR OUT.json: the checkpoint chain through the shipping page store and the derived store
const [dir, outFile] = process.argv.slice(2);
if (!dir || !outFile) throw new Error('usage: phase1.ts CHAINDIR OUT.json');
const REPS = Number(process.env.REPS ?? 5);
const configs = (process.env.CONFIGS ?? 'shipping,derived-fast,derived-bytes').split(',');
const chain = JSON.parse(readFileSync(`${dir}/chain.json`, 'utf8')) as {
	steps: { index: number; name: string }[];
};
const images = chain.steps.map((s) => new Uint8Array(readFileSync(`${dir}/ck${s.index}.mem`)));
const states = chain.steps.map((s) => readFileSync(`${dir}/ck${s.index}.state.json`, 'utf8'));
const pages = images[0]!.byteLength / 65536;
const kernel = new Uint8Array(readFileSync(new URL('vmlinux.wasm', kernelDir)));
const module = moduleImage(kernel).image;
const codec = createPageCodec();

interface Counters {
	rows: number;
	bytes: number;
}

// both stores talk to node:sqlite through the same counter: rows changed and payload bytes bound by writes
function counted(db: DatabaseSync, c: Counters) {
	return {
		exec(query: string, ...bindings: unknown[]) {
			const args = bindings.map((v) => (v instanceof ArrayBuffer ? new Uint8Array(v) : v));
			const statement = db.prepare(query);
			if (/^\s*SELECT/i.test(query)) {
				const rows = statement.all(...(args as never[])) as Record<string, unknown>[];
				return { toArray: () => rows, rowsWritten: 0 };
			}
			const r = statement.run(...(args as never[]));
			const writes = /^\s*(INSERT|DELETE|UPDATE|REPLACE)/i.test(query);
			const n = writes ? Number(r.changes) : 0;
			if (writes) {
				c.rows += n;
				for (const v of args)
					if (v instanceof Uint8Array) c.bytes += v.byteLength;
					else if (typeof v === 'string') c.bytes += Buffer.byteLength(v);
			}
			return { toArray: () => [], rowsWritten: n };
		}
	};
}

const one = (db: DatabaseSync, q: string) => Number((db.prepare(q).get() as { n: number }).n ?? 0);

function stored(db: DatabaseSync, kind: 'shipping' | 'derived') {
	if (kind === 'shipping')
		return {
			rows:
				one(db, 'SELECT count(*) AS n FROM gmux_extent') +
				one(db, 'SELECT count(*) AS n FROM gmux_meta') +
				one(db, 'SELECT count(*) AS n FROM gmux_file'),
			bytes:
				one(db, 'SELECT sum(length(data)) AS n FROM gmux_extent') +
				one(db, 'SELECT sum(length(CAST(v AS BLOB))) AS n FROM gmux_meta') +
				one(db, 'SELECT sum(length(data)) AS n FROM gmux_file')
		};
	return {
		rows:
			one(db, 'SELECT count(*) AS n FROM derived_rows') +
			one(db, 'SELECT count(*) AS n FROM derived_manifest'),
		bytes:
			one(db, 'SELECT sum(length(bytes)) AS n FROM derived_rows') +
			one(
				db,
				'SELECT sum(length(hashes) + length(CAST(globals AS BLOB)) + length(CAST(state AS BLOB))) AS n FROM derived_manifest'
			)
	};
}

interface Sample {
	payloadBytes: number;
	rowsWritten: number;
	bytesWritten: number;
	storedRows: number;
	storedBytes: number;
	commitMs: number;
	restoreMs: number;
	restoreChunkedMs: number;
	exactChunked: boolean;
	exact: boolean;
	stateExact: boolean;
}

function run(config: string): Sample[] {
	const db = new DatabaseSync(':memory:');
	const c: Counters = { rows: 0, bytes: 0 };
	const sql = counted(db, c);
	const objective = config === 'derived-bytes' ? 'bytes' : config === 'derived-v1' ? 'v1' : 'fast';
	const dopts: DerivedStoreOptions = {
		codec,
		module,
		objective,
		sync: undefined
	};
	const shipping = config === 'shipping';
	const store = shipping ? new DurableStore(sql as unknown as Sql) : undefined;
	const dstore = shipping ? undefined : sqlDerivedCheckpointStore(sql as unknown as SqlStorage, dopts);
	const memory = new WebAssembly.Memory({ initial: pages });
	const samples: Sample[] = [];
	for (let i = 0; i < images.length; i++) {
		const image = images[i]!;
		new Uint8Array(memory.buffer).set(image);
		const r0 = c.rows;
		const b0 = c.bytes;
		const p0 = dstore ? dstore.stats().bytesWritten : 0;
		const t0 = performance.now();
		let payloadBytes = 0;
		if (store) payloadBytes = store.writeCheckpoint(image, states[i]!).bytes;
		else commitViews(dstore!, memory, states[i]!);
		const commitMs = performance.now() - t0;
		if (dstore) payloadBytes = dstore.stats().bytesWritten - p0;
		const rowsWritten = c.rows - r0;
		const bytesWritten = c.bytes - b0;

		// a new instance reads the store: construct it again over the same rows
		const into = new WebAssembly.Memory({ initial: pages });
		const dest = new Uint8Array(into.buffer);
		let state = '';
		const t1 = performance.now();
		if (shipping) {
			const reborn = new DurableStore(sql as unknown as Sql);
			const rec = reborn.recover()!;
			rec.image.write(dest);
			state = rec.snapshot;
			decodeSnapshot(state);
		} else {
			const reborn = sqlDerivedCheckpointStore(sql as unknown as SqlStorage, dopts);
			const got = loadCheckpoint(reborn, into)!;
			state = got.state!;
			decodeSnapshot(state);
		}
		const restoreMs = performance.now() - t1;
		const exact = Buffer.compare(dest, image) === 0;
		// the path the deployed Worker uses: a fresh store instance reads groups straight into the target
		let restoreChunkedMs = 0;
		let exactChunked = true;
		if (!shipping) {
			const into2 = new Uint8Array(image.byteLength);
			const t2 = performance.now();
			restoreChunked(sqlDerivedCheckpointStore(sql as unknown as SqlStorage, dopts), into2);
			restoreChunkedMs = performance.now() - t2;
			exactChunked = Buffer.compare(into2, image) === 0;
		}
		// the shipping store keeps the state after a newline behind its generation
		const stateText = shipping ? state : state;
		const s = stored(db, shipping ? 'shipping' : 'derived');
		samples.push({
			payloadBytes,
			rowsWritten,
			bytesWritten,
			storedRows: s.rows,
			storedBytes: s.bytes,
			commitMs,
			restoreMs,
			restoreChunkedMs,
			exactChunked,
			exact,
			stateExact: stateText === states[i]
		});
	}
	db.close();
	return samples;
}

const result: Record<string, unknown> = {
	node: process.version,
	pages,
	imageBytes: images[0]!.byteLength,
	moduleImageBytes: module.byteLength,
	reps: REPS,
	steps: chain.steps.map((s) => s.name),
	stateBytes: states.map((s) => Buffer.byteLength(s)),
	configs: {}
};
// arms interleave inside each repetition, so a noisy stretch hits every arm
const byConfig = new Map<string, Sample[][]>(configs.map((c) => [c, []]));
for (let r = 0; r < REPS; r++) {
	for (const config of configs) byConfig.get(config)!.push(run(config));
	console.error(`rep ${r + 1}/${REPS} done`);
}
for (const config of configs) {
	const reps = byConfig.get(config)!;
	const perStep = chain.steps.map((s, i) => {
		const col = (f: (x: Sample) => number) => reps.map((rep) => f(rep[i]!));
		const stable = (f: (x: Sample) => number) => new Set(col(f)).size === 1;
		const ms = (f: (x: Sample) => number) => {
			const v = col(f);
			return { min: Math.min(...v), median: median(v), max: Math.max(...v), all: v };
		};
		return {
			step: s.name,
			payloadBytes: reps[0]![i]!.payloadBytes,
			rowsWritten: reps[0]![i]!.rowsWritten,
			bytesWritten: reps[0]![i]!.bytesWritten,
			storedRows: reps[0]![i]!.storedRows,
			storedBytes: reps[0]![i]!.storedBytes,
			deterministic: stable((x) => x.rowsWritten) && stable((x) => x.bytesWritten) && stable((x) => x.storedBytes),
			commitMs: ms((x) => x.commitMs),
			restoreMs: ms((x) => x.restoreMs),
			restoreChunkedMs: ms((x) => x.restoreChunkedMs),
			exactChunked: reps.every((rep) => rep[i]!.exactChunked),
			exact: reps.every((rep) => rep[i]!.exact),
			stateExact: reps.every((rep) => rep[i]!.stateExact)
		};
	});
	(result.configs as Record<string, unknown>)[config] = perStep;
}
writeFileSync(outFile, JSON.stringify(result, null, 1));
console.error('wrote ' + outFile);
