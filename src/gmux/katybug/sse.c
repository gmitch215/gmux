#include <math.h>
#include <string.h>

#include "kb.h"

/* -DKB_VEC=0 keeps the scalar lane loops under clang too */
#ifndef KB_VEC
    #ifdef __clang__
        #define KB_VEC 1
    #else
        #define KB_VEC 0
    #endif
#endif

#if KB_VEC
typedef uint8_t u8x16 __attribute__((vector_size(16)));
typedef int8_t i8x16 __attribute__((vector_size(16)));
typedef uint16_t u16x8 __attribute__((vector_size(16)));
typedef int16_t i16x8 __attribute__((vector_size(16)));
typedef uint32_t u32x4 __attribute__((vector_size(16)));
typedef int32_t i32x4 __attribute__((vector_size(16)));
#endif

typedef union {
    uint64_t q[2];
    uint32_t d[4];
    uint16_t w[8];
    uint8_t b[16];
#if KB_VEC
    u8x16 vb;
    i8x16 vsb;
    u16x8 vw;
    i16x8 vsw;
    u32x4 vd;
    i32x4 vsd;
#endif
} v128;

static v128 xload(struct kb_cpu* cpu, const struct kb_ins* x, int bytes) {
    v128 v = {{0, 0}};
    if (x->c & 0x80) {
        uint64_t a = cpu->r[x->b];
        if (bytes >= 8)
            v.q[0] = kb_load(cpu, a, 8);
        else
            v.q[0] = kb_load(cpu, a, bytes);
        if (bytes == 16 && !cpu->fault) v.q[1] = kb_load(cpu, a + 8, 8);
    }
    else
        memcpy(&v, cpu->x[x->c & 15], 16);
    return v;
}

static void xstore(
    struct kb_cpu* cpu, const struct kb_ins* x, v128 v, int bytes
) {
    if (x->c & 0x80) {
        uint64_t a = cpu->r[x->b];
        kb_store(cpu, a, v.q[0], bytes >= 8 ? 8 : bytes);
        if (bytes == 16 && !cpu->fault) kb_store(cpu, a + 8, v.q[1], 8);
    }
    else if (bytes == 16)
        memcpy(cpu->x[x->c & 15], &v, 16);
    else if (bytes == 8)
        cpu->x[x->c & 15][0] = v.q[0];
    else
        cpu->x[x->c & 15][0] =
            (cpu->x[x->c & 15][0] & ~0xffffffffull) | (v.q[0] & 0xffffffff);
}

/* the r/m operand as a GPR (for movd/movq, cvtsi2sd and friends) */
static uint64_t gpr_or_mem(
    struct kb_cpu* cpu, const struct kb_ins* x, int bytes
) {
    if (x->c & 0x80) return kb_load(cpu, cpu->r[x->b], bytes);
    uint64_t v = cpu->r[x->c & 15];
    return bytes == 8 ? v : v & 0xffffffffull;
}

static double d(uint64_t q) {
    double v;
    memcpy(&v, &q, 8);
    return v;
}
static uint64_t q(double v) {
    uint64_t r;
    memcpy(&r, &v, 8);
    return r;
}
static float f(uint32_t u) {
    float v;
    memcpy(&v, &u, 4);
    return v;
}
static uint32_t u(float v) {
    uint32_t r;
    memcpy(&r, &v, 4);
    return r;
}

static void compare(struct kb_cpu* cpu, double a, double b) {
    cpu->n = cpu->v = 0;
    if (isnan(a) || isnan(b))
        cpu->z = cpu->p = cpu->c = 1;
    else {
        cpu->z = a == b;
        cpu->p = 0;
        cpu->c = a < b;
    }
}

/* truncating conversion with x86's integer indefinite for NaN and out of range
 */
static int64_t trunc_to(double v, int w) {
    double lim = w == 8 ? 9223372036854775808.0 : 2147483648.0;
    if (isnan(v) || v >= lim || v < -lim) return w == 8 ? INT64_MIN : INT32_MIN;
    return (int64_t) v;
}

/* SSE arithmetic at the bit level for NaNs, which host floats (ARM, wasm) do
   not propagate the x86 way: a NaN operand comes back quieted (the
   destination's first), min/max return the source untouched when either is NaN,
   and an invalid result is the negative default NaN */
static uint64_t op64(int op, uint64_t a, uint64_t b) {
    double x = d(a), y = d(b);
    const uint64_t quiet = 1ull << 51, dflt = 0xfff8000000000000ull;
    if (op == 0x5d) return x < y ? a : b;
    if (op == 0x5f) return x > y ? a : b;
    if (op == 0x51) {
        if (isnan(y)) return b | quiet;
        return y < 0 ? dflt : q(sqrt(y));
    }
    if (isnan(x)) return a | quiet;
    if (isnan(y)) return b | quiet;
    double r = op == 0x58   ? x + y
               : op == 0x59 ? x * y
               : op == 0x5c ? x - y
                            : x / y;
    return isnan(r) ? dflt : q(r);
}

static uint32_t op32(int op, uint32_t a, uint32_t b) {
    float x = f(a), y = f(b);
    const uint32_t quiet = 1u << 22, dflt = 0xffc00000u;
    if (op == 0x5d) return x < y ? a : b;
    if (op == 0x5f) return x > y ? a : b;
    if (op == 0x51) {
        if (isnan(y)) return b | quiet;
        return y < 0 ? dflt : u(sqrtf(y));
    }
    if (isnan(x)) return a | quiet;
    if (isnan(y)) return b | quiet;
    float r = op == 0x58   ? x + y
              : op == 0x59 ? x * y
              : op == 0x5c ? x - y
                           : x / y;
    return isnan(r) ? dflt : u(r);
}

static v128 lanes32(v128 a, v128 b, int op) {
    v128 r = {{0, 0}};
#if KB_VEC
    switch (op) {
        case 0xfe: r.vd = a.vd + b.vd; break;
        case 0xfa: r.vd = a.vd - b.vd; break;
        case 0x66: r.vd = (u32x4) (a.vsd > b.vsd); break;
        case 0x76: r.vd = (u32x4) (a.vd == b.vd); break;
    }
#else
    for (int i = 0; i < 4; i++) {
        uint32_t x = a.d[i], y = b.d[i];
        switch (op) {
            case 0xfe: r.d[i] = x + y; break;
            case 0xfa: r.d[i] = x - y; break;
            case 0x66: r.d[i] = (int32_t) x > (int32_t) y ? ~0u : 0; break;
            case 0x76: r.d[i] = x == y ? ~0u : 0; break;
        }
    }
#endif
    return r;
}

#if !KB_VEC
static int sat(int v, int lo, int hi) {
    return v < lo ? lo : v > hi ? hi : v;
}
#endif

static v128 lanes8(v128 a, v128 b, int op) {
    v128 r = {{0, 0}};
#if KB_VEC
    switch (op) {
        case 0x74: r.vb = (u8x16) (a.vb == b.vb); break;
        case 0x64: r.vb = (u8x16) (a.vsb > b.vsb); break;
        case 0xfc: r.vb = a.vb + b.vb; break;
        case 0xf8: r.vb = a.vb - b.vb; break;
        case 0xda: r.vb = __builtin_elementwise_min(a.vb, b.vb); break;
        case 0xde: r.vb = __builtin_elementwise_max(a.vb, b.vb); break;
        case 0xdc: r.vb = __builtin_elementwise_add_sat(a.vb, b.vb); break;
        case 0xd8: r.vb = __builtin_elementwise_sub_sat(a.vb, b.vb); break;
        case 0xec: r.vsb = __builtin_elementwise_add_sat(a.vsb, b.vsb); break;
        case 0xe8: r.vsb = __builtin_elementwise_sub_sat(a.vsb, b.vsb); break;
        case 0xe0: r.vb = (a.vb | b.vb) - ((a.vb ^ b.vb) >> 1); break;
    }
#else
    for (int i = 0; i < 16; i++) {
        uint8_t x = a.b[i], y = b.b[i];
        switch (op) {
            case 0x74: r.b[i] = x == y ? 0xff : 0; break;
            case 0x64: r.b[i] = (int8_t) x > (int8_t) y ? 0xff : 0; break;
            case 0xfc: r.b[i] = (uint8_t) (x + y); break;
            case 0xf8: r.b[i] = (uint8_t) (x - y); break;
            case 0xda: r.b[i] = x < y ? x : y; break;
            case 0xde: r.b[i] = x > y ? x : y; break;
            case 0xdc: r.b[i] = (uint8_t) sat(x + y, 0, 255); break;
            case 0xd8: r.b[i] = (uint8_t) sat(x - y, 0, 255); break;
            case 0xec:
                r.b[i] = (uint8_t) sat((int8_t) x + (int8_t) y, -128, 127);
                break;
            case 0xe8:
                r.b[i] = (uint8_t) sat((int8_t) x - (int8_t) y, -128, 127);
                break;
            case 0xe0: r.b[i] = (uint8_t) ((x + y + 1) >> 1); break;
        }
    }
#endif
    return r;
}

static v128 lanes16(v128 a, v128 b, int op) {
    v128 r = {{0, 0}};
    /* the high halves of the products stay scalar in both builds */
    if (op == 0xe4 || op == 0xe5) {
        for (int i = 0; i < 8; i++)
            r.w[i] = op == 0xe4
                         ? (uint16_t) (((uint32_t) a.w[i] * b.w[i]) >> 16)
                         : (uint16_t) (((int32_t) (int16_t) a.w[i] *
                                        (int16_t) b.w[i]) >>
                                       16);
        return r;
    }
#if KB_VEC
    switch (op) {
        case 0x75: r.vw = (u16x8) (a.vw == b.vw); break;
        case 0x65: r.vw = (u16x8) (a.vsw > b.vsw); break;
        case 0xfd: r.vw = a.vw + b.vw; break;
        case 0xf9: r.vw = a.vw - b.vw; break;
        case 0xdd: r.vw = __builtin_elementwise_add_sat(a.vw, b.vw); break;
        case 0xd9: r.vw = __builtin_elementwise_sub_sat(a.vw, b.vw); break;
        case 0xed: r.vsw = __builtin_elementwise_add_sat(a.vsw, b.vsw); break;
        case 0xe9: r.vsw = __builtin_elementwise_sub_sat(a.vsw, b.vsw); break;
        case 0xd5: r.vw = a.vw * b.vw; break;
        case 0xea: r.vsw = __builtin_elementwise_min(a.vsw, b.vsw); break;
        case 0xee: r.vsw = __builtin_elementwise_max(a.vsw, b.vsw); break;
        case 0xe3: r.vw = (a.vw | b.vw) - ((a.vw ^ b.vw) >> 1); break;
    }
#else
    for (int i = 0; i < 8; i++) {
        uint16_t x = a.w[i], y = b.w[i];
        int16_t sx = (int16_t) x, sy = (int16_t) y;
        switch (op) {
            case 0x75: r.w[i] = x == y ? 0xffff : 0; break;
            case 0x65: r.w[i] = sx > sy ? 0xffff : 0; break;
            case 0xfd: r.w[i] = (uint16_t) (x + y); break;
            case 0xf9: r.w[i] = (uint16_t) (x - y); break;
            case 0xdd: r.w[i] = (uint16_t) sat(x + y, 0, 65535); break;
            case 0xd9: r.w[i] = (uint16_t) sat(x - y, 0, 65535); break;
            case 0xed: r.w[i] = (uint16_t) sat(sx + sy, -32768, 32767); break;
            case 0xe9: r.w[i] = (uint16_t) sat(sx - sy, -32768, 32767); break;
            case 0xd5: r.w[i] = (uint16_t) ((uint32_t) x * y); break;
            case 0xea: r.w[i] = (uint16_t) (sx < sy ? sx : sy); break;
            case 0xee: r.w[i] = (uint16_t) (sx > sy ? sx : sy); break;
            case 0xe3: r.w[i] = (uint16_t) ((x + y + 1) >> 1); break;
        }
    }
#endif
    return r;
}

/* shifts of lanes of width lw by n bits (right logical, right arithmetic, left)
 */
static v128 shift(v128 v, int lw, unsigned n, int kind) {
    v128 r = {{0, 0}};
    unsigned bits = 8u * (unsigned) lw;
    if (n >= bits) {
        if (kind != 1) return r;
        n = bits - 1;
    }
#if KB_VEC
    if (lw == 2)
        r.vw = kind == 0   ? v.vw >> n
               : kind == 2 ? v.vw << n
                           : (u16x8) (v.vsw >> n);
    else if (lw == 4)
        r.vd = kind == 0   ? v.vd >> n
               : kind == 2 ? v.vd << n
                           : (u32x4) (v.vsd >> n);
    else
#else
    if (lw == 2) {
        for (int i = 0; i < 8; i++)
            r.w[i] = kind == 0   ? (uint16_t) (v.w[i] >> n)
                     : kind == 2 ? (uint16_t) (v.w[i] << n)
                                 : (uint16_t) ((int16_t) v.w[i] >> n);
    }
    else if (lw == 4) {
        for (int i = 0; i < 4; i++)
            r.d[i] = kind == 0   ? v.d[i] >> n
                     : kind == 2 ? v.d[i] << n
                                 : (uint32_t) ((int32_t) v.d[i] >> n);
    }
    else
#endif
        for (int i = 0; i < 2; i++)
            r.q[i] = kind == 0   ? v.q[i] >> n
                     : kind == 2 ? v.q[i] << n
                                 : (uint64_t) ((int64_t) v.q[i] >> n);
    return r;
}

static v128 byteshift(v128 v, unsigned n, int left) {
    v128 r = {{0, 0}};
    if (n > 16) n = 16;
    if (left)
        memcpy(r.b + n, v.b, 16 - n);
    else
        memcpy(r.b, v.b + n, 16 - n);
    return r;
}

static uint32_t lane(v128 v, int i) {
    return v.d[i];
}
static void setlane(v128* v, int i, uint32_t x) {
    v->d[i] = x;
}

static int16_t sat16(int v) {
    return (int16_t) (v < -32768 ? -32768 : v > 32767 ? 32767 : v);
}

/* the destination's pairs fill the low half, the source's the high half */
static v128 hop(v128 a, v128 b, int lw, int sub, int saturate) {
    v128 r = {{0, 0}};
    int half = 8 / lw;
    for (int h = 0; h < 2; h++) {
        v128 s = h ? b : a;
        for (int i = 0; i < half; i++) {
            if (lw == 2) {
                int p = (int16_t) s.w[2 * i], n = (int16_t) s.w[2 * i + 1];
                int v = sub ? p - n : p + n;
                r.w[h * half + i] = (uint16_t) (saturate ? sat16(v) : v);
            }
            else
                r.d[h * half + i] = sub ? s.d[2 * i] - s.d[2 * i + 1]
                                        : s.d[2 * i] + s.d[2 * i + 1];
        }
    }
    return r;
}

/* pmovsx and pmovzx */
static v128 extend(v128 s, int from, int to, int sign) {
    v128 r = {{0, 0}};
    for (int i = 0; i < 16 / to; i++) {
        uint64_t v = 0;
        memcpy(&v, s.b + i * from, (size_t) from);
        if (sign)
            v = (uint64_t) ((int64_t) (v << (64 - 8 * from)) >>
                            (64 - 8 * from));
        memcpy(r.b + i * to, &v, (size_t) to);
    }
    return r;
}

/* modes 0 nearest even, 1 down, 2 up, 3 toward zero; a NaN comes back quieted
 */
static uint64_t round64(uint64_t a, int mode) {
    double v = d(a);
    if (isnan(v)) return a | (1ull << 51);
    return q(
        mode == 0   ? nearbyint(v)
        : mode == 1 ? floor(v)
        : mode == 2 ? ceil(v)
                    : trunc(v)
    );
}
static uint32_t round32(uint32_t a, int mode) {
    float v = f(a);
    if (isnan(v)) return a | (1u << 22);
    return u(
        mode == 0   ? nearbyintf(v)
        : mode == 1 ? floorf(v)
        : mode == 2 ? ceilf(v)
                    : truncf(v)
    );
}

/* the carry-less product of two 64-bit values */
static v128 clmul(uint64_t a, uint64_t b) {
    uint64_t lo = 0, hi = 0;
    for (int i = 0; i < 64; i++) {
        uint64_t m = -((b >> i) & 1);
        lo ^= (a << i) & m;
        if (i) hi ^= (a >> (64 - i)) & m;
    }
    return (v128){{lo, hi}};
}

/* imm bits 24 to 31 hold the third opcode byte; the low byte is 0x38 or 0x3a,
   or ptest 0x2e, pextr 0x7e and pinsr 0xc4, which the lifter knows effects of
 */
static int sse4(struct kb_cpu* cpu, const struct kb_ins* x, int op, int ext) {
    int op3 = (int) ((x->imm >> 24) & 0xff);
    int esc = op == 0x38 || op == 0x2e ? 0x38 : 0x3a;
    uint64_t* dst = cpu->x[x->a & 15];
    v128 dv, s, r = {{0, 0}};
    memcpy(&dv, dst, 16);
#define PUT(v)                                                                 \
    do {                                                                       \
        if (!cpu->fault) memcpy(dst, &(v), 16);                                \
    } while (0)
    if (esc == 0x38) {
        if ((op3 >= 0x20 && op3 <= 0x25) || (op3 >= 0x30 && op3 <= 0x35)) {
            static const uint8_t from[6] = {1, 1, 1, 2, 2, 4},
                                 to[6] = {2, 4, 8, 4, 8, 8};
            int k = op3 & 7;
            s = xload(cpu, x, 16 / to[k] * from[k]);
            r = extend(s, from[k], to[k], op3 < 0x30);
            PUT(r);
            return 0;
        }
        s = xload(cpu, x, 16);
        switch (op3) {
            case 0x00:
#if KB_VEC && defined(__wasm_simd128__)
                r.vb = (u8x16) __builtin_wasm_swizzle_i8x16(
                    (i8x16) dv.vb, (i8x16) (s.vb & 0x8f)
                );
#else
                for (int i = 0; i < 16; i++)
                    r.b[i] = s.b[i] & 0x80 ? 0 : dv.b[s.b[i] & 15];
#endif
                break;
            case 0x01: r = hop(dv, s, 2, 0, 0); break;
            case 0x02: r = hop(dv, s, 4, 0, 0); break;
            case 0x03: r = hop(dv, s, 2, 0, 1); break;
            case 0x05: r = hop(dv, s, 2, 1, 0); break;
            case 0x06: r = hop(dv, s, 4, 1, 0); break;
            case 0x07: r = hop(dv, s, 2, 1, 1); break;
            case 0x04: /* pmaddubsw: dst unsigned bytes, src signed */
                for (int i = 0; i < 8; i++)
                    r.w[i] = (uint16_t) sat16(
                        dv.b[2 * i] * (int8_t) s.b[2 * i] +
                        dv.b[2 * i + 1] * (int8_t) s.b[2 * i + 1]
                    );
                break;
            case 0x08:
                for (int i = 0; i < 16; i++) {
                    int8_t m = (int8_t) s.b[i];
                    r.b[i] = m < 0 ? (uint8_t) -dv.b[i] : m ? dv.b[i] : 0;
                }
                break;
            case 0x09:
                for (int i = 0; i < 8; i++) {
                    int16_t m = (int16_t) s.w[i];
                    r.w[i] = m < 0 ? (uint16_t) -dv.w[i] : m ? dv.w[i] : 0;
                }
                break;
            case 0x0a:
                for (int i = 0; i < 4; i++) {
                    int32_t m = (int32_t) s.d[i];
                    r.d[i] = m < 0 ? -dv.d[i] : m ? dv.d[i] : 0;
                }
                break;
            case 0x0b:
                for (int i = 0; i < 8; i++)
                    r.w[i] = (uint16_t) (((((int32_t) (int16_t) dv.w[i] *
                                            (int16_t) s.w[i]) >>
                                           14) +
                                          1) >>
                                         1);
                break;
            case 0x10:
                for (int i = 0; i < 16; i++)
                    r.b[i] = cpu->x[0][i / 8] >> (8 * (i & 7) + 7) & 1
                                 ? s.b[i]
                                 : dv.b[i];
                break;
            case 0x14:
                for (int i = 0; i < 4; i++)
                    r.d[i] = cpu->x[0][i / 2] >> (32 * (i & 1) + 31) & 1
                                 ? s.d[i]
                                 : dv.d[i];
                break;
            case 0x15:
                for (int i = 0; i < 2; i++)
                    r.q[i] = cpu->x[0][i] >> 63 ? s.q[i] : dv.q[i];
                break;
            case 0x17: /* ptest */
            {
                if (cpu->fault) return 0;
                cpu->n = cpu->v = cpu->p = 0;
                cpu->z = !((dv.q[0] & s.q[0]) | (dv.q[1] & s.q[1]));
                cpu->c = !((~dv.q[0] & s.q[0]) | (~dv.q[1] & s.q[1]));
                return 0;
            }
            case 0x1c:
                for (int i = 0; i < 16; i++) {
                    int8_t v = (int8_t) s.b[i];
                    r.b[i] = (uint8_t) (v < 0 ? -v : v);
                }
                break;
            case 0x1d:
                for (int i = 0; i < 8; i++) {
                    int v = (int16_t) s.w[i];
                    r.w[i] = (uint16_t) (v < 0 ? -v : v);
                }
                break;
            case 0x1e:
                for (int i = 0; i < 4; i++) {
                    int32_t v = (int32_t) s.d[i];
                    r.d[i] = v < 0 ? 0u - (uint32_t) v : (uint32_t) v;
                }
                break;
            case 0x28:
                for (int i = 0; i < 2; i++)
                    r.q[i] = (uint64_t) ((int64_t) (int32_t) dv.d[2 * i] *
                                         (int32_t) s.d[2 * i]);
                break;
            case 0x29:
                for (int i = 0; i < 2; i++)
                    r.q[i] = dv.q[i] == s.q[i] ? ~0ull : 0;
                break;
            case 0x2b: /* packusdw */
                for (int i = 0; i < 8; i++) {
                    int32_t v = (int32_t) (i < 4 ? dv.d[i] : s.d[i - 4]);
                    r.w[i] = (uint16_t) (v < 0 ? 0 : v > 65535 ? 65535 : v);
                }
                break;
            case 0x38:
                for (int i = 0; i < 16; i++)
                    r.b[i] =
                        (int8_t) dv.b[i] < (int8_t) s.b[i] ? dv.b[i] : s.b[i];
                break;
            case 0x3c:
                for (int i = 0; i < 16; i++)
                    r.b[i] =
                        (int8_t) dv.b[i] > (int8_t) s.b[i] ? dv.b[i] : s.b[i];
                break;
            case 0x3a:
                for (int i = 0; i < 8; i++)
                    r.w[i] = dv.w[i] < s.w[i] ? dv.w[i] : s.w[i];
                break;
            case 0x3e:
                for (int i = 0; i < 8; i++)
                    r.w[i] = dv.w[i] > s.w[i] ? dv.w[i] : s.w[i];
                break;
            case 0x39:
                for (int i = 0; i < 4; i++)
                    r.d[i] =
                        (int32_t) dv.d[i] < (int32_t) s.d[i] ? dv.d[i] : s.d[i];
                break;
            case 0x3d:
                for (int i = 0; i < 4; i++)
                    r.d[i] =
                        (int32_t) dv.d[i] > (int32_t) s.d[i] ? dv.d[i] : s.d[i];
                break;
            case 0x3b:
                for (int i = 0; i < 4; i++)
                    r.d[i] = dv.d[i] < s.d[i] ? dv.d[i] : s.d[i];
                break;
            case 0x3f:
                for (int i = 0; i < 4; i++)
                    r.d[i] = dv.d[i] > s.d[i] ? dv.d[i] : s.d[i];
                break;
            case 0x40:
                for (int i = 0; i < 4; i++) r.d[i] = dv.d[i] * s.d[i];
                break;
            default: return -1;
        }
        PUT(r);
        return 0;
    }
    /* 0f 3a */
    switch (op3) {
        case 0x14:
        case 0x15:
        case 0x16:
        case 0x17: /* pextrb pextrw pextrd pextrq extractps */
        {
            int bytes = op3 == 0x14                ? 1
                        : op3 == 0x15              ? 2
                        : op3 == 0x16 && x->w == 8 ? 8
                                                   : 4;
            uint64_t v = bytes == 1   ? dv.b[ext & 15]
                         : bytes == 2 ? dv.w[ext & 7]
                         : bytes == 4 ? dv.d[ext & 3]
                                      : dv.q[ext & 1];
            if (x->c & 0x80)
                kb_store(cpu, cpu->r[x->b], v, bytes);
            else
                cpu->r[x->c & 15] = v;
            return 0;
        }
        case 0x20:
        case 0x22: /* pinsrb pinsrd pinsrq */
        {
            int bytes = op3 == 0x20 ? 1 : x->w == 8 ? 8 : 4;
            uint64_t v = gpr_or_mem(cpu, x, bytes);
            if (cpu->fault) return 0;
            r = dv;
            if (bytes == 1)
                r.b[ext & 15] = (uint8_t) v;
            else if (bytes == 4)
                r.d[ext & 3] = (uint32_t) v;
            else
                r.q[ext & 1] = v;
            PUT(r);
            return 0;
        }
        case 0x21: /* insertps */
        {
            s = xload(cpu, x, 4);
            uint32_t v = s.d[x->c & 0x80 ? 0 : (ext >> 6) & 3];
            r = dv;
            r.d[(ext >> 4) & 3] = v;
            for (int i = 0; i < 4; i++)
                if ((ext >> i) & 1) r.d[i] = 0;
            PUT(r);
            return 0;
        }
        case 0x0a: /* roundss */
        case 0x0b: /* roundsd */
        {
            int mode = ext & 4 ? (int) (cpu->mxcsr >> 13) & 3 : ext & 3;
            s = xload(cpu, x, op3 == 0x0a ? 4 : 8);
            r = dv;
            if (op3 == 0x0a)
                r.d[0] = round32(s.d[0], mode);
            else
                r.q[0] = round64(s.q[0], mode);
            PUT(r);
            return 0;
        }
        case 0x08: /* roundps */
        case 0x09: /* roundpd */
        {
            int mode = ext & 4 ? (int) (cpu->mxcsr >> 13) & 3 : ext & 3;
            s = xload(cpu, x, 16);
            if (op3 == 0x08)
                for (int i = 0; i < 4; i++) r.d[i] = round32(s.d[i], mode);
            else
                for (int i = 0; i < 2; i++) r.q[i] = round64(s.q[i], mode);
            PUT(r);
            return 0;
        }
        case 0x0c:
        case 0x0d:
        case 0x0e:
        case 0x0f:
        case 0x44: break;
        default: return -1;
    }
    s = xload(cpu, x, 16);
    switch (op3) {
        case 0x0c:
            for (int i = 0; i < 4; i++)
                r.d[i] = (ext >> i) & 1 ? s.d[i] : dv.d[i];
            break;
        case 0x0d:
            for (int i = 0; i < 2; i++)
                r.q[i] = (ext >> i) & 1 ? s.q[i] : dv.q[i];
            break;
        case 0x0e:
            for (int i = 0; i < 8; i++)
                r.w[i] = (ext >> i) & 1 ? s.w[i] : dv.w[i];
            break;
        case 0x0f: /* palignr: dst:src shifted right by ext bytes */
        {
            uint8_t t[32];
            memcpy(t, s.b, 16);
            memcpy(t + 16, dv.b, 16);
            for (int i = 0; i < 16; i++) r.b[i] = i + ext < 32 ? t[i + ext] : 0;
            break;
        }
        default: /* pclmulqdq: bit 0 picks the destination's qword, bit 4 the
                    source's */
            r = clmul(dv.q[ext & 1], s.q[(ext >> 4) & 1]);
            break;
    }
    PUT(r);
    return 0;
#undef PUT
}

/** one SSE/SSE2 instruction; 0, or -1 for one katybug does not know */
int kb_sse(struct kb_cpu* cpu, const struct kb_ins* x) {
    int pre = (int) ((x->imm >> 8) & 0xff), op = (int) (x->imm & 0xff),
        ext = (int) ((x->imm >> 16) & 0xff);
    int rex_w = x->w == 8;
    if ((x->imm >> 24) & 0xff || op == 0x38 || op == 0x3a)
        return sse4(cpu, x, op, ext);
    uint64_t* dst = cpu->x[x->a & 15];
    v128 dv;
    memcpy(&dv, dst, 16);
#define PUT(v)                                                                 \
    do {                                                                       \
        if (!cpu->fault) memcpy(dst, &(v), 16);                                \
    } while (0)
    if (op == 0xae) {
        /* fxsave fxrstor ldmxcsr stmxcsr clflush; lfence mfence sfence (one
         * thread: nothing to order) */
        int reg = x->a & 7;
        uint64_t at = cpu->r[x->b];
        if (pre) return -1;
        if (!(x->c & 0x80)) return reg >= 5 ? 0 : -1;
        switch (reg) {
            case 0: kb_fxsave(cpu, at); return 0;
            case 1: kb_fxrstor(cpu, at); return 0;
            case 2:
                cpu->mxcsr = (uint32_t) kb_load(cpu, at, 4) & 0xffff;
                return 0;
            case 3: kb_store(cpu, at, cpu->mxcsr, 4); return 0;
            case 7: return 0;
        }
        return -1;
    }
    switch (op) {
        case 0x10:
        case 0x28:
        case 0x6f: /* loads: movups movupd movss movsd movaps movapd movdqa
                      movdqu */
            if (op == 0x10 && (pre == 0xf3 || pre == 0xf2)) {
                int bytes = pre == 0xf3 ? 4 : 8;
                v128 s = xload(cpu, x, bytes);
                if (x->c & 0x80) /* from memory: the rest cleared */
                {
                    v128 z = {
                        {s.q[0] & (bytes == 4 ? 0xffffffffull : ~0ull), 0}
                    };
                    PUT(z);
                }
                else if (bytes == 8)
                    dst[0] = s.q[0];
                else
                    dst[0] = (dst[0] & ~0xffffffffull) | (s.q[0] & 0xffffffff);
                return 0;
            }
            if (op == 0x6f && pre == 0) return -1; /* mmx */
            {
                v128 s = xload(cpu, x, 16);
                PUT(s);
            }
            return 0;
        case 0x11:
        case 0x29:
        case 0x7f: /* stores */
            if (op == 0x11 && (pre == 0xf3 || pre == 0xf2)) {
                v128 s = {{dst[0], 0}};
                xstore(cpu, x, s, pre == 0xf3 ? 4 : 8);
                return 0;
            }
            if (op == 0x7f && pre == 0) return -1;
            xstore(cpu, x, dv, 16);
            return 0;
        case 0x12: /* movhlps (register form), movlps/movlpd from memory */
            if (x->c & 0x80)
                dst[0] = kb_load(cpu, cpu->r[x->b], 8);
            else
                dst[0] = cpu->x[x->c & 15][1];
            return 0;
        case 0x16: /* movlhps (register), movhps/movhpd from memory */
            if (x->c & 0x80)
                dst[1] = kb_load(cpu, cpu->r[x->b], 8);
            else
                dst[1] = cpu->x[x->c & 15][0];
            return 0;
        case 0x13:
        case 0x17: /* movlps/movhps stores */
            if (!(x->c & 0x80)) return -1;
            kb_store(cpu, cpu->r[x->b], dst[op == 0x17], 8);
            return 0;
        case 0x14: /* unpcklps, unpcklpd */
        {
            v128 s = xload(cpu, x, 16);
            v128 r;
            if (pre == 0x66)
                r = (v128){{dv.q[0], s.q[0]}};
            else {
                r = dv;
                setlane(&r, 0, lane(dv, 0));
                setlane(&r, 1, lane(s, 0));
                setlane(&r, 2, lane(dv, 1));
                setlane(&r, 3, lane(s, 1));
            }
            PUT(r);
            return 0;
        }
        case 0x15: /* unpckhpd */
        {
            if (pre != 0x66) return -1;
            v128 s = xload(cpu, x, 16);
            v128 r = {{dv.q[1], s.q[1]}};
            PUT(r);
            return 0;
        }
        case 0x2a: /* cvtsi2ss, cvtsi2sd */
        {
            int64_t v = rex_w ? (int64_t) gpr_or_mem(cpu, x, 8)
                              : (int32_t) gpr_or_mem(cpu, x, 4);
            if (pre == 0xf2)
                dst[0] = q((double) v);
            else if (pre == 0xf3)
                dst[0] = (dst[0] & ~0xffffffffull) | u((float) v);
            else
                return -1;
            return 0;
        }
        case 0x2c:
        case 0x2d: /* cvttss2si, cvttsd2si (and the rounding forms, as
                      truncation) */
        {
            double v = pre == 0xf2
                           ? d(xload(cpu, x, 8).q[0])
                           : (double) f((uint32_t) xload(cpu, x, 4).q[0]);
            if (cpu->fault) return 0;
            if (op == 0x2d) v = nearbyint(v);
            int64_t r = trunc_to(v, rex_w ? 8 : 4);
            cpu->r[x->a & 15] = rex_w ? (uint64_t) r : (uint64_t) (uint32_t) r;
            return 0;
        }
        case 0x2e:
        case 0x2f: /* ucomiss comiss ucomisd comisd */
        {
            uint64_t s = xload(cpu, x, pre == 0x66 ? 8 : 4).q[0];
            if (cpu->fault) return 0;
            if (pre == 0x66)
                compare(cpu, d(dst[0]), d(s));
            else
                compare(cpu, f((uint32_t) dst[0]), f((uint32_t) s));
            return 0;
        }
        case 0x50: /* movmskps, movmskpd */
        {
            v128 s = xload(cpu, x, 16);
            uint64_t m = pre == 0x66 ? ((s.q[0] >> 63) | ((s.q[1] >> 63) << 1))
                                     : ((uint64_t) (lane(s, 0) >> 31) |
                                        ((uint64_t) (lane(s, 1) >> 31) << 1) |
                                        ((uint64_t) (lane(s, 2) >> 31) << 2) |
                                        ((uint64_t) (lane(s, 3) >> 31) << 3));
            cpu->r[x->a & 15] = m;
            return 0;
        }
        case 0x51:
        case 0x58:
        case 0x59:
        case 0x5c:
        case 0x5d:
        case 0x5e:
        case 0x5f: {
            if (pre == 0xf2)
                dst[0] = op64(op, dst[0], xload(cpu, x, 8).q[0]);
            else if (pre == 0xf3)
                dst[0] =
                    (dst[0] & ~0xffffffffull) |
                    op32(
                        op, (uint32_t) dst[0], (uint32_t) xload(cpu, x, 4).q[0]
                    );
            else if (pre == 0x66) {
                v128 s = xload(cpu, x, 16);
                for (int i = 0; i < 2; i++) dst[i] = op64(op, dst[i], s.q[i]);
            }
            else {
                v128 s = xload(cpu, x, 16), r = dv;
                for (int i = 0; i < 4; i++)
                    setlane(&r, i, op32(op, lane(dv, i), lane(s, i)));
                PUT(r);
            }
            return 0;
        }
        case 0x54:
        case 0x55:
        case 0x56:
        case 0x57:
        case 0xdb:
        case 0xdf:
        case 0xeb:
        case 0xef: {
            if (pre != 0 && pre != 0x66) return -1;
            if (op >= 0xdb && pre != 0x66) return -1;
            v128 s = xload(cpu, x, 16), r;
            for (int i = 0; i < 2; i++) {
                switch (op) {
                    case 0x54:
                    case 0xdb: r.q[i] = dv.q[i] & s.q[i]; break;
                    case 0x55:
                    case 0xdf: r.q[i] = ~dv.q[i] & s.q[i]; break;
                    case 0x56:
                    case 0xeb: r.q[i] = dv.q[i] | s.q[i]; break;
                    default: r.q[i] = dv.q[i] ^ s.q[i]; break;
                }
            }
            PUT(r);
            return 0;
        }
        case 0x5a: /* cvtss2sd, cvtsd2ss, cvtps2pd, cvtpd2ps */
            if (pre == 0xf3)
                dst[0] = q((double) f((uint32_t) xload(cpu, x, 4).q[0]));
            else if (pre == 0xf2)
                dst[0] = (dst[0] & ~0xffffffffull) |
                         u((float) d(xload(cpu, x, 8).q[0]));
            else if (pre == 0) {
                v128 s = xload(cpu, x, 8);
                v128 r = {
                    {q((double) f(lane(s, 0))), q((double) f(lane(s, 1)))}
                };
                PUT(r);
            }
            else {
                v128 s = xload(cpu, x, 16);
                v128 r = {
                    {(uint64_t) u((float) d(s.q[0])) |
                         ((uint64_t) u((float) d(s.q[1])) << 32),
                     0}
                };
                PUT(r);
            }
            return 0;
        case 0x5b: /* cvtdq2ps, cvtps2dq, cvttps2dq */
        {
            v128 s = xload(cpu, x, 16), r = s;
            for (int i = 0; i < 4; i++) {
                if (pre == 0)
                    setlane(&r, i, u((float) (int32_t) lane(s, i)));
                else {
                    double v = f(lane(s, i));
                    if (pre == 0x66) v = nearbyint(v);
                    setlane(&r, i, (uint32_t) trunc_to(v, 4));
                }
            }
            PUT(r);
            return 0;
        }
        case 0xe6: /* cvttpd2dq, cvtdq2pd, cvtpd2dq */
        {
            if (pre == 0xf3) {
                v128 s = xload(cpu, x, 8);
                v128 r = {
                    {q((double) (int32_t) lane(s, 0)),
                     q((double) (int32_t) lane(s, 1))}
                };
                PUT(r);
            }
            else {
                v128 s = xload(cpu, x, 16);
                double a = d(s.q[0]), b = d(s.q[1]);
                if (pre == 0xf2) a = nearbyint(a), b = nearbyint(b);
                v128 r = {
                    {(uint64_t) (uint32_t) trunc_to(a, 4) |
                         ((uint64_t) (uint32_t) trunc_to(b, 4) << 32),
                     0}
                };
                PUT(r);
            }
            return 0;
        }
        case 0x60:
        case 0x61:
        case 0x62:
        case 0x6c:
        case 0x68:
        case 0x69:
        case 0x6a:
        case 0x6d: {
            if (pre != 0x66) return -1;
            v128 s = xload(cpu, x, 16), r;
            uint8_t a8[16], b8[16], o[16];
            memcpy(a8, &dv, 16);
            memcpy(b8, &s, 16);
            int lw = op == 0x60 || op == 0x68   ? 1
                     : op == 0x61 || op == 0x69 ? 2
                     : op == 0x62 || op == 0x6a ? 4
                                                : 8;
            int high = (op >= 0x68 && op <= 0x6a) ||
                       op == 0x6d; /* 0x6c is punpcklqdq, a low unpack */
            int half = 8 / lw;
            for (int i = 0; i < half; i++) {
                int from = (high ? half : 0) + i;
                memcpy(o + 2 * i * lw, a8 + from * lw, (size_t) lw);
                memcpy(o + (2 * i + 1) * lw, b8 + from * lw, (size_t) lw);
            }
            memcpy(&r, o, 16);
            PUT(r);
            return 0;
        }
        case 0x64:
        case 0x65:
        case 0x66:
        case 0x74:
        case 0x75:
        case 0x76:
        case 0xfa:
        case 0xfe:
        case 0xf8:
        case 0xf9:
        case 0xfc:
        case 0xfd:
        case 0xda:
        case 0xde:
        case 0xd8:
        case 0xd9:
        case 0xdc:
        case 0xdd:
        case 0xe8:
        case 0xe9:
        case 0xec:
        case 0xed:
        case 0xd4:
        case 0xfb:
        case 0xd5:
        case 0xe0:
        case 0xe3:
        case 0xe4:
        case 0xe5:
        case 0xea:
        case 0xee: {
            if (pre != 0x66) return -1;
            v128 s = xload(cpu, x, 16), r;
            if (op == 0xd4 || op == 0xfb)
                for (int i = 0; i < 2; i++)
                    r.q[i] = op == 0xd4 ? dv.q[i] + s.q[i] : dv.q[i] - s.q[i];
            else if (op == 0x66 || op == 0x76 || op == 0xfa || op == 0xfe)
                r = lanes32(dv, s, op);
            else if (
                op == 0x65 || op == 0x75 || op == 0xf9 || op == 0xfd ||
                op == 0xd9 || op == 0xdd || op == 0xe9 || op == 0xed ||
                op == 0xd5 || op == 0xe3 || op == 0xe4 || op == 0xe5 ||
                op == 0xea || op == 0xee
            )
                r = lanes16(dv, s, op);
            else
                r = lanes8(dv, s, op);
            PUT(r);
            return 0;
        }
        case 0xf5: /* pmaddwd */
        {
            if (pre != 0x66) return -1;
            v128 s = xload(cpu, x, 16), r;
            for (int i = 0; i < 4; i++)
                r.d[i] = (uint32_t) ((int64_t) (int16_t) dv.w[2 * i] *
                                         (int16_t) s.w[2 * i] +
                                     (int64_t) (int16_t) dv.w[2 * i + 1] *
                                         (int16_t) s.w[2 * i + 1]);
            PUT(r);
            return 0;
        }
        case 0xf6: /* psadbw */
        {
            if (pre != 0x66) return -1;
            v128 s = xload(cpu, x, 16), r;
            for (int h = 0; h < 2; h++) {
                uint64_t sum = 0;
                for (int i = 0; i < 8; i++) {
                    int a = dv.b[8 * h + i], b = s.b[8 * h + i];
                    sum += (uint64_t) (a > b ? a - b : b - a);
                }
                r.q[h] = sum;
            }
            PUT(r);
            return 0;
        }
        case 0x2b:
        case 0xe7: /* movntps movntpd movntdq */
            if (!(x->c & 0x80) || (op == 0xe7 && pre != 0x66)) return -1;
            xstore(cpu, x, dv, 16);
            return 0;
        case 0x6e: /* movd, movq xmm, r/m */
        {
            if (pre != 0x66) return -1;
            v128 r = {{gpr_or_mem(cpu, x, rex_w ? 8 : 4), 0}};
            PUT(r);
            return 0;
        }
        case 0x7e:
            if (pre == 0xf3) /* movq xmm, xmm/m64 */
            {
                v128 r = {{xload(cpu, x, 8).q[0], 0}};
                PUT(r);
                return 0;
            }
            if (pre != 0x66) return -1;
            /* movd/movq r/m, xmm */
            if (x->c & 0x80)
                kb_store(cpu, cpu->r[x->b], dst[0], rex_w ? 8 : 4);
            else
                cpu->r[x->c & 15] = rex_w ? dst[0] : (dst[0] & 0xffffffffull);
            return 0;
        case 0xd6: /* movq xmm/m64, xmm */
        {
            if (pre != 0x66) return -1;
            if (x->c & 0x80)
                kb_store(cpu, cpu->r[x->b], dst[0], 8);
            else {
                cpu->x[x->c & 15][0] = dst[0];
                cpu->x[x->c & 15][1] = 0;
            }
            return 0;
        }
        case 0x70: /* pshufd, pshuflw, pshufhw */
        {
            v128 s = xload(cpu, x, 16), r = s;
            if (pre == 0x66)
                for (int i = 0; i < 4; i++)
                    setlane(&r, i, lane(s, (ext >> (2 * i)) & 3));
            else {
                uint16_t w[8], o[8];
                memcpy(w, &s, 16);
                memcpy(o, &s, 16);
                int base = pre == 0xf3 ? 4 : 0;
                if (pre != 0xf2 && pre != 0xf3) return -1;
                for (int i = 0; i < 4; i++)
                    o[base + i] = w[base + ((ext >> (2 * i)) & 3)];
                memcpy(&r, o, 16);
            }
            PUT(r);
            return 0;
        }
        case 0x71:
        case 0x72:
        case 0x73: /* shifts by an immediate; the ModRM reg field picks one */
        {
            if (pre != 0x66) return -1;
            int kind = x->a & 7; /* the destination here is the r/m register */
            uint64_t* t = cpu->x[x->c & 15];
            v128 v;
            memcpy(&v, t, 16);
            int lw = op == 0x71 ? 2 : op == 0x72 ? 4 : 8;
            v128 r;
            if (op == 0x73 && (kind == 3 || kind == 7))
                r = byteshift(v, (unsigned) ext, kind == 7);
            else if (kind == 2)
                r = shift(v, lw, (unsigned) ext, 0);
            else if (kind == 4)
                r = shift(v, lw, (unsigned) ext, 1);
            else if (kind == 6)
                r = shift(v, lw, (unsigned) ext, 2);
            else
                return -1;
            memcpy(t, &r, 16);
            return 0;
        }
        case 0xd1:
        case 0xd2:
        case 0xd3:
        case 0xe1:
        case 0xe2:
        case 0xf1:
        case 0xf2:
        case 0xf3: {
            if (pre != 0x66) return -1;
            uint64_t n = xload(cpu, x, 16).q[0];
            unsigned c = n > 255 ? 255 : (unsigned) n;
            int lw = (op & 0xf) == 1 ? 2 : (op & 0xf) == 2 ? 4 : 8;
            int kind = (op >> 4) == 0xd ? 0 : (op >> 4) == 0xe ? 1 : 2;
            v128 r = shift(dv, lw, c, kind);
            PUT(r);
            return 0;
        }
        case 0xc2: /* cmpps cmppd cmpss cmpsd: eq lt le unord neq nlt nle ord */
        {
            int n = pre == 0xf3   ? 1
                    : pre == 0xf2 ? 1
                    : pre == 0x66 ? 2
                                  : 4,
                dbl = pre == 0x66 || pre == 0xf2;
            v128 s = xload(
                     cpu, x,
                     pre == 0xf3   ? 4
                     : pre == 0xf2 ? 8
                                   : 16
                 ),
                 r = dv;
            for (int i = 0; i < n; i++) {
                double a = dbl ? d(dv.q[i]) : f(lane(dv, i)),
                       b = dbl ? d(s.q[i]) : f(lane(s, i));
                int un = isnan(a) || isnan(b), t;
                switch (ext & 7) {
                    case 0: t = !un && a == b; break;
                    case 1: t = !un && a < b; break;
                    case 2: t = !un && a <= b; break;
                    case 3: t = un; break;
                    case 4: t = un || a != b; break;
                    case 5: t = un || !(a < b); break;
                    case 6: t = un || !(a <= b); break;
                    default: t = !un; break;
                }
                if (dbl)
                    r.q[i] = t ? ~0ull : 0;
                else
                    setlane(&r, i, t ? ~0u : 0);
            }
            PUT(r);
            return 0;
        }
        case 0xc6: /* shufps, shufpd */
        {
            v128 s = xload(cpu, x, 16), r;
            if (pre == 0x66)
                r = (v128){{dv.q[ext & 1], s.q[(ext >> 1) & 1]}};
            else {
                r = dv;
                setlane(&r, 0, lane(dv, ext & 3));
                setlane(&r, 1, lane(dv, (ext >> 2) & 3));
                setlane(&r, 2, lane(s, (ext >> 4) & 3));
                setlane(&r, 3, lane(s, (ext >> 6) & 3));
            }
            PUT(r);
            return 0;
        }
        case 0x63:
        case 0x67:
        case 0x6b: /* packsswb, packuswb, packssdw */
        {
            if (pre != 0x66) return -1;
            v128 sv = xload(cpu, x, 16), r;
            if (op == 0x6b) {
                int16_t o[8];
                for (int i = 0; i < 8; i++) {
                    int32_t v = (int32_t) lane(i < 4 ? dv : sv, i & 3);
                    o[i] = (int16_t) (v > 32767    ? 32767
                                      : v < -32768 ? -32768
                                                   : v);
                }
                memcpy(&r, o, 16);
            }
            else {
                int16_t a[8], b[8];
                uint8_t o[16];
                memcpy(a, &dv, 16);
                memcpy(b, &sv, 16);
                for (int i = 0; i < 16; i++) {
                    int v = i < 8 ? a[i] : b[i - 8];
                    if (op == 0x67)
                        o[i] = (uint8_t) (v > 255 ? 255 : v < 0 ? 0 : v);
                    else
                        o[i] = (uint8_t) (int8_t) (v > 127    ? 127
                                                   : v < -128 ? -128
                                                              : v);
                }
                memcpy(&r, o, 16);
            }
            PUT(r);
            return 0;
        }
        case 0xf4: /* pmuludq */
        {
            if (pre != 0x66) return -1;
            v128 sv = xload(cpu, x, 16);
            v128 r = {
                {(dv.q[0] & 0xffffffff) * (sv.q[0] & 0xffffffff),
                 (dv.q[1] & 0xffffffff) * (sv.q[1] & 0xffffffff)}
            };
            PUT(r);
            return 0;
        }
        case 0xc4: /* pinsrw xmm, r32/m16, imm */
        {
            if (pre != 0x66) return -1;
            uint16_t w = (uint16_t) gpr_or_mem(cpu, x, 2);
            memcpy((uint8_t*) dst + 2 * (ext & 7), &w, 2);
            return 0;
        }
        case 0xc5: /* pextrw r32, xmm, imm */
        {
            if (pre != 0x66 || (x->c & 0x80)) return -1;
            uint16_t w;
            memcpy(&w, (uint8_t*) cpu->x[x->c & 15] + 2 * (ext & 7), 2);
            cpu->r[x->a & 15] = w;
            return 0;
        }
        case 0xd7: /* pmovmskb */
        {
            if (pre != 0x66) return -1;
            uint8_t b[16];
            memcpy(b, cpu->x[x->c & 15], 16);
            uint64_t m = 0;
            for (int i = 0; i < 16; i++) m |= (uint64_t) (b[i] >> 7) << i;
            cpu->r[x->a & 15] = m;
            return 0;
        }
    }
#undef PUT
    return -1;
}
