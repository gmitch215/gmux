/**
 * The Impact Model's two host models, from the roadmap's formulas (The Impact Model). The roadmap
 * names `/tmp/gmux-model/impact.py` as the source of its tables; that file does not exist, so the
 * formulas and tables in the roadmap are the only source. The curve is the published SPECpower
 * curve in energy.ts.
 *
 *   capacity:  S = 1 - u r (1 - q) (P(u_h) / u_h) / P(u)
 *   marginal:  S = 1 - u r (1 - q) P'(u_h) / P(u)
 *
 * u native utilization, u_h host utilization, r gmux CPU per unit of remaining work, q the share of
 * native work that no longer runs. P' is the forward 10% secant of the curve at u_h, which gives the
 * roadmap's 580 W at u_h = 0.5.
 */
import { specWattsAt } from './energy.ts';

/** the host's draw at a load, published curve */
export function hostWatts(load: number): number {
	return specWattsAt(load);
}

/** the forward 10% secant of the curve at a host load, watts per unit of utilization */
export function hostSlope(uh: number): number {
	return (specWattsAt(uh + 0.1) - specWattsAt(uh)) / 0.1;
}

/** saving S under the capacity model; negative means gmux costs more than native */
export function capacitySaving(u: number, r: number, q: number, uh: number): number {
	return 1 - (u * r * (1 - q) * (hostWatts(uh) / uh)) / hostWatts(u);
}

/** saving S under the marginal model, for a host that already exists */
export function marginalSaving(u: number, r: number, q: number, uh: number): number {
	return 1 - (u * r * (1 - q) * hostSlope(uh)) / hostWatts(u);
}

/**
 * The share of native work that must disappear for the capacity model to reach a saving `s`. The
 * inverse of capacitySaving in q; the roadmap's "work that must disappear" table is this at s = 0.9.
 */
export function removalForSaving(s: number, u: number, r: number, uh: number): number {
	const keep = ((1 - s) * hostWatts(u) * uh) / (u * r * hostWatts(uh));
	return 1 - keep;
}
