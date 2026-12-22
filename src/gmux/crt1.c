// linux-wasm crt1 without its strong 3-argument main; scripts/cc-strict
// generates __gmux_main for the main the program defines
int __gmux_main(int, char**, char**);
__attribute__((weak)) void _init();
__attribute__((weak)) void _fini();
int __libc_start_main(
    int (*)(), int, char**, void (*)(), void (*)(), void (*)()
);

// the stack abi the kernel checks at exec (WASM_STACK_ABI); clang makes a
// section only from asm
__asm__(".section .custom_section.gmux.abi,\"\",@\n.int32 1\n");

void __wasm_call_ctors(void);

// the host runs a program's constructors itself only without this export
__attribute__((export_name("__gmux_ctors_late"))) void __gmux_ctors_late(void) {
}

// constructors need malloc and the clock, so they run after musl's init
static int __gmux_start(int argc, char** argv, char** envp) {
    __wasm_call_ctors();
    return __gmux_main(argc, argv, envp);
}

void _start_c(long* p) {
    int argc = p[0];
    char** argv = (void*) (p + 1);
    __libc_start_main((int (*)()) __gmux_start, argc, argv, _init, _fini, 0);
}

void _start(void) {
    int dummy;
    // the word at the page-aligned top of the stack holds the tables' address
    long* top = (long*) (((unsigned long) (void*) &dummy + 4095UL) & ~4095UL);
    _start_c((long*) top[-1]);
}
