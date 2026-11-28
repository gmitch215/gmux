import { describe, expect, it } from 'vitest';
import {
	kwhForBusyCoreSeconds,
	specWattsAt,
	wattsPerBusyCore
} from '../../scripts/model/energy.ts';
import {
	capacitySaving,
	hostSlope,
	marginalSaving,
	removalForSaving
} from '../../scripts/model/impact.ts';
import {
	FREE_GBS_PER_DAY,
	FREE_IDLE_WAKE,
	JOB_ENERGY,
	assertJobEnergy,
	jobEnergy,
	residencyGbSPerDay
} from '../../scripts/model/measured.ts';
import {
	busyCoreMonth,
	marginalSiteMonth,
	monthCharge,
	type Plan
} from '../../scripts/model/pricing.ts';

// drupflare's inputs (economics/energy.ts, pricing.ts, crossover.ts), fixtures only
const CACHED_MS = 1.8;
const RENDER_MS = 60.2;
// drupflare render-fraction.ts: 5 saves a day, 5 pages per save, over requests per day
const frac = (views: number) => (5 * 5) / ((views * 12) / 365);

const pct = (x: number) => (Math.round(x * 1000) / 10).toFixed(1);

describe('energy port', () => {
	it('reproduces drupflare energy.ts kWh per year for its cache-plus-render inputs', () => {
		const kwh = (views: number) => {
			const cpuS =
				(views * 12 * ((1 - frac(views)) * CACHED_MS + frac(views) * RENDER_MS)) / 1000;
			return kwhForBusyCoreSeconds(cpuS).toFixed(4);
		};
		expect(kwh(100_000)).toBe('0.0019');
		expect(kwh(1_000_000)).toBe('0.0157');
	});

	it('charges a busy core its share of the curve at the load', () => {
		expect(specWattsAt(0.2)).toBe(307);
		expect(specWattsAt(0.35)).toBeCloseTo(384, 6);
		expect(wattsPerBusyCore(0.5)).toBeCloseTo(466 / (0.5 * 320), 9);
	});
});

describe('pricing port', () => {
	// drupflare pricing.ts's Workers for Platforms card and Durable Objects card, as of 2026-09-20
	const wfp: Plan = {
		usdPerMonth: 25,
		requestsIncluded: 20e6,
		cpuMsIncluded: 60e6,
		usdPerMillionRequests: 0.3,
		usdPerMillionCpuMs: 0.02,
		scriptsIncluded: 1000,
		usdPerScript: 0.02
	};
	const dob = {
		requestsIncluded: 1e6,
		usdPerMillionRequests: 0.15,
		gbSIncluded: 400_000,
		usdPerMillionGbS: 12.5,
		rowsWrittenIncluded: 50e6,
		usdPerMillionRowsWritten: 1,
		usdPerGbMonth: 0.2
	};

	it('reproduces drupflare pricing.ts for 1,000 sites at 10,000 views a month', () => {
		const sites = 1000;
		const views = sites * 10_000;
		const f = frac(10_000);
		const total = monthCharge(wfp, dob, {
			requests: views,
			cpuMs: views * ((1 - f) * CACHED_MS + f * RENDER_MS),
			scripts: 0,
			doRequests: views * 0.18,
			doGbS: (views * 0.18 * 0.003 + views * f * 0.308) * 0.128,
			rowsWritten: views * f * 1.75,
			storageGb: sites * 0.004726784
		});
		expect(total.total.toFixed(3)).toBe('26.144');
		expect(total.parts['cpu']!.toFixed(3)).toBe('0.048');
		expect(total.parts['do_req']!.toFixed(3)).toBe('0.150');
		expect(total.parts['storage']!.toFixed(3)).toBe('0.945');
	});

	it('reproduces drupflare crossover.ts marginal site cost', () => {
		const siteGb = 4.726784 / 1000;
		expect(marginalSiteMonth(siteGb, 10_000, 0.18, dob).toFixed(5)).toBe('0.00122');
		expect(marginalSiteMonth(siteGb, 100_000, 0.18, dob).toFixed(5)).toBe('0.00365');
	});

	it('reproduces the roadmap Economics busy-core table', () => {
		// the roadmap's Workers Paid card, 2026-09 (L0)
		const paid = { usdPerMonth: 5, cpuMsIncluded: 30e6, usdPerMillionCpuMs: 0.02 };
		const rows: [number, number, string][] = [
			[0, 803, '62.22'],
			[0.25, 602, '47.76'],
			[0.5, 402, '33.31'],
			[0.75, 201, '18.85'],
			[0.9, 80, '10.18'],
			[0.99, 8, '5.00']
		];
		for (const [q, hours, usd] of rows) {
			const m = busyCoreMonth(q, 1.1, paid);
			expect(Math.round(m.cpuHours)).toBe(hours);
			expect(m.usd.toFixed(2)).toBe(usd);
		}
	});
});

describe('impact model', () => {
	it('gives the roadmap slope of 580 W at u_h 0.5', () => {
		expect(hostSlope(0.5)).toBeCloseTo(580, 6);
	});

	it('reproduces the roadmap sensitivity table, r 1.1, u_h 0.5', () => {
		const rows: [number, string, string, string, string, string, string][] = [
			[0.1, '60.0', '80.0', '96.0', '75.1', '87.5', '97.5'],
			[0.2, '33.2', '66.6', '93.3', '58.4', '79.2', '95.8'],
			[0.35, '6.6', '53.3', '90.7', '41.8', '70.9', '94.2'],
			[0.5, '-10.0', '45.0', '89.0', '31.5', '65.8', '93.2'],
			[0.8, '-34.2', '32.9', '86.6', '16.5', '58.2', '91.6']
		];
		for (const [u, c0, c5, c9, m0, m5, m9] of rows) {
			expect([
				pct(capacitySaving(u, 1.1, 0, 0.5)),
				pct(capacitySaving(u, 1.1, 0.5, 0.5)),
				pct(capacitySaving(u, 1.1, 0.9, 0.5)),
				pct(marginalSaving(u, 1.1, 0, 0.5)),
				pct(marginalSaving(u, 1.1, 0.5, 0.5)),
				pct(marginalSaving(u, 1.1, 0.9, 0.5))
			]).toEqual([c0, c5, c9, m0, m5, m9]);
		}
	});

	it('reproduces the roadmap r sweep at 20% native utilization', () => {
		const rows: [number, string, string, string][] = [
			[1.0, '39.3', '69.6', '93.9'],
			[1.1, '33.2', '66.6', '93.3'],
			[1.5, '8.9', '54.5', '90.9'],
			[2.0, '-21.4', '39.3', '87.9']
		];
		for (const [r, a, b, c] of rows) {
			expect([0, 0.5, 0.9].map((q) => pct(capacitySaving(0.2, r, q, 0.5)))).toEqual([
				a,
				b,
				c
			]);
		}
	});

	it('reproduces the roadmap work-that-must-disappear table for a 90% saving', () => {
		const rows: [number, string, string][] = [
			[0.1, '67.3', '75.0'],
			[0.2, '80.4', '85.0'],
			[0.5, '88.1', '90.9'],
			[1, '90.9', '93.1']
		];
		for (const [u, atOne, atHalf] of rows) {
			expect(pct(removalForSaving(0.9, u, 1.1, 1))).toBe(atOne);
			expect(pct(removalForSaving(0.9, u, 1.1, 0.5))).toBe(atHalf);
		}
	});
});

describe('measured inputs', () => {
	it('refuses a figure used on a workload other than the one it was measured on', () => {
		expect(() => jobEnergy('lua', 'native', { workload: 'sed' })).toThrow(/measured on lua/);
		expect(jobEnergy('lua', 'native', { workload: 'lua' }).jPerJobMedian).toBeCloseTo(
			0.2856,
			4
		);
	});

	it('refuses a smoke run and a figure from another session', () => {
		const c = JOB_ENERGY[0]!;
		expect(() => assertJobEnergy({ ...c, kept: 1 })).toThrow(/smoke/);
		expect(() => assertJobEnergy({ ...c, session: 'T6-2' as 'T6-3' })).toThrow(
			/current kernel/
		);
	});

	it('keeps residency in GB-s per day and reproduces the Free meter reading', () => {
		const gbs = residencyGbSPerDay(FREE_IDLE_WAKE.wakesPerDay!, FREE_IDLE_WAKE.wallMsPerWake);
		expect(
			Math.abs(gbs - FREE_IDLE_WAKE.reportedGbSPerDay) / FREE_IDLE_WAKE.reportedGbSPerDay
		).toBeLessThan(0.001);
		expect(Math.round((gbs / FREE_GBS_PER_DAY) * 100)).toBe(71);
		expect(() => residencyGbSPerDay(-1, 10)).toThrow(/count/);
	});
});
