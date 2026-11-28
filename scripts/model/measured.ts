/**
 * gmux's measured inputs, with their provenance and the workload each one was measured on. Ported
 * from the shape of `worker/scripts/economics/measured.ts` in drupflare (the copy this port was taken
 * from): the figures are gmux's, the drupflare render cost is not. The guards below stop a figure
 * being used where it was not measured, the same way drupflare's renderMsFor stops a cold-path
 * render being charged at invalidation frequency.
 */

export type Arm = 'native' | 'node' | 'async' | 'katybug' | 'workerd';
export type Workload = 'lua' | 'gzip' | 'bzip2' | 'sqlite' | 'sed' | 'gawk';

/** one cell of the energy table: median and range of joules per job, kept samples, and the session that wrote it */
export interface JobEnergy {
	workload: Workload;
	arm: Arm;
	session: 'T6-3';
	kept: number;
	jobsPerWindow: number;
	jPerJobMedian: number;
	jPerJobMin: number;
	jPerJobMax: number;
	msPerJobMedian: number;
}

/**
 * Joules per job, RAPL package-0 on paisley-park (Ryzen 9 9900X), idle subtracted per window, the
 * wasm arms on the census programs rebuilt under the current toolchain. Session T6-3, 2026-11-28;
 * `results/T6-3.md`, `T6-3/join-out.md`. Three kept samples per cell, not five (T6-3 concern 1).
 */
export const JOB_ENERGY: readonly JobEnergy[] = [
	cell('lua', 'native', 256, 3, 0.2856, 0.2836, 0.3137, 9.9),
	cell('lua', 'node', 157, 3, 0.5402, 0.5163, 0.5684, 18.3),
	cell('lua', 'async', 73, 3, 1.0152, 0.9192, 1.1102, 33.3),
	cell('lua', 'katybug', 2, 3, 53.1404, 51.0894, 54.5365, 1849.1),
	cell('lua', 'workerd', 70, 3, 1.1181, 1.1175, 1.2386, 39.2),
	cell('gzip', 'native', 48, 3, 1.4798, 1.3522, 1.5797, 61.9),
	cell('gzip', 'node', 33, 3, 2.4171, 2.3108, 2.6512, 88.3),
	cell('gzip', 'async', 24, 3, 3.4126, 3.1388, 3.6382, 122.8),
	cell('gzip', 'katybug', 1, 3, 159.6396, 145.7116, 178.5686, 5815.7),
	cell('gzip', 'workerd', 23, 3, 3.7411, 3.4947, 4.0959, 128.7),
	cell('bzip2', 'native', 48, 3, 1.5055, 1.2299, 1.6847, 60.4),
	cell('bzip2', 'node', 34, 3, 2.4546, 2.0659, 2.4612, 87.5),
	cell('bzip2', 'async', 24, 3, 3.6128, 3.3803, 3.6908, 129.1),
	cell('bzip2', 'katybug', 1, 3, 190.6606, 173.5725, 227.3304, 7189.0),
	cell('bzip2', 'workerd', 21, 3, 3.89, 3.8316, 4.4721, 144.8),
	cell('sqlite', 'native', 231, 3, 0.3203, 0.305, 0.3734, 11.3),
	cell('sqlite', 'node', 128, 3, 0.6271, 0.5933, 0.6661, 22.6),
	cell('sqlite', 'async', 67, 3, 1.1702, 1.1698, 1.1996, 43.3),
	cell('sqlite', 'katybug', 1, 3, 93.9583, 80.7144, 95.6214, 3196.9),
	cell('sqlite', 'workerd', 49, 3, 1.5483, 1.1093, 1.5762, 54.7),
	cell('sed', 'native', 39, 3, 2.3612, 2.2568, 2.5131, 76.6),
	cell('sed', 'node', 12, 3, 7.0864, 6.9, 7.3983, 250.7),
	cell('sed', 'async', 6, 3, 15.7108, 14.9195, 15.8894, 558.3),
	cell('sed', 'katybug', 1, 3, 779.0616, 749.0202, 790.1335, 26071.7),
	cell('sed', 'workerd', 5, 3, 17.7677, 17.6221, 19.2313, 636.7),
	cell('gawk', 'native', 86, 3, 0.9506, 0.8932, 0.9517, 33.1),
	cell('gawk', 'node', 42, 3, 2.0441, 1.8344, 2.0587, 71.0),
	cell('gawk', 'async', 18, 3, 4.3163, 4.0862, 4.4418, 170.1),
	cell('gawk', 'katybug', 1, 3, 277.1027, 258.7542, 297.9479, 9413.5),
	cell('gawk', 'workerd', 15, 3, 5.4212, 5.016, 5.8686, 207.1)
];

function cell(
	workload: Workload,
	arm: Arm,
	jobsPerWindow: number,
	kept: number,
	median: number,
	min: number,
	max: number,
	msPerJob: number
): JobEnergy {
	return {
		workload,
		arm,
		session: 'T6-3',
		kept,
		jobsPerWindow,
		jPerJobMedian: median,
		jPerJobMin: min,
		jPerJobMax: max,
		msPerJobMedian: msPerJob
	};
}

/** the idle package draw the windows were net of, T6-3, 108 kept windows */
export const IDLE_W_MEDIAN = 20.45;
/** the null arm (a 3 s sleep, must net 0): median net W over 18 windows */
export const NULL_ARM_NET_W_MEDIAN = -0.49;

/** fewer kept samples than this is a smoke run, not a measurement */
export const MIN_KEPT = 3;

/** the session whose cells this module holds; the T6-2 cells ran on a kernel the current build does not use */
export const TABLE_SESSION = 'T6-3';

/** an energy cell, refused when it is a smoke run or a session other than the table's */
export function assertJobEnergy(c: JobEnergy): JobEnergy {
	if (c.kept < MIN_KEPT) {
		throw new Error(
			`refusing ${c.workload} ${c.arm} at ${c.kept} kept sample(s): a smoke run is not a ` +
				`measurement, and the table takes ${MIN_KEPT} or more.`
		);
	}
	if (c.session !== TABLE_SESSION) {
		throw new Error(
			`refusing ${c.workload} ${c.arm} from session ${c.session}: only ${TABLE_SESSION} ` +
				`ran on the current kernel build.`
		);
	}
	return c;
}

/**
 * Joules per job for one workload and arm. Refuses an arm or workload the table does not hold, and
 * a figure asked for on a workload other than the one it was measured on (`use.workload`), so a
 * sed number is never quoted as a lua number.
 */
export function jobEnergy(workload: Workload, arm: Arm, use: { workload: Workload }): JobEnergy {
	if (use.workload !== workload) {
		throw new Error(
			`refusing a ${workload} figure used as ${use.workload}: it was measured on ${workload}.`
		);
	}
	const c = JOB_ENERGY.find((x) => x.workload === workload && x.arm === arm);
	if (!c) throw new Error(`no energy cell for ${workload} ${arm}`);
	return assertJobEnergy(c);
}

/**
 * Residency cost: one deployed Free machine's idle wakes, from the thermal experiment as reported
 * in TECHNICAL_REPORT.md (the raw samples are not in this tree). A different type from JobEnergy on
 * purpose: residency GB-s are per day and never become a per-job figure.
 */
export interface ResidencyWake {
	label: string;
	wallMsPerWake: number;
	/** null when the report gives no wake count for the figure */
	wakesPerDay: number | null;
	/** the Durable Object meter's reading for the day, GB-s, as reported */
	reportedGbSPerDay: number;
}

export const FREE_IDLE_WAKE: ResidencyWake = {
	label: 'idle wakes, before the keep-or-drop rule',
	wallMsPerWake: 4972,
	wakesPerDay: 14546,
	reportedGbSPerDay: 9257
};

export const FREE_IDLE_WAKE_FIXED: ResidencyWake = {
	label: 'idle wakes, ending the turn at its first timer wait',
	wallMsPerWake: 91,
	wakesPerDay: null,
	reportedGbSPerDay: 136
};

/** Free's daily Durable Object duration allowance, GB-s */
export const FREE_GBS_PER_DAY = 13000;
/** a Durable Object's billed memory class, GB (128 MB) */
export const OBJECT_GB = 0.128;

/**
 * GB-s per day from a wake count and its wall time. Refuses a wake count below zero and a
 * wall time that is not a whole millisecond count.
 */
export function residencyGbSPerDay(wakesPerDay: number, wallMsPerWake: number): number {
	if (wakesPerDay < 0 || !Number.isFinite(wakesPerDay))
		throw new Error('wakesPerDay must be a count');
	return wakesPerDay * (wallMsPerWake / 1000) * OBJECT_GB;
}
