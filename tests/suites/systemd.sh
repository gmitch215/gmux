#!/usr/bin/env bash
# the systemd transcript (tests/suites/systemd/fx/transcript.sh) natively and on gmux from one command, step by step,
# with the comparison printed. The native arm is the pinned release built natively with the census options and run as
# PID 1 in a container with no host mounts and never --privileged; the gmux arm is a machine whose PID 1 and helpers
# are the census build of the same release (tests/suites/systemd-gmux.ts).
# usage: SD_TGZ=<release tarball> SD_SRC=<its unpacked tree> SD_STAGE=<dir of the census programs, see systemd-gmux.ts>
#        NATIVE_HOST=<ssh host with docker | local> tests/suites/systemd.sh
# NATIVE_OPTS replaces the container options (default below); NATIVE_ONLY=1 skips the gmux arm; GMUX_BUILD stages another
# build; the work directory is ~/gmux-rig/t3/systemd on a remote host, build/suite/systemd here
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
root=$(cd "$here/../.." && pwd)
: "${SD_TGZ:?}" "${SD_SRC:?}" "${SD_STAGE:?}"
host=${NATIVE_HOST:?set NATIVE_HOST to an ssh host with docker, or local}
opts=${NATIVE_OPTS:---memory 2g --cpus 2 --cgroupns=private --security-opt writable-cgroups=true --tmpfs /run --tmpfs /tmp}
node=(node --no-warnings --experimental-strip-types)
out=$(mktemp -d)

# the build context: the tarball and the fixture's files at their paths
ctx=$out/ctx
mkdir -p "$ctx/rootfs"
cp "$SD_TGZ" "$ctx/systemd.tgz"
cp "$root/docker/systemd-native.Dockerfile" "$ctx/Dockerfile"
"${node[@]}" "$here/systemd-gmux.ts" --fixture "$SD_SRC" | while IFS== read -r dst src; do
	mkdir -p "$ctx/rootfs$(dirname "$dst")"
	cp "$src" "$ctx/rootfs$dst"
	# the machine's initramfs gives every file mode 0755
	chmod 755 "$ctx/rootfs$dst"
done
tar -C "$ctx" -cf "$out/ctx.tar" .

if [ "$host" = local ]; then
	on_host() { sh -c "$1"; }
	put() { cp "$1" "$work/$2"; }
	work=$root/build/suite/systemd
	mkdir -p "$work"
else
	work='$HOME/gmux-rig/t3/systemd'
	on_host() { ssh "$host" "cd ~/gmux-rig/t3/systemd && $1"; }
	put() { scp -q "$1" "$host:gmux-rig/t3/systemd/$2"; }
	ssh "$host" 'mkdir -p ~/gmux-rig/t3/systemd'
fi
put "$out/ctx.tar" ctx.tar

# the image, once per context, under the box-wide download lock; its tag hashes the tarball, the Dockerfile and the fixture
tag=gmux-systemd-native:$( (
	cat "$SD_TGZ" "$ctx/Dockerfile"
	find "$ctx/rootfs" -type f | sort | xargs cat
) | shasum -a 256 | cut -c1-12)
dir=ctx-${tag#*:}
on_host "docker image inspect $tag > /dev/null 2>&1 || { mkdir /tmp/paisley-net.lock && { mkdir -p $dir; tar -C $dir -xf ctx.tar; docker build -q -t $tag $dir; rc=\$?; rmdir /tmp/paisley-net.lock; exit \$rc; }; }"
on_host "docker run --rm $tag cat /built-from.txt" > "$out/native-built-from.txt"

# the native arm: PID 1 is the release's systemd; the transcript runs as a unit and leaves its file under /run
name=systemd-fx-$$
on_host "docker run --rm -d --name $name $opts $tag > /dev/null"
trap 'on_host "docker stop -t 2 $name > /dev/null 2>&1" || true' EXIT
on_host "for i in \$(seq 1 120); do docker exec $name test -e /run/transcript.done 2> /dev/null && break; sleep 2; done"
on_host "docker exec $name cat /run/transcript.out" > "$out/native.txt"
on_host "docker logs $name 2>&1 | head -n 60" > "$out/native-boot.txt" || true
echo "# native: $(tail -n 1 "$out/native-built-from.txt"), tarball $(head -n 1 "$out/native-built-from.txt" | cut -d' ' -f1)"

[ "${NATIVE_ONLY:-}" = 1 ] && {
	echo "# results in $out"
	exit 0
}
"${node[@]}" "$here/systemd-gmux.ts" "$SD_STAGE" "$SD_SRC" > "$out/gmux.txt"
echo "# results in $out"
"${node[@]}" "$here/systemd-diff.ts" "$out/native.txt" "$out/gmux.txt"
