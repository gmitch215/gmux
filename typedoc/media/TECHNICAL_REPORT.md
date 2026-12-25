# Technical Report: Linux on Cloudflare Workers

gmux runs a real Linux kernel [1], compiled to WebAssembly [2], inside one Cloudflare Worker
deployment [3]. Each machine is a Durable Object; its kernel, BusyBox [4] and user programs share one
linear memory and one
host thread. This document is the engineering reference for that system: how it is put together,
which platform limits shape it, what each operation costs, and which classes of defect it has
produced.

`src/` holds the machine host, the site Worker, Katybug, gmux's C runtime and the kernel, musl [5] and
BusyBox patches; `experiments/` holds one probe per measurement, deployed to a Free account and torn
down after each run. Every figure is measured, and the instrument is named beside it, because a local
wall clock and a deployed `cpuTime` reading are not interchangeable.

---

## 🧭 Executive Summary

Linux 7.3 (the `joelseverin/linux` wasm fork [1], merged with mainline 7.3) boots to a BusyBox shell inside a Free-plan Durable
Object, runs pipelines and background jobs, and finishes a job that needs more CPU than one event
allows. Blocking is JSPI [6]; checkpointing is Asyncify [7] for the kernel, and either Asyncify or
resumable frames for user programs, paid only when a machine leaves memory.

| | measured | instrument |
| --- | --- | --- |
| Terminal at `/_gmux/term`, deployed | claim once (second claim 409), bad token refused, prompt in **1.4 s**, shell answers | `src/site-do.ts`, Free |
| Boot to a shell prompt | **476 ms** median (n=31, 299-799) at 31-175 MiB machines | edge `cpuTime`, `experiments/boot` |
| Park plus resume of a task across two instances | **~1.3 us** (`(131 - 4) ms / 100,000`) | edge `cpuTime`, `experiments/jspi-parks` |
| Longest job finished across events | **1 GiB** `yes \| head \| sha256sum`, 5 events, exact | output against native |
| Longest job finished in one event | 256 MiB of the same, **10.0 s** of CPU, exact | edge `cpuTime` |
| Object memory budget | **~195 MiB** retained, shared by linear memory, instances and stacks | ramp to reset, keep-alive client |
| One kernel instance | **~2.7 MiB** of that budget | 80 held reset, 70 kept |
| Checkpoint, 64 MiB, 5% dirty | **7 ms**, 2 rows, 2.8 MB | edge `cpuTime`, rows counted |
| Full checkpoint, 64 MiB | **301 ms**, 34 rows; restore 112 ms | edge `cpuTime` |
| Forced eviction then restore of parked tasks | **8 of 8** exact | `ctx.abort()`, `experiments/machine-checkpoint` |
| Whole booted machine checkpointed mid-job, evicted, restored | **exact**, 1 GiB foreground 3 of 3, background job 2 of 2, idle 4 of 4 | `ctx.abort()`, Free |
| Pipes, job control, `^C`, background jobs | **5 of 5** cases | `experiments/shell`, Free |
| `vfork`, `$(...)`, pthreads, a signal handler that blocks, the POSIX surface | **all pass** (execve, `_exit`, failed execve; 4 threads x 10,000 locked increments; sockets, flock, epoll, eventfd, timerfd, inotify) | `experiments/vfork`, `posix`, Free |
| Lua 5.4.7's [8] own suite, file by file | **30 of 32** on Free, against **29 of 32** native musl; the two agree on 31 files | `tests/suites/lua.sh`, Alpine reference on paisley-park |
| libc-test's pthread suite | **20 of 24** on Free | `tests/suites/`, Free |
| A non-root process reaching memory it does not own | `SIGSEGV` from the load or store, `EFAULT` from a syscall; the checked build costs **1.26-2.86x** on the census in Node and **1.94-3.78x** on Free (stores alone 1.09-1.46x); a fork child in its own memory computes at **0.93-1.00x**; every non-root exec now runs in a memory of its own, **169** `isolation` checks (the checked build's 90 unchanged, four launch forms, 75 in the own-memory pass) | `tests/c/isolation.c` (Node and Free), `experiments/mmu` |
| Checkpoint tax on user programs | resumable frames **0.977-1.023x** of the plain build on six census programs, against Asyncify's +63% | local wall clock, Node, interleaved |
| Restore of an evicted machine | exact **6 of 6** into its predecessor's pooled memory, 0 of 6 into a fresh allocation | `experiments/evicted-memory`, Free |
| Checkpoint of the whole booted machine, mid-pipeline | **18-53 ms**, 73 stacks in 17.3 KB; restore 19-52 ms; 11 of 11 exact | local wall clock, Node |
| Asyncify tax on a CPU pipeline | **+63%**, almost all in the user program; kernel +3-9% | local wall clock, Node, interleaved |
| Native wasm compiled at startup from compressed bytes | **54.5 MB** in 715 ms; 15 copies rejected | wrangler `Worker Startup Time` |
| Package census | **24 programs and 7 libraries** of 48 recipes build and link cleanly | `scripts/census.sh`, paisley-park |
| Unchanged amd64 BusyBox, coreutils [9], bash [10], sqlite3 [11] and curl [12] under Katybug | **117 of 117** transcript lines equal native x86-64 Linux, inside a machine; 31,725-case instruction corpus equal | `tests/c/katybug/`, paisley-park reference |
| `fork` from an unmodified C program | **5 of 5** cases, including a forking server whose handlers fork again; deployed | `tests/c/fork.c`, Free |
| Coreutils hash tools under Katybug against native coreutils (the pinned static 9.5), 512 MiB | **1.02-1.08x** natively and **1.28-1.51x** in a machine under V8 [13] (md5, sha1, sha256, sha512); `cksum` 4.67x and 5.43x | wall time over native, 5 samples a cell, paisley-park |
| zlib's [14] calls through Katybug in a machine, 4 MiB corpus and 32 MiB streams | one-shot calls **1.02-2.15x** native against 71-322x with the kernels off; streams **1.50-1.78x**, 46.6-68.8 times faster than with the kernels off | wall time, node V8, paisley-park |
| Whole-program lifted regions, Katybug under V8 | gzip [15] **7.60x** native, bzip2 13.86x, sqlite 20.12x, bash 77.40x (74% lifted) | wall time over native, paisley-park |
| statx hit, forced miss | **36 ns** and **4,387 ns** (58 and 8,106 before) | `experiments/syscall-cost`, paisley-park |
| Process start in the host | busy samples **-57.4%** (configure-shaped run) and **-64.8%** (fork and exec) with a finished process's instance reused | profile samples, `experiments/instances`, paisley-park |
| Whole digests on the host's crypto, eight distinct 64 MiB files | sha1sum **0.75**, sha224sum **0.40**, sha256sum **0.40**, sha384sum **0.84**, sha512sum **0.85** under 1.0 on 5 of 5 paired rounds; md5sum **1.09**, b2sum **1.25** above; the native control is the pinned static coreutils 9.5 (portable C) | wall time over native, V8 under node, paisley-park, 5 rounds, `experiments/string-kernels` |
| `gzip -dc` with the deflate stream decoded on the host's zlib, eight 64 MiB files | **0.37-0.41** to a file and **0.40-0.43** to a pipe against GNU gzip 1.13, 10 of 10 samples; **31.3-33.4** when the input is a pipe | wall time over native, 5 samples a cell, V8 under node, paisley-park |
| Bash with every function lifted (99.1%) | **33.49** and **33.97** under V8 and **19.05** on x86-64, against 80.33, 80.56 and 60.55 for 24 functions | wall time over native, `experiments/aot-oracle`, paisley-park |
| Emitted wasm against the clang route [16] for the same regions | exact, and **1.10-1.85x** slower under V8 on every timed pair; on bash **1.158x** the cycles on 1.068x the instructions, on gzip **1.339x** on 1.255x (`perf stat`); recipes across block edges take 1.95% of the instructions and 2.6% of the cycles out of the emitted bash arm and leave it 9.8-12.7% above the clang route | wall time, 8 kept samples a cell in two processes, `perf stat`, 7 samples a cell, paisley-park |
| Burrow's interpreter on the guest's own memory, zlib endpoint | **1.000** of the untouched guest (rebased form 1.110); **1.15** of native `-O2` | wall time, V8 under node, paisley-park |
| A 6.9 MB served request, buffers lent to the host | mean CPU **-13.0%** (BusyBox httpd) and **-10.6%** (lighttpd) | CPU per request, 3 runs of 25 rounds, paisley-park |
| Process start, share build against today's registry | busy samples **-59.1%** (configure), **-64.5%** (fork), fork+exec wall **-61.6%** | profile samples, `experiments/syscall-cost`, paisley-park |
| Tasks on a Free machine | **160** run at 1,400 pages; 176 and up are taken by the platform in 3 of 3 attempts | deployed boot rig, Free |
| A kept-alive lighttpd request against a new stream | **-49.3%** CPU on the one clean sample | CPU per request, paisley-park |
| A mid-job checkpoint, restored | **0 of 20** panic with the host fix, 6 of 20 without; `drive.ts survive` 3 of 3 on Free at 24,000,000 iterations | `experiments/staged-init/scripts/restore-chain.ts`, Free |

### What Decides the Design

**Task count, not CPU, was the ceiling on a running machine.** linux-wasm [17] gives every task its
own vmlinux instance. Boot alone creates 48, each instance holds ~2.7 MiB of the object's budget, and a
machine died silently after about ten more processes in its lifetime: event outcome `ok`, no
exception, a new instance on the next request. vmlinux has five mutable globals, so gmux runs every
task on one instance and swaps those five words at each switch. After that change the 1 GiB job ran
across five events on one instance. See One Kernel Instance for Every Task.

**The object budget is one number, and everything draws on it.** A single `WebAssembly.Memory`
stops at 128 MiB; retained memory of every kind resets the object near 195 MiB. Parked JSPI stacks
are charged, ~10-14 KiB each at 1,025 frames, which an earlier survival test misread as free.

**Warm state lives only while the object is resident.** A standard WebSocket keeps an object and its
parked stacks resident past 30 minutes idle. The hibernation API and alarms lose them between 5 and
15 s. A deploy restarts every resident object. So a machine that must survive idleness, eviction or
publication has to reach a checkpoint first. The checkpoint path is JSPI park, then Asyncify unwind
into linear memory, then packed dirty pages in SQLite. It restores a booted kernel mid-job exactly,
deployed on Free, after a forced eviction.

**Checkpointing cost user programs, not the kernel, until resumable frames.** Asyncifying BusyBox
adds 63% to a CPU-bound pipeline; asyncifying the kernel adds 3-9% to the same job and 35% to boot.
Resumable frames replace Asyncify in user programs: a call that can reach a syscall spills the
frame's live locals when a checkpoint unwinds it, and six census programs run at 0.977-1.023x of the
plain build. Only the kernel stays asyncified.

**Free meters that bind:**

| meter | free | what spends it |
| --- | --- | --- |
| CPU per event | 30 s, reset per message or request | invocation quanta end at 5-10 s |
| Subrequests per event | 50, shared by `fetch`, `connect` and `ASSETS.fetch` | chunk loads, sockets |
| Rows written | 100,000 per day, account-wide | checkpoints (twice the rows stored), the overlay |
| DO duration | 13,000 GB-s per day | residency; a warm machine costs ~11,059 GB-s a day |

### What Is Not Yet Measured

Root processes share one trust domain; non-root processes are isolated for reads and writes
(Isolation, below), at the cost measured there. A non-root process cannot fork (`ENOSYS`), and a
forked child copies its parent's memory eagerly, so a shared mapping across `fork` is a copy.
Checkpoints do not save shared instances or a fork child's own memory. The deployed machine has
run the whole kernel patch set (41 patches) on Free: the smoke start and a first start of the shipped
bootstrap image pass there (3 of 3, with `lo` up) and 19 of the 20 probes of the boot rig pass (the
`taskcap` probe stops after its third line on Free and passes locally). A machine redeployed
mid-job survived on Free 3 of 3 once the host stopped checkpointing inside a user-mode interrupt
(Checkpoints), but 1 of 3 on the final build: one try died on a network error from the client and
one was a guest out-of-memory kill after a restore that has no explanation yet. Coreutils passes 340
of 516 at 1,200 pages and 334 at 800 (native 353). The final build's deployed sha256sum cell has no
number: the machine was replaced at its first exec in 2 of 2 tries. Serving has a measurement
(Serving a Guest's HTTP) with an open-stream cap, a request bound, a 30 s limit on a stalled
stream, and a keepalive figure for lighttpd. The idle-day figures for the new keeper
defaults are read for 24 hours (Idle Machine, 24 Hours), and a short-sleep job still makes 900 s
events. Also unmeasured: execution memoization, publication of proven responses, and energy per
job on the wasm arms (the native and Katybug arms have a table). None of it has a number, and no
figure here stands in for one.

---

## Architecture

### The Machine Is a Durable Object

A machine is one Durable Object id. Its constructor holds no state beyond what SQLite restores; the
kernel, its tasks and the console live in the object's memory while it is resident. One Worker
deployment serves the front door, the Durable Object class and the Static Assets that carry the root
filesystem and the terminal.

The kernel and every process share one `WebAssembly.Memory`. Each user program is its own wasm
instance importing that memory, `__memory_base`, `__table_base`, `__stack_pointer`, a table, and
`__wasm_syscall_0..6` directly from the kernel instance, so a syscall is a wasm-to-wasm call with no
JavaScript frame. wasm isolates no process from another. A page owner table in the kernel keeps a
non-root process from writing memory it does not own (Isolation, below); root processes share one
trust domain.

### One Host Thread, Suspended by JSPI

linux-wasm's browser host backs each task with a Web Worker and blocks it in `Atomics.wait`. A
Durable Object has one thread and refuses `Atomics.wait`. Every blocking host import is instead a
`WebAssembly.Suspending` function, every entry into a task goes through `WebAssembly.promising`, and a
pump in `src/worker/machine/machine.ts` resumes exactly one task at a time by resolving the promise of
the task the kernel names next.

| host import | what it does under the pump |
| --- | --- |
| `wasm_serialize_tasks(prev, next)` | queues `next`, parks the caller |
| `wasm_create_and_run_task(...)` | starts a task at `ret_from_fork`, parks the caller |
| `wasm_idle_wait(word, timeout)` | parks an idle CPU until its interrupt word is raised or its deadline passes |
| `wasm_cpu_relax()` | re-queues the caller behind the ready queue |
| `wasm_load_executable(...)` | looks the binary up by SHA-256 in a registry of precompiled modules |
| `__gmux_fuel()` | a user loop ran out of fuel: re-queue, refill, park |

Idle CPUs with a raised interrupt word or a due timer run before the ready queue, because a spinning
CPU otherwise starves the one that would deliver its wakeup. The pump yields a macrotask every 2,000
steps.

**The kernel clock steps when the host clock stands still.** A deployed Worker's `Date.now()` does
not advance while code runs, so every reading inside one event returned the same time. With the
kernel's clock frozen, a shell running a background job corrupted its own heap and `^C` could not stop
a busy loop, on the plain and the asyncified kernel alike. When the host clock has not moved since the
last reading, each pump step now advances the kernel clock by `stepNs` (default 50 us), and the clock
never goes backwards. A unit test runs the toy kernel with the host clock pinned at zero and fails
when the step is zero. The same failure reproduces offline under Node with a frozen clock.

### One Kernel Instance for Every Task

vmlinux's mutable state per task is five globals: `__stack_pointer`, `__tls_base`, `current`,
`__user_stack_pointer` and `__user_tls_base` (indices 0, 1, 4, 5 and 6). Everything else a task owns
is in linear memory. `scripts/wasm/export-globals.ts` exports the five as `gmux_*`, and the
host's `sharedKernel` mode saves them when a task parks and restores them before it resumes. A new
task starts from the values a fresh instance would have.

| | per-task instances | one shared instance |
| --- | --- | --- |
| Instances after boot | 48 (37 at `maxcpus=1`) | 1 |
| Node heap after boot and a job | 47.4 MB (a 3-process pipeline) | 23.5 MB (two pipelines and 8 more processes) |
| Node RSS, same runs | 171.9 MB | 96.3 MB |
| Deployed: processes before the object resets | ~10 in its lifetime | none reset: 16 in one event; a 3-stage pipe in each of 6 events |

A user program is one instance per process by default, because `__memory_base` and `__table_base`
are immutable and differ per process. Each program keeps only the exports the host calls and sizes
its function table from a `gmux.table` note, which cut JS heap per BusyBox process from 820-907 KiB
to 31 KiB, and fifty processes from 70.6 to 11.7 MiB (`experiments/instances/scripts/cost.ts`). A
BusyBox instance cost ~1.9 MiB of the object budget before that trimming.

`MachineOptions.shareInstances` runs every process of one program on a single instance instead
(`scripts/wasm/share.ts` makes it shareable). At each switch the host swaps the memory base, the
stack pointer and the globals, and it copies a pristine data image to each new process. Against one
instance per process: about 10 KiB of JS heap per process instead of 115-125 KiB (6.1 MiB against
18.4 MiB at 50 processes), no instantiation, 300 fork/exec pairs about 19% faster, CPU-bound work
unchanged. The BusyBox transcript is byte-identical and every probe passes with it on. Checkpoints do
not save shared instances yet, so it is off by default.

### Fuel Safepoints

A build-time pass (`scripts/wasm/fuel-pass.ts`, prototype) decrements a counter at loop
heads and calls the suspending `__gmux_fuel` import at zero. It preempts a `while true` loop without
losing the shell. Fuel is not a clock: iterations per CPU-ms span 90x across loop shapes (Measured
Costs), so the scheduler reads the host clock at each safepoint and ends an event on the clock. The
target quantum is 5-10 s against the 30 s limit.

### Invocation Quanta

A Durable Object event gets 30 s of CPU, and the next incoming message or request resets it. Work
longer than that parks at a safepoint, returns from the event, and resumes on the next one while the
object stays resident. On a relocated object, one JSPI continuation ran 45 s of CPU across six
standard-socket messages on one instance, and a 9 s version matched a single-pass reference byte for
byte. On the booted kernel, a 1 GiB pipeline ran across one exec event and four run events of 5.8-6.8 s
wall each.

A job with no terminal attached needs events from somewhere else. Two objects holding one standard
WebSocket between them, each quantum ending with a message to the other, ran 1,000 quanta in both
directions on one instance with a JSPI-parked stack alive, writing no rows and making no
subrequests (`experiments/baton`). An alarm per quantum ran the same 1,000 at one row each, in 148 s
against 76-82 s. A chain of requests between objects stops at 8 quanta: requests are causal, and the
platform's subrequest depth is 16 hops.

### Checkpoints

A parked task's stack is opaque to the host. To checkpoint, the host wakes the park with "unwind",
starts Asyncify's unwind inside the resumed host call, and the whole stack (process frames and kernel
frames) lands in linear memory. Restore rewinds into fresh instances and stops at the innermost import,
back in its JSPI park. Warm switching never pays for this; the Asyncify instrumentation tax is paid on
the calls it instruments.

On the booted kernel, `Machine.checkpoint()` in `src/worker/machine/machine.ts` does this for every
task. The kernel and BusyBox are asyncified at their park imports
(`experiments/machine-checkpoint/scripts/build-async.sh`), and all
tasks share one kernel instance, so a checkpoint unwinds one stack at a time through a 2 MiB scratch
region and copies each out. The snapshot carries linear memory and each stack, plus host state:

| state | why |
| --- | --- |
| the five task globals per task | a shared instance holds only the running task's |
| every mutable global of each process instance, exported as `gmux_g*` | a fresh process instance starts from initial values |
| idle deadlines as time remaining | the host clock moves between isolates |
| the ready queue, per-task resume values, console input | the scheduler lives in JavaScript |

`Machine.restore()` instantiates fresh modules over the saved memory, and neither start function
changes a byte of it. It then rewinds each task into the import it parked in, which parks it again.
A machine that checkpointed cannot keep running; it continues from a restore.

A program can carry resumable frames instead of Asyncify
(`experiments/evacuation/scripts/evacuate.ts --resume`). A call that can reach a syscall or a fuel
yield is wrapped so a checkpoint spills the frame's live locals; only the kernel stays asyncified.
Each such function gets a resume copy that reloads its frame and runs on from the recorded call: a
block resumes inside the child holding it, a loop finishes its current iteration from a copy and
then runs as written, and a loop resumed at its own fuel yield is entered at its head instead. A
saved value that is a cheap expression of other saved values at that call (`p = n + 16`) is not
saved; the resume recomputes it. The program is optimized before it is flattened, since each copy
adds a caller to every call it repeats and a later `-O2` would no longer inline a function that had
one. A side module loaded with `dlopen` imports the program's unwind state, so a stack that runs
program, then library, then program again resumes too. (`--fold` resumes inside each function
instead of a copy: a smaller module, and slower on the census, below.)
`experiments/evacuation/scripts/control-flow.ts` checkpoints recursion, function pointers,
`setjmp`/`longjmp`, a `qsort` callback, a signal handler, a side module calling back by pointer and
by import, and Lua inside `pcall` inside a coroutine; the harness refuses a checkpoint that lands
outside the phase it tests, and each restore is exact.

The census bench (`experiments/mmu/scripts/bench.ts`) builds each arm as the host does:
instrumented first, so every loop's fuel yield is a safepoint, then evacuated. Ratios against the
plain instrumented build, on V8. The x86 columns are a Ryzen 9 9900X core pinned in a container
(Node 26.10, three runs of 25 rounds, lowest to highest); the arm64 column is a laptop (Node 26.8,
7 rounds, about 3% noise):

| program | `-O2` only, x86 | handlers only, x86 | `--resume`, x86 | `--fold`, x86 | `--resume`, arm64 |
| --- | --- | --- | --- | --- | --- |
| lua | 1.02-1.05 | 1.03-1.08 | 1.04-1.07 | 1.04-1.08 | 1.00 |
| gzip | 1.01-1.02 | 1.02 | 1.03 | 1.04-1.05 | 0.99 |
| bzip2 | 0.98-1.00 | 0.98-1.00 | 0.98-0.99 | 1.00-1.01 | 1.01 |
| sqlite | 1.05-1.06 | 1.02-1.04 | 0.99-1.05 | 1.63-1.69 | 1.00 |
| sed | 0.96-1.02 | 1.01-1.06 | 1.01-1.06 | 1.39-1.44 | 1.06 |
| gawk | 0.97-1.15 | 1.02-1.11 | 1.04-1.09 | 1.55-1.60 | 1.05 |

The resume copies cost what the handlers cost; what is left is binaryen's `-O2` over the
flattened program and the try regions themselves. With every function compiled optimized up front,
sed's copies run at 1.01 and its folded build at 1.20, so the fold's cost is its dispatch tests on
the normal path, not tier-up. Size, since the fuel pass puts a safepoint on every loop back-edge
(26,655 sites in BusyBox):

| BusyBox, fueled | size |
| --- | --- |
| plain | 1.45 MB |
| a resume copy of each function (`--resume`) | 16.2 MB |
| resume folded into each function (`--fold`) | 8.8 MB |

Entering loops at their fuel yield took the copies from 17.2 MB to 15.0 MB, recomputing values
(164,455 saved values down to 144,958) to 14.3 MB, and optimizing before flattening back to
16.2 MB. At about 13 ms of startup per MiB of native code, BusyBox's copies cost about 200 ms.

After a restore (`experiments/evacuation/scripts/restore-bench.ts`: checkpoint at 30% of the
run's fuel yields, restore, time to the end, every run's output checked), the copies run as they
did before it when their modules are already compiled: on two pinned x86 cores lua 0.99-1.00, gzip
1.05, bzip2 1.01, sed 1.01-1.06, gawk 1.05-1.17 against plain from the same yield. Restored into
freshly compiled modules, as a new isolate would be, they run 1.13-1.22 (lua), 1.14-1.15 (gzip),
1.79-1.85 (bzip2), 1.24-1.25 (sed) and 1.45-1.55 (gawk) against a freshly compiled plain run, which
had warmed up over the part before the yield. sqlite's rest is too short to separate from its
compile. `reenterAfterRestore` spills the restored frames once more at a later fuel yield and
resumes them in the same instance, so frames rebuilt in unoptimized code re-enter what V8 has
optimized since; at 10 ms it moved none of these, so the cold cost is compiling and tiering the
new module, not frames held in old code. On one pinned core V8's background compiles of each
fresh module land on whatever run comes next, and the restore rig does not measure there.

Where the cold restore goes was split under node 26.8 (V8 14.6) on six programs, each with V8's
compile flags changed one at a time. Instantiation is 0.2-2.1 ms and construction 3-38 ms, before
the timed part. The rest of cold minus warm is 7-86 ms (lua 13.6, gzip 14.5, bzip2 76.2, sqlite
85.9, sed 35.1, gawk 23.1), and compilation is 97-99% of it: lazy Liftoff compilation is 0-3 ms
(29 ms on sqlite) and tier-up is the remainder, 6-73 ms. The control, the default run first and
last, drifts by up to a factor of two on gzip and sqlite. The site already compiles its modules when
the isolate starts and a restore never compiles, so only those two costs can remain deployed.
Measured on Free, one image taken mid-job (a background `gzip -9` of 600,000 numbers, output
checked) was restored into 10 fresh isolates and 30 warm ones: cold 965 ms (940-1,227), warm 933 ms
(871-1,169), paired per redeploy +60 ms at the median (-22 to +220), Mann-Whitney z 2.89. That is
3-6% of the request; the same job under node is +55% (432 ms against 278 ms). A 92 ms warm-up at
isolate start removes the node penalty. On Free it would add 626 ms to every isolate start and save
nothing measurable, and the variant that warms only on a restore needs 58 subrequests against the
cap of 50, so the site has no warm-up. The deployed wall includes the asset fetches and `cpuTime`
was 0 in 34 of 50 rows, so compute and fetch are not separated. workerd [18] keeps a compiled-module
cache across isolates (its documentation describes one); whether it holds optimized code is not
known, and it may be why the deployed penalty is small.

Changed pages are found at checkpoint time by hashing each 64 KiB page, packed with a small page index
into rows of up to 2 MB, and written only after `ctx.storage.sync()` succeeds. There is no store
barrier (Dirty Tracking, below).

### Write-Back and fsync

`src/worker/durable.ts` keeps a machine in SQLite as write-back rather than rewrite. A checkpoint
stores only the 64 KiB pages whose hash changed since the last one, 30 to a 2 MB extent row, plus
one page-map row and one row for the snapshot's host state; zero pages cost nothing. An extent row
is never rewritten, and one whose every page was replaced is deleted. A restore streams the extents
into the machine's memory one row at a time.

`fsync` and `fdatasync` are a per-file flush. When a host passes `fileSync`, each user program calls
a small router module (`src/worker/machine/router.ts`) instead of the kernel's `wasm_syscall_N`. It
sends the sync calls to a host hook and tail-calls the kernel for everything else, so a
checkpoint's unwind and rewind never see a router frame. The hook reads the file through the kernel
in the calling task's context (the path from `/proc/self/fd/N`, `statx`, then a fresh descriptor
read into the process's spill mapping), hands the bytes to the store, and lets the kernel's own
sync run only after the rows are durable. A file up to 1.9 MB goes whole into its record row, one
row a sync; a larger one writes its changed 4 KiB blocks into extent rows. Other dirty state waits
for the next checkpoint.

The other durability calls take the same flush:

| call | what the hook flushes |
| --- | --- |
| `fsync`, `fdatasync`, `sync_file_range` | the file behind the descriptor |
| a write to a descriptor opened `O_SYNC` or `O_DSYNC` (`write`, `writev`, `pwrite64`, `pwritev`, `sendfile`, `splice`, `copy_file_range`), or `pwritev2` with `RWF_SYNC`/`RWF_DSYNC` | that file, after the kernel's write returns |
| `msync` with `MS_SYNC` | every file mapped over the range, by `/proc/self/maps` |
| `sync`, `syncfs` on the root filesystem | every regular file on it whose ctime is newer than the checkpoint the machine continues from, then a removal record for each file synced since that checkpoint that is gone |

The router hands the hook the write family only after a program has opened a file with `O_DSYNC`
(the flag is saved in the snapshot), and the hook checks the descriptor's flags with `F_GETFL`, so a
machine that never opens a synchronous file pays nothing on its writes. `sync` walks the filesystem
instead of taking a checkpoint: a checkpoint needs every task parked in the kernel, and the caller is
inside the hook until its call returns. The walk reads only files changed since the checkpoint, and
`syncfs` of proc or devtmpfs has nothing to keep. `close` flushes nothing, as on Linux: a closed file
stays in the kernel's page cache and reaches storage with the next checkpoint or sync.

A lost machine restores from its last checkpoint, and every file synced after it is written back
through the kernel at the first syscall any program makes, before that syscall runs. A checkpoint is
refused while a sync is in flight or before the files are back. The machine resumes at the
checkpoint while those files hold their synced contents, so a program that appends after a restore
can repeat its last appends; a checkpoint soon after the sync narrows that window.

`src/worker/schedule.ts` sets the checkpoint interval by Young's optimum `sqrt(2 C M)`: `C` is the
smoothed checkpoint cost, `M` the mean machine time between losses, 30 minutes until one is seen and
then the observed rate. It is counted in time the machine ran, it is never shorter than the
machine's share of the daily rows budget allows, and it never exceeds half the mean time between
losses. `Alarm` keeps one Durable Object alarm for the earliest of any named deadlines (a Linux
timer from `Machine.deadline`, a checkpoint coming due) and moves it only when that deadline comes
sooner, since every `setAlarm` writes a row.

`src/worker/keeper.ts` joins the three for the site. It restores the last checkpoint and the files
synced after it when the object lost its machine, and boots one when nothing is stored. It
checkpoints when the interval comes due and continues the machine in place (`Machine.resume`: the
memory already is the image, so nothing is read back or copied). It points the alarm at the
machine's next Linux deadline and at unsaved work one interval ahead. An idle kernel always has a
timer within 0.5-4 s (its own housekeeping, measured under Node), so taken literally the earliest
deadline would wake an idle object about once a second. An unattended machine is therefore not
woken sooner than a quiet period that doubles from 1 s to an hour while it runs without output,
input or a file sync, and drops back to 1 s when it does something. A user's timer fires late by
about as long as the machine had been quiet. With a warm socket attached, the socket drives the
machine and only unsaved work wants the alarm.

Idle wakes were measured once the site ran unattended. An alarm wake slept in 50 ms steps until its
5 s wall budget ended, and a turn that ended on the budget counted as activity, so the quiet period
never backed off: on Free a machine doing nothing woke every 5.94 s and billed 4,972 ms of wall a
wake (111 wakes in 653 s). That is 14,546 wakes and 9,257 GB-s a day, 71% of Free's 13,000 GB-s.
Ending an unattended turn at its first wait for a Linux timer took the wall to 91 ms and the day to
136 GB-s. A keep-or-drop rule (`src/worker/thermal.ts`) keeps a wake when the chance of another use
inside its window, times the cost of the restore it saves, exceeds the request, row and idle wall
the wake costs, all priced in parts per million of Free's daily Durable Object meters. With ten
minutes of history it drops every idle wake: a wake costs 20 ppm and the restore it saves 0.72 ppm.
On a deployed object it kept 80 wakes with no history, dropped at the first idle wake after ten
minutes and armed no alarm after; in its first 11 minutes the meters read 89 requests, 67 rows
written and 0.816 GB-s.

Dropping every wake stops a silent background job after ten minutes until someone attaches, so the
wake policies were also measured over four hours of virtual time on the real kernel, with the object
replaced at every wake, on a silent `sleep 60` loop (240 iterations ideal). Keeping every wake with a
checkpoint at the end of each costs 14,134 rows a day at a 1 minute floor (237 iterations; 7 idle
machines fit in Free's rows meter), 872 rows and 94 wakes at a 15 minute floor (23 iterations; 114
machines), and 165 rows and 19 wakes at a 60 minute floor (11 iterations; 608 machines). Without a
checkpoint at the end of a kept wake every policy loses the silent job's state when the object is
replaced. The quiet period, kept in the instance, restarted at 1 s after a replacement and cycled 2,
4, 8 and 16 second wakes: 10,071 wakes a day for a machine used every 3 minutes with every wake
kept, against 2,386 when it is stored with the cadence. The defaults are now a 15 minute floor with
a checkpoint at each kept wake, the stored quiet period, and an unattended turn that ends at a wait
over 100 ms: that adds about 20 ms to an idle wake in the simulation (30 to 53 ms) and gives a job
that sleeps briefly 22 times the throughput per woken event. The wall budget was found unenforced
on the deployed clock, since `Date.now()` stands still while code runs and a guest waiting every few
milliseconds ran one event of about 15 minutes (110-115 GB-s); waited time now counts against it.
The new defaults have not yet run on Free.

### Two Sockets per Terminal

A WebSocket cannot change API mode after it is accepted. A terminal holds a hibernatable control
socket for its session and, while the machine holds opaque continuations, a standard warm-lease
socket that keeps the object resident. At quiescence the machine checkpoints and closes the lease;
the control socket survives eviction, and its next message wakes a new instance that restores.

### The Terminal

`src/site.ts` serves the terminal page from Static Assets at `/_gmux/term` and routes `/_gmux/*` to
the machine's Durable Object, `src/site-do.ts`. The first visitor claims the machine with `POST
/_gmux/claim` and receives an owner token once; the object stores only its SHA-256
(`src/worker/owner.ts`). Both sockets require the token. The control socket is hibernatable and
carries console bytes. The warm socket is standard and keeps the object resident; while it is open
the page sends a tick each second on the control socket, which gives the machine a 5 s quantum in an
event of its own (CPU per Event); a keystroke gives it 250 ms. A hidden page closes its warm socket. The object keeps its machine through the keeper (Write-Back and fsync), so a
machine evicted after its last socket closes comes back from its last checkpoint on the next
keystroke or alarm, with every file synced since then. The site runs the asyncified kernel and
BusyBox that `scripts/wasm/asyncify.sh` builds into `build/kernel`; the guarded BusyBox and
katybug are not asyncified, and a checkpoint is refused, and tried again later, while either is on a
stack. All sessions share the one console.

### Executables

A Worker refuses `WebAssembly.compile` at request time. linux-wasm's `wasm_load_executable` compiles
bytes read from the kernel's filesystem, so gmux resolves every `execve` through a registry keyed by
SHA-256 of modules compiled at deploy or at isolate startup. Module scope may compile any bytes present
in the deployment, including decompressed ones: one 1.66 MB gzip blob becomes vmlinux plus BusyBox,
compiled natively, at startup.

Since the host already holds every module, the rootfs does not need the code. The build replaces each
wasm executable in the initramfs with a stub (`scripts/wasm/exec-stubs.ts`): the header, the
`dylink.0` section that `binfmt_wasm` reads for memory and table sizes, and a `gmux.exec` section
holding the SHA-256 of the full file. The host takes the hash from the stub and hashes only files
without one. The registry is the set of programs any user can run: a stub names a module without
carrying it, so the registry must hold nothing a user may not execute. An executable the registry
does not hold fails its `execve` past the point of no return, so the process ends with `SIGSEGV`
(status 139 in the shell) and the machine keeps running.

| rootfs (Node, 3 rounds)                  | full files          | stubs               |
| ---------------------------------------- | ------------------- | ------------------- |
| initramfs, gzip / raw                    | 750,452 / 1,836,032 | 5,290 / 61,116      |
| page cache after boot                    | 3,340 KiB           | 1,600 KiB           |
| MemFree after boot, 64 MiB machine       | 45,948-46,008 KiB   | 47,012 KiB          |
| 300 fork+exec of `/bin/busybox true`     | 568-828 ms          | 152-243 ms          |
| memory image: non-zero 4 KiB pages, gzip | 4,054-4,122, 3.1 MB | 3,841, 2.0 MB       |

Execs got faster because the host no longer copies and hashes 1.45 MB twice per iteration (fork
and exec each look the program up). MemFree gains less than the page cache drops because a
full-file initramfs hands its 732 KiB back to the kernel after unpacking.

### Isolation

Kernel patch 0014 keeps an owner for every page of the shared memory: a process's tag for its
private pages, and a region's tag for a shared mapping, with a set per process recording the regions
it maps and whether it may write them. A non-root process runs a build of its program that checks
each load and store against both (`scripts/wasm/guard-pass.ts`), and `access_ok` refuses a non-root
task's syscall buffers outside its own pages and regions. A non-root process that reads or writes the
kernel's memory, another process's, or a shared segment it never attached gets `SIGSEGV`, and
`EFAULT` from a syscall (`tests/c/isolation.c`, 90 checks under the checked build, in Node and on Free). A shared mapping
with no region id left fails with `ENOMEM` (patch 0025); before it took a tag open to every non-root
task once 4,095 regions were live. Root processes run
the plain build. Four of the checks take a page away while the reader is parked: a sibling thread
unmaps it (the reader at a fuel yield, or in `sched_yield`) or detaches its segment, and the reader's
next load of it must end with `SIGSEGV`. nommu refuses `MAP_FIXED`, so a page reaches another owner
only through an unmap.

Checking loads exposed a musl bug: `fcntl`, `ioctl`, `prctl` and `ptrace` read a variadic argument
the caller never passed, and a call with none passes a null va_list on wasm, so `fcntl(fd,
F_GETFD)` loaded address 0 (musl patch 0009). On the census under V8
(`experiments/mmu/scripts/bench.ts`, a `guardsi` arm for stores alone):

| | lua | gzip | bzip2 | sqlite | sed | gawk |
| --- | --- | --- | --- | --- | --- | --- |
| stores checked | 1.46 | 1.09 | 1.41 | 1.39 | 1.30 | 1.35 |
| loads and stores checked | 2.37 | 1.26 | 2.19 | 2.86 | 2.78 | 2.36 |
| loads and stores checked, deployed on Free (`cpuTime`) | 3.05 | 1.94 | 3.78 | 3.09 | 3.12 | 3.44 |

The deployed row is the median of 4-5 runs per arm on `experiments/boot`, the program run as uid
1000 through a launcher whose own cost (6 ms) is taken off; every output matched the root run.

Few of these checks can move out of the access. `experiments/mmu/scripts/provable.ts` classes each
access by its address (a local plus a constant, or computed) and counts each class as the census
runs. Full checks left per 1,000:

| | lua | gzip | bzip2 | sqlite | sed | gawk |
| --- | --- | --- | --- | --- | --- | --- |
| one check per base per straight run | 789 | 971 | 713 | 766 | 801 | 806 |
| bases checked once at their loop or function entry | 761 | 987 | 669 | 718 | 693 | 763 |
| and stack-pointer accesses free | 761 | 987 | 656 | 681 | 602 | 727 |
| and a page cache per access site, per call | 27 | 345 | 108 | 322 | 390 | 439 |

Pages repeat, so a cache covers what proof cannot. Ownership changes only while a process is parked
(one thread runs every task), so a cache re-read after each call, wait, loop head and catch is sound,
and the revocation checks above catch one that is not. Built with a kernel counter of revocations,
it ran slower than the lookup it replaces: 2.02-4.16x on the census against 1.25-2.74x, and an
unsafe cache that is never dropped was still 1.45-4.06x. The owner table is 64 KiB and stays in the
L1 cache, so its lookup costs about what the compare does, and a cache per site adds thousands of
locals. The code was removed.

A process in its own `WebAssembly.Memory`, as a fork child is (kernel patch 0015), needs no check:
V8 bounds every access. `experiments/mmu/src/own.c` runs one suite in the shared memory as root,
in a fork child, and as uid 1000 under the checked build (`scripts/own-memory.ts`, Node):

| against root in the shared memory | stream | chase | mix | sort | getpid | stat | 4 KiB pipe | 64 KiB pipe |
| --- | --- | --- | --- | --- | --- | --- | --- | --- |
| fork child, own memory | 0.93 | 1.00 | 1.00 | 0.98 | 1.00 | 6.00 | 2.85 | 2.20 |
| uid 1000, checked build | 3.59 | 1.01 | 1.02 | 1.38 | 0.92 | 1.16 | 1.06 | 1.06 |

Compute runs at native speed in its own memory. A syscall that copies a user buffer crosses into the
host for each copy (1.5 us more per `stat`, 0.6 us per 4 KiB write and read), and the memory is
charged to the process's highest address (42 MB here).

An exec that leaves a task non-root now gives it that memory (kernel patch 0042), so a non-root process
no longer runs the checked build by default. The kernel marks the new address space private before it
maps the image, the stack and the arguments, and the host runs the plain build on a memory of its own
for a fork child and for any non-root exec, a vfork child's included (a `$(...)` or a pipeline command
of a non-root shell). A setuid-root program run by uid 1000 is root after the exec and stays in the
shared memory. `kernel.gmux_own_exec` is a root-writable sysctl (default 1); at 0 a non-root exec runs
the checked build in the shared memory again, which the probe uses as its control. `isolation` runs 169
checks: 94 in the checked pass (the 90 of the old run, whose lines equal its own, and four launch
forms that run in both passes) and 75 in the own-memory pass. In that memory a load or store at the kernel's or a
peer's address reads or writes the process's own bytes, and root's bytes stay unchanged; a host scan
of the machine's 268,238,848 bytes finds none of the 16 bytes the uid 1000 process stored. A process
that calls `setuid` without an exec keeps the shared memory. A shared mapping is copied into the
process when it maps it and is not shared afterwards. `/proc/PID/cmdline`, `environ` and `mem` of such
a process read zeros, and a checkpoint is refused while one exists. Thirty non-root execs of the probe
took 25 ms against 12 ms for root ones through the same launcher, a smoke run under load 7.8 and not
a measurement.

### Foreign Executables

Katybug (`src/gmux/katybug/`) runs x86-64 and AArch64 Linux ELFs inside the machine: `binfmt_misc`
hands a foreign ELF to `/bin/katybug`, which decodes basic blocks into the gmux IR and interprets
them, turning guest syscalls into the machine's own. Guest addresses are 64-bit and live in
mappings, each backed by 64 KiB host blocks allocated on first touch, so a guest can map above 4 GiB (PIE at
`0x555555554000`, the stack below `0x7ffffff00000`, `mmap` from `0x100000000000`) while the machine
stays wasm32.

Each load and store in a decoded block keeps an inline cache of the last mapping it hit: its range,
its host block and a generation. Every change to the mappings (`mmap`, `munmap`, `mprotect`, `brk`)
bumps the generation, which stales every cache at once. Mappings never overlap: `munmap`,
`mprotect` and `MAP_FIXED` split the ones across a range's ends, each piece in its own block. On an amd64 `sqlite3` workload,
translation had been 29% of native samples, and the mapping search 22%; the cache cut the search to
about 2%.

| amd64 sqlite3, 60,000-row insert and group-by | per-access lookup | inline cache |
| --------------------------------------------- | ----------------- | ------------ |
| native katybug on the laptop                  | 6.59-6.86 s       | 4.83-4.84 s  |
| wasm katybug in the machine, steady rounds    | 10.04-10.06 s     | 5.92-5.97 s  |

The test for it (`tests/c/katybug/signals.c`: one load site through a mapping, a `MAP_FIXED`
remap and a `munmap`) found that `munmap` of the newest mapping uncovered an older one at the same
range, with its old data, where Linux faults. Running the transcript inside the machine then hit
`bts`, which Katybug had never decoded; curl reaches it only when a connect does not finish at
once, so it came and went with timing. `bts`, `btr` and `btc` now decode, and a register bit offset
into memory addresses a bit string as the hardware does.

A signal the process inherits as ignored stays ignored for the guest, as `execve` keeps it on Linux.
Katybug had started every guest disposition at default while the host's stayed ignored, so a guest
asking `sigaction` was told "default". A CI runner starts its steps with `SIGPIPE` ignored, which is
where it showed.

A mapping is a table of host pieces, not one block. The no-MMU kernel hands a wasm process memory as
contiguous runs, and an 8 MiB stack, a grown heap or a 1.3 MB executable read whole asks for a run
that fragmented memory does not have: a 1,335,296-byte request failed in a 50 MB machine (800 wasm
pages) with 17 MB free. Each mapping now owns 64 KiB pieces allocated zeroed on first touch, so a
stack costs the pieces it touches. An inline cache covers one piece; a load or store that crosses a
piece boundary misses it and is served through both pieces. `read`, `write`, `readv`, `writev`,
`send` and `recv` go piece by piece, a small range that crosses a boundary and must be flat is
bounced through a buffer of at most 64 KiB, and the ELF loader reads each segment straight into its
pieces instead of reading the file into one block. Pieces of 16 KiB and over come from `mmap`,
because a `calloc` of 64 KiB is padded to 17 pages and the nommu kernel serves that from an order-5
run. The native suite passes 35 of 35, the transcripts 117 of 117 lines on both architectures, the
instruction corpora (32,045 and 14,993 cases) are equal, and 15 machine probes pass in three modes.
Piece size was timed in a machine under node, 4 KiB against 64 KiB over 9 rounds, as the ratio of
per-round medians: 1.017 on a loop inside one piece, 1.002 on a linear walk, 1.069 on a load per
4 KiB and 1.178 on a load that straddles a 4 KiB boundary, so 64 KiB stays. Coreutils' 516 tests
still pass 0 at 800 pages (native 353). The kernel asks for a 33-page run for each exec's stack (128
KiB and an argument page), which the allocator rounds to 64; after 104 execs an 800-page machine has
60 to 76 free runs of 32 pages and none of 64. At 1,200 pages, with 64 KiB `calloc` pieces, 39 tests
pass, 402 fail and 75 skip.

Each decoded block then goes through a plan before it runs. The first plan is flag demand: a flag
write is dropped when every flag it sets is written again before anything reads it. The block's
exits, and every op that can fault, count as reading all flags, because a signal frame carries
rflags. `KATYBUG_PLAN=0` runs blocks as decoded, and `KATYBUG_STATS` reports what the plan
dropped. On the sqlite3 workload it drops 16% of the flag writes executed (13.0M of 80.5M), for
about 1%: dispatch dominates the interpreter's time, not flag arithmetic. The instruction corpus
is 31,725 cases, equal to native with the plan on and off; 360 of them put a partial flag writer,
a zero-count shift or a flag read between two full writers.

Against native x86-64 on the same host (paisley-park, Ryzen 9 9900X, `node:26` capped at 2 CPUs,
load under 1.6), the same static amd64 binaries run natively and through Katybug in a machine,
timed by the host between output markers, 3 rounds interleaved
(`experiments/katybug-profile/scripts/bench.ts`):

| workload | native | Katybug in gmux | r |
| --- | --- | --- | --- |
| `factor` of 20,001 13-digit numbers | 43 ms | 4,257-4,305 ms | 99 |
| BusyBox `gzip -9`, 2.6 MB | 58-68 ms | 9,151-9,210 ms | 154 |
| BusyBox `bzip2 -9`, 2.6 MB | 78-79 ms | 16,829-16,949 ms | 216 |
| `sqlite3`, recursive CTE to 100,000 | 15 ms | 4,093-4,167 ms | 275 |
| `bash`, 20,000-iteration arithmetic loop | 71-74 ms | 24,030-24,092 ms | 331 |
| coreutils `sha256sum`, 2.6 MB | 6-7 ms | 1,916-1,919 ms | 303 |
| `curl` of a 2.6 MB `file://` URL | 3 ms | 9 ms | 3 |

A CPU profile of the same runs (a build with the interpreter's helpers kept out of line,
`-DKB_PROFILE`, and V8's wasm inlining off, 100 us sampling) puts the time in the interpreter's
dispatch loop:

| workload | dispatch and execute | memory lookup | flags | block lookup | syscalls | decode |
| --- | --- | --- | --- | --- | --- | --- |
| factor | 78.7% | 7.1% | 5.8% | 2.9% | 2.0% | 0.0% |
| gzip | 71.5% | 15.5% | 7.5% | 2.5% | 2.1% | 0.0% |
| bzip2 | 63.8% | 25.2% | 5.0% | 2.6% | 1.9% | 0.0% |
| sqlite | 78.6% | 12.0% | 3.9% | 3.3% | 1.5% | 0.0% |
| bash | 75.9% | 13.0% | 3.8% | 4.8% | 1.5% | 0.0% |
| sha256 | 93.1% | 3.9% | 1.7% | 0.5% | 0.2% | 0.0% |

Dispatch and execute includes guest register traffic, since the interpreter keeps guest registers
in an array and the profile cannot separate the two. x87 and SSE stay under 1% on these programs;
the kernel and the host together under 1%. curl moves bytes through syscalls (64 samples) and
runs near native speed. A faster Katybug is a faster dispatch loop: fused blocks, guest registers
held in locals, or blocks translated to wasm.

Four taxes in the dispatch loop were measured behind build switches, each keeping the corpus, the
transcripts and the signal checks exact, and are now gone from the only path: the per-instruction
`KB_PC` op (each op's instruction offset lives in a side table, 4 bytes an op), the fault check after
every op (only ops that can fault check), the zero register's reset after every op (its writes go
to a sink), and reading both operands ahead of the switch. Each build ran alone on paisley-park,
pinned to one core, 3 rounds, under two V8 versions; Katybug's time in the machine against the
build with all four taxes (`experiments/katybug-profile/scripts/variants.sh`, `bench.ts` with
`VARIANT`):

| workload | V8 | plain | `KB_PC` | fault check | zero | operands | all four |
| --- | --- | --- | --- | --- | --- | --- | --- |
| factor | 14.6 | 3,682-3,697 ms | -17.4% | -7.6% | -6.3% | -12.7% | -15.7% |
| sqlite | 14.6 | 4,128-4,151 ms | -11.0% | -4.8% | -2.4% | -5.9% | -13.4% |
| sha256 | 14.6 | 1,895-1,928 ms | -10.9% | -5.6% | -1.5% | -6.2% | -14.5% |
| factor | 13.6 | 3,663-3,677 ms | -14.3% | +3.9% | -0.4% | -11.7% | -26.8% |
| gzip | 13.6 | 9,967-10,091 ms | -10.3% | -2.6% | -1.4% | -12.3% | -22.0% |
| bzip2 | 13.6 | 16,592-16,609 ms | -12.2% | -0.2% | -1.5% | -12.0% | -25.9% |
| sqlite | 13.6 | 4,092-4,132 ms | -9.6% | -0.5% | +0.1% | -7.1% | -18.8% |
| bash | 13.6 | 24,119-24,180 ms | -9.8% | +0.2% | +0.6% | -7.5% | -18.3% |
| sha256 | 13.6 | 1,901-1,917 ms | -10.2% | -1.5% | -1.9% | -10.4% | -24.8% |

V8 14.6 is Node 26.10 and V8 13.6 is Node 24.21. The plain build runs at the same speed on both, but
the lean builds do not: on V8 13.6 the fault check and zero-register switches are worth nothing and
the other two add up, while on V8 14.6 all four together gain little more than `KB_PC` alone. Those
taxes are 13-27% of Katybug's time, depending on V8; the rest is interpretation itself.

What translation can reach was measured by lifting instead of interpreting. A `-DKB_HOT` build dumps
every block it ran with its IR and run count; `experiments/aot-oracle/scripts/lift.ts` writes the
blocks holding 99% (or 99.9%) of the executed ops as C, one function per process, with guest
registers and flags in locals and `goto` between lifted blocks. Loads and stores go through the same
inline caches as the interpreter's, and a fault leaves the registers as the interpreter would. A
`-DKB_AOT` build attaches that code to a decoded block only when the block's IR matches the lifted
copy exactly. The outputs equal the interpreter's. `r` against native x86-64, in a machine and
natively:

| workload | interpreter, in gmux | lifted 99%, in gmux | lifted 99.9%, in gmux | lifted 99%, native x86 |
| --- | --- | --- | --- | --- |
| factor | 79-82 | 9 | 8 | 5 |
| sqlite | 269-283 | 29 | 23 | 25 |
| sha256 | 329-342 | 9 | 10 | 10 |

The lifted code runs nearly as slowly compiled for x86 as it does in the machine, so wasm and V8 add
little: the representation carries the rest. Every load and store still checks its cached mapping's
generation and range; removing the range check crashes both workloads that were run without it, so
the check can only move to a block or loop entry. The pending-signal check at each block
transition is 16% of sha256. In wasm, x86's 128-by-64-bit `div` becomes a compiler-rt call (about a tenth of
factor), and the interpreted 1% is 6-10% of the samples. The first lifting called the flag helper
instead of inlining it, which put the flags in memory and cost 13-17% of the samples; forcing it
inline took factor, sqlite and sha256 from 11, 34 and 12 to 9, 29 and 9. katybug.wasm grows from
239 KB to 1.35 MB with the 99% lifting. Peak RSS natively is 1.5 MiB for the binaries, 4.8-9.3 MiB
under Katybug, and 0.1-1.2 MiB more with the lifted code.

Hardware counters on the native lifted build (`experiments/aot-oracle/scripts/native-profile.sh`,
`perf` on paisley-park, each workload ten times larger) show where the native 5-25x goes. The
lifted regions hold 78-88% of the samples, dispatch 6-10%, translation up to 5%, and the
out-of-line memory slow path under 1%. The lifted code does not stall: branch misses are at most
1.1% of branches and cache misses under 0.1% of references. It executes too many instructions:

| workload | instructions, lifted over native | cycles, lifted over native | IPC lifted | IPC native |
| --- | --- | --- | --- | --- |
| factor | 13.4x | 5.1x | 4.38 | 1.67 |
| sqlite | 24.6x | 28.6x | 2.97 | 3.44 |
| sha256 | 4.6x | 8.5x | 3.74 | 6.87 |

Natively the 128-bit division stays under 0.5% of the samples, so its tenth of factor is a wasm
cost. Without the signal check sha256 runs 9.8% fewer instructions and 8.8% fewer cycles; factor and
sqlite move by under 3%.

Guest state is not what the lifted code carries. A `-DKB_COUNT` build
(`experiments/aot-oracle/scripts/counts.sh`) counts, per 1,000 guest instructions, the words of the
cpu struct read and written and the mapping checks made:

| workload | cpu words read, interpreted | read, lifted | written, interpreted | written, lifted | mapping checks | checks per lifted region entry | mappings per region |
| --- | --- | --- | --- | --- | --- | --- | --- |
| sha256 | 16,466 | 61 | 10,542 | 41 | 91 | 308 | 1 |
| factor | 13,469 | 395 | 8,445 | 336 | 150 | 59 | 3 |
| sqlite | 15,633 | 730 | 9,549 | 640 | 418 | 63 | 8 |

A region's checks fall in a handful of mappings. The memory plan (`plan_mem` in `run.c`) follows
each register through a block as an entry register plus a constant, and loads and stores off one
root share a `KB_RESOLVE` at the block's start that resolves their whole span once; a span that is
not one mapping leaves each access its own check, so faults stay where they were. Lifted checks
fall to 28, 88 and 287 per 1,000 guest instructions, and the lifted code runs 8%, 3% and 13%
faster. The interpreter skips the resolves: using them cost it 2-3%, since dispatch dominates it.
Every IR op carries a semantic class (`kb_class` in `run.c`), and the flag and memory plans read
the classes, not opcodes.

How much of the remaining memory traffic one validated host offset could cover was counted from the
hot traces themselves (`experiments/aot-oracle/scripts/provenance.ts` over `-DKB_HOT` dumps with
exact per-exit weights). An access qualifies when its base is an entry register or a constant, so
one check of its window at the trace's start covers it; only a syscall can change mappings, and a
syscall ends a block, so nothing inside a trace invalidates the check:

| workload | provable | largest remainder |
| --- | --- | --- |
| factor | 91.2% | base plus index, 3.6% |
| gzip | 55.7% | base plus index, 41.2% |
| bzip2 | 44.9% | base plus index, 49.9% |
| sqlite | 68.4% | loaded pointer, 14.2% |
| sha256 | 87.3% | base plus index, 10.2% |

Every access the memory plan already groups comes out provable, and the outputs are equal with the
dump on and off. Mappings change 0.08-3.58 times per million block runs, so a check carried across
trace entries under a generation would rarely be invalidated.

The same lifted form was then built up one change at a time, on x86 and inside the machine, against
the native algorithm run through the same harness (`experiments/aot-oracle/scripts/ladder.sh`):

| rung | sha256 | factor | sqlite |
| --- | --- | --- | --- |
| base, r x86 / wasm | 7.9 / 9.4 | 5.2 / 8.2 | 18.4 / 23.8 |
| temporaries kept block-local | -9% / -7% | -10% / -19% | -12% / -4% |
| traces and trace-level groups | -17% / -4% | +2% / -1% | -15% / -20% |
| back-edge polls | -7% / -13% | -1% / 0% | -3% / -1% |
| provenance windows | -40% / -31% | -4% / -4% | -3% / -2% |
| all of the above, r | 3.3 / 5.0 | 4.5 / 6.3 | 13.0 / 17.8 |
| native algorithm, r | 1.14 / 1.20 | 0.96 / 1.38 | 0.66 / 1.12 |

Block-local temporaries pay everywhere; the provenance windows pay only on sha256. The four changes
close 68%, 16% and 31% of the distance to the native algorithm on x86, so most of it remains. Steps
under about 10% sit inside the spread between link orders on some rows.

Where the pending-signal check sits was measured with `-DKB_POLL`
(`experiments/aot-oracle/scripts/poll.sh`), lifted time against checking at every block:

| policy | signal corpus | sha256 | factor | sqlite | poll latency, mean / max |
| --- | --- | --- | --- | --- | --- |
| every block | exact | 0.043 s | 0.204 s | 0.401 s | 0.5 / 2.3 us |
| back-edges | fails | -20.9% | -4.4% | -9.0% | 0.8 / 2.7 us |
| back-edges and after each syscall | exact | -18.6% | -3.9% | -7.5% | 0.8 / 2.7 us |
| every 64 transitions | fails | -11.6% | +1.5% | -19.0% | 13.8 / 41.7 us |

Back-edges alone miss a signal a syscall makes pending (a `kill` of itself, a `sigprocmask` that
unblocks one), which must run before the syscall returns. The interpreter gains 0-3% from any
policy. The latency is from the host signal to the poll that sees it, under a `SIGUSR1` about every
millisecond into a bash loop with a trap. Katybug now polls at back-edges and after each syscall by
default; `-DKB_POLL=0` restores the check at every block.

Katybug also decodes wasm (`src/gmux/katybug/wasm.c`, `katybug --wasm <module> <export> [args]`), so
the IR has a third frontend and a planner over it sees native wasm programs too. Validated wasm has a
static operand-stack height at every instruction, so each local and stack slot is a fixed cell in the
function's frame, and every instruction becomes loads, IR ops and stores at constant offsets. A call's
arguments already sit where the callee's locals begin, and a return stack holds the return pc and the
caller's frame. The frontend covers the integer instructions, memory at every width, globals, block,
loop, if, br, br_if, br_table (with values carried), calls and call_indirect with their traps. Floats,
`memory.grow`, bulk memory and calls to imports trap as unsupported, so it runs functions, not yet
whole linux-wasm programs. The corpus (`tests/c/katybug/wasm-ops.sh`) runs 3,649 calls on 97
functions under V8 and under Katybug, edge values included; every line matches, and a Katybug with
one condition code wrong (`i32.lt_s`) fails 60 of them.

A foreign program can be checkpointed through Katybug. With Katybug built with resumable frames,
the control-flow matrix runs amd64 bash parked in `read` inside Katybug's interpreter, checkpoints
the machine, restores it into a fresh one and finishes the transcript unchanged, beside the seven
C phases and Lua (`experiments/evacuation/scripts/control-flow.ts` with `KATYBUG` and `BASH`).

Dynamically linked programs run with the guest's own loader: `elf.c` maps the `PT_INTERP` loader
beside the program and passes `AT_BASE` and `AT_ENTRY`, and ld-linux or ld-musl does the rest.
`tests/c/katybug/dynamic.sh` runs 29 lines in `debian:bookworm-slim` (glibc) and `alpine:3.20`
(musl) natively and under a static Katybug in the same container, on x86-64 and AArch64: coreutils,
awk, sed, tar, gzip, `getent`, perl loading XS modules with `dlopen`, `ldd`, a trapped signal, libm
and a pthread suite. All match. glibc needed a `cpuid` that reports the x86-64 baseline under a
vendor it knows (qemu64's AuthenticAMD, family 15, model 107; glibc reads the feature leaf only for
known vendors), `fxsave` for its lazy PLT resolver, and on AArch64 a sigreturn trampoline, since
glibc there installs handlers without `SA_RESTORER` and expects the vDSO's.

Guest threads run green inside one Katybug process, one at a time (`thread.c`), the way one isolate
runs one thread. A thread is a saved register set; memory, mappings and decoded blocks are shared. A
thread switches every 16,384 back edges, on a futex wait, or when a call would block: `read`,
`accept`, `poll`, `select`, sleeps and `wait4` first look at their descriptors with a zero-timeout
host `poll`, and if nothing is ready the thread parks with the call rewound and a deadline from its
first attempt. When every thread is parked, one host `poll` waits on all their descriptors. Futexes
live in the process. Since switches happen only between blocks, x86 locked instructions are atomic
as decoded, and the AArch64 exclusive monitor is cleared at every switch and signal so an
interleaved `stxr` fails and its loop retries. `tests/c/katybug/threads.c` (joins, a mutex counter,
atomics and CAS, condvars, TLS, `pthread_once`, semaphores, barriers, a pipe between threads,
overlapping sleeps, a preempted spin, rwlocks, `pthread_exit`, detached threads) matches native with
glibc and musl on both architectures. A process with one thread pays one compare per back edge.

AArch64 floating point and Advanced SIMD (`a64v.c`) are computed in software on exact
significands, because wasm has no rounding-mode control: every FPCR rounding mode, flush-to-zero,
default NaN, and FPSR's cumulative flags, with add, subtract, multiply and divide taking the host's
result when the mode is the default and the operands are ordinary. The AArch64 corpus
(`tests/c/katybug/a64-ops.sh`, native on Apple silicon through Docker) is 14,993 cases, FPSR
included, all equal. GCC's `-Wtautological-compare` found that an FP or vector load from a literal
(`ldr q0, label`) never decoded, since its match masked out the bit it compared; it had no case in
the corpus, and now has two. Signal frames carry the FP and vector registers on both architectures. The cost
is about 5 ns per scalar FP operation, and a vector fused multiply-add loop ran 45% slower than it
did before exactness.

Fused multiply-add now takes a host path at the default FPCR when its operands are finite. A
single-precision result comes from an exact double product with its rounding error carried in a
TwoSum and rounded to odd; a double-precision result from the host's `fma` plus Boldo and Muller's
error term, with the inexact flag read from the residual. Other rounding modes, flush-to-zero,
default NaN, NaN and infinite operands, zero factors, subnormal double operands and extreme
exponents go to the software core. On an Apple M2 Pro, against a build that gives every operation
the host's result, the `fmla` loop went from +62% to +6%, a mixed loop from +20% to +4%, and a
dependent pair of scalar `fmadd` from +70% to +13% (16,777,216 iterations, best of 3). The corpus
is equal with the planner on and off, and 30 million random cases each of double and single agree
with the software core, flags included. In a machine under node the fast path makes the `fmla`
loop 1.657 times faster than the software path, the mixed loop 1.077 and the scalar pair 1.050; a
loop that uses no fused multiply-add reads 0.996 (spreads up to 3.6%), which is the noise floor.

x86 `rep movs` and `rep stos` copy and fill forward in 1 MiB chunks of host memory, and element by
element up to the next page when a range is not one mapping, so a fault stops at the exact element
with `rcx`, `rsi` and `rdi` as native leaves them (`tests/c/katybug/x86-faults.c`). musl's `memcpy`
and `memset` are `rep` instructions, so this moves ordinary programs: sqlite with 80 MB of blobs
went from 24.95 to 17.32 s. A handler with `SA_RESTART` now runs while its thread is blocked in a
host call, which is then restarted as Linux restarts it; before, the host restarted the call itself
and the handler waited for the call to return. 128-bit multiplies and divides are 64-bit halves under
wasm (`wide.h`), so wasm32 code no longer calls compiler-rt's `__multi3`, `__udivti3` or `__divti3`;
lifted factor gained 3%.

Four libc string functions run as host kernels. Katybug recognizes `strlen`, `memcmp`, `strcmp` and
`memchr` by their code, not their names, since guest binaries are stripped: a block at a function's
entry whose length, first eight bytes and FNV-1a hash match musl 1.2.5's bytes gets a leading
`KB_PRIM` op, and those bytes occur exactly once in each static x86-64 and AArch64 binary and in
both musl loaders. A kernel reads the guest's pages directly and, if it reaches one it cannot read,
gives up before it changes anything, so the function's own ops run and the fault is the
interpreter's; twelve fault cases (a page end, a hole, `PROT_NONE`, two adjacent mappings) print 33
lines identical to native x86-64 and arm64. Against the run with the kernels off, on the Ryzen host
(three link orders, two rounds, 0 of 522 samples dirty), `sort -r` goes from `r` 347 to 288 (-16.9%)
on x86-64 and by 15.3% on AArch64. Alone, memcmp gives -5.7%, strcmp -6.6%, memchr -4.9% and strlen
-0.6%, which roughly add up. Shell arithmetic gains 5.0%, a SQLite index build 2.9%, awk 1.7% and
`nl` 5.2% (inside that workload's 8-12% link-order spread); the kernels-off arm's own link-order
spread is 0.5-2.5% (`nl` 9.7%). The 5.3 million recognized calls in `sort` buy about 1.3 s of 7.97
s, roughly 0.25 us each. A kernel does not pay when calls are few or operands short. glibc's
versions are ifunc variants with other bytes, so a Debian guest recognized none; glibc 2.36's
variants are now recognized by the bytes of the whole function (x86-64 sse2 and AArch64): 4,672
strlen, 1,932 memcmp, 547 strcmp and 1,565 memchr calls on x86-64, equal to native in
`thunk.sh` on both arches (4,125 clean lines). glibc's memcmp and AArch64 strcmp do not return the
byte difference (351 and 1,020 of 4,125 lines differ in value, sign equal), so each variant has
its own rule, and a call that ends within 64 bytes of unreadable memory is left to the guest so it
faults as the variant does. The sha256 block function of coreutils 9.5 is a host kernel, exact on 23
fault cases: `sha256sum` of a 1.29 MB file goes from `r` 258 (0.517 s) to 5 (0.010 s, native
0.002 s).

`memcpy`, `memmove` and `memset` in a dynamically linked guest run as host kernels too, found by
the dynamic symbol (glibc and musl, x86-64 and AArch64, lazy and `-z now`). Output equals native on
both libcs; on musl a fault's signal, address, `rip` offset and partial-write checksum equal native
too, and on glibc they differ in the address, `rip` and checksum because the variant its cpuid
selects is another function (`tests/c/katybug/thunk.sh`; `dynamic.sh` 29 of 29 on Debian and on
Alpine, both arches). The thunk beats the guest's own copy at every size
measured, from 1 byte (-11% to -41% of the loop's time at 1-8 bytes) to 64 KiB (-99%), so there is
no size below which it should stay in the interpreter; over a long run `r` is 2-12 with the thunk
against 284-668 without (3 samples per arm). `exp`, `log` and `pow` run as host kernels
too, from a private copy of musl's code and tables (x86-64 and AArch64 musl, x86-64 glibc), pinned by
2,400 vectors per function with 0 differing; against musl's results `sin` and `cos` differ in 3.1%
and stay refused, glibc's FMA variants of `exp` and `pow` differ from its non-FMA ones in
0.06-0.07% of results, and AArch64 glibc's fused variants differ on 1 of 2,288 `exp`, 0 of 2,327
`log` and 4 of 1,511 `pow` vectors, so that case is refused until a build is identified: each glibc
AArch64 `libm` now has a table row (the fused sites listed with their addresses), and exp, log and pow
run for a listed build with 0 of 2,288, 2,327 and 1,511 checked vectors differing and 0 of
300,000,000 random inputs per function against Debian 12 arm64's `libm` called natively (a copy of
`libm.so.6` with one bit changed per function is refused). zlib's `crc32`, `adler32`, `compress2`
and `uncompress` are built into the shipped module from the pinned zlib: +80,040 B plain and +78,706 B
instrumented over the same tree without it. In a machine under node (V8 14.6, 4 MiB corpus, median of
5 samples, 0 noisy, whole-command wall over native) they run at `r` 2.15 (`crc32` x1000), 1.02
(`adler32` x1000) and 1.42 (`compress2` x30), against 322, 112 and 87 with the kernels off. The
`compress2` kernel runs only when the object holding the guest's `compress2` carries stock zlib's
copyright text with version 1.2.11, 1.2.13, 1.3, 1.3.1 or 1.3.2 (the output is byte for byte one
result across those and across eight distributions' libz): Debian and Alpine qualify, Ubuntu 22.04 and
24.04 and Fedora 41 do not and run in the guest.

The `deflate` and `inflate` stream calls (init, the stream calls, resets and ends; `zstream.c`) run
as host kernels over a table of 64 host `z_stream`s, with the guest's struct kept in step and every
guest pointer read through a checked copy that returns before the host call on a fault. They are
taken only for stock zlib 1.2.13, 1.3.1 and 1.3.2 (Debian 12, Debian 13 and Alpine 3.20 tested; 1.2.11
differs at level 0 with a small `avail_out`, in `deflateBound` and in `inflateSync`'s adler, and
zlib-ng differs), and an object that imports `deflateSetHeader`, `inflateGetHeader` or `inflateBack`,
or that sets its own `zalloc` (Alpine's `curl` does), keeps its streams in the guest. Output equals
native with the kernels off and on on both architectures: a 64 MiB gzip round trip (24,737,711 bytes
out) and `curl --compressed` fetching a gzip and a deflate body. A stream open across a fork by exec
is not in the child's table, so the guest's libz fails its state check with `Z_STREAM_ERROR` and one
log line says so. On paisley-park (cpu 13, node 26.10.0, 5 samples a cell, 75 of 75 kept, quiet at most
0.19) a 32 MiB gzip-format compress at level 1 takes 0.167 s natively, 0.298 s with the kernels and
20.507 s without (`r` 1.78 and 122.72), and at level 9 0.762, 1.147 and 53.459 s (1.50 and 70.16):
46.6 to 68.8 times faster than with the kernels off. The module grew 10.7 KB (inferred 0 to 3).

The block functions of `md5`, `sha1`, `sha256` and `sha512` and a `cksum` loop are host kernels in
`hash.c` (the rounds are macros with no word rotation and a rolling 16-word schedule; the earlier
`sha256` kernel renamed its words with a `memmove` every round). On paisley-park with gcc the sha256
block went from 180 MB/s to 732 against gnulib's 704, md5 and sha1 sit at gnulib's rate, and under V8
the sha256 block went from 55 to 547 MB/s. Whole-tool `r` at 512 MiB against native coreutils 9.5 (5
samples a cell, 351 samples at quiet 0.00-0.24): native Katybug md5 1.06, sha1 1.08, sha256 1.02, sha512
1.03 and cksum 4.67; in a machine under V8 1.29, 1.49, 1.29, 1.28 and 5.43; with the kernels off,
natively, 47.39, 242.82, 266.86, 196.18 and 230.79. Natively what remains is the wrapper (about 1.8-1.9
us per 32 KiB call). Under V8 sha256 is bounded by the wasm block (550 MB/s against the native tool's
696), and the V8 block bench reads below the in-machine rates for md5, sha1, sha512 and cksum (cause
open). `cksum` is bounded by native's PCLMUL path (11,185 MB/s) against slice-by-8 (Katybug's cpuid
reports no PCLMUL). The V8 cell hashes a 64 MiB ramfs file eight times, since a guest pipe's producer
alone took 1.68 s of a 1.5-1.9 s sample. The AArch64 thunk checks did not run on the Mac this was
built on.

A whole digest stream can run on the host's own crypto instead. `digest.c` recognizes the stream
function of the pinned coreutils by its bytes at the first block call and proves the context a
private local of that frame (the caller's bytes and return offset, the stack distance, one thread, no
signal handler, the context still at its initial state); the machine's `__gmux_digest` import then
feeds `node:crypto`'s `createHash` from a view of guest memory, and anything not proven private stays
on the block kernels. A fork inside a stream copies the open digest under a ticket the parent owns; a
checkpoint waits until no stream is open. A task holds at most 64 open digests and 16 unclaimed fork
copies, since each is host memory outside the machine's maximum. On eight distinct 64 MiB files in a machine under V8
(paisley-park, 5 samples a cell, every digest equal to native) `r` against the native control, the
same static x86-64 coreutils 9.5 the guest runs (Alpine 3.20, musl, gcc -O2, so Gnulib's portable C
for every hash), is sha1 0.73, sha256 0.40 and sha512 0.83, under 1.0 on every sample, and md5 1.06 (node's md5 alone runs
1,197-1,230 MB/s against coreutils' 1,044; the rest is the machine's reads and calls). Deployed on
Free, one file of 64 or 112 MiB, sha256 is 0.84-0.86 and the others 1.59-3.23, bounded by Free's
`createHash` rates (md5 461-488, sha512 328-373 MB/s). Through a pipe from `busybox head` every tool
is 2.37-4.42: the producer alone takes 0.733 s in the machine.

The family grew to sha224sum, sha384sum and b2sum. On the same eight files under V8 (5 paired rounds,
31 of 31 cells, 155 samples, none failed or noisy), `r` is sha1sum 0.75, sha224sum 0.40, sha256sum
0.40, sha384sum 0.84 and sha512sum 0.85, under 1.0 in 5 of 5 rounds each, and md5sum 1.09 (1.08-1.11)
and b2sum 1.25 (1.23-1.40), above it in 0 of 5. Node's own md5 (0.439 s over the eight files) and
blake2b512 (0.273 s) are faster than the native tools; what holds md5sum above 1.0 is the machine's
own time outside the hash, 0.108 s of its 0.553 s wall (eight starts, the guest's reads and exit)
against 0.027 s for a native run, and a start costs 5.5-9.9 ms on an empty input. The sha256 figure
compares the host's `node:crypto` hash with a portable-C coreutils: the control is the statically
linked x86-64 coreutils 9.5 [9] the guest runs, run natively (its `--version`, checked 2026-10-16).
The machine's `sha256sum` was not timed against an optimized native build (the box's system
coreutils, Ubuntu 24.04's 9.4 [19], links `libcrypto.so.3` from OpenSSL [20] on a CPU with
`sha_ni`), so 0.40 shows the host path beats this native build,
not that gmux beats an equally optimized native program. A digest of a 128 MiB file on Free had been
wrong because `hostDigest` took a `subarray` of the machine's memory, which Workers throw on from
128 MiB; it builds a view from the buffer and offset instead and is exact on Free. Free's `node:crypto`
has no `blake2b512`, so b2sum runs the guest's own code there at 2.0-2.2 MB/s (`r_product` about 764
on 16 MiB). A 144 MiB file at 2,600 pages answers HTTP 500 on Free and the cause is not found.

The pipe cells above were split by a sampling profile of 14 cells (5 native and 5 guest rounds, quiet
at most 0.49, the sampler covers 0.19-0.65 of wall time so shares are of samples; paisley-park, V8 under
node). The largest share is `busybox head`'s own byte loop, 687 of 776 ms (88.5% of samples) in `head`
and 703 of 993 ms in `head | cat`; it makes 2,047 syscalls per MiB in 1 KiB reads, where `dd` at 32 KiB
makes 64 and moves 512 MiB in 6.5 ms. The host digest follows (35% of `head | md5sum`, 76% of `cat |
md5sum`, native md5 speed). The kernel's user-memory copy is 0.0% of samples in every profiled cell, no
copy crosses to the host, and the clear is 3-5 ms in the `dd` cells, so a copy in the pipe is not the
cost. `head`, `head | cat` and `head | md5sum` already run at `r` 0.68, 0.58 and 0.75 against the
native build; six cells stay above 1.0 (up to 2.37) and their kernel share is unnamed because the
kernel has no name section.

Decompression has one correct output too, and `gzip -dc` runs it on the host's zlib [14]. GNU gzip
keeps its decoder state in globals and writes through `flush_window`; on an end of file inside a block
it writes the window as of the last block boundary, which `node:zlib` cannot report. The host path
therefore verifies the whole stream before releasing a byte: at `inflate`'s entry (found by its bytes)
Katybug reads the rest of a regular input file, the host decodes the raw deflate stream into windows,
and the stream is taken only if zlib reaches its end with at least 8 bytes after it. gzip's own
`fill_inbuf` and `flush_window` then run the reads and writes in gzip's order; every other case,
including a pipe on input, stays with the guest's code. A machine holds at most 4 streams a task, 4 MiB
fed per call and 256 MiB of decoded bytes a task (a limit per task, not per machine), and a checkpoint is
refused while one is open. Native, kernel arm, host arm and the real machine agree on 692 cases in
Debian 12 and Alpine (686 also through the machine). On eight distinct 64 MiB `.gz` files (5 samples
a cell, V8 under node, paisley-park) GNU gzip 1.13's `gzip -dc` runs at `r` 0.37-0.41 to a file and
0.40-0.43 to a pipe, at or under 1.0 on 10 of 10 samples, against 40-43 for the guest's own inflate;
with the compressed input on a pipe the host path is not taken and `r` is 31.3-33.4. The deployed
Worker cannot use the path until `InflateRaw._handle.writeSync` is probed on Free.

A guest's executable image is read in 64 KiB pieces when first touched instead of whole at load. A
file changed in place reads its new bytes into the pieces not yet made; truncation makes an access to a
piece past the end `SIGBUS`. Pages held in a machine of 800 pages on the 32-slot kernel (3 runs per
arm, ranges not overlapping): a coreutils tool 589-599 against 382-384 (-35%), a lone `bash` 1,020-1,030
against 976-980 (-4.5%) and `bash` with eight fork children 6,600-6,638 against 6,219-6,237 (-6.0%),
since a fork child holds its parent's pieces. Coreutils' suite at 800 pages passes 331 of 516 with the
lazy fill against 324 for the same kernel with the eager one and 302 for the earlier kernel, with 15
`invoked oom-killer` lines against 29 and 56 (one run per arm at a Mac load of 5 to 13, so a 7-test
gap is inside what one run per arm can call). At the shipped piece size a bash makes 19 of its 22
pieces; 4 KiB pieces would hold 163 pages of bash's 338.

Image mappings now use 16 KiB pieces and every other mapping 64 KiB (`bits` per mapping). Against a
64 KiB control on the same kernel (3 runs per arm, ranges not overlapping) a lone `bash` holds 897.3
pages against 973.7 (-7.8%), a coreutils tool 278.3 against 388.7 (-28.4%) and `bash` with eight
children 5,567.7 against 6,189.0 (-10.0%); coreutils' pass count does not move (326.3 against 327.7
over three runs, in-arm spreads 9 and 12). A private file mapping is read the same way, on first
touch, so a write to the file reaches the pages not yet read and a page past a cut is `SIGBUS`, as
Linux's `MAP_PRIVATE` behaves. Read-only pieces can also be the file's own pages, shared between
processes until a write copies one (`KB_SHARE`): two processes mapping one file in a machine get the
same kernel region, a lone `bash` holds 721.3 pages and a fork sends 63-80% fewer bytes, but each
fork child maps those pieces again and a `$(true)` loop forks 4.4% slower (4.596 against 4.402 ms per
fork; 57.7 us natively), so the shipped build keeps it off. A fork child starts with no decoded
blocks and decodes 5,423 again for that loop (1.13 ms natively).

An interpreter block guards what it assumed with one epoch compare instead of a check per access:
the mapping generation, the code generation and the signal state. Assumption checks per 1,000 guest
instructions fall from 309 / 510 / 588 / 478 / 122 / 413 to 73 / 88 / 101 / 51 / 15 / 62 on factor,
gzip, bzip2, sqlite, sha256 and bash (76-89% fewer; the load and store range compare stays). Native
time with epochs is -3.2% (bash) to +1.4% (sha256, outside its spread) of without; the V8
timing is below. Fourteen tests equal native Linux on both arches and each of six
deliberate breakages of an epoch is caught by one of them. Under V8, `-DKB_EPOCH=1` against 0 (3
link orders, 6 workloads, all 18 cells exact) has a geomean of 0.9924 against a mean spread of
1.8%: 2.5% on factor, 1.6% on bash, 0.1-1.0% on sqlite and bzip2, nothing on sha256 or gzip, inside
the build-noise floor of 0.9892-1.0283, so the default stays 0. A lifted region built with
`--epochs` reads the epoch once at entry and tests it at back edges: gzip's function region goes
from 325.8 to 57.8 checks per 1,000 guest instructions, exact in every arm (183 of 183 function
checks), not timed.

Lifted regions carry state in wasm locals only where it is exact. Registers moved through helpers
fall 44% on factor, 41% on sqlite, 22% on bash and 10% on bzip2 in words per 1,000 guest
instructions, and stack slots kept in locals, written through to guest memory, remove 46% of
sha256's loads and 30% of gzip's; neither moves V8 time against the plain form (geomean 1.0029 and
1.0101). One gzip function and its two hot callees, lifted as a closed region, run 88.0% of the
guest's instructions at `r` 11.66-12.43 on x86 and 18.67-21.38 under V8, against 70.60 and 102.14
interpreted; two thirds of the V8 figure is the 12% still interpreted. All forms equal the
interpreter's output, and no shipped build holds a lifted region.

Regions can call each other without leaving lifted code: gzip's 1,996,332 calls between three regions
become 266 region entries, against 3,992,843 through the interpreter, and the output is exact. A
callee called out of line runs within 2.6% of one merged region under V8 (`r` 19.26 against 18.77,
12% under the interpreter-between arm's 21.90) and 5.2% slower on x86-64 (12.44 against 11.82); a
callee inlined at every call site is 31-33% slower than merged under V8, because its function
bodies are 322-335 KB. bzip2 lifts 40.4% of its instructions, capped by which functions the recipe
picks. A product build of one form is smaller and faster than a build of three: gzip +161,856 B
against +408,732 B over the interpreter alone, sha256 +370,919 B against +654,554 B (65 and 26 bytes
of wasm per IR operation), and under V8 the one-form builds ran 7.1-7.5% faster (cause not
isolated). sha256's function region runs at `r` 5.27-5.34 (form 2) and 6.58-6.67 (form 0) under V8
against 346.93-351.68 interpreted, and 1.74 and 3.18 on x86-64. gzip's whole-program arm made
2,589,447 region entries because the 99% cut by IR operations leaves 14 short hot blocks out; the
99.9% cut gives 16,028 entries and 99.8% lifted, exact. curl's profile is flat (the top function is
5.84% of operations), and its whole-program region does not compile in 10 minutes. A region ran
stale lifted code after the guest changed code and moved the code generation; the guard is now
looked at on a region's direct edges. Windows from interval analysis (4,080 B windows over 4.5-7.2%
of the base-plus-index residue) are exact and move nothing beyond the spread (gzip's windowed share
53.62% to 54.32%, `r` inside 3.1% on x86-64 and 5.3% under V8); a 64 KiB window never resolves from
an unaligned base and costs 17.7% (x86-64) and 20.1% (V8).

Whole-program regions (a cover of 0.999 of the profile, one form per region) lift gzip 99.8% in 16,028
entries and run at `r` 7.60 and 7.58 under V8 (two processes; 3.93 on x86) against 18.46 for function
regions and 99.95 interpreted; bzip2 99.7% in 413,688 entries at 13.86 and 13.91 (8.37 on x86); sqlite
99.86% in 1,001,284 entries at 20.12 and 20.36 over 1,000,000 rows (13.81 on x86); bash 74.0% lifted
in 24 regions (16,321,669 entries) at 77.40 and 79.04 (57.62 on x86), with 72-75% of its V8 time in the
interpreted rest (a model figure). A one-form build equals its three-form twin within spread and is
28-54% smaller. bzip2's top five functions as separate regions lift 93.2% but enter 6.0 million times
and run 1.67 times slower than the whole-program region. bash's single region (3,419 blocks, 71,570 IR
operations) does not compile: -O2 ran past 1,200 s and -O1 reached 22 GB after 17 minutes. Seeding one
entry per source component raised sqlite's claimed share from 57.53% to 100.00% and bash's from
96.06% to 100.00%, and a table jump is now a computed jump (2,600,295 of the 6,205,270 endings once
labelled returns).

Where the excess over the binary sits was split by arms on paisley-park (core 19, 9 rounds a cell on
x86, 7 per V8 process, every output equal to the binary's). As built, gzip, sqlite, sha256 and bash run
at 3.96, 13.67, 2.00 and 57.19 times the binary on x86. Mapping every guest access to a plain host
access (a native diagnostic: a host mapping at the guest's own addresses, not a wasm layout) gives
1.65, 6.84, 1.97 and 50.64, which removes 78.2%, 54.1%, 2.8% (inside the spread) and 11.5% of the
excess; with live flags and form 2 added the four end at 1.58, 7.36, 1.44 and 51.61, so none reaches
1.15 and the arms interact (sqlite's combined arm is slower than the plain-access arm alone). Live
flags alone drop writes only on sha256 (66 of 324, `r` 2.00 to 1.74), because every access can fault
and keeps all five flags live elsewhere. Per 1,000 guest instructions on gzip the accesses fall from
363.1 to 132.2, accesses checked one by one from 172.7 to 0, window resolves from 42.2 to 9.4 and
generation compares from 214.9 to 9.4, while block moves (195.7) and polls (65.4) remain. Under V8 the
plain-access floor holds 62.4% (gzip), 42.9% (sqlite), 18.5% (sha256) and 10.1% (bash) of the as-built
excess and the lowest `r` any arm reaches is 3.45 (gzip). The rest is V8's code for the same C: the
plain-access arm is 1.33 to 3.16 times slower than its x86 twin, V8's bounds check and tier-up hold at
most 17% of the gap in any arm, and bash's remainder is its 74% unlifted time. These arms are
measurement floors, not shippable forms. The shippable counterparts, two-piece windows and loop guards
(a loop's envelope validated at entry and revalidated after calls, syscalls, yields, handlers and
mapping changes, with an exact side exit), are exact (264 of 264 function runs, 39 of 39
whole-region runs). Only gzip moves, and only with both: x86 3.95 to 3.77 and V8 7.52 to 6.90 (6.0%
and 9.5% of the excess, faster in 8 of 9 and 9 of 9 rounds); two-piece windows alone are 14.9% (x86)
and 10.8% (V8) of the excess slower and loop guards alone are inside the same-C control's noise.

Three changes cut dispatch. Block fusion decodes through direct jumps into one block; each block
links the two successors it last saw, so most transitions skip the block hash; and a block run 64
times is decoded again as a trace through the hot side (90% of at least 16 runs) of each branch, the
cold side a side exit. Executable memory that is unmapped or re-protected makes decoded blocks stale,
which the block cache had never checked before (code replaced at one address ran the old code). A
fault inside a trace reports the `rip` of the faulting instruction, with every register as it stood.

Link order alone moves a Katybug build by 1-4%, as much as some of the differences measured here, so
`experiments/trace-length/scripts/sweep.sh` links every build in three source orders and reports the
mean. Trace lengths share one build through `KATYBUG_SEGMENTS=n`. CPU seconds on a Ryzen 9 9900X,
one pinned core, x86-64 guests:

| arm | sqlite blocks | sqlite time | bash blocks | bash time |
| --- | --- | --- | --- | --- |
| no fusion, no links | 96.7 M | 5.68 s | 295.8 M | 18.10 s |
| links | 96.7 M | 5.37 s | 295.8 M | 16.97 s |
| fusion and links | 76.5 M | 5.20 s | 239.7 M | 16.14 s |
| traces of up to 2 blocks | 49.7 M | 5.41 s | 155.2 M | 16.83 s |
| traces of up to 8 blocks | 26.7 M | 5.23 s | 104.5 M | 16.61 s |
| traces of up to 32 blocks | 24.1 M | 5.05 s | 100.7 M | 16.39 s |

Over eight programs (sqlite, bash, awk and sort on both architectures), links save 1.4-6.8% and
fusion 3.3-5.6%. Traces cut blocks dispatched by a further 54-70%, and within the traced build time
falls with trace length and stops falling at 16 to 32 blocks, so 32 is the default. Against the
untraced build the result depends on the program: from 5.3% faster (AArch64 sort) to 2.2% slower
(x86-64 awk), 0.5% faster on average. On an Apple M-series host traces are 3.1% faster on average
and sqlite 7-8% faster. The traced build pays for its branch profile, which short traces do not win
back. Traces hold 19-80% more decoded ops.

A return costs one block dispatch and one block-cache lookup, and returns are 51-82% of the lookups
(201-351 per 1,000 blocks) in bash, sqlite, awk and sort on both arches. Priced at the crossing
table's lookup and chained dispatch (an Apple M2 Pro's, not the timing host's), a per-return inline
cache could save at most 0.62% of those runs' time (0.86% if every return hit; the cache's hit
rate is 69-90%) and a trace through a return at most 1.60% (1.79% at 14 ns), under a 2% bar in all
12 workload-by-arch cells; neither was built.

The syscall census inside a machine (`MachineOptions.countSyscalls`) puts the kernel at 17.7-33.0%
of the sampled CPU of four workloads, and process start in host JavaScript (instantiating the
module) at 33-54% of the busy samples of the three that are not Katybug. No file shape clears 3%
(open-read-close 0.13%, statx 0.12% in the configure-shaped run); the spawn calls are 14.3% of
that run and Katybug's mmap and munmap 12.1% of its userland run. Katybug sweeps `fcntl` over 1,024
descriptors on every guest fork, 48.7% of that run's syscalls at 27 ns each in the kernel.

Dispatch count does not predict time. Going from 2- to 32-block traces removes 25.6 M dispatches
and 8.8 M ops from sqlite and saves 0.36 s, 14 ns per dispatch removed, while links remove 83.7 M
block-cache lookups for 0.31 s, 3.7 ns each. The best fit of time to ops, blocks, lookups and side
exits predicts every arm within 4.2%, but only by giving blocks and side exits negative costs: the
arms differ too little for crossing costs to be read from them. Each op's own work is most of the
time: 3.2-3.8 ns an op.

So each crossing was priced alone, on a guest that varies one kind at a time, and the table was
frozen before it predicted anything. On an Apple M2 Pro (unpinned, so spread stands in for
pinning), a chained block dispatch costs 9.29 ns on an x86-64 guest and 5.26 on an AArch64 one, a
trace build's 10.54 and 5.80, a mapping slow path 7.58 and 4.42 (0.51 and 0.46 per extra mapping),
a trace side exit net of its lookup 4.61 and 10.99, and a block-cache lookup zero within error.
Predicting the four programs above from that table, with one per-op cost taken from each program's
base arm and nothing fitted, misses the 5% bound in 13 of 32 x86-64 cells (worst 11.0%, `sort` at
8-block traces) and 7 of 32 AArch64 cells (worst 6.6%); only the fusion build holds on both. Two
terms are wrong. The lookup priced at nothing saves 1.8-4.3 ns in the real programs, which hold
19,000-98,000 blocks where the microbenchmark held a handful. The trace build's block dispatch is
13.5-23.8 ns implied against 10.54 tabled, plausibly because a trace block runs 2.5-3.5 times the
ops of a chained one (not tested). The exit cost that would close the gap is 50-790 ns and changes
with the arm, so it is not a constant. The same table prices a JS call into wasm at 1.59 ns, a
wasm-to-JS import at 3.54, a wasm to JS to wasm thunk at 7.21, a burrow guest calling a host import
at 108 ns, native to burrow at 125 ns, and an awaited Durable Object to Durable Object call on
local workerd at about 300 us.

A guarded return-address stack does not pay. A decoder notes each block's calls; entering a block
pushes their return addresses onto a 64-entry stack, and a block that ends in a return compares the
popped address with the guest's `pc` and takes the block cached at that call site instead of doing
the hash lookup. A mismatch (a `longjmp`, a redirected return slot, a signal frame) searches down
the stack and then falls back to the lookup, so a return to a changed address runs what the
register says. The tests overwrite a return slot 100 times and unwind ten frames with `longjmp` 50
times, and every corpus and transcript is equal with the stack on and off. It removes 30-80% of
block-cache lookups (a bash loop of function calls: 15.3 M to 4.9 M) and moves time inside noise:
over 12 workload and architecture cells and 324 samples, on against off is -0.3 to +0.9% with a
same-setting control of -0.8 to +0.6% and link-order spread of 0.0-4.2%. Deep recursion does no
better: `fib(43)` is 2.6% slower on x86-64 and 2.0% on AArch64 although the stack removes 1.40
billion of its return lookups, and a parser about 90 frames deep moves -0.6% and +0.2%. A block
costs about 170 ns in bash, a lookup is a small part of it, and the pushes cost about what the
lookups saved. The stack was removed from Katybug after these measurements; `returns.c` stays as a
test of the interpreter's own returns, and `experiments/call-return/` keeps the rig.

Deferred flags do not pay consistently. Four settings were measured: computing every flag
(`KATYBUG_PLAN=0`), dropping the flag writes nothing reads, recording flags as an expression, and
evaluating the branch straight from the record (the default). On the Ryzen all four are within 2.4%
of each other and the default is fastest on seven of eight programs; on the Apple host dropping dead
writes alone is fastest on five of six, and the spread reaches 8.5%. Flags stay exact in signal
frames under every setting.

Neither native host is the deployed one, so both defaults were measured again with Katybug as a
guest of the wasm kernel under node 26.10 (V8): 10 arms on sqlite, bash, awk and `sort` for both
architectures, three link orders, four rounds, one output across all arms of a workload. Against
the shipped settings (fused flags, 32-block traces), geometric mean over the four workloads for
x86-64 and AArch64: no traces +4.0% and +6.0%; traces of 1 block +4.2% and +6.0%, 4 blocks +2.6%
and +2.8%, 8 blocks +1.1% and +1.0%, 16 blocks +0.1% and +0.1%, 64 blocks -0.2% and -0.1%; flags
dead-only +6.6% and +2.4%, as an expression +4.2% and +1.1%, every flag computed +1.7% and -0.9%
(the AArch64 figure is one `sort` row at 15% link-order spread). The shipped arm's link-order spread
is 0.2-2.2%, so a difference under about 2% is inside it. Traces gain more under V8 than on either
native host, the Apple host's dead-only optimum does not carry over, and computing every flag costs
only 1.7% on x86-64, which caps what carrying flags across trace boundaries could recover. Both
defaults stay.

With `KATYBUG_CACHE=<dir>`, a process writes its decoded blocks, with their profile and trace
shape, to a file named by the hash of its ELF, and the next process of that ELF takes them instead of
decoding (`persist.c`). A file is used only when Katybug's own executable, the IR's layout and the
plan settings match the ones that wrote it, and a block only while the guest bytes it was decoded
from hash the same. sqlite decodes 4,754 blocks on its first run and 104 on its second.

Hashing a block's guest bytes when it is decoded, and saving every block with that hash (persisted
records are version 3), is correct and tested and wins nothing on gzip, bzip2, sqlite or bash: warm
decodes are 20 with either code, and a warm gzip start is 4.26 ms against 4.27 ms (cold 2.46 against
2.44; 112 of 112 samples on paisley-park, none noisy). One module table attaches gzip, bzip2, sqlite
and bash with the same lifted share and entries as their single builds, natively and under V8; it adds
2,121,549 bytes for the four (1,670 under the sum of the singles), shares no pc between ELFs, and a
test of the pc check at attach fails before the fix and passes after. A start with the cache on costs
more than one with it off: warm is 1.41-2.41 times cold for every workload (+1.8 ms gzip, +3.5 ms with
the one-table module, +3.15 ms bzip2, +2.03 ms sqlite, +2.49 ms bash, one-line inputs). The load hashes
the ELF and Katybug's own executable a byte at a time, about 2 ms a process; the one-table module's
extra 1.66 ms over a 1.76 MB larger executable is 0.94 ns a byte (inferred to be that hash, not
isolated). The warm lifted share of a promoted ELF also drifts down on the default plan (gzip
whole-program 99.8%, 98.4%, 96.6% on runs 1 to 3); the mechanism is not found.

Lifting every function of bash [10] (335 regions, 3,425 blocks, 71,756 IR operations, 99.1% of the
dynamic work) takes 59.89 s of clang at 766 MiB and adds 5.75 MB to the module. Every sample's md5
equals the binary's. Under V8 (two processes, 7 rounds, paisley-park) `r` is 33.49 and 33.97 (2,445
and 2,480 ms) against 80.33 and 80.56 for the 24-function arm, and 19.05 on x86-64 (1,391 ms) against
60.55; the binary runs in 73 ms (75-76 under V8) and the spread of the paired ratios is 1.2-3.2%.
Region entries did not fall (16.49 million to 15.69 million) and the lifted part's cost per unit of
work stayed at about 32 times the binary's under V8 (17.6 on x86-64). An entry costs 12.5 ns under V8
and 5.4 ns on x86-64 in a small guest, so removing every entry would take 196 ms of the 2,445 (8.0%,
`r` from 33.5 to 30.8) and 85 ms of 1,391 on x86-64: a bound from another guest, not a measurement
of bash. The lifted code's own cost holds the rest.

The lifter has a second route that writes WebAssembly assembly instead of C. `emit.ts` takes the
same region description as the C route (which now comes out of one shared module, 18 of 18 region sets
byte-identical), and LLVM's assembler [16] makes an object from it, so a region set links in about 1.3 s
(0.03 s to assemble, 0.31 s to link, 0.75 s to instrument) with no run-time compile. It emits gzip's
82 blocks whole and the result is exact in a machine: the md5 equals the binary's and the transcript
the interpreter's, and the 13 whole-function guests, 41 single-function sets and the region guards
pass (73 of 73 cases after the last change to the emitter); each mutant of the emitter fails the guest
that carries it. A curl-scale region (508 blocks) emits in 0.34 s and links in about 3 s, against 245 s
for `clang -O2` of a different dump. The module is 10-11% smaller on gzip (523,381 bytes against
589,689) and 2.3% larger on sha256. Timed under V8 (two processes, 8 kept samples a cell, none noisy)
the emitted route is slower than the clang route on every pair that has both: 1.13-1.20x on gzip's
function set, 1.33-1.38x on its whole-program set (`r` 9.62-9.88 against 7.10-7.26), 1.10-1.11x on a
direct-call set and 1.74-1.85x on sha256, while it executes 0.57 times as many instructions. The gzip
arms were emitted before a fix to the loop-entry selector and not timed again. Computing a flag only
where something reads it (recipes rebuilt at a fault or an exit) cuts the emitted arm's time 21.1-24.4%
on sha256 (536 ms against 709 and 679) and 4.4-8.3% on gzip (1,379 and 1,406 ms against 1,504 and
1,471; one process's ranges overlap), exact against native on every case and five mutants; the emitted
gzip arm still runs at `r` 23.7 and 24.5 against 18.4-18.6 for the clang route, because 54% of gzip's
flag operations stay eager where the next block reads flags only through an access that can fault. A
rights check that looked exact had never run the emitted regions; fixing it exposed a loop that never
cleared its entry selector and hung its guest.

Every mapping carries its rights, and a store to a page that holds decoded code makes its blocks
stale. A fetch from a non-executable page, a write to a read-only page and an access the mapping does
not allow report `SIGSEGV` with the right `si_code`; each has a guest and a mutant (555 checks, 11 of 11
mutants caught). The interpreter with the edits is inside the larger spread in 7 of 9 cells and
outside it in two (gzip natively +3.4%, where the unedited tree also moves +3.7% with link order; sqlite
under V8 +2.3% in one process and +0.6% in the other, unexplained). A data store to a page that is
writable and executable takes a slow path and costs +18.5% (1,674 to 1,983 ms for 20,000,000 stores).
Lifted windows resolve with the rights their accesses need, and a region is never attached to a block
on a writable and executable page (12 of 12 rows of the region guards agree; two of three mutants are
caught, the third, a write window not refused on such a page, by no guest).

Checks that cannot be removed can be made cheaper. A one-block mapping up to 1 MiB is a flat table the
lifted code compares against, and a region revalidates its bounds from an epoch instead of per access.
On gzip's whole-program arm under V8 (two processes of 7 rounds, quiet 0.00-0.13, none noisy) the flat
table with epochs runs in 350 and 353 ms, against 392 and 390 for the flat backing without the table,
389 and 390 for the epoch form on the ordinary backing, and 412 and 413 for the baseline form. `r`
falls from 7.09 and 7.10 to 6.03 and 6.07, 29.7% and 29.6% of the gap between the baseline form and
the plain-access floor; the flat backing alone is a tie (3 and 0 ms), and 99.06% of gzip's 85.26
million checked accesses take the table. `x86-flat.c` passes natively, in the interpreter and in the
lifted route, and each of three mutants fails one named case. Memory of whole one-block mappings
outside gzip, and the function-region, sqlite and sha256 arms, are not measured; 70% of the gap to the
floor remains.

Where the emitted route loses was attributed on today's runtime and fresh dumps (gzip 99.85% lifted,
bash 99.14% with 15.8 million entries). `perf` samples V8's optimized code under node v26.10.0 with
named region functions [13], joined to V8's position table and a category map of each operation;
`d8` 14.6.202.34 was tried and its debug entries are no finer than the position table. The region
functions hold 77.7% of the samples of the emitted gzip arm, 72.7% of the clang route's, 70.7% of the
emitted bash arm and 66.5% of the clang route's, about 433, 296, 2,132 and 1,733 ms (shares times a
timed median, not per-category timings); the rest is the interpreter and the runtime the regions
call. Frame traffic (spill stores and loads) is 28% to 31% of region samples in every arm and the
emitter's share is no larger than the clang route's (25.5% against 27.0% of the hottest function's
samples on gzip, 24.6% against 29.1% on bash). Under `perf stat` (7 of 7 samples a cell, none noisy)
the emitted arm runs 1.255 times the instructions and 1.339 times the cycles of the clang route on
gzip (IPC 5.53 against 5.89), and 1.068 times and 1.158 times on bash (IPC 2.91 against 3.15, L1d
misses 1.54 times). On x86-64 the clang bash arm runs 20.5 times the native binary's instructions at
the same IPC (3.33 against 3.32), and 51.2% of its samples are the dispatch rows. The category rows
are bounds: two readings of a stretch of operations differ by tens of points on guards, dispatch and
guest, and 6.8% to 10.0% of bash samples stay unattributed. Passing flag recipes across block edges
(exact: 73 of 73 cases twice, a guest that carries flags over an edge, every mutant caught) takes
0.12% of the instructions and 1.35% of the cycles out of the hottest bash region, a tie against 1.72%
of spread, and 1.95% and 2.6% over every region; each emitted arm still runs 9.8% to 12.7% more
cycles than the clang route with about 50% more L1d misses, and bash's `r` with the transform is
37.2 against 34.2 (two processes, 5 rounds). A window shared across blocks does not apply to bash: the
same base reaches the next block in 2.1% of the windowed accesses (196 of 9,136). The emitted region
has 17.7% fewer static instructions than the clang one and runs more cycles.

### Related Systems

Four public projects translate or run foreign code in a browser or a Worker. gmux borrowed no code from
them. The facts below were read on 10-16 as a model's extraction of each named file or page (not the
full text) and are given with that label; a number that came only from a source nobody could read is
left out.

- v86 [21] emulates 32-bit x86 and translates machine code to wasm at run time. A generated module loads
  the eight x86 registers into wasm locals and stores them back at its end, and locals do not live
  across modules. It keeps the previous result in a local for 32-bit operations only and otherwise in
  memory beside a `flags_changed` word, replaces a compare and its consumer by one wasm compare,
  bounds a module at 3 pages and starts translating a page after 200,000 runs because very large wasm
  functions and wide `br_table`s made V8 use too much memory, and tracks writes to pages that hold
  translated code. It compiles wasm at run time, which a Free Worker refuses at request time, and has no
  x86-64, so only the patterns used at emission time carry over to Katybug's emitter. A second read on
  Oct. 29 took `jit.rs`, `codegen.rs`, `control_flow.rs` and `how-it-works.md` whole at commit
  cc37f35 and confirmed the 3-page bound and the 200,000-run threshold; it also found a bound of 250
  extra blocks for duplicating a multi-entry loop once per entry, which gmux's emitter does not do (it
  uses an entry switch, which one of gzip's 82 blocks goes through). v86's last-result local is
  32-bit only; the emitter keeps recipe operands at every width, and its typed 32-bit operations timed
  the same as wide ones. No v86 code was copied.
- elfconv [22] lifts static AArch64 executables through Remill to LLVM IR and then to wasm. Its README
  compares the output with wasm built from the same source: 82%, 78% and 96% of source-wasm speed for
  Sieve, LINPACK and MNIST under Emscripten, and 60%, 56% and 96% under WASI. The baseline is
  source-built wasm, not native, so none of it compares with `r` here. Its other figures (a 6.4x to
  9.07x gain from a flat arena and about 1.7x from register promotion) come from posts that returned
  HTTP 403 and are not used.
- NanoVM [23] runs a RISC-V Linux ELF interpreter beside the host's Node.js. A router sends a command to
  the host or the VM by pins and registered delegates, and its automatic mode falls back only on an
  error named `ERR_NODE_HOST_UNSUPPORTED`; its zlib service uses the host's zlib as the fast default
  and a wasm backend where byte-exact framing matters, a split gmux's decompression makes for the same
  reason. It is
  dual-licensed (AGPL-3.0 or a commercial licence), so only its contract shapes are usable.
- WebVM [24] serves an ext2 root through a stack of an HTTP byte device (blocks fetched on demand), an
  IndexedDB cache and an overlay that takes the writes; its engine is loaded from a CDN and its JIT is
  not public, so no figure of it is cited here.

---

## Platform Constraints

### Durable Object Memory

Measured on Free with a single keep-alive client at one request per second. An object that crosses the
limit returns its response normally and is replaced before the next one.

| holding | result |
| --- | --- |
| one unshared `Memory`, `initial` 128 MiB | allocated |
| one unshared `Memory`, `initial` 136 MiB or more | `RangeError: WebAssembly.Memory(): could not allocate memory` |
| 8 MiB memories, retained | reset right after 200 MiB (6 of 6 ramps) |
| one shared memory grown 8 MiB at a time | reset right after 193 MiB (5 of 5); 185 survives |
| vmlinux instances | 80 reset, 70 kept |
| vmlinux instances beside 97 MiB of linear memory | 45 reset, 40 kept |
| BusyBox instances | 100 reset, 90 kept |
| grow ramp after parking N stacks of 1,025 frames | N = 0, 1k, 2k: 193 MiB; 4k: HTTP 500 at 185; 6k, 8k: 113 |
| grow ramp after 20,000 stacks | 16 frames: 177 MiB; 256 frames: 73 MiB |

Parked tasks have a separate knee. With 16 frames each, 48,000 tasks parked and drained in 1.51 s of
CPU; 64,000 stopped progressing after 2.06 s and were cancelled at 120 s wall; 80,000 and 100,000
ended in an exception at ~64 s wall. That knee is narrowed, not attributed.

**An evicted machine's memory stays charged to its isolate.** An evicted object's next instance lands
in the same isolate every time, and a 2400-page boot there was reset 12 of 12 times, whether the
machine was aborted 0, 5 or 30 s earlier or idle-evicted 75 s earlier. A restore therefore reuses its
predecessor's memory: a module-scope pool keyed by object id holds a `WeakRef` to each machine's
memory, and `Machine` takes it when it is no larger than the machine's start size. Every restore
qualifies, since a snapshot is full size, and no boot does. A 1600-page (100 MiB) machine
checkpointed, aborted and restored exact 6 of 6 with the pool and 0 of 6 without, where the restored
machine was reset once it ran (`experiments/evicted-memory`).

**A booted object can be replaced silently between two requests.** After the first-placement burn,
a booted machine answered its next request from a new instance in another isolate, unbooted, with no
exception in the tail: 3 of 24 probe cases and 2 of 32 Lua files in one deployed run. A resident
machine survives only through its checkpoint, and the deployed rigs compare each response's instance
against the boot's and rerun a case the platform replaced.

### First Placement

A new object whose CPU passes ~1 s is replaced after that event: new instance, memory and sockets
gone. 50 fresh objects at 05:12 EDT, CPU per object from `wrangler tail`:

| CPU of the burn | kept | replaced |
| --- | --- | --- |
| 301-758 ms | 20 | 1 (686 ms, the one outlier) |
| 782-980 ms | 13 | 0 |
| 1,017-1,611 ms | 0 | 16 |

The same threshold held in the first run at ~01:40 EDT (965 ms kept, 1,019 ms replaced). After that
first replacement the object ran 5 s and ~10 s events without another.

The threshold counts CPU across events, not within one. Five fresh objects each ran three burns of
589-723 ms: every one kept its instance after the first and was replaced after the second, at ~1.3 s
in total (`experiments/event-quanta/scripts/cumulative.ts`). Keeping the first event short
therefore does not avoid the replacement; every object meets it once.

The site spends it before a machine exists (`src/worker/placement.ts`). A fresh object's first
request burns ~1.5 s of CPU, records which instance did so, and answers 503; the terminal retries.
The next request arrives on the replacement instance, which sees that another instance did the
burning and marks the object placed. Six fresh objects on Free went prime, then placed on the next
request, then kept their instance through a 1.5 s burn (`placed.ts`; priming cost 1,459-1,819 ms).
A large program's startup can then pass a second of CPU without taking the machine with it.

A host that never replaces objects (workerd under `wrangler dev`, which the Docker image runs) keeps
the priming instance. The object is marked placed once one instance has survived three burns, about
4.5 s of CPU, four times the ~1 s after which Cloudflare replaces. Before that bound every request on such a host
burned 1.5 s and answered 503, so the image could never claim a machine.

### CPU per Event

The per-event kill sits between 25 and 35 s: ~25 s completed and ~35 s failed with `1101`, consistent
with the documented 30 s. Residency after the event depends on what holds the object:

| holder | 5 s | 10 s | 15 s | 60 s | 5 min | 30 min |
| --- | --- | --- | --- | --- | --- | --- |
| standard WebSocket (`accept`) | | kept | | kept | kept | kept |
| hibernation-API WebSocket | kept | | lost | lost | lost | |
| alarm, no connection | kept | | lost | lost | | |

With no connection, an object idle for 35 s was evicted every time (18 of 18).

### Subrequests

`fetch()`, `connect()` and `ASSETS.fetch()` share one cap of **50 per event** on Free. The 51st fails
with `Too many subrequests by single Worker invocation`, and the next event starts at zero again. An
asset fetch from a Durable Object is not under the 1,000-request internal limit. 50 sockets held open
at once worked.

### Publication

An asset-only deploy, run while machines were live:

| machine state at deploy | result |
| --- | --- |
| resident, parked tasks, warm and control sockets open | both sockets closed with 1006 ~7-12 s into the deploy; parked tasks lost (2 of 2) |
| resident, control socket only, 2 s after closing the warm one | control socket closed with 1006 (1 of 1) |
| evicted (control socket only, idle 60 s) | control socket kept; next message woke the new version with storage intact (2 of 2) |

Publishing therefore restarts every resident machine. The publisher quiesces first.

### Networking

`connect()` to Cloudflare addresses fails with `proxy request failed, cannot connect to the specified
address` (tried: example.com and cloudflare.com). To www.google.com, raw TCP on port 80 and
`secureTransport: "on"` on 443 both returned `HTTP/1.1 200 OK` in 90-172 ms. A real SMTP STARTTLS
exchange with smtp.gmail.com:587 read the banner, saw `STARTTLS` in EHLO, got `220 2.0.0 Ready to start
TLS`, upgraded with `startTls()`, and answered EHLO over TLS, in 133-206 ms. DNS over HTTPS through
`fetch()` returned 200 with A records.

### Codegen

| check, deployed on Free | result |
| --- | --- |
| `new WebAssembly.Module(bytes)` at module scope, 13.4 MB | compiles; startup 32 ms against 2 ms without |
| the same call at request time | `Wasm code generation disallowed by embedder` |
| a loop compiled at startup against the bundled import, n=6 | 332-382 ms against 343-525 ms, same result |

Module scope cannot do I/O, so the bytes must be in the deployment already; Static Assets arrive only
through an asynchronous fetch.

### WebAssembly Features

`experiments/wasm-features` compiles one module per feature at startup on Free, each in its own
`try`, so a feature the runtime lacked would fail alone. All of them compile: tail calls, branch
hints (the `metadata.code.branch_hint` section), memory64, multiple memories, relaxed SIMD and typed
function references; JSPI is present. The platform does not say which V8 it runs:
`process.versions.v8` is empty and the Node version it reports (22.19.0) is emulated.

Each feature's kernel ran against its plain form, deployed (CPU per request from `wrangler tail`, the
difference between two sizes, 13 rounds with the first dropped, medians) and under Node on a Ryzen 9
9900X core, with V8's optimizing tier and with Liftoff only. A JavaScript loop with no wasm gives
the host's speed:

| kernel, ns an op | Free | Zen 5, optimized | Zen 5, Liftoff only |
| --- | --- | --- | --- |
| JavaScript loop (no wasm) | 2.08 | 0.28 | |
| dispatch: handlers tail-call the next | 4.46 | 0.77 | 4.21 |
| dispatch: a loop over `call_indirect` | 4.92 | 0.59 | 5.35 |
| dispatch: a loop over `br_table` | 3.00 | 0.42 | 1.23 |
| hot loop, no hints | 1.39 | 0.23 | 0.55 |
| hot loop, hinted as it runs | 0.91 | 0.21 | 0.55 |
| hot loop, hinted backwards | 2.01 | 0.26 | 0.55 |
| scattered loads, wasm32 | 2.27 | 0.31 | 0.61 |
| scattered loads, memory64 | 2.08 | 0.32 | 0.64 |
| loads and page counters, one memory | 2.79 | 0.44 | 0.82 |
| loads and page counters, two memories | 3.84 | 0.43 | 0.87 |
| dot product, `mul` then `add` | 3.26 | 1.11 | 2.81 |
| dot product, relaxed `madd` | 3.41 | 1.29 | 2.99 |
| dispatch, `call_indirect` | 4.81 | 0.59 | 5.34 |
| dispatch, `call_ref` | 5.09 | 0.66 | 6.02 |

The Free host runs JavaScript 7.4 times slower than the Zen 5 core, and the wasm kernels track the
optimized column times about that factor (scattered loads 2.27 against 2.27, `br_table` 3.1 against
3.0), so deployed wasm runs optimized code. Per feature, on Free:

- A `br_table` loop dispatches fastest; threaded tail calls beat a `call_indirect` loop by 9% and run
  49% slower than `br_table`. On an Apple M-series host tail calls were fastest, so the order depends on
  the machine.
- V8 reads branch hints: with `--no-experimental-wasm-branch-hinting` the three hot loops run equal.
  Hints that match the branches ran 34% faster than none on Free and 9% on Zen 5, and the backwards
  hints 45% and 13% slower; on the Apple host the backwards hints were the fastest by 17%. A hint is a
  measured choice per host.
- memory64 costs nothing measurable, with bounds checks on trap handling.
- A second memory for interpreter metadata cost 38% on Free (26% in an earlier run), while it cost
  nothing on Zen 5 and was 12% faster on the Apple host.
- Relaxed `madd` and `call_ref` bought nothing on these kernels.

---

## Measured Costs

### Boot

Kernel boot to the BusyBox prompt: **299-799 ms** of `cpuTime`, median 476 (n=31, 31-175 MiB machines,
`maxcpus=3` except two at 1). Stripping vmlinux's 7,159 exports to the 17 the host uses cut the host's JS heap
from 135 to 35 MiB. Creating one vmlinux instance costs 1.2-1.4 ms of CPU (24-27 ms for 20), a
BusyBox instance ~2.5 ms including its data segments (48-55 ms for 20).

### Suspension

| arm | result |
| --- | --- |
| 4 tasks x 250 syscalls, 16 process frames above each park, n=5 | 1,000 parks and resumes exact, 7-14 ms |
| 0 / 100,000 / 1,000,000 cycles, n=3 each | 2-4 / 130-151 / 1,565-2,514 ms, all exact |
| a wasm3 guest calling a `Suspending` import | 1,000 and 100,000 cycles exact; two interleaved interpreters exact |
| 5,000 and 20,000 tasks parked at once, 1,025 frames | all resumed exact |

burrow's wasm3 [25] suspends through a `Suspending`-wrapped `burrow.host_call` with no change to burrow.

### Checkpoints

64 MiB image: kernel and BusyBox bytes over three quarters, zero pages above, 5% of pages dirty, 2 MB
rows, `cpuTime` per operation:

| strategy | CPU | rows | bytes | restore CPU |
| --- | --- | --- | --- | --- |
| full image | 301 ms | 34 | 64 MiB | 112 ms |
| full image, deflated | 1,671 ms | 34 | 18.5 MB | 220 ms |
| dirty pages, packed | 7 ms | 2 | 2.8 MB | 4 ms |
| dirty pages, packed, deflated | 55 ms | 2 | 0.64 MB | 12 ms |

At 32 MiB the four cost 160, 720, 3 and 30 ms. On random bytes deflate gains nothing and costs more
(64 MiB: 2,238 ms). Deflate runs ~26 ms per MiB. Each checkpoint also deletes the rows it replaces,
so rows written are twice the rows stored. Compressing before packing would cut rows by the compression
ratio, 3.6:1 on this content.

The Asyncify handoff, on a probe of four tasks with 16 frames each: 8 of 8 exact after forced eviction;
~+15% on 100,000 syscall cycles (144-183 ms against 123-145, n=3); checkpoint 1-2 ms and restore 0-2
ms at a 128 KiB image. Whole-machine replay from a syscall log restored 13 of 15; the two losses did
not reproduce in 13 later runs and are unattributed, so replay is not a correctness mechanism yet.

The whole booted kernel, 64 MiB machine, local wall clock under Node:

| case | result | checkpoint | stacks | restore |
| --- | --- | --- | --- | --- |
| `yes \| head -c 100000000 \| sha256sum` in the background, mid-run | 5 of 5 exact; the shell answers after | 18-53 ms | 73 in 17.3 KB | 19-52 ms |
| idle shell at its prompt | 6 of 6 exact | 46-50 ms | 46 in 10.8 KB | ~50 ms |

Asyncify's cost on the same pipeline, n=2-3, arms interleaved:

| kernel | BusyBox | pipeline | boot |
| --- | --- | --- | --- |
| plain | plain | 2,383-2,407 ms | 88-95 ms |
| asyncified | plain | 2,458-2,632 ms | 117-121 ms |
| plain | asyncified | 3,912-3,921 ms | 98-100 ms |
| asyncified | asyncified | 3,889-3,976 ms | 117-133 ms |
| asyncified | asyncified, syscalls only (no fuel unwind) | 3,498-3,762 ms | 121-127 ms |

Asyncify grows vmlinux from 3,055,484 to 5,215,385 bytes and BusyBox from 1,399,087 to 3,304,116.

Deployed on Free, the persistence path works: a 50 MiB machine checkpoints into 27 rows of 2 MB plus
45.6 KB of metadata, `ctx.abort()` forces a new instance, and that instance rewinds all 70 runners.
In local workerd the whole cycle passes: a mid-pipeline checkpoint of 73 stacks into 27 rows,
`ctx.abort()`, a new instance, restore, and the exact checksum with the shell answering. That took one
fix. workerd does not run the continuation of an entry wrapper started by an earlier request, so a
checkpoint that waited for it hung. The unwind itself finishes inside microtasks, so the checkpoint
now completes it after one macrotask and ignores a late continuation.

On Free, after the clock fix, the whole cycle is exact: a 1 GiB foreground pipeline checkpointed
mid-run, aborted and restored, 3 of 3; a 100 MB background job checkpointed mid-run, 2 of 2 (73
runners, 27 rows, 48.9 KB of metadata); an idle shell, 4 of 4. Each restore ran on a new instance and
finished with the exact checksum and the shell answering.

The heap corruption first read as a defect in the asyncified kernel. It was the frozen clock (One Host
Thread, Suspended by JSPI). Attribution arms showed the plain kernel crashing too, and only with a background job.

**Lazy restore.** Translating every guest access through a page table, a flat table in a second
memory with the lookups inlined, costs 2.06-2.66x on the census (lua 2.60, gzip 2.46, bzip2 2.67,
sqlite 2.06, sed 2.63, gawk 2.35); a 1,024-entry TLB was worse, 2.4-5.7x. Translating once per 4 KiB
page ran at 0.98-0.99x of the same loop untranslated (`experiments/mmu/src/micro.wat`). So no code
runs translated, and a restore uses the page owner table instead: it writes the pages no parked
process owns and brings a process's pages in just before one of its tasks runs. The kernel can
reach those pages for another task first: `/proc/<pid>/cmdline`, `environ` and `mem`, and ptrace, go
through `access_remote_vm`, which kernel patch 0021 has ask the host for the range before it copies.
A checkpoint of a lazily restored machine writes every page it still held back, and it zeroes the
page allocator's free pages (patch 0020 hands the host a bitmap of them), whose bytes are dead. With
two parked 6 MB processes in a 127 MiB machine (`experiments/mmu/scripts/lazy-restore.ts`), against
the same run without patches 0020 and 0021:

| | without | with |
| --- | --- | --- |
| stored image, non-zero pages | 73.6 MiB | 26.7 MiB |
| fetched at restore | 61.2 MiB | 14.4 MiB |
| free pages zeroed at checkpoint | 0 | 21,108 |
| parked processes `ps` shows with their command line | 0 of 2 | 2 of 2 |

Each parked process's 6 MB came in when it woke, intact in both runs. The restore itself made 21
reads of the image. For a second after it, with no input, the machine read nothing more; each
sleeper's wake then read its pages in whole owner runs, 21 reads at 607 KB each. Prefetching an
early working set has nothing to win here, since only parked processes' pages are held back and
each comes in at once.

### Dirty Tracking

| arm, deployed | cost |
| --- | --- |
| no barrier; SHA-256 each 64 KiB page at checkpoint | 57 ms per 32 MiB, 126 ms per 64 MiB |
| no barrier; JavaScript compare against a shadow copy | 98 / 187 ms, and twice the memory |
| page-bitmap first-write barrier on every store | 1e8 random stores over 32 MiB: median 3,583 ms against 2,490 plain (n=6), +44% |
| card marking, 512-byte cards, every store | median 3,326 ms, +34% |
| either barrier, 256 KiB working set | inside placement noise (plain 750-1,569 ms, n=5) |

Hashing at the checkpoint costs nothing between checkpoints. A barrier taxes every store of every
workload to save that work. The default is hashing.

### Write-Back Against Per-Quantum Checkpoints

`experiments/write-back/` runs an 800-page machine in 5 s quanta, one job per arm. The per-quantum
arm is what the rigs did before: every image row deleted and the whole memory written again at the
end of each quantum, then restored from those rows. The write-back arm checkpoints at the adaptive
interval, writes changed pages only, and makes every fsync durable. The write-heavy job has the
shell rewrite 16 files of about 40 KB in turn and fsync every 256th write; the CPU-heavy job is
shell arithmetic in one process. On Free, `cpuTime` from `wrangler tail`, rows counted from each
cursor's `rowsWritten`, one deploy per arm:

| job, arm | window | rows per hour | CPU per hour | per quantum | notes |
| --- | --- | --- | --- | --- | --- |
| write, write-back | 245 s, 33 quanta | 44,984 | 3,022 s | 5.6 s | 1,268 fsyncs, 30 checkpoints, 29 replaced instances restored |
| write, per quantum | 3 quanta | 40,320 | | 6.4-8.3 s | then `exceededMemory` and `exceededCpu` |
| CPU, write-back | 182 s, 14 quanta | 969 | 3,434 s | 12.4 s | 3 checkpoints, no losses |
| CPU, per quantum | 2 quanta | 40,320 | | 11.1 s | then a request that never answered |

The per-quantum arm did not survive on Free in any of four attempts: two to four quanta, then the
isolate ran out of memory or an event passed 30 s of CPU. Its rows per hour are its measured 56 rows
a quantum at 12 quanta a minute. CPU per quantum is not comparable across jobs, because a deployed
Worker's clock stands still while code runs, so a CPU-bound quantum outlasts its 5 s wall budget.

The same arms under Node, 24 quanta each with no losses, host time spent checkpointing:

| job | write-back rows per hour | per-quantum rows per hour | write-back checkpoint time | per-quantum checkpoint time |
| --- | --- | --- | --- | --- |
| write | 53,310 (1,767 fsyncs, 10 checkpoint rows) | 38,790 | 15 s an hour | 82 s an hour |
| CPU | 1,140 | 37,980 | 11 s an hour | 47 s an hour |

Checkpoint rows fall 33-130x and checkpoint time 4.5-5.4x. Exact fsync is what the write-heavy job's
rows are made of: one row per fsync of a small file, about 5 a second deployed, so it spends Free's
100,000 daily rows in about 2.2 hours. A per-quantum checkpoint makes no fsync durable at all.

On Free the write-back arm's object was replaced after nearly every event past its fourth, 29
times in 33 quanta, four of them after `exceededMemory`. Each replacement restored from the store,
wrote back the files synced since the checkpoint, and the job continued. The learned loss rate then
held the interval at one checkpoint a quantum.

Durability is exact (`experiments/write-back/scripts/fsync-exact.ts`, the asyncified kernel under
Node). The machine checkpoints; a job writes a 228,894-byte file and fsyncs it twice with a rewrite
between, writes a file it never syncs, runs a program that writes two lines to a file opened
`O_SYNC` and one that stores into a `MAP_SHARED` mapping and calls `msync(MS_SYNC)` (both
hand-written wasm in `programs/`), and writes and closes a file it never syncs. The machine is
dropped. After the restore the fsynced file has the right SHA-256, the `O_SYNC` and msynced files
hold what was written, the unsynced and the closed files are absent, the store never received the
closed file, and a file from before the checkpoint is kept. A second job writes a file, fsyncs and
removes another, and calls `sync`; after a second loss the first is there and the removed one is
not. Each control fails its own check: withholding the synced files from the restore, opening
without `O_SYNC`, or msyncing with `MS_ASYNC`. 20 of 20 runs passed after the first fix below and
8 of 8 after both.

The check found two restore defects, both older than write-back:

| defect | seen | fix | after |
| --- | --- | --- | --- |
| a task the kernel released while it still had a turn in the ready queue was left out of the snapshot, so the cpu that would have switched back to it waited forever (an RCU stall) | 4 of 15 and 4 of 20 fresh-boot restores; 2 of 20 durability runs | the snapshot keeps such a task and the ready queue by index | 0 of 260 restores, 8 of 60 had the state |
| every exited process left its parked JSPI stack, and the program instance on it, retained: V8 keeps a suspended stack as a root | JS heap +5.4 MiB every 3 s under the write job (its fsync applet forks about 15 times a second), flat for the CPU job and idle | a released task's parked stack is unwound, at the release or at its last switch | heap flat at 6-8 MiB |

The second is what reset the first deployed site with `exceededMemory` 43 s into the write job.

### The Terminal Site, Durable

`experiments/write-back/scripts/site-drive.ts` against the shipped site on Free: claim, run the
write job for 40 s on a warm socket, stop it, fsync one marker file and `sync` another, close both
sockets, leave the object to its alarms for 240 s, then reconnect and read the markers.

| phase | measured |
| --- | --- |
| attended job, 40 s | 61,184 writes, 261 file syncs, 1 `sync` walk, 2 checkpoints (16 rows for 342 changed pages, then 10 rows for 168) |
| unattended, 240 s | replaced 4 times, each restored from storage by an alarm; 10 checkpoints, 79 rows |
| whole run | 54 events, 30 of them alarms, 154.6 s CPU; no `exceededMemory` or `exceededCpu` |
| reconnect | both marker files read back |

The job ran again after the first replacement: its last checkpoint predated the stop, and a
process's state is only as durable as the last checkpoint. One alarm event early in the attended
job took 23.0 s of CPU, against the 30 s per-event limit, in this run and the one before.

Two earlier deploys failed. The first reset with `exceededMemory` (the stack retention above). In
the second, an alarm could start a checkpoint while the pump's own checkpoint was still unwinding the
same machine; the object stopped answering after 205 s. `Machine.checkpoint` now refuses a
concurrent or repeated checkpoint, and an alarm does not checkpoint while a pump runs.

### A Machine Started From an Image

`scripts/bootstrap.ts`, which `scripts/build-assets.sh` runs, boots the site's machine under Node,
runs it to its prompt (and, with `--run <line> --until <text>`, through a port's own startup),
checkpoints it, and writes the image into the Static Assets: an index, and a file for each 1 MiB of
memory that holds a nonzero byte (226 of 790 blocks of 64 KiB, 14.1 MiB in 22 files). The index
names the manifest's `image` hash, taken over the asyncified kernel, both BusyBox builds, Katybug
and the initramfs, and a site uses it only when that hash, its command line and its size all match;
otherwise it boots. A machine with nothing stored restores the image lazily, as any restore does, and
takes its own checkpoints from then on.

Every copy of an image starts with the same kernel state, so kernel patch 0023 adds `wasm_restored`,
which the host calls after every restore. It mixes 32 fresh host bytes into the entropy pool and
reseeds the crng at once, since every copy would otherwise draw the same random numbers until the
next scheduled reseed. It also resets the RCU stall and soft-lockup detectors: the host clock runs on
while a machine is stored, and a restore more than the 21 s stall timeout after its checkpoint
printed an RCU stall and a dump of every cpu (none at a 4 s gap, a stall at 36 s and at 597 s under
Node), which hung the site when it happened there. With the hook, restores 35 s, 10 minutes and 2
hours after their checkpoints ran clean.

The shipped bootstrap image with `ifconfig lo 127.0.0.1 up` in `rcS` (the relay needs loopback) still
prints an RCU stall after its prompt on Free: 4 of 4 first starts, against 2 of 2 clean without the
line; locally 2 of 2 on one image (gaps of 15 and 41 minutes) and 10 of 10 clean on six others. The
dump (`t=66945` jiffies, a grace period open at the checkpoint, `rcu_sched` waiting 66,944 jiffies
for a timer) shows an open grace period that `wasm_restored`'s reset does not cover. The cause was a
stale `jiffies` at restore, not the `lo` line: patch 0033 brings `jiffies` up to the clock before the
reset, and a restore gate in the asset build (restore the image after a gap over 21 s and fail on any
console output, 0.1 s) fails 10 of 100 fresh builds on the old kernel and 0 of 100 on the fixed one. A
first start on Free with `lo` up passes 3 of 3. A redeploy of a running machine mid-job is the open
part: `drive.ts survive` never passed on the real build on Free (9 of 9 tries before the final pipeline
run and 4 of 4 in it: the object was not replaced, or was replaced late, and twice the console shows
`Kernel panic - not syncing: Syscall called when in kernel mode`; a kernel without `lo` panics the
same way, and 52 local mid-job restores did not reproduce it). The panic is a checkpoint taken while a
user task is inside `Machine.userInterrupt`, the host-started kernel entry a busy task takes at each
fuel yield: the task's kernel half is parked with the cpu flags in kernel mode, a restore resumes the
user frames and never re-enters that half, and the task's next syscall finds `user_mode` false. A
scratch kernel that printed the flags at the panic showed none of the 29 per-cpu words with the user
bit set. `Machine.checkpoint` now runs the pump on (at most 10,000 steps) until no runner is
interrupting, and refuses with a message the keeper retries otherwise. Without the guard 6 of 20 local
runs panic and with it 0 of 20; 20 of 20 old builds fail the restore gate and 0 of 40 good builds
(60 chained checkpoints, 2.4-6.7 s). `drive.ts survive` at 24,000,000 iterations then passes on Free 3
of 3 (exact counts, one restore each); at 9,000,000 it fails by timing, because a redeploy replaces a
warm-socket object only 262-330 s later (22-50 s with no socket). The final build passed 1 of 3 (one
Mac-side network error, one guest out-of-memory kill after a restore); a post-restore kill that
appears in 7 of 20 local runs on the fixed host and on the control kernel has no cause yet.

On Free, each run against a fresh deployment:

| start | prompt, from connecting | CPU of the start |
| --- | --- | --- |
| boot | 3.2 s | about 380 ms over its first events |
| the shipped image | 1.4-1.6 s | 133 ms in one event |
| a port image: a shell whose 3,000,000-iteration startup ran at build time, parked in `read` | answered 2.2 s after the line was typed | 146 ms to restore, then turns of 2-6 ms |

The same startup run live costs about 74 s of CPU over 32 events. Started from the shipped image, it
was replaced partway by a redeploy after the machine's first checkpoint; the object came back
restored and the loop ended with its exact count. An earlier attempt was reset by the platform
itself ("Durable Object storage operation exceeded timeout") around the first checkpoint after the
image, which writes the image's pages once more (18 MB). CPython 3.8 starts in 14-35 ms of wall time
and 21-62 ms of host CPU in a machine under Node, well under the second at which a staged start
matters.

Not settled: one of five local survival runs of an image-started machine panicked ("Syscall called
when in kernel mode") right after its restore. Four more runs and every run under Node restored
cleanly, including one with the image's chunks delayed as an asset fetch delays them.

### CPU per Event

The durable site's worst event ran 23.0 s of CPU against the 30 s limit (23.3 s in a later run).
Two causes, both found on Free:

| cause | how it was found | fix |
| --- | --- | --- |
| a pump's wall budget never ended: `Date.now()` moves only at some I/O | a probe Durable Object burned 1.2 s of CPU between awaits: a storage sync that wrote caught the clock up 3 of 3 times; `setTimeout(0)`, a microtask and a sync with nothing written never did; `scheduler.wait(0..10)` did only sometimes | `Keeper.turn` caps a pump's steps as well as its wall time |
| a pump started by a warm-socket tick runs outside any awaited handler, and its CPU is charged to whichever event is open | a diagnostic deploy logged each pump's steps with the real time read after a written sync: every pump stayed within its 5 s, while one alarm event carried two pumps and 9.2 s | ticks go on the hibernatable control socket, one awaited pump per event; the warm socket only holds the object resident |

A step is one task's turn. Its cost comes from the real time the previous turn took, read at the
start of the next event, and only from a turn its step cap stopped: a turn the clock stopped may have
slept. It starts at 1 ms and moves by at most a factor of two a turn, within 500 to 12,000 steps;
the turn after a restore gets half. Under Node with the deployed clock modeled (it moves at a timer
by the timer's delay and catches up at a written sync), a shell CPU loop ran each event to the 60 s
cutoff with the wall budget alone, and 5.1 s at most with the step cap; the write job 5.2 s either
way. Deployed with both fixes, 91 events of the same drive peaked at 1.5 s of CPU.

The cap has a ceiling: a turn whose steps get k times dearer within one event runs k times its budget
before the next turn learns the new cost. The clock catches up at most such turns anyway, whenever
the job syncs a file.

It also learned from turns the clock never saw. Events that follow each other can start on the same
frozen `Date.now()`, so a step looked free and the cap doubled every turn to 12,000 steps: a shell
loop's events on Free then ran 18.4, 10.3 and 16.6 s of CPU. A turn with no elapsed time now
teaches nothing.

### Serving a Guest's HTTP

The machine's own listener is reached by a stream relay: each connection is a kernel socket in guest
memory over `lo`, and the host holds two byte queues per stream (patch 0031, four non-suspending
imports). A packet device was priced first, in Node over `lo` with a 6,888,896-byte file (three
boots per setting, Mac load 8.95, so a smoke run): MTU 65536 against 1500 took 14.0 and 14.5 ms
(3.6% slower, inside the spread), with 1.6-3.5x the pump steps and task switches at 1500, and
`wget` made no host call in either; a host TCP endpoint would have needed the handshake,
segmentation, window and per-connection state a checkpoint must carry. An unmodified BusyBox `httpd`
serves. Raw bytes equal native on 6 of 6 requests (1 KiB, 404, HEAD, a range, 6.9 MB, a 22.9 MB CGI
stream), local workerd body hashes equal on 6 of 6, and with four concurrent requests and one aborted
mid-body the others complete exact and the open-stream count returns to 0. On paisley-park (Node,
pinned, load 1.0-1.25) a request costs 0.93 ms of CPU for a 1 KiB file, 1.44-1.81 ms for a CGI
hello and 11.0 ms for 6.9 MB (168-171 of about 590 sends backpressured). Deployed on Free, all six
requests answered with the native hashes: 305 ms for the 1 KiB file, 1,396 ms for 6.9 MB and 4,091
ms for 22.9 MB, a Durable Object turn of 654 and 488 ms of CPU during the two large replies, and
1,542 ms of CPU for the first claim (boot); 2,581 sends and 29,781,118 bytes out. A long reply
first stalled (1.35 MB in 100 s) for two reasons, a pump that ended only on new guest activity and
workerd calling a stream's `pull` later than the specification does; after the fixes 6.9 MB takes
2.2 s locally. A slow reader at 64 KiB/s holds about 1.1 MiB of the machine while stalled and the
guest resets the connection after 80,030 ms with 1.4 MB unsent (the cause is not isolated; the
native control was not run).

The site bounds both ends of a request. Stalled readers of the 6,888,896-byte file at 800 pages
(free memory 35,520 kB at boot and 28,324 with `httpd` and the file) leave, for a static file, 26,276
kB free at 4 streams, 24,276 at 8 and 14,232 at 40; for a CGI reply that forks a shell and `cat`,
21,860 at 4, 15,996 at 8 and 8,092 at 20, where 4 of 24 are reset and at 32 the guest shell cannot
fork. `serve()` therefore answers 503 with `retry-after: 1` beyond 20 open streams (counted and checked
with no await between, released in one place every end reaches), and answers 413 to a declared body
over 256 MiB before the machine wakes and to a chunked body that crosses it (ingest costs 3.5 ms per
MiB on paisley-park, so the memory bound alone would allow 382-390 MiB). A guest that keeps an upload
in RAM wedges near 20 MiB. A sandboxed guest page registers no service worker in Chromium 153,
WebKit 26.6 or Firefox 151. `serve()` runs under vitest through a seam (19 tests). BusyBox `httpd`
serves a static file with 2 `sendfile` calls, one of which moves all 6,888,896 bytes, and on
paisley-park (pinned, 6 runs of 100 rounds) the `wasm_net_send` crossings and their copies take
16.1-17.2% of a 6.9 MB request's CPU, mostly the copy of the bytes.

The guest and the control plane share one origin, so every proxied reply carries
`Content-Security-Policy: sandbox allow-scripts allow-forms` (an opaque origin: a guest page cannot
read the owner token in `localStorage`), the guest's `set-cookie` and `clear-site-data` are removed,
and the browser's `cookie` and `authorization` are not forwarded. The host parses a response the
guest controls: its head is bounded at 64 KiB and bad framing is a 502.

The kernel now lends the relay's buffers to the host (patch 0041) and the host hands them to the
response body without a copy. On a 6.9 MB request (3 runs of 25 rounds, quiet at most 0.13 on all 54
samples, paisley-park, under node) mean CPU is 13.0% lower for BusyBox httpd and 10.6% lower for
lighttpd, a sign that held in all 3 paired runs on both servers, against a view ceiling of 34.0% and
34.5% (a dropped body, 58.0% and 58.3%); the round medians show no gain for httpd (7.32 against 7.32 ms),
so the saving sits in the tail rounds, and a 1 KiB request is unchanged inside a spread of 10% to 30%.
All 6 replies are exact, and workerd reads a body stream's parts when they are pulled: a stream that
reads nothing ahead is safe (128 of 128 chunks intact), an overwrite at enqueue is not (4 of 128). Before
the lend, `wasm_net_send` crossings took 16.2-16.6% of the big request's CPU (16.1-17.2% in the first
reading), their call share 4.4-6.7% (7.3-9.9% counting the timed clock imports) and the copy 63-76% of
the send time, since only 422 of 605 sends copy; after it, send and copy are 3.4% of busy samples.

lighttpd 1.4.76 [26] runs behind the relay: 6 of 6 replies equal its native build, and 12 of 12 through an
idle-stream pool that keeps a stream for GET and HEAD requests without a body for 3 s (under lighttpd's
5 s) and counts it in the 20-stream cap. A kept-alive lighttpd request takes 0.073 ms against 0.144 ms
on a new stream, 49.3% less on the one clean sample (the two noisy ones read 42.4% and 46.5% and are not
counted; 19 of 45 timed samples were noisy because the box was shared); BusyBox httpd cannot keep a
connection, so its saving is 0. Per request httpd costs 0.654 ms, and a stalled stream holds 340 kB
(httpd, one task each) against 24 kB (lighttpd, no task). A 6.9 MB read at 64 KiB/s finishes in
104.7 s on local workerd (native BusyBox 105.0 s). The deployed Free edge keeps the
`content-length` of a 206 reply that local `wrangler dev` drops for `text/html`, but one deployed read
at 64 KiB/s ended at 27.15 s (curl exit 92, 1,703,717 bytes) and the later run on the final build
finished (105.0 s); one run each. A stream with no read for 30 s is now closed and its slot freed (102
of 102 serve and http tests); a client that reads one part every 29 s still holds a slot. A machine
running lighttpd refuses to checkpoint, since the program has no Asyncify build (6 of 6 refusals).

A census of the site's own machine (800 pages, borrowing on, 3 runs a cell, paisley-park, a V8 CPU
profile at 100 us) puts process start at 34.8% of a configure-shaped run's busy samples (the
instantiation leaves 30.9%), the kernel at 21.0%, guest code at 16.1%, unattributed `(program)` frames at
14.8% and the garbage collector at 8.8%. On a big served request the guest kernel outside syscalls is
the largest row (38.9% httpd, 44.5% lighttpd; the kernel has no name section, so it is not split),
the scheduler's clock reads take 7.1% and 7.9%, and a machine costs 7.6x (httpd, 1 KiB), 9.4x (httpd,
6.9 MB), 14.1x (lighttpd, 1 KiB) and 10.9x (lighttpd, 6.9 MB) native CPU per request (native 0.1433,
0.7548, 0.0172 and 0.5793 ms). A checkpoint of that machine takes 37.1-51.6 ms of CPU every 26-27.6 s
(0.14-0.20% amortised).

### Scheduler Core

The scan-free tables in `machine.ts` (idle cpus and sleepers as indexes rather than scans) cut
ns per step against the previous scans by 5% (a ring of 4 tasks) to 39% (54 sleepers), with traces
exact (12 of 12 identical). The C core (`src/gmux/core/`, 4.3 KB of module) is a further 4.7-7.5% per
step over the tables, beyond the spread at a ring of 56 and 54 sleepers and inside it at 4 and 32,
and picks 1.7-2.2x faster in the isolated wake (`pickIdle` is 9.8-11.1% of samples at a ring of 56
on the tables and 5.6% on the core). Rings of 64 and 256 tasks were not reachable while every user
task took its own cpu slot (`vfork` failed with `Resource busy` near 57 tasks); user tasks now share
cpus, 256 tasks run on the 32-slot kernel, and ns per step is flat from 8 to 64 slots. At 800 pages
96 held tasks start and exit cleanly and 100 or more run the OOM killer (about 355 kB held per
task, 3.8 MB free at 96). The guest hang near 56 tasks, about 1 run in 6 on every arm in an earlier
series, did not reproduce in 300 runs on the shared-cpu kernel and is open.

On the folded runtime (one `runtime` option holding the router, the statx hit and the core), the core
against the TypeScript scheduler on paisley-park (ns per step, medians of 5 rounds, all 90 samples
quiet at most 0.05; core, TypeScript, ratio): ring of 4 1,970, 2,000, 0.985; ring of 32 1,968, 1,907,
1.032; ring of 56 2,005, 2,058, 0.974; ring of 64 2,033, 2,143, 0.949; ring of 256 2,391, 2,468,
0.969; 54 sleepers 1,489, 1,544, 0.964. The ranges overlap on every load, so the core is at parity with
the TypeScript scheduler on this host; the 4.7-7.5% above was measured in an earlier run, with the
columns the other way round from how the first copy of this table read them. A snapshot taken without
a core region restores on the TypeScript scheduler and one taken with it restores without the core,
keeping the region recorded.

A Free machine does not hold 256 tasks. On the deployed boot rig 160 tasks pass at 1,400 pages with a
4,096 kB reserve in the kernel's cap, 176 to 256 are taken by the platform in 3 of 3 attempts each, and
on the shipped kernel (an 8,192 kB reserve) 150 pass at 1,200 pages while 160 at 1,200 was replaced 3 of
3 (the account ended at 0 workers, 0 Durable Object namespaces, 2 KV). A task costs 353.6 kB of guest
memory (a MemFree drop on paisley-park; 347-358 kB resident per cell) and about 150 kB of host: 111.3 kB
of JavaScript heap after a collection (78.6 kB of arrays, 18.5 kB of dispatch table, 18.1 kB of tuples,
from one 772-entry `WebAssembly.Table` per instance) and about 39 kB derived as native memory. Of a task's
85 private pages 54 hold a nonzero byte and 31 are all zero (124 kB, 35% of the guest cost, 31 MB at 256
tasks), touched because `mm/nommu.c` zero-fills every anonymous mapping it makes. `rcS` caps
`kernel.threads-max` at (free memory minus the reserve) divided by 355 kB so `vfork` returns `EAGAIN`
before the kernel's out-of-memory killer runs; the `taskcap` probe passes at 800 and 4,096 pages in all
three C-suite modes, but on the deployed boot rig it stops after "the 61 running tasks stay alive" (3 of 6
expected lines) and is not explained. The `SHORT` cell is 0 in 100 on both arms on all three hosts.

### Host Tree, Region Module and Control Matrix (Nov. 25)

Timed on paisley-park under Node v26.10.0 [30] (V8 14.6.202.34 [13]) against the same program natively
on the same box, unless an instrument says otherwise. The box never read quiet: one core outside the
pinned set was busy in every sample (`quiet.sh` 1.00 to 1.17 at best), so every sample keeps its reading
and none was dropped; a sample above 0.5 is labelled noisy, and most tables below say how many were.
Kernel base is mainline Linux 7.3 [1] with patches 0001-0045 (0044 and 0045 are new).

| measurement | figure | instrument |
| --- | --- | --- |
| Process start recycled on the checkpointing site (the asyncified and evacuable BusyBox builds) | busy samples **-58.5%** on a configure-shaped run (N=900) and **-67.5%** on fork+exec (N=3000), against the share build's -59.1% and -64.5%; 27 of 30 samples kept, 0 failed checks | V8 profile busy samples, `experiments/syscall-cost` |
| The spawn chain's host side | **16.0%** (14.2 to 17.4) of configure wall and **20.8%** (20.1 to 21.4) of a fork loop's; a memo of the exec stub's facts plus three shared control-flow objects cut configure N=900 wall **16.3%** and fork N=300 wall **16.8%** (5 samples a cell, ranges apart), exact (0 mismatches over 10,830, 6,030 and 630 execs) | wall and busy samples, `experiments/syscall-cost` |
| A fork in a machine | **3.737 ms** with the parent's learned table carried to the child against **4.745 ms** without (median of 9 rounds, -21.2%, ranges 3.728 to 3.825 and 4.710 to 4.829) | wall per fork, `experiments/aot-oracle` |
| The relay's lend, 6.9 MB request | mean CPU **-26.6%** (httpd, 9.365 to 6.875 ms) and **-32.7%** (lighttpd, 9.466 to 6.375 ms) against the copy, 5 of 5 paired runs below it; against the shipped lend -16.8% and -15.9%; `sendfile` 1.34 to 2.21 times native CPU per call; 62 of 62 cells, 0 noisy | mean CPU per request, `experiments/serving` |
| The C scheduler against the TypeScript one | **2.2% to 3.1%** fewer ns per step at rings 4 to 64, a tie at ring 256 and at 54 sleepers; crossings 1.85 to 2.29 per step on every arm; the copy module is 1.7 to 26 times faster than the views; 22 cells, 197 samples, all noisy | ns per step, `experiments/core-sched` |
| An exec's data mapping zeroed by the host | `execve` samples **-11% to -14%** on both host arms; the plain host's busy samples **+4% to 5%** (its own zeroing, 589 samples, against the 51 `do_mmap` samples the kernel stopped spending); wall unresolved; `memory.fill` did not lower it (1.057 [1.038, 1.076] of the old path on configure) | V8 profile, 70 samples |
| `cksum`'s fold | **1.39** (1.35 to 1.40) of native on native Katybug against 4.44 before; the machine **4.83** against 5.53 (the interval includes 1 at 64 MiB); 1,142 samples, 1,128 noisy | `experiments/string-kernels`, `experiments/aot-oracle` |
| lighttpd 1.4.76 [26] as the image's server | startup **14 ms** with the 1.30 MB asyncified module against 15 ms without; the six replies equal its native build's masked hashes with the lend on and off; a parked keep-alive stream rides a checkpoint, an eviction of 200 s and a request-driven restore on Free with no new open | `wrangler deploy` startup time, `experiments/serving`, Free |
| The post-restore OOM kill | **0 of 24** runs killed with each `ksoftirqd` at `SCHED_FIFO` priority 1, against 9 of 24 without (Fisher p 0.0016); raising `rcu_divisor` or `rcu_resched_ns` does not remove it (13 of 24 and 4 of 24 against 10 of 24) | `experiments/staged-init`, a 3 s clock step per checkpoint |

Lifted code (Katybug's whole-program regions) under V8 against the native binary: the opt-in region
module reads **6.2** (gzip), **12.3** (bzip2), **21 to 22** (sqlite) and **32.8** (bash), within 3% of
one table per workload, on 624 samples, all noisy, every output equal to the native binary's. The shipped
default build carries **no region module**: with it every Katybug process asks the guest for 2,207,744
contiguous bytes and coreutils passes 0 of 516 at 1,200 and 800 pages, against 327 on the default
build. The module's node RSS over the interpreter is +29 (gzip), +52 (bzip2), +96 (sqlite) and +82
(bash) MiB and a per-workload table +15, +26, +10 and +85; these are `node` process RSS, not the
isolate charge. Where the lifted time goes for bash on the clang route: 1,733 ms of 2,607 ms is lifted
execution, of which dispatch is 808, spill stores 271, spill loads 221, guards 80 and instrumentation
53 (shares of V8 samples times a timed median, not per-category timings). The source-built `wasm32`
Bash reads **1.58** (1.55 to 1.65, 14 rounds) of the x86 binary, so 21.7 of the lift's 34.16 sits in the
representation step. The flat table with the epoch form takes the unproved accesses per 1,000
instructions to gzip 115.72, fnc 98.83, sqlite 73.43, bash 31.95 and sha256 11.53, and recovers 4.8%
(gzip) and 2.7% to 4.5% (fnc); on bash it reads 16 to 36 ms slower (a tie).

SHA-256 against optimized native builds, eight 64 MiB files, five paired rounds, `r` against the pinned
static coreutils 9.5 [9] (0.774 s; `--version` reads 9.5 and `ldd` reads "not a dynamic executable"):

| arm | `r` |
| --- | --- |
| the box's `sha256sum` (coreutils 9.4 with `libcrypto.so.3`, OpenSSL 3.0.13 [20]) | 0.28 |
| coreutils 9.11 built with OpenSSL | 0.28 |
| `openssl dgst -sha256`, and the same with the SHA extension masked | 0.29, 0.75 |
| Node's `createHash` (Node's own OpenSSL 3.5.8), 32 KiB reads, 1 MiB reads, masked | 0.30, 0.28, 0.75 |
| gmux's host arm, and the same with the SHA extension masked in the host process | 0.40, 0.88 |
| gmux's host arm without hashing the bytes | 0.15 |

Against an equally optimized native program the host path is 1.43 times slower (0.40 over 0.28, bridged
through the control; 217 ms for the best native arm against 313 ms). Across the digest family, `r` of
the kernel arm and the host arm: md5sum 1.38 and 1.10, sha1sum 1.61 and 0.76, sha224sum 1.35 and 0.41,
sha256sum 1.34 and 0.40, sha384sum 1.37 and 0.85, sha512sum 1.37 and 0.86; b2sum host 1.31.

The first fixture measurement: GNU coreutils `make check` [9] on gmux passes 339 of 516 tests against
native's 361 (three samples per arm, status not passing), whole-suite wall ratio 7.85 median (7.31 to
11.49, n = 3, no interval), on a build before the region module; the sum of per-test wall times is a
different quantity and the 505 s figure of the previous run (340 PASS, 1.486 s per PASS against 0.276 s)
is replaced by this record. vim 9.1.0800 builds in the census and its ex-mode output and exit codes equal
native vim's byte for byte.

Deployed on Free [3] (run 5's build, not the final tree): `survive` at N 24,000,000 passed 2 of 3 (READY
356 to 442 s; the third try died of a guest `oom-kill` of `sh` after 16 checkpoints and a restore); the
sha256sum cell reads `r_product` 0.76 (64 MiB) and 0.81 (112 MiB) against a 0.84 to 0.86 earlier control;
the `taskcap` probe never sees its END-2 marker in 45 polls; the inflate probe finds `createInflateRaw`,
`_handle.writeSync` and `_writeState`, returns the right bytes on every complete stream up to 64 MiB and
no error on a truncated or bit-flipped one (Node's own `inflateRawSync` returns the same wrong bytes on
the flipped input); the big-reply check returns the six replies with VER-4's hashes on the three
compared ones and a slow reader (`--limit-rate 64k`, 6,888,896 bytes) finishes 3 of 3 at 103.8, 100.4 and
103.4 s; the two-memory layout does not reproduce the earlier +26% to +38% (multi over single 0.97
median). The host also carries a machine-wide inflate bound, `maximumInflateBytes` (default 64 MiB,
counted in 1 MiB pieces). The CI toolchain gate (Katybug's `run.sh` with clang 18.1.3 [16] in the Ubuntu
24.04 image) reads 718 PASS 0 FAIL on the final tree, equal to the Mac; the digest and inflate gates read
98 ok and 692 cases equal, 334 taken, on Debian and Alpine.

### Final Tree, Bash Lift and Outbound Connect (Nov. 28)

Same instruments and host as the previous section: paisley-park, Node v26.10.0 [30] (V8 14.6.202.34
[13]), the same program natively on the same box, and no sample dropped for its quiet reading. The box
never read quiet in this stretch (a shared engine held a core in every sample, load 3 to 22), so every
ratio below keeps every sample, and the `q <= 1.1` form is empty in every table. Kernel base is mainline
Linux 7.3 [1] with patches 0001 to 0047 and 0050 (0046 seals memfds on ramfs, 0047 lets a guest `connect()`
leave the machine through the host, 0050 answers a missing name in a ramfs or tmpfs directory from the
dentry cache and is off by default).

| measurement | figure | instrument |
| --- | --- | --- |
| coreutils `make check` [9] on the final tree, complete test tree | **353** PASS, 90 FAIL, 52 SKIP, 13 ERROR, 8 TIMEOUT of 516 at 1,200 pages and **348** PASS at 800 pages, against native's 361; the previous pin's 7.0-base build passed 340 at 1,200 pages; 73 `page allocation failure` lines in each run, the largest request 4,198,400 B, its source not named | `tests/suites/coreutils-gmux.ts`, load 12 to 22 |
| BusyBox's own testsuite [4] | **900** of 942 in a machine against **900** of 940 natively, two runs each, no status moved; 8 differing names (4 native environment, 4 network) | `tests/suites/busybox.sh` |
| the region module's guest memory | **2,207,712 B** for the module against **176,544 B** for the default build; per-workload tables 224,544 (gzip single), 253,216 (bzip2), 316,416 (sqlite) and 1,943,216 (bash); no single table passes coreutils (800 pages: 81 and 106 PASS against 324 for the default); the module's isolate charge was not read (the Free token cannot read the Durable Object meter) | `dylink.0` memory sections, coreutils cells |
| Bash with leaf cloning | V8 `r` **31.5 to 31.9** against 33.7 (tree over control 0.927 to 0.945, intervals exclude 1), x86 **12.50** against 13.28; 6.76 M of 15.95 M region entries removed (42.4%), +153,437 B (+2.3%); 2.48 M entries (15.5%) sit in host-kernel blocks that cannot be cloned; 136 samples, 135 above 0.5 | `experiments/aot-oracle`, V8 under Node |
| Bash's representation step | the same source built as `wasm32` reads 1.58 of the x86 binary (run 6), so the lift's 31.5 to 33.7 is mostly representation; with every entry removed at the measured 29.3 ns the V8 `r` would still be near 29 (inferred from the per-entry cost) | as above |
| a guarded residual for Bash's `while` loop | **0.24 to 0.26** of the native binary on V8 (input 1; 0.63 for input 2, interval 0.47 to 0.90 and 0.43 to 1.04) and **0.104** on x86; 99.6% to 99.8% of the lifted interpreter's time removed; exact on 107 cases and 250 random loops, one mutant per guard fails a named case; one construct, not in the shipped build | 286 of 286 samples kept |
| the instructions the lift leaves interpreted (cold census) | gzip 852,495 of 736,676,229 (0.12%), sqlite 5,608,353 of 2,260,557,239 (0.25%; 1,305,353 after one published residue region) and bash 10,501,087 of 1,246,296,731 (0.84%, all but 24 in two host-kernel blocks); an instruction share, not a time bound | guest instruction counts, `experiments/aot-oracle` |
| a flat-table exit form | gzip **8.6% to 10.2%** under the flat table, sqlite **22% to 23%** over it when the census came from a different host (2,000,000 native misses against 0 with a matching census); 192 samples | `experiments/aot-oracle` |
| a guest `connect()` | an allowed IP literal returns the same 488 bytes as native (sha256 `36b027fd...`, equal to three native fetches) under Node and on a deployed Free Worker; default deny with an allow list; 16 of 16 probes in three modes, failing without the patch | `tests/c/outbound.c`, one Free deploy |
| curl's local suite [12] with guest TLS | OpenSSL 3.3.2 [34] and stunnel 5.75 [35]: 31 of 31 chosen HTTPS cases; the whole local suite 754 OK, 4 FAIL, 3 SKIP of 761 against 761 OK natively, wall ratio 1.023 (1.016 to 1.032, n = 3), a run limited by the suite's own waits (native 130 s at 2 cpus, 138 s at 8) rather than by compute | `runtests.pl`, 16 samples |
| Lua's suite [8] (5.4.7) | 30 of 32 files on both arms with different failures; the 0.014 wall ratio compares a machine against a native run the kernel kills at 12 GB and is not a speed figure | `tests/suites/lua.sh` |
| the digest tools on the host, `r` against the pinned static coreutils 9.5 [9] (the same control as above; this run's results name it as `ubin/coreutils` and carry no new `--version` reading) | md5sum host **1.12**, b2sum host **1.34** (0 of 5 rounds at or under 1.0); the b2sum kernel arm **2.16** and its host arm **1.23** on eight 64 MiB files; every digest equals native's | `experiments/string-kernels` |
| a SIMD decoder | the instruction corpus reads 35,180 of 35,180 cases equal to native (32,173 before); ChaCha20 as 128-bit lanes over its scalar form 0.792 (all samples) and 0.797 [0.784, 0.839] paired | `tests/c/katybug/ops.sh`, `experiments/simd` |
| Katybug's energy per job | **108 to 330** times native's joules on five arms by six workloads, three kept samples per cell; within 10% of the earlier table | RAPL `energy_uj`, `experiments/energy` |
| the post-restore OOM kill | 11 of 24 runs killed with the `ksoftirqd` priority loop removed against 0 of 24 with it (Fisher two-sided p 0.00022); the fix arm still shows an RCU grace-period stall in 2 of 24 runs, no kill | `experiments/staged-init` |

Deployed on Free [3] (the final tree): `survive` at N 24,000,000 passed 3 of 3 (READY 441.5 to 486.1 s, 7
to 10 checkpoints and one restore each, against 2 of 3 on the previous build); a borrowing check and the
`softirq`, `zerodata`, `mmleak` and `flat` probes pass; `taskcap` fails as it did before (its end marker
never arrives in 73 requests); the sha256 cells did not run, because a machine of 2,400 pages is replaced
after boot in 9 of 9 sequences on the staged build while 1,200 pages holds. Eleven deploys were used and
each was torn down to the account's empty baseline.

The guest clock lags host time by 4,706 to 4,841 ms at the end of a 5,000 ms turn in the sqlite cell
(2 of 2 runs) and by 1,399 and 5,027 ms in 2 of 9 configure runs, and a virtual clock arm is worse (8,969
to 15,046 ms); the idle clamp leads host time by 995 to 1,005 ms in all three arms. The platform pages
re-read on Nov. 28 [3] give 128 MB per isolate on the Workers limits page (JavaScript heap and WebAssembly
allocations), no per-isolate figure on the Durable Objects limits page, 30 s of CPU per event configurable
to 5 minutes, and 50 subrequests a request on Free.

### Systemd, Fork Cost and Lifted Tables (Dec. 22)

Same host and engine as the previous section: paisley-park, Node v26.10.0 [30] (V8 14.6.202.34 [13]), the same
program natively on the same box, n = 5 pairs per cell unless marked, and every sample kept. A background process
held a core, so no quiet reading in any timed row fell below 1.0: every timed row below is "above 0.5 quiet", and none was dropped for it. Kernel patches
0048, 0049, 0052, 0053 and 0055 to 0062 are added to the series (0048 and 0049 truncate a ramfs file from zero
without allocating its pages and report ramfs pages to `statfs`; 0052 to 0060 let `fallocate` grow a ramfs file,
gather its pages into one block for shared and private maps, give a doubly mapped range one VMA, and build the
pids and memory controllers of cgroup2, which supersedes "no controller" in the 0028 row of the patch table; 0061
runs a signal handler before restarting the call it interrupted; 0062 hands a process's memory out from the lowest
free address). The wasm32 Bash patches 0001 to 0006 and the BusyBox patch 0003 are new in the same stretch.

| measurement | figure | instrument |
| --- | --- | --- |
| systemd 262 [36] as PID 1: a unit transcript (start, status, stop, oneshot, restart, kill, socket, missing) against a native container | 9 of 9 steps equal (one run per arm); the first run read 1 of 9, all eight differences in the journal section | `tests/suites/systemd.sh`, `systemd-diff.ts` comparing journal sections as sets, native against native 9 of 9 |
| sudo 1.9.17p2 [37], non-PAM, static sudoers: setuid on the machine | 27 of 28 transcript steps equal in the own-memory form (the difference is `sudo -V`); its checks: native 160 of 163 PASS, machine 160 of 163, 161 of 163 units agree | `tests/suites/sudo.sh`, `sudo-diff.ts` |
| curl with nghttp2 1.64.0 [38] and nghttpx built from C++20 sources with clang 18 | the machine's HTTP/2 group is 10 of 10 equal to native, a debug curl adds 6 equal on both arms: 16 of 17 cases agree (1,801 are disabled upstream); local HTTPS 31 of 31 | `scripts/census.sh`, curl's `runtests.pl` |
| C++ program endings (`std::terminate`, `abort`, uncaught, noexcept, a throwing static constructor, `exit` inside `try`) | all equal native; before, `std::terminate` hung the host at 100% CPU | `tests/c/cxx/term.cc`, `static-throw.cc`, clang 18 [16] native control |
| GNU coreutils 9.5 `make check` at 1,200 pages | 359 PASS, 0 allocation-failure lines (VER-6: 353 PASS, 73 lines); at 800 pages 351 PASS after a cap on Katybug's fork hand-down (311 before; VER-6: 348) | `tests/suites/coreutils-gmux.ts`, native 361 PASS on the same box |
| a Katybug fork's request for 4,198,400 B | 34,420 refused requests to 0 (a refused pack was dropped from the cache and repacked on every fork; the table is now packed in 63-page chunks) | counter `nommu 4,198,400` lines in the suite log |
| wasm32 Bash running a script of about 230 external commands (506 forks, 267 execs) | `r` 22.2 (child instance cost) to 6.4 with a pool of child instance and memory pairs, 2.86 after pool sizing by live children; the site configuration (800 pages) reads `script` 1.29 and `real` 0.90 | in-process control, paired ratio over the same Bash binary |
| the same Bash, `real` script at steady state (8 warm, 12 timed) | 0.96 with a size-class allocator in the wasm build (`cur` 1.43); the allocator's wasm pages are equal to the control's | native x86 Bash 26.5 ms |
| a bash fork pair at 800 pages | 43 to 44 MiB to 14 to 16 MiB with patch 0062 | `tests/c/maps.c`, smaps |
| BusyBox `timeout 1 sleep 5` and `wget -T 2` | 1.01 s and 2.01 s (neither fired before) | `tests/c/timeouts.c`, 10 of 10 probes in three modes |
| host inflate for `gzip -dc` of a 64 MiB file: the stream engages | `r` 0.409 (d8) and 0.431 (pipe-out), 5 of 5 pairs at or under 1.0; the guest inflate (pipe-in) reads 27.15 | `experiments/string-kernels/scripts/gzip-wasm.ts`, native gzip in each pair |
| the digest family on the host: sha1, sha224, sha256, sha384, sha512, md5, b2sum | 0.717, 0.387, 0.388, 0.815, 0.826, 1.054 and 1.193 | `hash-wasm.ts`, static coreutils 9.5 control in each pair |
| lifted regions on V8: bash loop, gzip -9, SQLite recursive CTE, SQLite file | `r` 27.3, 5.95, 14.3 (13.81 to 14.66) and 18.3; the interpreted module reads 194.5, 91.9, 201.7 and 177.1. A lane-stage sweep of the same CTE cell read 13.39 in a different window | `experiments/aot-oracle/scripts/region-wasm.ts`; 7,183 blocks in 360 regions, a 14,476,917 B module |
| SQLite lifted on x86, CTE and file | `r` 12.18 to 9.53 and 19.04 to 12.28 across the lifter changes; V8 per round 35.81 to 33.80 G instructions (CTE) and 77.60 to 64.68 G (file) | `perf stat` instruction counts, md5 of each output equal |
| why lifted SQLite is slower than native on x86 | 13.0x (CTE) and 22.6x (file) native's host instructions at the same IPC (3.7 against 3.6); flags 24.6% and 15.9%, stack spills 20% and 28%, window checks 16.4% and 12.6% | `perf stat` and `perf` by symbol on the lifted module |
| fsync barrier at widths 4 and 8 | 800 and 1,600 fsyncs, 0 refusals; exact at all three loss points; the barrier costs 6.9 to 7.2 rows per fsync at width 1 against 1.0 for the per-file path | `experiments/write-back/scripts/keeper-node.ts` |
| the guest clock charged per iteration (virtual clock) | lag at most 247 ms against 2.4 to 4.4 s; the loaded probe gate hung 5 of 1,954 rounds against 0 of 1,490 on the default clock (p about 0.06) | `tests/unit/machine.test.ts`, the probe gate |
| the statx cache on the site | churn 0.980 and 0.994 of cache-off (intervals include 1), `ls -l` 5.8% and 10.8% faster, 892 stale answers and 0 mismatches over renames, unlinks and chmods | `experiments/syscall-cost/scripts/cache.ts` |
| folio 1.3.2 swap, one gigabyte | 102 cells, every cell exact; 24x to 28x native on the pool store, 5.5x to 13.5x tiered | `scripts/research/swap-gigabyte.ts` in folio |
| a deployed Free isolate, memory kinds | each kind holds 240 MiB and a grow to 256 MiB is refused with -1, no reset | FREE probe Worker, 9 arms in separate objects |

Not measured: the deployed pool cell (no pair formed in any cell), the isolate charge of the region module, and the
lifted `cxx-static-alloc` rows. The FREE digest leg read `r_product` 0.99 to 3.28 at 64 MiB and 0.72 to 2.54 at 112
MiB with its native control taken once after the run.

### Idle Machine, 24 Hours

On Free (STUDENT account, 37 hours read, 24 hours tabulated) the idle machine used 47 requests,
477 rows written and 4.01 GB-s with 28 ticks of its file, against the simulation's 94 wakes, 872
rows and about 3.5 GB-s per day; it woke hourly after its first hour, not at the 15-minute floor.
The short-sleep job (`gzip -c` in a loop with `sleep 0.01`) used 951 requests, 11,386 rows (11.4%
of the daily row meter) and 1,469.8 GB-s (11.3% of 13,000), with four 900 s `exceededWallTime`
events; it was not stopped at the 16:28 UTC stop and ran to its cap of 100,000 iterations with 0
bad checksums. The waited-time counter in the keeper did not end those events. The counter rounded a
timer under a millisecond away down to a wait of zero, so a short sleep loop never counted as waiting;
it now rounds up, and the unit tests that cover it fail on the old code. A redeployed job machine
still hung in a 900 s event within a minute of its start, so that fix is not what ended them.

### Energy per Job

RAPL on paisley-park, a quiet box (30 of 30 idle windows under 0.3 other-tenant cores, median 0.013;
idle 15.86 W), 5 of 5 samples kept in every cell, joules per job against native static glibc gcc
-O2 (Katybug runs the same binaries):

| workload | native J/job | Katybug J/job | ratio | spread (native, Katybug) |
| --- | --- | --- | --- | --- |
| lua | 0.331 | 59.9 | 181x | 15%, 19% |
| gzip | 1.76 | 184.4 | 104.8x | 13%, 9% |
| bzip2 | 1.82 | 228.3 | 125.2x | 11%, 8% |
| sqlite | 0.385 | 103.6 | 269x | 10%, 9% |
| sed | 2.54 | 839.2 | 330.5x | 9%, 11% |
| gawk | 1.07 | 302.9 | 283.4x | 10%, 8% |

The `null` arm (a 3 s sleep) nets about 0 with a noise of 3-5 W. The three wasm arms (gmux in
node, asyncified, workerd) have no table on the current kernel: the census programs built before
the stack change fail at start.

### Fuel

1e8 loop-head iterations per shape, deployed:

| shape | CPU | iterations per ms |
| --- | --- | --- |
| ALU | 173 ms | 578,000 |
| call-heavy | 450 ms | 222,000 |
| branchy | 557 ms | 180,000 |
| pointer chase over 32 MiB | 15,596 ms | 6,400 |

At the host's default budget of 200,000 iterations, the distance between safepoints is 0.35-31 ms of
CPU across these shapes.

Counting a call-free loop's fuel in a local (`GMUX_FUEL_LOCAL=1`, off by default) is exact and
recovers part of the counter's cost on six programs (census A, 6 programs interleaved): 33-45% of the
gap to a build with no fuel on gzip and bzip2, 17-20% on sed, 20-54% on gawk (wide spread) and
4-10% on sqlite, and makes lua 1.6-3.9% slower than the plain build; the mean over the six is 0.978
of plain in one census and 0.961 in the other. The call in the loop costs more than the count: a
build with the count and no call runs at 0.924 of plain on gzip, the read-only check with the call
at 0.969.

A static rule now picks the local count per program: a program takes it when its static share is at
least 0.6 (gzip 0.643 does; lua 0.545 and sqlite 0.540 do not). On paisley-park (cpus 8 and 9, 3 runs of
25 rounds, all 18 samples quiet at most 0.08) the time against the plain build is lua 0.983, gzip
0.973, bzip2 0.922, sqlite 0.998, sed 0.999 and gawk 1.003; the same module run twice differs by up to
1.7% on lua and under 0.5% elsewhere. A call-out form (`GMUX_FUEL_FORM=callout`) beats the rule beyond
spread on 1 of 6 programs (bzip2 0.915) and is slower on lua (1.023), so it stays opt-in. Hoisting
everywhere except functions above 8,000 instructions removes lua's loss (0.987) and loses on none of
the six beyond spread.

### Asset Fetches

`ASSETS.fetch()` from a Durable Object, n=5 per size:

| size | first fetch | repeats |
| --- | --- | --- |
| 1 KiB-1 MiB | 95-195 ms | ~0 ms |
| 4 MiB | 244 ms | 11-16 ms |
| 8 MiB | 207 ms | 23-33 ms |
| 16 MiB | 458 ms | 41-79 ms |

CPU is ~0.8 ms per MiB (five 16 MiB fetches: 64 ms). With 50 fetches per event, shared with sockets,
1-4 MiB chunks with read-ahead fit the budget; a 16 MiB chunk spends a twelfth of the object's memory
to serve one 4 KiB page.

### Startup Compile

One 1.66 MB gzip blob (4.55 MB raw: vmlinux plus BusyBox), gunzipped with fflate and compiled N times
at module scope:

| copies | raw wasm | `Worker Startup Time` |
| --- | --- | --- |
| 1 | 4.5 MB | 83-109 ms |
| 5 | 22.7 MB | 399 ms |
| 10 | 45.5 MB | 583 ms |
| 12 | 54.5 MB | 715 ms |
| 15, 20 | 68-91 MB | rejected: `Script startup exceeded CPU time limit` |

A rejected upload leaves the previous version serving. The cost is ~13 ms per raw MiB, paid by every
cold isolate.

### Lanes

A lane is another Durable Object of the same deployment doing work for a machine. Deployed on Free:

| arm | result |
| --- | --- |
| one lane, SIMD sequential read (client-timed) | 27-28 GB/s at 128 MiB, 31-33 at 64 MiB, 53-62 at 16 MiB; scalar `i64` 13-17 GB/s (laptop 49, paisley-park 62) |
| plain C loops at `-O3 -msimd128`, lane / Node / native | FP32 GEMM 256^3 10-12 / 24.8 / 22.8 GFLOPS; int8 dot 7.4-9.0 / 9.3 / 59.5 GOPS; 3x3 convolution 16.8 / 36.8 / 49.7 GFLOPS |
| cold start of N lanes | one flat fan-out 0.76 s at 32 lanes to 5.19 s at 256, linear; pods of 32, 0.96-1.09 s at every size |
| aggregate read at 256 lanes | flat 0.79-1.03 TB/s with a median lane of 255-284 ms; pods of 32, 1.42-1.59 TB/s with 98-100 ms (a lone lane: 72-106 ms) |

Objects of one class share isolates: 1:1 up to 8 lanes, 204 isolates for 256. Lanes that declared
128 MiB memories were reset for the shared isolate's limit (3-118 errors a run), and 17 MiB lanes ran
256 of 256 (`experiments/lane-bandwidth`, `lane-simd`, `lane-pods`).

A connection can outlive the object that uses it when a small object of its own holds it. One held a
TLS connection to dns.google for 901 s and answered 19 DoH queries exact while its client object was
aborted or idle-evicted four times (`experiments/socket`). The request that opened the socket keeps
it, since I/O objects belong to the request that created them. Without a 60 s keepalive the
connection dropped within 300 s idle while its object stayed resident.

### Lane Placement

`experiments/lane-pods/scripts/placement.ts` places one seeded workload on 48 lanes over 40 isolates
three ways, under Node: by CPU load alone (the lane with the least recent CPU), by expected latency
and effect class, and by the same score with a prefetch plan for cold reads. The latencies are the
ones measured on Free above: a warm lane answers in ~70 ms and a cold one in ~800, a first 1 MiB
asset fetch takes 95-195 ms and a repeat ~0, and lanes in one isolate share its thread. The workload
is synthetic: 3,000 jobs, a quarter builds reading 8 chunks of one of six package sets, a quarter
authoritative writes on one of four keys, 15% external fetches that wait 150 ms without the CPU, and
small jobs reading one library chunk. The latency score adds the isolate's queue, the lane's restore
cost, the job's reads the lane does not hold, and a forward for a write off its key's owner. The
prefetch plan fetches every cold chunk of the job's trace at dispatch, up to the 50 subrequests an
event allows. Three seeds:

| scorer | job latency p50 / p99 / mean | cold-read stall mean / p99 | cold starts | writes forwarded |
| --- | --- | --- | --- | --- |
| CPU load | 230 / 2,855-2,904 / 626-637 ms | 197-201 / 1,144-1,176 ms | 48 | 713-765 |
| latency and effects | 216-230 / 2,245-2,441 / 487-512 ms | 20-21 / 450-509 ms | 6-7 | 0 |
| latency, effects and prefetch | 193-230 / 2,075-2,310 / 480-519 ms | 6-7 / 98-114 ms | 5-7 | 0 |

The CPU scorer spreads work over every lane, so each one starts cold once and loses what the last
lane read; the latency score keeps jobs where their data and their key live. The prefetch plan cuts
cold-read stalls by another factor of three and moves the mean by up to 1.5%, since a build's CPU
already overlaps most of its reads.

### The Interpreted Tier

Wasm that arrives at run time runs on burrow's wasm3, itself compiled to wasm. Seven integer kernels
with no imports (`experiments/interp-topology/src/guests.c`) ran on V8 directly, on burrow's shipped
`wasm3.wasm`, and on Katybug's IR interpreter through its wasm frontend built with emscripten, and
both interpreters also ran as native builds (clang; wasm3 with burrow's pin, patches and fusion
catalog). paisley-park, one kernel per physical core, time at 2n less time at n, median of 3:

| kernel | V8 | wasm3, hosted | wasm3, native | Katybug, hosted | Katybug, native |
| --- | --- | --- | --- | --- | --- |
| chain (dependent multiply-add) | 10.2 ms | 4.2x | 3.4x | 232x | 87x |
| crc32 | 24.2 ms | 5.6x | 2.8x | 184x | 87x |
| sort | 31.0 ms | 8.3x | 4.2x | 208x | 87x |
| sieve | 17.5 ms | 12.5x | 7.2x | 485x | 196x |
| fib | 17.8 ms | 23.3x | 9.5x | 430x | 166x |
| matmul | 3.8 ms | 33.1x | 21.0x | 1,056x | 417x |
| sha256 | 35.3 ms | 54.9x | 16.2x | 817x | 363x |

Hosting costs wasm3 1.23-3.40x over its native build and Katybug 2.12-2.67x, so wasm3's tail-called
handlers lose no more on V8 than a `switch` loop does (sha256 is the exception). Katybug's wasm
frontend keeps a function's locals in guest memory behind inline caches, which puts it 15-55x behind
wasm3; it is a correctness frontend, not a candidate cold tier.

What promotion to native code buys was measured on zlib 1.3.1's deflate
(`experiments/promotion-ladder`). A counted copy run in V8 gives each function's dynamic instructions
per deflate, the stand-in for its interpreted time: `longest_match` 74.0%, `deflate_slow` 13.3%,
`fill_window` 5.0%, `compress_block` 3.0%, `zmemcpy` 3.0%, `adler32_z` 1.6%. A promoted function runs
natively over wasm3's own memory, every load and store at the guest's base plus the address, with
the stack pointer passed on entry. wasm3 cannot be re-entered from a host call, so a function goes
native only once every function it calls has, which fixes the rungs:

| promoted share | `r` against V8 | Amdahl | crossings per deflate |
| --- | --- | --- | --- |
| none | 13.24 | 13.24 | 0 |
| 74.0% (`longest_match`) | 7.10 | 4.25 | 91,105 |
| 77.0% | 6.29 | 3.88 | 91,108 |
| 80.0% | 5.97 | 3.52 | 91,143 |
| 81.5% | 5.85 | 3.33 | 91,161 |
| 86.7% (`fill_window` and its callees) | 5.18 | 2.71 | 91,190 |
| 100% (`deflate_slow` and its callees) | 1.08 | 1.09 | 14 |

Amdahl holds when the boundary is cold and misses by 1.6-1.9x when it is crossed 91,000 times a
deflate, about 0.5 us per crossing through JavaScript. No rung lies between 86.7% and 100%:
`deflate_slow` goes native only together with the functions it calls. The ladder ran alone on one
core under Node 26.10 (V8 14.6). Under Node 24.21 (V8 13.6) V8's own deflate is as fast, but the
fully interpreted run takes 37% longer (`r` 18.36) and the 74.0% rung 16% longer (8.33), and a
crossing still costs about 0.5 us. On an Apple M-series laptop the same ladder runs at 7.40 interpreted and
0.97 promoted.

A planner picks the cut over the call graph (`experiments/promotion-cut`). It takes the dynamic call
graph (indirect calls counted where they ran), a cost per crossing and a code budget in bytes, and
chooses the native set that minimizes interpreted work left plus native work plus crossings on cut
edges. Run on zlib, bzip2 1.0.8 and zstd 1.5.6 (freestanding wasm32 rebuilds of 32, 22 and 265
functions; none has a mutually recursive cluster) against three simpler policies, on an Apple M2 Pro
(5 rounds, 2 repeats, median spread of an `r` 3%, at most 11%): min-cut is never worse than
promoting the hottest function beyond the spread, and is the only policy that finds a set at bzip2's
tightest budget, though there the gain (12.80 against 13.17 all interpreted) is inside the spread at
the other crossing cost. Caller-with-callees closure is worse on zstd (`r` 5.22 against 1.68 at a
10% budget), and cutting at strongly connected components equals hottest. The crossings a run makes
equal the predicted count in all 96 measured rows. Under a byte budget min-cut is a heuristic, since
the problem contains knapsack; with no budget it equals enumeration on 200 random graphs. zstd's
`i64` and float functions cannot cross burrow's `i32` imports, so a wide function is promoted only
together with every caller of it. Under the first rule 22 of its 265 functions (3.64% of its
instructions) stayed interpreted and `r` was 1.65 at the largest budget against 1.10 fully native;
promoted with their callers they are all native, the round-trip checksum matches V8 on every rung,
and `r` at the largest budget is 1.09 (spread 3%) and 1.27 (12%) in two sessions against native 1.10
and 1.08, where the old rule measured 1.57-1.69 in the same sessions.

The crossing cost is the number the planner leans on, and it reads three ways. The isolated
native-to-burrow thunk costs 125 ns on the M2 Pro (149-195 ns at the guest's argument count, 100-138
on a pinned Ryzen 9 9900X); one more crossing inside a run costs 188-246 ns on the Mac and 155-212
on the Ryzen; and the promotion rungs' residuals fit 253-354 ns on the Mac (271-346 for zlib and
zstd) and 213-351 on the Ryzen. Priced at 125 ns the model predicts crossing-heavy sets 16-22% too
fast; priced at the fit it is within about 7%. The JavaScript glue is at most about 10 ns of it;
argument count and the crossing inside a run explain most of the rest, and a body that thrashes the
cache between crossings adds only 1-15%. In a Durable Object on Free the same thunk costs 455, 466,
656 and 860 ns at 2, 3, 5 and 7 arguments, 3.0-4.4 times the Mac. A plain Worker on Free hit error
1102 above about 50,000 crossings, so the deployed loop runs in a Durable Object.

A per-guest calibration (`tau.ts calibrate`, one rung of the hottest leaf, stored in the profile
record with a 270 ns fallback and refusals for a spread over 20%, under 1,000 crossings or another
host or module) is built, but it does not yet predict inside 7%. With it, 7 of 24 crossing-heavy
rows miss: zlib at a 0.1 budget +8.4 to +10.8%, zstd -9.2 to -9.9%. Repeated calibrations of one
guest range 342-412 ns (zlib) and 255-318 ns (zstd) against each session's own fit of 323-336 and
300-317, bzip2's was refused 2 times in 4 (spread 59% and 47%), and a calibration takes 15.9 s
(zlib), 24.1 s (bzip2) and 8.3 s (zstd), at Mac load 4-7 (smoke runs). A fixed 292 ns gave -6.8 to
+2.7% on the same rows.

The second pass of the crossing table (`experiments/cut-model`) did not meet 5% either. Frozen
before any prediction, it missed all 32 cells on both arches (worst -36.7% on x86-64, -46.3% on
AArch64). The block-cache lookup is the larger error: a lookup priced from a working-set guest
costs 3-5 times what real programs save (sqlite 13.8 ns tabled against 2.5 ns measured), no guest
at the programs' (blocks held, blocks dispatched over) reproduces the real figure, and lookup cost
grows with the size of the decoded blocks held (the indirect ring is 17 to 329 ns above the
16-block ring from 1,024 to 98,000 blocks on x86-64; real programs hold 1,154-4,368 blocks, not
19,000-98,000). The block term was pooled from guests that disagree by 9-16%; the trace guest alone
gives 6.3-11.3 ns on x86-64 and 4.1-7.0 on AArch64 with a 4-6% higher per-op cost in trace arms.
With both repaired and the lookup read from the program's own base and chain runs, the four
programs land 1 of 32 (x86-64) and 0 of 32 (AArch64) outside 5%, but three held-out programs land
8 of 24 (worst +9.8%) and 2 of 24 (worst +7.2%), and with the lookup read from the working-set
table, 16 of 32 and 10 of 32 (worst -18.8% and -14.1%). Crossings do not add: the lookup cost
depends on the size of the blocks held. Every timing was taken at Mac load above 4.

A profile takes 12.6-16.6 s to make and about 1 ms to load (`experiments/profile-cache`). A record
per guest, keyed by the module's SHA-256, holds the call graph, the ladder's two end timings, the
plan and target sets and the mined fusion catalog. It is used only while its provenance (format,
burrow version, wasm3 pin, a hash of burrow's interpreter sources, a hash of the scripts that write
it, the planner's arguments) is current, and changing any of nine burrow key inputs refuses it. Cold
pipeline against cached load, median of three (spread): zlib 16,575 ms (2%) against 1.1 ms, bzip2
16,139 ms (2%) against 1.0 ms, zstd 12,587 ms (1%) against 1.7 ms, 7,356 to 15,908 times. Timing
the two ends and mining the catalog is 87-97% of a cold profile. Every cached file equals the cold
run's byte for byte, and the plan derived again from the cached graph equals the cached plan. What
is left of a restart was rebuilding the promoted rungs from the cached sets, 228-747 ms; they are
now cached by module and set hash beside the record, under the same provenance check plus file
size and sha256. The rungs phase takes 9-13 ms from the cache against 360-1,634 ms rebuilt
(medians), every cached rung ran exact against V8, and process start to the first promoted call is
102-419 ms against 571-1,731 ms with only the record cached. The Mac was at load average 8-21, so
whole-run spreads are 31-384%; only the rungs phase is a clean signal.

A wasm-to-wasm planner (constant propagation and folding, branch pruning, unreachable code, dead
locals, fixed globals, unused blocks and functions) is exact and has nothing to do on compiler
output. On zlib, bzip2 and zstd at -O2 it removes 0 of 13,246, 31,066 and 202,075 instructions,
since clang has already done that work. At -O0 it removes 3.38, 8.94 and 0.57% of static and 8.07,
7.90 and 1.01% of dynamic instructions, and `r` under wasm3 moves by 0.974-1.007 against a 0.2-8.6%
spread (the same module run twice differs by up to 1.8%). It is exact by checksum under V8 and wasm3
on nine guests, with each transform alone and on 400 random programs, and two mutants (branch depths
not retargeted, locals not cleared at `end`) fail its tests. What -O0 costs is stack-slot loads and
stores, which the planner does not touch.

A native module can call a function the interpreter holds and return. At the pinned wasm3 a nested call
from a host function already works; two wasm3 defects (the stack's extent and limit) are fixed behind
`BURROW_REENTER=1` and the default `wasm3.wasm` is byte for byte unchanged. A pure-wasm crossing with no
JavaScript in the loop takes 11-19 ns down and 14-15 ns up in isolation against 107-153 and 23-25
through JavaScript, and inside a closed ladder it prices 66-107 ns against 259-317 glued. With promoted
functions keeping interpreted callees (`LADDER_OPEN=1`), zlib's `r` is 2.38 at 87.3% of instructions
native, 1.87 at 92.3%, 1.51 at 95.3% and 1.12 at 99.87%, with about 100 crossings a unit against 91,190
closed; the closed rung at 86.7% moves from 4.47 glued to 3.29 direct. The all-native module against the
untouched one in V8 (paisley-park, cpus 16 and 17, quiet at most 0.24, 9 samples a guest): a module
rebased by a guest-base global reads 1.110 (zlib) and 1.170 (zstd), the stack-pointer entry costs
0.000-0.010, and an immutable global holding 0 is not folded by V8 (equal to rebased). A literal
`i32.const 0` for every base read gives 1.000 [1.000-1.010] and 1.010 [0.980-1.020], so what the
endpoint pays is the address add; the base in each access's offset immediate gives 1.070 and 1.010 and
is exact only for addresses proved not to wrap. Every figure is against the original wasm and not
native Linux, and a nested `memory.grow` moves wasm3's guest base under native code (open).

Giving the guest's bytes their own memory removes that add. The promoted module's memory 0 is the
bytes wasm3 owns, and its metadata sits in memory 1 (C cannot name a memory index, so a text pass
rewrites the guest's accesses to calls that become loads and stores on the other memory). Against the
untouched guest in V8 (paisley-park, 9 samples of 5 rounds, 80 of 80 samples passed, 3 noisy and kept),
the zlib endpoint reads 1.000 [1.000-1.010] over wasm3's shared Memory (the rebased form 1.110
[1.110-1.120]) and zstd 1.000 [0.970-1.020] over a plain memory but 1.090 [0.990-1.150] over the shared
one (4 of 9 samples at 0.99-1.00, 5 at 1.09-1.15; the best round is 0.984-0.997 in all 9 and the
medians lose to spikes of 1-2.3 ms on a 6 ms unit, cause not isolated). Open zlib rungs read 2.38 at
87.302% of instructions native, 1.79 at 92.312%, 1.43 at 95.333%, 1.02 at 99.873% and 1.01 at 99.943%
and above (the base form: 2.43, 1.88, 1.52, 1.13, 1.11); the all-interpreted rung is 5% slower than the
re-entry build (zlib 1.050 [1.030-1.080], zstd 1.010). Against native `-O2` the same endpoint is 1.15
(zlib) and 1.58 (zstd), because native x86-64 runs the guests faster than V8 does (0.87 and 0.63 of the
untouched module's time), so the layout moves `r` against the untouched module and cannot move it
below native's. Combined peak memory is 6.8 MiB (zlib) and 28.7 MiB (zstd) under the base form's, and an
over-limit `memory.grow` fails with -1 in both tiers.

---

## The Toolchain

### The Build

linux-wasm builds in its own base image on paisley-park (`gmux-lw-base:3103d5c`, capped at 18 GiB):
`vmlinux.wasm` 3,637,180 bytes, BusyBox 1,490,235, `initramfs.cpio.gz` 661,058. LLVM at 20 compile
jobs was OOM-killed inside the cap; 12 finished. `linux-wasm.sh` clones the kernel with
`--shallow-exclude=v7.0`, the fork has no `v7.0` tag, and the clone fails with `fatal: expected
'packfile'`; gmux fetches by commit. The script names `mmu` variants, but the pinned kernel fork has no
MMU support: `arch/wasm/Kconfig` has no `config MMU`, `arch/wasm/mm/` holds only `init.c`, and there
are no page tables.

`scripts/build-linux.sh` is reproducible. Two runs from the same tree, one on a cached LLVM and one
that cloned and built its own, wrote the same bytes for every artifact in `SHA256SUMS`: the kernel,
libc, BusyBox, the initramfs, Katybug and the probes. `reproduce.yml` repeats the from-source build on
a GitHub runner against each published build's manifest. Every release carries an SPDX SBOM and
build provenance attestations.

gmux's own build steps are TypeScript (the module passes, the syscall adapters, the pins) and C (the
module reader), with no Python. They run under bun, or node where there is no bun, or in a
`node:26-bookworm-slim` container on a host with neither. The initramfs is gzipped with fflate at
level 9 and mtime 0, which writes the same bytes on every host; this changed `initramfs.bin`'s
compressed bytes once, and its cpio is the same.

### Kernel Patches

| change | why |
| --- | --- |
| `cpu_relax` calls `wasm_cpu_relax` | a spinning CPU must give up the host thread |
| idle's `memory.atomic.wait64` becomes `wasm_idle_wait(word, timeout)` | the Worker refuses the wait instruction |
| `delay` calls `wasm_delay`; reboot calls `wasm_halt` | no busy delay, a clean stop |
| `head.S` memory-grow retry shrinks by a page on failure | upstream retried the same size forever |
| `CONFIG_BOOT_MEM_PAGES` 512 MiB to 64 MiB | 512 MiB cannot be allocated in an object |
| `binfmt_wasm`'s program stack 8 KiB to 128 KiB, the arguments in a mapping of their own | brk, and with it mallocng's metadata, starts at the bottom of the same mapping; 128 KiB is `binfmt_elf_fdpic`'s default; the stack is a mapping of exactly 32 pages (order 5) because a 33-page mapping rounds to order 6, and a machine of 800 pages ran out of order-6 blocks (12 of 12 and 6 of 6 106-exec runs finish with 0 failure lines, 1 of 4 before); the tables' address is in the last word of the stack, which `crt1.c` reads, so a program built before this fails at start |
| `__alloc_pages_slowpath` calls `cpu_relax` when the OOM killer made progress | every cpu shares one host thread, so the retrying task never gave the victim the thread: at 1,200 pages the kernel spun at 100% cpu after its OOM kills until a test timed out |
| `binfmt_wasm` leaves brk no room | brk could grow to the top of the stack mapping, through the live stack |
| `ARCH_FORCE_MAX_ORDER` 14 | without an MMU an anonymous mmap is one contiguous block; order 10 capped allocations at 4 MiB |
| every syscall called at its built type | the dispatch cast handlers to the caller's argument count, and `call_indirect` traps on a mismatch |
| RAM up to the host's memory maximum | a fixed 64 MiB left a 256 MiB machine with 64; the grow request now shrinks by a 64th on failure |
| networking, file locking, inotify, `FHANDLE`, SysV IPC, POSIX queues, devtmpfs, AIO | the tinyconfig-based defconfig left 106 syscalls unbuilt, every socket call among them; 49 remain, each refused for the reason below |
| System V shm forwards its backing file's nommu mmap capabilities | without them every `shmat` returned `ENODEV` |
| `CLOCK_REALTIME` reads the host clock at boot | every machine believed it was 1970 |
| the host learns when a yielding task has a signal waiting | a thread spinning in user code never saw a signal or an asynchronous cancel |
| the host gets a stack's bounds; a trap that unwound a syscall restores the cpu flags | stacks grow in segments up to `RLIMIT_STACK` instead of overflowing into the mapping below; the next syscall after such a trap panicked |
| each syscall charges 250 ns to the clock | a deployed Worker's clock stands still while code runs, so time counted clock reads, not work |
| a busy cpu takes its interrupts when its task yields | interrupts ran only in idle, so a spinning task's own timer never fired |
| `binfmt_misc` | `execve` of an x86-64 or AArch64 ELF starts Katybug |
| a page owner table; `access_ok` checks a non-root task's buffers against it | without an MMU any process could write the kernel's and every other process's memory |
| a fork child's mm mirrors its parent's mappings, with its bytes in a memory of its own | nommu forked into an empty mm at the parent's addresses |
| the console takes an interrupt the host raises on input | khvcd polled the host every 10 ms, backing off to 2 s, so an idle machine kept calling out and a keystroke waited up to a second of machine time; now 0 polls per idle minute and the echo arrives in the same wake |
| `sched_clock()` reads the host clock | the arch had none, so the scheduler counted jiffies: task runtime and `CLOCK_PROCESS_CPUTIME_ID` moved in 10 ms steps, charged to whichever task was current when one passed |
| the host can refuse an executable, and the exec fails | the host could only throw for a program it holds no build of, which stopped the whole machine; now that process ends with `SIGSEGV` |
| after a restore the host calls `wasm_restored`: fresh host bytes reseed the crng, and the RCU stall and soft-lockup detectors reset | every copy of one checkpoint drew the same random numbers, and a restore more than 21 s after its checkpoint printed an RCU stall |
| `mlock` and its family, `mincore`, `msync`, `madvise`; `memfd_create` | MMU-only in `mm/`, so they returned `ENOSYS`; without an MMU every page is resident, so each checks its range and succeeds, `msync` writes a shared file mapping back, and `MADV_DONTNEED` zeroes or rereads its range as an MMU kernel's next fault would. `MEMFD_CREATE` had come only with `TMPFS`, which needs an MMU |
| a fork child's path, argument and iovec-array copies go through `wasm_user_string`, which scans for the NUL on the host (0026) | a fork child's `stat` made 9 host crossings and `open` 13; now 2 and 1 (`writev` 7 to 4), and a call's time falls 23-35% in `experiments/mmu/scripts/calls.ts` on paisley-park; a string with no NUL, or one that runs past the memory, returns `EFAULT` as Linux does at an unmapped page (19 refusal checks in `tests/c/fork.c`) |
| `CONFIG_CGROUPS` with the cgroup2 filesystem, no controller at first; patch 0060 later adds the pids and memory controllers (+84 KB vmlinux, -476 KiB boot memory) (0028) | systemd mounts cgroup2 at start; the staged kernel grows 61,484 B (1.24%), a group costs 51 kB at 64 cpus, and an idle machine's free memory moves by 0 to about 20 pages (800 pages -42 kB, 1,200 pages -3 kB against a standard deviation of 23-99 kB) |
| path-query changes are counted by inode number as well (0029) | the statx cache dropped every answer when any `/bin` symlink's atime moved; the host keeps a fill on the counters of the inodes its path crossed |
| generation counters for the fd table, credentials, memory map and signal handlers, with a per-task block, an exported address and `/proc/gmux_gens` (0030) | a guarded specialized path needs to know that state did not change; 0 missing bumps in 102 oracle steps, and the cost is inside the old kernel's spread on 8 marks (largest +16 ns on open-read-close) |
| a stream relay between the host and the machine's own listeners: `hostnet.c`, four non-suspending imports, `lo` up in `rcS` (0031) | the machine's HTTP server needs inbound connections; see Serving a Guest's HTTP |
| 32 cpus instead of 64 (0027) | each cpu slot costs 146.6 kB (2.29 wasm pages) at 800 pages, and ns per scheduler step is flat from 8 to 64 slots on 7 loads (175 samples) |
| user tasks share the possible cpus less the interrupt cpu; the `EBUSY` and `release_thread`'s `BUG_ON`s go (0032) | each user task took a private cpu slot (one Web Worker per cpu in linux-wasm), so `vfork` failed with `Resource busy` near 57 tasks; 256 tasks now run on the 32-slot kernel in normal, `FROZEN=1`, `SHARE=1` and at `maxcpus=1` |
| `wasm_restored` brings `jiffies` up to the clock before it resets the stall detector (0033) | a restored image kept a stale `jiffies` and the bootstrap image printed an RCU stall on Free; 10 of 100 fresh builds failed the restore gate before, 0 of 100 after |
| a loop of syscalls yields the host thread, reports a quiescent state and services timers every 256 syscalls (0034) | the grace period behind the maple tree's `kfree_rcu` frees never finished while one task looped, so 100,000 `mmap` and `munmap` pairs killed the machine; the mark now runs uncapped (4 of 4 at 100,000, 1 of 1 at 200,000), at about 6-7 ns per syscall |
| a nommu `mremap` keeps the mapping tree's range in step with the VMA (0035) | a shrink left the old range in the tree and a freed VMA in `/proc/self/maps` (the `maps` probe fails on the old kernel) |
| the path-query counters live in one block exported by address, and `wasm_fs_chain` writes the mount, inode and mode of each prefix of a path in one call, with no sleeping lock and at most 9 links (0036) | the statx hit reads the generation in place and a miss fills in one call instead of one probe per component: hit 58 to 36 ns, forced miss 8,106 to 4,387 ns on paisley-park |
| a program carries its stack ABI in a `gmux.abi` section and `exec` refuses one without the current version with `EPROTO` and a console line (0037, musl 0011) | a program built before the stack change failed with `cannot create state: not enough memory` or a segfault; the exec stub keeps the section, and the `abi` probe passes on the new kernel and fails on the old |
| console output queues in a ring the host drains in one call (0038) | each write was a host call: on paisley-park `seq`'s CPU falls from 503.2 to 338.8 ms (0.673) and `cat`'s from 45.8 to 15.2 ms (0.332), output sha256 equal |
| a copied region's pages are freed in aligned blocks instead of one by one (0039) | process teardown spent its time in `exit_group`; on paisley-park its samples fall from 340 to 154 (9.86% to 4.79% of busy samples, configure run at pool size 8), `mmput` inclusive from 251 to 82, pool8 configure wall from 660.3 to 626.3 ms and busy samples from 3,451 to 3,213, pool8 fork wall from 303.7 to 285.0 ms; `vmlinux.wasm` of the series is byte-equal to the earlier pipeline's |
| a program stub's `gmux.abi` section is read from the bytes `exec` already has (0040) | the check that refuses a program built for another stack layout (0037) reads its section from the buffer `exec` already holds; a failing `execve` costs 0.3-0.5 us, so PATH-search failures were not the spawn path's cost |
| the relay lends its buffers to the host and the host hands them to the response body without a copy (0041) | a 6.9 MB served request's mean CPU falls 13.0% (BusyBox httpd) and 10.6% (lighttpd) on paisley-park, 3 runs of 25 rounds, with a view ceiling of 34.0% and 34.5%; the kernel keeps a lent buffer until the host releases its address, and a release of an address that is not a live buffer frees nothing |
| a non-root exec runs in a memory of its own, and a `kernel.gmux_own_exec` sysctl turns the rule off (0042) | the kernel marks the new address space private after `begin_new_exec` has committed the credentials and before the first mapping, so the image, data, stack and arguments go to a host memory and the uaccess routines reach only that; the rule is the effective uid after the exec, whatever memory the old address space was in, and the auxiliary vector is written with `copy_to_user` instead of `memcpy`; `isolation` 169 checks, the three-mode gate 28 of 28 |
| the IPv4 options of a TCP socket are freed after an RCU grace period, not at once (upstream commit e3f33b0a1d89 [27]; patch 0043 on the 7.0 base, in 7.3 itself) | a retransmitted SYN on another cpu can read `ireq_opt` after the child socket took it; a guest process can set the options (`setsockopt` returned 0 for 3,000 of 3,000 loopback connections on a build with and without the patch), and those connections free real option objects without a crash or a visible memory difference (about 2 MB lost over the loop on both builds); the probe does not exercise the race |
| cache-aware scheduling is left off (0043) | `CONFIG_SCHED_CACHE` is new in 7.3 and on by default; the machine has one host thread and no last-level cache to aggregate on. On native x86-64 a failing exec of a non-ELF file is +15.0% and +18.6% slower with it on and +0.9% and -0.4% with it off; on gmux `execve-enoexec` is +33.5% with it on and +9.6% with it off (30 to 70 samples per arm, bootstrap intervals) |

The host boots the kernel without `nohz_full`. With it, the timekeeping cpu never stops its tick,
so an idle machine woke the host about 220 times a second, and context tracking reads the clock
on every syscall. Without it, every idle cpu stops its tick.

| Node, `build/kernel`                       | `nohz_full`, jiffy `sched_clock` | no `nohz_full`, host `sched_clock` |
| ------------------------------------------ | -------------------------------- | ---------------------------------- |
| host waits per idle minute                 | 13,588                           | 264-290                            |
| 50 MB `sha256sum` pipe                     | 649-661 ms                       | 644-669 ms                         |
| `getpid` / `stat` / open+read+close, ns    | 47 / 189 / 399                   | 27 / 163-168 / 319-333             |
| cpu time of a 14-15 ms `nanosleep`         | 0 or 10 ms, by where a jiffy fell | 0.15 ms                            |

`scripts/kernel/unbuilt-syscalls.ts` lists the syscall numbers whose table entry is still
`sys_ni_syscall` in a build. Each returns `ENOSYS`, and `tests/c/posix.c` checks every one:

| syscalls | why they are not built |
| --- | --- |
| `mprotect`, `remap_file_pages` | there is no MMU to enforce a protection; musl's thread code already accepts `ENOSYS` from `mprotect`, and Katybug keeps page protections for foreign guests itself |
| `process_vm_readv`, `process_vm_writev`, `userfaultfd`, `process_madvise`, `mseal`, `map_shadow_stack` | MMU-only in Linux |
| `mbind`, `get_mempolicy`, `set_mempolicy`, `set_mempolicy_home_node`, `migrate_pages`, `move_pages` | there is one memory node |
| `swapon`, `swapoff` | nothing can be swapped without an MMU |
| `init_module`, `finit_module`, `delete_module`, `kexec_load`, `kexec_file_load` | code arrives only with the deployment: a Worker cannot compile a module or boot a second kernel |
| `bpf`, `perf_event_open`, `seccomp`, the three `landlock_*` and three `lsm_*` calls | no BPF, PMU, syscall filter or LSM; the WebAssembly sandbox and the page owner table do the isolating |
| `add_key`, `request_key`, `keyctl` | no keyrings, and nothing here uses one |
| `io_uring_setup`, `io_uring_enter`, `io_uring_register`, `cachestat` | switched off in linux-wasm's defconfig and not measured on this kernel; `epoll` serves every program here |
| `fanotify_init`, `fanotify_mark` | not built; `inotify` is |
| `quotactl`, `quotactl_fd`, `acct` | no disk quotas and no process accounting |
| `pkey_alloc`, `pkey_free`, `pkey_mprotect` | no memory protection keys |
| `rseq`, `rseq_slice_yield` | the arch has no restartable sequences, and musl does not use them |
| 18, 42 | numbers Linux retired (`lookup_dcookie`, `nfsservctl`) |

### Linking User Programs

linux-wasm's `tools/fake-llvm/clang` treats a command as a link only when some argument starts with
`-l`. A link of `libz.a` or of sources alone gets none of its linker flags, and came out as a module
of 1,547 bytes (zlib's `minigzip`) or 1,797 (sqlite) with no entry. Its linker flags include
`--import-undefined`, so a missing function becomes an import and every autoconf function probe
passes: jq detected `gamma`, dash `killpg`, curl `_fseeki64`, xz `capsicum`. Its musl `crt1` defines
a strong three-argument `main` that forwards to `__main_argc_argv`, so an `int main(void)` program
links with no entry and a three-argument `main` is a duplicate symbol.

`scripts/cc-strict` is the CC that fixes all three. It links with `src/gmux/crt1.c`, links once to see
which `main` the program exports, generates `__gmux_main` for it, relinks with `-lc`, and fails on any
import outside the set a user program may have: `memory`, `__indirect_function_table`,
`__stack_pointer`, `__memory_base`, `__table_base`, `__wasm_abort`, `__wasm_syscall_0..6`.
`scripts/wasm-imports.c`, a small C tool cc-strict builds with the host `cc`, reads imports and
exports, because the toolchain's `llvm-nm` and `llvm-objdump` cannot parse the final modules.
`main(void)`, `main(argc, argv)` and `main(argc, argv, envp)` programs built this way all run in a
booted kernel.

### setjmp and longjmp

musl's wasm port shipped `setjmp` returning 0 and `longjmp` calling `abort()`. `cc-strict` now
compiles every program with LLVM's wasm exception-handling lowering (`-mexception-handling -mllvm
-wasm-enable-sjlj`) and links its runtime, `src/gmux/sjlj.c` and `src/gmux/sjlj-tag.S`. LLVM 18 emits
the Emscripten [28] ABI: `saveSetjmp`, `testSetjmp`, `getTempRet0`, `__wasm_longjmp`, and the tag
`__c_longjmp`, which nothing else in the link defines and which clang 18 crashes on as file-scope asm
in C. Only functions that call `setjmp` are instrumented. The lowering matches calls named `setjmp`
and `_setjmp` but not `sigsetjmp`, so `src/gmux/include/setjmp.h` routes `sigsetjmp` through
`setjmp` and restores the saved mask on the second return, as musl's own `sigsetjmp` does.

In a booted kernel: a `longjmp` from ten frames down, three nested `setjmp` frames, and `siglongjmp`
out of a `SIGUSR1` handler with the mask restored all return correctly. The handler case unwinds
through `wasm_user_mode_tail`, which is safe because the kernel's syscall epilogue has already reset
its stack pointer. Signal delivery also called `__set_tls_base` unconditionally, and only programs
that link musl's clone code export it, so a small program could not take a signal at all.

### vfork

A wasm function cannot return twice, and a linux-wasm process's frames live on the host's JSPI stack,
not in the process's memory, so the child of a `vfork` can only run on the stack that holds the
parent's frames. `src/gmux/include/unistd.h` makes `vfork()` a `setjmp` in the caller, and
`src/gmux/vfork.c` does the rest with the host:

| step | where it runs |
| --- | --- |
| the parent's `clone(CLONE_VM \| CLONE_VFORK)` | a fresh host stack, as the parent; it waits there for the child |
| the child, from `vfork()` returning 0 to its `execve` or `_exit` | the parent's own stack, as the child task |
| the child's `execve` or `_exit` | a fresh host stack, as the child, so no kernel frame of it sits on the parent's |
| the parent's return | its clone returns the pid, and the shared stack `longjmp`s to the `setjmp` with it |

The host recognizes the child when it first returns to user mode: it starts on exactly the stack
pointer the parent's clone passed, and without an MMU no two processes share a stack address. The
task that switched to it says nothing, because a new task can start on any cpu. A child that dies
holding the stack (a signal, or `exit()` instead of `_exit()`) is unwound by an exception the host
throws with the program's exported `__c_longjmp` tag. A failed `execve` returns its error to the child
on the shared stack. In a booted kernel an unmodified C program's `vfork` runs `execve` of
`/bin/echo`, `_exit(7)` and a failed `execve` (`ENOENT`) with the right status each time. A checkpoint
refuses while a vfork is in flight.

### fork

A program built with resumable frames forks. The child gets a memory of its own holding a copy of
the parent's mappings (kernel patch 0015, musl patch 0008), and the parent's frames, spilled once,
resume in both. `tests/c/fork.c` (a fork 40 frames deep, a pipe, fork then exec, a forking server
whose handlers fork from a fork child) passes in Node and deployed on Free; dash and `make -j2` pass
in Node. The copy is eager rather than copy-on-write, and a forked child cannot share memory with
other processes.

### dlopen

`src/gmux/dl.c` sends a library's bytes to the host (`src/worker/machine/dl.ts`), which instantiates
the precompiled side module registered under their hash into the calling process: data in memory the
process allocated, functions on its table, imports from the program's exports. zlib 1.3.1 built with
`-shared` loads through `dlopen` and prints what the same program prints natively against the same
zlib (`tests/c/dl.c`), in Node and deployed on Free. perl's 51 core XS extensions build as side
modules, 34 of 34 probed ones load and print what native perl prints, and curl's `runtests.pl`
runs its first test against `sws` and reports 1 of 1 OK (Node only). An unregistered library is
refused with the library, the process and the reason, since a Worker cannot compile code at
run time, and so are ELF objects and executables; the refusal is recorded, and nothing interprets
a recorded miss yet.
Threads created after `dlopen` see the library, and snapshots carry it.

### Stacks

A process starts on a stack of 128 KiB (a mapping of exactly 32 pages; the arguments are mapped
apart and the tables' address sits in the stack's last word). The host's guard reserves the bottom
4 KiB for leaf functions that carry no check, so frames past 124 KiB, less the start-up frames,
move to a 1 MiB segment. The stack then grows in 1 MiB segments up to `RLIMIT_STACK`, where an
overflow is `SIGSEGV` instead of a write into the heap below. Each frame allocation is checked by one
unsigned compare, which costs 2.4% on gawk, 1.8% on sed and nothing measurable on Lua (11 rounds); a
first form that checked every stack pointer write cost up to 7.6%.

### Syscall Dispatch

linux-wasm dispatched a syscall by casting the handler to a function of as many arguments as
userspace passed, and wasm's `call_indirect` traps unless the types match. musl's `pause()` is
`ppoll` with four of its five arguments; its futex calls pass three or four of six; each trapped in
the kernel. `arch/wasm/kernel/syscall_adapters.c` is generated by `scripts/kernel/syscall-adapters.ts`
from the preprocessed syscall table and a built kernel: a handler's real type comes from the binary,
not its prototype, because `SYSCALL_DEFINE`'s alias leaves only `__se_sys_x` in a wasm build, an
unbuilt syscall is `sys_ni_syscall`, and wasm32's `rt_sigreturn` takes no arguments whatever
`syscalls.h` declares. Seven call shapes cover all 319 table entries. The adapters reference no
`sys_*` symbol, so rebuilding with them changes no handler's type; `scripts/kernel/adapters-check.sh`
regenerates after a config change until the file is a fixed point.

### Path-Query Cache

With `MachineOptions.syscallCache`, a statx of an absolute path can be answered by the host without
entering the kernel. The syscall router asks a plain host import first, which hashes the path in
place and returns the stored answer when the kernel's path-query generation and the task's view are
what they were; otherwise the call goes through the hook to the kernel, and the answer is kept.
Kernel patch 0022 gives both. `wasm_fs_gen` counts every mtime and ctime store, every atime that
changes and every size change of a file, directory or symlink on the root filesystem, every change
to the mount tree and every chroot. `wasm_fs_view` is the task's root dentry when its lookups depend
on nothing but the path: it may search every directory, resolves in the first mount namespace and
has its root on that filesystem. The host keeps success, ENOENT and ENOTDIR only, never an answer
about a device, fifo or socket, and never one whose lookup ended off the root mount (a proc or sysfs
answer changes with no timestamp moving). A hit skips the kernel's syscall entry, so a signal pending
for the task waits for its next real syscall or fuel yield.

Each rule answers a case the check below caught:

| generation first counted | what it missed or cost |
| --- | --- |
| every timestamp store, any filesystem | a shell loop kept 0 answers: the console and `/dev/null` move their times at every write |
| root filesystem only | device nodes live on the root filesystem here, with the same effect |
| file, directory and symlink stores only | 651 invalidations in 200 `ls -l`: relatime stores an unchanged atime while it is not newer than the ctime |
| atime only when it changes | a write in the same clock tick as the last grows a file with no time stored: a stale size (the check failed, 1 mismatch) |
| plus every size change | exact |

`experiments/syscall-cost/scripts/cache.ts` runs a mutation script with the cache off, on, and in
verify mode, which asks the kernel every time and compares with what the cache holds: create, write
in one tick, chmod twice in one tick, rename, remove, symlink, mkdir over a removed file, a tmpfs
mounted over a directory and removed, and `/proc` paths. The transcripts are byte for byte equal, and
94,030 verified answers had 0 mismatches.

| measure (this Mac, Node) | kernel | cache |
| --- | --- | --- |
| `stat` of one path in a loop (`cost.ts`) | 166 ns | 110 ns, 59,997 hits in 60,022 calls |
| `ls -l /bin`, 1,000 times | 484-497 µs each | 499-530 µs each, 87,000-88,000 hits and 6,200-6,800 refills |

A hit saves ~56 ns; a miss goes through the Suspending hook and costs several microseconds, so the
cache pays only above roughly 50 hits a miss. The kernel's own statx of a cached dentry is already
cheap, and `ls -l` still invalidates everything about 70 times in 1,000 runs for a reason not yet
found. The option stays off.

The unexplained invalidations were atime stores on the `/bin` symlinks (relatime removes 88% of the
misses). Patch 0029 counts path-query changes by inode number as well, and the host keeps each fill
on the counters of the inodes its path crossed (`wasm_fs_gen_at`, one probe per component). Against
the whole-tree generation the hit rate under a churn workload goes from 3.4% to 96.1%, and
`cache.ts` stays exact (0 mismatches, 5 of 5 paisley-park samples on both kernels, every kernel and
host mutant caught). Still no win at today's costs (paisley-park, microseconds per iteration):

| workload | cache off | cache on, per-inode guard | cache on, `RELATIME=1` |
| --- | --- | --- | --- |
| churn | 847 | 961 | not measured |
| `ls -l /bin`, 1,000 times | 688 (682.5 in the relatime run) | 751 | 638 |

An exec costs about 38 us more with the cache on whether or not it stats anything (mechanism not
isolated), which is larger than anything the guard wins back. The hit itself is cheap: the router
and the statx hit are compiled from C and wat (`src/gmux/core/router/`), and on paisley-park a hit
takes 34 ns where the old hand-assembled one took 97-109 ns and the kernel's statx takes 480 ns
(`experiments/syscall-cost/scripts/hit.ts`); `ls -l` with the cache off and on is equal. The table
is bounded: 2 MiB, 2-way, paths up to 223 bytes. The router instance adds 0.8 us and the statx
instance 2.7 us to an exec. The new router replays 947,520 calls against the old one with 0
mismatches.

Patch 0036 puts the counters in one block the statx hit reads in place and fills a miss with one
`wasm_fs_chain` call (the mount, inode and mode of each prefix of the path, no sleeping lock). On
paisley-park (cpus 10 and 22, 3 runs of 20,000 for the hit and miss, `ls` over 5 rounds; four of the ten
`ls` samples read 0.60-1.03 busy cores outside and the medians with and without them agree) a hit takes
36 ns against 58 on the control kernel (-38%), and a forced miss with fill 4,387 ns against 8,106
(-45.9%; the kernel's own statx is 494 ns on both). An `ls -l /bin` loop of 1,000 with the cache on is
9.9% faster than with it off on the new kernel (684.6 against 759.7 us per iteration, 11.0% on the
control), and the churn loop is 11.4% slower with the cache on (997.8 against 895.8), so the cache
still loses to off when files change between lookups. The init script remounts the root with
`relatime`, since a read that stores an atime on every file would end every cached answer; both arms
boot with it, so the cost with `relatime` off on the new kernel is not measured.

A process start costs 94.8 us of host time for BusyBox on the micro-rig: `WebAssembly.Instance` 63.5,
the environment 12.7, the router 11.2 and queries 6.7. Reusing a finished process's instance
(`recycleInstances`, default 8, a reset costs 4.1 us) takes the instantiation samples to 0 and the busy samples of a
configure-shaped run down 57.4% (8,483 to 3,616 samples) and of a fork and exec loop 64.8% (4,241 to
1,491); 300 fork and exec pairs take 43.3 ms against 124.6 (36 samples, 3 rounds, all kept). It
engages on shared-instance builds only: the production site registers the plain BusyBox, and Katybug
and asyncified or evacuable builds cannot be reset. A failing `execve` costs 0.3-0.5 us, so the PATH-search failures of a shell are not what spawn costs.

Registering the share build of BusyBox (`busyboxShare`) takes a finished process's instance back
into use on rigs and on fresh machines that never checkpoint. Against today's registry on paisley-park
(36 of 36 samples, quiet 0.03-0.27) it cuts busy samples 59.1% on the configure-shaped run and 64.5%
on fork and exec, wall 65.3% and 69.2%, and 300 fork and exec pairs by 61.6%; the six instantiation
leaves fall from 42.0% and 45.3% of busy samples to 25.0% and 29.9%, and `new Instance` runs 6 times
where it ran 10,830. Preparing instances ahead while the pump idles (`prefillInstances`, off by default)
is inside the spread on every cell but one (1.2% lower, unexplained). The production build's ceiling is
41.2% and 44.6% of busy samples, and no site path takes the share build, because the site checkpoints on
a schedule. An asyncified instance costs 61.5-65.3 us to create against 59.0-67.2 us for the share
build on the micro-rig, not the 100-200% more that had been assumed.

### Threads

Pthreads never worked on linux-wasm. Its variadic `__clone` read the TLS and clear-tid arguments only
under `CLONE_CHILD_SETTID`, and `pthread_create` passes `CLONE_SETTLS | CLONE_CHILD_CLEARTID` without
it: every thread started with `pthread_self()` = 0 and no clear-tid address, `pthread_join` never
woke, and the last worker's exit ended the process with status 0, which read as success. The musl
patch in `src/musl/patches/` reads each argument its flags use. Four threads counting 40,000 times
under a mutex and a condition variable, with `join`, are exact in a booted kernel.

libc-test's 24 pthread tests pass 20 on Free. The other four needed `fork` or a real `PROT_NONE`
when they were run, which was before `fork` landed. Six musl and kernel defects were fixed on the
way: per-thread TLS, the `siginfo` offset, cancellation points, the `ucontext_t` layout,
detached-thread exit, and signals to a spinning thread.

### Signal Handlers

Handlers ran from inside `wasm_user_mode_tail`, a plain JS import, so a handler that blocked could
not suspend: a `SIGALRM` handler that sleeps threw `SuspendError: trying to suspend JS frames`. The
import is now `Suspending`, and the handler runs through `WebAssembly.promising` on a stack of its
own; its blocking syscalls park it like any code, and its sigreturn ends it with the same trap as
before. A checkpoint taken while a handler is parked unwinds the handler's stack first, then the
frames it interrupted through `wasm_user_mode_tail`; a restore rewinds them in the other order. A
nested handler, or one entered from a user-mode interrupt, still refuses.

### Package Census

Round 14, 48 recipes (`scripts/census.sh`, in `docker/census.Dockerfile`'s image), strict link
check, libraries installed into a per-run prefix so later packages link against them. 24 programs and
7 libraries build, against 15 in round 9. What moved them:

| change | packages it moved |
| --- | --- |
| cc-strict gives every mode the target's headers, `-fPIC` and `-shared`: configure preprocesses with `$CPP $CPPFLAGS` and no `CFLAGS`, so its probes had read no target headers | coreutils, findutils, tar, patch (gnulib found no `PATH_MAX`, skipped `chdir-long.c` and still called `chdir_long`); curl (no non-blocking method) |
| `GMUX_TARGET_RUN`: a configure's test programs run on gmux through `scripts/wasm/target-run.ts`; ssh and scp shims serve perl's Cross/run | nginx; perl's Configure completes |
| wasm-ld put archive members' local symbols in its lazy table (llvm patch 0001); gmux's `dlopen` archive, first on every link line, has statics named `error` and `fail` | bison and sed, broken since the `dlopen` archive arrived |
| `__dlsym_time64`, the name musl's `dlfcn.h` gives `dlsym` | redis, openssh, python |
| redis's `__attribute__((__common__))` crashes clang's wasm backend; the recipe declares those pointers weak | redis |

`scripts/wasm/config.site` holds the autoconf answers that recipes used to carry, and
`scripts/wasm/toolchain.cmake` builds lighttpd. perl's interpreter builds (3.5 MB) and keeps 96 libc
symbols for its extensions, 51 of which build as side modules (see dlopen). systemd v262
builds as one static wasm32 module of 6,555,741 bytes. The kernel now has cgroup2 (patch 0028), and
its fibers run each on a thread with a futex handoff (stacks capped at 256 KiB, because 8 MB each
fails at about 11 fibers in a 256 MB machine): systemd's own fiber tests pass, 74 of 74, and no fiber
is created at boot. As PID 1 it freezes at its first mount, because it is built without libmount;
with a hand-written mount-option table (not shipped) it reaches `default.target` and its main loop in
1.3 s of machine time (a smoke figure), and a service then fails because `F_ADD_SEALS` on a memfd
returns `EINVAL`. nano and tmux now configure and stop at unresolved ncurses data symbols.

| result | packages |
| --- | --- |
| built, links with only the allowed imports | zlib, bzip2, sqlite, jq, GNU make, dash, sed, gawk, gzip, bison, lighttpd, dropbear, openssl, mbedtls, Lua, coreutils, findutils, tar, patch, curl, nginx, redis, openssh, CPython |
| library built | ncurses, readline, libevent, pcre2, expat, libxml2, jansson |
| needs a primitive the host lacks | libffi (no non-Emscripten wasm32 port) |
| needs a source patch | xz (`mythread_sigmask`); grep, diffutils, m4 (gnulib's `sigsegv` has no wasm stack-VMA code); bash (a `config.h` type) |
| recipe or build system | less, htop, vim (configure does not accept the ncurses build); nano, tmux (ncurses data symbols unresolved at link); zstd, lz4 (the program's own library symbols unresolved); git (`--allow-multiple-definition`); perl (dynamic XS extensions); file (runs its own binary to build `magic.mgc`) |

The dash build drops `--enable-static`, which adds `-Wl,--fatal-warnings`. autoconf's `char f()` probes
are a signature mismatch in typed wasm, so under fatal warnings every such probe fails.

`EXTRA_CFLAGS=-msimd128` builds the same set with autovectorization (217 to 3,047 SIMD instructions
per program). Against the plain build, 5 rounds, arms interleaved: Lua 1.020, gzip 0.992, bzip2
0.991, sqlite 0.986, sed 0.987, gawk 0.997, inside the ~3% noise, at 0.1-2.8% more bytes. For
scalar programs a SIMD build buys nothing; SIMD pays where a kernel is written for it.

### Upstream Suites

`tests/suites/lua.sh` builds the same Lua 5.4.7 source with musl on a native Linux host and runs its
suite file by file there and in gmux, then prints both columns. gmux passes 30 of 32 on Free and
native musl 29 of 32, and the two agree on 31 files: `big` and `literals` fail on both, and
`heavy.lua` fails natively under the container's 2 GB cap. The suite found three defects on the way:
the 128 KiB stack overflowing into the heap, a wall clock stuck in 1970, and a missing `/tmp`.
libc-test's pthread suite is under Threads.

GNU coreutils 9.5's own suite (516 tests, `tests/suites/coreutils-gmux.ts`) passes 336 of 516 under
Katybug in a machine of 1,200 pages (94 FAIL, 13 ERROR, 70 SKIP, 3 TIMEOUT, 0 LOST), where native
passes 353 of 516. The previous run passed 329 of 510; the 10 tests that moved to PASS are a name
for uid 0 and `getent` in the image, getpriority, setpriority, mknod and mknodat in Katybug, and
three (`factor-parallel`, `od-endian`, `abmon-align`) that passed this time without a traced cause. The remaining 36 that differ from native are one
file system where 14 tests need two, no mounts, `/sys/kernel/profiling`, `O_NOATIME`, memory
exhaustion at 1,200 pages, two untraced failures (`dd/sparse`, `misc/yes`) and tests that pass in
gmux and fail natively. `misc/arch` passes once the coreutils tree is rebuilt with `arch`.

At 800 pages the machine passes 2 of the first 140 tests (113 `invoked oom-killer` lines): the
holders of an 800-page machine at its first out-of-memory are 1,591 + 2,425 + 2,360 + 134 + 5,534
+ 198 + 414 = 12,656 pages, and the largest is the 64 cpu slots, about 1,000 pages at 25-34 pages a
slot. Trimming a decoded block's op and pc arrays takes a lone `bash` guest from 1,336 to 936
pages; with that and a kernel of 32 cpu slots (a patch that is not installed, +1,077 free pages at
boot) the suite passes 302 of 516 at 800 pages, with 56 oom-killer lines left, 8 TIMEOUT and one
machine that ended silently (18 `ls` tests lost). Without the trim, 64 slots pass 0 of 40.

### Language Runtimes

JavaScript engines and Go were tried on `wasm32-linux` and, as upstream binaries, through Katybug. The
JavaScript workload (`experiments/js-engines/src/bench.js`) prints seven checksums: `fib(27)`, a
200,000-element `map`, `sort` and `reduce`, a 1.19 MB `JSON` round trip, a 100,000-character string
build and a `matchAll` pass.

QuickJS 2024-01-13 [29] builds for `wasm32-linux` in 15 s as a 4.4 MB module and runs five of the
seven lines equal to native; the sixth runs out of memory at the 64 MiB guest cap. V8 through Node's
source tree [30] does not configure for wasm32: `--dest-cpu=wasm32` is not a valid CPU, and V8's
`build_config.h` has no wasm branch. JavaScriptCore with its C loop interpreter (WebKitGTK 2.54.2
[31]) configures for x86-64 (2,670 build steps for `jsc`, not built) and stops at ICU on wasm32, where
the tree has no ICU of the required version 70.1. libc++ and libc++abi build for `wasm-linux-musl` and
a program that allocates nothing runs, but a program that calls `operator new` leaves the allocator's
symbols unresolved in the shared-module link the toolchain uses. Through Katybug, a static `-O0`
QuickJS starts in 59 ms against 1.793 ms for a native start (32.9 times, 5 of 5 samples; the clocks
differ, a bare process against a typed command in a booted machine), runs three of the seven parts
equal to native, and stops at the first 200,000-element array fill on `movntdq` (66 0F E7), which
Katybug's SSE decoder does not handle. The `-O1` and `-O2` static builds fail at startup on a path not
located. `node --jitless` v26.10.0 [30] runs the workload natively with output equal to QuickJS's; it
is a 149.7 MB dynamic binary, 2.3 times the guest memory cap.

Go 1.27.3 [32] has no `linux/wasm` target and no `wasm32` architecture. With the pair allowed in a copy
of the tree, the first package to build fails on missing syscall definitions, and after two small
fixes `runtime` fails with 913 error lines and 66 undefined names. TinyGo 0.44.0 [33] runs goroutines,
its `net` is a stub (`Netdev not set`) and `os/exec` fails at run time. A Go program, `gobench`
(1,000 goroutines passing a token 200,000 times, 50 TCP clients with 1,000 round trips, 400
`os/exec` runs, 200,000 `sha256` rounds, `experiments/go`), built for AArch64 runs the goroutine and
`sha256` sections under Katybug with output equal to native: `r` 117.7 [116.0-118.9] and 394.8
[393.9-398.1], five samples, against the amd64 build run natively (a cross-ISA ratio, since there is no
native AArch64 host). Its TCP and `exec` sections stop at `epoll_create1` and `eventfd2` returning
`ENOSYS`. The amd64 build hangs in every section at `rcr $1,%rbx`, which Go emits for a division by a
constant and Katybug does not decode. The `wasip1` build under Node's WASI runs the goroutine section
in 83.3 ms against 20.5 ms native and the `sha256` section in 76.2 ms against 11.0 ms, one sample
each, a different binary on a different engine.

---

## Defect Classes

**An instrument that manufactured the effect it measured.** A curl per request stalled 35.04 s on TCP
connect from the client (`time_connect`), the object went idle past eviction, and the next request met
a new instance. 18 of 18 "replacements" in one run were that. They read as platform behaviour until
the connect time was logged. Rigs use one keep-alive client.

**A silent reset.** An object over its memory budget answers the current request and is gone before
the next, with outcome `ok` and no exception in the tail. Instance-count exhaustion looked like "an
event that ends with a CPU-bound job", then like "pipes", then like "fuel". Eight arms separated
them. Any "replaced after X" finding needs an arm that holds X constant and varies the process count.

**A link test that cannot fail.** A toolchain that imports every undefined symbol turns autoconf's
link probes into constants, so configure output was wrong in both directions: false successes that
broke the build later, and compile errors in code configure should have skipped. `cc-strict` makes
the link fail where the runtime would.

**A reading taken from survival instead of headroom.** The JSPI rig parked 20,000 deep stacks, the object
answered, and the conclusion "stacks are not charged" was written down. Survival says the limit was
not crossed; only a ramp beside the parked stacks says what they cost. The ramp showed they cost
~10-14 KiB each.

**A sentinel inside the range of real values.** An idle deadline was saved as time remaining, with
-1 meaning "none". A deadline already overdue at checkpoint time also came out negative, restored as
"none", and that CPU's timer never fired again; the restored shell looked dead in 1 of 2 runs. "None"
is now null and overdue is 0. A sentinel needs its own type, not a value the data can reach.

**A clock that stands still while code runs.** A deployed Worker's `Date.now()` returns the same
value for the whole of one event's execution. The kernel took that as its clock, so time froze inside
every event: a background job corrupted the shell's heap and `^C` could not interrupt a busy loop.
It read first as a defect in the asyncified kernel, because the crash only showed up deployed. A plain-kernel arm
crashed too, and a frozen clock under Node reproduced it offline. Any host clock gmux hands a guest has
to move forward on its own when the host's does not.

**A stack sized for a demo.** linux-wasm maps two pages for a program's stack and puts brk at the
bottom of the same mapping, and mallocng takes its metadata from brk. BusyBox never went deep enough
to notice. Lua's error path inside a coroutine under `pcall` did, and aborted in `free()` with the
heap's metadata record full of stack addresses. The allocator's record was intact at `setjmp` time
and overwritten by the time `longjmp` ran, which ruled out the new `setjmp` runtime; the stack
pointer 0x23c bytes above the record named the cause.

**Two limits a no-MMU kernel hides.** linux-wasm let brk grow from the bottom of the stack mapping
to its top, so musl's allocator extended its metadata straight into the live stack; brk now has no
room and the allocator uses mmap. And every anonymous mmap is one physically contiguous block from
the page allocator, so the default maximum order made 4 MiB the largest allocation any program could
make, with 47 MB free. Order 14 raises it to the kernel's RAM. Both surfaced from one Lua test.

**An upstream loop with no exit.** linux-wasm's `head.S` retried a failed `memory.grow` at the same
size forever, and a boot hung with no output. A retry needs a smaller request or a bound.

**A rig workaround that hid the defect it worked around.** `/dev/null` was a regular file. devtmpfs
does not mount itself over an initramfs, so `/dev` was a plain directory, the boot script's own
`2> /dev/null` created a file, and every later redirect appended to it until the OOM killer ran. Each
probe setup mounted devtmpfs by hand, and the POSIX probe checked only that `/dev/null` was
writable. `/init` mounts devtmpfs now, the setups do not, and the probe checks for a character
device that stays empty after a write.

**A test the optimizer deleted.** A probe mode that allocated memory until `malloc` failed never
read what it allocated, so clang removed the allocations, then assumed the loop left without side
effects would end (C11 6.8.5p6) and dropped the whole branch. The child the probe started for that
mode ran the probe's main path instead, which started another, and the output repeated forever. It
looked like memory exhaustion hanging the machine until the mode was typed at the shell by hand. The
allocations now go through a `volatile` pointer.

**A harness race read as a kernel flake.** The `isolation` probe failed in 7 of 44 runs on the
shared-cpu kernel and 0 of 37 on the control, which read as a defect of sharing cpus. The tty echoed
the typed script into the probe's output. With the echo off the probe fails in 0 of 40 runs. A failure that appears on one arm only needs a matched sample
before it is attributed to the arm.

**A table read with its columns swapped.** The first write-up of the scheduler comparison read the
core's and the TypeScript scheduler's columns from an earlier run the wrong way round and concluded
the core was slower; the earlier run had it 4.7-7.5% faster and the new one has it at parity. The
review found it by recomputing each ratio from the table's own cells.

---

## Measurement Rules

1. **An absolute CPU figure comes only from `cpuTime` on a deployed Worker or object**, read from
   `wrangler tail --format json`. The clock does not advance during synchronous wasm, so an in-process
   delta reads zero.
2. **State n and a spread**, and give the instrument in the table.
3. **One keep-alive client per rig.** A fresh connection per request adds a random 35 s stall and an
   idle eviction.
4. **Fresh object names meet first placement.** A measurement that must not see it burns ~1.3 s first
   and confirms the instance changed.
5. **A limit is read by ramping to it beside the thing under test**, not by showing a workload
   survived.
6. **Deploy only to the Free account, tear down after the run, and verify the baseline**: no Workers,
   no Durable Object namespaces, two KV namespaces.
7. **paisley-park runs capped containers** (`--memory`, `--cpus`) under `~/gmux-rig/` and never
   touches `/hdd` or `/ssd`.

---

## Repository Layout

| path | what |
| --- | --- |
| `src/site.ts`, `src/site-do.ts`, `src/worker/ui/` | Worker entrypoint, the machine's Durable Object, the terminal page |
| `src/worker/machine/` | the machine host: the JSPI pump, checkpoints, the exec registry, `dlopen` (`dl.ts`) |
| `src/sources.json` | pins for linux-wasm, the kernel fork, the LLVM fork, musl, BusyBox and zlib |
| `src/kernel/`, `src/musl/`, `src/busybox/` | patches applied by the pipeline; the kernel's are GPL-2.0-only |
| `src/gmux/` | the C runtime linked into user programs: `crt1`, `setjmp`/`longjmp`, `vfork`, `dlopen` |
| `src/gmux/katybug/` | the x86-64, AArch64 and wasm frontends to the IR, its interpreter and plan, Linux syscalls and signals |
| `src/llvm/patches/` | toolchain fixes the pipeline applies before building LLVM (wasm-ld's lazy archive symbols) |
| `src/worker/placement.ts` | spending a new object's first-placement replacement before a machine exists |
| `src/worker/durable.ts`, `src/worker/schedule.ts`, `src/worker/keeper.ts`, `src/worker/machine/router.ts` | write-back checkpoints and exact file syncs in SQLite; the adaptive interval and the one alarm; the site's restore, checkpoint and wake policy; the syscall router that hands the sync calls to the host |
| `src/worker/site-machine.ts`, `src/worker/bootstrap.ts`, `scripts/bootstrap.ts` | the site's machine options, shared by the site and the image builder; the bootstrap image's format and lazy reader; the build step that takes the image |
| `src/rootfs/` | files the pipeline lays over linux-wasm's initramfs (`/init`, the `binfmt_misc` registrations) |
| `scripts/build-linux.sh`, `scripts/build-kernel.sh` | the reproducible pipeline (in Docker on a Linux host), and the step that stages its output into `build/` |
| `scripts/cc-strict`, `scripts/wasm-imports.c` | the strict CC for user programs, and its module reader |
| `scripts/ts`, `scripts/pin.ts` | runs a build script under bun or node, and prints one pin from `src/sources.json` |
| `scripts/wasm/` | module passes: fuel, stack checks, store guards, exec stubs, shared instances, export trimming |
| `scripts/payload.ts`, `release-payload.ts`, `hydrate.ts` | the build payload: `build/` packed deterministically, and a pinned one (`build.lock.json`) downloaded and verified file by file |
| `src/index.ts`, `scripts/package-kernel.ts`, `scripts/sbom.ts` | the npm package's entry, the kernel files it ships, and each release's SPDX bill of materials |
| `docker/`, `scripts/smoke.ts` | the image that runs the site under workerd, and a check that drives a running site's terminal protocol |
| `tests/unit/`, `tests/fixtures/` | the gate suite (`bun run test`) and the toy kernels and programs it drives |
| `tests/c/` | C probes booted in a machine (`tests/c/run.ts`) and Katybug's native checks (`tests/c/katybug/`) |
| `tests/suites/` | upstream suites (libc-test, Lua) against a native reference |
| `experiments/<topic>/` | one directory per measurement: a probe Worker, its `build.sh` for ignored inputs, and `scripts/` drivers |
| `experiments/jspi-parks/` | JSPI across instances; also the toy kernel/process machine the other probes import |
| `experiments/residency/`, `event-quanta/` | residency by socket kind and the two-socket design; quanta, first placement, fuel shapes |
| `experiments/object-memory/` ... `sparse-checkpoints/` | the memory budget, asset fetches, checkpoint strategies |
| `experiments/machine-checkpoint/` | the Asyncify handoff probe, and the whole-kernel checkpoint test over the boot rig's host |
| `experiments/boot/` | the kernel host's Worker (it re-exports `src/worker/machine/`) and the Node boot script |
| `experiments/quanta-job/` | the multi-event job and process-count drivers, run against the boot rig's Worker |
| `experiments/network/`, `dirty-tracking/`, `codegen/`, `publication/` | sockets, dirty-page tracking, startup compile and packs, deploys against live machines |
| `experiments/evacuation/`, `mmu/` | resumable frames (`evacuate.ts`) and the control-flow checkpoint matrix; the software MMU bench and lazy restore |
| `experiments/console-interrupt/`, `syscall-cost/` | host calls and input latency of the console; host time per syscall |
| `experiments/exec-stubs/` | guest memory, exec time and image size with full executables against stubs in the rootfs |
| `experiments/write-back/` | per-quantum checkpoints against write-back on Free and under Node, the durability check (fsync, `O_SYNC`, `msync`, close, `sync`), the keeper under Node, and the deployed site's restore drive |
| `scripts/tail.ts`, `scripts/probe.ts` | the `wrangler tail` parser and the gate drivers' shared client |
| `scripts/census.sh`, `docker/census.Dockerfile` | the package census, and its image (the toolchain with node, wabt, pkg-config and unzip) |
| `scripts/wasm/config.site`, `toolchain.cmake`, `target-run.ts`, `target/` | autoconf answers for the target, a CMake toolchain file, and running a configure's test programs on gmux (`GMUX_TARGET_RUN`, ssh and scp for perl) |
| `scripts/kernel/unbuilt-syscalls.ts`, `adapters-into-patch.sh` | the syscalls a build leaves unbuilt, and regenerated syscall adapters put into patch 0004 |
| `experiments/katybug-profile/` | Katybug against native x86-64: timings, a CPU profile by phase, and Katybug built per flag set (`variants.sh`) |
| `experiments/aot-oracle/` | hot blocks lifted to C and compiled into Katybug, attached by exact IR match; native attribution arms |
| `experiments/interp-topology/`, `promotion-ladder/` | wasm3 against Katybug's IR interpreter, hosted and native; zlib with its hottest functions promoted to native code |
| `experiments/reenter/` | native-to-interpreter re-entry, the all-native endpoint against the untouched module, and open ladder rungs |
| `experiments/event-batching/`, `serving/` | the console ring and the host calls of a console workload; the guest's HTTP server through the site, its stream and body limits, and the send path |
| `src/gmux/core/`, `scripts/build-router.sh`, `scripts/wasm/router-modules.ts` | the host runtime in C (syscall router, statx hit, scheduler core), built into `build/router` and loaded as one `runtime` option |
| `src/worker/serve.ts` | the site's HTTP serving, with the open-stream cap and the request-body bound |

---

## Verifying the Tree

```sh
bun install
bun run typecheck
bun run test          # the gate suite, toy kernels only
bun run format:check  # clang-format and prettier
bash tests/c/katybug/wasm-ops.sh  # Katybug's wasm frontend against V8 (needs a C compiler and wabt)
```

The probes boot the real kernel from `build/`, which is not committed. Either download a release's
build (`bun run hydrate`, checked against its `SHA256SUMS`) or build it on a Linux host with Docker
(`scripts/build-linux.sh <new dir>`, then `scripts/build-kernel.sh <dir>/out`). CI does the second on
every push: `build.yml` runs the pipeline from source with the LLVM toolchain cached by its pins,
stages the result, uploads it as the `gmux-build` artifact, and the probes, the snapshot package and
the dev image all use that artifact (`bun run hydrate --from=payload/gmux-build.tar.gz`).
`build.lock.json` pins the payload a cut release ships. Then:

```sh
node --no-warnings --experimental-strip-types tests/c/run.ts            # every probe
FROZEN=1 node --no-warnings --experimental-strip-types tests/c/run.ts   # a clock that stands still
SHARE=1 node --no-warnings --experimental-strip-types tests/c/run.ts    # one instance per program
node --no-warnings --experimental-strip-types tests/c/katybug/transcript-gmux.ts  # amd64 userland
```

Katybug's native checks need a Linux x86-64 host for the reference side (`tests/c/katybug/run.sh`,
`ops.sh`), and the checkpoint matrix needs the boot rig staged
(`experiments/boot/scripts/stage.sh`, then `experiments/evacuation/scripts/control-flow.ts`).

Every command prints its own total. Run it rather than quoting a count from this document.

---

## References

Numbers appear in order of first use. "Pinned" names the commit or tag `src/sources.json` or a build
script fixes, which is what the build read. "Read as an extraction" means a model's summary of the
page or file was read, not its full text. A date of "n.d." means the year was not checked.

[1] joelseverin, "linux, branch wasm-7.0: the Linux kernel with a WebAssembly architecture port," GitHub,
commit 039e5f3e583f56f329657d1fe9945510dba10f41 on upstream Linux v7.0 (commit
028ef9c96e96197026887c0f092424679298aae8), n.d. Measurements in this report before Oct. 29, 2026 were
taken on that pin. `src/sources.json` now pins branch wasm-7.3 of gmitch215/linux, commit
21201145af28d2e8cef2402e364a942785951f37: the fork merged with stable v7.0.14 and mainline v7.3
(commit c03c1a14507dfaf8b856c2608f9ac216021fc222), plus the port's 7.3 adaptations. [Online]. Available:
https://github.com/joelseverin/linux

[2] WebAssembly Community Group, "WebAssembly Specification," Release 3.0 (2026-11-25), W3C. [Online].
Available: https://webassembly.github.io/spec/core/ (the page's title and version line read through a
fetch tool's extraction, accessed Nov. 28, 2026; the specification's text was not read in full for this
entry)

[3] Cloudflare, Inc., "Limits," Workers, Cloudflare Docs (dateModified 2026-11-25), "Limits," Durable
Objects (dateModified 2026-11-13) and "Pricing," Durable Objects (dateModified 2026-11-13). [Online].
Available: https://developers.cloudflare.com/workers/platform/limits/,
https://developers.cloudflare.com/durable-objects/platform/limits/ and
https://developers.cloudflare.com/durable-objects/platform/pricing/ (each read through a fetch tool's
extraction, accessed Nov. 28, 2026: the Workers page gives 128 MB per isolate "including the JavaScript
heap and WebAssembly allocations", 50 subrequests a request on Free and 10,000 on Paid, 10 ms CPU on Free;
the Durable Objects limits page states no per-isolate memory figure and lists 30 s of CPU per event,
configurable to 5 minutes; the pricing page lists 400,000 GB-s a month then $12.50 a million GB-s, and 1
million requests then $0.15 a million. The limit and price figures in this report are labelled where they
were measured instead of read)

[4] BusyBox project, "BusyBox," tag 1_36_1, commit 1a64f6a20aaf6ea4dbba68bbfa8cc1ab7e5c57c4, pinned in
`src/sources.json`, n.d. [Online]. Available: https://git.busybox.net/busybox

[5] R. Felker et al., "musl libc," v1.2.5, commit 0784374d561435f7c787a555aeab8ede699ed298, pinned in
`src/sources.json`, n.d. [Online]. Available: https://git.musl-libc.org/git/musl

[6] WebAssembly Community Group, "JavaScript-Promise Integration (JSPI) proposal," GitHub, commit
5b247b1026d2f438eefe51914a79f4218cbda9f9 (Jun. 23, 2026, the latest on the default branch when listed;
the proposal text was not read in full for this entry). [Online]. Available:
https://github.com/WebAssembly/js-promise-integration (accessed Nov. 28, 2026)

[7] WebAssembly Community Group, "Binaryen: Asyncify pass," GitHub, `src/passes/Asyncify.cpp`, last
changed by commit 74ff1eb9cc8393f16854014667e540a3ba883b97 (Jul. 21, 2026, the latest commit touching
that file when listed; the file was not read in full for this entry). [Online]. Available:
https://github.com/WebAssembly/binaryen (accessed Nov. 28, 2026)

[8] R. Ierusalimschy et al., "Lua," version 5.4.7, n.d. [Online]. Available: https://www.lua.org/

[9] Free Software Foundation, "GNU Coreutils," version 9.5, built on Alpine 3.20 with gcc -O2 as a static
x86-64 binary by `userland-build.sh`, n.d. [Online]. Available: https://www.gnu.org/software/coreutils/

[10] Free Software Foundation, "GNU Bash," version 5.2.37, n.d. [Online]. Available:
https://www.gnu.org/software/bash/

[11] D. R. Hipp et al., "SQLite," amalgamation `sqlite-autoconf-3460100`, n.d. [Online]. Available:
https://sqlite.org/

[12] D. Stenberg et al., "curl," version 8.10.1, n.d. [Online]. Available: https://curl.se/

[13] Google, "V8 JavaScript engine," as shipped in Node.js v26.10.0 (V8 14.6.202.34-node.34) for the
timed arms, and `d8` 14.6.202.34 (`v8-linux64-rel-14.6.202.34.zip`, 19,826,988 bytes, sha256
7e72cd5061f2a950abf355510187d5599929e08321f5b03b83290c825e717d1d, from
https://storage.googleapis.com/chromium-v8/official/14.6/v8-linux64-rel-14.6.202.34.zip, accessed
Oct. 29, 2026) for the attribution run; the version in Workers is not exposed, n.d. [Online].
Available: https://v8.dev/

[14] J. Gailly and M. Adler, "zlib," version 1.3.1, sha256
9a93b2b7dfdac77ceba5a558a580e74667dd6fede4585b91eefb60f03b72df23, pinned in `src/sources.json`, n.d.
[Online]. Available: https://zlib.net/

[15] Free Software Foundation, "GNU gzip," version 1.13, n.d. [Online]. Available:
https://www.gnu.org/software/gzip/

[16] LLVM Project, "LLVM and clang," 18.1.2 (fork branch wasm-18.1.2, commit
30dfc8fca8c206fa4f483e300937637291f61716, pinned in `src/sources.json`) and 18.1.3 in the CI image,
n.d. [Online]. Available: https://llvm.org/

[17] joelseverin, "linux-wasm: scripts to download, build and run a Linux system on the web using native
WebAssembly," GitHub, commit 3103d5c877a8f6251b4b451c866a46941fd1fab3, pinned in `src/sources.json`,
n.d. [Online]. Available: https://github.com/joelseverin/linux-wasm (repository page read as an
extraction, accessed Oct. 16, 2026)

[18] Cloudflare, Inc., "workerd: the Workers runtime," behaviour observed under `wrangler dev` and in
`experiments/`, n.d. [Online]. Available: https://github.com/cloudflare/workerd

[19] Canonical, "coreutils (noble) package details," Ubuntu Packages, version 9.4-3ubuntu6.3, read
through a fetch tool's extraction of the live index. [Online]. Available:
https://packages.ubuntu.com/noble/coreutils (accessed Oct. 16, 2026).

[20] OpenSSL Project, "OpenSSL," version 3.0.13 in the Ubuntu 24.04 CI image and `libcrypto.so.3` in the
box's system coreutils, n.d. [Online]. Available: https://www.openssl.org/

[21] copy and contributors, "v86: x86 PC emulator and x86-to-WebAssembly compiler," GitHub, files
`src/rust/jit.rs`, `src/rust/codegen.rs`, `src/rust/control_flow.rs`, `docs/how-it-works.md` and
`LICENSE` at commit cc37f35c43bf14865d74ad76879ecf9410f69eb1, BSD-2-Clause. [Online]. Available:
https://github.com/copy/v86 (those five files read whole, accessed Oct. 29, 2026; `src/rust/cpu/memory.rs`
was read only as an extraction at master, accessed Oct. 16, 2026)

[22] yomaytk and contributors, "elfconv: AArch64 ELF to WebAssembly through Remill and LLVM," GitHub,
`README.md`, `runtime/Memory.cpp`, `lifter/MainLifter.cpp` and the releases page at main (commit not
recorded), n.d. [Online]. Available: https://github.com/yomaytk/elfconv (read as extractions, accessed
Oct. 16, 2026; the project's Medium posts returned HTTP 403 and were not read)

[23] userland-run, "NanoVM (userland.run): a RISC-V Linux userland emulator beside Node.js," GitHub, files
`kernel/proc/router.mjs`, `kernel/proc/pipes.mjs`, `kernel/services/zlib.mjs`,
`runners/node/src/host/engine.mjs`, `runners/node/DIVERGENCES.md` and `LICENSE.md` at main (commit not
recorded), AGPL-3.0 or a commercial licence, n.d. [Online]. Available:
https://github.com/userland-run/nano (read as extractions, accessed Oct. 16, 2026)

[24] Leaning Technologies, "WebVM," GitHub, `src/lib/WebVM.svelte` at main, and "cheerpx-meta," n.d.
[Online]. Available: https://github.com/leaningtech/webvm (read as an extraction, accessed Oct. 16,
2026)

[25] V. Shymanskyy and S. Volodin, "wasm3: a WebAssembly interpreter," GitHub, at the pin set in
`tools/build-interp.sh` of the burrow package, n.d. [Online]. Available: https://github.com/wasm3/wasm3

[26] lighttpd project, "lighttpd," version 1.4.76, n.d. [Online]. Available: https://www.lighttpd.net/

[27] E. Dumazet, "ipv4: free inet_opt and ireq_opt after an RCU grace period," Linux kernel commit
e3f33b0a1d89d738e2b913dab519226eaf76e15b, Oct. 1, 2026. [Online]. Available:
https://patch.msgid.link/20261001221253.2964024-1-edumazet@kernel.org (the patch text, read whole and
applied as kernel patch 0043 on the 7.0 base with one added body line naming the upstream commit;
7.3 carries the fix itself; accessed Oct. 29, 2026).

[28] A. Zakai et al., "Emscripten," whose setjmp and longjmp ABI the toolchain follows, n.d. [Online].
Available: https://emscripten.org/

[29] bellard.org, "QuickJS Javascript Engine," release 2024-01-13 (`quickjs-2024-01-13.tar.xz`, 765,800
bytes, sha256 3c4bf8f895bfa54beb486c8d1218112771ecfc5ac3be1036851ef41568212e03), downloaded and built
for `wasm32-linux` and for static x86-64. [Online]. Available: https://bellard.org/quickjs/ (accessed
Oct. 29, 2026)

[30] Node.js project, "Node.js," v26.10.0 (`node-v26.10.0-linux-x64.tar.xz`, 33,934,532 bytes, sha256
ca70e9e349de048b9522abb3adc05b3bd6f43c5ffd3ec57916c7da292f59f022, and the source tarball, sha256
7b3a546d33cb7e15a43bdd7a57e0be5d5fd5ffc553e6e4c120033e66f0ba20c5, both equal to the published
`SHASUMS256.txt`); the source's `configure.py` and `deps/v8/src/base/build_config.h` were read.
[Online]. Available: https://nodejs.org/dist/v26.10.0/ (accessed Oct. 29, 2026)

[31] WebKit project, "WebKitGTK," version 2.54.2 (`webkitgtk-2.54.2.tar.xz`), its CMake files read for
the JSCOnly port's options and configured, not built. [Online]. Available:
https://webkitgtk.org/releases/webkitgtk-2.54.2.tar.xz (accessed Oct. 29, 2026)

[32] Go project, "The Go Programming Language," version 1.27.3 (`go1.27.3.linux-amd64.tar.gz`, 70,588,678
bytes, sha256 65efbc80fdc1fa2cd2631cad5b481777a68e8725f34e89f50fc6ac714e379b40, equal to the sha256 in
the download page's JSON; the source tarball's sha256 is
6e7749035cf360f06b2575d162ea79df9fda8ef671889e5c375f8e50777f26bb). [Online]. Available:
https://go.dev/dl/ (accessed Oct. 29, 2026)

[33] TinyGo project, "TinyGo," version 0.44.0 (`tinygo0.44.0.linux-amd64.tar.gz`, 188,295,677 bytes,
sha256 ed0f45543a49ff2a99120a5a1b8814a0750e1fda1a66f8e2a0a172576134aaf9, equal to the release's
digest). [Online]. Available: https://github.com/tinygo-org/tinygo/releases (accessed Oct. 29, 2026)

[34] OpenSSL Project, "OpenSSL," version 3.3.2, the guest TLS library curl links in the census (census
round 79), n.d. [Online]. Available: https://www.openssl.org/ (version taken from the census build record;
the project page was not read)

[35] M. Trojnara, "stunnel," version 5.75, the TLS terminator in front of the local HTTPS test server, n.d.
[Online]. Available: https://www.stunnel.org/ (version taken from the census build record; the project
page was not read)

[36] systemd project, "systemd," version 262, run as PID 1 in the unit transcript, n.d. [Online]. Available:
https://systemd.io/ (version taken from the census build record; the project page was not read)

[37] T. Miller and contributors, "sudo," version 1.9.17p2, built without PAM with a static sudoers, n.d.
[Online]. Available: https://www.sudo.ws/ (version taken from the build record; the project page was not read)

[38] nghttp2 contributors, "nghttp2," version 1.64.0, the HTTP/2 library curl links and the source of nghttpx,
n.d. [Online]. Available: https://nghttp2.org/ (version taken from the build record; the project page was not
read)
