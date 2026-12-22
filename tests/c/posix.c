#define _GNU_SOURCE
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <linux/sched.h>
#include <netinet/in.h>
#include <pthread.h>
#include <sched.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/epoll.h>
#include <sys/eventfd.h>
#include <sys/file.h>
#include <sys/inotify.h>
#include <sys/mman.h>
#include <sys/mount.h>
#include <sys/signalfd.h>
#include <sys/socket.h>
#include <sys/stat.h>
#include <sys/syscall.h>
#include <sys/timerfd.h>
#include <unistd.h>
#define CHECK(name, ok) printf("%s %s\n", (ok) ? "PASS" : "FAIL", name)
#ifndef SYS_mlock2
    #define SYS_mlock2 284
#endif

/* the syscalls the kernel does not build, each for its reason in
 * TECHNICAL_REPORT.md */
static const int refused[] = {
    18,  42,  60,  89,  104, 105, 106, 217, 218, 219, 224, 225, 226,
    235, 236, 237, 238, 239, 241, 262, 263, 270, 271, 273, 277, 280,
    282, 288, 289, 290, 293, 294, 425, 426, 427, 440, 443, 444, 445,
    446, 450, 451, 453, 459, 460, 461, 462, 471, 234,
};

/* the memory calls a machine without an MMU answers (kernel patch 0019), and
 * mmap's file modes */
static void memory(void) {
    long pg = sysconf(_SC_PAGESIZE);
    int f = open("/tmp/mapped", O_CREAT | O_RDWR | O_TRUNC, 0644);
    char buf[8] = {0};
    ftruncate(f, pg);
    pwrite(f, "file", 4, 0);
    char* s = mmap(0, pg, PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
    int ok = s != MAP_FAILED;
    if (ok) memcpy(s, "shrd", 4);
    CHECK(
        "mmap shared file, msync", ok && msync(s, pg, MS_SYNC) == 0 &&
                                       pread(f, buf, 4, 0) == 4 &&
                                       !memcmp(buf, "shrd", 4)
    );
    char* p = mmap(0, pg, PROT_READ | PROT_WRITE, MAP_PRIVATE, f, 0);
    ok = p != MAP_FAILED;
    if (ok) memcpy(p, "priv", 4);
    CHECK(
        "mmap private file keeps its writes", ok && pread(f, buf, 4, 0) == 4 &&
                                                  !memcmp(buf, "shrd", 4) &&
                                                  !memcmp(p, "priv", 4)
    );
    CHECK(
        "madvise DONTNEED reads a private file range again",
        ok && madvise(p, pg, MADV_DONTNEED) == 0 && !memcmp(p, "shrd", 4)
    );
    char* a = mmap(
        0, 2 * pg, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS, -1, 0
    );
    unsigned char vec[2] = {0};
    ok = a != MAP_FAILED;
    if (ok) memset(a, 7, 2 * pg);
    CHECK(
        "madvise DONTNEED zeroes anonymous memory",
        ok && madvise(a, pg, MADV_DONTNEED) == 0 && a[0] == 0 &&
            a[pg - 1] == 0 && a[pg] == 7
    );
    CHECK(
        "madvise FREE and advice", ok && madvise(a, pg, MADV_FREE) == 0 &&
                                       madvise(a, pg, MADV_WILLNEED) == 0 &&
                                       madvise(s, pg, MADV_FREE) < 0 &&
                                       errno == EINVAL
    );
    a[0] = 1;
    CHECK("mincore", ok && mincore(a, 2 * pg, vec) == 0 && vec[0] && vec[1]);
    CHECK(
        "mlock, munlock, mlock2", ok && mlock(a + 1, 10) == 0 &&
                                      munlock(a, pg) == 0 &&
                                      syscall(SYS_mlock2, a, pg, 1) == 0
    );
    CHECK(
        "mlockall, munlockall", mlockall(MCL_CURRENT) == 0 &&
                                    munlockall() == 0 &&
                                    mlockall(MCL_ONFAULT) < 0 && errno == EINVAL
    );
    CHECK(
        "memory calls refuse an unmapped range",
        ok && munmap(a, 2 * pg) == 0 && mlock(a, pg) < 0 && errno == ENOMEM &&
            mincore(a, pg, vec) < 0 && errno == ENOMEM
    );
    int m = memfd_create("probe", 0);
    memset(buf, 0, sizeof buf);
    CHECK(
        "memfd_create", m >= 0 && write(m, "memfd", 5) == 5 &&
                            pread(m, buf, 5, 0) == 5 && !memcmp(buf, "memfd", 5)
    );
}

/* locks, nonblocking I/O, half-close, signalfd */
static void io(void) {
    int f1 = open("/tmp/locked", O_CREAT | O_RDWR, 0644);
    int f2 = open("/tmp/locked", O_RDWR);
    struct flock l = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_len = 10};
    int held = fcntl(f1, F_SETLK, &l) == 0;
    struct flock o = {.l_type = F_WRLCK, .l_whence = SEEK_SET, .l_len = 10};
    CHECK(
        "fcntl record lock against an OFD lock",
        held && fcntl(f2, F_OFD_SETLK, &o) < 0 && errno == EAGAIN
    );
    int p[2];
    char c[4];
    pipe2(p, O_NONBLOCK);
    CHECK(
        "nonblocking pipe", read(p[0], c, 1) < 0 && errno == EAGAIN &&
                                write(p[1], "n", 1) == 1 &&
                                read(p[0], c, 1) == 1
    );
    int sv[2];
    socketpair(AF_UNIX, SOCK_STREAM, 0, sv);
    memset(c, 0, sizeof c);
    CHECK(
        "half-close", shutdown(sv[0], SHUT_WR) == 0 && read(sv[1], c, 4) == 0 &&
                          write(sv[1], "bck", 3) == 3 &&
                          read(sv[0], c, 3) == 3 && !strcmp(c, "bck")
    );
    sigset_t set;
    sigemptyset(&set);
    sigaddset(&set, SIGUSR1);
    sigprocmask(SIG_BLOCK, &set, 0);
    int sfd = signalfd(-1, &set, 0);
    struct signalfd_siginfo si = {0};
    raise(SIGUSR1);
    CHECK(
        "signalfd", sfd >= 0 && read(sfd, &si, sizeof si) == sizeof si &&
                        si.ssi_signo == SIGUSR1
    );
    char names[256] = "";
    for (unsigned i = 0; i < sizeof refused / sizeof *refused; i++)
        if (syscall(refused[i], 0, 0, 0, 0, 0, 0) != -1 || errno != ENOSYS)
            snprintf(
                names + strlen(names), sizeof names - strlen(names), " %d",
                refused[i]
            );
    CHECK("refused syscalls return ENOSYS", !names[0]);
    if (names[0]) printf("answered:%s\n", names);
}

static void* idle(void* arg) {
    return arg;
}

/* cgroup2 (kernel patch 0028): the mount, a child group, a pid moved in and out
 * of it, and clone3's group file descriptor */
static void cgroups(void) {
    char b[128] = {0}, s[16];
    snprintf(s, sizeof s, "%d", (int) getpid());
    mkdir("/tmp/cg", 0755);
    int m = mount("none", "/tmp/cg", "cgroup2", 0, 0);
    int c = open("/tmp/cg/cgroup.controllers", O_RDONLY);
    CHECK(
        "cgroup2 mounts, cgroup.controllers reads",
        m == 0 && c >= 0 && read(c, b, sizeof b) >= 0
    );
    int listed = strstr(b, "pids") && strstr(b, "memory");
    int made = mkdir("/tmp/cg/g", 0755) == 0;
    CHECK(
        "cgroup2 child group has cgroup.procs",
        made && access("/tmp/cg/g/cgroup.procs", F_OK) == 0
    );
    int sub = open("/tmp/cg/cgroup.subtree_control", O_WRONLY);
    int enabled = sub >= 0 && write(sub, "+pids +memory", 13) > 0;
    CHECK(
        "pids and memory are listed and enabled for a child group",
        listed && enabled && access("/tmp/cg/g/pids.max", F_OK) == 0 &&
            access("/tmp/cg/g/memory.current", F_OK) == 0
    );
    int g = open("/tmp/cg/g/cgroup.procs", O_WRONLY);
    int moved = g >= 0 && write(g, s, strlen(s)) > 0;
    char t[32] = {0};
    int pc = open("/tmp/cg/g/pids.current", O_RDONLY);
    CHECK(
        "pids.current counts the tasks moved into the group",
        moved && pc >= 0 && read(pc, t, sizeof t - 1) > 0 && atoi(t) == 1
    );
    int pm = open("/tmp/cg/g/pids.max", O_WRONLY);
    int capped = pm >= 0 && write(pm, "1", 1) > 0;
    pthread_t th;
    int refused = capped ? pthread_create(&th, 0, idle, 0) : -1;
    if (refused == 0) pthread_join(th, 0);
    int lifted = pm >= 0 && write(pm, "max", 3) > 0;
    int allowed = lifted && pthread_create(&th, 0, idle, 0) == 0;
    if (allowed) pthread_join(th, 0);
    CHECK(
        "pids.max 1 refuses a new thread in the group and max allows one",
        refused == EAGAIN && allowed
    );
    if (refused != EAGAIN || !allowed)
        printf(
            "capped %d refused %d lifted %d allowed %d\n", capped, refused,
            lifted, allowed
        );
    memset(t, 0, sizeof t);
    int mc = open("/tmp/cg/g/memory.current", O_RDONLY);
    CHECK(
        "memory.current reads a byte count for the group",
        mc >= 0 && read(mc, t, sizeof t - 1) > 0 && atol(t) >= 0 &&
            t[0] >= '0' && t[0] <= '9'
    );
    int p = open("/proc/self/cgroup", O_RDONLY);
    memset(b, 0, sizeof b);
    CHECK(
        "cgroup.procs moves a pid into the group",
        moved && p >= 0 && read(p, b, sizeof b - 1) > 0 && !strcmp(b, "0::/g\n")
    );
    int r = open("/tmp/cg/cgroup.procs", O_WRONLY);
    int back = r >= 0 && write(r, s, strlen(s)) > 0;
    int gone = 0;
    // a joined thread leaves its group a moment after pthread_join returns
    for (int i = 0; back && !gone && i < 100; i++) {
        gone = rmdir("/tmp/cg/g") == 0;
        if (!gone) usleep(10000);
    }
    CHECK("the pid moves back and the empty group is removed", back && gone);
    struct clone_args a = {
        .flags = CLONE_INTO_CGROUP, .exit_signal = SIGCHLD, .cgroup = -1
    };
    long bad = syscall(SYS_clone3, &a, sizeof a);
    int e1 = errno;
    a.cgroup = open("/tmp", O_RDONLY | O_DIRECTORY);
    long notgroup = syscall(SYS_clone3, &a, sizeof a);
    CHECK(
        "clone3 CLONE_INTO_CGROUP checks its group descriptor",
        bad < 0 && e1 == EINVAL && notgroup < 0 && errno == EBADF
    );
}

/* memfd seals (kernel patch 0046): a memfd without MFD_ALLOW_SEALING is sealed
 * against sealing, and the seals refuse the writes, truncates and writable
 * shared mappings that Linux refuses, as systemd's executor state needs */
static void sealing(void) {
    int fixed = memfd_create("fixed", 0);
    CHECK(
        "memfd without MFD_ALLOW_SEALING holds F_SEAL_SEAL only",
        fixed >= 0 && fcntl(fixed, F_GET_SEALS) == F_SEAL_SEAL &&
            fcntl(fixed, F_ADD_SEALS, F_SEAL_WRITE) < 0 && errno == EPERM
    );
    int m = memfd_create("sealed", MFD_ALLOW_SEALING);
    int none = m >= 0 && fcntl(m, F_GET_SEALS) == 0;
    int sized = ftruncate(m, 8192) == 0 && pwrite(m, "seal", 4, 0) == 4;
    CHECK(
        "memfd with MFD_ALLOW_SEALING starts with no seals",
        none && sized && fcntl(m, F_ADD_SEALS, 1 << 16) < 0 && errno == EINVAL
    );
    int shrink = fcntl(m, F_ADD_SEALS, F_SEAL_SHRINK) == 0;
    int cut = ftruncate(m, 4096) < 0 && errno == EPERM;
    CHECK(
        "F_SEAL_SHRINK refuses a smaller size, a larger one still works",
        shrink && cut && ftruncate(m, 12288) == 0 && ftruncate(m, 8192) < 0
    );
    int grow = fcntl(m, F_ADD_SEALS, F_SEAL_GROW) == 0;
    int past = pwrite(m, "x", 1, 12288) < 0 && errno == EPERM;
    CHECK(
        "F_SEAL_GROW refuses a larger size and a write past the end",
        grow && ftruncate(m, 16384) < 0 && errno == EPERM && past &&
            pwrite(m, "ok", 2, 100) == 2
    );
    void* w = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, m, 0);
    int busy = w != MAP_FAILED && fcntl(m, F_ADD_SEALS, F_SEAL_WRITE) < 0 &&
               errno == EBUSY;
    if (w != MAP_FAILED) munmap(w, 4096);
    CHECK("F_SEAL_WRITE is EBUSY while a writable mapping lives", busy);
    int wrote = fcntl(m, F_ADD_SEALS, F_SEAL_WRITE) == 0;
    errno = 0;
    CHECK(
        "F_SEAL_WRITE refuses write",
        wrote && pwrite(m, "no", 2, 0) < 0 && errno == EPERM
    );
    void* rw = mmap(0, 4096, PROT_READ | PROT_WRITE, MAP_SHARED, m, 0);
    int rwerr = errno;
    void* ro = mmap(0, 4096, PROT_READ, MAP_SHARED, m, 0);
    CHECK(
        "F_SEAL_WRITE refuses a writable shared mapping, a read-only one works",
        rw == MAP_FAILED && rwerr == EPERM && ro != MAP_FAILED &&
            !memcmp(ro, "seal", 4)
    );
    int seal = fcntl(m, F_ADD_SEALS, F_SEAL_SEAL) == 0;
    int all = F_SEAL_SEAL | F_SEAL_SHRINK | F_SEAL_GROW | F_SEAL_WRITE;
    CHECK(
        "F_SEAL_SEAL refuses more seals, F_GET_SEALS reads them all",
        seal && fcntl(m, F_ADD_SEALS, F_SEAL_GROW) < 0 && errno == EPERM &&
            fcntl(m, F_GET_SEALS) == all
    );
}

#define IP_OPTION_CYCLES 3000

static long free_kb(void) {
    char buf[512];
    int fd = open("/proc/meminfo", O_RDONLY);
    ssize_t n = fd < 0 ? -1 : read(fd, buf, sizeof buf - 1);
    if (fd >= 0) close(fd);
    if (n <= 0) return -1;
    buf[n] = 0;
    char* p = strstr(buf, "MemFree:");
    return p ? strtol(p + 8, 0, 10) : -1;
}

/* loopback connections whose syn carries ip options: the server's child takes
 * the request's options and frees them when it closes; a record route option
 * is one the server echoes, NOP padding is not */
static void ip_options(void) {
    unsigned char opts[8] = {7, 7, 4, 0, 0, 0, 0, 0};
    int one = 1;
    int l = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in a = {
        .sin_family = AF_INET,
        .sin_port = htons(8082),
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK)
    };
    setsockopt(l, SOL_SOCKET, SO_REUSEADDR, &one, sizeof one);
    int ok = l >= 0 && bind(l, (void*) &a, sizeof a) == 0 && listen(l, 16) == 0;
    int setup_errno = ok ? 0 : errno;
    long before = free_kb();
    int done = 0, failed = 0, first_rc = 0, first_errno = 0;
    int held_rc = -2, held = -1, client_held = -1;
    for (int i = 0; ok && i < IP_OPTION_CYCLES; i++) {
        int c = socket(AF_INET, SOCK_STREAM, 0);
        errno = 0;
        int rc = setsockopt(c, IPPROTO_IP, IP_OPTIONS, opts, sizeof opts);
        if (i == 0) {
            first_rc = rc;
            first_errno = errno;
        }
        failed += rc != 0;
        char b = 0;
        int s = -1;
        ok = c >= 0 && connect(c, (void*) &a, sizeof a) == 0 &&
             (s = accept(l, 0, 0)) >= 0 && write(c, "x", 1) == 1 &&
             read(s, &b, 1) == 1 && b == 'x';
        if (ok && i == 0) {
            unsigned char got[40];
            socklen_t len = sizeof got;
            held_rc = getsockopt(s, IPPROTO_IP, IP_OPTIONS, got, &len);
            held = held_rc == 0 ? (int) len : -1;
            len = sizeof got;
            client_held = getsockopt(c, IPPROTO_IP, IP_OPTIONS, got, &len) == 0
                              ? (int) len
                              : -1;
        }
        if (!ok) setup_errno = errno;
        done += ok;
        if (c >= 0) close(c);
        if (s >= 0) close(s);
    }
    close(l);
    long after = free_kb();
    for (int i = 0; i < 1024; i++) getppid();
    long settled = free_kb();
    printf(
        "ip options: setsockopt rc %d errno %d on the first socket, %d of %d "
        "refused\n",
        first_rc, first_errno, failed, IP_OPTION_CYCLES
    );
    printf(
        "ip options: the first client holds %d option bytes, the first "
        "accepted socket %d (getsockopt rc %d)\n",
        client_held, held, held_rc
    );
    printf(
        "ip options: %d of %d cycles completed, errno %d\n", done,
        IP_OPTION_CYCLES, setup_errno
    );
    printf(
        "ip options: MemFree %ld kB before, %ld kB after, %ld kB settled\n",
        before, after, settled
    );
    CHECK("tcp loopback connections with IP_OPTIONS", done == IP_OPTION_CYCLES);
}

int main(void) {
    int sv[2];
    char b[16] = {0};
    CHECK(
        "socketpair", socketpair(AF_UNIX, SOCK_STREAM, 0, sv) == 0 &&
                          write(sv[0], "hi", 2) == 2 &&
                          read(sv[1], b, 2) == 2 && !strcmp(b, "hi")
    );
    int l = socket(AF_INET, SOCK_STREAM, 0);
    struct sockaddr_in a = {
        .sin_family = AF_INET,
        .sin_port = htons(8080),
        .sin_addr.s_addr = htonl(INADDR_LOOPBACK)
    };
    int ok = l >= 0 && bind(l, (void*) &a, sizeof a) == 0 && listen(l, 4) == 0;
    int c = socket(AF_INET, SOCK_STREAM, 0);
    ok = ok && connect(c, (void*) &a, sizeof a) == 0;
    int s = ok ? accept(l, 0, 0) : -1;
    memset(b, 0, sizeof b);
    CHECK(
        "tcp loopback", ok && s >= 0 && write(c, "tcp", 3) == 3 &&
                            read(s, b, 3) == 3 && !strcmp(b, "tcp")
    );
    int f = open("/lua-tests/lock", O_CREAT | O_RDWR, 0644);
    CHECK("flock", f >= 0 && flock(f, LOCK_EX) == 0 && flock(f, LOCK_UN) == 0);
    int e = eventfd(0, 0);
    unsigned long long v = 5, w = 0;
    CHECK(
        "eventfd",
        e >= 0 && write(e, &v, 8) == 8 && read(e, &w, 8) == 8 && w == 5
    );
    int p[2];
    pipe(p);
    int ep = epoll_create1(0);
    struct epoll_event ev = {.events = EPOLLIN, .data.fd = p[0]}, out;
    epoll_ctl(ep, EPOLL_CTL_ADD, p[0], &ev);
    write(p[1], "x", 1);
    CHECK(
        "epoll",
        ep >= 0 && epoll_wait(ep, &out, 1, 1000) == 1 && out.data.fd == p[0]
    );
    int t = timerfd_create(CLOCK_MONOTONIC, 0);
    struct itimerspec its = {.it_value = {0, 20000000}};
    unsigned long long n = 0;
    CHECK(
        "timerfd", t >= 0 && timerfd_settime(t, 0, &its, 0) == 0 &&
                       read(t, &n, 8) == 8 && n == 1
    );
    int in = inotify_init1(0);
    CHECK(
        "inotify",
        in >= 0 && inotify_add_watch(in, "/lua-tests", IN_CREATE) >= 0
    );
    struct stat st;
    int nul = open("/dev/null", O_WRONLY);
    CHECK(
        "/dev/null", nul >= 0 && write(nul, "x", 1) == 1 &&
                         stat("/dev/null", &st) == 0 && S_ISCHR(st.st_mode) &&
                         st.st_size == 0
    );
    char z[4] = {1, 1, 1, 1};
    int zero = open("/dev/zero", O_RDONLY);
    CHECK(
        "/dev/zero",
        zero >= 0 && read(zero, z, 4) == 4 && !z[0] && !z[1] && !z[2] && !z[3]
    );
    /* the tcp pair half-closed: end of file one way, data the other */
    memset(b, 0, sizeof b);
    int nb = fcntl(l, F_SETFL, O_NONBLOCK) == 0 && accept(l, 0, 0) < 0 &&
             errno == EAGAIN;
    CHECK(
        "tcp nonblocking accept, half-close",
        nb && shutdown(c, SHUT_WR) == 0 && read(s, b, 3) == 0 &&
            write(s, "ok", 2) == 2 && read(c, b, 2) == 2 && !strcmp(b, "ok")
    );
    ip_options();
    memory();
    io();
    cgroups();
    sealing();
    return 0;
}
