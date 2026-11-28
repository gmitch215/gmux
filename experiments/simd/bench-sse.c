#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <time.h>

#include "kb.h"

uint64_t kb_load(struct kb_cpu* cpu, uint64_t va, int w) {
    (void) cpu, (void) va, (void) w;
    return 0;
}
void kb_store(struct kb_cpu* cpu, uint64_t va, uint64_t v, int w) {
    (void) cpu, (void) va, (void) v, (void) w;
}
void kb_fxsave(struct kb_cpu* cpu, uint64_t at) {
    (void) cpu, (void) at;
}
void kb_fxrstor(struct kb_cpu* cpu, uint64_t at) {
    (void) cpu, (void) at;
}

struct form {
    const char* name;
    int pre, op, ext, op3, reg, rm;
};

static int (*volatile call)(struct kb_cpu*, const struct kb_ins*) = kb_sse;

int main(int argc, char** argv) {
    long n = argc > 1 ? atol(argv[1]) : 20000000;
    static const struct form forms[] = {
        {"paddd", 0x66, 0xfe, 0, 0, 0, 1},
        {"pxor", 0x66, 0xef, 0, 0, 0, 1},
        {"por", 0x66, 0xeb, 0, 0, 0, 1},
        {"pslld $7", 0x66, 0x72, 7, 0, 6, 0},
        {"psrld $25", 0x66, 0x72, 25, 0, 2, 0},
        {"pshufd $0x39", 0x66, 0x70, 0x39, 0, 0, 1},
        {"paddusb", 0x66, 0xdc, 0, 0, 0, 1},
        {"pcmpeqb", 0x66, 0x74, 0, 0, 0, 1},
        {"pminub", 0x66, 0xda, 0, 0, 0, 1},
        {"punpcklbw", 0x66, 0x60, 0, 0, 0, 1},
        {"movdqa", 0x66, 0x6f, 0, 0, 0, 1},
        {"pmovmskb", 0x66, 0xd7, 0, 0, 0, 1},
        {"addsd", 0xf2, 0x58, 0, 0, 0, 1},
        {"pshufb", 0x66, 0x38, 0, 0x00, 0, 1},
        {"pmulld", 0x66, 0x38, 0, 0x40, 0, 1},
        {"pminud", 0x66, 0x38, 0, 0x3b, 0, 1},
        {"pclmulqdq $0", 0x66, 0x3a, 0, 0x44, 0, 1},
    };
    struct kb_cpu* cpu = calloc(1, sizeof *cpu);
    for (int i = 0; i < 16; i++) {
        cpu->x[i][0] = 0x0123456789abcdefull * (uint64_t) (i + 1);
        cpu->x[i][1] = 0xfedcba9876543210ull ^ (uint64_t) i;
    }
    for (size_t f = 0; f < sizeof forms / sizeof *forms; f++) {
        const struct form* m = &forms[f];
        struct kb_ins x = {
            .op = KB_SSE,
            .w = 4,
            .a = (uint8_t) m->reg,
            .b = 0,
            .c = (uint8_t) m->rm
        };
        x.imm = (int64_t) m->op | ((int64_t) m->pre << 8) |
                ((int64_t) m->ext << 16) | ((int64_t) m->op3 << 24);
        struct timespec t0, t1;
        for (long i = 0; i < n / 10; i++) call(cpu, &x);
        clock_gettime(CLOCK_MONOTONIC, &t0);
        for (long i = 0; i < n; i++) call(cpu, &x);
        clock_gettime(CLOCK_MONOTONIC, &t1);
        double ns = ((double) (t1.tv_sec - t0.tv_sec) * 1e9 +
                     (double) (t1.tv_nsec - t0.tv_nsec)) /
                    (double) n;
        printf("%s\t%.2f\n", m->name, ns);
    }
    return 0;
}
