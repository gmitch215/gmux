#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>

#include "../../../src/gmux/katybug/kb.h"

/* a no-MMU guest has no free block of 8 MiB, so no request of 512 KiB or more
 * may be made */
#define LIMIT (512u << 10)

static int refused;

static void* lim_malloc(size_t n) {
    if (n >= LIMIT) return refused++, NULL;
    return malloc(n);
}

static void* lim_calloc(size_t a, size_t b) {
    if (a * b >= LIMIT) return refused++, NULL;
    return calloc(a, b);
}

static void* lim_realloc(void* p, size_t n) {
    if (n >= LIMIT) return refused++, NULL;
    return realloc(p, n);
}

#define malloc lim_malloc
#define calloc lim_calloc
#define realloc lim_realloc
#include "../../../src/gmux/katybug/persist.c"
#undef malloc
#undef calloc
#undef realloc

#define BLOCKS 40000
#define BIG 123
#define BIG_INS 17000

static struct kb_cpu cpu;
static struct kb_block blocks[BLOCKS];
static uint8_t seen[BLOCKS];

static int fail(const char* what, uint64_t got, uint64_t want) {
    printf(
        "persist-pack: %s %llu, want %llu\n", what, (unsigned long long) got,
        (unsigned long long) want
    );
    return 1;
}

int main(void) {
    for (int i = 0; i < BLOCKS; i++) {
        struct kb_block* b = &blocks[i];
        uint64_t pc = 0x1000 + 16ull * (uint64_t) i;
        b->pc = pc, b->n = i == BIG ? BIG_INS : 3;
        b->ins = calloc(1, sizeof *b->ins * (size_t) b->n);
        b->seg = malloc(2 * sizeof *b->seg);
        if (!b->ins || !b->seg)
            return fail("setup refused at block", (uint64_t) i, 0);
        b->seg[0] = pc, b->seg[1] = pc + 16, b->nseg = 1;
        b->hashed = 1, b->code = pc;
        uint32_t k = (uint32_t) (pc >> 4) & 4095;
        b->chain = cpu.cache[k], cpu.cache[k] = b;
    }
    uint64_t at = 0, bytes = 0, biggest = 0, packed_blocks = 0;
    uint8_t* out;
    size_t n;
    int chunks = 0, r;
    while ((r = kb_persist_pack(&cpu, NULL, &at, &out, &n)) > 0) {
        uint32_t count;
        memcpy(&count, out + 4, 4);
        packed_blocks += count, bytes += n, chunks++;
        if (n > biggest) biggest = n;
        if (n > PACK_CHUNK && count != 1)
            return fail("blocks in an oversize chunk", count, 1);
        kb_persist_adopt(&cpu, out, n);
    }
    if (r) return fail("pack result", (uint64_t) (int64_t) r, 0);
    if (bytes <= 4198400) return fail("bytes packed", bytes, 4198401);
    if (refused) return fail("refused requests", (uint64_t) refused, 0);
    if (packed_blocks != BLOCKS)
        return fail("blocks packed", packed_blocks, BLOCKS);
    uint64_t adopted = 0;
    for (struct table* t = cpu.persist; t; t = t->more) {
        adopted += (uint64_t) t->count;
        for (int i = 0; i < t->count; i++) {
            uint64_t k = (t->rec[i].pc - 0x1000) / 16;
            if (k >= BLOCKS || seen[k]++)
                return fail("a block twice or unknown", k, 0);
            if (t->rec[i].n != (k == BIG ? BIG_INS : 3))
                return fail("a record's ops", t->rec[i].n, 3);
        }
    }
    if (adopted != BLOCKS) return fail("blocks adopted", adopted, BLOCKS);
    if (biggest < BIG_INS * sizeof(struct kb_ins))
        return fail("largest chunk", biggest, BIG_INS * sizeof(struct kb_ins));
    fprintf(
        stderr, "%llu bytes in %d chunks, largest %llu\n",
        (unsigned long long) bytes, chunks, (unsigned long long) biggest
    );
    puts("persist-pack ok");
    return 0;
}
