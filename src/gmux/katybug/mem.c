#include <errno.h>
#include <stdlib.h>
#include <string.h>
#include <sys/mman.h>
#include <sys/stat.h>
#include <unistd.h>

#include "kb.h"

#define PAGE 4096ull

/* a mapping's host memory is one block per piece: the part of it inside one
 * aligned (1 << bits)-byte range of the guest address space, allocated (zeroed)
 * on first touch, so no allocation is larger than a piece */

/* blocks of this size and over come from mmap: malloc pads a 64 KiB request
 * to 17 pages, and a machine without an MMU needs a contiguous power of two
 * for that (order 5), where 16 pages need order 4 and leave nothing over */
#define MAP_MIN (16ull << 10)

/* KATYBUG_PIECE_SKEW=base[,step] (off when unset): mmap block k starts at a
 * multiple of 16 in [16, 4096) into a mapping a page longer, and the byte
 * before it holds the offset in 16s */
static int skew_on, skew_init;
static uint64_t skew_base, skew_step, skew_n;

static void skew_read(void) {
    if (skew_init) return;
    skew_init = 1;
    const char* e = getenv("KATYBUG_PIECE_SKEW");
    if (!e) return;
    char* end;
    skew_base = strtoull(e, &end, 0);
    if (*end == ',') skew_step = strtoull(end + 1, NULL, 0);
    skew_on = 1;
}

static uint8_t* block_new(uint64_t n) {
    if (n < MAP_MIN) return calloc(1, n);
    skew_read();
    void* p = mmap(
        NULL, skew_on ? n + PAGE : n, PROT_READ | PROT_WRITE,
        MAP_PRIVATE | MAP_ANON, -1, 0
    );
    if (p == MAP_FAILED) return NULL;
    if (!skew_on) return p;
    uint64_t off = 16 + (((skew_base + skew_n++ * skew_step) % 4080) & ~15ull);
    uint8_t* q = (uint8_t*) p + off;
    q[-1] = (uint8_t) (off / 16);
    return q;
}

static uint8_t* plain(uint8_t* p) {
    return (uint8_t*) ((uintptr_t) p & ~(uintptr_t) 1);
}

static void block_free(uint8_t* p, uint64_t n) {
    if (!p) return;
    if (kb_shared(p)) {
        munmap(plain(p), n);
        return;
    }
    skew_read();
    if (n < MAP_MIN)
        free(p);
    else if (skew_on)
        munmap(p - p[-1] * 16, n + PAGE);
    else
        munmap(p, n);
}

/* p, n bytes, as a block of n2 bytes (both page multiples): the block, or NULL
 * with p untouched */
static uint8_t* block_resize(uint8_t* p, uint64_t n, uint64_t n2) {
    skew_read();
    if (n >= MAP_MIN && n2 >= MAP_MIN && n2 < n && !skew_on) {
        munmap(p + n2, n - n2);
        return p;
    }
    if (n < MAP_MIN && n2 < MAP_MIN && n2 < n) return realloc(p, n2);
    uint8_t* q = block_new(n2);
    if (!q) return NULL;
    memcpy(q, p, n < n2 ? n : n2);
    block_free(p, n);
    return q;
}

/* a mapping index per 4 KiB page, used only while that mapping holds the va */
static uint16_t hint[256];

/* the last piece an image's file could not fill (it ends before a page the
 * piece holds): an access in it is a SIGBUS, as a file mapping's is */
static uint64_t bus_lo, bus_hi;

/* the mapping holding va; mappings never overlap */
static struct kb_mapping* find(struct kb_cpu* cpu, uint64_t va) {
    uint16_t* h = &hint[(va >> 12) & 255];
    if (*h < cpu->nmaps && va >= cpu->maps[*h].start && va < cpu->maps[*h].end)
        return &cpu->maps[*h];
    for (int i = 0; i < cpu->nmaps; i++)
        if (va >= cpu->maps[i].start && va < cpu->maps[i].end) {
            *h = (uint16_t) i;
            return &cpu->maps[i];
        }
    return NULL;
}

static void changed(struct kb_cpu* cpu) {
    bus_lo = bus_hi = 0;
    cpu->mapgen++;
    KB_BUMP_AS(map);
#ifdef KB_AOT
    static uint32_t seen;
    if (cpu->codegen != seen) {
        seen = cpu->codegen;
        kb_aot_stale(cpu);
    }
#endif
}

/* what an access of acc (one of KB_R, KB_W, KB_X) may do to a mapping:
 * writable pages are readable (neither architecture has write-only), and an
 * execute-only page is readable on AArch64 (checked on an Apple core without
 * EPAN) but gives no data on x86-64, where Linux backs it with a protection key
 */
static int allowed(
    const struct kb_cpu* cpu, const struct kb_mapping* m, int acc
) {
    if (acc == KB_X) return m->prot & KB_X;
    if (acc == KB_W) return m->prot & KB_W;
    return (m->prot & (KB_R | KB_W)) ||
           ((m->prot & KB_X) && cpu->arch != KB_X86);
}

/** the si_code of a refused access at va */
int kb_fault_code(const struct kb_cpu* cpu, uint64_t va) {
    for (int i = 0; i < cpu->nmaps; i++) {
        const struct kb_mapping* m = &cpu->maps[i];
        if (va >= m->start && va < m->end)
            return m->prot == KB_X && cpu->arch == KB_X86 ? 4 : 2;
    }
    return 1;
}

/* blocks of decoded code that are still current after a write: each page some
 * block was decoded from has a bit per 16 bytes of it that was decoded and a
 * version that moves when one of those bytes is written. Open addressing, a
 * page's key is its number + 1 */
struct kb_cmark {
    uint64_t key, ver;
    uint64_t bits[4];
};

static struct kb_cmark* mark_find(const struct kb_cpu* cpu, uint64_t page) {
    if (!cpu->capmarks) return NULL;
    uint32_t mask = cpu->capmarks - 1;
    for (uint32_t i = (uint32_t) (page * 0x9e3779b97f4a7c15ull >> 32) & mask;;
         i = (i + 1) & mask) {
        struct kb_cmark* k = &cpu->marks[i];
        if (!k->key) return NULL;
        if (k->key == page + 1) return k;
    }
}

static struct kb_cmark* mark_add(struct kb_cpu* cpu, uint64_t page) {
    struct kb_cmark* k = mark_find(cpu, page);
    if (k) return k;
    if ((cpu->nmarks + 1) * 2 > cpu->capmarks) {
        uint32_t cap = cpu->capmarks ? cpu->capmarks * 2 : 64;
        struct kb_cmark* g = calloc(cap, sizeof *g);
        if (!g) return NULL;
        struct kb_cmark* old = cpu->marks;
        uint32_t oldcap = cpu->capmarks;
        cpu->marks = g, cpu->capmarks = cap;
        for (uint32_t i = 0; i < oldcap; i++)
            if (old[i].key) {
                uint32_t j =
                    (uint32_t) ((old[i].key - 1) * 0x9e3779b97f4a7c15ull >>
                                32) &
                    (cap - 1);
                while (g[j].key) j = (j + 1) & (cap - 1);
                g[j] = old[i];
            }
        free(old);
    }
    uint32_t mask = cpu->capmarks - 1;
    uint32_t i = (uint32_t) (page * 0x9e3779b97f4a7c15ull >> 32) & mask;
    while (cpu->marks[i].key) i = (i + 1) & mask;
    cpu->marks[i].key = page + 1;
    cpu->marks[i].ver = cpu->wver;
    cpu->nmarks++;
    return &cpu->marks[i];
}

/* 1 when a write to a mark moved a page's version (and the code generation) */
static int code_hit;

/* [va, va + len) of m is about to be written, and m is executable: the blocks
 * decoded from the bytes it covers go stale; 1 when some did. A lifted region
 * is never on a page that is writable and executable, so only a write the
 * kernel makes to a page that is not writable (kb_poke) can reach one */
static int marks_write(
    struct kb_cpu* cpu, const struct kb_mapping* m, uint64_t va, uint64_t len
) {
    if (!cpu->nmarks || !len) return 0;
    int any = 0;
    uint64_t last = va + len - 1;
    for (uint64_t p = va >> 12; p <= last >> 12; p++) {
        struct kb_cmark* k = mark_find(cpu, p);
        if (!k) continue;
        uint64_t a = p == va >> 12 ? (va & 4095) >> 4 : 0;
        uint64_t e = p == last >> 12 ? (last & 4095) >> 4 : 255;
        int hit = 0;
        for (uint64_t g = a; g <= e && !hit; g++)
            hit = k->bits[g >> 6] >> (g & 63) & 1;
        if (!hit) continue;
        k->ver = ++cpu->wver;
        cpu->codegen++;
        code_hit = 1;
        any = 1;
        KB_BUMP_AS(map);
#ifdef KB_AOT
        if (!(m->prot & KB_W)) kb_aot_stale(cpu);
#else
        (void) m;
#endif
    }
    return any;
}

/* a store cache for a page that is writable and executable: a cache that spans
 * the unmarked 16-byte units around va, inside its page, so a store through it
 * never reaches a byte some block came from. Marking more bytes of such a page
 * moves mapgen (kb_marks_add), which drops every cache like a mapping change.
 * p is the host bytes of the piece [plo, phi) that holds [va, va + len) */
static void wx_cache(
    struct kb_cpu* cpu, struct kb_ic* ic, uint8_t* p, uint64_t plo,
    uint64_t phi, uint64_t va, uint64_t len
) {
    uint64_t page = va >> 12, base = page << 12;
    if ((va + len - 1) >> 12 != page) return;
    uint64_t s = base, e = base + 4096;
    const struct kb_cmark* k = mark_find(cpu, page);
    if (k) {
        uint64_t g = (va - base) >> 4, h = (va + len - 1 - base) >> 4;
        while (g > 0 && !(k->bits[(g - 1) >> 6] >> ((g - 1) & 63) & 1)) g--;
        while (h < 255 && !(k->bits[(h + 1) >> 6] >> ((h + 1) & 63) & 1)) h++;
        s = base + g * 16, e = base + (h + 1) * 16;
    }
    if (s < plo) s = plo;
    if (e > phi) e = phi;
    *ic = (struct kb_ic){s, e - s, p + (s - plo), cpu->mapgen};
}

#ifdef KB_AOT
/** 1 when some page b's code was decoded from is writable and executable: a
 * lifted region is never attached to such a block (a store could change the
 * code the region holds, and the region would not see it) */
int kb_block_wx(struct kb_cpu* cpu, const struct kb_block* b) {
    for (int i = 0; i < b->nseg; i++) {
        if (b->seg[2 * i + 1] <= b->seg[2 * i]) continue;
        for (uint64_t a = b->seg[2 * i]; a < b->seg[2 * i + 1];) {
            const struct kb_mapping* m = find(cpu, a);
            if (!m) return 1;
            if ((m->prot & (KB_W | KB_X)) == (KB_W | KB_X)) return 1;
            a = m->end;
        }
    }
    return 0;
}
#endif

/** the pages b's code is on are marked, and b records their versions */
void kb_marks_add(struct kb_cpu* cpu, struct kb_block* b) {
    free(b->pv);
    b->pv = NULL;
    b->npv = 0;
    b->hardgen = cpu->hardgen;
    int cap = 0;
    for (int i = 0; i < b->nseg; i++)
        if (b->seg[2 * i + 1] > b->seg[2 * i])
            cap += (int) (((b->seg[2 * i + 1] - 1) >> 12) -
                          (b->seg[2 * i] >> 12) + 1);
    if (!cap) return;
    b->pv = malloc(sizeof *b->pv * 2 * (size_t) cap);
    if (!b->pv) return;
    int fresh = 0;
    for (int i = 0; i < b->nseg; i++) {
        uint64_t lo = b->seg[2 * i], hi = b->seg[2 * i + 1];
        if (hi <= lo) continue;
        for (uint64_t p = lo >> 12; p <= (hi - 1) >> 12; p++) {
            struct kb_cmark* k = mark_add(cpu, p);
            if (!k) continue;
            uint64_t a = p == lo >> 12 ? (lo & 4095) >> 4 : 0;
            uint64_t e = p == (hi - 1) >> 12 ? ((hi - 1) & 4095) >> 4 : 255;
            int add = 0;
            for (uint64_t g = a; g <= e; g++) {
                add |= !(k->bits[g >> 6] >> (g & 63) & 1);
                k->bits[g >> 6] |= 1ull << (g & 63);
            }
            if (add) {
                const struct kb_mapping* m = find(cpu, p << 12);
                fresh |= m && (m->prot & (KB_W | KB_X)) == (KB_W | KB_X);
            }
            int seen = 0;
            for (int j = 0; j < b->npv && !seen; j++) seen = b->pv[2 * j] == p;
            if (seen) continue;
            b->pv[2 * b->npv] = p;
            b->pv[2 * b->npv + 1] = k->ver;
            b->npv++;
        }
    }
    if (fresh) cpu->mapgen++, KB_BUMP_AS(map);
}

/** 1 when no page b's code is on was written since b was checked, and b is
 * then checked again as of now; a block of an older hardgen is never current */
int kb_marks_current(struct kb_cpu* cpu, struct kb_block* b) {
    if (b->npv < 0 || b->hardgen != cpu->hardgen) return 0;
    for (int i = 0; i < b->npv; i++) {
        const struct kb_cmark* k = mark_find(cpu, b->pv[2 * i]);
        if (!k || k->ver != b->pv[2 * i + 1]) return 0;
    }
    b->codegen = cpu->codegen;
    return 1;
}

/** how many pieces of 1 << bits bytes [s, e) touches */
uint64_t kb_pieces(uint64_t s, uint64_t e, int bits) {
    return ((e - 1) >> bits) - (s >> bits) + 1;
}

/* piece i of m covers [*lo, *hi) */
static void bounds(
    const struct kb_mapping* m, uint64_t i, uint64_t* lo, uint64_t* hi
) {
    uint64_t g = ((m->start >> m->bits) + i) << m->bits;
    *lo = g > m->start ? g : m->start;
    *hi = g + (1ull << m->bits) < m->end ? g + (1ull << m->bits) : m->end;
}

/** the address of piece k of m's first byte (m's start for the first) */
uint64_t kb_piece_va(const struct kb_mapping* m, uint64_t k) {
    uint64_t lo, hi;
    bounds(m, k, &lo, &hi);
    return lo;
}

/* n bytes at va of what an image's file puts there, into dst (zeroed): the
 * file's bytes inside each segment, nothing elsewhere. -1 when the file ends
 * before a page the range needs (the page holding its last byte is read as far
 * as it goes and zero after, as a file mapping does) */
static int image_read(
    int fd, const struct kb_seg* seg, int nseg, uint8_t* dst, uint64_t va,
    uint64_t n
) {
    for (int i = 0; i < nseg; i++) {
        uint64_t a = va > seg[i].va ? va : seg[i].va;
        uint64_t e = seg[i].va + seg[i].len;
        if (va + n < e) e = va + n;
        if (a >= e) continue;
        uint64_t off = seg[i].off + (a - seg[i].va), got = 0;
        while (got < e - a) {
            ssize_t r = pread(
                fd, dst + (a - va) + got, (size_t) (e - a - got),
                (off_t) (off + got)
            );
            if (r < 0 && errno == EINTR) continue;
            if (r <= 0) break;
            got += (uint64_t) r;
        }
        if (got == e - a) continue;
        struct stat st;
        if (fstat(fd, &st) || (uint64_t) st.st_size > off + got)
            return -1; /* a read error, or a short read before the end */
        if (off + (e - a) > ((uint64_t) st.st_size + PAGE - 1) / PAGE * PAGE)
            return -1;
    }
    return 0;
}

static uint64_t shared_made, shared_copied;

/* [lo, hi) of an image as a read-only file mapping, so processes running one
 * binary share its pages; the piece must sit wholly inside one read-only
 * segment. NULL when it cannot (small, bss, writable, file shorter now, or the
 * host will not map it) and the piece is then filled as before */
static uint8_t* share_new(
    int fd, const struct kb_seg* seg, int nseg, uint64_t lo, uint64_t hi
) {
    skew_read();
    if (skew_on || hi - lo < MAP_MIN) return NULL;
    for (int i = 0; i < nseg; i++) {
        uint64_t va = seg[i].va;
        if (!seg[i].ro || lo < va || hi > va + seg[i].len) continue;
        uint64_t off = seg[i].off + (lo - va);
        struct stat st;
        if (fstat(fd, &st) || off + (hi - lo) > (uint64_t) st.st_size)
            return NULL;
        void* p = mmap(NULL, hi - lo, PROT_READ, MAP_PRIVATE, fd, (off_t) off);
        return p == MAP_FAILED ? NULL : p;
    }
    return NULL;
}

/* shared blocks a write replaced stay mapped until the syscall ends (kb_flush),
 * as it may hold a pointer into one */
static struct {
    uint8_t* p;
    uint64_t n;
} dead[16];
static int ndead;

static void bury(void) {
    while (ndead) {
        ndead--;
        munmap(dead[ndead].p, dead[ndead].n);
    }
}

/* piece i of m, shared, as a private copy; NULL when out of memory */
static uint8_t* unshare(struct kb_cpu* cpu, struct kb_mapping* m, uint64_t i) {
    uint64_t lo, hi;
    bounds(m, i, &lo, &hi);
    uint8_t* s = plain(m->pieces[i]);
    uint8_t* p = block_new(hi - lo);
    if (!p) return NULL;
    memcpy(p, s, hi - lo);
    m->pieces[i] = p;
    if (ndead == (int) (sizeof dead / sizeof dead[0])) {
        /* a 17th copy before a flush unmaps the oldest at once */
        munmap(dead[0].p, dead[0].n);
        memmove(dead, dead + 1, sizeof dead - sizeof dead[0]);
        ndead--;
    }
    dead[ndead].p = s, dead[ndead++].n = hi - lo;
    shared_copied++;
    changed(cpu);
    return p;
}

/* the descriptor and segments m's pieces are read from; 0 when it has none */
static int source(
    const struct kb_cpu* cpu, const struct kb_mapping* m, int* fd,
    const struct kb_seg** seg, int* n
) {
    if (!m->image) return 0;
    if (m->image <= KB_IMAGES) {
        const struct kb_image* im = &cpu->images[m->image - 1];
        *fd = im->fd, *seg = im->seg, *n = im->nseg;
    }
    else {
        const struct kb_file* f = &cpu->files[m->image - KB_IMAGES - 1];
        *fd = f->fd, *seg = &f->seg, *n = 1;
    }
    return 1;
}

/* the piece of m holding va, made on first touch (read from the image or file
 * when m has one: NULL when the file cannot give it). w: the caller may write
 * it, so a shared piece is copied; otherwise a read-only piece of a file is
 * the file's own pages */
__attribute__((noinline)) static uint8_t* piece_slow(
    struct kb_cpu* cpu, struct kb_mapping* m, uint64_t va, int w
) {
    uint64_t i = (va >> m->bits) - (m->start >> m->bits), lo, hi;
    bounds(m, i, &lo, &hi);
    uint8_t* p = m->pieces[i];
    if (p) return w ? unshare(cpu, m, i) : plain(p);
    int fd = -1, n = 0;
    const struct kb_seg* seg = NULL;
    int from = source(cpu, m, &fd, &seg, &n);
    if (KB_SHARE && !w && from) {
        p = share_new(fd, seg, n, lo, hi);
        if (p) {
            m->pieces[i] = (uint8_t*) ((uintptr_t) p | 1);
            cpu->image_filled++, shared_made++;
            return p;
        }
    }
    p = block_new(hi - lo);
    if (p && from) {
        if (image_read(fd, seg, n, p, lo, hi - lo)) {
            block_free(p, hi - lo);
            bus_lo = lo, bus_hi = hi;
            return NULL;
        }
        cpu->image_filled++;
    }
    return m->pieces[i] = p;
}

/* a private piece that is there takes no call, so callers need no frame */
static inline uint8_t* piece_at(
    struct kb_cpu* cpu, struct kb_mapping* m, uint64_t va, int w
) {
    uint8_t* p = m->pieces[(va >> m->bits) - (m->start >> m->bits)];
    if (p && !kb_shared(p)) return p;
    return piece_slow(cpu, m, va, w);
}

static uint8_t* piece(
    struct kb_cpu* cpu, struct kb_mapping* m, uint64_t va, uint64_t* lo,
    uint64_t* hi, int w
) {
    bounds(m, (va >> m->bits) - (m->start >> m->bits), lo, hi);
    return piece_at(cpu, m, va, w);
}

/** the block of the piece of m holding va, for writing: made on first touch
 * (read from the image file when m has one: NULL when the file cannot give it);
 * *lo is the address of its first byte and *hi where it ends */
uint8_t* kb_piece(
    struct kb_cpu* cpu, struct kb_mapping* m, uint64_t va, uint64_t* lo,
    uint64_t* hi
) {
    return piece(cpu, m, va, lo, hi, 1);
}

/** kb_piece for reading: may be the image file's own pages */
const uint8_t* kb_piece_r(
    struct kb_cpu* cpu, struct kb_mapping* m, uint64_t va, uint64_t* lo,
    uint64_t* hi
) {
    return piece(cpu, m, va, lo, hi, 0);
}

/** piece k of m, as a fork's child has it from the parent: the image file's
 * pages when that is what the parent had (a copy of the file's bytes when the
 * host cannot map them); 0, or -1 when out of memory or the file is short */
int kb_adopt(struct kb_cpu* cpu, struct kb_mapping* m, uint64_t k) {
    uint64_t lo, hi, filled = cpu->image_filled; /* the parent counted it */
    uint8_t* p = piece(cpu, m, kb_piece_va(m, k), &lo, &hi, 0);
    cpu->image_filled = filled;
    return p ? 0 : -1;
}

/** makes m, just made for a private file mapping of fd at off, read its pieces
 * from the file when the guest first touches them (and share the read-only
 * ones, as an image's); 1 when it will, 0 when it cannot (not a regular file,
 * the file or the table is full of entries, katybug has no descriptor number
 * to keep) and the caller reads the file now */
int kb_file_map(
    struct kb_cpu* cpu, struct kb_mapping* m, int fd, uint64_t off, int prot
) {
    struct stat st;
    char b;
#ifdef KB_IDENTITY
    return 0; /* identity pieces are never filled from the file */
#endif
    if (cpu->nfiles == KB_FILES || fstat(fd, &st) || !S_ISREG(st.st_mode) ||
        !st.st_size || pread(fd, &b, 1, (off_t) off) < 0)
        return 0;
    struct kb_file f = {
        -1,
        (uint64_t) st.st_dev,
        (uint64_t) st.st_ino,
        {m->start, off, m->end - m->start, !(prot & 2)}
    };
    for (int i = 0; i < cpu->nfiles && f.fd < 0; i++)
        if (cpu->files[i].dev == f.dev && cpu->files[i].ino == f.ino)
            f.fd = cpu->files[i].fd;
    if (f.fd < 0 && (f.fd = kb_keep_fd(fd)) < 0) return 0;
    cpu->files[cpu->nfiles] = f;
    m->image = (uint8_t) (KB_IMAGES + ++cpu->nfiles);
    cpu->image_total += kb_pieces(m->start, m->end, m->bits);
    return 1;
}

/** whether va is in the piece an image's file last failed to fill */
int kb_bus(uint64_t va) {
    return va >= bus_lo && va < bus_hi;
}

/** kb_piece without the image: a zeroed block, for a piece whose bytes come
 * from somewhere else (a fork's stream) */
uint8_t* kb_piece_blank(
    struct kb_mapping* m, uint64_t va, uint64_t* lo, uint64_t* hi
) {
    uint64_t i = (va >> m->bits) - (m->start >> m->bits);
    bounds(m, i, lo, hi);
    if (!m->pieces[i]) m->pieces[i] = block_new(*hi - *lo);
    return m->pieces[i];
}

/** the ELF header an image mapping starts with, from the file's copy, while
 * the mapping has not made its first piece; 0 when there is none */
int kb_image_header(
    const struct kb_cpu* cpu, const struct kb_mapping* m, uint8_t out[64]
) {
    if (!m->image || m->image > KB_IMAGES) return 0;
    const struct kb_image* im = &cpu->images[m->image - 1];
    if (!im->hdr_ok || im->start != m->start) return 0;
    memcpy(out, im->hdr, 64);
    return 1;
}

/** what the image mappings hold now, and the guest memory in all */
void kb_image_report(const struct kb_cpu* cpu) {
    uint64_t held = 0, pieces = 0, pages = 0, kept = 0;
    for (int i = 0; i < cpu->nmaps; i++) {
        const struct kb_mapping* m = &cpu->maps[i];
        for (uint64_t k = 0, n = kb_pieces(m->start, m->end, m->bits); k < n;
             k++) {
            if (!m->pieces[k]) continue;
            uint64_t lo, hi;
            bounds(m, k, &lo, &hi);
            pieces++, pages += (hi - lo) / PAGE;
            if (kb_shared(m->pieces[k])) kept += (hi - lo) / PAGE;
            if (m->image) held++;
        }
    }
    fprintf(
        kb_log,
        "katybug: image pieces %llu filled of %llu, %llu held; guest memory "
        "%llu pages (%llu shared) in %llu pieces; shared %llu, copied %llu\n",
        (unsigned long long) cpu->image_filled,
        (unsigned long long) cpu->image_total, (unsigned long long) held,
        (unsigned long long) pages, (unsigned long long) kept,
        (unsigned long long) pieces, (unsigned long long) shared_made,
        (unsigned long long) shared_copied
    );
}

/* an access's rights are KB_R, KB_W or KB_X; RAW skips the check of them (the
 * mapping must still give something), KEEP keeps an inline cache for a write to
 * a page that is executable too */
#define RAW 8
#define KEEP 16
/* a write window is refused on a page that is executable too */
#define NOWX 32

/* kb_host for an access of acc, and when ic is given, ic keeps the piece (for a
 * write to a page that is executable too, the unmarked bytes around va in its
 * page: wx_cache); *cross is set when the range starts in an accessible mapping
 * but runs past its piece (or its end, into the next mapping, which kb_read and
 * kb_write check) */
static uint8_t* translate(
    struct kb_cpu* cpu, struct kb_ic* ic, uint64_t va, uint64_t len, int* cross,
    int acc
) {
    struct kb_mapping* m = find(cpu, va);
    int a = acc & 7;
    if (!m || va + len < va || ((acc & RAW) ? !m->prot : !allowed(cpu, m, a)))
        return NULL;
    if ((acc & NOWX) && a == KB_W && (m->prot & KB_X)) return NULL;
    uint64_t lo, hi;
    bounds(m, (va >> m->bits) - (m->start >> m->bits), &lo, &hi);
    uint8_t* p = piece_at(cpu, m, va, a == KB_W);
    if (!p) return NULL;
    if (va + len > hi) {
        if (cross) *cross = 1;
        return NULL;
    }
    int wx = a == KB_W && (m->prot & KB_X);
    int hit = wx && marks_write(cpu, m, va, len);
    if (ic && (!wx || (acc & KEEP)))
        *ic = (struct kb_ic){lo, hi - lo, p, cpu->mapgen};
    else if (ic && !hit)
        wx_cache(cpu, ic, p, lo, hi, va, len);
    return p + (va - lo);
}

#ifdef KB_IDENTITY
    #include <stdio.h>

    #ifndef MAP_FIXED_NOREPLACE
        #define MAP_FIXED_NOREPLACE 0x100000
    #endif

    #ifdef KB_WINDOW
        #ifndef KB_WINDOW_MMAP
            #define KB_WINDOW_MMAP (8ull << 20)
        #endif
        #define IDENT_AT(a) (kb_window + (a))
uint8_t kb_window[KB_WINDOW]
    __attribute__((aligned(4096), visibility("hidden")));
static uint64_t win_peak[3];

/* guest address a is kb_window + a */
static int ident_map(uint64_t s, uint64_t len) {
    if (s + len < s || s + len > KB_WINDOW) {
        fprintf(
            stderr, "katybug: window: cannot map %llx + %llx\n",
            (unsigned long long) s, (unsigned long long) len
        );
        return -1;
    }
    int k = s + len == KB_WINDOW ? 2 : s >= KB_WINDOW_MMAP;
    if (s + len > win_peak[k]) win_peak[k] = s + len;
    memset(kb_window + s, 0, len);
    return 0;
}

static void ident_unmap(uint64_t s, uint64_t len) {
    (void) s, (void) len;
}

__attribute__((destructor)) static void win_report(void) {
    if (getenv("KATYBUG_WINDOW_REPORT"))
        fprintf(
            stderr, "katybug: window peak: brk %llx, mmap %llx, stack %llx\n",
            (unsigned long long) win_peak[0], (unsigned long long) win_peak[1],
            (unsigned long long) win_peak[2]
        );
}
    #else
        #define IDENT_AT(a) ((uint8_t*) (uintptr_t) (a))

static void ident_unmap(uint64_t s, uint64_t len) {
    munmap((void*) s, len);
}

/* a mapping lives at its guest address in the host */
static int ident_map(uint64_t s, uint64_t len) {
    void* p = mmap(
        (void*) s, len, PROT_READ | PROT_WRITE,
        MAP_PRIVATE | MAP_ANON | MAP_FIXED_NOREPLACE | MAP_NORESERVE, -1, 0
    );
    if (p != MAP_FAILED && (uint64_t) p == s) return 0;
    if (p != MAP_FAILED) munmap(p, len);
    fprintf(
        stderr, "katybug: identity: cannot map %llx + %llx\n",
        (unsigned long long) s, (unsigned long long) len
    );
    return -1;
}
    #endif

/* pieces [i0, i1) of the mapping at s point at their own guest addresses */
static void ident_fill(
    uint8_t** pieces, uint64_t s, int bits, uint64_t i0, uint64_t i1
) {
    for (uint64_t i = i0; i < i1; i++) {
        uint64_t g = ((s >> bits) + i) << bits;
        pieces[i] = IDENT_AT(g > s ? g : s);
    }
}
#endif

/* a mapping across a becomes two at a; the piece across it is copied into two
 */
static int split(struct kb_cpu* cpu, uint64_t a) {
    struct kb_mapping* m = find(cpu, a);
    if (!m || m->start == a) return 0;
    if (cpu->nmaps == (int) (sizeof cpu->maps / sizeof cpu->maps[0])) return -1;
    uint64_t i = (a >> m->bits) - (m->start >> m->bits);
    uint64_t n = kb_pieces(a, m->end, m->bits);
    int mid = (a & ((1ull << m->bits) - 1)) != 0; /* a falls inside a piece */
    uint8_t** up = calloc((size_t) n, sizeof *up);
    if (!up) return -1;
    uint64_t lo, hi;
    bounds(m, i, &lo, &hi);
#ifdef KB_IDENTITY
    if (mid) up[0] = m->pieces[i] + (a - lo);
#else
    if (mid && m->pieces[i]) {
        up[0] = block_new(hi - a);
        if (!up[0]) {
            free(up);
            return -1;
        }
        uint8_t* old = m->pieces[i];
        memcpy(up[0], plain(old) + (a - lo), hi - a);
        uint8_t* low = kb_shared(old) ? block_new(a - lo)
                                      : block_resize(old, hi - lo, a - lo);
        if (!low) {
            block_free(up[0], hi - a);
            free(up);
            return -1;
        }
        if (kb_shared(old)) {
            memcpy(low, plain(old), a - lo);
            block_free(old, hi - lo);
            shared_copied++;
        }
        m->pieces[i] = low;
    }
#endif
    for (uint64_t k = mid; k < n; k++) up[k] = m->pieces[i + k];
    uint8_t** keep = realloc(
        m->pieces, (size_t) kb_pieces(m->start, a, m->bits) * sizeof *keep
    );
    cpu->maps[cpu->nmaps++] =
        (struct kb_mapping){a, m->end, up, m->prot, m->image, m->bits};
    m->end = a;
    if (keep) m->pieces = keep;
    changed(cpu);
    return 0;
}

static void release(struct kb_mapping* m) {
#ifdef KB_IDENTITY
    ident_unmap(m->start, m->end - m->start);
    free(m->pieces);
    return;
#endif
    uint64_t n = kb_pieces(m->start, m->end, m->bits);
    for (uint64_t i = 0; i < n; i++) {
        uint64_t lo, hi;
        bounds(m, i, &lo, &hi);
        block_free(m->pieces[i], hi - lo);
    }
    free(m->pieces);
}

/** the host bytes behind [va, va + len) to write, or NULL when they are not
 * inside one piece of one accessible mapping (kb_buf and kb_read cross pieces)
 */
uint8_t* kb_host(struct kb_cpu* cpu, uint64_t va, uint64_t len) {
    return translate(cpu, NULL, va, len, NULL, KB_W);
}

/** kb_host for bytes that are only read */
const uint8_t* kb_host_r(struct kb_cpu* cpu, uint64_t va, uint64_t len) {
    return translate(cpu, NULL, va, len, NULL, KB_R);
}

/** kb_host for bytes an instruction fetch reads */
const uint8_t* kb_host_x(struct kb_cpu* cpu, uint64_t va, uint64_t len) {
    return translate(cpu, NULL, va, len, NULL, KB_X);
}

/* *len is the most bytes a write of acc KB_W goes on to touch; it comes back as
 * how many follow va in its piece */
static uint8_t* span(struct kb_cpu* cpu, uint64_t va, uint64_t* len, int acc) {
    struct kb_mapping* m = find(cpu, va);
    int a = acc & 7;
    if (!m || ((acc & RAW) ? !m->prot : !allowed(cpu, m, a))) return NULL;
    uint64_t lo, hi;
    bounds(m, (va >> m->bits) - (m->start >> m->bits), &lo, &hi);
    uint8_t* p = piece_at(cpu, m, va, a == KB_W);
    if (!p) return NULL;
    if (a == KB_W && (m->prot & KB_X))
        marks_write(cpu, m, va, *len < hi - va ? *len : hi - va);
    *len = hi - va;
    return p + (va - lo);
}

/** the host bytes at va to write and, in *len, how many follow in its piece
 * (on the way in, how many the caller will write); NULL when va is not
 * accessible */
uint8_t* kb_span(struct kb_cpu* cpu, uint64_t va, uint64_t* len) {
    return span(cpu, va, len, KB_W);
}

/** kb_span for bytes that are only read */
const uint8_t* kb_span_r(struct kb_cpu* cpu, uint64_t va, uint64_t* len) {
    return span(cpu, va, len, KB_R);
}

/** kb_span for bytes an instruction fetch reads */
const uint8_t* kb_span_x(struct kb_cpu* cpu, uint64_t va, uint64_t* len) {
    return span(cpu, va, len, KB_X);
}

/** kb_host for a KB_RESOLVE whose inline cache missed; it refills the cache.
 * A lifted region may write through it, so it copies a shared piece and checks
 * no rights */
uint8_t* kb_host_ic(
    struct kb_cpu* cpu, struct kb_ic* ic, uint64_t va, uint64_t len
) {
#ifdef KB_COUNT
    kb_count.refills++;
#endif
    return translate(cpu, ic, va, len, NULL, KB_W | RAW | KEEP);
}

/** kb_host_ic for a group that needs the rights acc names */
uint8_t* kb_host_ic_at(
    struct kb_cpu* cpu, struct kb_ic* ic, uint64_t va, uint64_t len, int acc
) {
#ifdef KB_COUNT
    kb_count.refills++;
#endif
    return translate(cpu, ic, va, len, NULL, (acc & 7) | NOWX);
}

/** the flat mapping holding hint, for a lifted region's fast path: its first
 * address in *lo, in *lim how many bytes from it an access of up to 16 may
 * start (0 for none), its block in *host */
void kb_flat_open(
    struct kb_cpu* cpu, uint64_t hint, int acc, uint64_t* lo, uint64_t* lim,
    uint8_t** host
) {
    struct kb_mapping* m = find(cpu, hint);
    *lo = *lim = 0;
    *host = NULL;
    if (!m || m->bits != KB_FLAT_BITS || m->image || !allowed(cpu, m, acc) ||
        (acc == KB_W && (m->prot & KB_X)))
        return;
    uint64_t n = m->end - m->start, l, h;
    if (n <= 16 || n > 0xffffffffull) return;
    uint8_t* p = piece(cpu, m, m->start, &l, &h, acc == KB_W);
    if (!p) return;
    *lo = m->start;
    *lim = n - 16;
    *host = p;
}

/** copies guest [va, va + len) out to dst, or 0 when a byte is not accessible.
 * Guest ranges may cross pieces and adjacent mappings */
int kb_read(struct kb_cpu* cpu, uint64_t va, void* dst, uint64_t len) {
    for (uint64_t done = 0, k; done < len; done += k) {
        const uint8_t* p = kb_span_r(cpu, va + done, &k);
        if (!p) return 0;
        if (k > len - done) k = len - done;
        memcpy((uint8_t*) dst + done, p, k);
    }
    return 1;
}

static int write_to(
    struct kb_cpu* cpu, uint64_t va, const void* src, uint64_t len, int acc
) {
    for (uint64_t done = 0, k; done < len; done += k) {
        k = len - done;
        uint8_t* p = span(cpu, va + done, &k, acc);
        if (!p) return 0;
        if (k > len - done) k = len - done;
        memcpy(p, (const uint8_t*) src + done, k);
    }
    return 1;
}

/** copies src to guest [va, va + len), or 0 when a byte is not writable */
int kb_write(struct kb_cpu* cpu, uint64_t va, const void* src, uint64_t len) {
    return write_to(cpu, va, src, len, KB_W);
}

/** kb_write that skips the rights check */
int kb_poke(struct kb_cpu* cpu, uint64_t va, const void* src, uint64_t len) {
    return write_to(cpu, va, src, len, KB_W | RAW);
}

/** every byte of [va, va + len) is reached, in a mapping that gives acc (no
 * piece is copied or marked for it) */
int kb_can(struct kb_cpu* cpu, uint64_t va, uint64_t len, int acc) {
    if (va + len < va) return 0;
    for (uint64_t done = 0, k; done < len; done += k) {
        const struct kb_mapping* m = find(cpu, va + done);
        if (!m || !allowed(cpu, m, acc & 7) ||
            !span(cpu, va + done, &k, KB_R | RAW))
            return 0;
    }
    return 1;
}

static int iov_of(
    struct kb_cpu* cpu, uint64_t va, uint64_t len, struct iovec* iov, int max,
    int acc
) {
    int n = 0;
    for (uint64_t done = 0, k; done < len; done += k) {
        k = len - done;
        uint8_t* p = span(cpu, va + done, &k, acc);
        if (!p) return -1;
        if (k > len - done) k = len - done;
        if (n < max) iov[n++] = (struct iovec){p, (size_t) k};
    }
    return n;
}

/** guest [va, va + len) as host pieces in iov to write, at most max of them;
 * the count, or -1 when a byte is not accessible. A range longer than max
 * pieces is cut short: sum the lengths for what was covered */
int kb_iov(
    struct kb_cpu* cpu, uint64_t va, uint64_t len, struct iovec* iov, int max
) {
    return iov_of(cpu, va, len, iov, max, KB_W);
}

/** kb_iov for bytes that are only read (a host call must not write to iov) */
int kb_iov_r(
    struct kb_cpu* cpu, uint64_t va, uint64_t len, struct iovec* iov, int max
) {
    return iov_of(cpu, va, len, iov, max, KB_R);
}

/* copies of guest ranges a syscall handler asked for as one flat buffer,
 * written back (or, for strings, dropped) when the syscall ends */
static struct {
    uint64_t va, len;
    uint8_t* buf;
} bounce[32];
static int nbounce;
static char** strs;
static int nstrs, capstrs;

/** kb_host that also serves a range crossing pieces, from a copy that goes
 * back to the guest when the syscall ends (kb_flush); NULL when the range is
 * not accessible, is over KB_BUF_MAX bytes and crosses, or the copies are used
 * up */
uint8_t* kb_buf(struct kb_cpu* cpu, uint64_t va, uint64_t len) {
    int cross = 0;
    uint8_t* p = translate(cpu, NULL, va, len, &cross, KB_W);
    if (p || !cross || len > KB_BUF_MAX || nbounce == 32) return p;
    uint8_t* b = malloc(len);
    if (!b) return NULL;
    if (!kb_can(cpu, va, len, KB_W) || !kb_read(cpu, va, b, len)) {
        free(b);
        return NULL;
    }
    bounce[nbounce].va = va, bounce[nbounce].len = len,
    bounce[nbounce++].buf = b;
    return b;
}

static int keep_str(char* s) {
    if (nstrs == capstrs) {
        char** g = realloc(
            strs, (size_t) (capstrs = capstrs ? 2 * capstrs : 16) * sizeof *g
        );
        if (!g) return -1;
        strs = g;
    }
    strs[nstrs++] = s;
    return 0;
}

/** kb_buf for bytes that are only read: a range crossing pieces is a copy
 * that is dropped when the syscall ends */
const uint8_t* kb_buf_r(struct kb_cpu* cpu, uint64_t va, uint64_t len) {
    int cross = 0;
    const uint8_t* p = translate(cpu, NULL, va, len, &cross, KB_R);
    if (p || !cross || len > KB_BUF_MAX) return p;
    uint8_t* b = malloc(len);
    if (!b) return NULL;
    if (!kb_read(cpu, va, b, len) || keep_str((char*) b)) {
        free(b);
        return NULL;
    }
    return b;
}

/* Linux's MAX_ARG_STRLEN, the longest a string execve takes (NUL included) */
#define STR_MAX (128ull << 10)

/** the NUL-terminated guest string at va (at most 131,071 bytes), in place
 * when it sits in one piece and otherwise as a copy that lasts until the
 * syscall ends; NULL when it is not accessible or too long */
char* kb_str(struct kb_cpu* cpu, uint64_t va) {
    uint64_t k;
    const uint8_t* p = kb_span_r(cpu, va, &k);
    if (!p) return NULL;
    uint64_t lim = k < STR_MAX ? k : STR_MAX;
    if (memchr(p, 0, lim)) return (char*) p;
    if (k >= STR_MAX) return NULL;
    uint64_t cap = 4096, n = 0;
    char* s = malloc(cap);
    if (!s) return NULL;
    for (;;) {
        p = kb_span_r(cpu, va + n, &k);
        if (!p) break;
        uint64_t take = k < STR_MAX - n ? k : STR_MAX - n;
        const uint8_t* z = memchr(p, 0, take);
        if (z) take = (uint64_t) (z - p) + 1;
        if (n + take > cap) {
            while (cap < n + take) cap *= 2;
            char* g = realloc(s, cap);
            if (!g) break;
            s = g;
        }
        memcpy(s + n, p, take);
        n += take;
        if (z) {
            if (keep_str(s)) break;
            return s;
        }
        if (n >= STR_MAX) break;
    }
    free(s);
    return NULL;
}

/** ends a syscall's use of kb_buf and kb_str: copies go back to the guest */
void kb_flush(struct kb_cpu* cpu) {
    while (nbounce) {
        nbounce--;
        kb_poke(
            cpu, bounce[nbounce].va, bounce[nbounce].buf, bounce[nbounce].len
        );
        free(bounce[nbounce].buf);
    }
    while (nstrs) free(strs[--nstrs]);
    bury();
}

static struct kb_mapping* add(
    struct kb_cpu* cpu, uint64_t s, uint64_t e, uint8_t** pieces, int prot,
    int bits
) {
    if (cpu->nmaps == (int) (sizeof cpu->maps / sizeof cpu->maps[0]))
        return NULL;
    struct kb_mapping* m = &cpu->maps[cpu->nmaps++];
    *m = (struct kb_mapping){s, e, pieces, prot, 0, (uint8_t) bits};
    changed(cpu);
    return m;
}

/** a new mapping over [start, start + len), zeroed, in pieces of 1 << bits
 * bytes; what was there goes, as MAP_FIXED does */
struct kb_mapping* kb_map_bits(
    struct kb_cpu* cpu, uint64_t start, uint64_t len, int prot, int bits
) {
    uint64_t s = start & ~(PAGE - 1);
    uint64_t e = (start + len + PAGE - 1) & ~(PAGE - 1);
    if (kb_unmap(cpu, s, e - s)) return NULL;
    uint8_t** pieces = calloc((size_t) kb_pieces(s, e, bits), sizeof *pieces);
    if (!pieces) return NULL;
#ifdef KB_IDENTITY
    if (ident_map(s, e - s)) {
        free(pieces);
        return NULL;
    }
    ident_fill(pieces, s, bits, 0, kb_pieces(s, e, bits));
#endif
    struct kb_mapping* m = add(cpu, s, e, pieces, prot, bits);
    if (!m) free(pieces);
    return m;
}

/** kb_map_bits with the pieces of an ordinary mapping, or one block when it is
 * at most KB_FLAT bytes and inside one half of the address space */
struct kb_mapping* kb_map(
    struct kb_cpu* cpu, uint64_t start, uint64_t len, int prot
) {
    uint64_t s = start & ~(PAGE - 1),
             e = (start + len + PAGE - 1) & ~(PAGE - 1);
    int flat = KB_FLAT && e > s && e - s <= KB_FLAT &&
               kb_pieces(s, e, KB_FLAT_BITS) == 1;
    return kb_map_bits(
        cpu, start, len, prot, flat ? KB_FLAT_BITS : KB_PIECE_BITS
    );
}

/* a flat mapping as pieces of KB_PIECE_BITS, its bytes copied; -1 when out of
 * memory, with m as it was */
static int unflat(struct kb_mapping* m) {
    struct kb_mapping r = *m;
    r.bits = KB_PIECE_BITS;
    uint64_t n = kb_pieces(m->start, m->end, r.bits), lo, hi;
    uint8_t** ps = calloc((size_t) n, sizeof *ps);
    uint8_t* flat = m->pieces[0];
    if (!ps) return -1;
    for (uint64_t k = 0; flat && k < n; k++) {
        bounds(&r, k, &lo, &hi);
        ps[k] = block_new(hi - lo);
        if (!ps[k]) {
            while (k--) {
                bounds(&r, k, &lo, &hi);
                block_free(ps[k], hi - lo);
            }
            free(ps);
            return -1;
        }
        memcpy(ps[k], flat + (lo - m->start), hi - lo);
    }
    block_free(flat, m->end - m->start);
    free(m->pieces);
    m->pieces = ps;
    m->bits = KB_PIECE_BITS;
    return 0;
}

/** the mapping m, ending at its end, now ends at end (page aligned, above); the
 * new bytes are zero. 0, or -1 when out of memory */
int kb_grow(struct kb_cpu* cpu, struct kb_mapping* m, uint64_t end) {
#ifdef KB_IDENTITY
    if (ident_map(m->end, end - m->end)) return -1;
#endif
    if (KB_FLAT && m->bits == KB_FLAT_BITS && end - m->start > KB_FLAT &&
        unflat(m))
        return -1;
    uint64_t n0 = kb_pieces(m->start, m->end, m->bits),
             n1 = kb_pieces(m->start, end, m->bits);
    if (n1 > n0) {
        uint8_t** g = realloc(m->pieces, (size_t) n1 * sizeof *g);
        if (!g) return -1;
        memset(g + n0, 0, (size_t) (n1 - n0) * sizeof *g);
        m->pieces = g;
#ifdef KB_IDENTITY
        ident_fill(g, m->start, m->bits, n0, n1);
#endif
    }
#ifdef KB_IDENTITY
    m->end = end;
    changed(cpu);
    return 0;
#endif
    uint64_t lo, hi, nhi;
    bounds(m, n0 - 1, &lo, &hi);
    struct kb_mapping grown = *m;
    grown.end = end;
    bounds(&grown, n0 - 1, &lo, &nhi);
    if (m->pieces[n0 - 1] && nhi > hi) {
        if (kb_shared(m->pieces[n0 - 1]) && !unshare(cpu, m, n0 - 1)) return -1;
        uint8_t* p = block_resize(m->pieces[n0 - 1], hi - lo, nhi - lo);
        if (!p) return -1;
        m->pieces[n0 - 1] = p;
    }
    m->end = end;
    changed(cpu);
    return 0;
}

/** the lowest address from at up where len bytes touch no mapping */
uint64_t kb_free_at(struct kb_cpu* cpu, uint64_t at, uint64_t len) {
    for (int i = 0; i < cpu->nmaps; i++)
        if (cpu->maps[i].start < at + len && cpu->maps[i].end > at) {
            at = cpu->maps[i].end + PAGE;
            i = -1;
        }
    return at;
}

/** munmap: the pages of [start, start + len) go, splitting mappings across its
 * ends */
int kb_unmap(struct kb_cpu* cpu, uint64_t start, uint64_t len) {
    uint64_t e = (start + len + PAGE - 1) & ~(PAGE - 1);
    if (split(cpu, start) || split(cpu, e)) return -1;
    for (int i = 0; i < cpu->nmaps; i++) {
        struct kb_mapping* m = &cpu->maps[i];
        if (m->start >= start && m->end <= e) {
            if (m->prot & 4)
                cpu->codegen++, cpu->hardgen++; /* blocks decoded from it go */
            release(m);
            *m = cpu->maps[--cpu->nmaps];
            i--;
        }
    }
    changed(cpu);
    return 0;
}

/** mprotect, splitting mappings across the range's ends */
int kb_protect(struct kb_cpu* cpu, uint64_t start, uint64_t len, int prot) {
    uint64_t e = (start + len + PAGE - 1) & ~(PAGE - 1), stop = e;
    /* as Linux does, the rights change up to the first unmapped page, then
     * ENOMEM */
    for (uint64_t p = start; p < e;) {
        const struct kb_mapping* m = find(cpu, p);
        if (!m) {
            stop = p;
            break;
        }
        p = m->end;
    }
    if (split(cpu, start) || split(cpu, stop)) return -1;
    for (int i = 0; i < cpu->nmaps; i++) {
        struct kb_mapping* m = &cpu->maps[i];
        if (m->start >= start && m->end <= stop) {
            if ((m->prot ^ prot) & 4) cpu->codegen++, cpu->hardgen++;
#ifdef KB_AOT
            /* a block of a page that becomes writable and executable leaves
             * its region, and is not attached to one again */
            else if ((prot & 6) == 6 && (m->prot & 6) != 6)
                cpu->codegen++, cpu->hardgen++;
#endif
            m->prot = prot;
        }
    }
    changed(cpu);
    return stop < e ? -1 : 0;
}

/* a constant size per case, so the copy is one move and not a libc call */
static inline uint64_t host_get(const uint8_t* p, int w) {
    uint64_t v = 0;
    switch (w) {
        case 1: return *p;
        case 2: memcpy(&v, p, 2); return v;
        case 4: memcpy(&v, p, 4); return v;
        case 8: memcpy(&v, p, 8); return v;
        default: memcpy(&v, p, (size_t) w); return v;
    }
}

static inline void host_put(uint8_t* p, uint64_t v, int w) {
    switch (w) {
        case 1: *p = (uint8_t) v; return;
        case 2: memcpy(p, &v, 2); return;
        case 4: memcpy(p, &v, 4); return;
        case 8: memcpy(p, &v, 8); return;
        default: memcpy(p, &v, (size_t) w);
    }
}

/* a copy between the stack, the heap and the data keeps three pieces busy, so
 * the slot is picked by address */
#define IC_HIT(ic, cpu, va, w)                                                 \
    ((ic)->host && (ic)->gen == (cpu)->mapgen &&                               \
     (va) - (ic)->lo <= (ic)->span - (uint64_t) (w))

uint64_t kb_load(struct kb_cpu* cpu, uint64_t va, int w) {
    struct kb_ic* ic = &cpu->ldc[(va >> 14) & 7];
    if (IC_HIT(ic, cpu, va, w)) return host_get(ic->host + (va - ic->lo), w);
    return kb_load_ic(cpu, ic, va, w);
}

void kb_store(struct kb_cpu* cpu, uint64_t va, uint64_t v, int w) {
    struct kb_ic* ic = &cpu->stc[(va >> 14) & 7];
    if (IC_HIT(ic, cpu, va, w)) {
        host_put(ic->host + (va - ic->lo), v, w);
        return;
    }
    kb_store_ic(cpu, ic, va, v, w);
}

/* the first byte of a faulting access the guest cannot reach, on both
 * architectures */
static uint64_t fault_at(struct kb_cpu* cpu, uint64_t va, int w, int acc) {
    for (uint64_t at = 0, k; at < (uint64_t) w; at += k) {
        const struct kb_mapping* m = find(cpu, va + at);
        if (!m || !allowed(cpu, m, acc) || !kb_span_r(cpu, va + at, &k))
            return va + at;
    }
    return va;
}

static void fault_for(struct kb_cpu* cpu, uint64_t va, int w, int acc) {
    cpu->fault_addr = fault_at(cpu, va, w, acc);
    cpu->fault_sig = kb_bus(cpu->fault_addr) ? 7 : 11;
    cpu->segv_code =
        cpu->fault_sig == 11 ? kb_fault_code(cpu, cpu->fault_addr) : 0;
}

/* the slow path of a load or store whose inline cache missed; run.c holds the
 * fast one. An access across a piece boundary goes through both pieces */
uint64_t kb_load_ic(struct kb_cpu* cpu, struct kb_ic* ic, uint64_t va, int w) {
#ifdef KB_COUNT
    kb_count.refills += ic != NULL;
#endif
    int cross = 0;
    uint64_t v = 0;
    uint8_t* p = translate(cpu, ic, va, (uint64_t) w, &cross, KB_R);
    if (p)
        memcpy(
            &v, p, (size_t) w
        ); /* hosts are little-endian, as both guests are */
    else if (!cross || !kb_read(cpu, va, &v, (uint64_t) w)) {
        cpu->fault = "load outside the address space";
        fault_for(cpu, va, w, KB_R);
        return 0;
    }
    return v;
}

const char kb_smc[] = "code written";

/* note: a store that wrote bytes some decoded block came from leaves kb_smc in
 * cpu->fault, which the interpreter's check after a store already looks at */
static void store_slow(
    struct kb_cpu* cpu, struct kb_ic* ic, uint64_t va, uint64_t v, int w,
    int note
) {
#ifdef KB_COUNT
    kb_count.refills += ic != NULL;
#endif
    int cross = 0;
    code_hit = 0;
    uint8_t* p = translate(cpu, ic, va, (uint64_t) w, &cross, KB_W);
    if (p)
        memcpy(p, &v, (size_t) w);
    else if (
        !cross || !kb_can(cpu, va, (uint64_t) w, KB_W) ||
        !kb_write(cpu, va, &v, (uint64_t) w)
    ) {
        cpu->fault = "store outside the address space";
        fault_for(cpu, va, w, KB_W);
        return;
    }
    if (note && code_hit) cpu->fault = kb_smc;
}

void kb_store_ic(
    struct kb_cpu* cpu, struct kb_ic* ic, uint64_t va, uint64_t v, int w
) {
    store_slow(cpu, ic, va, v, w, 0);
}

/** kb_store_ic for the interpreter, which ends the instruction after a store
 * to code */
void kb_store_smc(
    struct kb_cpu* cpu, struct kb_ic* ic, uint64_t va, uint64_t v, int w
) {
    store_slow(cpu, ic, va, v, w, 1);
}
