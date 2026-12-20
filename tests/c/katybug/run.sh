#!/usr/bin/env bash
# the differential check: x86-64 and AArch64 ELFs built from tests/c/katybug run under a native
# build of katybug. guest.c's reference is the same source built natively (-DKB_HOST, freestanding
# otherwise); signals.expected is the x86-64 signals build's output on native Linux.
# usage: tests/c/katybug/run.sh; KATYBUG_CFLAGS adds flags to each check's katybug build
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
llvm=${LLVM:-/opt/homebrew/opt/llvm/bin}
out=$(mktemp -d)
# -DKB_ZLIB and the host's libz: the build that ships has the zlib kernels (over its own zlib sources)
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -Wall -Wextra -Werror \
	${KATYBUG_CFLAGS:-} -o "$out/katybug" "$root"/src/gmux/katybug/*.c -lm -lz
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -Wall -Wextra -Werror -DKB_PIECE_BITS=12 \
	-o "$out/katybug-4k" "$root"/src/gmux/katybug/*.c -lm -lz
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -Wall -Wextra -Werror -DKB_IMAGE_PIECE_BITS=16 \
	-o "$out/katybug-i64" "$root"/src/gmux/katybug/*.c -lm -lz
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -Wall -Wextra -Werror -DKB_EPOCH=1 \
	-o "$out/katybug-epoch" "$root"/src/gmux/katybug/*.c -lm -lz
# mappings of up to 1 MiB as one block each, without and with the epoch guard
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -Wall -Wextra -Werror -DKB_FLAT=1048576 \
	-o "$out/katybug-flat" "$root"/src/gmux/katybug/*.c -lm -lz
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -Wall -Wextra -Werror -DKB_FLAT=1048576 -DKB_EPOCH=1 \
	-o "$out/katybug-flat-epoch" "$root"/src/gmux/katybug/*.c -lm -lz
# sharing read-only pieces between processes is off in the build that ships (a fork maps them again)
for v in ":" "-4k:-DKB_PIECE_BITS=12" "-i64:-DKB_IMAGE_PIECE_BITS=16"; do
	cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -Wall -Wextra -Werror -DKB_SHARE=1 ${v#*:} \
		-o "$out/katybug-share${v%%:*}" "$root"/src/gmux/katybug/*.c -lm -lz
done
cc -DKB_HOST -O2 -o "$out/guest-native" "$here/guest.c"
flags=(-nostdlib -static -fuse-ld=lld -O2 -ffreestanding -fno-stack-protector -fno-builtin)
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/guest-x86" "$here/guest.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -mgeneral-regs-only -o "$out/guest-a64" "$here/guest.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/signals-x86" "$here/signals.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -mgeneral-regs-only -o "$out/signals-a64" "$here/signals.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/faults-x86" "$here/x86-faults.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -o "$out/regs-x86" "$here/x86-regs.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -mno-red-zone -o "$out/slots-x86" "$here/x86-slots.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -mno-red-zone -o "$out/calls-x86" "$here/x86-calls.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -mno-red-zone -o "$out/index-x86" "$here/x86-index.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -mno-red-zone -o "$out/loops-x86" "$here/x86-loops.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -mno-red-zone -o "$out/flat-x86" "$here/x86-flat.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -mno-red-zone -o "$out/commit-x86" "$here/x86-commit.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/flags-x86" "$here/x86-flags.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -I"$here" -mno-sse -mno-mmx -mno-red-zone -o "$out/prim-x86" "$here/prim-faults.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -I"$here" -mgeneral-regs-only -o "$out/prim-a64" "$here/prim-faults.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/returns-x86" "$here/returns.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -mgeneral-regs-only -o "$out/returns-a64" "$here/returns.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/pieces-x86" "$here/pieces.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -mgeneral-regs-only -o "$out/pieces-a64" "$here/pieces.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -Wl,-z,max-page-size=65536 -Wl,-z,separate-code -o "$out/image-x86" "$here/image.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -mgeneral-regs-only -Wl,-z,max-page-size=65536 -Wl,-z,separate-code -o "$out/image-a64" "$here/image.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/fds-x86" "$here/fds.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -mgeneral-regs-only -o "$out/fds-a64" "$here/fds.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/fsnotify-x86" "$here/fsnotify.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -mgeneral-regs-only -o "$out/fsnotify-a64" "$here/fsnotify.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/bigsend-x86" "$here/bigsend.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -mgeneral-regs-only -o "$out/bigsend-a64" "$here/bigsend.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/prio-x86" "$here/prio.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -mgeneral-regs-only -o "$out/prio-a64" "$here/prio.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/cpuid-x86" "$here/x86-cpuid.c"
cc -std=c11 -O2 -Wall -Wextra -Werror -o "$out/libm-kernel" "$here/libm-kernel.c" "$root/src/gmux/katybug/libm.c" \
	"$root/src/gmux/katybug/libm-data.c" -lm
cc -std=c11 -O2 -Wall -Wextra -Werror -DFROM_KERNEL -o "$out/libm-tables" "$here/libm-tables.c" "$root/src/gmux/katybug/libm-data.c"
# -N: one writable and executable segment, for the loop that patches its own code
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/epochs-x86" "$here/epochs.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -mgeneral-regs-only -o "$out/epochs-a64" "$here/epochs.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -Wl,-N -mno-sse -mno-mmx -o "$out/rights-x86" "$here/rights.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -Wl,-N -mgeneral-regs-only -o "$out/rights-a64" "$here/rights.c"
"$llvm/clang" --target=aarch64-linux-gnu "${flags[@]}" -mgeneral-regs-only -o "$out/a64-faults" "$here/a64-faults.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -Wl,-N -mno-sse -mno-mmx -o "$out/region-smc-x86" "$here/x86-region-smc.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/persist-x86" "$here/x86-persist.c"
"$llvm/clang" --target=x86_64-linux-gnu "${flags[@]}" -mno-sse -mno-mmx -o "$out/fork-x86" "$here/x86-fork.c"
"$llvm/clang" --target=x86_64-linux-gnu -nostdlib -static -fuse-ld=lld -o "$out/hello-x86" "$here/hello-x86.S"
"$llvm/clang" --target=aarch64-linux-gnu -nostdlib -static -fuse-ld=lld -o "$out/hello-a64" "$here/hello-a64.S"
# a small region set in the build option the module ships with: loops-x86's executed blocks are dumped by a -DKB_HOT build,
# lifted with the epoch guard and built in with every source (-DKB_AOT, -DKB_EPOCH=1, the flat backing)
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -DKB_HOT -o "$out/katybug-hot" "$root"/src/gmux/katybug/*.c -lm -lz
mkdir -p "$out/hot-loops"
KATYBUG_SEGMENTS=1 KATYBUG_HOT="$out/hot-loops" "$out/katybug-hot" "$out/loops-x86" > /dev/null 2>&1 || true
"$root/scripts/ts" "$root/experiments/aot-oracle/scripts/lift.ts" --temps --windows --regs --only=1 --epochs \
	"$out/aot-loops.c" 1 "$(ls -S "$out"/hot-loops/*.hot | head -1)" 2> "$out/aot-loops.log"
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -DKB_AOT -DKB_COUNT -DKB_EPOCH=1 -DKB_FLAT=1048576 \
	-I"$root/src/gmux/katybug" -o "$out/katybug-aot" "$root"/src/gmux/katybug/*.c "$out/aot-loops.c" -lm -lz

# the ELFs for tests/c/run.ts's katybug probe, which runs them inside a machine
mkdir -p "$root/build/katybug"
cp "$out"/hello-x86 "$out"/hello-a64 "$out"/guest-x86 "$out"/guest-a64 "$out"/signals-x86 "$out"/signals-a64 "$out"/flat-x86 \
	"$root/build/katybug/"

failed=0
check() {
	local name=$1 want=$2 wantrc=$3
	shift 3
	local got rc=0
	got=$("$@" 2> "$out/err") || rc=$?
	if [ "$got" = "$want" ] && [ "$rc" = "$wantrc" ]; then
		echo "PASS $name"
	else
		echo "FAIL $name (exit $rc, want $wantrc): $(head -c 300 "$out/err")"
		diff <(echo "$want") <(echo "$got") | head -10 || true
		failed=1
	fi
}
ref_rc=0
ref=$("$out/guest-native") || ref_rc=$?
check hello-x86 hello 0 "$out/katybug" "$out/hello-x86"
check hello-a64 hello 0 "$out/katybug" "$out/hello-a64"
# a file that ends inside its program headers or its segments is refused, not run past its end
for n in 100 300; do
	head -c $n "$out/hello-x86" > "$out/cut-$n"
	check cut-elf-$n "" 126 "$out/katybug" "$out/cut-$n"
done
check guest-x86 "$ref" "$ref_rc" "$out/katybug" "$out/guest-x86"
check guest-a64 "$ref" "$ref_rc" "$out/katybug" "$out/guest-a64"
check guest-x86-segments-1 "$ref" "$ref_rc" env KATYBUG_SEGMENTS=1 "$out/katybug" "$out/guest-x86"
check guest-a64-segments-64 "$ref" "$ref_rc" env KATYBUG_SEGMENTS=64 "$out/katybug" "$out/guest-a64"
# the block cache: a second run takes its blocks from the first's file and prints the same; one
# with other plan settings takes none (the file's provenance does not match)
cached() {
	local name=$1 want=$2 wantrc=$3 bin=$4 dir=$out/cache-$1 got rc=0
	mkdir -p "$dir"
	KATYBUG_CACHE=$dir "$out/katybug" "$bin" > /dev/null 2>&1 || true
	got=$(KATYBUG_STATS=1 KATYBUG_CACHE=$dir "$out/katybug" "$bin" 2> "$out/err") || rc=$?
	local hits other
	hits=$( (grep -o '[0-9]* from the cache' "$out/err" || true) | cut -d' ' -f1)
	other=$( (KATYBUG_PLAN=0 KATYBUG_STATS=1 KATYBUG_CACHE=$dir "$out/katybug" "$bin" 2>&1 > /dev/null || true) \
		| (grep -o '[0-9]* from the cache' || true) | cut -d' ' -f1)
	if [ "$got" = "$want" ] && [ "$rc" = "$wantrc" ] && [ "${hits:-0}" -gt 0 ] && [ "${other:-1}" = 0 ]; then
		echo "PASS $name ($hits blocks from the cache)"
	else
		echo "FAIL $name (exit $rc, want $wantrc; $hits from the cache, $other with other settings)"
		failed=1
	fi
}
cached cache-guest-x86 "$ref" "$ref_rc" "$out/guest-x86"
cached cache-guest-a64 "$ref" "$ref_rc" "$out/guest-a64"
# x86-persist.c: a block is saved with the hash of the bytes it was decoded from. Mode a runs code and rewrites it, b
# starts on the rewritten bytes and must not take a's block; w moves the code generation mid-run, and a second w run
# takes most blocks from the cache, the ones decoded before the move included
mkdir -p "$out/cache-persist" "$out/cache-persist-w"
check persist-x86-a "a 07" 0 env KATYBUG_CACHE="$out/cache-persist" "$out/katybug" "$out/persist-x86" a
check persist-x86-b-other-bytes "b 09" 0 env KATYBUG_CACHE="$out/cache-persist" "$out/katybug" "$out/persist-x86" b
check persist-x86-w-cold "w 79" 0 env KATYBUG_CACHE="$out/cache-persist-w" "$out/katybug" "$out/persist-x86" w
persist_got=$(KATYBUG_STATS=1 KATYBUG_CACHE="$out/cache-persist-w" "$out/katybug" "$out/persist-x86" w 2> "$out/err")
persist_dec=$( (grep -o '[0-9]* decoded, [0-9]* from the cache' "$out/err" || true) | tr -d ',')
read -r p_dec _ p_hit _ <<< "$persist_dec"
if [ "$persist_got" = "w 79" ] && [ "${p_dec:-99}" -lt "${p_hit:-0}" ]; then
	echo "PASS persist-x86-w-warm ($p_dec decoded, $p_hit from the cache)"
else
	echo "FAIL persist-x86-w-warm (output '$persist_got'; $persist_dec)"
	failed=1
fi
# x86-faults.expected is native Linux's: faults mid-rep, divide errors
check faults-x86 "$(cat "$here/x86-faults.expected")" 0 "$out/katybug" "$out/faults-x86"
# x86-regs.expected is native Linux's: every register and flag after SSE, x87 and string instructions,
# and at a fault inside one
check regs-x86 "$(cat "$here/x86-regs.expected")" 0 "$out/katybug" "$out/regs-x86"
# x86-slots.expected is native Linux's: stack slots written through pointers, by a callee, a signal
# handler, other widths, sse and rep stos, and read after a fault
check slots-x86 "$(cat "$here/x86-slots.expected")" 0 "$out/katybug" "$out/slots-x86"
# x86-calls.expected is native Linux's: registers and flags across calls, a fault in a callee, a return elsewhere
check calls-x86 "$(cat "$here/x86-calls.expected")" 0 "$out/katybug" "$out/calls-x86"
# x86-index.expected is native Linux's: masked and compared indexes, a mask that is loaded and changes, a store read
# by a later load, and a window that ends in a PROT_NONE page or a hole, where the access faults at its own address
check index-x86 "$(cat "$here/x86-index.expected")" 0 "$out/katybug" "$out/index-x86"
check index-x86-small-pieces "$(cat "$here/x86-index.expected")" 0 "$out/katybug-4k" "$out/index-x86"
# x86-loops.expected is native Linux's: loops over one base register while a window straddles a piece boundary, a page
# goes PROT_NONE or read-only, an index runs off the mapping, a far mapping comes and goes, another thread remaps the buffer at a
# futex wait and a signal handler remaps it
check loops-x86 "$(cat "$here/x86-loops.expected")" 0 "$out/katybug" "$out/loops-x86"
check loops-x86-small-pieces "$(cat "$here/x86-loops.expected")" 0 "$out/katybug-4k" "$out/loops-x86"
check loops-x86-guard "$(cat "$here/x86-loops.expected")" 0 "$out/katybug-epoch" "$out/loops-x86"
check loops-x86-flat "$(cat "$here/x86-loops.expected")" 0 "$out/katybug-flat" "$out/loops-x86"
check loops-x86-flat-guard "$(cat "$here/x86-loops.expected")" 0 "$out/katybug-flat-epoch" "$out/loops-x86"
# the superinstruction count build: its op and pair counters stay in bounds for the fused codes (above KB_PRIM)
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -fsanitize=bounds -fno-sanitize-recover=bounds \
	-DKB_COUNT -DKB_SUPER=1 -o "$out/katybug-count-sup" "$root"/src/gmux/katybug/*.c -lm -lz
check loops-x86-count-super "$(cat "$here/x86-loops.expected")" 0 "$out/katybug-count-sup" "$out/loops-x86"
# the same guest on the build with regions: the same output, and the regions are entered
: > "$out/aot.count"
check loops-x86-regions "$(cat "$here/x86-loops.expected")" 0 env KATYBUG_COUNT="$out/aot.count" "$out/katybug-aot" "$out/loops-x86"
aot_entries=$(awk '/^katybug count:/ { for (i = 3; i < NF; i += 2) if ($i == "entries") n += $(i + 1) } END { print n + 0 }' "$out/aot.count")
if [ "$aot_entries" -gt 0 ]; then
	echo "PASS loops-x86-regions-entered ($aot_entries entries)"
else
	echo "FAIL loops-x86-regions-entered (no region was entered)"
	failed=1
fi
check index-x86-flat "$(cat "$here/x86-index.expected")" 0 "$out/katybug-flat" "$out/index-x86"
# x86-flat.expected is native Linux's: loads and stores at an index read from memory on a buffer with a hole, a page without
# protection or write, one remapped by a signal handler or another thread, grown by brk, forked, and read at addresses that
# share its low 32 bits
for build in katybug katybug-4k katybug-epoch katybug-flat katybug-flat-epoch; do
	check flat-x86-$build "$(cat "$here/x86-flat.expected")" 0 "$out/$build" "$out/flat-x86"
done
# x86-commit.expected is native Linux's: what a fault leaves committed (a load into its own base, a push, call, ret, leave,
# xchg and cmpxchg on a bad page, rep stos and movs across a page, an access straddling one) and what the handler sees of
# the registers and flags, a signal in a loop, multiword add and subtract, and every condition after each flag-setting
# instruction. The syscall case needs a named run: katybug leaves r11 at 0x246
for build in katybug katybug-4k katybug-epoch; do
	check commit-x86-$build "$(cat "$here/x86-commit.expected")" 0 "$out/$build" "$out/commit-x86"
done
# x86-flags.expected is native Linux's: the flags of a cmp, add or sub, read by a cmov after a jump through a register
# into a block with cpuid
check flags-x86 "$(cat "$here/x86-flags.expected")" 0 "$out/katybug" "$out/flags-x86"
# prim-faults.expected is native Linux's on both architectures: musl's strlen, memcmp, strcmp and
# memchr, byte for byte, called at a page end, a hole, PROT_NONE and across mappings; a kernel that
# reaches a page it cannot read hands over to the function, which faults at the same address
for a in x86 a64; do
	check prim-faults-$a "$(cat "$here/prim-faults.expected")" 0 "$out/katybug" "$out/prim-$a"
	check prim-faults-$a-interpreted "$(cat "$here/prim-faults.expected")" 0 env KATYBUG_PRIM=0 "$out/katybug" "$out/prim-$a"
	check prim-faults-$a-memchr-only "$(cat "$here/prim-faults.expected")" 0 env KATYBUG_PRIM=memchr "$out/katybug" "$out/prim-$a"
	# the kernels ran (the stats line counts each function's calls), or the checks above prove nothing
	if KATYBUG_STATS=1 "$out/katybug" "$out/prim-$a" 2>&1 > /dev/null | grep 'prim strlen [1-9].* memcmp [1-9].* strcmp [1-9].* memchr [1-9]' > /dev/null; then
		echo "PASS prim-faults-$a-recognized"
	else
		echo "FAIL prim-faults-$a-recognized"
		failed=1
	fi
done
# a name in KATYBUG_PRIM is matched whole: crc32, memchrx and a name's prefix switch no kernel on
for e in crc32 memchrx mem; do
	if KATYBUG_PRIM=$e KATYBUG_STATS=1 "$out/katybug" "$out/prim-x86" 2>&1 > /dev/null | grep 'katybug: prim' > /dev/null; then
		echo "FAIL prim-names-$e"
		failed=1
	else
		echo "PASS prim-names-$e"
	fi
done
# returns.c: recursion, a return slot overwritten to another address, and a longjmp ten frames up;
# every return goes to the address in the return slot, however it got there
returns=$'fib 6765\nredirect 200\nunwind -50'
for a in x86 a64; do
	check returns-$a "$returns" 0 "$out/katybug" "$out/returns-$a"
	check returns-$a-segments-1 "$returns" 0 env KATYBUG_SEGMENTS=1 "$out/katybug" "$out/returns-$a"
done
# pieces.c: guest memory is host blocks of 64 KiB, and every check puts an access (stores of each
# width, pipe I/O, rep movs and stos, brk, mprotect and munmap splits) across a block boundary
pieces=$'image ok\nmap ok\nfill ok\nstraddle ok\npipe ok\nrep ok\nsplit ok\nbigwrite ok\nstack ok\nheap ok'
check pieces-x86 "$pieces" 0 "$out/katybug" "$out/pieces-x86"
check pieces-x86-small-pieces "$pieces" 0 "$out/katybug-4k" "$out/pieces-x86"
check pieces-a64 "$(grep -v '^rep' <<< "$pieces")" 0 "$out/katybug" "$out/pieces-a64"
check pieces-a64-small-pieces "$(grep -v '^rep' <<< "$pieces")" 0 "$out/katybug-4k" "$out/pieces-a64"
# KATYBUG_PIECE_SKEW starts each mmap block at an offset (a fixed one, and one that moves per block)
for skew in 0 48 0,1088; do
	check pieces-x86-skew-$skew "$pieces" 0 env KATYBUG_PIECE_SKEW=$skew "$out/katybug" "$out/pieces-x86"
	check pieces-a64-skew-$skew "$(grep -v '^rep' <<< "$pieces")" 0 env KATYBUG_PIECE_SKEW=$skew "$out/katybug" "$out/pieces-a64"
done
# image.c: a guest's file fills its image a piece at a time, on first touch. Each mode runs on a copy of
# the guest: a write to the file reaches the pieces not yet made and not the ones that were, a file
# cut short ends a piece past its end in SIGBUS (and a call on it in EFAULT), a child forked before and
# after each piece was touched reads the file's bytes (under fork-by-exec too, where it reads through
# the descriptor the exec kept), a fixed mapping over the image's tail or part of a piece and an
# mprotect or munmap in the middle of one leave the file's bytes everywhere else. The share modes
# do the same on a read-only array, whose pieces are the file's own pages until written: a store or
# a read() copies one piece, a fork, an mprotect or munmap, the parent's exit and a cut file leave
# the other holders and the file's bytes alone. The fshare modes run the same on a private file
# mapping the guest makes of the same bytes
for a in x86 a64; do
	for mode in read rewrite truncate fork replace protect share sharewrite sharefork shareprot shareexit sharerewrite sharetruncate \
		fshare fsharewrite fsharefork fshareprot fshareexit fsharerewrite fsharetruncate; do
		for build in katybug katybug-4k katybug-i64 katybug-epoch katybug-flat katybug-share katybug-share-4k katybug-share-i64; do
			cp "$out/image-$a" "$out/image-$a.w"
			check image-$a-$mode-$build "$mode ok" 0 "$out/$build" "$out/image-$a.w" $mode
		done
		for build in katybug katybug-share; do
			cp "$out/image-$a" "$out/image-$a.w"
			check image-$a-$mode-$build-fork-exec "$mode ok" 0 env KATYBUG_FORK=exec "$out/$build" "$out/image-$a.w" $mode
		done
	done
	# the pieces the guest did not touch were never made
	cp "$out/image-$a" "$out/image-$a.w"
	if KATYBUG_STATS=1 "$out/katybug" "$out/image-$a.w" rewrite 2>&1 > /dev/null \
		| awk '/image pieces/ { if ($4 > 0 && $4 + 0 < $7 + 0) ok = 1 } END { exit !ok }'; then
		echo "PASS image-$a-unfilled"
	else
		echo "FAIL image-$a-unfilled"
		failed=1
	fi
	# read-only pieces are the file's own pages until written: shared when read, one copy per piece written
	# (only in a build with sharing on; nothing is shared at 4 KiB pieces, which are below the size of a
	# file mapping; the file mapping modes share more than the three pieces the guest's own image does)
	for want in "share katybug-share 0 3" "sharewrite katybug-share 3 3" "sharewrite katybug-share-i64 3 3" \
		"share katybug-share-4k -1 0" "share katybug -1 0" "fshare katybug-share 0 5" "fsharewrite katybug-share 3 5" \
		"fsharewrite katybug-share-i64 3 5" "fshare katybug-share-4k -1 0" "fshare katybug -1 0"; do
		set -- $want
		cp "$out/image-$a" "$out/image-$a.w"
		if KATYBUG_STATS=1 "$out/$2" "$out/image-$a.w" $1 2>&1 > /dev/null | awk -v want="$3" -v min="$4" '
			/image pieces/ { s = $(NF - 2) + 0; c = $NF + 0
				ok = want < 0 ? (s == 0 && c == 0) : (s >= min && c == want) } END { exit !ok }'; then
			echo "PASS image-$a-$1-$2-shared"
		else
			echo "FAIL image-$a-$1-$2-shared"
			failed=1
		fi
	done
	# an image's pieces are 16 KiB: four times as many as at 64 KiB, and fewer pages held
	for build in katybug katybug-i64; do
		cp "$out/image-$a" "$out/image-$a.w"
		KATYBUG_STATS=1 "$out/$build" "$out/image-$a.w" rewrite 2>&1 > /dev/null \
			| awk '/image pieces/ { print $7 + 0, $12 }' > "$out/image-$a-$build.pieces"
	done
	if awk 'NR == FNR { n16 = $1; p16 = $2; next } { n64 = $1; p64 = $2 }
		END { exit !(n16 >= 3 * n64 && n16 <= 4 * n64 + 3 && p16 < p64) }' \
		"$out/image-$a-katybug.pieces" "$out/image-$a-katybug-i64.pieces"; then
		echo "PASS image-$a-piece-size"
	else
		echo "FAIL image-$a-piece-size: $(cat "$out/image-$a-katybug.pieces") against $(cat "$out/image-$a-katybug-i64.pieces")"
		failed=1
	fi
done
# a64-faults.c: AArch64 loads and stores that cross into an unmapped or PROT_NONE page, or start in one; the
# .expected is native Linux's in Docker linux/arm64 on an Apple core: si_addr is the first byte of the access
# that lies in the faulting page, so a split access into an unmapped page reports that page's first byte
check a64-faults "$(cat "$here/a64-faults.expected")" 0 "$out/katybug" "$out/a64-faults"
check a64-faults-small-pieces "$(cat "$here/a64-faults.expected")" 0 "$out/katybug-4k" "$out/a64-faults"
# fds.c: guest descriptors are the host's, so katybug's own (its stderr, a directory handle) sit above
# the guest's range, which ends at the base: the limit reports it, and close, dup2, dup3 and F_DUPFD
# past it fail; a full table (or a lowered RLIMIT_NOFILE, also in a fork child) refuses new
# descriptors with EMFILE, calls on a number past the base give EBADF; a guest that closes every
# descriptor still gets katybug's stats line
fds=$'dents ok\nreuse ok\nstderr ok\nlimit ok\nclose-1000 ok\nclose-range ok\nclose-limit ok\ndup-below ok\ndup-limit ok\ndup-1000 ok\ndup-from-limit ok\ndupfd-below ok\ndupfd-limit ok\ndupfd-1000 ok\nfcntl-limit ok\nopen-emfile ok\nsocket-emfile ok\nsocketpair-emfile ok\npipe-emfile ok\ndup-emfile ok\ndupfd-emfile ok\naccept-emfile ok\naccept4-emfile ok\neventfd-emfile ok\nepoll-emfile ok\ntimerfd-emfile ok\ninotify-emfile ok\nsocket-after ok\nebadf-read ok\nebadf-write ok\nebadf-pread ok\nebadf-pwrite ok\nebadf-readv ok\nebadf-writev ok\nebadf-fstat ok\nebadf-ioctl ok\nebadf-lseek ok\nebadf-mmap ok\nebadf-poll ok\nebadf-select ok\nsetrlimit-low ok\nsetrlimit-read ok\nsetrlimit-up ok\nlimit-open ok\ndents-after ok\nfork-child ok'
stats='"$@" 2>&1 > /dev/null | cut -c1-8 | head -1'
for a in x86 a64; do
	check fds-$a "$fds" 0 "$out/katybug" "$out/fds-$a"
	check fds-$a-stats "katybug:" 0 bash -c "$stats" - env KATYBUG_STATS=1 "$out/katybug" "$out/fds-$a"
	check fds-$a-fork-exec "$fds" 0 env KATYBUG_FORK=exec "$out/katybug" "$out/fds-$a"
	check fds-$a-low-limit "$fds" 0 bash -c 'ulimit -n 256; exec "$@"' - "$out/katybug" "$out/fds-$a"
done
# fsnotify.c: statfs reports the host's file system type and inotify reports a create and a delete in a watched
# directory (a host without them prints none: macOS has no Linux file system types and no inotify)
if [ "$(uname)" = Linux ]; then
	fsn=$'statfs ok\ninotify create ok\ninotify delete ok'
else
	fsn=$'statfs none\ninotify none'
fi
for a in x86 a64; do
	check fsnotify-$a "$fsn" 0 "$out/katybug" "$out/fsnotify-$a"
done
# bigsend.c: one send of 17 MiB (past 256 pieces at 64 KiB, and past 1024 at 4 KiB) reaches a forked
# reader whole, through sendto and through sendmsg
bigsend=$'sendto ok\nsendmsg ok'
for a in x86 a64; do
	check bigsend-$a "$bigsend" 0 "$out/katybug" "$out/bigsend-$a"
	check bigsend-$a-small-pieces "$bigsend" 0 "$out/katybug-4k" "$out/bigsend-$a"
done
check bigsend-x86-fork-exec "$bigsend" 0 env KATYBUG_FORK=exec "$out/katybug" "$out/bigsend-x86"
# x86-fork.c: two fork children see the code as it is at the fork, and the parent keeps its own (mode s: code
# rewritten between the parent's run and the fork, then again in each child; x: rewritten only in the children,
# after they ran it; y: rewritten in the child before it runs it; c: a function only the child runs; m: string
# moves after the parent warmed the load and store caches); by exec, with every build that changes decoding,
# and ten times on one KATYBUG_CACHE directory (the child must not use the parent's cache table)
for mode in s x y c m; do
	case $mode in
		s) want=$'c 009\nd 005\nc 009\nd 005\np 009\nq 007' ;;
		x) want=$'c 007\nd 005\nc 007\nd 005\np 007\nq 007' ;;
		y) want=$'c 005\nd 006\nc 005\nd 006\np 007\nq 007' ;;
		c) want=$'c 029\nd 107\ne 107\nc 029\nd 107\ne 107\np 107\nq 107' ;;
		m) want=$'c 001\np 001' ;;
	esac
	check fork-x86-$mode "$want" 0 "$out/katybug" "$out/fork-x86" $mode
	for build in katybug katybug-4k katybug-epoch katybug-flat; do
		check fork-x86-$mode-exec-$build "$want" 0 env KATYBUG_FORK=exec "$out/$build" "$out/fork-x86" $mode
	done
	for i in 1 2 3 4 5 6 7 8 9 10; do
		mkdir -p "$out/cache-fork-$mode"
		check fork-x86-$mode-cache-$i "$want" 0 env KATYBUG_FORK=exec KATYBUG_CACHE="$out/cache-fork-$mode" "$out/katybug" "$out/fork-x86" $mode
	done
done
# the second child takes blocks the first one reported (a table of the parent's), the first takes none
taken=$( (KATYBUG_STATS=1 KATYBUG_FORK=exec "$out/katybug" "$out/fork-x86" x 2>&1 > /dev/null || true) | (grep -o '[0-9]* taken from a table' || true) | cut -d' ' -f1)
if [ -n "$taken" ] && [ "$taken" -gt 0 ] 2> /dev/null; then
	echo "PASS fork-x86-table (the second child took $taken)"
else
	echo "FAIL fork-x86-table (blocks taken from the parent's table: '$taken')"
	failed=1
fi
# mode b: a parent table of 40000 blocks (over 4 MiB, sent in chunks): the last child takes most of them
big=$'c 000\nc 001\nc 002\nc 003\nc 004\nc 005\nc 006\nc 007\nc 008\np 001'
check fork-x86-b "$big" 0 "$out/katybug" "$out/fork-x86" b
check fork-x86-b-exec "$big" 0 env KATYBUG_FORK=exec "$out/katybug" "$out/fork-x86" b
taken=$( (KATYBUG_STATS=1 KATYBUG_FORK=exec "$out/katybug" "$out/fork-x86" b 2>&1 > /dev/null || true) | (grep -o '[0-9]* taken from a table' || true) | tail -1 | cut -d' ' -f1)
if [ -n "$taken" ] && [ "$taken" -gt 30000 ] 2> /dev/null; then
	echo "PASS fork-x86-table-big (the last child took $taken)"
else
	echo "FAIL fork-x86-table-big (blocks taken from the parent's table: '$taken')"
	failed=1
fi
# prio.c: mknod (x86-64 only), mknodat, getpriority and setpriority, with the errors native Linux
# gives (EEXIST, ENOENT, EFAULT, EINVAL, ESRCH, EPERM, EACCES for a caller without privilege)
prio=$'mknod ok\nmknod-exists ok\nmknodat-exists ok\nmknodat ok\nmknod-missing-dir ok\nmknod-fault ok\nmknod-type ok\nmknod-device ok\ngetpriority ok\nsetpriority ok\ngetpriority-raised ok\nsetpriority-lower ok\ngetpriority-which ok\nsetpriority-which ok\ngetpriority-missing ok\nsetpriority-missing ok\nsetpriority-other ok'
check prio-x86 "$prio" 0 "$out/katybug" "$out/prio-x86"
check prio-a64 "$prio" 0 "$out/katybug" "$out/prio-a64"
# libm kernels: exp, log and pow run on the guest's behalf only where glibc 2.36 and 2.39 and musl 1.2.5 return
# the same bits (and, on AArch64, for the glibc build libm-sigs.h lists). libm-tables.txt holds the hash of each table as the three define them (libm-tables.sh); the
# kernel's copy must be the same value for value, and libm-vectors.txt (glibc 2.36 on x86-64 without FMA,
# glibc 2.36 and musl 1.2.5 on AArch64, run natively) must come out of the kernel bit for bit wherever it runs
if awk 'NR > 1 && ($2 != $3 || $2 != $4 || $2 != $5) { bad = 1 } END { exit bad }' "$here/libm-tables.txt"; then
	check libm-tables "$(awk 'NR > 1 { print $1, $2 }' "$here/libm-tables.txt")" 0 "$out/libm-tables"
else
	echo "FAIL libm-tables.txt: the sources' tables differ from each other or from the kernel's"
	failed=1
fi
check libm-vectors $'exp 2400 inputs: x86-64 kernel ran 2288, 0 differing; AArch64 musl kernel ran 2288, 0 differing; AArch64 glibc kernel ran 2288, 0 differing\nlog 2400 inputs: x86-64 kernel ran 2327, 0 differing; AArch64 musl kernel ran 2327, 0 differing; AArch64 glibc kernel ran 2327, 0 differing\npow 2400 inputs: x86-64 kernel ran 1511, 0 differing; AArch64 musl kernel ran 1511, 0 differing; AArch64 glibc kernel ran 1511, 0 differing' 0 \
	"$out/libm-kernel" "$here/libm-vectors.txt"
# x86-cpuid.c: no FMA, AVX or FMA4 reported, so a guest's libm takes its SSE2 variants
check cpuid-x86 $'fma 0\nosxsave 0\navx 0\nleaf7 0\nfma4 0' 0 "$out/katybug" "$out/cpuid-x86"
# epochs.c: a mapping, the signal state, executable code or a descriptor changes in the middle of a
# loop that is already a trace, once and every few iterations; each loop's result is what native Linux
# gives (x86-64 run there too), and the traces really ran
epochs=$'map-remap ok\nmap-churn ok\nmap-protect ok\nmap-unmap ok\nsig-install ok\nsig-unmask ok\nsig-churn ok\nsig-async ok\ncode-flip ok\ncode-churn ok\ncode-remap ok\ncode-smc ok\nfd-dup ok\nfd-churn ok'
for a in x86 a64; do
	check epochs-$a "$epochs" 0 "$out/katybug" "$out/epochs-$a"
	check epochs-$a-small-pieces "$epochs" 0 "$out/katybug-4k" "$out/epochs-$a"
	check epochs-$a-segments-1 "$epochs" 0 env KATYBUG_SEGMENTS=1 "$out/katybug" "$out/epochs-$a"
	check epochs-$a-guard "$epochs" 0 "$out/katybug-epoch" "$out/epochs-$a"
	check epochs-$a-guard-segments-1 "$epochs" 0 env KATYBUG_SEGMENTS=1 "$out/katybug-epoch" "$out/epochs-$a"
	check epochs-$a-flat "$epochs" 0 "$out/katybug-flat" "$out/epochs-$a"
	check epochs-$a-flat-guard "$epochs" 0 "$out/katybug-flat-epoch" "$out/epochs-$a"
	# grep reads to the end: a -q that exits on its match leaves the later report lines a SIGPIPE, which pipefail fails
	if KATYBUG_STATS=1 "$out/katybug" "$out/epochs-$a" 2>&1 > /dev/null | grep '[1-9][0-9]* traces' > /dev/null; then
		echo "PASS epochs-$a-traced"
	else
		echo "FAIL epochs-$a-traced"
		failed=1
	fi
done
# rights.c: stores to read-only pages, fetches from pages that are not executable, system calls on buffers
# that lack the right, a loop that loses a right mid-run, and code rewritten with no mprotect (a store, a
# store through another address, a read(), a second thread, a store into the same block); the .expected
# files are native Linux's (x86-64 on a Zen 5 host with protection keys, AArch64 on an Apple core in
# Docker, where an execute-only page still reads)
for a in x86 a64; do
	for build in katybug katybug-4k katybug-epoch katybug-flat katybug-flat-epoch; do
		check rights-$a-$build "$(cat "$here/rights-$a.expected")" 0 "$out/$build" "$out/rights-$a"
	done
done
# a store to data on a page of decoded code decodes nothing again (at most a trace of the loop), and
# code written in each iteration decodes once per iteration
decoded() {
	KATYBUG_STATS=1 "$@" 2>&1 > /dev/null | sed -n 's/^katybug: decoded \([0-9]*\) blocks$/\1/p'
}
for a in x86 a64; do
	short=$(decoded "$out/katybug" "$out/rights-$a" smc-data 200)
	long=$(decoded "$out/katybug" "$out/rights-$a" smc-data 2000)
	# a hot loop becomes a trace once (a block more) at one length and not at the other
	if [ -n "$short" ] && [ -n "$long" ] && [ $((long - short)) -le 2 ]; then
		echo "PASS rights-$a-data-decodes-once ($short blocks at 200 iterations, $long at 2000)"
	else
		echo "FAIL rights-$a-data-decodes-once: $short blocks at 200 iterations, $long at 2000"
		failed=1
	fi
	short=$(decoded "$out/katybug" "$out/rights-$a" smc-jit 200)
	long=$(decoded "$out/katybug" "$out/rights-$a" smc-jit 2000)
	if [ -n "$short" ] && [ -n "$long" ] && [ $((long - short)) -ge 1800 ]; then
		echo "PASS rights-$a-jit-decodes-each ($short blocks at 200 iterations, $long at 2000)"
	else
		echo "FAIL rights-$a-jit-decodes-each: $short blocks at 200 iterations, $long at 2000"
		failed=1
	fi
done
# x86-region-smc.c: the immediate of a loop's add is rewritten between calls and the code generation
# moves; lifted by experiments/aot-oracle/scripts/regions-guards.sh it checks a region against old code
check region-smc-x86 "region-smc ok" 0 "$out/katybug" "$out/region-smc-x86"
check region-smc-x86-segments-1 "region-smc ok" 0 env KATYBUG_SEGMENTS=1 "$out/katybug" "$out/region-smc-x86"
# signals.expected is the x86-64 build's output on native Linux; SIGTERM's default action ends it.
# a CI runner starts steps with SIGPIPE ignored, so the default case sets it back first
dfl=(perl -e '$SIG{PIPE} = "DEFAULT"; exec @ARGV or die')
check signals-x86 "$(cat "$here/signals.expected")" 143 "${dfl[@]}" "$out/katybug" "$out/signals-x86"
check signals-a64 "$(cat "$here/signals.expected")" 143 "${dfl[@]}" "$out/katybug" "$out/signals-a64"
# started with SIGPIPE ignored, which exec keeps (native Linux prints 1 on the first line)
ignored=$(sed '1s/ 0$/ 1/' "$here/signals.expected")
check signals-x86-ignored "$ignored" 143 bash -c "trap '' PIPE; exec \"\$@\"" - "$out/katybug" "$out/signals-x86"
check signals-a64-ignored "$ignored" 143 bash -c "trap '' PIPE; exec \"\$@\"" - "$out/katybug" "$out/signals-a64"
# the block functions of the hash kernels (hash.c) against openssl, across the padding boundaries
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -O2 -Wall -Wextra -Werror -o "$out/hashbench" \
	"$root/experiments/string-kernels/hashbench.c" "$root/src/gmux/katybug/hash.c"
for n in 0 1 3 15 16 17 31 32 33 55 56 63 64 65 111 112 119 120 127 128 129 256 1000; do
	if [ $n = 0 ]; then : > "$out/hash-in"; else seq 1 1000 | head -c $n > "$out/hash-in"; fi
	for a in md5 sha1 sha256 sha512; do
		check hash-blocks-$a-$n "$(openssl dgst -$a < "$out/hash-in" | sed 's/.* //')" 0 \
			bash -c '"$0" check "$1" < "$2"' "$out/hashbench" $a "$out/hash-in"
	done
	check hash-blocks-cksum-$n "$(cksum < "$out/hash-in")" 0 \
		bash -c '"$0" check "$1" < "$2"' "$out/hashbench" cksum "$out/hash-in"
done
# the cksum steps over the polynomial's own table (hash.c) against the table kernel at every length, the
# carry-less fold where this host has one and slice-by-16 with it left out
for variant in fold slice16; do
	flag=
	[ $variant = slice16 ] && flag=-DKB_NO_FOLD
	cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE $flag -O2 -Wall -Wextra -Werror -o "$out/cksum-fold-$variant" \
		"$here/cksum-fold.c" "$root/src/gmux/katybug/hash.c"
	got=$("$out/cksum-fold-$variant" || true)
	if [[ "$got" == *", ok" ]]; then
		echo "PASS cksum-fold-$variant ($got)"
	else
		echo "FAIL cksum-fold-$variant: $got"
		failed=1
	fi
done
# fork-hints.c includes fork.c with calloc refused; every other source links in (main.c's main renamed)
# (fork.c is built here too, for persist-pack)
hint_objs=()
pack_objs=()
for f in "$root"/src/gmux/katybug/*.c; do
	o="$out/hints-${f##*/}.o"
	defs=
	[ "${f##*/}" = main.c ] && defs=-Dmain=katybug_main
	cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -Wall -Wextra -Werror $defs -c "$f" -o "$o"
	[ "${f##*/}" = fork.c ] || hint_objs+=("$o")
	[ "${f##*/}" = persist.c ] || pack_objs+=("$o")
done
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -Wall -Wextra -Werror \
	-o "$out/fork-hints" "$here/fork-hints.c" "${hint_objs[@]}" -lm -lz
check fork-hints "fork-hints ok" 0 "$out/fork-hints"
# persist-pack.c includes persist.c with every request of 512 KiB or more refused, and packs 40000 blocks
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -Wall -Wextra -Werror \
	-o "$out/persist-pack" "$here/persist-pack.c" "${pack_objs[@]}" -lm -lz
check persist-pack "persist-pack ok" 0 "$out/persist-pack"
# prim-rows.c runs every row of prim.c's table on both architectures: a call the row cannot serve gives up and
# leaves every register and mapped byte as it was, and the table keeps the contract of kb.h
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -DKB_ZLIB -O2 -Wall -Wextra -Werror -I"$root/src/gmux/katybug" \
	-o "$out/prim-rows" "$here/prim-rows.c" $(ls "$root"/src/gmux/katybug/*.c | grep -v '/main\.c$') -lm -lz
if "$out/prim-rows" > "$out/prim-rows.out"; then
	echo "PASS prim-rows ($(grep -c '^PASS' "$out/prim-rows.out") checks)"
else
	grep -v '^PASS' "$out/prim-rows.out" || true
	failed=1
fi
exit $failed
