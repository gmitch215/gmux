#!/usr/bin/env bash
# the whole-digest recognizer (digest.c): stream-faults.c runs the stream function, block function and finish
# function of the static x86-64 coreutils 9.5 (userland-build.sh; build/katybug/transcript/ubin/coreutils by
# default) over scripted reads, natively on NATIVE_HOST and under katybug with the kernels off, with the block
# kernels only, with the kernels and a host that can digest but its row off (kernhost: the machine's kernel arm),
# and with the host digest on (KATYBUG_HOSTDIGEST=1: a test double over hash.c stands in for the
# machine's node:crypto). Every scenario's output and exit status must be the same in all five; the host digest
# arm must also finish as many digests as the scenario's row says. "context" reads the context between block calls,
# which a host digest cannot answer: the arm differs there by exactly the words it shows (the initial state).
# usage: tests/c/katybug/digest.sh [coreutils [tool...]]; tools default to md5 sha1 sha224 sha256 sha384 sha512 b2
# NATIVE_HOST required: an ssh host that runs x86-64 natively
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
llvm=${LLVM:-/opt/homebrew/opt/llvm/bin}
host=${NATIVE_HOST:?set NATIVE_HOST to an ssh host that runs x86-64 natively, or local}
cu=${1:-$root/build/katybug/transcript/ubin/coreutils}
cu=$(cd "$(dirname "$cu")" && pwd)/$(basename "$cu")
shift || true
tools=${*:-md5 sha1 sha224 sha256 sha384 sha512 b2}
out=$(mktemp -d)
rig=${RIG:-gmux-rig/k45-digest}
${CC:-cc} -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -O2 -Wall -Wextra -Werror -o "$out/katybug" "$root"/src/gmux/katybug/*.c -lm
flags=(-nostdlib -static -O2 -ffreestanding -fno-stack-protector -fno-builtin -mno-sse -mno-mmx -mno-red-zone -Wall -Wextra -Werror)
if [ "$host" = local ]; then
	# a linux machine with clang 18 and the GNU linker: the program links above the code it maps
	clang "${flags[@]}" -Wl,-Ttext-segment=0x10000000 -o "$out/stream-faults" "$here/stream-faults.c"
	mkdir -p ~/$rig && cp "$cu" ~/$rig/coreutils && cp "$out/stream-faults" ~/$rig/stream-faults
else
	"$llvm/clang" --target=x86_64-linux-gnu -fuse-ld=lld "${flags[@]}" -Wl,--image-base=0x10000000 -o "$out/stream-faults" "$here/stream-faults.c"
	cat "$cu" | ssh "$host" "mkdir -p ~/$rig && cat > ~/$rig/coreutils && chmod +x ~/$rig/coreutils"
	cat "$out/stream-faults" | ssh "$host" "cat > ~/$rig/stream-faults && chmod +x ~/$rig/stream-faults"
fi
fail=0
native() { if [ "$host" = local ]; then (cd ~/$rig && sh -c "$1"); else ssh "$host" "cd ~/$rig && $1"; fi; }

# scenario, host digests the host arm finishes at least (summed over every process that reports)
scenarios="plain:1 exact:1 short:1 small:0 error:1 nested:2 handler:0 thread:0 fork-before:2 fork-after:2 fork-mid:1 unmap:0 exit:0 context:1"
# blake2b's program counts every update it takes as well as each finish: the reads of a stream (its blocks and
# its tail) plus one finish where the stream ends cleanly; fork-after counts the parent's stream again in the child
scenarios_b2="plain:7 exact:4 short:6 small:0 error:10 nested:10 handler:0 thread:0 fork-before:12 fork-after:22 fork-mid:10 unmap:0 exit:0 context:6 direct:0"

run() {
	# run <arm> <tool> <scenario>: stdout and the status, the host digests the process reports
	local arm=$1 tool=$2 scn=$3
	rm -f "$out/p.log"
	local env=()
	case $arm in
		off) env=(KATYBUG_PRIM=0) ;;
		kernel) env=(KATYBUG_PRIM=md5,sha1,sha256,sha512,b2) ;;
		kernhost) env=(KATYBUG_HOSTDIGEST=1 KATYBUG_PRIM=md5,sha1,sha256,sha512,b2) ;;
		on) env=(KATYBUG_HOSTDIGEST=1) ;;
		unavail) env=(KATYBUG_HOSTDIGEST=1 KATYBUG_HOSTDIGEST_NOB2=1) ;;
		exec) env=(KATYBUG_HOSTDIGEST=1 KATYBUG_FORK=exec) ;;
	esac
	(
		cd "$out"
		rc=0
		env "${env[@]}" KATYBUG_STATS=1 KATYBUG_PRIM_LOG="$out/p.log" ./katybug ./stream-faults "$cu" "$tool" "$scn" 2> /dev/null || rc=$?
		echo "rc $rc"
	) > "$out/$arm.$tool.$scn"
	ndig=$({ grep -o "digest [0-9]*" "$out/p.log" 2> /dev/null || true; } | awk '{n += $2} END {print n + 0}')
}

for tool in $tools; do
	echo "# $tool"
	for pair in $(if [ "$tool" = b2 ]; then echo "$scenarios_b2"; else echo "$scenarios"; fi); do
		scn=${pair%%:*}
		want=${pair##*:}
		native "./stream-faults ./coreutils $tool $scn; echo rc \$?" > "$out/native.$tool.$scn" 2> /dev/null || true
		for arm in off kernel kernhost on; do
			run $arm "$tool" "$scn"
			if [ "$scn" = context ] && [ $arm = on ]; then continue; fi
			cmp -s "$out/native.$tool.$scn" "$out/$arm.$tool.$scn" || {
				echo "FAIL $tool $scn: $arm differs from native"
				diff "$out/native.$tool.$scn" "$out/$arm.$tool.$scn" | head -4 || true
				fail=1
			}
			# kernhost is the machine's kernel arm: the host can digest, the digest row is off, so no stream may go to it
			if [ $arm = kernhost ] && [ "$ndig" -ne 0 ]; then
				echo "FAIL $tool $scn: kernhost gave $ndig streams to the host digest with its row off"
				fail=1
			fi
		done
		if [ "$tool" = b2 ]; then
			# the host refuses blake2b512: the kernel takes the stream, and its context must read as native's
			run unavail "$tool" "$scn"
			cmp -s "$out/native.$tool.$scn" "$out/unavail.$tool.$scn" || {
				echo "FAIL $tool $scn: unavail differs from native"
				diff "$out/native.$tool.$scn" "$out/unavail.$tool.$scn" | head -4 || true
				fail=1
			}
			[ "$ndig" -eq 0 ] || {
				echo "FAIL $tool $scn: the host digest took $ndig streams with blake2b512 refused"
				fail=1
			}
			if [ "$scn" != unmap ] && [ "$scn" != exit ]; then
				ncall=$({ grep -o "b2 [0-9]*" "$out/p.log" 2> /dev/null || true; } | awk '{n += $2} END {print n + 0}')
				[ "$ncall" -ge 1 ] || {
					echo "FAIL $tool $scn: the blake2b kernel ran $ncall times with the host refused"
					fail=1
				}
			fi
		fi
		run on "$tool" "$scn"
		# blake2b's host takes are counted under its update row (b2), with the kernel's calls
		nhost=$ndig
		[ "$tool" = b2 ] && nhost=$((ndig + $({ grep -o "b2 [0-9]*" "$out/p.log" 2> /dev/null || true; } | awk '{n += $2} END {print n + 0}')))
		if [ "$scn" != unmap ] && [ "$scn" != exit ] && [ "$nhost" -lt "$want" ]; then
			echo "FAIL $tool $scn: the host digest finished $nhost of at least $want"
			fail=1
		fi
		if [ "$scn" = fork-mid ]; then
			# a fork inside a stream by exec (the machine's fork): the child claims a copy of the host digest, and
			# both processes finish theirs on it
			run exec "$tool" "$scn"
			cmp -s "$out/native.$tool.$scn" "$out/exec.$tool.$scn" || {
				echo "FAIL $tool fork-mid: the fork-by-exec run differs from native"
				diff "$out/native.$tool.$scn" "$out/exec.$tool.$scn" | head -4 || true
				fail=1
			}
			[ "$ndig" -ge 2 ] || {
				echo "FAIL $tool fork-mid: the fork-by-exec run finished $ndig host digests, not both"
				fail=1
			}
		fi
		if [ "$scn" = context ]; then
			# the host arm shows the initial state where native shows the state after two blocks
			grep -q '^context' "$out/native.$tool.$scn" && grep -q '^context' "$out/on.$tool.$scn" || {
				echo "FAIL $tool context: no context line"
				fail=1
			}
			case $tool in
				md5 | sha1) iv="context 67452301 efcdab89" ;;
				sha224) iv="context c1059ed8 367cd507" ;;
				sha256) iv="context 6a09e667 bb67ae85" ;;
				sha384) iv="context c1059ed8 cbbb9d5d" ;;
				b2) iv="context f2bdc948 6a09e667" ;;
				sha512) iv="context f3bcc908 6a09e667" ;;
			esac
			[ "$(grep '^context' "$out/on.$tool.$scn")" = "$iv" ] && [ "$(grep '^context' "$out/native.$tool.$scn")" != "$iv" ] || {
				echo "FAIL $tool context: the host arm should show the initial state and native the running one"
				fail=1
			}
			diff <(grep -v '^context' "$out/native.$tool.$scn") <(grep -v '^context' "$out/on.$tool.$scn") > /dev/null || {
				echo "FAIL $tool context: the digest or status differs"
				fail=1
			}
		fi
		echo "ok $tool $scn (host digests $ndig)"
	done
done

# mutants (table-mutants.ts): one byte of a padding table, an IV word or an immediate of blake2b's compress is changed
# in a copy of the coreutils. Native's output for the mutant is the truth, and every arm must print it: the host pads
# and compresses as the standard says, so a build whose tables differ is the guest's to run. MUTANTS=0 skips them
if [ "${MUTANTS:-1}" != 0 ]; then
	node --experimental-strip-types "$here/table-mutants.ts" digest "$cu" "$out/mut" 2> /dev/null
	put() {
		if [ "$host" = local ]; then cp "$1" ~/$rig/"$2"; else ssh "$host" "cat > ~/$rig/$2" < "$1"; fi
	}
	put "$out/mut/in" mut-in
	cp "$out/mut/in" "$out/mut-in"
	nmut=0
	while read -r file tool what; do
		put "$out/mut/$file" mutant
		native "chmod +x mutant; ./mutant --coreutils-prog=${tool} mut-in; echo rc \$?" > "$out/mut.native" 2> /dev/null < /dev/null || true
		for arm in off kernel on; do
			case $arm in
				off) env=(KATYBUG_PRIM=0) ;;
				kernel) env=(KATYBUG_PRIM=md5,sha1,sha256,sha512) ;;
				on) env=(KATYBUG_HOSTDIGEST=1) ;;
			esac
			rc=0
			(
				cd "$out" && env "${env[@]}" ./katybug "mut/$file" "--coreutils-prog=${tool}" mut-in 2> /dev/null < /dev/null
				echo "rc $?"
			) > "$out/mut.$arm" || rc=$?
			cmp -s "$out/mut.native" "$out/mut.$arm" || {
				echo "FAIL mutant $tool $what: $arm differs from native"
				fail=1
			}
		done
		nmut=$((nmut + 1))
	done < "$out/mut/list"
	echo "ok $nmut mutants"
fi
exit $fail
