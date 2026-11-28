/**
 * Cloudflare's published prices for the three plans the models price against. Ported from
 * `worker/scripts/economics/rates.ts` in drupflare (the copy this port was taken from; its rates
 * are dated 2026-09-20). Re-read on 2026-11-28 from developers.cloudflare.com: the Workers pricing
 * page (dateModified 2026-11-18), the Workers for Platforms pricing page (dateModified 2026-04-21)
 * and the Durable Objects pricing page (dateModified 2026-11-13). No figure changed. The
 * drupflare Cloudflare for SaaS, R2 and service-binding cards are not ported; no gmux model uses them.
 */

export const RATES_RETRIEVED = '2026-11-28';

/** Workers Paid. Minimum $5 per account per month. */
export const WORKERS_PAID = {
	usdPerMonth: 5,
	requestsIncluded: 10e6,
	cpuMsIncluded: 30e6,
	usdPerMillionRequests: 0.3,
	usdPerMillionCpuMs: 0.02
} as const;

/** Workers for Platforms. Subrequests are not billed: the dispatch, user and outbound chain is one request. */
export const WORKERS_FOR_PLATFORMS = {
	usdPerMonth: 25,
	requestsIncluded: 20e6,
	cpuMsIncluded: 60e6,
	scriptsIncluded: 1000,
	usdPerMillionRequests: 0.3,
	usdPerMillionCpuMs: 0.02,
	usdPerScript: 0.02
} as const;

/** Durable Objects, paid plan. Each metered line bills its excess over the allowance, rounded up to the next million. */
export const DURABLE_OBJECTS = {
	requestsIncluded: 1e6,
	usdPerMillionRequests: 0.15,
	gbSIncluded: 400_000,
	usdPerMillionGbS: 12.5,
	rowsWrittenIncluded: 50e6,
	usdPerMillionRowsWritten: 1.0,
	storageGbIncluded: 5,
	usdPerGbMonth: 0.2
} as const;
