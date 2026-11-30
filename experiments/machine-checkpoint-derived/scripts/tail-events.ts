import { readFileSync, writeFileSync } from 'node:fs';

// node tail-events.ts TAILLOG OUT.json: cpuTime and wallTime per tagged invocation, URLs dropped
const [log, out] = process.argv.slice(2);
if (!log || !out) throw new Error('usage: tail-events.ts TAILLOG OUT.json');
const text = readFileSync(log, 'utf8');
const events: any[] = [];
let depth = 0;
let start = -1;
let inString = false;
for (let i = 0; i < text.length; i++) {
	const ch = text[i];
	if (inString) {
		if (ch === '\\') i++;
		else if (ch === '"') inString = false;
		continue;
	}
	if (ch === '"') inString = true;
	else if (ch === '{') {
		if (depth === 0) start = i;
		depth++;
	} else if (ch === '}') {
		depth--;
		if (depth === 0 && start >= 0) {
			try {
				events.push(JSON.parse(text.slice(start, i + 1)));
			} catch {}
			start = -1;
		}
	}
}
const rows = events.flatMap((e) => {
	const url = e.event?.request?.url;
	if (!url) return [];
	const params = new URL(url).searchParams;
	return [
		{
			tag: params.get('tag'),
			path: new URL(url).pathname,
			entrypoint: e.entrypoint ?? null,
			outcome: e.outcome,
			cpuTime: e.cpuTime,
			wallTime: e.wallTime
		}
	];
});
writeFileSync(out, JSON.stringify(rows, null, 1));
console.log(`${events.length} events, ${rows.length} with a request`);
