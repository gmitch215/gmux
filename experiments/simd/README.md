# SIMD

Measurements for Katybug's SSE path: how much of a workload runs through `kb_sse`, what one call costs, and what the interpreter's lane ops gain from clang vector types built with `-msimd128`.

## Files

- `chacha20.c`: a ChaCha20 block loop in SSE2 intrinsics (`pshufd`, `paddd`, `pxor`, `pslld`, `psrld`, `por`; rotates without `pshufb`). It checks the RFC 8439 block vector before the loop and prints the folded final state. `gcc -O2 -static chacha20.c`; the block count is the first argument (default 1,000,000).
- `bench-sse.c`: nanoseconds per `kb_sse` call for a set of register forms, linked against `sse.c` with stub memory. `cc -Isrc/gmux/katybug bench-sse.c src/gmux/katybug/sse.c -lm`.
- `scripts/shares.ts`: reads the per-opcode call counts and `KATYBUG_STATS` lines of a counting build and prints each workload's SSE share of IR ops, and a bound on its share of wall at a given cost per call.
- `scripts/table.ts`: reads a V8 sweep's samples file and prints the `-msimd128` over scalar ratio three ways, with the spread over link orders that decides whether a difference counts.

The unit tests are in `tests/unit/simd-table.test.ts`.
