#!/usr/bin/env bash
# prepares a user program for the host: fuel checks at every loop head, so one that never makes a
# syscall still yields the host thread; a check on every stack pointer write, so an overflow is a
# fault instead of a write into the mapping below; only the exports the host calls, since each
# instance builds an exports object (BusyBox links 2,051); and notes of the table size it needs and
# the data size its dylink.0 names (read from the optional third file when the input has none, as a
# guarded build has not). The kernel finds a program by the hash of
# the file it reads, which stays unmodified; the host runs this output in its place
set -euo pipefail
in=${1:?usage: scripts/wasm/instrument.sh <program.wasm> <instrumented.wasm> [plain.wasm]}
out=${2:?}
here=$(cd "$(dirname "$0")" && pwd)
tmp=$(mktemp -d)
# deep blocks indent a large module's text past node's 512 MB string limit, so flatten the indent
wasm2wat --enable-threads --enable-exceptions --enable-multi-memory --generate-names "$in" | sed -E 's/^ {5,}/    /' > "$tmp/in.wat"
# GMUX_NO_FUEL=1 exists to measure the checks' cost, not to ship without them
if [ "${GMUX_NO_FUEL:-}" = 1 ]; then cp "$tmp/in.wat" "$tmp/fuel.wat"; else
	"$here/../ts" "$here/fuel-pass.ts" "$tmp/in.wat" "$tmp/fuel.wat" > /dev/null
fi
# GMUX_NO_STACK_CHECK=1 exists to measure the check's cost, not to ship without it
if [ "${GMUX_NO_STACK_CHECK:-}" = 1 ]; then cp "$tmp/fuel.wat" "$tmp/stack.wat"; else
	"$here/../ts" "$here/stack-pass.ts" "$tmp/fuel.wat" "$tmp/stack.wat" > /dev/null
fi
keep=_start,__libc_clone_callback,__libc_handle_signal,__set_tls_base,__get_tls_base,__c_longjmp
keep+=,__wasm_apply_data_relocs,__wasm_apply_tls_relocs,__wasm_apply_global_relocs,__wasm_call_ctors,__gmux_ctors_late,__gmux_set_stack_limits
# GMUX_KEEP_EXPORTS=a,b keeps more (a rig reading its own counters)
keep+=${GMUX_KEEP_EXPORTS:+,$GMUX_KEEP_EXPORTS}
# a program that calls dlopen keeps its exports (side modules link against them), and a side
# module (no _start) is nothing but its exports
if grep -q '(import "env" "__gmux_dlopen"' "$tmp/stack.wat" || ! grep -q '(export "_start"' "$tmp/stack.wat"; then
	cp "$tmp/stack.wat" "$tmp/out.wat"
else
	"$here/../ts" "$here/strip-exports.ts" "$tmp/stack.wat" "$tmp/out.wat" "$keep" > /dev/null
fi
# GMUX_NAMES=1 keeps the function names, for a profile
wat2wasm --enable-threads --enable-exceptions --enable-multi-memory ${GMUX_NAMES:+--debug-names} \
	"$tmp/out.wat" -o "$out"
"$here/../ts" "$here/table-note.ts" "$tmp/out.wat" "$out" > /dev/null
"$here/../ts" "$here/data-note.ts" "${3:-$in}" "$out" > /dev/null
