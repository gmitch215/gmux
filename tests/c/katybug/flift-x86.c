#include <stdint.h>

#define NR_WRITE 1
#define NR_MMAP 9
#define NR_MPROTECT 10
#define NR_SIGACTION 13
#define NR_MUNMAP 11
#define NR_SETITIMER 38
#define NR_EXIT 60
#define MC 40
#define SA_SIGINFO 4
#define SA_RESTORER 0x04000000
#define SIGSEGV 11
#define SIGALRM 14
#define MAP_ANON 0x22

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

long gin[16], gout[16], gfault[16], saved_rsp, gflags, gfault_flags, gfault_rip;
long jbuf[8], spins;
volatile long alarmed;
static volatile long faulted;
static long target;

__asm__(".globl _start\n_start:\n xor %rbp, %rbp\n and $-16, %rsp\n call "
        "fl_main\n hlt\n"
        ".globl restore_rt\nrestore_rt:\n mov $15, %eax\n syscall\n");
void restore_rt(void);

#define LOADS                                                                  \
    " mov gin(%rip), %rax\n mov gin+8(%rip), %rcx\n"                           \
    " mov gin+16(%rip), %rdx\n mov gin+24(%rip), %rbx\n"                       \
    " mov gin+40(%rip), %rbp\n mov gin+48(%rip), %rsi\n"                       \
    " mov gin+56(%rip), %rdi\n mov gin+64(%rip), %r8\n"                        \
    " mov gin+72(%rip), %r9\n mov gin+80(%rip), %r10\n"                        \
    " mov gin+88(%rip), %r11\n mov gin+96(%rip), %r12\n"                       \
    " mov gin+104(%rip), %r13\n mov gin+112(%rip), %r14\n"                     \
    " mov gin+120(%rip), %r15\n"
#define STORES                                                                 \
    " mov %rax, gout(%rip)\n mov %rcx, gout+8(%rip)\n"                         \
    " mov %rdx, gout+16(%rip)\n mov %rbx, gout+24(%rip)\n"                     \
    " mov %rbp, gout+40(%rip)\n mov %rsi, gout+48(%rip)\n"                     \
    " mov %rdi, gout+56(%rip)\n mov %r8, gout+64(%rip)\n"                      \
    " mov %r9, gout+72(%rip)\n mov %r10, gout+80(%rip)\n"                      \
    " mov %r11, gout+88(%rip)\n mov %r12, gout+96(%rip)\n"                     \
    " mov %r13, gout+104(%rip)\n mov %r14, gout+112(%rip)\n"                   \
    " mov %r15, gout+120(%rip)\n"

#define FN(name, body)                                                         \
    __asm__(".globl " #name "\n.type " #name ",@function\n" #name ":\n" body   \
            ".size " #name ", .-" #name "\n");

/* every register loaded from gin and CF PF ZF SF set, one call, every register
 * and the flags stored to gout */
#define HARNESS(name, fn)                                                      \
    FN(name, " push %rbx\n push %rbp\n push %r12\n push %r13\n push %r14\n"    \
             " push %r15\n mov %rsp, saved_rsp(%rip)\n"                        \
             " pushq $0xc5\n popfq\n" LOADS " call " #fn "\n"                  \
             " pushfq\n popq gflags(%rip)\n cld\n" STORES                      \
             " mov saved_rsp(%rip), %rsp\n pop %r15\n pop %r14\n pop %r13\n"   \
             " pop %r12\n pop %rbp\n pop %rbx\n ret\n")

/* a fault three frames down; the leaf writes r8 on one path only before the
 * access and on every path after it, and the middle frame holds r12 across the
 * call */
HARNESS(h_deep, outer_deep)
FN(outer_deep, " add %rcx, %rax\n call mid_deep\n sbb %r9, %r10\n ret\n")
FN(mid_deep, " push %r12\n mov %rax, %r12\n add %rdx, %r12\n"
             " call leaf_deep\n xor %r12, %r8\n pop %r12\n ret\n")
FN(leaf_deep, " test $1, %rdi\n jz 1f\n mov $0x55, %r8\n jmp 1f\n"
              " 1: mov (%rbx), %rdx\n"
              " leaf_deep_resume:\n add %rdx, %rax\n mov %rax, %r11\n"
              " mov $0x56, %r8\n cmp %rax, %rdi\n ret\n")

/* a store fault two frames down */
HARNESS(h_store, outer_store)
FN(outer_store, " call leaf_store\n add %rcx, %rax\n ret\n")
FN(leaf_store, " mov %rdx, (%rbx)\n leaf_store_resume:\n add %rdx, %rax\n"
               " ret\n")

/* calls through a register: to a function's entry, then into its middle */
HARNESS(h_ind, outer_ind)
FN(outer_ind, " lea leaf_ind(%rip), %r11\n call *%r11\n add %rax, %rcx\n"
              " lea .Lind_mid(%rip), %r11\n call *%r11\n add %rdx, %rcx\n"
              " ret\n")
FN(leaf_ind, " add %rdi, %rax\n mov $0x31, %rdx\n .Lind_mid:\n add $1, %rdx\n"
             " ret\n")

/* a fault three frames down, the middle frame called through a register */
HARNESS(h_indf, outer_indf)
FN(outer_indf, " push %r12\n mov $0x12, %r12\n lea mid_deep(%rip), %r11\n"
               " call *%r11\n pop %r12\n ret\n")

/* a register written on one path only comes back from the call either way */
HARNESS(h_some, outer_some)
FN(outer_some, " call leaf_some\n add %r9, %rax\n ret\n")
FN(leaf_some, " test $1, %rdi\n jz 1f\n mov $0x99, %r9\n 1: ret\n")

/* inc keeps the caller's carry */
HARNESS(h_carry, leaf_carry)
FN(leaf_carry, " inc %rax\n ret\n")

/* the callee returns to another place, and to address 0 */
HARNESS(h_alt, outer_alt)
FN(outer_alt, " call inner_alt\n mov $0xdead, %r12\n ret\n"
              "alt_site:\n mov $0xbeef, %r12\n ret\n")
FN(inner_alt, " push %r15\n lea alt_site(%rip), %r15\n"
              " mov %r15, 8(%rsp)\n pop %r15\n add %rcx, %rax\n ret\n")
HARNESS(h_zero, outer_zero)
FN(outer_zero,
   " call inner_zero\n outer_zero_resume:\n mov $0x77, %r13\n ret\n")
FN(inner_zero, " add %rcx, %rax\n movq $0, (%rsp)\n ret\n")

/* a callee-saved register pushed, changed and not popped back */
HARNESS(h_saved, outer_saved)
FN(outer_saved, " call leaf_saved\n add %rbx, %rax\n ret\n")
FN(leaf_saved, " push %rbx\n mov $0x4242, %rbx\n add $8, %rsp\n ret\n")

/* two functions calling each other, deeper than the depth bound */
HARNESS(h_ping, ping)
FN(ping, " test %rdi, %rdi\n jz 1f\n dec %rdi\n add $3, %rax\n call pong\n"
         " add $1, %rcx\n 1: ret\n")
FN(pong, " test %rdi, %rdi\n jz 1f\n dec %rdi\n add $5, %rax\n call ping\n"
         " add $2, %rdx\n 1: ret\n")

/* longjmp from three frames down, past frames that changed callee-saved
 * registers */
FN(sj_set, " mov %rbx, (%rdi)\n mov %rbp, 8(%rdi)\n mov %r12, 16(%rdi)\n"
           " mov %r13, 24(%rdi)\n mov %r14, 32(%rdi)\n mov %r15, 40(%rdi)\n"
           " lea 8(%rsp), %rdx\n mov %rdx, 48(%rdi)\n mov (%rsp), %rdx\n"
           " mov %rdx, 56(%rdi)\n xor %eax, %eax\n ret\n")
FN(sj_long, " mov (%rdi), %rbx\n mov 8(%rdi), %rbp\n mov 16(%rdi), %r12\n"
            " mov 24(%rdi), %r13\n mov 32(%rdi), %r14\n mov 40(%rdi), %r15\n"
            " mov 48(%rdi), %rsp\n mov %rsi, %rax\n jmp *56(%rdi)\n")
HARNESS(h_jump, outer_jump)
FN(outer_jump, " push %rdi\n lea jbuf(%rip), %rdi\n call sj_set\n pop %rdi\n"
               " test %rax, %rax\n jnz 1f\n call lj_a\n 1: add %rax, %rcx\n"
               " ret\n")
FN(lj_a, " push %r12\n mov $0xa1, %r12\n add %r12, %rdx\n call lj_b\n"
         " pop %r12\n ret\n")
FN(lj_b, " push %r13\n mov $0xb2, %r13\n add %r13, %rsi\n call lj_c\n"
         " pop %r13\n ret\n")
FN(lj_c, " push %r14\n mov $0xc3, %r14\n add %r14, %r9\n"
         " lea jbuf(%rip), %rdi\n mov $7, %rsi\n call sj_long\n pop %r14\n"
         " ret\n")

/* a callee spinning until a timer's handler sets the flag */
HARNESS(h_spin, outer_spin)
FN(outer_spin, " add %rcx, %rax\n call spin\n add $1, %r10\n ret\n")
FN(spin, " 1: incq spins(%rip)\n cmpq $0, alarmed(%rip)\n je 1b\n"
         " mov $0x66, %r11\n ret\n")

extern char h_deep[], h_store[], h_ind[], h_indf[], h_some[], h_carry[],
    h_alt[], h_zero[], h_saved[], h_ping[], h_jump[], h_spin[];
extern char leaf_deep[], leaf_deep_resume[], leaf_store[], leaf_store_resume[],
    outer_zero_resume[];

enum
{
    PLAIN,
    MEM,   /* rbx at mapped memory, at unmapped memory, then across into it */
    STORE, /* rbx at writable memory, then at read-only memory */
    ZERO   /* the fault is at address 0 */
};
static const struct {
    const char* name;
    char* stub;
    char* entry;  /* the fault's rip is reported from here */
    char* resume; /* where the handler resumes */
    int kind;
    long rdi;
} cases[] = {
    {"deep_odd", h_deep, leaf_deep, leaf_deep_resume, MEM, 1},
    {"deep_even", h_deep, leaf_deep, leaf_deep_resume, MEM, 2},
    {"store", h_store, leaf_store, leaf_store_resume, STORE, 0},
    {"indirect", h_ind, 0, 0, PLAIN, 0},
    {"indirect_deep", h_indf, leaf_deep, leaf_deep_resume, MEM, 1},
    {"some_odd", h_some, 0, 0, PLAIN, 1},
    {"some_even", h_some, 0, 0, PLAIN, 2},
    {"carry", h_carry, 0, 0, PLAIN, 0},
    {"return_elsewhere", h_alt, 0, 0, PLAIN, 0},
    {"return_zero", h_zero, 0, outer_zero_resume, ZERO, 0},
    {"saved_not_restored", h_saved, 0, 0, PLAIN, 0},
    {"mutual_deep", h_ping, 0, 0, PLAIN, 41},
    {"longjmp", h_jump, 0, 0, PLAIN, 0},
    {"alarm", h_spin, 0, 0, PLAIN, 0},
};

struct ksigaction {
    void (*handler)(int, void*, void*);
    unsigned long flags;
    void (*restorer)(void);
    unsigned long mask;
};

/* ucontext gregs: r8..r15, rdi, rsi, rbp, rbx, rdx, rax, rcx, rsp, rip, eflags
 */
static const int slot[16] = {13, 14, 12, 11, 15, 10, 9, 8,
                             0,  1,  2,  3,  4,  5,  6, 7};
static void on_segv(int s, void* info, void* uc) {
    (void) s;
    (void) info;
    long* mc = (long*) ((char*) uc + MC);
    for (int i = 0; i < 16; i++) gfault[i] = mc[slot[i]];
    gfault_rip = mc[16];
    gfault_flags = mc[17];
    mc[16] = target;
    faulted++;
}
static void on_alarm(int s, void* info, void* uc) {
    (void) s;
    (void) info;
    (void) uc;
    alarmed = 1;
}

static char out[1 << 14];
static int used;
static void put(const char* s) {
    while (*s) out[used++] = *s++;
}
static void hex(unsigned long v) {
    char b[18];
    int n = 0;
    do b[n++] = "0123456789abcdef"[v & 15];
    while (v >>= 4);
    put("0x");
    while (n) out[used++] = b[--n];
}
static const char* const reg[16] = {"rax", "rcx", "rdx", "rbx", "rsp", "rbp",
                                    "rsi", "rdi", "r8",  "r9",  "r10", "r11",
                                    "r12", "r13", "r14", "r15"};

static char* page;

static void run(int c, const char* tag, long rbx) {
    for (int i = 0; i < 16; i++) gin[i] = 0x1111111111111111L * (i + 1) + i;
    if (rbx) gin[3] = rbx;
    if (cases[c].rdi) gin[7] = cases[c].rdi;
    long (*fn)(void) = (long (*)(void)) cases[c].stub;
    for (int i = 0; i < 16; i++) gout[i] = gin[i];
    faulted = 0;
    alarmed = 0;
    target = (long) cases[c].resume;
    if (cases[c].stub == h_spin) {
        long it[4] = {0, 0, 0, 20000};
        sys(NR_SETITIMER, 0, (long) it, 0);
    }
    fn();
    put(cases[c].name);
    put(" ");
    put(tag);
    put(faulted ? " fault at +" : " ok");
    if (faulted)
        hex((unsigned long) gfault_rip -
            (cases[c].entry ? (unsigned long) cases[c].entry : 0));
    if (cases[c].stub == h_spin) put(alarmed ? " alarmed" : " no alarm");
    put("\n");
    for (int i = 0; i < 16; i++)
        if (i != 4 && gout[i] != gin[i]) {
            put("  ");
            put(reg[i]);
            put(" ");
            hex((unsigned long) gout[i]);
            put("\n");
        }
    put("  flags ");
    hex((unsigned long) gflags & 0x8c5);
    put("\n");
    if (faulted) {
        for (int i = 0; i < 16; i++)
            if (i != 4 && gfault[i] != gin[i]) {
                put("  fault ");
                put(reg[i]);
                put(" ");
                hex((unsigned long) gfault[i]);
                put("\n");
            }
        put("  fault flags ");
        hex((unsigned long) gfault_flags & (0x8c5 | 0x400));
        put("\n");
    }
}

void fl_main(void) {
    struct ksigaction a = {on_segv, SA_SIGINFO | SA_RESTORER, restore_rt, 0};
    sys6(NR_SIGACTION, SIGSEGV, (long) &a, 0, 8, 0, 0);
    struct ksigaction b = {on_alarm, SA_SIGINFO | SA_RESTORER, restore_rt, 0};
    sys6(NR_SIGACTION, SIGALRM, (long) &b, 0, 8, 0, 0);
    /* the page, an unmapped one, a read-only one */
    page = (char*) sys6(NR_MMAP, 0, 12288, 3, MAP_ANON, -1, 0);
    sys(NR_MUNMAP, (long) (page + 4096), 4096, 0);
    sys(NR_MPROTECT, (long) (page + 8192), 4096, 1);
    for (int i = 0; i < 4096; i++) page[i] = (char) (i * 7 + 3);
    for (int c = 0; c < (int) (sizeof cases / sizeof cases[0]); c++) {
        if (cases[c].kind == MEM) {
            run(c, "mapped", (long) page);
            run(c, "unmapped", (long) page + 4096);
            run(c, "across", (long) page + 4092);
        }
        else if (cases[c].kind == STORE) {
            run(c, "writable", (long) page);
            run(c, "read-only", (long) page + 8192);
        }
        else
            run(c, "plain", 0);
    }
    sys(NR_WRITE, 1, (long) out, used);
    sys(NR_EXIT, 0, 0, 0);
}
