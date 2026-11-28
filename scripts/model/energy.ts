/**
 * Host power and energy primitives. Ported from `economics/energy.py` (lineage) and
 * `worker/scripts/economics/energy.ts` in drupflare (the copy this port was taken from). Where the
 * two disagree the TypeScript wins: the .py still carries PEAK_W 460 and CORES 128, the SPECpower
 * result below has PEAK_W 711 and CORES 320. The drupflare VPS-versus-Drupal comparison rows are
 * not ported; they have no gmux input.
 */

// SPECpower_ssj2008 result power_ssj2008-20251021-01543 (test date 2025-10-16), Dell PowerEdge
// R6725, AMD EPYC 9845: 2 chips, 320 cores, 640 threads. The curve is read from the result text
// (Aggregate Power table, Average W column), retrieved 2026-11-28.
// https://www.spec.org/power_ssj2008/results/res2025q4/power_ssj2008-20251021-01543.txt
export const IDLE_W = 135;
export const PEAK_W = 711;
export const CORES = 320;
export const THREADS_PER_HOST = 640;

/** target load (0 to 1) against average watts, published */
export const SPEC_CURVE: readonly (readonly [number, number])[] = [
	[0, 135],
	[0.1, 256],
	[0.2, 307],
	[0.3, 357],
	[0.4, 411],
	[0.5, 466],
	[0.6, 524],
	[0.7, 562],
	[0.8, 611],
	[0.9, 662],
	[1, 711]
];

// Uptime Institute 2025, carried from drupflare energy.ts. Not re-read in G39.
export const PUE_HYPERSCALE = 1.15;

/** the host's draw at a target load, interpolated between the published points */
export function specWattsAt(load: number): number {
	for (let i = 1; i < SPEC_CURVE.length; i += 1) {
		const [u1, w1] = SPEC_CURVE[i]!;
		if (load <= u1) {
			const [u0, w0] = SPEC_CURVE[i - 1]!;
			return w0 + ((load - u0) / (u1 - u0)) * (w1 - w0);
		}
	}
	return PEAK_W;
}

/** the linear first-order model drupflare uses for one busy core: its marginal share plus its idle share */
export const W_PER_BUSY_CORE = (PEAK_W - IDLE_W) / CORES + IDLE_W / CORES;

/** watts charged to one busy core-second when the host runs at a load */
export function wattsPerBusyCore(load: number): number {
	return specWattsAt(load) / (load * CORES);
}

/** kWh for CPU-seconds executed on a host, at the busy-core power and the hyperscale PUE */
export function kwhForBusyCoreSeconds(cpuSeconds: number, pue = PUE_HYPERSCALE): number {
	return (cpuSeconds * W_PER_BUSY_CORE * pue) / 3600 / 1000;
}
