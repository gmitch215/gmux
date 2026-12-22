// a ramfs file truncated from zero allocates no pages until a shared mapping
// needs them: a truncate alone maps, and a file written page by page (3 MiB,
// every page different) maps shared with each page reading back what was
// written; fallocate grows a file the same way, keeps the size under
// FALLOC_FL_KEEP_SIZE, refuses other modes, and obeys a memfd's grow seal;
// pages written apart, grown by fallocate after a write, or regrown after a
// truncate are gathered into one block when a shared mapping needs them; a
// region that a longer mapping of another process covers keeps its pages in
// place; a process that maps a range it already maps shares its VMA (the
// range unmaps as often as it was mapped, a longer map from the same start
// grows the VMA, an overlap from another start or with other access is
// refused), and the file lets go of its pages afterwards
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <sys/wait.h>
#include <unistd.h>

#define CHECK(name, ok) printf("%s %s\n", (ok) ? "PASS" : "FAIL", name)
#define PAGES 768
#define LEAK_ROUNDS 300
#define LEAK_WARMUP 6
// slab pages swing by hundreds as RCU frees them; a leak outside it is 300
// pages or more
#define LEAK_SLACK 64

static char maps_text[65536];

// whether a line of /proc/self/maps overlaps [lo, hi), and where it ends; the
// file is read from the start with read (on nommu its position is an address)
static int listed(unsigned long lo, unsigned long hi, unsigned long* end) {
    int fd = open("/proc/self/maps", O_RDONLY);
    size_t used = 0;
    ssize_t n;
    while (used < sizeof maps_text - 1 &&
           (n = read(fd, maps_text + used, sizeof maps_text - 1 - used)) > 0)
        used += n;
    close(fd);
    maps_text[used] = 0;
    for (char* line = maps_text; line && *line;
         line = strchr(line, '\n') ? strchr(line, '\n') + 1 : 0) {
        unsigned long a, b;
        if (sscanf(line, "%lx-%lx", &a, &b) == 2 && a < hi && b > lo) {
            if (end) *end = b;
            return 1;
        }
    }
    return 0;
}

// a /proc/meminfo field in kB, MemFree in pages, and the lines of the kernel's
// region list (/proc/maps)
static long meminfo_kb(const char* key) {
    char line[128];
    long v = -1;
    size_t k = strlen(key);
    FILE* f = fopen("/proc/meminfo", "r");
    while (f && fgets(line, sizeof line, f))
        if (!strncmp(line, key, k) && line[k] == ':') {
            v = atol(line + k + 1);
            break;
        }
    if (f) fclose(f);
    return v;
}

static long free_pages(void) {
    return meminfo_kb("MemFree") * 1024 / sysconf(_SC_PAGESIZE);
}

static long region_lines(void) {
    int fd = open("/proc/maps", O_RDONLY);
    size_t used = 0;
    long lines = 0;
    ssize_t n;
    while (used < sizeof maps_text - 1 &&
           (n = read(fd, maps_text + used, sizeof maps_text - 1 - used)) > 0)
        used += n;
    close(fd);
    for (size_t i = 0; i < used; i++) lines += maps_text[i] == '\n';
    return lines;
}

// runs a program with up to three arguments in a process of its own; its exit
// status
static int other(
    const char* prog, const char* a, const char* b, const char* c
) {
    pid_t p = vfork();
    if (p == 0) {
        char* av[] = {(char*) prog, (char*) a, (char*) b, (char*) c, NULL};
        execv(prog, av);
        _exit(127);
    }
    int st = -1;
    if (p < 0 || waitpid(p, &st, 0) < 0) return -1;
    return WIFEXITED(st) ? WEXITSTATUS(st) : -2;
}

static int put(int fd, long pg, int page, char c) {
    char b[64];
    memset(b, c, sizeof b);
    return pwrite(fd, b, sizeof b, (off_t) page * pg) == (ssize_t) sizeof b;
}

static int holds(const char* m, long pg, int page, char c) {
    char b[64];
    memset(b, c, sizeof b);
    return !memcmp(m + (size_t) page * pg, b, sizeof b);
}

// page i of f and of d alternate, so f's pages end up apart
static int fill_apart(int f, int d, long pg, int from, int to) {
    int ok = 1;
    for (int i = from; i < to; i++)
        ok &= put(f, pg, i, 'a' + i % 26) && put(d, pg, i, '.');
    return ok;
}

// one round of what journald does to a ramfs file: reserve (two rounds in
// three), header, header map, growth, whole map, the unmaps in either order,
// the shrink at close; every fourth round the file is mapped twice here and
// every fifth a process maps it twice and exits
static int leak_round(int r, long pg, size_t total) {
    int reserved = r % 3 != 0;
    int ok = 1;
    int f = open("/tmp/ramfs-leak", O_CREAT | O_RDWR | O_TRUNC, 0640);
    ok &= f >= 0;
    if (reserved) ok &= fallocate(f, FALLOC_FL_KEEP_SIZE, 0, total) == 0;
    ok &= put(f, pg, 0, 'h');
    char* h = mmap(0, pg, PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
    ok &= h != MAP_FAILED && posix_fallocate(f, 64, total - 64) == 0;
    char* l = mmap(0, total, PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
    // without a reservation the first page is alone and the whole map is
    // refused
    ok &= reserved ? l == h : l == MAP_FAILED;
    if (l != MAP_FAILED) l[(size_t) pg * 100] = 'x';
    if (r % 2) {
        if (l != MAP_FAILED) ok &= munmap(l, total) == 0;
        if (h != MAP_FAILED) ok &= munmap(h, pg) == 0;
    }
    else {
        if (h != MAP_FAILED) ok &= munmap(h, pg) == 0;
        if (l != MAP_FAILED) ok &= munmap(l, total) == 0;
    }
    if (r % 4 == 0) {
        char* d1 = mmap(0, total, PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
        char* d2 = mmap(0, total, PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
        ok &= d1 != MAP_FAILED && d2 == d1 && munmap(d2, total) == 0 &&
              munmap(d1, total) == 0;
    }
    if (r % 5 == 0) {
        char len[16];
        snprintf(len, sizeof len, "%zu", total);
        ok &= other("/bin/ramfs-map", "/tmp/ramfs-leak", len, "dup") == 0;
    }
    ok &= ftruncate(f, (off_t) pg * 3) == 0;
    close(f);
    ok &= unlink("/tmp/ramfs-leak") == 0;
    return ok;
}

int main(void) {
    setvbuf(stdout, NULL, _IOLBF, 0);
    long pg = sysconf(_SC_PAGESIZE);
    size_t len = (size_t) pg * PAGES;
    char buf[64];
    int f = open("/tmp/ramfs-trunc", O_CREAT | O_RDWR | O_TRUNC, 0644);
    CHECK("open a ramfs file", f >= 0);
    CHECK("truncate from zero to 3 MiB", ftruncate(f, len) == 0);
    char* t = mmap(0, len, PROT_READ, MAP_SHARED, f, 0);
    CHECK("shared mmap after a bare truncate", t != MAP_FAILED);
    if (t != MAP_FAILED) munmap(t, len);

    int wrote = 1;
    for (int i = 0; i < PAGES; i++) {
        memset(buf, 'a' + i % 26, sizeof buf);
        if (pwrite(f, buf, sizeof buf, (off_t) i * pg) != (ssize_t) sizeof buf)
            wrote = 0;
    }
    CHECK("write every page of the truncated file", wrote);

    char* m = mmap(0, len, PROT_READ, MAP_SHARED, f, 0);
    CHECK("shared mmap after writing every page", m != MAP_FAILED);
    int same = m != MAP_FAILED;
    for (int i = 0; same && i < PAGES; i++) {
        memset(buf, 'a' + i % 26, sizeof buf);
        same = !memcmp(m + (size_t) i * pg, buf, sizeof buf);
    }
    CHECK("every page reads back what was written", same);
    if (m != MAP_FAILED) munmap(m, len);
    close(f);
    unlink("/tmp/ramfs-trunc");

    struct stat st;
    int g = open("/tmp/ramfs-falloc", O_CREAT | O_RDWR | O_TRUNC, 0644);
    CHECK(
        "posix_fallocate grows a new file", posix_fallocate(g, 0, len) == 0 &&
                                                !fstat(g, &st) &&
                                                st.st_size == (off_t) len
    );
    char* a = mmap(0, len, PROT_READ | PROT_WRITE, MAP_SHARED, g, 0);
    CHECK("shared mmap after posix_fallocate from zero", a != MAP_FAILED);
    if (a != MAP_FAILED) {
        memset(a + len - pg, 'z', sizeof buf);
        char back[sizeof buf];
        int ok = pread(g, back, sizeof back, len - pg) == (ssize_t) sizeof back;
        CHECK(
            "a write through the mapping reads back",
            ok && back[0] == 'z' && back[63] == 'z'
        );
        munmap(a, len);
    }
    else {
        CHECK("a write through the mapping reads back", 0);
    }
    CHECK(
        "FALLOC_FL_KEEP_SIZE leaves the size",
        fallocate(g, FALLOC_FL_KEEP_SIZE, 0, 2 * len) == 0 && !fstat(g, &st) &&
            st.st_size == (off_t) len
    );
    errno = 0;
    CHECK(
        "hole punching is not supported",
        fallocate(g, FALLOC_FL_PUNCH_HOLE | FALLOC_FL_KEEP_SIZE, 0, pg) == -1 &&
            errno == EOPNOTSUPP
    );
    close(g);
    unlink("/tmp/ramfs-falloc");

    int mf = memfd_create("ramfs-seal", MFD_ALLOW_SEALING);
    int sealed =
        mf >= 0 && !ftruncate(mf, pg) && !fcntl(mf, F_ADD_SEALS, F_SEAL_GROW);
    CHECK("a memfd takes the grow seal", sealed);
    errno = 0;
    CHECK(
        "a grow seal refuses fallocate past the size",
        sealed && fallocate(mf, 0, 0, 2 * pg) == -1 && errno == EPERM
    );
    CHECK(
        "a grow seal allows fallocate inside the size",
        sealed && fallocate(mf, 0, 0, pg) == 0
    );
    if (mf >= 0) close(mf);

    // pages that a write allocates one at a time are not adjacent; a shared
    // mapping gathers them into one block and the file keeps its contents
    size_t total = (size_t) pg * 224;
    int b = open("/tmp/ramfs-b", O_CREAT | O_RDWR | O_TRUNC, 0640);
    int bf = posix_fallocate(b, 0, total) == 0;
    int bw = put(b, pg, 0, 'h');
    char* mb = mmap(0, total, PROT_READ | PROT_WRITE, MAP_SHARED, b, 0);
    CHECK(
        "shared mmap after fallocate then a header write",
        bf && bw && mb != MAP_FAILED && holds(mb, pg, 0, 'h') &&
            holds(mb, pg, 100, 0)
    );
    if (mb != MAP_FAILED) munmap(mb, total);
    close(b);
    unlink("/tmp/ramfs-b");

    int ad = open("/tmp/ramfs-a", O_CREAT | O_RDWR | O_TRUNC, 0640);
    int aw = put(ad, pg, 0, 'h');
    int af = posix_fallocate(ad, 64, total - 64) == 0;
    char* ma = mmap(0, total, PROT_READ | PROT_WRITE, MAP_SHARED, ad, 0);
    CHECK(
        "shared mmap after a header write then fallocate",
        aw && af && ma != MAP_FAILED && holds(ma, pg, 0, 'h') &&
            holds(ma, pg, 223, 0)
    );
    if (ma != MAP_FAILED) munmap(ma, total);
    close(ad);
    unlink("/tmp/ramfs-a");

    // a second file takes every other page, so the first one's are apart
    int x = open("/tmp/ramfs-gx", O_CREAT | O_RDWR | O_TRUNC, 0644);
    int y = open("/tmp/ramfs-gy", O_CREAT | O_RDWR | O_TRUNC, 0644);
    int apart = fill_apart(x, y, pg, 0, 64);
    char* gm = mmap(0, (size_t) pg * 64, PROT_READ, MAP_SHARED, x, 0);
    CHECK(
        "shared mmap of a file written a page at a time",
        apart && gm != MAP_FAILED
    );
    int gsame = gm != MAP_FAILED;
    for (int i = 0; gsame && i < 64; i++)
        gsame = holds(gm, pg, i, 'a' + i % 26);
    CHECK("every page of the gathered file reads back", gsame);
    if (gm != MAP_FAILED) munmap(gm, (size_t) pg * 64);
    close(x);
    close(y);
    unlink("/tmp/ramfs-gx");
    unlink("/tmp/ramfs-gy");

    // more writes after a first mapping: the next range maps beside it
    int z = open("/tmp/ramfs-sz", O_CREAT | O_RDWR | O_TRUNC, 0644);
    int w = open("/tmp/ramfs-sw", O_CREAT | O_RDWR | O_TRUNC, 0644);
    int sa = fill_apart(z, w, pg, 0, 8);
    char* r1 =
        mmap(0, (size_t) pg * 8, PROT_READ | PROT_WRITE, MAP_SHARED, z, 0);
    int sb = fill_apart(z, w, pg, 8, 16);
    char* r2 = mmap(
        0, (size_t) pg * 8, PROT_READ | PROT_WRITE, MAP_SHARED, z,
        (off_t) pg * 8
    );
    CHECK(
        "a second range maps after more writes",
        sa && sb && r1 != MAP_FAILED && r2 != MAP_FAILED
    );
    int ssame = r1 != MAP_FAILED && r2 != MAP_FAILED;
    for (int i = 0; ssame && i < 8; i++)
        ssame = holds(r1, pg, i, 'a' + i % 26) &&
                holds(r2, pg, i, 'a' + (i + 8) % 26);
    if (ssame) {
        r1[0] = 'Q';
        char back = 0;
        ssame = pread(z, &back, 1, 0) == 1 && back == 'Q';
    }
    CHECK("both ranges read back and the first stays coherent", ssame);
    if (r1 != MAP_FAILED) munmap(r1, (size_t) pg * 8);
    if (r2 != MAP_FAILED) munmap(r2, (size_t) pg * 8);
    close(z);
    close(w);
    unlink("/tmp/ramfs-sz");
    unlink("/tmp/ramfs-sw");

    // written in two places, then grown and written again: holes read as zeros
    int td = open("/tmp/ramfs-rg", O_CREAT | O_RDWR | O_TRUNC, 0644);
    int u = open("/tmp/ramfs-ru", O_CREAT | O_RDWR | O_TRUNC, 0644);
    int rg = put(td, pg, 0, 'p') && put(u, pg, 0, '.') && put(td, pg, 1, 'q') &&
             put(u, pg, 1, '.') && ftruncate(td, (off_t) pg * 16) == 0 &&
             put(td, pg, 9, 'r');
    char* rm = mmap(0, (size_t) pg * 16, PROT_READ, MAP_SHARED, td, 0);
    CHECK("a regrown file with holes maps shared", rg && rm != MAP_FAILED);
    CHECK(
        "the regrown file keeps its pages and its holes read zero",
        rm != MAP_FAILED && holds(rm, pg, 0, 'p') && holds(rm, pg, 1, 'q') &&
            holds(rm, pg, 9, 'r') && holds(rm, pg, 5, 0)
    );
    if (rm != MAP_FAILED) munmap(rm, (size_t) pg * 16);
    close(td);
    close(u);
    unlink("/tmp/ramfs-rg");
    unlink("/tmp/ramfs-ru");

    // a mapping that is live over the range cannot follow its pages: the whole
    // file maps beside it only if both see one memory
    int h = open("/tmp/ramfs-hdr", O_CREAT | O_RDWR | O_TRUNC, 0640);
    int hw = put(h, pg, 0, 'h');
    char* hm = mmap(0, pg, PROT_READ | PROT_WRITE, MAP_SHARED, h, 0);
    int hf = posix_fallocate(h, 64, total - 64) == 0;
    char* wm = mmap(0, total, PROT_READ | PROT_WRITE, MAP_SHARED, h, 0);
    char seen = 0;
    if (hm != MAP_FAILED) hm[0] = 'X';
    int hp = pread(h, &seen, 1, 0) == 1;
    CHECK(
        "a live header mapping stays coherent with the file",
        hw && hf && hm != MAP_FAILED && hp && seen == 'X' &&
            (wm == MAP_FAILED || wm[0] == 'X')
    );
    if (wm != MAP_FAILED) munmap(wm, total);
    if (hm != MAP_FAILED) munmap(hm, pg);
    close(h);
    unlink("/tmp/ramfs-hdr");

    // the header's page is live, so the grown file cannot be moved under it:
    // the map over the new range is refused and the header map stays valid
    int gf = open("/tmp/ramfs-gro", O_CREAT | O_RDWR | O_TRUNC, 0640);
    int gw = put(gf, pg, 0, 'h');
    char* gh = mmap(0, pg, PROT_READ | PROT_WRITE, MAP_SHARED, gf, 0);
    int gg = posix_fallocate(gf, 64, total - 64) == 0;
    errno = 0;
    char* gm2 = mmap(0, total, PROT_READ | PROT_WRITE, MAP_SHARED, gf, 0);
    int gerr = errno;
    if (gh != MAP_FAILED) gh[0] = 'X';
    char gseen = 0;
    int gp = pread(gf, &gseen, 1, 0) == 1;
    CHECK(
        "a growth past a live header region is refused and the header stays",
        gw && gg && gh != MAP_FAILED && gm2 == MAP_FAILED && gerr == ENODEV &&
            gp && gseen == 'X'
    );
    if (gm2 != MAP_FAILED) munmap(gm2, total);
    if (gh != MAP_FAILED) munmap(gh, pg);
    close(gf);
    unlink("/tmp/ramfs-gro");

    // a file that is one block, its first page mapped here: another process
    // maps the whole file over the same region, which then reaches over the
    // block
    int jf = open("/tmp/ramfs-j", O_CREAT | O_RDWR | O_TRUNC, 0640);
    int jt = ftruncate(jf, total) == 0;
    char* jh = mmap(0, pg, PROT_READ | PROT_WRITE, MAP_SHARED, jf, 0);
    int jw = jt && jh != MAP_FAILED && put(jf, pg, 100, 'Y');
    if (jw) jh[0] = 'X';
    char jlen[16];
    snprintf(jlen, sizeof jlen, "%zu", total);
    CHECK(
        "another process maps the whole file over the first page's region",
        jw && other("/bin/ramfs-map", "/tmp/ramfs-j", jlen, NULL) == 0
    );
    // the region now reaches over the block: the pages after the first stay
    // where they are when a longer range wants them gathered, and a mapping
    // inside the region shares it and sees the other process's write
    int ug =
        jw && put(jf, pg, 210, 'k') && ftruncate(jf, (off_t) pg * 300) == 0;
    errno = 0;
    char* ux = mmap(
        0, (size_t) pg * 100, PROT_READ | PROT_WRITE, MAP_SHARED, jf,
        (off_t) pg * 200
    );
    int uerr = errno;
    char* um = mmap(
        0, (size_t) pg * 24, PROT_READ | PROT_WRITE, MAP_SHARED, jf,
        (off_t) pg * 200
    );
    int uok = ug && ux == MAP_FAILED && uerr == ENODEV && um != MAP_FAILED &&
              um == jh + (size_t) pg * 200 && holds(um, pg, 10, 'k');
    char useen = 0;
    if (uok) {
        um[(size_t) pg * 10] = 'Z';
        uok = pread(jf, &useen, 1, (off_t) pg * 210) == 1 && useen == 'Z';
    }
    CHECK("a gather over pages that the region covers is refused", uok);
    char* jm = mmap(
        0, (size_t) pg * 4, PROT_READ | PROT_WRITE, MAP_SHARED, jf,
        (off_t) pg * 150
    );
    CHECK(
        "a mapping inside the region sees the other process's write",
        jm != MAP_FAILED && jm == jh + (size_t) pg * 150 && jm[0] == 'W'
    );
    // the mappings of one region unmap in any order, and the file maps again
    int jun = jh != MAP_FAILED && um != MAP_FAILED && jm != MAP_FAILED &&
              munmap(um, (size_t) pg * 24) == 0 && munmap(jh, pg) == 0 &&
              munmap(jm, (size_t) pg * 4) == 0;
    char* jr = mmap(0, total, PROT_READ | PROT_WRITE, MAP_SHARED, jf, 0);
    jun = jun && jr != MAP_FAILED && jr[0] == 'X' &&
          jr[(size_t) pg * 100] == 'Y' && munmap(jr, total) == 0;
    CHECK("the mappings of the region unmap in any order", jun);
    close(jf);
    unlink("/tmp/ramfs-j");

    // a read-only private map overlays the same pages: a longer one from the
    // same start joins the first (a write before the first map would leave
    // page 0 alone, and the longer map would then copy the file instead)
    int pf = open("/tmp/ramfs-p", O_CREAT | O_RDWR | O_TRUNC, 0640);
    int pt = ftruncate(pf, total) == 0;
    char* ph = mmap(0, pg, PROT_READ, MAP_PRIVATE, pf, 0);
    pt = pt && ph != MAP_FAILED && put(pf, pg, 0, 'p');
    char* pw = mmap(0, total, PROT_READ, MAP_PRIVATE, pf, 0);
    int pj = pt && pw == ph && holds(pw, pg, 0, 'p');
    CHECK(
        "a longer read-only private map from the same start joins the first",
        pj && munmap(ph, pg) == 0 && munmap(pw, total) == 0
    );
    close(pf);
    unlink("/tmp/ramfs-p");

    // a process that maps a range it already maps shares its VMA: the range
    // unmaps as often as it was mapped, /proc/self/maps lists it once, and the
    // file lets go of its pages afterwards (a truncate from zero is refused
    // while a VMA that was never released holds them)
    int df = open("/tmp/ramfs-dup", O_CREAT | O_RDWR | O_TRUNC, 0640);
    size_t dl = (size_t) pg * 16;
    int dt = ftruncate(df, dl) == 0;
    char* d1 = mmap(0, dl, PROT_READ | PROT_WRITE, MAP_SHARED, df, 0);
    char* d2 = mmap(0, dl, PROT_READ | PROT_WRITE, MAP_SHARED, df, 0);
    int dok = dt && d1 != MAP_FAILED && d2 == d1;
    if (dok) d1[0] = 'd';
    unsigned long dend = 0;
    int dlist = dok && d2[0] == 'd' &&
                listed((unsigned long) d1, (unsigned long) d1 + 1, &dend) &&
                dend == (unsigned long) d1 + dl;
    int dun = dok && munmap(d2, dl) == 0 && munmap(d1, dl) == 0;
    CHECK("a range mapped twice in one process unmaps twice", dun);
    CHECK(
        "a range mapped twice is listed once and is gone after both unmaps",
        dlist && !listed((unsigned long) d1, (unsigned long) d1 + 1, NULL)
    );
    CHECK(
        "the file's pages are free to truncate after both unmaps",
        dun && ftruncate(df, 0) == 0
    );

    // journald's two windows: the first page, then the whole file from the same
    // start; the second map grows the VMA over it, and the two unmap in either
    // order
    int gone = 1;
    int wide = 1;
    for (int order = 0; order < 2; order++) {
        int ef = ftruncate(df, dl) == 0;
        char* eh = mmap(0, pg, PROT_READ | PROT_WRITE, MAP_SHARED, df, 0);
        int ew = ef && eh != MAP_FAILED && put(df, pg, 10, 'w');
        char* el = mmap(0, dl, PROT_READ | PROT_WRITE, MAP_SHARED, df, 0);
        unsigned long eend = 0;
        int es = ew && el == eh && holds(el, pg, 10, 'w');
        if (es) eh[1] = 'Q';
        wide &= es && el[1] == 'Q' &&
                listed((unsigned long) el, (unsigned long) el + 1, &eend) &&
                eend == (unsigned long) el + dl;
        gone &= es && (order ? munmap(eh, pg) == 0 && munmap(el, dl) == 0
                             : munmap(el, dl) == 0 && munmap(eh, pg) == 0);
        gone &= ftruncate(df, 0) == 0;
    }
    // the journal's own order: reserve the size without growing, write the
    // header, map its page, grow the file, map the whole file from the same
    // start
    int sf = open("/tmp/ramfs-seq", O_CREAT | O_RDWR | O_TRUNC, 0640);
    struct stat sst;
    int sr = fallocate(sf, FALLOC_FL_KEEP_SIZE, 0, total) == 0 &&
             !fstat(sf, &sst) && sst.st_size == 0 && put(sf, pg, 0, 'h');
    char* sh = sr ? mmap(0, pg, PROT_READ | PROT_WRITE, MAP_SHARED, sf, 0)
                  : MAP_FAILED;
    int sg = sh != MAP_FAILED && posix_fallocate(sf, 64, total - 64) == 0;
    char* sl = sg ? mmap(0, total, PROT_READ | PROT_WRITE, MAP_SHARED, sf, 0)
                  : MAP_FAILED;
    CHECK(
        "a reserved file takes the journal's order of header map, growth and "
        "whole map",
        sl == sh && sl != MAP_FAILED && holds(sl, pg, 0, 'h') &&
            holds(sl, pg, 223, 0) && munmap(sl, total) == 0 &&
            munmap(sh, pg) == 0
    );
    close(sf);
    unlink("/tmp/ramfs-seq");

    CHECK("a longer map from the same start grows the first mapping", wide);
    CHECK(
        "the two mappings unmap in either order and let go of the file", gone
    );

    // a length that no mapping has, a map that starts inside the range, and a
    // map with other access are all refused, and the mappings stay as they were
    int rt = ftruncate(df, dl) == 0;
    char* q1 = mmap(0, dl, PROT_READ | PROT_WRITE, MAP_SHARED, df, 0);
    char* q2 = mmap(0, pg, PROT_READ | PROT_WRITE, MAP_SHARED, df, 0);
    int rok = rt && q1 != MAP_FAILED && q2 == q1;
    errno = 0;
    int wrong = rok ? munmap(q1, (size_t) pg * 2) : 0;
    int werr = errno;
    CHECK(
        "unmapping a length that no mapping has is refused",
        rok && wrong == -1 && werr == EINVAL &&
            listed((unsigned long) q1, (unsigned long) q1 + 1, NULL)
    );
    errno = 0;
    char* r3 = mmap(
        0, (size_t) pg * 4, PROT_READ | PROT_WRITE, MAP_SHARED, df,
        (off_t) pg * 4
    );
    int ierr = errno;
    CHECK(
        "a map that starts inside a mapped range is refused",
        rok && r3 == MAP_FAILED && ierr == EBUSY
    );
    errno = 0;
    char* r4 = mmap(0, dl, PROT_READ, MAP_SHARED, df, 0);
    int aerr = errno;
    CHECK(
        "a map with other access over a mapped range is refused",
        rok && r4 == MAP_FAILED && aerr == EBUSY
    );
    int rgone = rok && munmap(q2, pg) == 0 && munmap(q1, dl) == 0 &&
                ftruncate(df, 0) == 0;
    CHECK("the mappings survive the refusals and unmap", rgone);

    // a process that exits holding a range twice releases the file the same
    // way
    char dlen[16];
    snprintf(dlen, sizeof dlen, "%zu", dl);
    int xt = ftruncate(df, dl) == 0;
    CHECK(
        "a process that exits holding a range twice lets go of the file",
        xt && other("/bin/ramfs-map", "/tmp/ramfs-dup", dlen, "dup") == 0 &&
            ftruncate(df, 0) == 0
    );
    close(df);
    unlink("/tmp/ramfs-dup");

    // a file written a page at a time (its pages apart) maps private and
    // read-only on one block without a copy, as a program's binary does at
    // exec; a private map that can write is still a copy and leaves the file
    // alone
    int vx = open("/tmp/ramfs-vx", O_CREAT | O_RDWR | O_TRUNC, 0644);
    int vy = open("/tmp/ramfs-vy", O_CREAT | O_RDWR | O_TRUNC, 0644);
    size_t vl = (size_t) pg * 64;
    int vapart = fill_apart(vx, vy, pg, 0, 64);
    int vro = open("/tmp/ramfs-vx", O_RDONLY);
    long vcopy = meminfo_kb("MmapCopy");
    char* vm = mmap(0, vl, PROT_READ | PROT_EXEC, MAP_PRIVATE, vro, 0);
    long vgrew = meminfo_kb("MmapCopy") - vcopy;
    int vsame = vapart && vm != MAP_FAILED;
    for (int i = 0; vsame && i < 64; i++)
        vsame = holds(vm, pg, i, 'a' + i % 26);
    CHECK(
        "a private read-only map of a file written a page at a time is not a "
        "copy",
        vsame && vgrew == 0
    );
    vcopy = meminfo_kb("MmapCopy");
    char* vw = mmap(0, vl, PROT_READ | PROT_WRITE, MAP_PRIVATE, vro, 0);
    int vok = vw != MAP_FAILED && vw[0] == 'a';
    if (vok) vw[0] = 'Z';
    char vback = 0;
    CHECK(
        "a private map that can write is a copy and leaves the file alone",
        vok && meminfo_kb("MmapCopy") - vcopy >= (long) vl / 1024 &&
            pread(vx, &vback, 1, 0) == 1 && vback == 'a'
    );
    if (vw != MAP_FAILED) munmap(vw, vl);
    if (vm != MAP_FAILED) munmap(vm, vl);
    close(vro);
    close(vx);
    close(vy);
    unlink("/tmp/ramfs-vx");
    unlink("/tmp/ramfs-vy");

    // the journal's sequence repeated: free memory and the region list end up
    // where they were once the first rounds have warmed the slabs
    int rounds_ok = 1;
    long free0 = 0, regions0 = 0, slab0 = 0;
    for (int r = 0; r < LEAK_WARMUP + LEAK_ROUNDS; r++) {
        if (r == LEAK_WARMUP) {
            free0 = free_pages();
            regions0 = region_lines();
            slab0 = meminfo_kb("Slab");
        }
        rounds_ok &= leak_round(r, pg, total);
    }
    long fell = free0 - free_pages();
    long grew = region_lines() - regions0;
    long slab = (meminfo_kb("Slab") - slab0) * 1024 / pg;
    printf(
        "SAMPLE rounds %d memfree fell %ld pages (slab grew %ld), regions grew "
        "%ld\n",
        LEAK_ROUNDS, fell, slab, grew
    );
    CHECK(
        "repeating the journal's sequence leaves free memory and the region "
        "list where they were",
        rounds_ok && fell - slab <= LEAK_SLACK && grew == 0
    );
    return 0;
}
