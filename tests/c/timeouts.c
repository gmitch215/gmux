#include <errno.h>
#include <fcntl.h>
#include <signal.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <time.h>
#include <unistd.h>
#define CHECK(name, ok) printf("%s %s\n", (ok) ? "PASS" : "FAIL", name)

static volatile int spun;
static int mode, wfd;

static void on_alarm(int s) {
    (void) s;
    if (mode == 'r') write(wfd, "x", 1);
    if (mode == 'w') {
        write(2, "alarm\n", 6);
        _exit(7);
    }
    if (mode == 'e') exit(8);
    if (mode == 's') {
        fprintf(stderr, "download timed out\n");
        exit(10);
    }
}

static long long ms(void) {
    struct timespec t;
    clock_gettime(CLOCK_MONOTONIC, &t);
    return t.tv_sec * 1000LL + t.tv_nsec / 1000000;
}

/* the child: each mode is a task that has to end by its own alarm */
static int child(char m, const char* fifo) {
    mode = m;
    char buf[64];
    int p[2];
    struct sigaction sa;
    memset(&sa, 0, sizeof sa);
    sa.sa_handler = on_alarm;
    switch (m) {
        case 'n':
        case 'r':
            /* a read of an empty pipe, with and without SA_RESTART: the first
             * ends with EINTR after the handler, the second runs the handler
             * (which feeds the pipe) and then restarts the read */
            pipe(p);
            wfd = p[1];
            if (m == 'r') sa.sa_flags = SA_RESTART;
            sigaction(SIGALRM, &sa, 0);
            alarm(1);
            {
                int n = read(p[0], buf, sizeof buf);
                return n < 0 && errno == EINTR ? 11 : n == 1 ? 12 : 13;
            }
        case 'w':
        case 'e':
        case 's':
            /* a handler that ends the process while a read holds a stdio lock,
             * with signal()'s SA_RESTART as BusyBox wget has it */
            pipe(p);
            FILE* f = fdopen(p[0], "r");
            signal(SIGALRM, on_alarm);
            alarm(1);
            fgets(buf, sizeof buf, f);
            return 1;
        case 'f':
            /* a write open of a fifo nobody reads blocks; the default action of
             * SIGALRM ends it */
            alarm(1);
            open(fifo, O_WRONLY);
            return 1;
        case 'p':
            /* a task that never enters the kernel */
            alarm(1);
            for (;;) spun++;
    }
    return 2;
}

/* runs `argv` and reports its end: the wait status, or -1 if it outlasted
 * `limit` ms */
static int run(char** argv, int limit, long long* took) {
    long long t0 = ms();
    pid_t pid = vfork();
    if (pid == 0) {
        execv(argv[0], argv);
        _exit(127);
    }
    int st = 0;
    while (waitpid(pid, &st, WNOHANG) == 0) {
        if (ms() - t0 > limit) {
            kill(pid, SIGKILL);
            waitpid(pid, &st, 0);
            *took = ms() - t0;
            return -1;
        }
        struct timespec t = {0, 20000000};
        nanosleep(&t, 0);
    }
    *took = ms() - t0;
    return st;
}

static int mode_run(char m, const char* fifo, long long* took) {
    char arg[2] = {m, 0};
    char* argv[] = {"/bin/timeouts", arg, (char*) fifo, 0};
    return run(argv, 4000, took);
}

int main(int argc, char** argv) {
    if (argc == 3) return child(argv[1][0], argv[2]);
    long long took;
    int st;

    st = mode_run('n', "", &took);
    CHECK(
        "a handler without SA_RESTART interrupts a blocked read with EINTR",
        WIFEXITED(st) && WEXITSTATUS(st) == 11
    );
    printf("no restart: status %#x after %lld ms\n", st, took);

    st = mode_run('r', "", &took);
    CHECK(
        "a handler with SA_RESTART runs while the read blocks, then the read "
        "restarts",
        WIFEXITED(st) && WEXITSTATUS(st) == 12
    );
    printf("restart: status %#x after %lld ms\n", st, took);

    st = mode_run('w', "", &took);
    CHECK(
        "a handler that writes and _exits ends a task blocked in stdio",
        WIFEXITED(st) && WEXITSTATUS(st) == 7
    );
    printf("write handler: status %#x after %lld ms\n", st, took);

    st = mode_run('e', "", &took);
    CHECK(
        "a handler that calls exit ends a task blocked in stdio",
        WIFEXITED(st) && WEXITSTATUS(st) == 8
    );
    printf("exit handler: status %#x after %lld ms\n", st, took);

    st = mode_run('s', "", &took);
    CHECK(
        "a handler that prints with stdio and exits ends a task blocked in "
        "stdio",
        WIFEXITED(st) && WEXITSTATUS(st) == 10
    );
    printf("stdio handler: status %#x after %lld ms\n", st, took);

    mkfifo("/tmp/tmo-fifo", 0600);
    st = mode_run('f', "/tmp/tmo-fifo", &took);
    CHECK(
        "SIGALRM ends a task blocked opening a fifo with no reader",
        WIFSIGNALED(st) && WTERMSIG(st) == SIGALRM
    );
    printf("fifo open: status %#x after %lld ms\n", st, took);
    unlink("/tmp/tmo-fifo");

    st = mode_run('p', "", &took);
    CHECK(
        "SIGALRM ends a task that never enters the kernel",
        WIFSIGNALED(st) && WTERMSIG(st) == SIGALRM
    );
    printf("spinner: status %#x after %lld ms\n", st, took);

    /* a sleep beside a spinner on the same cpus is not held up */
    pid_t spinner = vfork();
    if (spinner == 0) {
        execl("/bin/timeouts", "timeouts", "p", "", (char*) 0);
        _exit(127);
    }
    long long t0 = ms();
    struct timespec half = {0, 500000000};
    nanosleep(&half, 0);
    took = ms() - t0;
    kill(spinner, SIGKILL);
    waitpid(spinner, &st, 0);
    CHECK(
        "a half-second sleep beside a spinner takes under a second", took < 1000
    );
    printf("sleep beside a spinner: %lld ms\n", took);

    char* t1[] = {"/usr/bin/timeout", "1", "sleep", "5", 0};
    st = run(t1, 4000, &took);
    CHECK(
        "BusyBox timeout 1 sleep 5 ends the sleep at the first second",
        WIFSIGNALED(st) && WTERMSIG(st) == SIGTERM
    );
    printf("timeout over sleep: status %#x after %lld ms\n", st, took);

    char* t2[] = {"/usr/bin/timeout",    "1", "sh", "-c",
                  "while :; do :; done", 0};
    st = run(t2, 4000, &took);
    CHECK(
        "BusyBox timeout 1 ends a spinning shell at the first second",
        WIFSIGNALED(st) && WTERMSIG(st) == SIGTERM
    );
    printf("timeout over a spinner: status %#x after %lld ms\n", st, took);
    return 0;
}
