import { readFileSync } from 'node:fs';
import { type Block, parse } from './functions.ts';

/** a dispatch at KATYBUG_STREAM_ENTRY is followed by this pc, then the guest rdi as a uint64 */
export const MARK = 0xffffffff;

export interface Stream {
	/** the block pc of each dispatch, in order */
	pcs: Uint32Array;
	/** the dispatch index (into pcs) of each entry of the guest function, with its rdi */
	entries: { at: number; rdi: bigint }[];
}

export function parseStream(buf: Uint8Array): Stream {
	const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
	const pcs = new Uint32Array(buf.byteLength >>> 2);
	const entries: Stream['entries'] = [];
	let count = 0;
	for (let at = 0; at + 4 <= buf.byteLength; at += 4) {
		const v = view.getUint32(at, true);
		if (v === MARK) {
			entries.push({ at: count - 1, rdi: view.getBigUint64(at + 4, true) });
			at += 8;
			continue;
		}
		pcs[count++] = v;
	}
	return { pcs: pcs.subarray(0, count), entries };
}

/** dispatches per block pc */
export function countByPc(stream: Stream): Map<number, number> {
	const counts = new Map<number, number>();
	for (const pc of stream.pcs) counts.set(pc, (counts.get(pc) ?? 0) + 1);
	return counts;
}

/**
 * Totals check against a fine dump: each block's dispatches equal its runs, so the IR ops match too.
 * Returns the mismatches (empty when the stream and the dump agree).
 */
export function checkTotals(stream: Stream, blocks: Block[]): { runs: bigint; ops: bigint; mismatches: string[] } {
	const counts = countByPc(stream);
	const mismatches: string[] = [];
	let runs = 0n;
	let ops = 0n;
	const known = new Set<number>();
	for (const b of blocks) {
		const pc = Number(b.pc);
		known.add(pc);
		runs += b.runs;
		ops += b.runs * BigInt(b.ins.length);
		const got = counts.get(pc) ?? 0;
		if (BigInt(got) !== b.runs) mismatches.push(`block 0x${pc.toString(16)}: stream ${got}, dump ${b.runs}`);
	}
	for (const [pc, got] of counts) if (!known.has(pc)) mismatches.push(`block 0x${pc.toString(16)}: stream ${got}, not in dump`);
	return { runs, ops, mismatches };
}

if (process.argv[1]?.endsWith('stream.ts')) {
	const [streamPath, dumpPath] = process.argv.slice(2);
	if (!streamPath || !dumpPath) throw new Error('usage: stream.ts <stream> <dump.hot>');
	const stream = parseStream(readFileSync(streamPath));
	const blocks = parse(readFileSync(dumpPath, 'utf8'));
	const { runs, ops, mismatches } = checkTotals(stream, blocks);
	console.log(`dispatches ${stream.pcs.length}, entries ${stream.entries.length}`);
	console.log(`dump block runs ${runs}, IR ops ${ops}, blocks ${blocks.length}`);
	console.log(`mismatches ${mismatches.length}`);
	for (const m of mismatches.slice(0, 20)) console.log(m);
}
