#include <stdio.h>
#include <stdlib.h>
#include <string.h>

#include "kb.h"

/*
 * The contract of prim.c's table, run against the table itself: built with
 * every katybug source but main.c (usage: prim-rows, no arguments). For every
 * row and both architectures it makes a call the row cannot serve because a
 * range runs into an unmapped page, and checks that kb_prim gives up and that
 * the registers, the flags and every mapped byte hash as they did before. It
 * also checks the table: names, the one convention, what a row that keeps
 * host state says about a fork, and that every row has a headroom entry
 */

const char* kb_self = "prim-rows";

enum
{
    STACK = 0x10000,
    DATA = 0x20000,
    HOLE = DATA + 0x2000, /* the first unmapped byte after the data */
    PAGE = 0x1000
};

/* the arguments of a call, in order, and the hash the check keeps */
static const int x86_arg[6] = {7, 6, 2, 1, 8, 9};

struct tc {
    const char* row;
    int mode;
    uint64_t arg[6];
    int x86_only;
    void (*extra)(struct kb_cpu*);
};

static void bad_mode(struct kb_cpu* cpu) {
    /* a rounding mode nothing here may serve */
    cpu->mxcsr = 0x2000 | 0x1f80;
    cpu->fpcr = 0x00400000;
}

static void cksum_regs(struct kb_cpu* cpu) {
    cpu->r[2] = DATA + 0x1ff0;
    cpu->r[1] = DATA + 0x2010;
    cpu->r[14] = DATA;
}

static void gzcrc_regs(struct kb_cpu* cpu) {
    cpu->r[2] = DATA + 0x1ff0;
    cpu->r[6] = DATA + 0x2010;
    cpu->r[0] = 0;
    cpu->r[8] = DATA;
}

static const struct tc cases[] = {
    {"strlen", 0, {DATA + 0x1ff0}, 0, NULL},
    {"memcmp", 0, {DATA + 0x100, DATA + 0x200, 0x3000}, 0, NULL},
    {"strcmp", 0, {DATA + 0x1000, DATA + 0x1800}, 0, NULL},
    {"memchr", 0, {DATA, 0x7f, 0x3000}, 0, NULL},
    {"memcpy", 0, {DATA + 0x1ff0, DATA, 0x100}, 0, NULL},
    {"memmove", 0, {DATA + 0x1ff0, DATA, 0x100}, 0, NULL},
    {"memset", 0, {DATA + 0x1ff0, 0, 0x100}, 0, NULL},
    {"exp", 0, {0}, 0, bad_mode},
    {"log", 0, {0}, 0, bad_mode},
    {"pow", 0, {0}, 0, bad_mode},
    {"crc32", 0, {0, DATA + 0x1ff0, 0x100}, 0, NULL},
    {"adler32", 0, {1, DATA + 0x1ff0, 0x100}, 0, NULL},
    {"compress2", 0, {DATA + 0x1ff0, DATA + 0x10, DATA, 0x40, 6}, 0, NULL},
    {"uncompress", 0, {DATA + 0x1ff0, DATA + 0x10, DATA, 0x40}, 0, NULL},
    {"sha256", 0, {DATA, 65, DATA + 0x800}, 1, NULL},
    {"md5", 0, {DATA, 65, DATA + 0x800}, 1, NULL},
    {"sha1", 0, {DATA, 65, DATA + 0x800}, 1, NULL},
    {"sha512", 0, {DATA, 65, DATA + 0x800}, 1, NULL},
    {"cksum", 0, {0}, 1, cksum_regs},
    {"digest", KB_HD_SHA256, {DATA + 0x800, DATA + 0x900}, 1, NULL},
    {"digest", KB_HD_UPDATE | KB_HD_MD5, {DATA + 0x800, DATA, 0x40}, 1, NULL},
    {"inflate", 0, {0}, 1, NULL},
    {"gzcrc", 0, {0}, 1, gzcrc_regs}
};

/* a row's headroom, as the ledger of the recognizers' integration stands
 * (build/batch/run7/results/K50.md): a row without an entry here is a row whose
 * integration cost has no bound */
static const struct {
    const char* row;
    const char* h;
} ledger[] = {
    {"strlen", "not computed: no host arm or optimized native arm after run 4"},
    {"memcmp", "not computed: no host arm or optimized native arm after run 4"},
    {"strcmp", "not computed: no host arm or optimized native arm after run 4"},
    {"memchr", "not computed: no host arm or optimized native arm after run 4"},
    {"memcpy", "not computed: no host arm or optimized native arm after run 4"},
    {"memmove",
     "not computed: no host arm or optimized native arm after run 4"},
    {"memset", "not computed: no host arm or optimized native arm after run 4"},
    {"exp", "not computed: no host arm or optimized native arm after run 4"},
    {"log", "not computed: no host arm or optimized native arm after run 4"},
    {"pow", "not computed: no host arm or optimized native arm after run 4"},
    {"crc32", "not computed: native -O2 and -O3 controls exist, no host arm"},
    {"adler32", "not computed: native -O2 and -O3 controls exist, no host arm"},
    {"compress2",
     "not computed: native -O2 and -O3 controls exist, no host arm"},
    {"uncompress",
     "not computed: native -O2 and -O3 controls exist, no host arm"},
    {"zstream", "not computed: native -O2 and -O3 controls exist, no host arm"},
    {"sha256", "sha256sum -96 ms (negative): remove the non-hash work"},
    {"md5", "not computed: no optimized native arm"},
    {"sha1", "not computed: no optimized native arm"},
    {"sha512", "not computed: no optimized native arm"},
    {"b2", "not computed: no optimized native arm; the d8 timer times the "
           "block kernel"},
    {"cksum", "not computed: machine r unresolved"},
    {"digest", "sha256sum -96 ms (negative): remove the non-hash work"},
    {"inflate", "not computed: no optimized gzip arm"},
    {"gzcrc", "not computed: no optimized gzip arm"}
};

static int failed, passed;

static void check(int ok, const char* what, const char* row, int arch) {
    if (ok)
        passed++;
    else
        failed++;
    printf(
        "%s prim-rows %s %s%s%s\n", ok ? "PASS" : "FAIL", what, row,
        arch >= 0 ? " " : "",
        arch < 0         ? ""
        : arch == KB_X86 ? "x86"
                         : "a64"
    );
}

static struct kb_cpu* make(int arch) {
    struct kb_cpu* cpu = calloc(1, sizeof *cpu);
    cpu->arch = arch;
    if (!kb_map(cpu, STACK, 2 * PAGE, KB_R | KB_W) ||
        !kb_map(cpu, DATA, 2 * PAGE, KB_R | KB_W))
        exit(2);
    uint8_t fill[2 * PAGE];
    memset(fill, 0x41, sizeof fill);
    kb_write(cpu, DATA, fill, sizeof fill);
    uint64_t want = 0x100, ret = 0x1234;
    kb_write(cpu, DATA + 0x10, &want, 8);
    if (arch == KB_X86) {
        cpu->r[4] = STACK + PAGE - 16;
        kb_write(cpu, cpu->r[4], &ret, 8);
    }
    else
        cpu->r[30] = ret;
    return cpu;
}

/* every register the guest can see, and the bytes of both mappings */
static uint64_t state(struct kb_cpu* cpu) {
    uint8_t buf[2 * PAGE];
    uint64_t h = KB_FNV0;
    h = kb_fnv(h, (const uint8_t*) cpu->r, sizeof cpu->r);
    h = kb_fnv(h, (const uint8_t*) cpu->x, sizeof cpu->x);
    h = kb_fnv(h, (const uint8_t*) &cpu->pc, sizeof cpu->pc);
    h = kb_fnv(h, (const uint8_t*) &cpu->mxcsr, sizeof cpu->mxcsr);
    h = kb_fnv(h, (const uint8_t*) &cpu->fpcr, sizeof cpu->fpcr);
    h = kb_fnv(h, (const uint8_t*) &cpu->n, 5 * sizeof cpu->n);
    kb_read(cpu, STACK, buf, sizeof buf);
    h = kb_fnv(h, buf, sizeof buf);
    kb_read(cpu, DATA, buf, sizeof buf);
    return kb_fnv(h, buf, sizeof buf);
}

static int id_of(const char* row) {
    for (int i = 1; i < kb_prim_rows(); i++)
        if (!strcmp(kb_prim_row(i)->name ? kb_prim_row(i)->name : "", row))
            return i;
    return 0;
}

static void gave_up(int id, const struct tc* t, int arch, const char* label) {
    struct kb_cpu* cpu = make(arch);
    uint64_t next = 0;
    for (int i = 0; i < 6; i++)
        cpu->r[arch == KB_X86 ? x86_arg[i] : i] = t->arg[i];
    if (t->extra) t->extra(cpu);
    uint64_t before = state(cpu);
    int k = kb_prim(cpu, id | t->mode << 8, &next);
    check(k == 0 && state(cpu) == before, "gave-up", label, arch);
    free(cpu);
}

static void rows_table(void) {
    int copies = 0, saves = 0;
    for (int i = 1; i < kb_prim_rows(); i++) {
        const struct kb_prim_row* r = kb_prim_row(i);
        const char* n = kb_prim_name(i);
        int stream_tail = !r->name && n;
        check(n && *n, "has a name", n ? n : "?", -1);
        if (stream_tail) continue;
        check(r->run && r->identify, "has identify and run", r->name, -1);
        check(
            !r->save == !r->adopt, "save and adopt come together", r->name, -1
        );
        check(
            r->fx != KB_FX_HOST || r->fork != KB_FORK_NONE,
            "host state says what a fork does", r->name, -1
        );
        copies += r->fork == KB_FORK_COPY;
        saves += r->save != NULL;
        int dup = 0, led = 0;
        for (int j = 1; j < kb_prim_rows(); j++)
            dup += j != i && kb_prim_row(j)->name &&
                   !strcmp(kb_prim_row(j)->name, r->name);
        check(!dup, "name is unique", r->name, -1);
        for (size_t j = 0; j < sizeof ledger / sizeof *ledger; j++)
            led += !strcmp(ledger[j].row, r->name);
        check(led == 1, "has one headroom entry", r->name, -1);
    }
    check(copies && saves, "a copied state has a save", "table", -1);
#ifdef KB_ZLIB
    for (size_t j = 0; j < sizeof ledger / sizeof *ledger; j++)
        check(
            id_of(ledger[j].row), "headroom entry names a row", ledger[j].row,
            -1
        );
#endif
}

/* zeros are no row's code, and an unmapped pc is no row's either */
static void identify_none(int arch) {
    struct kb_cpu* cpu = make(arch);
    check(
        !kb_prim_at(cpu, DATA + 0x800) && !kb_prim_at(cpu, HOLE + 0x800),
        "identifies no code", "any", arch
    );
    free(cpu);
}

int main(void) {
    kb_log_init(0);
    rows_table();
    for (int arch = 0; arch <= KB_A64; arch++) {
        identify_none(arch);
        for (size_t c = 0; c < sizeof cases / sizeof *cases; c++) {
            const struct tc* t = &cases[c];
            int id = id_of(t->row);
            if (!id) continue; /* a build without the zlib rows */
            if (t->x86_only && arch != KB_X86) continue;
            char label[48];
            snprintf(
                label, sizeof label, "%s%s", t->row,
                t->mode ? (t->mode & KB_HD_UPDATE ? " update" : " finish") : ""
            );
            gave_up(id, t, arch, label);
        }
        /* every stream entry, with a stream struct that is not mapped */
#ifdef KB_ZLIB
        int zs = id_of("zstream");
        for (int e = 0; zs && e < KB_ZS_N; e++) {
            struct tc t = {
                "zstream", 16 | 1, {HOLE, HOLE, HOLE, HOLE, HOLE}, 0, NULL
            };
            gave_up(zs + e, &t, arch, kb_zs_name[e]);
        }
#endif
    }
    printf("prim-rows: %d passed, %d failed\n", passed, failed);
    return failed != 0;
}
