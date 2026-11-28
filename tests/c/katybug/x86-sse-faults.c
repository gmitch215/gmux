#include <stdint.h>

#define NR_WRITE 1
#define NR_MMAP 9
#define NR_MUNMAP 11
#define NR_SIGACTION 13
#define NR_EXIT 60
#define MC 40
#define SA_SIGINFO 4
#define SA_RESTORER 0x04000000
#define SIGSEGV 11
#define MAP_FIXED_ANON 0x32

static long sys6(long n, long a, long b, long c, long d, long e, long f) {
    long r;
    register long r10 __asm__("r10") = d;
    register long r8 __asm__("r8") = e;
    register long r9 __asm__("r9") = f;
    __asm__ volatile("syscall"
                     : "=a"(r)
                     : "a"(n), "D"(a), "S"(b), "d"(c), "r"(r10), "r"(r8),
                       "r"(r9)
                     : "rcx", "r11", "memory");
    return r;
}
#define sys(n, a, b, c) sys6(n, a, b, c, 0, 0, 0)
__asm__(".globl _start\n_start:\n xor %rbp, %rbp\n and $-16, %rsp\n call "
        "probe_main\n hlt\n"
        ".globl restore_rt\nrestore_rt:\n mov $15, %eax\n syscall\n");
void restore_rt(void);

static char out[16384];
static int used;
static void put(const char* s) {
    while (*s) out[used++] = *s++;
}
static void hex(unsigned long v) {
    for (int i = 60; i >= 0; i -= 4)
        out[used++] = "0123456789abcdef"[(v >> i) & 15];
}
static void num(long v) {
    char b[24];
    int n = 0;
    unsigned long u = v < 0 ? -(unsigned long) v : (unsigned long) v;
    do b[n++] = (char) ('0' + u % 10);
    while (u /= 10);
    if (v < 0) out[used++] = '-';
    while (n) out[used++] = b[--n];
}

static volatile long resume, faults, f_addr, f_code;
static void on_segv(int s, void* info, void* uc) {
    (void) s;
    long* mc = (long*) ((char*) uc + MC);
    f_addr = ((long*) info)[2];
    f_code = ((int*) info)[2];
    mc[16] = resume;
    faults++;
}
struct ksigaction {
    void (*handler)(int, void*, void*);
    unsigned long flags;
    void (*restorer)(void);
    unsigned long mask;
};

static char* volatile base = (char*) 0x7e0000000000;
static unsigned char pat[32] __attribute__((aligned(16))) = {
    0x11, 0x22, 0x33, 0x44, 0x55, 0x66, 0x77, 0x88, 0x99, 0xaa, 0xbb,
    0xcc, 0xdd, 0xee, 0xf0, 0x0f, 0x80, 0x7f, 0x01, 0xff, 0x00, 0xfe,
    0x02, 0x81, 0x03, 0x04, 0x05, 0x06, 0x07, 0x08, 0x09, 0x0a
};
static unsigned long o0[2] __attribute__((aligned(16))),
    o1[2] __attribute__((aligned(16)));

/* the instruction runs with xmm0 and xmm1 loaded from pat and rax at the
   operand; a fault resumes after it. Prints the fault count, the fault address
   from the mapping's base (the first byte of the hole is 4096) and the two
   registers, and the 16 bytes before the hole, which a store may have changed
 */
#define TRY(name, at, ins)                                                     \
    do {                                                                       \
        for (int i = 0; i < 16; i++) base[4080 + i] = (char) (0x30 + i);       \
        faults = 0;                                                            \
        __asm__ volatile("lea 1f(%%rip), %%rcx\n"                              \
                         "mov %%rcx, %[res]\n"                                 \
                         "movdqu (%[p]), %%xmm0\n"                             \
                         "movdqu 16(%[p]), %%xmm1\n" ins "\n"                  \
                         "1:\n"                                                \
                         "movdqu %%xmm0, (%[a])\n"                             \
                         "movdqu %%xmm1, (%[b])\n"                             \
                         : [res] "=m"(resume)                                  \
                         : [p] "r"(pat), [a] "r"(o0), [b] "r"(o1), "a"(at)     \
                         : "rcx", "xmm0", "xmm1", "memory", "cc");             \
        put(name);                                                             \
        put(" faults ");                                                       \
        num(faults);                                                           \
        if (faults) {                                                          \
            put(" addr ");                                                     \
            num(f_addr - (long) base);                                         \
            put(" code ");                                                     \
            num(f_code);                                                       \
        }                                                                      \
        put(" xmm0 ");                                                         \
        hex(o0[0]);                                                            \
        put(" ");                                                              \
        hex(o0[1]);                                                            \
        put(" xmm1 ");                                                         \
        hex(o1[0]);                                                            \
        put(" ");                                                              \
        hex(o1[1]);                                                            \
        put(" tail ");                                                         \
        hex(*(unsigned long*) (base + 4080));                                  \
        put(" ");                                                              \
        hex(*(unsigned long*) (base + 4088));                                  \
        put("\n");                                                             \
    } while (0)

#define HOLE (base + 4096)

void probe_main(void) {
    struct ksigaction a = {on_segv, SA_SIGINFO | SA_RESTORER, restore_rt, 0};
    sys6(NR_SIGACTION, SIGSEGV, (long) &a, 0, 8, 0, 0);
    sys6(NR_MMAP, (long) base, 8192, 3, MAP_FIXED_ANON, -1, 0);
    sys(NR_MUNMAP, (long) (base + 4096), 4096, 0);

    /* 16-byte operands are aligned (a legacy SSE operand must be): inside the
     * mapping, or all in the hole */
    TRY("pshufb in", HOLE - 16, "pshufb (%%rax), %%xmm0");
    TRY("pshufb hole", HOLE, "pshufb (%%rax), %%xmm0");
    TRY("phaddw hole", HOLE, "phaddw (%%rax), %%xmm0");
    TRY("pmaddubsw hole", HOLE, "pmaddubsw (%%rax), %%xmm0");
    TRY("pabsd hole", HOLE, "pabsd (%%rax), %%xmm0");
    TRY("palignr hole", HOLE, "palignr $5, (%%rax), %%xmm0");
    TRY("pminud hole", HOLE, "pminud (%%rax), %%xmm0");
    TRY("pmulld hole", HOLE, "pmulld (%%rax), %%xmm0");
    TRY("pcmpeqq hole", HOLE, "pcmpeqq (%%rax), %%xmm0");
    TRY("packusdw hole", HOLE, "packusdw (%%rax), %%xmm0");
    TRY("pblendw hole", HOLE, "pblendw $0x96, (%%rax), %%xmm0");
    TRY("pclmulqdq hole", HOLE, "pclmulqdq $0x11, (%%rax), %%xmm0");
    TRY("ptest hole", HOLE, "ptest (%%rax), %%xmm0");
    TRY("roundpd hole", HOLE, "roundpd $1, (%%rax), %%xmm0");
    TRY("pmullw hole", HOLE, "pmullw (%%rax), %%xmm0");
    TRY("pmaddwd hole", HOLE, "pmaddwd (%%rax), %%xmm0");
    TRY("psadbw hole", HOLE, "psadbw (%%rax), %%xmm0");
    TRY("movntdq in", HOLE - 16, "movntdq %%xmm0, (%%rax)");
    TRY("movntdq hole", HOLE, "movntdq %%xmm0, (%%rax)");

    /* the narrow operands may straddle the hole: the access faults whole at the
     * first byte of the hole */
    TRY("pmovzxbw in", HOLE - 8, "pmovzxbw (%%rax), %%xmm0");
    TRY("pmovzxbw straddle", HOLE - 4, "pmovzxbw (%%rax), %%xmm0");
    TRY("pmovsxbd straddle", HOLE - 2, "pmovsxbd (%%rax), %%xmm0");
    TRY("pmovzxbq straddle", HOLE - 1, "pmovzxbq (%%rax), %%xmm0");
    TRY("pmovsxwd straddle", HOLE - 7, "pmovsxwd (%%rax), %%xmm0");
    TRY("pmovzxdq hole", HOLE, "pmovzxdq (%%rax), %%xmm0");
    TRY("pinsrb in", HOLE - 1, "pinsrb $3, (%%rax), %%xmm0");
    TRY("pinsrb hole", HOLE, "pinsrb $3, (%%rax), %%xmm0");
    TRY("pinsrd straddle", HOLE - 2, "pinsrd $1, (%%rax), %%xmm0");
    TRY("pinsrq straddle", HOLE - 4, "pinsrq $1, (%%rax), %%xmm0");
    TRY("insertps straddle", HOLE - 3, "insertps $0x10, (%%rax), %%xmm0");
    TRY("roundsd straddle", HOLE - 5, "roundsd $1, (%%rax), %%xmm0");
    TRY("roundss straddle", HOLE - 2, "roundss $2, (%%rax), %%xmm0");
    TRY("pextrb in", HOLE - 1, "pextrb $2, %%xmm0, (%%rax)");
    TRY("pextrb hole", HOLE, "pextrb $2, %%xmm0, (%%rax)");
    TRY("pextrw straddle", HOLE - 1, "pextrw $3, %%xmm0, (%%rax)");
    TRY("pextrd straddle", HOLE - 2, "pextrd $1, %%xmm0, (%%rax)");
    TRY("pextrq straddle", HOLE - 4, "pextrq $1, %%xmm0, (%%rax)");
    TRY("extractps straddle", HOLE - 3, "extractps $2, %%xmm0, (%%rax)");
    TRY("pextrd in", HOLE - 4, "pextrd $1, %%xmm0, (%%rax)");

    sys(NR_WRITE, 1, (long) out, used);
    sys(NR_EXIT, 0, 0, 0);
}
