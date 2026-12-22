#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#if defined(__linux__)
    #include <sys/sysinfo.h>
#endif

#include "../../../src/gmux/katybug/kb.h"

static int calls;

static void* refuse(size_t n, size_t size) {
    (void) n;
    (void) size;
    calls++;
    return NULL;
}

/* a pack that makes `yield` chunks of 8 bytes and then answers `then` */
static int packs, yield, then;

int refuse_pack(
    struct kb_cpu* cpu, int (*want)(uint64_t pc), uint64_t* at, uint8_t** out,
    size_t* n
) {
    (void) cpu;
    (void) want;
    if (!*at) packs++;
    *out = NULL, *n = 0;
    if (*at >= (uint64_t) yield) return then;
    *out = malloc(8), *n = 8;
    (*at)++;
    return 1;
}

#if defined(__linux__)
/* the machine fork.c sizes its packed table against; unset, the call fails */
static struct sysinfo machine;

static int fake_sysinfo(struct sysinfo* si) {
    if (!machine.mem_unit) return -1;
    *si = machine;
    return 0;
}
    #define sysinfo(si) fake_sysinfo(si)
#endif
#define calloc refuse
#define kb_persist_pack refuse_pack
#include "../../../src/gmux/katybug/fork.c"
#undef calloc
#undef kb_persist_pack

static struct kb_cpu cpu;

int main(void) {
    for (uint64_t pc = 1; pc <= 1000; pc++) hint_add(pc * 4);
    if (calls != 1) {
        printf(
            "fork-hints: %d calloc calls after a refused first growth, want "
            "1\n",
            calls
        );
        return 1;
    }
    hint_n = 1;
    uint64_t key[4] = {1, 0, 0, hint_n};
    then = -1;
    for (int i = 0; i < 3; i++) pack_for(&cpu, key);
    if (packs != 1) {
        printf(
            "fork-hints: %d packs for one key after a refused pack, want 1\n",
            packs
        );
        return 1;
    }
    key[0] = 2;
    pack_for(&cpu, key);
    if (packs != 2) {
        printf("fork-hints: %d packs after the key moved, want 2\n", packs);
        return 1;
    }
    yield = 3, then = 0, key[0] = 3;
    for (int i = 0; i < 2; i++) pack_for(&cpu, key);
    if (packs != 3 || packed_n != 3) {
        printf(
            "fork-hints: %d packs and %zu chunks for one key, want 3 and 3\n",
            packs, (size_t) packed_n
        );
        return 1;
    }
    yield = 2, then = -1, key[0] = 4;
    pack_for(&cpu, key);
    if (packs != 4 || packed_n != 2) {
        printf(
            "fork-hints: %d packs and %zu chunks after a refusal, want 4 and "
            "2\n",
            packs, (size_t) packed_n
        );
        return 1;
    }
#if defined(__linux__)
    /* a machine of 1,280 bytes lets the table hold 20, so 8-byte chunks stop
     * at the third; with no memory free there are none */
    machine.mem_unit = 1, machine.totalram = 1280, machine.freeram = 1ul << 30;
    yield = 5, then = 0, key[0] = 5;
    pack_for(&cpu, key);
    if (packed_n != 3) {
        printf("fork-hints: %zu chunks on a small machine, want 3\n", packed_n);
        return 1;
    }
    machine.freeram = 0, key[0] = 6;
    pack_for(&cpu, key);
    if (packed_n != 0) {
        printf(
            "fork-hints: %zu chunks with no memory free, want 0\n", packed_n
        );
        return 1;
    }
#endif
    puts("fork-hints ok");
    return 0;
}
