#include <stdint.h>

/* tail polls when statfs reads type 0; a host without inotify prints none */
#if defined(__x86_64__)
    #define NR_READ 0
    #define NR_WRITE 1
    #define NR_CLOSE 3
    #define NR_EXIT 60
    #define NR_STATFS 137
    #define NR_OPENAT 257
    #define NR_MKDIRAT 258
    #define NR_UNLINKAT 263
    #define NR_INOTIFY_ADD_WATCH 254
    #define NR_INOTIFY_INIT1 294
static long sysn(long n, long a, long b, long c, long d) {
    long r;
    register long r10 __asm__("r10") = d;
    __asm__ volatile("syscall"
                     : "=a"(r)
                     : "a"(n), "D"(a), "S"(b), "d"(c), "r"(r10)
                     : "rcx", "r11", "memory");
    return r;
}
__asm__(".globl _start\n_start:\n xor %rbp, %rbp\n and $-16, %rsp\n call "
        "fsnotify_main\n hlt\n");
#elif defined(__aarch64__)
    #define NR_READ 63
    #define NR_WRITE 64
    #define NR_CLOSE 57
    #define NR_EXIT 93
    #define NR_STATFS 43
    #define NR_OPENAT 56
    #define NR_MKDIRAT 34
    #define NR_UNLINKAT 35
    #define NR_INOTIFY_ADD_WATCH 27
    #define NR_INOTIFY_INIT1 26
static long sysn(long n, long a, long b, long c, long d) {
    register long x0 __asm__("x0") = a;
    register long x1 __asm__("x1") = b;
    register long x2 __asm__("x2") = c;
    register long x3 __asm__("x3") = d;
    register long x8 __asm__("x8") = n;
    __asm__ volatile("svc 0"
                     : "+r"(x0)
                     : "r"(x1), "r"(x2), "r"(x3), "r"(x8)
                     : "memory");
    return x0;
}
__asm__(".globl _start\n_start:\n bl fsnotify_main\n");
#endif

#define AT_FDCWD (-100)
#define AT_REMOVEDIR 0x200
#define O_WRONLY_CREAT 0101
#define IN_NONBLOCK 04000
#define IN_CREATE 0x100
#define IN_DELETE 0x200

static const char dir[] = "/tmp/katybug-fsnotify";
static const char file[] = "/tmp/katybug-fsnotify/f";

static void say(const char* s) {
    long n = 0;
    while (s[n]) n++;
    sysn(NR_WRITE, 1, (long) s, n, 0);
}

/* the next event's mask when its name is "f", or 0 */
static uint32_t next_event(int fd) {
    char buf[64] __attribute__((aligned(8)));
    uint32_t mask;
    long n = sysn(NR_READ, fd, (long) buf, sizeof buf, 0);
    __builtin_memcpy(&mask, buf + 4, sizeof mask);
    return n >= 17 && buf[16] == 'f' ? mask : 0;
}

void fsnotify_main(void) {
    uint64_t sf[15] = {0};
    long rc = sysn(NR_STATFS, (long) "/tmp", (long) sf, 0, 0);
    say(rc == 0 && sf[0] ? "statfs ok\n" : "statfs none\n");

    sysn(NR_MKDIRAT, AT_FDCWD, (long) dir, 0700, 0);
    int fd = (int) sysn(NR_INOTIFY_INIT1, IN_NONBLOCK, 0, 0, 0);
    if (fd < 0) {
        say("inotify none\n");
    }
    else {
        sysn(NR_INOTIFY_ADD_WATCH, fd, (long) dir, IN_CREATE | IN_DELETE, 0);
        long f = sysn(NR_OPENAT, AT_FDCWD, (long) file, O_WRONLY_CREAT, 0600);
        if (f >= 0) sysn(NR_CLOSE, f, 0, 0, 0);
        say(next_event(fd) == IN_CREATE ? "inotify create ok\n"
                                        : "inotify create missing\n");
        sysn(NR_UNLINKAT, AT_FDCWD, (long) file, 0, 0);
        say(next_event(fd) == IN_DELETE ? "inotify delete ok\n"
                                        : "inotify delete missing\n");
        sysn(NR_CLOSE, fd, 0, 0, 0);
    }
    sysn(NR_UNLINKAT, AT_FDCWD, (long) dir, AT_REMOVEDIR, 0);
    sysn(NR_EXIT, 0, 0, 0, 0);
}
