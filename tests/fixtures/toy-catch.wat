;; a user program for toy-kernel.wat ("u" with this registered as U): a catch_all catches the program's own throw
;; (0x8f4 becomes 1), then it parks in a syscall (9, until "r") inside another catch_all, whose handler sets 0x8f0
(module
	(import "env" "memory" (memory 2 64 shared))
	(import "env" "__wasm_syscall_0" (func $syscall (param i32 i32 i32) (result i32)))
	(tag $thrown)

	(func (export "_start")
		(try
			(do (throw $thrown))
			(catch_all (i32.store (i32.const 0x8f4) (i32.const 1))))
		(try
			(do (drop (call $syscall (i32.const 0) (i32.const 0) (i32.const 9))))
			(catch_all (i32.store (i32.const 0x8f0) (i32.const 1))))
		(drop (call $syscall (i32.const 0) (i32.const 0) (i32.const 4)))))
