;; a user program for toy-kernel.wat ("a" with this registered as A): it calls the host's abort inside a catch_all
;; whose handler would set 0x8f0, as a C++ noexcept pad does
(module
	(import "env" "memory" (memory 2 64 shared))
	(import "env" "__wasm_abort" (func $abort))

	(func (export "_start")
		(try
			(do (call $abort))
			(catch_all (i32.store (i32.const 0x8f0) (i32.const 1))))))
