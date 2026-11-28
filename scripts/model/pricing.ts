/**
 * Monthly bills from usage. Ported from `economics/pricing.py` (lineage) and
 * `worker/scripts/economics/pricing.ts` in drupflare (the copy this port was taken from). The
 * drupflare usage derivation (sites, views, render fraction, rows per fill) is not ported: it is
 * Drupal-specific and gmux has no measured input for it. A caller passes usage in absolute units and
 * the plan's rate card, so every figure is a parameter. The drupflare Durable Object request and
 * GB-s lines round up to the next million, as the TypeScript does; the .py does not.
 *
 * Plans and rates come from rates.ts; a test that checks a number against a plan passes its own card.
 */

export interface Plan {
	usdPerMonth: number;
	requestsIncluded: number;
	cpuMsIncluded: number;
	usdPerMillionRequests: number;
	usdPerMillionCpuMs: number;
	scriptsIncluded?: number;
	usdPerScript?: number;
}

export interface DurableObjectCard {
	requestsIncluded: number;
	usdPerMillionRequests: number;
	gbSIncluded: number;
	usdPerMillionGbS: number;
	rowsWrittenIncluded: number;
	usdPerMillionRowsWritten: number;
	usdPerGbMonth: number;
}

export interface Usage {
	requests: number;
	cpuMs: number;
	scripts?: number;
	doRequests: number;
	doGbS: number;
	rowsWritten: number;
	/** billed in full: drupflare's TypeScript charges every stored GB, with no allowance */
	storageGb: number;
}

export interface Charge {
	total: number;
	parts: Record<string, number>;
}

/** the cost of one month: the plan's base, its metered lines over their allowances, and the object lines */
export function monthCharge(plan: Plan, dob: DurableObjectCard, u: Usage): Charge {
	const req =
		(Math.max(0, u.requests - plan.requestsIncluded) / 1e6) * plan.usdPerMillionRequests;
	const cpu = (Math.max(0, u.cpuMs - plan.cpuMsIncluded) / 1e6) * plan.usdPerMillionCpuMs;
	const scripts =
		Math.max(0, (u.scripts ?? 0) - (plan.scriptsIncluded ?? 0)) * (plan.usdPerScript ?? 0);
	const doReq =
		Math.ceil(Math.max(0, u.doRequests - dob.requestsIncluded) / 1e6) *
		dob.usdPerMillionRequests;
	const doGbs = Math.ceil(Math.max(0, u.doGbS - dob.gbSIncluded) / 1e6) * dob.usdPerMillionGbS;
	const rows =
		(Math.max(0, u.rowsWritten - dob.rowsWrittenIncluded) / 1e6) * dob.usdPerMillionRowsWritten;
	const storage = u.storageGb * dob.usdPerGbMonth;
	const parts = {
		base: plan.usdPerMonth,
		req,
		cpu,
		scripts,
		do_req: doReq,
		do_gbs: doGbs,
		rows,
		storage
	};
	return { total: Object.values(parts).reduce((a, b) => a + b, 0), parts };
}

/**
 * Cost of one more object-backed site: its storage plus the requests that reach its object. Only
 * the marginal half of drupflare's crossover.py is ported; its attributional half charges a
 * Cloudflare-wide published emissions total and is not used (see docs/impact.md).
 */
export function marginalSiteMonth(
	siteGb: number,
	views: number,
	doHitFrac: number,
	dob: Pick<DurableObjectCard, 'usdPerGbMonth' | 'usdPerMillionRequests'>
): number {
	return siteGb * dob.usdPerGbMonth + ((views * doHitFrac) / 1e6) * dob.usdPerMillionRequests;
}

export const HOURS_PER_MONTH = 730;

/**
 * One continuously busy native core moved to gmux: CPU-hours after `q` of the work is removed, and
 * the month's cost on a plan with CPU pricing only (requests excluded, as the roadmap's Economics
 * table states). `r` is gmux CPU per unit of remaining work.
 */
export function busyCoreMonth(
	q: number,
	r: number,
	plan: Pick<Plan, 'usdPerMonth' | 'cpuMsIncluded' | 'usdPerMillionCpuMs'>
): { cpuHours: number; usd: number } {
	const cpuHours = HOURS_PER_MONTH * r * (1 - q);
	const cpuMs = cpuHours * 3.6e6;
	const usd =
		plan.usdPerMonth +
		(Math.max(0, cpuMs - plan.cpuMsIncluded) / 1e6) * plan.usdPerMillionCpuMs;
	return { cpuHours, usd };
}
