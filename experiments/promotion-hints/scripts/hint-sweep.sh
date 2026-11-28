#!/usr/bin/env bash
# the timed sweep for branch hints on burrow's promoted native module: per guest, the seven arms (interp, v8, none, copy,
# profile, inverse, profile-nohint); one sample per arm per round, each in its own node process with the timing lock
# taken around it, the quiet reading and the engine share recorded per sample
# usage: hint-sweep.sh <out dir>   (from the root of a rig copy; node 22.6.0 or later on PATH)
# env, required: HOST (paisley-park | mac), LOCK (timing lock, not taken with SMOKE=1), QUIET (quiet.sh), LADDER (ladder root
#   with zlib-open and zstd-open), COUNTS (dir with counts-zlib.json and counts-zstd.json), BURROW_DIST (burrow dist with a
#   package.json of type module beside it), WASM3 (the interpreter build)
# env, optional: CPUS (default 18,19), SAMPLES (5), ROUNDS (5), CELLS (space-separated cell names, default all), QUIET_TRIES (0),
#   SMOKE=1 (one sample, one round, no lock), ENGINE (process whose share is recorded, default derived); the driver never
#   waits on a quiet reading (WAITS is not read), so a reading above 0.5 is a label, not a failure
# the done marker is <out dir>/done, written whatever the exit status
set -u
root=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$root"
out=${1:?usage: hint-sweep.sh <out dir>}
mkdir -p "$out"
host=${HOST:?set HOST to paisley-park or mac}
cpus=${CPUS:-18,19}
smoke=${SMOKE:-0}
[ "$smoke" = 1 ] || lock=${LOCK:?set LOCK to the timing lock path}
quiet=${QUIET:?set QUIET to the quiet.sh path}
ladder=${LADDER:?set LADDER}
counts=${COUNTS:?set COUNTS}
dist=${BURROW_DIST:?set BURROW_DIST}
export WASM3=${WASM3:?set WASM3}
engine=${ENGINE:-derived}
qtries=${QUIET_TRIES:-0}
samples=${SAMPLES:-5}
rounds=${ROUNDS:-5}
[ "$smoke" = 1 ] && { samples=1; rounds=1; }
export BURROW_DIST="$dist"
export N=${N:-2}
node="node --no-warnings --experimental-strip-types"
scripts=experiments/promotion-hints/scripts
pin="taskset -c $cpus"
log=$out/samples.tsv
[ -s "$log" ] || printf 'name\tcell\tarm\tquiet_before\tquiet_after\tload_before\tload_after\tengine_before\tengine_after\tengine_cores\trc\n' > "$log"

# quiet reading of the cpus outside the run; a failed read is retried QUIET_TRIES times, then recorded as n/a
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
engine_pid() { pgrep -x "$engine" | head -1; }
engine_ticks() { awk '{print $14 + $15}' "/proc/$1/stat" 2> /dev/null; }

# sample <name> <guest> <arm> <node flags...>: the sample file is <out>/<name>-<i>.json
sample() {
	local name=$1 guest=$2 arm=$3 tries=0 q0 q1 l0 ep0 ep1 et0 et1 t0 t1 cores rc e0 e1
	shift 3
	local file=$out/$name-$i.json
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
	$pin $node "$@" $scripts/hint-sample.ts "$ladder/$guest-open" "$counts/counts-$guest.json" "$file" "$arm" native \
		--cap "$(cap_of "$guest")" --threshold 0.001 --rounds "$rounds" > "$out/$name-$i.log" 2> "$out/$name-$i.err"
	rc=$?
	t1=$(date +%s%N)
	ep1=$(engine_pid)
	et1=$([ -n "$ep1" ] && engine_ticks "$ep1")
	q1=$(reading)
	[ "$smoke" = 1 ] || rmdir "$lock"
	if [ -n "$ep0" ] && [ "$ep0" = "$ep1" ] && [ -n "$et0" ] && [ -n "$et1" ]; then
		cores=$(awk -v a="$et0" -v b="$et1" -v s="$(((t1 - t0) / 1000000))" 'BEGIN { printf "%.2f", (b - a) / 100 / (s / 1000) }')
	else
		cores=n/a
	fi
	[ "$rc" = 0 ] && { grep -q '"kind": "hints"' "$file" 2> /dev/null || rc=9; }
	e0=$([ -n "$ep0" ] && echo yes || echo no)
	e1=$([ -n "$ep1" ] && echo yes || echo no)
	printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name-$i" "$name" "$arm" "$q0" "$q1" "$l0" "$(load)" \
		"$e0" "$e1" "$cores" "$rc" >> "$log"
	echo "$(date -u +%FT%TZ) $name-$i rc $rc quiet $q0 -> $q1 engine $cores" >> "$out/log"
	return "$rc"
}

# the cap of each headline: zlib at its knee (1 page), zstd at its measured knee (5 pages), as B12-1 fixed them
cap_of() { case $1 in zlib) echo 1 ;; zstd) echo 5 ;; esac; }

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

echo "# sweep start $(date -u +%FT%TZ) host $host cpus $cpus node $(node -p process.version) samples $samples rounds $rounds" >> "$out/log"
for i in $(seq "$samples"); do
	for guest in zlib zstd; do
		for arm in interp v8 none copy profile inverse; do
			name=$guest-$arm
			want "$name" && cell "$name" "$guest" "$arm"
		done
		name=$guest-profile-nohint
		want "$name" && cell "$name" "$guest" profile-nohint --no-experimental-wasm-branch-hinting
	done
done
echo "# sweep end $(date -u +%FT%TZ)" >> "$out/log"
echo 0 > "$out/done"
