#include <stdio.h>
#include <stdlib.h>

static int calls;

static void* refuse(size_t n, size_t size) {
    (void) n;
    (void) size;
    calls++;
    return NULL;
}

#define calloc refuse
#include "../../../src/gmux/katybug/fork.c"
#undef calloc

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
    puts("fork-hints ok");
    return 0;
}
