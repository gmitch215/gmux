#!/usr/bin/env bash
# libc++, libc++abi and libunwind for wasm32-linux-musl with wasm exceptions, from the LLVM monorepo
# under $LINUX_WASM, installed into <prefix> (include/c++/v1, lib/libc++.a, libc++abi.a, libunwind.a)
# usage: build-libcxx.sh <prefix> <build dir>
set -euo pipefail
here=$(cd "$(dirname "$0")" && pwd)
P=${1:?prefix}
B=${2:?build dir}
export LINUX_WASM=${LINUX_WASM:-/rig/linux-wasm}
export REAL_LLVM=${REAL_LLVM:-$LINUX_WASM/workspace/install/llvm/bin}
MONO=$LINUX_WASM/workspace/src/llvm
CC=$here/../cc-strict
# the monorepo is read-only and its libc++abi declares wasm's destructor type wrongly: patch a copy
SRC=$B/src
if [ ! -f "$SRC/.patched" ]; then
	mkdir -p "$SRC/llvm"
	for d in runtimes libcxx libcxxabi libunwind cmake third-party; do cp -r "$MONO/$d" "$SRC/$d"; done
	for d in cmake utils; do cp -r "$MONO/llvm/$d" "$SRC/llvm/$d"; done
	for p in "$here"/../../src/libcxx/patches/*.patch; do patch -d "$SRC" -p1 -s < "$p"; done
	touch "$SRC/.patched"
fi
AR=$LINUX_WASM/tools/fake-llvm/llvm-ar
FLAGS="-fPIC -D__linux__ -fwasm-exceptions -D__USING_WASM_EXCEPTIONS__"
cmake -G Ninja -S "$SRC/runtimes" -B "$B" -DCMAKE_BUILD_TYPE=Release -DCMAKE_INSTALL_PREFIX="$P" \
	-DCMAKE_SYSTEM_NAME=Linux -DCMAKE_SYSTEM_PROCESSOR=wasm32 \
	-DCMAKE_C_COMPILER="$CC" -DCMAKE_CXX_COMPILER="$CC" -DCMAKE_ASM_COMPILER="$CC" \
	-DCMAKE_AR="$AR" -DCMAKE_RANLIB="$LINUX_WASM/tools/fake-llvm/llvm-ranlib" \
	-DCMAKE_C_FLAGS="$FLAGS" -DCMAKE_CXX_FLAGS="$FLAGS" -DCMAKE_ASM_FLAGS="$FLAGS" \
	-DCMAKE_TRY_COMPILE_TARGET_TYPE=STATIC_LIBRARY \
	-DLLVM_ENABLE_RUNTIMES="libcxxabi;libcxx" -DLLVM_ENABLE_PER_TARGET_RUNTIME_DIR=OFF \
	-DLLVM_INCLUDE_TESTS=OFF -DLLVM_INCLUDE_DOCS=OFF \
	-DLIBCXX_ENABLE_SHARED=OFF -DLIBCXXABI_ENABLE_SHARED=OFF \
	-DLIBCXX_HERMETIC_STATIC_LIBRARY=ON -DLIBCXXABI_HERMETIC_STATIC_LIBRARY=ON \
	-DLIBCXX_HAS_MUSL_LIBC=ON -DLIBCXXABI_USE_LLVM_UNWINDER=OFF \
	-DLIBCXXABI_LIBUNWIND_INCLUDES="$SRC/libunwind/include" \
	-DLIBCXX_USE_COMPILER_RT=OFF -DLIBCXXABI_USE_COMPILER_RT=OFF \
	-DLIBCXX_INCLUDE_TESTS=OFF -DLIBCXX_INCLUDE_BENCHMARKS=OFF -DLIBCXX_INCLUDE_DOCS=OFF \
	-DLIBCXXABI_INCLUDE_TESTS=OFF
ninja -C "$B" -j"${J:-8}" install
# the unwinder is one file under wasm exceptions (the VM unwinds; the other sources are for DWARF targets),
# and the tag it throws and C++ objects catch: the member that defines the tag is pulled by the first object that names it
mkdir -p "$B/unwind"
"$CC" $FLAGS -D_LIBUNWIND_HIDE_SYMBOLS -DNDEBUG -std=c99 -O2 -I"$SRC/libunwind/include" -I"$SRC/libunwind/src" -c "$SRC/libunwind/src/Unwind-wasm.c" -o "$B/unwind/Unwind-wasm.o"
"$CC" -c "$here/../../src/gmux/cxx-tag.S" -o "$B/unwind/cxx-tag.o"
"$AR" rcs "$P/lib/libunwind.a" "$B/unwind/Unwind-wasm.o" "$B/unwind/cxx-tag.o"
