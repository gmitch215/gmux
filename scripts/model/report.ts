/**
 * Prints the generated tables for docs/impact.md. Run with
 * `node --no-warnings --experimental-strip-types scripts/model/report.ts`.
 */
import { capacitySaving, marginalSaving, removalForSaving } from './impact.ts';
import {
	FREE_GBS_PER_DAY,
	FREE_IDLE_WAKE,
	FREE_IDLE_WAKE_FIXED,
	JOB_ENERGY,
	residencyGbSPerDay,
	type Arm,
	type Workload
} from './measured.ts';
import { busyCoreMonth } from './pricing.ts';
import { WORKERS_PAID } from './rates.ts';

const WORKLOADS: Workload[] = ['lua', 'gzip', 'bzip2', 'sqlite', 'sed', 'gawk'];
const ARMS: Arm[] = ['native', 'node', 'async', 'workerd', 'katybug'];
const pct = (x: number) => `${(x * 100).toFixed(1)}%`;

function energyTable(): string {
	const rows = [
		'| workload | arm | kept | J/job median | J/job range | ratio to native | ms/job median |',
		'| --- | --- | ---: | ---: | --- | ---: | ---: |'
	];
	for (const w of WORKLOADS) {
		const native = JOB_ENERGY.find((c) => c.workload === w && c.arm === 'native')!;
		for (const a of ARMS) {
			const c = JOB_ENERGY.find((x) => x.workload === w && x.arm === a)!;
			rows.push(
				`| ${w} | ${a} | ${c.kept} | ${c.jPerJobMedian.toFixed(3)} | ${c.jPerJobMin.toFixed(3)} to ${c.jPerJobMax.toFixed(3)} | ${(c.jPerJobMedian / native.jPerJobMedian).toFixed(1)}x | ${c.msPerJobMedian.toFixed(1)} |`
			);
		}
	}
	return rows.join('\n');
}

function residencyTable(): string {
	const gbs = residencyGbSPerDay(FREE_IDLE_WAKE.wakesPerDay!, FREE_IDLE_WAKE.wallMsPerWake);
	const fixed = FREE_IDLE_WAKE_FIXED.reportedGbSPerDay;
	return [
		'| case | wall per wake | wakes per day | GB-s per day | share of Free 13,000 |',
		'| --- | ---: | ---: | ---: | ---: |',
		`| ${FREE_IDLE_WAKE.label} | ${FREE_IDLE_WAKE.wallMsPerWake} ms | ${FREE_IDLE_WAKE.wakesPerDay!.toLocaleString('en-US')} | ${gbs.toFixed(0)} | ${pct(gbs / FREE_GBS_PER_DAY)} |`,
		`| ${FREE_IDLE_WAKE_FIXED.label} | ${FREE_IDLE_WAKE_FIXED.wallMsPerWake} ms | not reported | ${fixed} | ${pct(fixed / FREE_GBS_PER_DAY)} |`
	].join('\n');
}

function sensitivityTable(): string {
	const rows = [
		'| native util | capacity q=0 | capacity q=0.5 | capacity q=0.9 | marginal q=0 | marginal q=0.5 | marginal q=0.9 |',
		'| ---: | ---: | ---: | ---: | ---: | ---: | ---: |'
	];
	for (const u of [0.1, 0.2, 0.35, 0.5, 0.8]) {
		rows.push(
			`| ${pct(u)} | ${[0, 0.5, 0.9].map((q) => pct(capacitySaving(u, 1.1, q, 0.5))).join(' | ')} | ${[0, 0.5, 0.9].map((q) => pct(marginalSaving(u, 1.1, q, 0.5))).join(' | ')} |`
		);
	}
	return rows.join('\n');
}

function removalTable(): string {
	const rows = ['| native util | u_h 1.0 | u_h 0.5 |', '| ---: | ---: | ---: |'];
	for (const u of [0.1, 0.2, 0.5, 1]) {
		rows.push(
			`| ${pct(u)} | ${pct(removalForSaving(0.9, u, 1.1, 1))} | ${pct(removalForSaving(0.9, u, 1.1, 0.5))} |`
		);
	}
	return rows.join('\n');
}

function busyCoreTable(): string {
	const rows = ['| work removed q | CPU-hours | base + CPU |', '| ---: | ---: | ---: |'];
	for (const q of [0, 0.25, 0.5, 0.75, 0.9, 0.99]) {
		const m = busyCoreMonth(q, 1.1, WORKERS_PAID);
		rows.push(`| ${pct(q)} | ${Math.round(m.cpuHours)} | $${m.usd.toFixed(2)} |`);
	}
	return rows.join('\n');
}

console.log(`## Energy per job\n\n${energyTable()}\n`);
console.log(`## Residency\n\n${residencyTable()}\n`);
console.log(`## Capacity and marginal savings, r 1.1, u_h 0.5\n\n${sensitivityTable()}\n`);
console.log(`## Removal for a 90% saving\n\n${removalTable()}\n`);
console.log(`## One busy core, Workers Paid\n\n${busyCoreTable()}\n`);
