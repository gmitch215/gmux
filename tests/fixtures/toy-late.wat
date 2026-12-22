;; a user program for toy-kernel.wat ("f" with this registered as F) built as crt1.c builds one: _start runs the
;; constructors itself and the module exports __gmux_ctors_late. The constructors count themselves at 0x8f0, and
;; _start leaves the count it found at 0x8f4 before calling them
(module
	(import "env" "memory" (memory 2 64 shared))
	(import "env" "__wasm_syscall_0" (func $syscall (param i32 i32 i32) (result i32)))

	(func (export "__gmux_ctors_late"))
	(func $ctors (export "__wasm_call_ctors")
		(i32.store (i32.const 0x8f0) (i32.add (i32.load (i32.const 0x8f0)) (i32.const 1))))

	(func (export "_start")
		(i32.store (i32.const 0x8f4) (i32.load (i32.const 0x8f0)))
		(call $ctors)
		(drop (call $syscall (i32.const 0) (i32.const 0) (i32.const 4)))))
