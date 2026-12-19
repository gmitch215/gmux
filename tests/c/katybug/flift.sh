#!/usr/bin/env bash
# function-shaped lifting against the interpreter: each guest's executed functions, every one lifted by
# experiments/aot-oracle/scripts/flift.ts and built in, give the interpreter's output. flift-x86 also has to run lifted code
# (calls, entries and unwinds counted), and each FLIFT_MUTATE mutant, which breaks one rule, has to change its output.
# usage: tests/c/katybug/flift.sh [mutant...] (LLVM: clang, ld.lld and llvm-nm for x86-64 Linux; CC builds katybug)
set -euo pipefail
shopt -s nullglob
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
llvm=${LLVM:-/opt/homebrew/opt/llvm/bin}
cc=${CC:-cc}
node=${NODE:-node}
K=$root/src/gmux/katybug
out=$(mktemp -d)
cflags=(-std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -O2)
"$cc" "${cflags[@]}" -o "$out/katybug" "$K"/*.c -lm
"$cc" "${cflags[@]}" -DKB_HOT -DKB_FUSE=0 -DKB_TRACE=1 -o "$out/fine" "$K"/*.c -lm
failed=0
# <name> <source> [clang flags]: the guest, its interpreter output in $out/<name>.want and its executed blocks
guest() {
	local name=$1 src=$2
	shift 2
	"$llvm/clang" --target=x86_64-linux-gnu -nostdlib -static -fuse-ld=lld -O2 -ffreestanding -fno-stack-protector \
		-fno-builtin -I"$here" "$@" -o "$out/$name" "$here/$src"
	"$llvm/llvm-nm" "$out/$name" > "$out/$name.nm"
	"$out/katybug" "$out/$name" > "$out/$name.want" || true
	mkdir "$out/hot-$name"
	KATYBUG_HOT="$out/hot-$name" "$out/fine" "$out/$name" > /dev/null || true
}
# the lift's extra flag, and the expected output's suffix
lflag='' wext=want
# <name> <out.c>, FLIFT_MUTATE in the environment
lift() {
	"$node" --no-warnings --experimental-strip-types "$root/experiments/aot-oracle/scripts/flift.ts" --emit="$2" \
		"$(ls -S "$out/hot-$1"/*.hot | head -1)" --names="$out/$1.nm" --pilot='*' --elf="$out/$1" $lflag 2> "$2.log"
}
build() { # out.c, binary, then extra flags; a lift written as several files (--parts) adds out-p<k>.c
	"$cc" "${cflags[@]}" -DKB_AOT -DKB_COUNT -DFLIFT_DEPTH=8 "${@:3}" -I"$K" -o "$2" "$K"/*.c "$1" "${1%.c}"-p*.c -lm
}
seq=0
check() { # name, then extra build flags
	local c=$out/$1-$((++seq)).c
	lift "$1" "$c"
	build "$c" "$out/katybug-$1" "${@:2}"
	: > "$out/$1.count"
	KATYBUG_COUNT="$out/$1.count" timeout 60 "$out/katybug-$1" "$out/$1" > "$out/$1.got" || true
	if cmp -s "$out/$1.$wext" "$out/$1.got"; then
		echo "PASS flift $1${lflag:+ $lflag}${2:+ $2} ($(grep -c . "$out/$1.$wext") lines, $(cat "$c" "${c%.c}"-p*.c | grep -c '^[^ ]* uint64_t fl_.*_at(struct kb_cpu\* cpu, uint64_t pc) {') functions)"
	else
		echo "FAIL flift $1${lflag:+ $lflag}${2:+ $2}"
		diff "$out/$1.$wext" "$out/$1.got" | head -20 || true
		failed=1
	fi
}
guest flift-x86 flift-x86.c -mno-sse -mno-mmx -mno-red-zone
guest calls-x86 x86-calls.c -mno-sse -mno-mmx -mno-red-zone
guest faults-x86 x86-faults.c -mno-sse -mno-mmx
guest signals-x86 signals.c -mno-sse -mno-mmx
guest guest-x86 guest.c -mno-sse -mno-mmx
guest returns-x86 returns.c -mno-sse -mno-mmx
guest regs-x86 x86-regs.c
for g in flift-x86 calls-x86 faults-x86 signals-x86 guest-x86 returns-x86 regs-x86; do check "$g"; done
read -r calls entries unwinds < <(awk '/^katybug flift:/ { print $6, $10, $12 }' "$out/flift-x86.count")
if [ "${calls:-0}" -gt 0 ] && [ "${entries:-0}" -gt 0 ] && [ "${unwinds:-0}" -gt 0 ]; then
	echo "PASS flift flift-x86 ran lifted (calls $calls, entries $entries, unwinds $unwinds)"
else
	echo "FAIL flift flift-x86 ran lifted (calls ${calls:-0}, entries ${entries:-0}, unwinds ${unwinds:-0})"
	failed=1
fi
# the shared pieces (on by default): some access served from them, and the same output without them
shared=$(awk '/^katybug flift:/ { s += $14 } END { print s + 0 }' "$out"/{flift,guest}-x86.count)
if [ "$shared" -gt 0 ]; then echo "PASS flift shared pieces served $shared accesses"; else
	echo "FAIL flift shared pieces served no access"
	failed=1
fi
for g in flift-x86 faults-x86 signals-x86 guest-x86 regs-x86; do check "$g" -DFLIFT_SHARED=0; done
# the form without the identity window's accesses
lflag=--cached
for g in flift-x86 faults-x86 guest-x86; do check "$g"; done
# the identity window: against the interpreter on the same runtime, which for flift-x86 gives the plain interpreter's output
# (calls-x86, faults-x86, signals-x86 and regs-x86 map above any window)
idf="-DKB_IDENTITY -DKB_WINDOW=16777216"
"$cc" "${cflags[@]}" $idf -o "$out/katybug-id" "$K"/*.c -lm
ids="flift-x86 guest-x86 returns-x86"
for g in $ids; do timeout 60 "$out/katybug-id" "$out/$g" > "$out/$g.want-id" 2> /dev/null || true; done
if cmp -s "$out/flift-x86.want" "$out/flift-x86.want-id"; then echo "PASS flift identity runtime on flift-x86"; else
	echo "FAIL flift identity runtime on flift-x86"
	failed=1
fi
lflag='' wext=want-id
for g in $ids; do check "$g" $idf; done
# calls through a register in the form
lflag=--indirect wext=want
for g in flift-x86 calls-x86 faults-x86 signals-x86 guest-x86 returns-x86 regs-x86; do check "$g"; done
read -r icalls _ iunwinds < <(awk '/^katybug flift:/ { print $6, $10, $12 }' "$out/flift-x86.count")
if [ "${icalls:-0}" -gt "${calls:-0}" ] && [ "${iunwinds:-0}" -lt "${unwinds:-0}" ]; then
	echo "PASS flift flift-x86 calls through a register in the form (calls $calls to $icalls, unwinds $unwinds to $iunwinds)"
else
	echo "FAIL flift flift-x86 calls through a register in the form (calls $calls to ${icalls:-0}, unwinds $unwinds to ${iunwinds:-0})"
	failed=1
fi
lflag=--indirect wext=want-id
for g in $ids; do check "$g" $idf; done
# the entry form entering its caller's entry form at a return, and the lift written as three files
all="flift-x86 calls-x86 faults-x86 signals-x86 guest-x86 returns-x86 regs-x86"
leaves() { awk '/^katybug flift:/ { print $8 }' "$out/flift-x86.count"; }
lflag='' wext=want
check flift-x86
plain=$(leaves)
lflag=--chain wext=want
for g in $all; do check "$g"; done
if [ "$(leaves)" -lt "$plain" ]; then echo "PASS flift flift-x86 chained returns (leaves $plain to $(leaves))"; else
	echo "FAIL flift flift-x86 chained returns (leaves $plain to $(leaves))"
	failed=1
fi
lflag=--parts=3
for g in $all; do check "$g"; done
check flift-x86 -DFLIFT_SHARED=0
lflag='--parts=3 --indirect --chain'
for g in $all; do check "$g"; done
wext=want-id
for g in $ids; do check "$g" $idf; done
for m in ${*:-params-rbw results-live ret-undef partial-flags inband noguard window cross wperm ind-index ind-results}; do
	case $m in
		window | cross | wperm) lflag='' wext=want-id bf=$idf ;;
		ind-*) lflag=--indirect wext=want bf='' ;;
		*) lflag='' wext=want bf='' ;;
	esac
	FLIFT_MUTATE=$m lift flift-x86 "$out/m-$m.c"
	build "$out/m-$m.c" "$out/katybug-m-$m" $bf
	if [ "$(timeout 60 "$out/katybug-m-$m" "$out/flift-x86" 2> /dev/null)" = "$(cat "$out/flift-x86.$wext")" ]; then
		echo "FAIL mutant $m is not caught"
		failed=1
	else echo "PASS mutant $m caught"; fi
done
exit $failed
