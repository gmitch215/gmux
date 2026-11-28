#include <emmintrin.h>
#include <stdint.h>
#include <stdio.h>
#include <stdlib.h>
#include <string.h>

static inline __m128i rotl(__m128i v, int n) {
    return _mm_or_si128(_mm_slli_epi32(v, n), _mm_srli_epi32(v, 32 - n));
}

#define ROUND(a, b, c, d)                                                      \
    do {                                                                       \
        a = _mm_add_epi32(a, b);                                               \
        d = rotl(_mm_xor_si128(d, a), 16);                                     \
        c = _mm_add_epi32(c, d);                                               \
        b = rotl(_mm_xor_si128(b, c), 12);                                     \
        a = _mm_add_epi32(a, b);                                               \
        d = rotl(_mm_xor_si128(d, a), 8);                                      \
        c = _mm_add_epi32(c, d);                                               \
        b = rotl(_mm_xor_si128(b, c), 7);                                      \
    } while (0)

/* one 64-byte block of the keystream, rows kept in four registers */
static void block(const uint32_t in[16], uint32_t out[16]) {
    __m128i a0 = _mm_loadu_si128((const __m128i*) in);
    __m128i b0 = _mm_loadu_si128((const __m128i*) (in + 4));
    __m128i c0 = _mm_loadu_si128((const __m128i*) (in + 8));
    __m128i d0 = _mm_loadu_si128((const __m128i*) (in + 12));
    __m128i a = a0, b = b0, c = c0, d = d0;
    for (int i = 0; i < 10; i++) {
        ROUND(a, b, c, d);
        b = _mm_shuffle_epi32(b, 0x39);
        c = _mm_shuffle_epi32(c, 0x4e);
        d = _mm_shuffle_epi32(d, 0x93);
        ROUND(a, b, c, d);
        b = _mm_shuffle_epi32(b, 0x93);
        c = _mm_shuffle_epi32(c, 0x4e);
        d = _mm_shuffle_epi32(d, 0x39);
    }
    _mm_storeu_si128((__m128i*) out, _mm_add_epi32(a, a0));
    _mm_storeu_si128((__m128i*) (out + 4), _mm_add_epi32(b, b0));
    _mm_storeu_si128((__m128i*) (out + 8), _mm_add_epi32(c, c0));
    _mm_storeu_si128((__m128i*) (out + 12), _mm_add_epi32(d, d0));
}

#ifndef BLOCKS
    #define BLOCKS 1000000
#endif

int main(int argc, char** argv) {
    long blocks = argc > 1 ? atol(argv[1]) : BLOCKS;
    static const uint32_t rfc[16] = {
        0x61707865, 0x3320646e, 0x79622d32, 0x6b206574, 0x03020100, 0x07060504,
        0x0b0a0908, 0x0f0e0d0c, 0x13121110, 0x17161514, 0x1b1a1918, 0x1f1e1d1c,
        0x00000001, 0x09000000, 0x4a000000, 0x00000000
    };
    uint32_t state[16], out[16], fold[16] = {0};
    memcpy(state, rfc, sizeof state);
    block(state, out);
    /* RFC 8439 section 2.3.2: the first output word */
    if (out[0] != 0xe4e7f110u || out[15] != 0x4e3c50a2u) {
        puts("chacha20: test vector mismatch");
        return 1;
    }
    for (long n = 0; n < blocks; n++) {
        state[12] = (uint32_t) n;
        block(state, out);
        for (int i = 0; i < 16; i++) fold[i] ^= out[i] + (uint32_t) n;
    }
    printf("chacha20 %ld", blocks);
    for (int i = 0; i < 16; i++) printf(" %08x", fold[i]);
    putchar('\n');
    return 0;
}
