#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

#include "kb.h"
#include "libm.h"
#ifdef KB_ZLIB
    #include <zlib.h>
#endif

/*
 * String functions run as host kernels. A block that starts at the entry of
 * musl's strlen, memcmp, strcmp or memchr (the whole function's bytes match a
 * build below) begins with a KB_PRIM op: it computes the result over guest
 * memory and returns to the caller. The functions only read, so a kernel that
 * reaches a page it cannot read gives up before it has changed anything, and
 * the interpreter runs the function's own code, faulting where it always did.
 * A glibc guest's variant of the four is found by the slot that holds it
 * (thunk.c); memcmp and strcmp give values beyond the sign that depend on the
 * variant, so those two run only for a variant listed in vsigs, with its rule
 */

enum
{
    P_STRLEN = 1,
    P_MEMCMP,
    P_STRCMP,
    P_MEMCHR,
    P_MEMCPY = KB_THUNK_MEMCPY, /* the six below are found by name (thunk.c) */
    P_MEMMOVE = KB_THUNK_MEMMOVE,
    P_MEMSET = KB_THUNK_MEMSET,
    P_EXP = KB_THUNK_EXP, /* and by code identity in static musl guests */
    P_LOG = KB_THUNK_LOG,
    P_POW = KB_THUNK_POW,
#ifdef KB_ZLIB
    P_CRC32 = KB_THUNK_CRC32, /* -DKB_ZLIB: over the host's zlib, by name */
    P_ADLER32 = KB_THUNK_ADLER32,
    P_COMPRESS2 = KB_THUNK_COMPRESS2,
    P_UNCOMPRESS = KB_THUNK_UNCOMPRESS,
    P_ZS = KB_THUNK_ZS, /* the stream entries (zstream.c), all on or all off */
    P_ZS_LAST = KB_THUNK_ZS + KB_ZS_N - 1,
#endif
    P_SHA256, /* by code identity, one x86-64 coreutils build */
    P_MD5,
    P_SHA1,
    P_SHA512,
    P_CKSUM,   /* the loop of cksum, not a function: see k_cksum */
    P_DIGEST,  /* a finish or update function over a host digest (digest.c),
                  the hash in the mode */
    P_INFLATE, /* gzip's inflate over a host stream (inflate.c) */
    P_GZCRC,   /* the crc loop of gzip's flush_window (inflate.c) */
    P_B2,      /* blake2b's update wrapper: the host digest, else k_b2 */
    P_COUNT
};

/* the bits of a function's code the linker fills in, left out of its hash */
struct libm_mask {
    uint16_t off;
    uint32_t mask;
};
#include "libm-sigs.h"

/* Alpine 3.20's musl 1.2.5-r3 (tests/c/katybug/prim-sigs.ts): the same bytes
 * in libc.a, ld-musl and the static builds of the transcript programs */
static const struct sig {
    int arch, id;
    uint32_t len;
    uint64_t head, hash;
} sigs[] = {
    {KB_X86, 1, 77, 0xc0834804ebf88948ull, 0xcc78df56a97eacf4ull},  /* strlen */
    {KB_X86, 2, 38, 0x834801ea83480cebull, 0x111d922aa3ec603dull},  /* memcmp */
    {KB_X86, 3, 32, 0xb60f070cb60fc031ull, 0x1f83d57caab022f1ull},  /* strcmp */
    {KB_X86, 4, 206, 0xebf6b60f40f98948ull, 0xebaecfd80fefc59eull}, /* memchr */
    {KB_A64, 1, 88, 0x14000002aa0003e1ull, 0xf80ae6d3261022f0ull},  /* strlen */
    {KB_A64, 2, 48, 0x39400003b4000142ull, 0x8926cb8f6ac1507aull},  /* memcmp */
    {KB_A64, 3, 40, 0x38626804d2800002ull, 0xc2cccae4e015455dull},  /* strcmp */
    {KB_A64, 4, 184, 0x12001c21aa0003e3ull, 0x9ec8006440306e0cull}, /* memchr */
    /* the process_block functions of sha256, md5, sha1 and sha512 of the
     * static x86-64 coreutils 9.5 built by tests/c/katybug/userland-build.sh
     * (Alpine 3.20, gcc -O2), up to their return: nothing in them depends on
     * where the linker put the program */
    {KB_X86, P_SHA256, 11154, 0xd68948f089485741ull, 0x591450e47a612a2eull},
    {KB_X86, P_MD5, 1881, 0xfa89495741f08948ull, 0xc71dc5d40415bbe9ull},
    {KB_X86, P_SHA1, 5127, 0x415641d189485741ull, 0x59bf0c9969e0d9e7ull},
    {KB_X86, P_SHA512, 16132, 0xf08948f989485741ull, 0x6de4dad7fe83ad69ull},
    /* cksum's slice-by-8 loop of the same build, its one block from the load
     * of the first word to the jne back: the table's address is in r14 */
    {KB_X86, P_CKSUM, 137, 0x834804528b44028bull, 0x3730d0954ba1a02aull},
    /* the crc loop of flush_window in the static GNU gzip 1.13 built by
     * tests/c/katybug/gzip-build.sh (rdx the pointer, rsi its end, rax the
     * crc, r8 the table), up to its jne back */
    {KB_X86, P_GZCRC, 25, 0x3101c283480ab60full, 0x4d52f4f3f299a9e8ull},
};

/* how a variant's memcmp or strcmp builds its result when the sign is not all,
 * and V_GUARD for a function found by name (its loads run ahead, see ahead) */
enum
{
    V_BYTES, /* the difference of the first differing bytes */
    V_X86_MEMCMP,
    V_A64_MEMCMP,
    V_A64_STRCMP,
    V_GUARD = 16
};

/* Debian 12's glibc 2.36, whole functions (tests/c/katybug/glibc-sigs.ts):
 * x86-64's sse2 memcmp (the variant katybug's cpuid selects), AArch64's memcmp
 * and strcmp (no ifunc) */
static const struct vsig {
    int arch, id, mode;
    uint32_t len;
    uint64_t head, hash;
} vsigs[] = {
    {KB_X86, 2, V_X86_MEMCMP, 720, 0x0096870f10fa8348ull,
     0x35a7a01c1ba3777aull},
    {KB_A64, 2, V_A64_MEMCMP, 456, 0xf100405fd503201full,
     0xdba90ade40e301cfull},
    {KB_A64, 3, V_A64_STRCMP, 308, 0xcb00002ad503201full,
     0xf4ed328805ddcb3cull},
};

static uint64_t calls[P_COUNT], gave_up[P_COUNT];

static int stream_id(int id) {
#ifdef KB_ZLIB
    return id >= P_ZS && id <= P_ZS_LAST;
#else
    (void) id;
    return 0;
#endif
}

uint64_t kb_fnv(uint64_t h, const uint8_t* p, size_t n) {
    for (size_t i = 0; i < n; i++) h = (h ^ p[i]) * 0x100000001b3ull;
    return h;
}

/* the len bytes at pc, folded into *h (0 when they are not all readable) */
int kb_fnv_at(struct kb_cpu* cpu, uint64_t pc, uint32_t len, uint64_t* h) {
    uint8_t buf[1024];
    for (uint32_t k = 0; k < len; k += sizeof buf) {
        uint32_t n = len - k < sizeof buf ? len - k : sizeof buf;
        if (!kb_read(cpu, pc + k, buf, n)) return 0;
        *h = kb_fnv(*h, buf, n);
    }
    return 1;
}

/* the len bytes at pc hash to hash */
int kb_code_is(struct kb_cpu* cpu, uint64_t pc, uint32_t len, uint64_t hash) {
    uint64_t h = KB_FNV0;
    return kb_fnv_at(cpu, pc, len, &h) && h == hash;
}

/* a state the host could not give back: the process ends rather than go on
 * with a wrong one */
void kb_die(const char* what) {
    fprintf(kb_log, "katybug: %s\n", what);
    fflush(kb_log);
    _exit(134);
}

/* the high half of a state word a stream marks as its own: a continuing
 * stream is told from one that began again at the same address, and a mark no
 * table entry answers for is a copy a fork by exec left */
uint64_t kb_mark(void) {
    static uint32_t serial;
    return 0x5c5c0000u + (++serial & 0xffff);
}

int kb_marked(uint64_t m) {
    return m >> 16 == 0x5c5c;
}

/* the code at pc is s's function, bytes that depend on the program's layout
 * aside */
static int libm_at(struct kb_cpu* cpu, uint64_t pc, const struct libm_sig* s) {
    uint8_t head[8], buf[2048];
    uint64_t h;
    if (!kb_read(cpu, pc, head, 8)) return 0;
    for (int k = 0; k < s->nmask; k++)
        if (s->mask[k].off < 8) {
            uint32_t m = s->mask[k].mask;
            for (int b = 0; b < 4 && s->mask[k].off + b < 8; b++)
                head[s->mask[k].off + b] &= (uint8_t) ~(m >> 8 * b);
        }
    memcpy(&h, head, 8);
    if (h != s->head || s->len > sizeof buf || !kb_read(cpu, pc, buf, s->len))
        return 0;
    for (int k = 0; k < s->nmask; k++)
        for (int b = 0; b < 4; b++)
            buf[s->mask[k].off + b] &= (uint8_t) ~(s->mask[k].mask >> 8 * b);
    return kb_fnv(KB_FNV0, buf, s->len) == s->hash;
}

/* the rule of the memcmp or strcmp whose code is at pc, or -1 when it is not
 * a variant listed in vsigs (a different glibc build has other bytes) */
static int variant(struct kb_cpu* cpu, uint64_t pc, int id) {
    for (size_t i = 0; i < sizeof vsigs / sizeof *vsigs; i++) {
        const struct vsig* s = &vsigs[i];
        if (s->arch != cpu->arch || s->id != id) continue;
        const uint8_t* p = kb_host_x(cpu, pc, s->len);
        uint64_t head;
        if (!p) continue;
        memcpy(&head, p, 8);
        if (head == s->head && kb_fnv(KB_FNV0, p, s->len) == s->hash)
            return s->mode;
    }
    /* x86-64 strcmp variants all return the byte difference */
    return id == P_STRCMP && cpu->arch == KB_X86 ? V_BYTES : -1;
}

#ifdef KB_ZLIB
/* compress2's bytes are the library's own (zlib-ng, Chromium's and Cloudflare's
 * write others), so its kernel runs only for a libz that names itself stock
 * zlib: deflate_copyright, " deflate <version> Copyright 1995-<year> Jean-loup
 * Gailly and Mark Adler ", with a version whose output was compared byte for
 * byte with the one built in (tests in experiments/library-thunks/scripts).
 * Forks write another version or none; crc32, adler32 and uncompress give the
 * same answer in every implementation, so they need no such check */
static const char* const zlib_stock[] = {
    "1.2.11", "1.2.13", "1.3", "1.3.1", "1.3.2"
};

static int stock_zlib(struct kb_cpu* cpu, uint64_t pc) {
    static const char lead[] = " deflate ",
                      tail[] = " Jean-loup Gailly and Mark Adler ";
    uint64_t lo, hi;
    uint8_t buf[4096 + 128];
    if (!kb_thunk_object(cpu, pc, &lo, &hi)) return 0;
    for (uint64_t at = lo; at < hi; at += 4096) {
        uint64_t n = hi - at < sizeof buf ? hi - at : sizeof buf;
        if (!kb_read(cpu, at, buf, n)) {
            n = hi - at < 4096 ? hi - at : 4096;
            if (!kb_read(cpu, at, buf, n)) continue;
        }
        for (uint64_t i = 0; i + sizeof lead - 1 < n; i++) {
            if (memcmp(buf + i, lead, sizeof lead - 1)) continue;
            char text[96];
            uint64_t m = n - i - (sizeof lead - 1);
            if (m > sizeof text - 1) m = sizeof text - 1;
            memcpy(text, buf + i + sizeof lead - 1, m);
            text[m] = 0;
            char* sp = strchr(text, ' ');
            if (!sp) continue;
            *sp = 0;
            if (strncmp(sp + 1, "Copyright 1995-", 15) ||
                strncmp(sp + 20, tail, sizeof tail - 1))
                continue;
            for (size_t k = 0; k < sizeof zlib_stock / sizeof *zlib_stock; k++)
                if (!strcmp(text, zlib_stock[k])) return (int) k + 1;
        }
    }
    return 0;
}
#endif

// #region identify
/* each identify returns the row's id with its mode above bit 8, or 0 */

/* thunk.c's answer for pc, asked once for all the rows one kb_prim_at tries */
static struct {
    int valid, t;
} memo;

static int thunk_of(struct kb_cpu* cpu, uint64_t pc) {
    if (!memo.valid) memo.t = kb_thunk_at(cpu, pc), memo.valid = 1;
    return memo.t;
}

/* the bytes at pc are a function sigs lists for id */
static int sig_at(struct kb_cpu* cpu, uint64_t pc, int id) {
    static uint8_t big[16384]; /* sha512's block function is 16,132 bytes */
    for (size_t i = 0; i < sizeof sigs / sizeof *sigs; i++) {
        const struct sig* s = &sigs[i];
        if (s->arch != cpu->arch || s->id != id) continue;
        const uint8_t* p = kb_host_x(cpu, pc, s->len);
        uint64_t head;
        if (p)
            memcpy(&head, p, 8);
        else {
            /* a function across two blocks of host memory: its head first */
            if (!kb_read(cpu, pc, &head, 8) || head != s->head ||
                s->len > sizeof big || !kb_read(cpu, pc, big, s->len))
                continue;
            p = big;
        }
        if (head == s->head && kb_fnv(KB_FNV0, p, s->len) == s->hash) return 1;
    }
    return 0;
}

static int id_sig(struct kb_cpu* cpu, uint64_t pc, int id) {
    return sig_at(cpu, pc, id) ? id : 0;
}

/* a library entry a loaded object imports under the row's name */
static int id_thunk(struct kb_cpu* cpu, uint64_t pc, int id) {
    int t = thunk_of(cpu, pc), ver = 0;
#ifdef KB_ZLIB
    if (id == P_ZS ? !stream_id(t) : t != id) return 0;
#else
    if (t != id) return 0;
#endif
    /* a name alone does not say how the guest's libm was compiled, and
     * AArch64 compilers fuse multiplies and adds (glibc's does): only a build
     * libm_sigs lists runs, found by its bytes wherever it is called from */
    if (t >= P_EXP && t <= P_POW && cpu->arch == KB_A64) return 0;
#ifdef KB_ZLIB
    /* streams were compared call by call against 1.2.13, 1.3.1 and 1.3.2;
     * 1.2.11 differs at level 0, in deflateBound and in inflateSync */
    if (t == P_COMPRESS2 || stream_id(t)) {
        ver = stock_zlib(cpu, pc);
        if (!ver || (stream_id(t) && ver != 2 && ver != 4 && ver != 5))
            return 0;
    }
#endif
    if (t == P_MEMCMP || t == P_STRCMP) {
        int m = variant(cpu, pc, t);
        return m < 0 ? 0 : t | (m | V_GUARD) << 8;
    }
    /* a stream entry carries the index of the libz's version in its mode */
    return t | (V_GUARD | (stream_id(t) ? ver - 1 : 0)) << 8;
}

/* musl's function by its bytes in a static guest, else by name */
static int id_str(struct kb_cpu* cpu, uint64_t pc, int id) {
    return sig_at(cpu, pc, id) ? id : id_thunk(cpu, pc, id);
}

/* exp, log and pow: a build libm_sigs lists (the mode says how it was
 * compiled), else by name */
static int id_libm(struct kb_cpu* cpu, uint64_t pc, int id) {
    for (size_t i = 0; i < sizeof libm_sigs / sizeof *libm_sigs; i++) {
        const struct libm_sig* s = &libm_sigs[i];
        if (s->arch == cpu->arch && s->id == id && libm_at(cpu, pc, s))
            return s->id | s->flavor << 8;
    }
    return id_thunk(cpu, pc, id);
}

static int id_digest(struct kb_cpu* cpu, uint64_t pc, int id) {
    if (!kb_digest_ready()) return 0;
    int d = kb_digest_at(cpu, pc);
    if (d >= 0) return id | d << 8;
    d = kb_digest_update_at(cpu, pc);
    if (d == KB_HD_B2 && kb_prim_enabled() >> P_B2 & 1) return 0;
    return d >= 0 ? id | (d | KB_HD_UPDATE) << 8 : 0;
}

/* blake2b's update wrapper: the 27 bytes, and the finish stub that follows them
 * 32 bytes on, whose identity covers the update and compress it calls */
static int id_b2(struct kb_cpu* cpu, uint64_t pc, int id) {
    return kb_digest_update_at(cpu, pc) == KB_HD_B2 &&
                   kb_digest_at(cpu, pc + 32) == KB_HD_B2
               ? id
               : 0;
}

static int id_inflate(struct kb_cpu* cpu, uint64_t pc, int id) {
    return kb_inflate_ready() && kb_inflate_at(cpu, pc) ? id : 0;
}
// #endregion

static uint64_t min3(uint64_t a, uint64_t b, uint64_t c) {
    uint64_t m = a < b ? a : b;
    return m < c ? m : c;
}

/* every byte of [a, a + n) can be reached for an access of acc; the copy
 * kernels check both ranges first so that a bad pointer leaves memory as it was
 * and the guest's own code faults at its own instruction */
static int reach(struct kb_cpu* cpu, uint64_t a, uint64_t n, int acc) {
    return kb_can(cpu, a, n, acc);
}

/* A glibc variant loads whole vectors, so a call whose answer lies within
 * GUARD bytes of unreadable memory may fault in the guest where the kernel
 * would not: such a call is left to the guest. used bytes of p were examined,
 * lim is the most the call may read */
#define GUARD 64
static int ahead(
    struct kb_cpu* cpu, uint64_t p, uint64_t used, uint64_t lim, int guard
) {
    return !guard ||
           reach(cpu, p + used, lim - used < GUARD ? lim - used : GUARD, KB_R);
}

/* each kernel returns 0 when guest memory ends before the answer is known */
static int k_strlen(struct kb_cpu* cpu, uint64_t s, uint64_t* out) {
    for (uint64_t off = 0;;) {
        uint64_t k;
        const uint8_t* p = kb_span_r(cpu, s + off, &k);
        if (!p || s + off + k < s + off) return 0;
        const uint8_t* z = memchr(p, 0, k);
        if (z) return *out = off + (uint64_t) (z - p), 1;
        off += k;
    }
}

static int k_memchr(
    struct kb_cpu* cpu, uint64_t s, uint64_t c, uint64_t n, int guard,
    uint64_t* out
) {
    for (uint64_t off = 0; off < n;) {
        uint64_t k;
        const uint8_t* p = kb_span_r(cpu, s + off, &k);
        if (!p) return 0;
        if (k > n - off) k = n - off;
        const uint8_t* z = memchr(p, (int) (uint8_t) c, k);
        if (z) {
            uint64_t at = off + (uint64_t) (z - p);
            if (!ahead(cpu, s, at + 1, n, guard)) return 0;
            return *out = s + at, 1;
        }
        off += k;
    }
    return *out = 0, 1;
}

/* up to 16 bytes of a memcmp as the variant does it (every byte is read,
 * which is why all must be there) */
static int k_memcmp_small(
    struct kb_cpu* cpu, uint64_t a, uint64_t b, uint64_t n, int mode,
    uint64_t* out
) {
    uint8_t x[16], y[16];
    if (!kb_read(cpu, a, x, n) || !kb_read(cpu, b, y, n)) return 0;
    uint64_t i = 0;
    while (i < n && x[i] == y[i]) i++;
    if (i == n) return *out = 0, 1;
    int d = (int) x[i] - (int) y[i], sign = d < 0 ? -1 : 1;
    if (mode == V_X86_MEMCMP) {
        if (n == 1) return *out = (uint64_t) d, 1;
        if (n < 4) {
            /* bytes 0 and 1 and the last, as one 31 bit number each */
            uint32_t u = x[0] << 23 | x[1] << 15 | x[n - 1];
            uint32_t v = y[0] << 23 | y[1] << 15 | y[n - 1];
            return *out = u - v, 1;
        }
        return *out = (uint64_t) sign, 1;
    }
    /* AArch64: a single byte (n 1, and n 3 when the first two are equal) gives
     * the difference, a word compare gives 1 or -1 */
    if (n == 1 || (n == 3 && i == 2)) return *out = (uint64_t) d, 1;
    return *out = (uint64_t) sign, 1;
}

static int k_memcmp(
    struct kb_cpu* cpu, uint64_t a, uint64_t b, uint64_t n, int mode, int guard,
    uint64_t* out
) {
    if (mode != V_BYTES && n > 0 && n <= 16)
        return k_memcmp_small(cpu, a, b, n, mode, out);
    for (uint64_t off = 0; off < n;) {
        uint64_t ka, kb;
        const uint8_t *pa = kb_span_r(cpu, a + off, &ka),
                      *pb = kb_span_r(cpu, b + off, &kb);
        if (!pa || !pb) return 0;
        uint64_t k = min3(ka, kb, n - off);
        if (memcmp(pa, pb, k))
            for (uint64_t i = 0;; i++)
                if (pa[i] != pb[i]) {
                    int d = (int) pa[i] - (int) pb[i];
                    if (!ahead(cpu, a, off + i + 1, n, guard) ||
                        !ahead(cpu, b, off + i + 1, n, guard))
                        return 0;
                    return *out =
                               (uint64_t) (mode == V_A64_MEMCMP ? d < 0 ? -1 : 1
                                                                : d),
                           1;
                }
        off += k;
    }
    return *out = 0, 1;
}

/* AArch64 glibc's strcmp, word by word as its code does it: the result is
 * not the byte difference but the eight bits of each string that start at the
 * first differing bit (or at the terminator), so they can include bits of the
 * next byte. Every load is one the function makes */
static int k_strcmp_a64(
    struct kb_cpu* cpu, uint64_t src1, uint64_t src2, uint64_t* out
) {
    const uint64_t ones = 0x0101010101010101ull, low7 = 0x7f7f7f7f7f7f7f7full;
    uint64_t off2 = src2 - src1, d1, d2, d3 = 0, nul = 0, shift = 0, off1;
    uint8_t c1, c2;
#define LD(v, at)                                                              \
    if (!kb_read(cpu, (at), &(v), 8)) return 0
#define NUL(x) (((x) - ones) & ~((x) | low7))
    if (off2 & 7) {
        if (src1 & 7) {
            do {
                if (!kb_read(cpu, src1, &c1, 1) || !kb_read(cpu, src2, &c2, 1))
                    return 0;
                src1++, src2++;
                if (c1 == 0 || c1 != c2)
                    return *out = (uint64_t) ((int) c1 - (int) c2), 1;
            } while (src1 & 7);
        }
        shift = -(src2 << 3);
        src2 &= ~7ull;
        LD(d3, src2);
        src2 += 8;
        d3 |= ones >> (shift & 63);
        nul = NUL(d3);
        if (!nul) {
            off1 = src2 - src1;
            for (;;) {
                LD(d3, src1 + off1);
                LD(d2, src1 + off2);
                nul = NUL(d3);
                LD(d1, src1);
                src1 += 8;
                if (nul || d1 != d2) break;
            }
            uint64_t t = nul << (shift & 63);
            if ((d1 ^ d2) | t) {
                nul = t;
                goto end;
            }
        }
        LD(d1, src1);
        shift = -shift;
        d2 = d3 >> (shift & 63);
        nul >>= shift & 63;
        goto end;
    }
    if (src1 & 7) {
        uint64_t m;
        src1 &= ~7ull;
        LD(d2, src1 + off2);
        LD(d1, src1);
        src1 += 8;
        m = ~0ull >> (-(src2 << 3) & 63);
        d1 |= m, d2 |= m;
    }
    else {
        LD(d2, src1 + off2);
        LD(d1, src1);
        src1 += 8;
    }
    for (;;) {
        nul = NUL(d1);
        if (nul || d1 != d2) break;
        LD(d2, src1 + off2);
        LD(d1, src1);
        src1 += 8;
    }
end:;
    uint64_t syn = __builtin_bswap64((d1 ^ d2) | nul);
    d1 = __builtin_bswap64(d1), d2 = __builtin_bswap64(d2);
    shift = syn ? (uint64_t) __builtin_clzll(syn) : 64;
    d1 <<= shift & 63, d2 <<= shift & 63;
    *out = (d1 >> 56) - (d2 >> 56);
    return 1;
#undef LD
#undef NUL
}

static int k_strcmp(
    struct kb_cpu* cpu, uint64_t a, uint64_t b, int guard, uint64_t* out
) {
    for (uint64_t off = 0;;) {
        uint64_t ka, kb;
        const uint8_t *pa = kb_span_r(cpu, a + off, &ka),
                      *pb = kb_span_r(cpu, b + off, &kb);
        if (!pa || !pb) return 0;
        uint64_t k = ka < kb ? ka : kb;
        const uint8_t* z = memchr(pa, 0, k);
        uint64_t lim = z ? (uint64_t) (z - pa) + 1 : k;
        if (memcmp(pa, pb, lim))
            for (uint64_t i = 0;; i++)
                if (pa[i] != pb[i]) {
                    if (!ahead(cpu, a, off + i + 1, ~0ull, guard) ||
                        !ahead(cpu, b, off + i + 1, ~0ull, guard))
                        return 0;
                    return *out = (uint64_t) ((int) pa[i] - (int) pb[i]), 1;
                }
        if (z) return *out = 0, 1;
        off += k;
    }
}

/* move: overlapping ranges copy as memmove does; memcpy's overlap is left to
 * the guest (musl's forward copy and glibc's differ there) */
static int k_copy(
    struct kb_cpu* cpu, uint64_t d, uint64_t s, uint64_t n, int move
) {
    if (!reach(cpu, s, n, KB_R) || !reach(cpu, d, n, KB_W)) return 0;
    if (d != s && d < s + n && s < d + n) {
        if (!move || n > KB_BUF_MAX) return 0;
        uint8_t* t = malloc((size_t) n);
        if (!t) return 0;
        int ok = kb_read(cpu, s, t, n) && kb_write(cpu, d, t, n);
        free(t);
        return ok;
    }
    for (uint64_t off = 0, k; off < n; off += k) {
        uint64_t ks, kd;
        kd = n - off;
        uint8_t* pd = kb_span(cpu, d + off, &kd);
        const uint8_t* ps = kb_span_r(cpu, s + off, &ks);
        k = min3(ks, kd, n - off);
        memmove(pd, ps, (size_t) k);
    }
    return 1;
}

static int k_memset(struct kb_cpu* cpu, uint64_t d, uint64_t c, uint64_t n) {
    if (!reach(cpu, d, n, KB_W)) return 0;
    for (uint64_t off = 0, k; off < n; off += k) {
        k = n - off;
        uint8_t* p = kb_span(cpu, d + off, &k);
        if (k > n - off) k = n - off;
        memset(p, (int) (uint8_t) c, (size_t) k);
    }
    return 1;
}

/* a hash's context: nw state words of wsz bytes, then the byte count as two
 * words (low first); block is the bytes one call of its block function takes */
struct hash {
    int nw, wsz, block;
    void (*blocks32)(uint32_t*, const uint8_t*, size_t);
};

static const struct hash h_sha256 = {8, 4, 64, kb_sha256_blocks};
static const struct hash h_md5 = {4, 4, 64, kb_md5_blocks};
static const struct hash h_sha1 = {5, 4, 64, kb_sha1_blocks};
static const struct hash h_sha512 = {8, 8, 128, NULL};

/* the process_block functions (buf, len, ctx) of the coreutils build in
 * sigs: gnulib's context is the state, the count and then the buffer, and the
 * state and count are all the function writes. The count goes first and the
 * buffer is read after, so a buffer that is not all there, one that overlaps
 * those fields, or a length that is not a multiple of the block (the function
 * then reads on to the next block) is left to the guest. Nothing is written
 * until the whole buffer has been hashed */
static int k_hash(
    struct kb_cpu* cpu, uint64_t buf, uint64_t len, uint64_t ctx,
    const struct hash* h
) {
    uint8_t c[80], blk[128];
    union {
        uint32_t w32[8];
        uint64_t w64[8];
    } st;
    uint64_t block = (uint64_t) h->block;
    uint32_t sw = (uint32_t) (h->nw * h->wsz), cl = sw + 2 * (uint32_t) h->wsz;
    if (len & (block - 1) || !kb_read(cpu, ctx, c, cl) ||
        !reach(cpu, buf, len, KB_R) ||
        (len && buf < ctx + cl && ctx < buf + len))
        return 0;
    memcpy(&st, c, sw);
    for (uint64_t off = 0, k; off < len; off += k) {
        const uint8_t* p = kb_span_r(cpu, buf + off, &k);
        if (!p) return 0;
        if (k > len - off) k = len - off;
        if (k < block) {
            /* a block across two pieces of host memory */
            if (!kb_read(cpu, buf + off, blk, block)) return 0;
            p = blk, k = block;
        }
        else
            k &= ~(block - 1);
        if (h->wsz == 8)
            kb_sha512_blocks(st.w64, p, (size_t) (k / block));
        else
            h->blocks32(st.w32, p, (size_t) (k / block));
    }
    memcpy(c, &st, sw);
    if (h->wsz == 8) {
        uint64_t total[2];
        memcpy(total, c + sw, 16);
        total[0] += len;
        total[1] += total[0] < len;
        memcpy(c + sw, total, 16);
    }
    else {
        uint32_t total[2], lo = (uint32_t) len;
        memcpy(total, c + sw, 8);
        total[0] += lo;
        total[1] += (uint32_t) (len >> 32) + (total[0] < lo);
        memcpy(c + sw, total, 8);
    }
    return kb_write(cpu, ctx, c, cl);
}

/* a block call: the host digest of the stream it belongs to when digest.c
 * proves its context private, else the kernel above */
static int k_block(
    struct kb_cpu* cpu, int alg, uint64_t buf, uint64_t len, uint64_t ctx,
    const struct hash* h
) {
    int d = kb_prim_enabled() >> P_DIGEST & 1
                ? kb_digest_block(cpu, alg, buf, len, ctx)
                : 0;
    return d ? d > 0 : k_hash(cpu, buf, len, ctx, h);
}

/* blake2b_update (coreutils 9.5's, under id_b2) over the context at ctx: h, t,
 * f, the 128-byte buffer and its length, 232 bytes in all (digest.c's layout).
 * A full block is compressed only once more input follows it, as the guest's
 * update does, so the input goes through in pieces. Left to the guest, which
 * then runs where it always did: a context not all writable, a buffer not all
 * readable, one that overlaps the context, and a length above the buffer. */
static int k_b2(struct kb_cpu* cpu, uint64_t ctx, uint64_t buf, uint64_t len) {
    uint8_t c[232], blk[128];
    uint64_t h[8], t[2], f[2], n;
    if (!len) return 1;
    if (!kb_read(cpu, ctx, c, sizeof c) || !kb_can(cpu, ctx, sizeof c, KB_W) ||
        !reach(cpu, buf, len, KB_R) ||
        (buf < ctx + sizeof c && ctx < buf + len))
        return 0;
    memcpy(h, c, 64), memcpy(t, c + 64, 16), memcpy(f, c + 80, 16);
    memcpy(blk, c + 96, 128), memcpy(&n, c + 224, 8);
    if (n > 128) return 0;
    for (uint64_t off = 0, k; off < len; off += k) {
        const uint8_t* p = kb_span_r(cpu, buf + off, &k);
        if (!p) return 0;
        if (k > len - off) k = len - off;
        uint64_t m = k, fill = 128 - n;
        if (m > fill) {
            memcpy(blk + n, p, fill);
            t[0] += 128, t[1] += t[0] < 128;
            kb_blake2b_compress(h, blk, t, f);
            n = 0, p += fill, m -= fill;
            while (m > 128) {
                t[0] += 128, t[1] += t[0] < 128;
                kb_blake2b_compress(h, p, t, f);
                p += 128, m -= 128;
            }
        }
        memcpy(blk + n, p, m), n += m;
    }
    memcpy(c, h, 64), memcpy(c + 64, t, 16), memcpy(c + 80, f, 16);
    memcpy(c + 96, blk, 128), memcpy(c + 224, &n, 8);
    return kb_write(cpu, ctx, c, sizeof c);
}

/* cksum's loop (coreutils 9.5, the block in sigs): it reads rdx, rcx, rbx
 * (the crc) and r14 (the table), adds 8 to rdx and loops until rdx is rcx;
 * every other register it touches is written before it is read in each
 * iteration, and it stores nothing. The kernel advances all but the last
 * iteration and leaves that one to the block's own code, so the temporaries
 * and the flags the loop leaves are its own. It takes the table from the
 * guest, so a table of other values is still right. Left to the guest, which
 * then faults where it always did: fewer than two iterations, rcx not an
 * 8-byte multiple above rdx, and a table or data (the last iteration's too:
 * a fault there would show the temporaries of the one before) not all there */
static int cksum_run(
    struct kb_cpu* cpu, uint64_t p, uint64_t end, uint64_t tab
) {
    uint64_t* r = cpu->r;
    if (end <= p || (end - p) & 7 || end - p < 16) return 0;
    uint64_t bytes = end - p - 8;
    uint8_t tb[8192];
    const uint8_t* t = kb_host_r(cpu, tab, sizeof tb);
    if (!t) {
        if (!kb_read(cpu, tab, tb, sizeof tb)) return 0;
        t = tb;
    }
    if (!reach(cpu, p, end - p, KB_R)) return 0;
    /* the table is read again on every call: a guest can change it */
    int canon = kb_cksum_canon(t);
    uint32_t crc = (uint32_t) r[3];
    for (uint64_t off = 0, k; off < bytes;) {
        const uint8_t* q = kb_span_r(cpu, p + off, &k);
        if (!q) return 0;
        if (k > bytes - off) k = bytes - off;
        if (k < 8) {
            /* a group across two pieces of host memory */
            uint8_t g[8];
            if (!kb_read(cpu, p + off, g, 8)) return 0;
            crc = canon ? kb_cksum_fast(crc, g, 1)
                        : kb_cksum_blocks(crc, t, g, 1);
            off += 8;
        }
        else {
            crc = canon ? kb_cksum_fast(crc, q, (size_t) (k / 8))
                        : kb_cksum_blocks(crc, t, q, (size_t) (k / 8));
            off += k & ~7ull;
        }
    }
    r[2] = p + bytes;
    r[3] = crc;
    return 1;
}

/* a declined loop is remembered by where it started, its end and its table,
 * and skipped for entries at the same stride until a mapping changes: what it
 * is declined for depends on the mappings and those three registers only, and
 * the guest's own code is always right, so a skip can cost speed, never
 * exactness */
static int k_cksum(struct kb_cpu* cpu) {
    uint64_t p = cpu->r[2], end = cpu->r[1], tab = cpu->r[14];
    if (cpu->ckno.gen == cpu->mapgen && end == cpu->ckno.end &&
        tab == cpu->ckno.tab && p >= cpu->ckno.lo && p < end &&
        !((p - cpu->ckno.lo) & 7))
        return -1;
    if (cksum_run(cpu, p, end, tab)) return 1;
    cpu->ckno.lo = p, cpu->ckno.end = end, cpu->ckno.tab = tab;
    cpu->ckno.gen = cpu->mapgen;
    return 0;
}

#ifdef KB_ZLIB
/* the most bytes a buffer handed to the host's zlib holds */
    #define ZMAX (64u << 20)

/* crc32 or adler32 of guest [buf, buf + n) from init */
static int k_sum(
    struct kb_cpu* cpu, int adler, uint64_t init, uint64_t buf, uint32_t n,
    uint64_t* out
) {
    if (!buf || !n || !reach(cpu, buf, n, KB_R)) return 0;
    uLong v = (uLong) init;
    for (uint64_t off = 0, k; off < n; off += k) {
        const uint8_t* p = kb_span_r(cpu, buf + off, &k);
        if (k > n - off) k = n - off;
        v = adler ? adler32(v, p, (uInt) k) : crc32(v, p, (uInt) k);
    }
    return *out = (uint64_t) v, 1;
}

/* compress2 (inflate 0) or uncompress (1): only a call that succeeds is taken
 * over; a bad level, a buffer too small, damaged input and anything else runs
 * the guest's own code, which writes what it writes */
static int k_zlib(
    struct kb_cpu* cpu, int inflate, uint64_t dest, uint64_t lenp, uint64_t src,
    uint64_t srclen, int level
) {
    uint64_t want;
    if (!kb_read(cpu, lenp, &want, 8) || !want || want > ZMAX || !srclen ||
        srclen > ZMAX || !reach(cpu, dest, want, KB_W) ||
        !reach(cpu, src, srclen, KB_R))
        return 0;
    uint8_t* in = malloc((size_t) srclen);
    uint8_t* out = malloc((size_t) want);
    int ok = 0;
    if (in && out && kb_read(cpu, src, in, srclen)) {
        uLongf n = (uLongf) want;
        int rc = inflate ? uncompress(out, &n, in, (uLong) srclen)
                         : compress2(out, &n, in, (uLong) srclen, level);
        uint64_t len = n;
        ok = rc == Z_OK && kb_write(cpu, dest, out, len) &&
             kb_write(cpu, lenp, &len, 8);
    }
    free(in);
    free(out);
    return ok;
}
#endif

/* exp, log or pow of the doubles in xmm0 and xmm1 (v0 and v1): the result in
 * xmm0, or 0 for what the kernels leave to the guest. A rounding mode, flush
 * to zero or denormals-are-zero setting is left to the guest too. Katybug's
 * SSE raises no exception flag, so an x86-64 guest sees none here either;
 * AArch64's inexact flag is set, as every call that gets this far raises it */
static int k_libm(struct kb_cpu* cpu, int id, int flavor) {
    int a64 = cpu->arch == KB_A64;
    if (a64 ? cpu->fpcr & 0x03c00000 : cpu->mxcsr & 0xe040) return 0;
    double x, y, r;
    memcpy(&x, &cpu->x[0][0], 8);
    memcpy(&y, &cpu->x[1][0], 8);
    int ok = id == P_EXP   ? kb_libm_exp(x, flavor, &r)
             : id == P_LOG ? kb_libm_log(x, flavor, &r)
                           : kb_libm_pow(x, y, flavor, &r);
    if (!ok) return 0;
    memcpy(&cpu->x[0][0], &r, 8);
    if (a64) cpu->x[0][1] = 0, cpu->fpsr |= 16;
    return 1;
}

// #region run
/* every run returns the convention of kb.h; a call's row reads its arguments
 * with call_in, writes the result register, and returns with call_out */
#define RUN(name)                                                              \
    static int name(                                                           \
        struct kb_cpu* cpu, int id __attribute__((unused)),                    \
        int mode __attribute__((unused)),                                      \
        uint64_t* next __attribute__((unused))                                 \
    )

struct call {
    uint64_t a, b, n, ret;
};

/* the arguments of the call at a function's entry and where it returns; 0
 * when the word it returns to is not readable */
static int call_in(struct kb_cpu* cpu, struct call* c) {
    uint64_t* r = cpu->r;
    if (cpu->arch == KB_A64)
        return c->a = r[0], c->b = r[1], c->n = r[2], c->ret = r[30], 1;
    const uint8_t* sp = kb_host_r(cpu, r[4], 8);
    if (!sp) return 0;
    memcpy(&c->ret, sp, 8);
    return c->a = r[7], c->b = r[6], c->n = r[2], 1;
}

static int call_out(struct kb_cpu* cpu, const struct call* c, uint64_t* next) {
    if (cpu->arch == KB_X86) cpu->r[4] += 8;
    return *next = c->ret, KB_RAN;
}

/* int results are written as 32 bits, as the compiled code does */
RUN(r_strlen) {
    struct call c;
    uint64_t v;
    if (!call_in(cpu, &c) || !k_strlen(cpu, c.a, &v)) return KB_GAVE_UP;
    return cpu->r[0] = v, call_out(cpu, &c, next);
}

RUN(r_memcmp) {
    struct call c;
    uint64_t v;
    if (!call_in(cpu, &c) ||
        !k_memcmp(cpu, c.a, c.b, c.n, mode & ~V_GUARD, mode & V_GUARD, &v))
        return KB_GAVE_UP;
    return cpu->r[0] = (uint32_t) v, call_out(cpu, &c, next);
}

/* AArch64 glibc's strcmp subtracts 64 bit registers */
RUN(r_strcmp) {
    struct call c;
    uint64_t v;
    int m = mode & ~V_GUARD, a64 = m == V_A64_STRCMP;
    if (!call_in(cpu, &c) ||
        !(a64 ? k_strcmp_a64(cpu, c.a, c.b, &v)
              : k_strcmp(cpu, c.a, c.b, mode & V_GUARD, &v)))
        return KB_GAVE_UP;
    return cpu->r[0] = a64 ? v : (uint32_t) v, call_out(cpu, &c, next);
}

RUN(r_memchr) {
    struct call c;
    uint64_t v;
    if (!call_in(cpu, &c) || !k_memchr(cpu, c.a, c.b, c.n, mode & V_GUARD, &v))
        return KB_GAVE_UP;
    return cpu->r[0] = v, call_out(cpu, &c, next);
}

RUN(r_copy) {
    struct call c;
    if (!call_in(cpu, &c) || !k_copy(cpu, c.a, c.b, c.n, id == P_MEMMOVE))
        return KB_GAVE_UP;
    return cpu->r[0] = c.a, call_out(cpu, &c, next);
}

RUN(r_memset) {
    struct call c;
    if (!call_in(cpu, &c) || !k_memset(cpu, c.a, c.b, c.n)) return KB_GAVE_UP;
    return cpu->r[0] = c.a, call_out(cpu, &c, next);
}

/* the result is in xmm0 */
RUN(r_libm) {
    struct call c;
    if (!call_in(cpu, &c) || !k_libm(cpu, id, mode & ~V_GUARD))
        return KB_GAVE_UP;
    return call_out(cpu, &c, next);
}

/* the hash blocks return void */
RUN(r_block) {
    struct call c;
    if (!call_in(cpu, &c)) return KB_GAVE_UP;
    int ok =
        id == P_SHA256 ? k_block(cpu, KB_HD_SHA256, c.a, c.b, c.n, &h_sha256)
        : id == P_MD5  ? k_block(cpu, KB_HD_MD5, c.a, c.b, c.n, &h_md5)
        : id == P_SHA1 ? k_block(cpu, KB_HD_SHA1, c.a, c.b, c.n, &h_sha1)
                       : k_block(cpu, KB_HD_SHA512, c.a, c.b, c.n, &h_sha512);
    return ok ? call_out(cpu, &c, next) : KB_GAVE_UP;
}

/* the cksum loop and gzip's crc loop are not calls: their registers advance
 * and the block's own ops run on */
RUN(r_cksum) {
    int k = k_cksum(cpu);
    return k > 0 ? KB_RAN_ON : k ? KB_SKIPPED : KB_GAVE_UP;
}

RUN(r_gzcrc) {
    return kb_gzcrc(cpu) ? KB_RAN_ON : KB_GAVE_UP;
}

/* a finish function sets the result register itself */
RUN(r_digest) {
    struct call c;
    if (!call_in(cpu, &c)) return KB_GAVE_UP;
    int ok = mode & KB_HD_UPDATE
                 ? kb_digest_update(cpu, mode & ~KB_HD_UPDATE, c.a, c.b, c.n)
                 : kb_digest_finish(cpu, mode, c.a, c.b);
    return ok ? call_out(cpu, &c, next) : KB_GAVE_UP;
}

/* the update wrapper (ctx, buf, len): with the digest row on, a stream the host
 * digest holds, or one it can take, goes there; else the kernel. With the row
 * off nothing may go there: its finish would not run. A host refusal of a
 * context is lost (-1) and the guest's code runs, as for every other digest */
RUN(r_b2) {
    struct call c;
    if (!call_in(cpu, &c)) return KB_GAVE_UP;
    int d = kb_prim_enabled() >> P_DIGEST & 1
                ? kb_digest_block(cpu, KB_HD_B2, c.b, c.n, c.a)
                : 0;
    if (d < 0 || (!d && !k_b2(cpu, c.a, c.b, c.n))) return KB_GAVE_UP;
    return cpu->r[0] = 0, call_out(cpu, &c, next);
}

/* 2: a stream began, 1: a call came back from the guest's own read or write of
 * it, 0: not taken */
RUN(r_inflate) {
    int k = kb_inflate(cpu, next);
    return k == 2 ? KB_RAN : k ? KB_RESUMED : KB_GAVE_UP;
}

#ifdef KB_ZLIB
/* the sum, or 0 for Z_OK */
RUN(r_sum) {
    struct call c;
    uint64_t v;
    if (!call_in(cpu, &c) ||
        !k_sum(cpu, id == P_ADLER32, c.a, c.b, (uint32_t) c.n, &v))
        return KB_GAVE_UP;
    return cpu->r[0] = v, call_out(cpu, &c, next);
}

RUN(r_zlib) {
    struct call c;
    uint64_t* r = cpu->r;
    int x86 = cpu->arch == KB_X86;
    if (!call_in(cpu, &c) || !k_zlib(
                                 cpu, id == P_UNCOMPRESS, c.a, c.b, c.n,
                                 x86 ? r[1] : r[3], (int) (x86 ? r[8] : r[4])
                             ))
        return KB_GAVE_UP;
    return r[0] = 0, call_out(cpu, &c, next);
}

RUN(r_zs) {
    struct call c;
    uint64_t v = 0;
    if (!call_in(cpu, &c)) return KB_GAVE_UP;
    int ok = kb_zs(cpu, id - P_ZS, mode & ~V_GUARD, &v);
    /* a guest fault: the call's own registers stay as they were */
    if (ok == 2) return *next = cpu->pc, KB_RAN;
    return ok ? (cpu->r[0] = v, call_out(cpu, &c, next)) : KB_GAVE_UP;
}
#endif
// #endregion

// #region table
/* a row with no state, one that keeps host state, and the fields they share */
#define PURE(n, arch, ident, run)                                              \
    {n, arch, KB_FX_NONE, KB_FORK_NONE, ident, NULL, run, NULL, NULL}
#define HOST(n, fork, ident, admit, run, save, adopt)                          \
    {n, KB_X86, KB_FX_HOST, fork, ident, admit, run, save, adopt}

static const struct kb_prim_row rows[P_COUNT] = {
    [P_STRLEN] = PURE("strlen", KB_ANY_ARCH, id_str, r_strlen),
    [P_MEMCMP] = PURE("memcmp", KB_ANY_ARCH, id_str, r_memcmp),
    [P_STRCMP] = PURE("strcmp", KB_ANY_ARCH, id_str, r_strcmp),
    [P_MEMCHR] = PURE("memchr", KB_ANY_ARCH, id_str, r_memchr),
    [P_MEMCPY] = PURE("memcpy", KB_ANY_ARCH, id_thunk, r_copy),
    [P_MEMMOVE] = PURE("memmove", KB_ANY_ARCH, id_thunk, r_copy),
    [P_MEMSET] = PURE("memset", KB_ANY_ARCH, id_thunk, r_memset),
    [P_EXP] = PURE("exp", KB_ANY_ARCH, id_libm, r_libm),
    [P_LOG] = PURE("log", KB_ANY_ARCH, id_libm, r_libm),
    [P_POW] = PURE("pow", KB_ANY_ARCH, id_libm, r_libm),
#ifdef KB_ZLIB
    [P_CRC32] = PURE("crc32", KB_ANY_ARCH, id_thunk, r_sum),
    [P_ADLER32] = PURE("adler32", KB_ANY_ARCH, id_thunk, r_sum),
    [P_COMPRESS2] = PURE("compress2", KB_ANY_ARCH, id_thunk, r_zlib),
    [P_UNCOMPRESS] = PURE("uncompress", KB_ANY_ARCH, id_thunk, r_zlib),
    [P_ZS] =
        {"zstream", KB_ANY_ARCH, KB_FX_PROCESS, KB_FORK_LOST, id_thunk, NULL,
         r_zs, NULL, NULL},
#endif
    /* the block functions run the block kernel, or the host digest of the
     * stream they belong to when digest.c proves its context private */
    [P_SHA256] =
        HOST("sha256", KB_FORK_COPY, id_sig, NULL, r_block, NULL, NULL),
    [P_MD5] = HOST("md5", KB_FORK_COPY, id_sig, NULL, r_block, NULL, NULL),
    [P_SHA1] = HOST("sha1", KB_FORK_COPY, id_sig, NULL, r_block, NULL, NULL),
    [P_SHA512] =
        HOST("sha512", KB_FORK_COPY, id_sig, NULL, r_block, NULL, NULL),
    [P_CKSUM] = PURE("cksum", KB_X86, id_sig, r_cksum),
    [P_DIGEST] = HOST(
        "digest", KB_FORK_COPY, id_digest, NULL, r_digest, kb_digest_save,
        kb_digest_adopt
    ),
    [P_INFLATE] = HOST(
        "inflate", KB_FORK_ENDS, id_inflate, kb_inflate_admit, r_inflate, NULL,
        NULL
    ),
    [P_GZCRC] = PURE("gzcrc", KB_X86, id_sig, r_gzcrc),
    /* the open digest is saved by the digest row, which owns the whole stream
     */
    [P_B2] = HOST("b2", KB_FORK_COPY, id_b2, NULL, r_b2, NULL, NULL)
};

/* the stream entries share one row */
static const struct kb_prim_row* rowof(int id) {
#ifdef KB_ZLIB
    if (stream_id(id)) return &rows[P_ZS];
#endif
    return &rows[id];
}

const struct kb_prim_row* kb_prim_row(int id) {
    return id > 0 && id < P_COUNT ? &rows[id] : NULL;
}

int kb_prim_rows(void) {
    return P_COUNT;
}

const char* kb_prim_name(int id) {
#ifdef KB_ZLIB
    if (stream_id(id)) return kb_zs_name[id - P_ZS];
#endif
    return rows[id].name;
}

/* the library entries a loaded object imports under a row's name */
int kb_prim_thunk_id(const char* name) {
#ifdef KB_ZLIB
    int last = P_UNCOMPRESS;
#else
    int last = P_POW;
#endif
    for (int i = 1; i <= last; i++)
        if (!strcmp(name, rows[i].name)) return i;
    return 0;
}

/* name is a whole entry of the comma-separated list (a substring match would
 * switch on a name that is part of a listed one) */
static int listed(const char* list, const char* name) {
    size_t n = strlen(name);
    for (const char* p = strstr(list, name); p; p = strstr(p + 1, name))
        if ((p == list || p[-1] == ',') && (p[n] == ',' || !p[n])) return 1;
    return 0;
}

/* bit i: row i runs as a kernel; KATYBUG_PRIM is 0 (none) or a
 * comma-separated list of names, and every row when unset. The libm kernels
 * stay off in a build whose compiler fused a multiply and an add. The stream
 * entries are one switch, "zstream": an init without the rest of its life
 * cycle would leave a stream no entry can serve */
uint64_t kb_prim_enabled(void) {
    static uint64_t mask;
    static int known;
    if (!known) {
        const char* e = getenv("KATYBUG_PRIM");
        known = 1;
        for (int i = 1; i < P_COUNT; i++)
            if (!e || listed(e, stream_id(i) ? "zstream" : rows[i].name))
                mask |= 1ull << i;
        if (!kb_libm_ok())
            mask &= ~(1ull << P_EXP | 1ull << P_LOG | 1ull << P_POW);
    }
    return mask;
}

/** the row whose code starts at pc, or 0: its id with its mode above bit 8 (for
 * strings and exp, log and pow how the guest's code answers or was compiled) */
int kb_prim_at(struct kb_cpu* cpu, uint64_t pc) {
    uint64_t on = kb_prim_enabled();
    memo.valid = 0;
    for (int i = 1; on && i < P_COUNT; i++) {
        const struct kb_prim_row* r = &rows[i];
        if (!(on >> i & 1) || !r->identify ||
            (r->arch != KB_ANY_ARCH && r->arch != cpu->arch))
            continue;
        int v = r->identify(cpu, pc, i);
        if (v) return v;
    }
    return 0;
}

/** runs the row of id for the call being made at its entry, and returns to the
 * caller: 1 with *next the caller's pc, or 0 (nothing changed) when a page the
 * function reads is not there and the function's own code should run. The
 * cksum and crc loops are not calls: their registers were advanced and the
 * block's own ops run on */
int kb_prim(struct kb_cpu* cpu, int id, uint64_t* next) {
    int mode = id >> 8;
    id &= 0xff;
    const struct kb_prim_row* r = rowof(id);
    int k = r->admit && !r->admit(cpu, id, mode) ? KB_GAVE_UP
                                                 : r->run(cpu, id, mode, next);
    if (k == KB_GAVE_UP)
        gave_up[id]++;
    else if (k == KB_RAN || k == KB_RAN_ON)
        calls[id]++;
    return k == KB_RAN || k == KB_RESUMED;
}

/* the rows' state a fork by exec hands the child: each row's bytes under its
 * id and length */
int kb_prim_save(uint8_t* out) {
    int n = 0;
    for (int i = 1; i < P_COUNT; i++) {
        int32_t id = i, len;
        if (!rows[i].save || (len = rows[i].save(out + n + 8)) <= 0) continue;
        memcpy(out + n, &id, 4);
        memcpy(out + n + 4, &len, 4);
        n += 8 + len;
    }
    return n;
}

void kb_prim_adopt(const uint8_t* in, int len) {
    for (int at = 0; at + 8 <= len;) {
        int32_t id, n;
        memcpy(&id, in + at, 4);
        memcpy(&n, in + at + 4, 4);
        if (n < 0 || n > len - at - 8) return;
        if (id > 0 && id < P_COUNT && rows[id].adopt)
            rows[id].adopt(in + at + 8, n);
        at += 8 + n;
    }
}
// #endregion

/** one line: calls run as kernels and those that gave up; appended to
 * KATYBUG_PRIM_LOG when set (coreutils closes stderr), else on the log */
void kb_prim_report(void) {
    int any = 0;
    for (int i = 1; i < P_COUNT; i++) any |= calls[i] || gave_up[i];
    if (!any) return;
    const char* path = getenv("KATYBUG_PRIM_LOG");
    FILE* f = path ? fopen(path, "a") : kb_log;
    if (!f) return;
    fprintf(f, "katybug: prim");
    for (int i = 1; i < P_COUNT; i++)
        if (!stream_id(i) || calls[i] || gave_up[i])
            fprintf(
                f, " %s %llu (%llu gave up)", kb_prim_name(i),
                (unsigned long long) calls[i], (unsigned long long) gave_up[i]
            );
#ifdef KB_ZLIB
    kb_zs_report(f);
#endif
    fprintf(f, "\n");
    if (path) fclose(f);
}
