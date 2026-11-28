#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mount.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>
#define CHECK(name, ok) printf("%s %s\n", (ok) ? "PASS" : "FAIL", name)

static char* env[] = {NULL};
static char tr[8192];
static int trn;

/* each call's result goes into the transcript the modes are compared by */
static void note(const char* what, long got) {
    trn += snprintf(
        tr + trn, sizeof tr - trn, "%s=%ld;", what,
        got < 0 ? -(long) errno : got
    );
}

static int count(const char* name) {
    char path[96], text[32] = "";
    snprintf(path, sizeof path, "/proc/sys/fs/%s", name);
    int fd = open(path, O_RDONLY);
    if (fd < 0) return -1;
    read(fd, text, sizeof text - 1);
    close(fd);
    return atoi(text);
}

static int setmode(int mode) {
    int fd = open("/proc/sys/fs/gmux_negative_lookup", O_WRONLY);
    char c = '0' + mode;
    int ok = fd >= 0 && write(fd, &c, 1) == 1;
    if (fd >= 0) close(fd);
    return ok;
}

static void probe(const char* what, const char* path, int flags) {
    int fd = open(path, flags, 0644);
    note(what, fd);
    if (fd >= 0) close(fd);
}

static void stats(const char* what, const char* path) {
    struct stat st;
    note(what, stat(path, &st));
}

/* a vfork child's execve or non-root open: its errno, or 0 */
static void child(const char* what, const char* path, int run, int uid) {
    int st;
    char* argv[] = {(char*) path, NULL};
    pid_t pid = vfork();
    if (pid == 0) {
        if (uid && setuid(uid)) _exit(99);
        if (run)
            execve(path, argv, env);
        else
            open(path, O_RDONLY);
        _exit(errno);
    }
    waitpid(pid, &st, 0);
    trn += snprintf(tr + trn, sizeof tr - trn, "%s=%d;", what, WEXITSTATUS(st));
}

static void battery(void) {
    char longname[400];
    trn = 0;
    memset(longname, 'a', sizeof longname - 1);
    longname[sizeof longname - 1] = 0;
    mkdir("/tmp/nd", 0755);
    probe("open missing", "/tmp/nd/x1", O_RDONLY);
    probe("open missing wronly trunc", "/tmp/nd/x1", O_WRONLY | O_TRUNC);
    probe("open missing slash", "/tmp/nd/x1/", O_RDONLY);
    probe("open under missing dir", "/tmp/nd/x2/y", O_RDONLY);
    stats("stat missing", "/tmp/nd/x1");
    stats("stat missing bin", "/bin/nosuch");
    probe("open name too long", longname, O_RDONLY);
    probe("open efault", (const char*) 1, O_RDONLY);
    probe("open proc missing", "/proc/nosuch", O_RDONLY);
    child("exec missing", "/tmp/nd/x1", 1, 0);
    child("exec missing in bin", "/bin/nosuch", 1, 0);
    // the name appears and goes away again between two misses
    probe("create", "/tmp/nd/x1", O_WRONLY | O_CREAT);
    probe("open created", "/tmp/nd/x1", O_RDONLY);
    note("rename", rename("/tmp/nd/x1", "/tmp/nd/x3"));
    probe("open renamed away", "/tmp/nd/x1", O_RDONLY);
    probe("open renamed to", "/tmp/nd/x3", O_RDONLY);
    note("unlink", unlink("/tmp/nd/x3"));
    probe("open unlinked", "/tmp/nd/x3", O_RDONLY);
    stats("stat before symlink", "/tmp/nd/ln");
    note("symlink", symlink("/bin/busybox", "/tmp/nd/ln"));
    stats("stat symlink", "/tmp/nd/ln");
    note("unlink link", unlink("/tmp/nd/ln"));
    note("dangling", symlink("/tmp/nd/nothing", "/tmp/nd/dl"));
    stats("stat dangling", "/tmp/nd/dl");
    unlink("/tmp/nd/dl");
    note("mkdir", mkdir("/tmp/nd/sub", 0755));
    probe("open under new dir", "/tmp/nd/sub/z", O_RDONLY);
    note("rmdir", rmdir("/tmp/nd/sub"));
    probe("open under gone dir", "/tmp/nd/sub/z", O_RDONLY);
    probe("open under a file", "/bin/busybox/x", O_RDONLY);
    // relative paths and a directory fd
    chdir("/tmp/nd");
    probe("relative", "x9", O_RDONLY);
    probe("relative dot", "./x9", O_RDONLY);
    probe("relative dotdot", "../nd/x9", O_RDONLY);
    int dfd = open("/tmp/nd", O_RDONLY | O_DIRECTORY);
    int fd = openat(dfd, "x9", O_RDONLY);
    note("openat missing", fd);
    fd = openat(dfd, "x9", O_WRONLY | O_CREAT, 0644);
    note("openat create", fd > 0);
    if (fd >= 0) close(fd);
    fd = openat(dfd, "x9", O_RDONLY);
    note("openat created", fd > 0);
    if (fd >= 0) close(fd);
    unlink("/tmp/nd/x9");
    close(dfd);
    chdir("/");
    // another mount in the directory
    mkdir("/tmp/nd/pm", 0755);
    note("mount proc", mount("proc", "/tmp/nd/pm", "proc", 0, NULL));
    probe("open on proc", "/tmp/nd/pm/nosuch", O_RDONLY);
    probe("open on proc self", "/tmp/nd/pm/self", O_RDONLY);
    note("umount", umount("/tmp/nd/pm"));
    probe("open after umount", "/tmp/nd/pm/self", O_RDONLY);
    // a task that may not search the directory is refused before any lookup
    mkdir("/tmp/nd/priv", 0700);
    child("nonroot missing", "/tmp/nd/x1", 0, 1000);
    child("nonroot private", "/tmp/nd/priv/x1", 0, 1000);
    child("nonroot exec private", "/tmp/nd/priv/x1", 1, 1000);
    rmdir("/tmp/nd/priv");
    rmdir("/tmp/nd/pm");
    rmdir("/tmp/nd");
}

int main(void) {
    static char want[8192];
    int ok = setmode(0);
    CHECK("the sysctl exists", ok);
    if (!ok) return 1;
    battery();
    memcpy(want, tr, sizeof tr);
    CHECK("the battery ran", trn > 200);
    for (int mode = 1; mode <= 2; mode++) {
        int before = count("gmux_negative_lookups");
        setmode(mode);
        battery();
        setmode(0);
        int hits = count("gmux_negative_lookups") - before;
        printf("mode %d: %d names covered, %d bytes\n", mode, hits, trn);
        int at = 0;
        while (at < (int) sizeof tr && want[at] == tr[at]) at++;
        if (at < (int) sizeof tr)
            printf(
                "differs at %d: off ...%.60s on ...%.60s\n", at,
                want + (at > 30 ? at - 30 : 0), tr + (at > 30 ? at - 30 : 0)
            );
        CHECK(
            mode == 1 ? "on: the transcript equals off's"
                      : "verify: the transcript equals off's",
            at == (int) sizeof tr
        );
        CHECK(
            mode == 1 ? "on: names were answered"
                      : "verify: names were checked",
            hits > 10
        );
    }
    printf("mismatches %d\n", count("gmux_negative_mismatches"));
    CHECK("verify found no mismatch", count("gmux_negative_mismatches") == 0);
    return 0;
}
