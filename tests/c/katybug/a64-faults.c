/* AArch64 loads and stores of 2, 4, 8 and 16 bytes (ldrh/ldr, ldp; strh/str,
 * stp) that cross a page edge into an unmapped or PROT_NONE page, or start in
 * one. The handler maps or unprotects the page it was given and returns, so
 * the access runs to its end; each probe prints the faults' si_addr as an
 * offset from the region and their si_code, then the value read.
 * usage: a64-faults (no arguments); a64-faults.expected is the native run in
 * Docker linux/arm64 on an Apple core. */
#include <stdint.h>

#define NR_WRITE 64
#define NR_MMAP 222
#define NR_MPROTECT 226
#define NR_MUNMAP 215
#define NR_SIGACTION 134
#define NR_EXIT_GROUP 94
#define PROT_RW 3
#define PROT_NONE_ 0
#define MAP_ANON_PRIV 0x22
#define MAP_FIXED_ANON 0x32
#define PG 4096L
#define SA_SIGINFO 4
#define SA_RESTORER 0x04000000
#define SIGSEGV 11

enum
{
    UNMAPPED,
    NONE,
    RW
};

void restore_rt(void);

struct ksigaction {
    void (*handler)(int, void*, void*);
    unsigned long flags;
    void (*restorer)(void);
    unsigned long mask;
};

__attribute__((noinline)) static long sys6(
    long n, long a, long b, long c, long d, long e, long f
) {
    register long x0 __asm__("x0") = a;
    register long x1 __asm__("x1") = b;
    register long x2 __asm__("x2") = c;
    register long x3 __asm__("x3") = d;
    register long x4 __asm__("x4") = e;
    register long x5 __asm__("x5") = f;
    register long x8 __asm__("x8") = n;
    __asm__ volatile("svc 0"
                     : "+r"(x0)
                     : "r"(x1), "r"(x2), "r"(x3), "r"(x4), "r"(x5), "r"(x8)
                     : "memory");
    return x0;
}

__asm__(".text\n"
        ".globl _start\n_start:\n mov x0, sp\n bl a64_main\n"
        ".globl restore_rt\nrestore_rt:\n mov x8, #139\n svc 0\n");

static void out(const char* s) {
    long n = 0;
    while (s[n]) n++;
    sys6(NR_WRITE, 1, (long) s, n, 0, 0, 0);
}

static void num(long v) {
    char b[24];
    int i = 23;
    unsigned long u = v < 0 ? 0ul - (unsigned long) v : (unsigned long) v;
    b[i] = 0;
    do b[--i] = (char) ('0' + u % 10), u /= 10;
    while (u);
    if (v < 0) b[--i] = '-';
    out(b + i);
}

static void hex(unsigned long v) {
    char b[20];
    int i = 19;
    b[i] = 0;
    do b[--i] = "0123456789abcdef"[v & 15], v >>= 4;
    while (v);
    out("0x");
    out(b + i);
}

static volatile long hits;
static long faddr[4];
static int fcode[4];
static uint8_t* base;

static void on_segv(int sig, void* info, void* uc) {
    (void) sig;
    (void) uc;
    unsigned long a = *(unsigned long*) ((char*) info + 16);
    int code = *(int*) ((char*) info + 8);
    unsigned long pg = a & ~(unsigned long) (PG - 1);
    if (hits >= 4) {
        out("runaway fault at ");
        num((long) (a - (unsigned long) base));
        out("\n");
        sys6(NR_EXIT_GROUP, 3, 0, 0, 0, 0, 0);
    }
    if (sys6(NR_MPROTECT, (long) pg, PG, PROT_RW, 0, 0, 0))
        sys6(NR_MMAP, (long) pg, PG, PROT_RW, MAP_FIXED_ANON, -1, 0);
    if (hits < 4)
        faddr[hits] = (long) (a - (unsigned long) base), fcode[hits] = code;
    hits++;
}

static void set_page(int k, int st) {
    long p = (long) (base + k * PG);
    if (st == UNMAPPED)
        sys6(NR_MUNMAP, p, PG, 0, 0, 0, 0);
    else
        sys6(
            NR_MMAP, p, PG, st == RW ? PROT_RW : PROT_NONE_, MAP_FIXED_ANON, -1,
            0
        );
}

static uint64_t ld(const uint8_t* p, int n, uint64_t* hi) {
    uint64_t v = 0, h = 0;
    switch (n) {
        case 2:
            __asm__ volatile("ldrh %w0, [%1]" : "=r"(v) : "r"(p) : "memory");
            break;
        case 4:
            __asm__ volatile("ldr %w0, [%1]" : "=r"(v) : "r"(p) : "memory");
            break;
        case 8:
            __asm__ volatile("ldr %0, [%1]" : "=r"(v) : "r"(p) : "memory");
            break;
        default:
            __asm__ volatile("ldp %0, %1, [%2]"
                             : "=r"(v), "=r"(h)
                             : "r"(p)
                             : "memory");
    }
    *hi = h;
    return v;
}

static void st(uint8_t* p, int n, uint64_t v) {
    switch (n) {
        case 2:
            __asm__ volatile("strh %w0, [%1]" : : "r"(v), "r"(p) : "memory");
            break;
        case 4:
            __asm__ volatile("str %w0, [%1]" : : "r"(v), "r"(p) : "memory");
            break;
        case 8:
            __asm__ volatile("str %0, [%1]" : : "r"(v), "r"(p) : "memory");
            break;
        default:
            __asm__ volatile("stp %0, %0, [%1]" : : "r"(v), "r"(p) : "memory");
    }
}

static void probe(
    const char* name, int p1, int p2, long off, int n, int store
) {
    set_page(1, p1);
    set_page(2, p2);
    hits = 0;
    uint8_t* p = base + off;
    uint64_t v = 0x0102030405060708ull, got = 0, gh = 0;
    out(store ? "st " : "ld ");
    out(name);
    out(" size ");
    num(n);
    out(" off ");
    num(off);
    if (store)
        st(p, n, v);
    else
        got = ld(p, n, &gh);
    out(" hits ");
    num(hits);
    for (long i = 0; i < hits && i < 4; i++) {
        out(" fault ");
        num(faddr[i]);
        out(" code ");
        num(fcode[i]);
    }
    if (!store) {
        out(" val ");
        hex(got);
        out(" ");
        hex(gh);
    }
    out("\n");
}

void a64_main(void) {
    struct ksigaction a = {on_segv, SA_SIGINFO | SA_RESTORER, restore_rt, 0};
    sys6(NR_SIGACTION, SIGSEGV, (long) &a, 0, 8, 0, 0);
    base = (uint8_t*) sys6(NR_MMAP, 0, 4 * PG, PROT_RW, MAP_ANON_PRIV, -1, 0);
    static const int sizes[4] = {2, 4, 8, 16};
    static const struct {
        const char* name;
        int p1, p2;
    } cases[5] = {
        {"hi-unmapped", RW, UNMAPPED}, {"hi-none", RW, NONE},
        {"lo-none", NONE, RW},         {"last-unmapped", RW, UNMAPPED},
        {"last-none", RW, NONE},
    };
    for (int s = 0; s < 4; s++)
        for (int store = 0; store < 2; store++)
            for (int c = 0; c < 5; c++) {
                long off = c < 3 ? 2 * PG - sizes[s] / 2 : 2 * PG - 1;
                probe(
                    cases[c].name, cases[c].p1, cases[c].p2, off, sizes[s],
                    store
                );
            }
    for (int s = 0; s < 4; s++)
        for (int store = 0; store < 2; store++)
            probe("aligned-ok", RW, RW, PG + 1, sizes[s], store);
    sys6(NR_EXIT_GROUP, 0, 0, 0, 0, 0, 0);
}
