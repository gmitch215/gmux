;; a user program for toy-kernel.wat ("f" with this registered as F) whose static constructors throw, as a C++
;; constructor does that nothing catches
(module
	(import "env" "memory" (memory 2 64 shared))
	(tag $thrown)
	(func (export "__wasm_call_ctors") (throw $thrown))
	(func (export "_start")))
