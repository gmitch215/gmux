;; a user program for toy-kernel.wat ("a" on its console, with 0x874 set so its file is a log): for each
;; "r" on the console it appends "Lnnnn\n" to fd 3, whose number it keeps at 0x1d000, fsyncs, notes the
;; number it finished at 0x1d004, and parks
(module
	(import "env" "memory" (memory 2 64 shared))
	(import "env" "__wasm_syscall_0" (func $syscall (param i32 i32 i32) (result i32)))
	(import "env" "__wasm_syscall_1" (func $syscall1 (param i32 i32 i32 i32) (result i32)))
	(import "env" "__wasm_syscall_3" (func $syscall3 (param i32 i32 i32 i32 i32 i32) (result i32)))

	(func $digit (param $n i32) (param $div i32) (param $at i32)
		(i32.store8 (local.get $at)
			(i32.add (i32.const 0x30)
				(i32.rem_u (i32.div_u (local.get $n) (local.get $div)) (i32.const 10)))))

	(func (export "_start")
		(local $n i32)
		(loop $again
			(local.set $n (i32.load (i32.const 0x1d000)))
			(i32.store8 (i32.const 0x1d100) (i32.const 0x4c))
			(call $digit (local.get $n) (i32.const 1000) (i32.const 0x1d101))
			(call $digit (local.get $n) (i32.const 100) (i32.const 0x1d102))
			(call $digit (local.get $n) (i32.const 10) (i32.const 0x1d103))
			(call $digit (local.get $n) (i32.const 1) (i32.const 0x1d104))
			(i32.store8 (i32.const 0x1d105) (i32.const 0x0a))
			(i32.store (i32.const 0x1d000) (i32.add (local.get $n) (i32.const 1)))
			(drop (call $syscall3 (i32.const 0) (i32.const 0) (i32.const 64) (i32.const 3) (i32.const 0x1d100) (i32.const 6)))
			(drop (call $syscall1 (i32.const 0) (i32.const 0) (i32.const 82) (i32.const 3)))
			(i32.store (i32.const 0x1d004) (i32.add (local.get $n) (i32.const 1)))
			(drop (call $syscall (i32.const 0) (i32.const 0) (i32.const 9)))
			(br $again))))
