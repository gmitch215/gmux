import {
	changedPages,
	hashPages,
	type CheckpointStore
} from '../../../../js/folio/src/memory/continuation.ts';
import { pageBytes } from '../../../../js/folio/src/memory/pages.ts';

// saveCheckpoint with views instead of copies: the machine that checkpointed holds still, and a
// copy of every page on a first commit would double the image
export function commitViews(store: CheckpointStore, memory: WebAssembly.Memory, state: string) {
	const hashes = hashPages(memory);
	const previous = store.latest();
	const view = new Uint8Array(memory.buffer);
	const pages = new Map<number, Uint8Array>();
	for (const p of changedPages(hashes, previous?.hashes))
		pages.set(p, view.subarray(p * pageBytes, (p + 1) * pageBytes));
	store.commit(
		{
			epoch: (previous?.epoch ?? 0) + 1,
			byteLength: memory.buffer.byteLength,
			hashes,
			globals: {},
			state
		},
		pages
	);
}

// reads the latest checkpoint a group of 16 pages at a time straight into `into`, one group's
// decoded pages alive at once; loadCheckpoint holds every decoded page before it writes any
export function restoreChunked(store: CheckpointStore, into: Uint8Array): string {
	const manifest = store.latest()!;
	const count = manifest.byteLength / pageBytes;
	for (let first = 0; first < count; first += 16) {
		const indexes: number[] = [];
		for (let p = first; p < Math.min(first + 16, count); p++) indexes.push(p);
		const found = store.pages(manifest.epoch, indexes);
		for (const p of indexes) {
			const page = found.get(p);
			if (!page) throw new Error(`page ${p} has no copy`);
			into.set(page, p * pageBytes);
		}
	}
	return manifest.state!;
}
