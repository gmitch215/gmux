#!/usr/bin/env bash
# BusyBox's own testsuite (testsuite/runtest) natively and on gmux from one command, test by test, with the
# comparison printed. Both arms run the same BusyBox source and wasm_defconfig, the same testsuite/ and the
# same driver (busybox-test.sh) under the build's own hush: gmux runs the wasm32 build in a machine under
# Node, the native arm runs a native build of that source with its binary mounted over the container's
# /bin/busybox, as root in a read-only linux/amd64 container with size-capped tmpfs for /bb and /tmp.
# The native build is made from the patched tree as build/batch/run7/CONT-7f/bb-native-build.sh describes.
# usage: BB_SRC=<tree with testsuite/> BB_NATIVE=<its native busybox> BB_CONFIG=<the machine build's .config>
#        NATIVE_HOST=<ssh host with docker | local> tests/suites/busybox.sh [applet...]
# GMUX_BUILD stages another build (default build/); BB_LOG=1 keeps each failing test's diff in the console
# files under the work directory; the work directory is ~/gmux-rig/t3/bb on a remote host, build/suite/bb here.
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
: "${BB_SRC:?}" "${BB_NATIVE:?}" "${BB_CONFIG:?}"
host=${NATIVE_HOST:?set NATIVE_HOST to an ssh host with docker, or local}
image=${BB_IMAGE:-alpine:3.20}
node=(node --no-warnings --experimental-strip-types)
out=$(mktemp -d)

# the tree both arms read: /bb/testsuite, /bb/busybox (native) and /bb/.config
mkdir -p "$out/tar/bb"
cp -R "$BB_SRC/testsuite" "$out/tar/bb/testsuite"
cp "$BB_NATIVE" "$out/tar/bb/busybox"
cp "$BB_CONFIG" "$out/tar/bb/.config"
tar -C "$out/tar" -cf "$out/bb.tar" bb

if [ "$host" = local ]; then
	work=$root/build/suite/bb
	mkdir -p "$work"
	on_host() { (cd "$work" && sh -c "$1"); }
	put() { cp "$1" "$work/$2"; }
	get() { cp "$work/$1" "$2"; }
else
	work='$HOME/gmux-rig/t3/bb'
	on_host() { ssh "$host" "cd ~/gmux-rig/t3/bb && $1"; }
	put() { scp -q "$1" "$host:gmux-rig/t3/bb/$2"; }
	get() { scp -q "$host:gmux-rig/t3/bb/$1" "$2"; }
	free=$(ssh "$host" "df --output=avail -BG / | tail -1 | tr -dc 0-9")
	[ "$free" -ge 25 ] || {
		echo "$host has ${free} GB free, under 25: not starting" >&2
		exit 1
	}
	ssh "$host" 'mkdir -p ~/gmux-rig/t3/bb'
fi
put "$out/bb.tar" bb.tar
put "$BB_NATIVE" busybox
put "$here/busybox-test.sh" test.sh

# native: the tree unpacks into a capped tmpfs; the container's own applets are the build's
on_host "docker run --rm --platform linux/amd64 --memory 2g --cpus 2 --read-only --tmpfs /bb:exec,size=128m --tmpfs /tmp:exec,size=1g \
	-v \"$work/bb.tar:/bb.tar:ro\" -v \"$work/busybox:/bin/busybox:ro\" -v \"$work/test.sh:/test.sh:ro\" \
	$image sh -c 'tar -xf /bb.tar -C / && chown -R 0:0 /bb && BB_LOG=${BB_LOG:-} sh /test.sh $*'" > "$out/native.txt"

# gmux
"${node[@]}" "$here/busybox-gmux.ts" "$BB_SRC/testsuite" "$BB_CONFIG" "$@" > "$out/gmux.txt"

echo "# results in $out"
"${node[@]}" "$here/busybox-diff.ts" "$out/native.txt" "$out/gmux.txt"
