# Impact

This page reports what gmux's energy and cost inputs measure today, and what the fleet models make of them. It keeps three measurements apart: the energy of one completed job, the cost of an idle machine over time, and fleet economics under a stated utilization and workload mix. No figure from one section is multiplied into another. Every figure carries one of four labels. `measured` is an instrument reading from a named host or meter. `derived` is arithmetic on measured inputs. `derived (modelled)` is arithmetic that mixes an input with a model, a published curve or an assumption. `published` is a value from a named external source, with its retrieval date. The generated tables in sections (a) to (c) come from `node --no-warnings --experimental-strip-types scripts/model/report.ts`; the assumptions table is written by hand. The inputs live in `scripts/model/measured.ts`, `scripts/model/energy.ts` and `scripts/model/rates.ts`.

## (a) Energy for one completed job

Each cell is joules per job from RAPL package-0 on paisley-park, a Ryzen 9 9900X, with idle draw subtracted per window. The baseline is native static glibc built with gcc -O2. The `katybug` arm runs the same native binaries under gmux's x86-64 translator on the Linux guest, so its ratio is the translation cost on the Linux guest. The `node`, `async` and `workerd` arms run the census programs as WebAssembly under those runtimes, with no Linux guest. They are the nearer reading of the cost of a program's own work under gmux.

Measured: session T6-3, run on 2026-11-28. Each cell has 3 kept samples, not 5: the run used 3 rounds. The range is the min-max of the kept samples. Across the kept run windows, other-tenant load has a median of 0.040 cores and a maximum of 0.283. Idle package draw is a median of 20.45 W over 108 kept windows.

Ratios to native by workload, from the same table:

- `katybug` (the Linux guest): 107.9x (gzip) to 329.9x (sed); lua 186.1x, bzip2 126.6x, sqlite 293.3x, gawk 291.5x.
- `node`: 1.6x to 3.0x. `async`: 2.3x to 6.7x. `workerd`: 2.5x to 7.5x.

The earlier table from T6-2 (5 of 5 samples, census programs from an older build) gave Katybug ratios of 104.8x to 330.5x. Its wasm arms did not run on the kernel of that session, so no earlier wasm figure stands.

### Joules per job

<!-- generated: scripts/model/report.ts -->

| workload | arm     | kept | J/job median | J/job range        | ratio to native | ms/job median |
| -------- | ------- | ---: | -----------: | ------------------ | --------------: | ------------: |
| lua      | native  |    3 |        0.286 | 0.284 to 0.314     |            1.0x |           9.9 |
| lua      | node    |    3 |        0.540 | 0.516 to 0.568     |            1.9x |          18.3 |
| lua      | async   |    3 |        1.015 | 0.919 to 1.110     |            3.6x |          33.3 |
| lua      | workerd |    3 |        1.118 | 1.117 to 1.239     |            3.9x |          39.2 |
| lua      | katybug |    3 |       53.140 | 51.089 to 54.536   |          186.1x |        1849.1 |
| gzip     | native  |    3 |        1.480 | 1.352 to 1.580     |            1.0x |          61.9 |
| gzip     | node    |    3 |        2.417 | 2.311 to 2.651     |            1.6x |          88.3 |
| gzip     | async   |    3 |        3.413 | 3.139 to 3.638     |            2.3x |         122.8 |
| gzip     | workerd |    3 |        3.741 | 3.495 to 4.096     |            2.5x |         128.7 |
| gzip     | katybug |    3 |      159.640 | 145.712 to 178.569 |          107.9x |        5815.7 |
| bzip2    | native  |    3 |        1.506 | 1.230 to 1.685     |            1.0x |          60.4 |
| bzip2    | node    |    3 |        2.455 | 2.066 to 2.461     |            1.6x |          87.5 |
| bzip2    | async   |    3 |        3.613 | 3.380 to 3.691     |            2.4x |         129.1 |
| bzip2    | workerd |    3 |        3.890 | 3.832 to 4.472     |            2.6x |         144.8 |
| bzip2    | katybug |    3 |      190.661 | 173.572 to 227.330 |          126.6x |        7189.0 |
| sqlite   | native  |    3 |        0.320 | 0.305 to 0.373     |            1.0x |          11.3 |
| sqlite   | node    |    3 |        0.627 | 0.593 to 0.666     |            2.0x |          22.6 |
| sqlite   | async   |    3 |        1.170 | 1.170 to 1.200     |            3.7x |          43.3 |
| sqlite   | workerd |    3 |        1.548 | 1.109 to 1.576     |            4.8x |          54.7 |
| sqlite   | katybug |    3 |       93.958 | 80.714 to 95.621   |          293.3x |        3196.9 |
| sed      | native  |    3 |        2.361 | 2.257 to 2.513     |            1.0x |          76.6 |
| sed      | node    |    3 |        7.086 | 6.900 to 7.398     |            3.0x |         250.7 |
| sed      | async   |    3 |       15.711 | 14.919 to 15.889   |            6.7x |         558.3 |
| sed      | workerd |    3 |       17.768 | 17.622 to 19.231   |            7.5x |         636.7 |
| sed      | katybug |    3 |      779.062 | 749.020 to 790.134 |          329.9x |       26071.7 |
| gawk     | native  |    3 |        0.951 | 0.893 to 0.952     |            1.0x |          33.1 |
| gawk     | node    |    3 |        2.044 | 1.834 to 2.059     |            2.2x |          71.0 |
| gawk     | async   |    3 |        4.316 | 4.086 to 4.442     |            4.5x |         170.1 |
| gawk     | workerd |    3 |        5.421 | 5.016 to 5.869     |            5.7x |         207.1 |
| gawk     | katybug |    3 |      277.103 | 258.754 to 297.948 |          291.5x |        9413.5 |

All five arms in this table ran on the current build. The `node`, `async` and `workerd` ratios are for the program's own work. They do not include the Linux guest's share, which this section has not measured.

## (b) Idle and residency cost over time

An idle machine on Free keeps waking. These figures come from one deployed Free machine that ran unattended, as reported in `TECHNICAL_REPORT.md`. The raw wake samples are not in this tree, so the figures are `measured` on the deployed Free Durable Object wall meter as reported, and the table gives the arithmetic from the reported wall time and wake count. The GB-s figure is the object's billed wall time at 0.128 GB.

| case                                                | wall per wake | wakes per day | GB-s per day | share of Free 13,000 |
| --------------------------------------------------- | ------------: | ------------: | -----------: | -------------------: |
| idle wakes, before the keep-or-drop rule            |       4972 ms |        14,546 |         9257 |                71.2% |
| idle wakes, ending the turn at its first timer wait |         91 ms |  not reported |          136 |                 1.0% |

The first row is the measured wake loop: a 5.94 s period, billing 4,972 ms of wall per wake. The second row is the same machine after its turn ends at the first wait for a Linux timer. The report gives its day total (136 GB-s) and not its wake count, so this section does not derive one.

These are residency figures. They are GB-s per day of one machine. They do not divide into a per-job figure, and section (a)'s joules do not multiply into them.

Watts per held machine are not measured. The 20.45 W in section (a) is the whole paisley-park package at idle, not a machine on Free.

## (c) Fleet economics under stated utilization and mix

The capacity and marginal models answer different questions. The capacity model asks what gmux costs once a fleet is provisioned for it. The marginal model asks what gmux adds to hosts that already exist. Both take native utilization `u`, host utilization `u_h`, gmux CPU per unit of remaining work `r`, and the share of native work that no longer runs `q`.

```text
capacity:  S = 1 - u r (1 - q) (P(u_h) / u_h) / P(u)
marginal:  S = 1 - u r (1 - q) P'(u_h) / P(u)
```

`P` is the host's average draw at a load. It comes from the SPECpower_ssj2008 result power_ssj2008-20251021-01543 (test date 2025-10-16, Dell PowerEdge R6725 with an AMD EPYC 9845, 320 cores): 135 W at idle, 256 W at 10%, 466 W at 50%, 711 W at 100%, and the interpolated points between them. The curve is `published`, retrieved 2026-11-28. `P'` is the forward 10% secant of that curve, which gives 580 W at `u_h` = 0.5. The energy inputs in section (a) come from a Ryzen package and `P` is an EPYC server's curve, so every saving below is `derived (modelled)`.

The values of `r` and `q` are not measured here. Section (a) measures the program's own cost under two arms; it does not measure the fleet's `u`, `q` or `e`. Every table below holds `r` at 1.1, the roadmap's value, and `u_h` at 0.5, and states them beside the result.

### Capacity and marginal savings, `r` = 1.1, `u_h` = 0.5

| native util | capacity q=0 | capacity q=0.5 | capacity q=0.9 | marginal q=0 | marginal q=0.5 | marginal q=0.9 |
| ----------: | -----------: | -------------: | -------------: | -----------: | -------------: | -------------: |
|       10.0% |        60.0% |          80.0% |          96.0% |        75.1% |          87.5% |          97.5% |
|       20.0% |        33.2% |          66.6% |          93.3% |        58.4% |          79.2% |          95.8% |
|       35.0% |         6.6% |          53.3% |          90.7% |        41.8% |          70.9% |          94.2% |
|       50.0% |       -10.0% |          45.0% |          89.0% |        31.5% |          65.8% |          93.2% |
|       80.0% |       -34.2% |          32.9% |          86.6% |        16.5% |          58.2% |          91.6% |

With `q` at zero the saving is negative at high native utilization on the capacity model. The saving depends on `q`. No `q` above zero has been measured.

### Work that must disappear for a 90% saving, `r` = 1.1

| native util | u_h 1.0 | u_h 0.5 |
| ----------: | ------: | ------: |
|       10.0% |   67.3% |   75.0% |
|       20.0% |   80.4% |   85.0% |
|       50.0% |   88.1% |   90.9% |
|      100.0% |   90.9% |   93.1% |

### One busy core, Workers Paid

This table prices one continuously busy native core moved to gmux, over a 730-hour month, with `r` = 1.1 (assumed, not measured). It uses the Workers Paid card, retrieved 2026-11-28: $5 a month, 30 million CPU-ms included, $0.02 per million CPU-ms beyond that. Requests are excluded. The price is `published` (Cloudflare's pricing page, dateModified 2026-11-18) and the CPU-hours are `derived (modelled)`. Durable Object duration is not in this table.

| work removed q | CPU-hours | base + CPU |
| -------------: | --------: | ---------: |
|           0.0% |       803 |     $62.22 |
|          25.0% |       602 |     $47.76 |
|          50.0% |       402 |     $33.31 |
|          75.0% |       201 |     $18.85 |
|          90.0% |        80 |     $10.18 |
|          99.0% |         8 |      $5.00 |

A full month resident on one Durable Object is 336,384 GB-s (0.128 GB x 730 h x 3,600 s), derived. That is under the 400,000 GB-s Workers Paid includes each month. The Free idle figure from section (b), 9,257 GB-s per day, is borrowed from that section; over 30 days it is about 277,700 GB-s, which is also under the included allowance. The duration line matters only when a machine is resident and cannot hibernate.

## Assumptions read against the measurements

| assumption                           | model value                 | measured value                                                                                                                             | instrument                          | status                                                                                    |
| ------------------------------------ | --------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------- | ----------------------------------------------------------------------------------------- |
| `r`, gmux CPU per unit of work       | 1.1                         | Katybug 107.9x to 329.9x joules, 94x to 341x time (section a); wasm arms 1.6x to 3.0x (node), 2.3x to 6.7x (async), 2.5x to 7.5x (workerd) | RAPL package-0, paisley-park        | contradicted for the wasm arms as a program-level reading; unmeasured for the Linux guest |
| `u_h`, host utilization              | 0.5                         | none                                                                                                                                       | none                                | unmeasured                                                                                |
| native utilization `u`               | 0.20 and 0.35               | none; load average on the rig is the rig's own, not a workload's                                                                           | none                                | unmeasured                                                                                |
| `q`, native work that no longer runs | 0, 0.5, 0.9                 | none                                                                                                                                       | none                                | unmeasured; no `q` above zero has been measured                                           |
| `e`, eligibility                     | 0.25 to 0.75 (scenario)     | none                                                                                                                                       | none                                | unmeasured; waits on a workload census                                                    |
| `a`, adoption                        | scenario only               | none                                                                                                                                       | none                                | unmeasured                                                                                |
| `rho`, rebound                       | 0.2 (scenario)              | none                                                                                                                                       | none                                | unmeasured                                                                                |
| SPECpower curve `P`                  | 135 W idle to 711 W at 100% | the published result, not a gmux machine                                                                                                   | SPECpower_ssj2008 result, EPYC 9845 | published; applies to a server, not the Ryzen that measured `r`                           |

The energy ratios do not read as `r` = 1.1. The 107.9x to 329.9x joule ratios and the 94x to 341x time ratios are native binaries under translation on the Linux guest. They describe the translator and the guest, not the product's `r`. The wasm arms are the nearer reading for the program's own work, and their ratios are above 1.1 on every workload.

No `q` above zero, no `u`, no `u_h` and no `e` has been measured. The fleet tables above are conditional on those inputs, and every one of them states the value it assumed.

## Not in this document

Carbon and water figures are not here. They wait on a re-read of the grid factor from its source, and the roadmap forbids a carbon claim against a named provider. The Cloudflare fleet footprint is not used. Scenario totals in terawatt-hours per year depend on `e` and `a`, which are unmeasured, so they are not reported here.
