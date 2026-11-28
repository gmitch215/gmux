# promotion-hints

Branch hints on burrow's promoted native module, chosen by measurement per guest. A hint section (`metadata.code.branch_hint`)
is written into the promoted module from one counted run: each `if` and `br_if` of a promoted body is hinted the way its
condition leans, the inverse set reverses it, and a site whose two counts are equal gets no hint.

- `scripts/count.ts`: the counted run (guest copy, counters per site, checked against V8); `--self-test` checks a loop with known branches.
- `scripts/arms.ts`: a headline cell's promotion options, read from a ladder directory.
- `scripts/hint-sample.ts`: one timed sample of one arm against V8 in the same process.
- `scripts/hint-sweep.sh`: the sweep driver (lock, quiet reading and engine share per sample).
- `scripts/hint-table.ts`: the result table.
- `scripts/none-check.ts`: the `none` arm's bytes against an older burrow dist.

The hint pass is `promote()`'s `hints` and `branchCounts` options in burrow (`src/promote.ts`).
