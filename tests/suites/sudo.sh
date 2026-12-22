#!/usr/bin/env bash
# sudo on native musl and on gmux from one command: its check recipes per test and the permission
# transcript, with the comparison printed. The native side builds the same sudo source with the same
# configure options in an Alpine container on a Linux host with docker (NATIVE_HOST required; no
# --privileged, default capabilities, CPUs and memory capped, work in a tmpfs, nothing left on the host);
# the gmux side boots build/kernel in Node, a fresh machine per group and per transcript.
# usage: tests/suites/sudo.sh <sudo.wasm> <sudo evacuated.wasm> <sudo-who.wasm> <sudo-1.9.17p2.tar.gz> <check tree>
# TRANSCRIPT_RUNS machine runs per form (default 2); OUT where the files go (default a temp dir)
set -euo pipefail
sudo_wasm=${1:?usage: tests/suites/sudo.sh <sudo.wasm> <sudo evacuated.wasm> <sudo-who.wasm> <tarball> <check tree>}
evac=${2:?sudo evacuated.wasm}
who=${3:?sudo-who.wasm}
tarball=${4:?sudo-1.9.17p2.tar.gz}
tree=${5:?check tree}
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
host=${NATIVE_HOST:?set NATIVE_HOST to an ssh host with docker, or local}
image=${NATIVE_IMAGE:-gmux-gate-alpine:latest}
runs=${TRANSCRIPT_RUNS:-2}
out=${OUT:-$(mktemp -d)}
mkdir -p "$out"
echo "4a38a1ab3adb1199257edc2a7c4a2bd714665eb605b04368843b06dada2cfcfb  $tarball" | shasum -a 256 -c - > /dev/null

ssh "$host" 'mkdir -p ~/gmux-rig/t1/sudo'
scp -q "$tarball" "$host:gmux-rig/t1/sudo/sudo.tgz"
scp -q "$here/sudo-who.c" "$host:gmux-rig/t1/sudo/sudo-who.c"
scp -q "$here/sudo-native.sh" "$host:gmux-rig/t1/sudo/sudo-native.sh"
ssh "$host" 'rm -rf ~/gmux-rig/t1/sudo/sudo-data' 2> /dev/null || true
scp -q -r "$here/sudo-data" "$host:gmux-rig/t1/sudo/sudo-data"
ssh "$host" "docker run --rm --memory 4g --cpus 4 --tmpfs /sc:exec,suid,dev,size=1500m \
	-v \"\$HOME/gmux-rig/t1/sudo:/in:ro\" -v \"\$HOME/gmux-rig/t1/sudo/sudo-data:/sudo-data:ro\" \
	$image sh /in/sudo-native.sh all" > "$out/native.txt"

for form in own guarded; do
	for i in $(seq "$runs"); do
		FORM=$form node --no-warnings --experimental-strip-types "$here/sudo-gmux.ts" "$sudo_wasm" "$evac" "$who" \
			> "$out/gmux-$form-$i.txt"
	done
done
for group in util sudoers src; do
	MODE=check node --no-warnings --experimental-strip-types "$here/sudo-gmux.ts" "$tree" "$group" \
		> "$out/check-$group.txt"
done

for f in "$out"/gmux-*-*.txt; do
	echo "== $(basename "$f")"
	"$root/scripts/ts" "$here/sudo-diff.ts" "$out/native.txt" "$f" || true
done
"$root/scripts/ts" "$here/lua-diff.ts" <(grep -E '^(PASS|FAIL|SKIP) ' "$out/native.txt") \
	<(cat "$out"/check-*.txt | grep -E '^(PASS|FAIL|SKIP) ')
