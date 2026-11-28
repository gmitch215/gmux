#!/usr/bin/env bash
# copies a staged kernel (scripts/build-kernel.sh's output directory) into vendor/ for the worker
# usage: scripts/stage.sh <dir holding vmlinux.wasm, busybox.wasm, initramfs.bin and manifest.json>
set -euo pipefail
here=$(cd "$(dirname "$0")/.." && pwd)
kernel=${1:?usage: scripts/stage.sh <staged kernel directory>}
mkdir -p "$here/vendor"
for f in vmlinux.wasm busybox.wasm initramfs.bin manifest.json; do
	cp "$kernel/$f" "$here/vendor/$f"
done
