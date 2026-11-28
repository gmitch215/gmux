#!/usr/bin/env bash
# the timed sweep for burrow's promotion emitter: per guest the open rungs at a 2 x 2 grid of cap and threshold, a
# bounds-check arm, an all-interpreted process per guest (the memory baseline), ladder.ts's rungs as the same-set
# reference (mixed.ts, wat route), and the native -O2 and -O3native controls; lock, quiet reading and engine share per sample
# usage: promote-sweep.sh <out dir>   (from the root of a rig copy; node 22.6.0 or later on PATH)
# env, required: HOST (paisley-park | mac), LOCK (timing lock, not read with SMOKE=1), QUIET (quiet.sh), LADDER (ladder root with
#   zlib-open, zlib-open-m0, zstd-open, zstd-open-m0), BURROW_DIST (burrow dist with a package.json of type module), RE_WASM3,
#   GM_WASM3 (interpreter builds), NATIVE_DIR (native controls)
# env, optional: CPUS (default 18,19), SAMPLES (5), ROUNDS (5), CELLS (default: every cell), QUIET_TRIES (0),
#   SMOKE=1 (one sample, one round, no lock), ENGINE (process name of the engine whose share is recorded, default derived);
#   the driver never waits on a quiet reading, so no wait variable is read
# the done marker is <out dir>/done, written whatever the exit status
set -u
root=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$root"
out=${1:?usage: promote-sweep.sh <out dir>}
mkdir -p "$out"
host=${HOST:?set HOST to paisley-park or mac}
cpus=${CPUS:-18,19}
smoke=${SMOKE:-0}
[ "$smoke" = 1 ] || lock=${LOCK:?set LOCK to the timing lock path}
quiet=${QUIET:?set QUIET to the quiet.sh path}
ladder=${LADDER:?set LADDER}
dist=${BURROW_DIST:?set BURROW_DIST}
re=${RE_WASM3:?set RE_WASM3}
gm=${GM_WASM3:?set GM_WASM3}
native=${NATIVE_DIR:?set NATIVE_DIR}
engine=${ENGINE:-derived}
qtries=${QUIET_TRIES:-0}
samples=${SAMPLES:-5}
rounds=${ROUNDS:-5}
[ "$smoke" = 1 ] && { samples=1; rounds=1; }
node="node --no-warnings --experimental-strip-types"
scripts=experiments/promotion-ladder/scripts
mixed=experiments/reenter/scripts/mixed.ts
export BURROW_DIST="$dist"
pin="taskset -c $cpus"
log=$out/samples.tsv
[ -s "$log" ] || printf 'name\tcell\tquiet_before\tquiet_after\tload_before\tload_after\tengine_before\tengine_after\tengine_cores\tmac_load\trc\trows\n' > "$log"

# quiet reading of the cpus outside the run; a failed read is retried QUIET_TRIES times
reading() {
	local k=0 q
	until q=$(bash "$quiet" "$cpus" 1 | awk '{print $2}') && [ -n "$q" ]; do
		k=$((k + 1))
		[ "$k" -gt "$qtries" ] && { echo n/a; return; }
		sleep 5
	done
	echo "$q"
}
load() { uptime | sed 's/.*load average[s]*: //' | cut -d, -f1 | tr -d ' '; }
# the engine's pid, or none; its cpu ticks (utime + stime) when the pid is known
engine_pid() { pgrep -x "$engine" | head -1; }
engine_ticks() { awk '{print $14 + $15}' "/proc/$1/stat" 2> /dev/null; }

# sample <cell> <expected rows> <row marker> <command...>; the sample file is <out>/<cell>-<i>.json
sample() {
	local cell=$1 want=$2 marker=$3
	shift 3
	local name=$cell-$i q0 q1 rc rows tries=0 ep0 ep1 et0 et1 t0 t1 cores
	until [ "$smoke" = 1 ] || mkdir "$lock" 2> /dev/null; do
		sleep 20
		tries=$((tries + 1))
		[ "$tries" -gt 180 ] && { echo "$name: lock not free in an hour" >> "$out/log"; return 2; }
	done
	q0=$(reading)
	ep0=$(engine_pid)
	et0=$([ -n "$ep0" ] && engine_ticks "$ep0")
	t0=$(date +%s%N)
	l0=$(load)
	"$@" > "$out/$name.log" 2> "$out/$name.err"
	rc=$?
	t1=$(date +%s%N)
	q1=$(reading)
	ep1=$(engine_pid)
	et1=$([ -n "$ep1" ] && engine_ticks "$ep1")
	[ "$smoke" = 1 ] || rmdir "$lock"
	if [ -n "$ep0" ] && [ "$ep0" = "$ep1" ] && [ -n "$et0" ] && [ -n "$et1" ]; then
		cores=$(awk -v a="$et0" -v b="$et1" -v s="$(((t1 - t0) / 1000000))" 'BEGIN { printf "%.2f", (b - a) / 100 / (s / 1000) }')
	else
		cores=n/a
	fi
	rows=$(grep -c "$marker" "$out/$name.json" 2> /dev/null || true)
	if [ "$rc" != 0 ] || [ "$rows" != "$want" ] || [ ! -s "$out/$name.json" ]; then rc=9; fi
	e0=$([ -n "$ep0" ] && echo yes || echo no)
	e1=$([ -n "$ep1" ] && echo yes || echo no)
	printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\tn/a\t%s\t%s\n' "$name" "$cell" "$q0" "$q1" "$l0" "$(load)" \
		"$e0" "$e1" "$cores" "$rc" "$rows" >> "$log"
	echo "$(date -u +%FT%TZ) $name rc $rc rows $rows quiet $q0 -> $q1 engine $cores" >> "$out/log"
	return "$rc"
}

fails=0
i=0
cell() {
	if sample "$@"; then fails=0; else fails=$((fails + 1)); fi
	if [ "$fails" -ge 3 ]; then
		echo "three failed samples in a row" >> "$out/log"
		echo 2 > "$out/done"
		exit 2
	fi
}
want() { [ -z "${CELLS:-}" ] || [[ " $CELLS " == *" $1 "* ]]; }

# the emitter's cells: name, guest, cap, threshold (percent of the guest's dynamic instructions)
emit_cells() {
	local spec name g cap thr
	for spec in "zlib:1:0.1" "zlib:1:1" "zlib:3:0.1" "zlib:3:1" "zstd:3:0.1" "zstd:3:1" "zstd:5:0.1" "zstd:5:1"; do
		IFS=: read -r g cap thr <<< "$spec"
		name=pe-$g-cap$cap-t$thr
		want "$name" || continue
		cell "$name" 6 '"rung"' $pin $node $scripts/promote-sample.ts "$ladder/$g-open" "$re" "$out/$name-$i.json" \
			--cap "$cap" --threshold "$(awk -v t="$thr" 'BEGIN { printf "%.5f", t / 100 }')" --rounds "$rounds"
	done
	for spec in "zlib:1:0.1" "zstd:5:0.1"; do
		IFS=: read -r g cap thr <<< "$spec"
		name=pe-$g-cap$cap-t$thr-copy
		want "$name" || continue
		cell "$name" 6 '"rung"' $pin $node $scripts/promote-sample.ts "$ladder/$g-open" "$re" "$out/$name-$i.json" \
			--cap "$cap" --threshold "$(awk -v t="$thr" 'BEGIN { printf "%.5f", t / 100 }')" --rounds "$rounds"
	done
	want bc-zlib-cap1-t0.1 && cell bc-zlib-cap1-t0.1 6 '"rung"' $pin $node $scripts/promote-sample.ts "$ladder/zlib-open" "$re" "$out/bc-zlib-cap1-t0.1-$i.json" --cap 1 --threshold 0.001 --rounds "$rounds" --bounds
	want ri-zlib && cell ri-zlib 1 '"rung"' $pin $node $scripts/promote-sample.ts "$ladder/zlib-open" "$re" "$out/ri-zlib-$i.json" --rungs 0 --rounds "$rounds"
	want ri-zstd && cell ri-zstd 1 '"rung"' $pin $node $scripts/promote-sample.ts "$ladder/zstd-open" "$re" "$out/ri-zstd-$i.json" --rungs 0 --rounds "$rounds"
}

# the same-set reference (ladder.ts rungs through mixed.ts, wat route): base on the re-entry build, mem0 on the guest memory build
lad_cells() {
	local g how dir wasm rows
	for g in zlib zstd; do
		for how in base mem0; do
			dir=$ladder/$g-open
			wasm=$re
			rows=6
			[ "$g" = zstd ] && rows=10
			if [ "$how" = mem0 ]; then dir=$ladder/$g-open-m0; wasm=$gm; fi
			want "lad-$g-$how" && cell "lad-$g-$how" "$rows" '"rung"' $pin $node $mixed run "$dir" "$wasm" "$rounds" direct "$out/lad-$g-$how-$i.json"
		done
	done
}

# the native controls: clang 18 -O2 and -O3native, each run for the same rounds
en_cells() {
	local g
	for g in zlib zstd; do
		want "en-$g" && cell "en-$g" 2 '"variant"' bash -c "$pin $native/$g-O2 O2 $rounds 2 > $out/en-$g-$i.json && $pin $native/$g-O3native O3native $rounds 2 >> $out/en-$g-$i.json"
	done
}

echo "# sweep start $(date -u +%FT%TZ) host $host cpus $cpus node $(node -p process.version) samples $samples rounds $rounds" >> "$out/log"
for i in $(seq "$samples"); do
	emit_cells
	lad_cells
	en_cells
done
echo "# sweep end $(date -u +%FT%TZ)" >> "$out/log"
echo 0 > "$out/done"
