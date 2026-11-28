#!/usr/bin/env bash
# the instruction corpus (x86-ops.ts): run natively on a Linux x86-64 host (NATIVE_HOST required,
# the binary under ~/gmux-rig/k3) and under a native build of katybug here; every case
# must match. usage: tests/c/katybug/ops.sh
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../../.." && pwd)
host=${NATIVE_HOST:?set NATIVE_HOST to an ssh host with docker, or local}
out=$(mktemp -d)
cc -std=c11 -D_DEFAULT_SOURCE -D_DARWIN_C_SOURCE -O2 ${KATYBUG_CFLAGS:-} -o "$out/katybug" "$root"/src/gmux/katybug/*.c -lm
"$root/scripts/ts" "$here/x86-ops.ts" > "$out/x86-ops.S"
clang --target=x86_64-linux-gnu -nostdlib -static -fuse-ld=lld -o "$out/x86-ops" "$out/x86-ops.S"
ssh "$host" 'mkdir -p ~/gmux-rig/k3 && cat > ~/gmux-rig/k3/x86-ops && chmod +x ~/gmux-rig/k3/x86-ops && ~/gmux-rig/k3/x86-ops' \
	< "$out/x86-ops" > "$out/native.bin"
"$out/katybug" "$out/x86-ops" > "$out/katybug.bin"
"$root/scripts/ts" "$here/x86-ops-diff.ts" "$out/x86-ops.S" "$out/native.bin" "$out/katybug.bin"
# memory operands that fault or straddle a hole: x86-sse-faults prints each probe's fault and registers, natively and under katybug
clang --target=x86_64-linux-gnu -nostdlib -static -fuse-ld=lld -O2 -ffreestanding -fno-stack-protector -fno-builtin \
	-o "$out/x86-sse-faults" "$here/x86-sse-faults.c"
ssh "$host" 'cat > ~/gmux-rig/k3/x86-sse-faults && chmod +x ~/gmux-rig/k3/x86-sse-faults && ~/gmux-rig/k3/x86-sse-faults' \
	< "$out/x86-sse-faults" > "$out/sse-faults.native"
"$out/katybug" "$out/x86-sse-faults" > "$out/sse-faults.katybug"
if diff "$out/sse-faults.native" "$out/sse-faults.katybug" > "$out/sse-faults.diff"; then
	echo "sse faults: $(wc -l < "$out/sse-faults.native" | tr -d ' ') probes equal"
else
	head -20 "$out/sse-faults.diff"
	echo "sse faults: differ"
	exit 1
fi
