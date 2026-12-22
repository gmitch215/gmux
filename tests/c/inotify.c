// the file system type statfs reports, and the events a watcher of a
// directory, of a file in it and of the directory's parent reads while the file
// is created, written, chmodded, renamed, unlinked and recreated and the
// directory is emptied and removed, printed in the order they arrive; the same
// program on native Linux wrote inotify.expected
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/inotify.h>
#include <sys/stat.h>
#include <sys/vfs.h>
#include <unistd.h>

#define CHECK(name, ok) printf("%s %s\n", (ok) ? "PASS" : "FAIL", name)

#define WATCHED                                                                \
    (IN_CREATE | IN_MODIFY | IN_ATTRIB | IN_DELETE | IN_DELETE_SELF |          \
     IN_MOVED_FROM | IN_MOVED_TO | IN_MOVE_SELF)

static int ino, wd_top, wd_dir, wd_file;
static char top[] = "/tmp/inotify-XXXXXX";
static char path[128];

static const struct {
    unsigned bit;
    const char* name;
} bits[] = {
    {IN_MODIFY, "MODIFY"},           {IN_ATTRIB, "ATTRIB"},
    {IN_MOVED_FROM, "MOVED_FROM"},   {IN_MOVED_TO, "MOVED_TO"},
    {IN_CREATE, "CREATE"},           {IN_DELETE, "DELETE"},
    {IN_DELETE_SELF, "DELETE_SELF"}, {IN_MOVE_SELF, "MOVE_SELF"},
    {IN_UNMOUNT, "UNMOUNT"},         {IN_Q_OVERFLOW, "Q_OVERFLOW"},
    {IN_IGNORED, "IGNORED"},         {IN_ISDIR, "ISDIR"},
};

static void fail(const char* what) {
    printf("FAIL %s: errno %d\n", what, errno);
    exit(1);
}

static const char* label(int wd) {
    return wd == wd_top    ? "top"
           : wd == wd_dir  ? "dir"
           : wd == wd_file ? "file"
                           : "?";
}

// every event queued so far, by the watch it belongs to; a rename's two halves
// print "pair" when they carry one cookie
static void drain(const char* step) {
    char buf[4096] __attribute__((aligned(__alignof__(struct inotify_event))));
    unsigned from_cookie = 0;
    int seen = 0;
    for (;;) {
        ssize_t n = read(ino, buf, sizeof buf);
        if (n < 0 && errno == EAGAIN) break;
        if (n <= 0) fail("read");
        for (char* p = buf; p < buf + n;) {
            struct inotify_event* e = (struct inotify_event*) p;
            printf("EV %s: %s", step, label(e->wd));
            for (unsigned i = 0; i < sizeof bits / sizeof *bits; i++)
                if (e->mask & bits[i].bit) printf(" %s", bits[i].name);
            if (e->len) printf(" %s", e->name);
            if (e->mask & IN_MOVED_FROM) from_cookie = e->cookie;
            if (e->mask & IN_MOVED_TO)
                printf(
                    " %s",
                    from_cookie && e->cookie == from_cookie ? "pair" : "no-pair"
                );
            printf("\n");
            seen++;
            p += sizeof *e + e->len;
        }
    }
    if (!seen) printf("EV %s: none\n", step);
}

static char* at(const char* tail) {
    snprintf(path, sizeof path, "%s/%s", top, tail);
    return path;
}

static void make(const char* tail) {
    int fd = open(at(tail), O_CREAT | O_WRONLY, 0644);
    if (fd < 0 || close(fd)) fail("create");
}

int main(void) {
    if (!mkdtemp(top)) fail("mkdtemp");
    if (mkdir(at("d"), 0755)) fail("mkdir d");
    make("d/f");

    // tail polls instead of watching when it cannot tell the file system
    struct statfs sf;
    int held = open(at("d/f"), O_RDONLY);
    CHECK("statfs names the file system", !statfs(top, &sf) && sf.f_type);
    CHECK(
        "fstatfs names it for an open file",
        held >= 0 && !fstatfs(held, &sf) && sf.f_type
    );
    close(held);

    ino = inotify_init1(IN_NONBLOCK);
    if (ino < 0) fail("inotify_init1");
    wd_top = inotify_add_watch(ino, top, WATCHED);
    wd_dir = inotify_add_watch(ino, at("d"), WATCHED);
    wd_file = inotify_add_watch(ino, at("d/f"), WATCHED);
    if (wd_top < 0 || wd_dir < 0 || wd_file < 0) fail("inotify_add_watch");

    make("d/g");
    drain("create g");

    int fd = open(at("d/f"), O_WRONLY);
    if (fd < 0 || write(fd, "x", 1) != 1 || close(fd)) fail("write f");
    drain("write f");

    if (chmod(at("d/f"), 0600)) fail("chmod f");
    drain("chmod f");

    char to[128];
    snprintf(to, sizeof to, "%s/d/h", top);
    if (rename(at("d/f"), to)) fail("rename f h");
    drain("rename f h");

    if (unlink(to)) fail("unlink h");
    drain("unlink h");

    make("d/f");
    drain("create f");

    if (unlink(at("d/g")) || unlink(at("d/f"))) fail("unlink g f");
    drain("unlink g f");

    if (rmdir(at("d"))) fail("rmdir d");
    drain("rmdir d");

    close(ino);
    rmdir(top);
    return 0;
}
