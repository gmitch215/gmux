#ifndef FLIFT_H
#define FLIFT_H
/* the runtime of function-shaped lifted code (experiments/aot-oracle/scripts/
   flift.ts): one guest function is one host function, its registers locals and
   a guest call a direct call. A frame that has to leave stores the registers
   it has written, marks them in fl_mask and returns with fl_unwind set; each
   caller stores what it holds outside the mask and returns too, until the
   entry form (run.c's b->aot) hands kb_run a complete cpu. No frame is live
   while control is in kb_run, so these are not per thread */
#include "aot.h"

/* lifted frames inside a cycle of calls; a call at the bound unwinds and the
   interpreter enters the callee from a complete cpu */
#ifndef FLIFT_DEPTH
    #define FLIFT_DEPTH 64
#endif

/* a site's cache misses: aot.h's AOT_SLOW without its options, since a region
   table lifted with --epochs checks its caches only where a region is entered
 */
#define FL_SLOW(q, gen, va, w)                                                 \
    ((q)->gen != (gen) || (va) - (q)->lo > (q)->span - (w))

AOT_SHARED int fl_unwind;
/* bits 0-15 the general registers, 16 the flags */
AOT_SHARED uint32_t fl_mask;
AOT_SHARED int fl_depth;

/* -DKB_COUNT: guest instructions run in lifted functions, direct calls,
   leaves of the entry form, its entries, unwinds, and accesses the shared
   pieces below served, appended to $KATYBUG_COUNT at exit */
#ifdef KB_COUNT
AOT_SHARED uint64_t fl_count[6];
    #define FL_COUNT(i, n) (fl_count[i] += (n))
    #ifndef AOT_PART
__attribute__((destructor)) static void fl_report(void) {
    const char* path = getenv("KATYBUG_COUNT");
    FILE* f = path ? fopen(path, "a") : NULL;
    if (!f) return;
    fprintf(
        f,
        "katybug flift: insns %llu calls %llu leaves %llu entries %llu unwinds "
        "%llu shared %llu\n",
        (unsigned long long) fl_count[0], (unsigned long long) fl_count[1],
        (unsigned long long) fl_count[2], (unsigned long long) fl_count[3],
        (unsigned long long) fl_count[4], (unsigned long long) fl_count[5]
    );
    fclose(f);
}
    #endif
#else
    #define FL_COUNT(i, n) ((void) 0)
#endif

/* an access whose own cache misses first tries the pieces any lifted load or
   store last reached in its 4 KiB slot, before the translation
   (-DFLIFT_SHARED=0 turns it off). A store takes only what a store filled: a
   load's piece can be a read-only copy */
#ifndef FLIFT_SHARED
    #define FLIFT_SHARED 1
#endif
#if FLIFT_SHARED
AOT_SHARED struct kb_ic fl_sld[16], fl_sst[16];
    #define FL_HIT(s, va, w)                                                   \
        ((s)->host && (s)->gen == cpu->mapgen && (va) - (s)->lo < (s)->span && \
         (s)->span - ((va) - (s)->lo) >= (uint64_t) (w))
static uint64_t fl_load(
    struct kb_cpu* cpu, struct kb_ic* q, uint64_t va, int w
) {
    struct kb_ic* s = &fl_sst[(va >> 12) & 15];
    if (!FL_HIT(s, va, w)) s = &fl_sld[(va >> 12) & 15];
    if (FL_HIT(s, va, w)) {
        uint64_t v = 0;
        *q = *s;
        FL_COUNT(5, 1);
        memcpy(&v, s->host + (va - s->lo), (size_t) w);
        return v;
    }
    uint64_t v = kb_load_ic(cpu, q, va, w);
    if (!cpu->fault) fl_sld[(va >> 12) & 15] = *q;
    return v;
}
static void fl_store(
    struct kb_cpu* cpu, struct kb_ic* q, uint64_t va, uint64_t v, int w
) {
    struct kb_ic* s = &fl_sst[(va >> 12) & 15];
    if (FL_HIT(s, va, w)) {
        *q = *s;
        FL_COUNT(5, 1);
        memcpy(s->host + (va - s->lo), &v, (size_t) w);
        return;
    }
    kb_store_ic(cpu, q, va, v, w);
    if (!cpu->fault) *s = *q;
}
    #define FL_LOAD fl_load
    #define FL_STORE fl_store
#else
    #define FL_LOAD kb_load_ic
    #define FL_STORE kb_store_ic
#endif

/* flift.ts's accesses on mem.c's identity window: per page, 1 when a load may
   read it and 2 when a store may write it directly (writable, not executable).
   Rebuilt when the mappings' generation moved, checked at entries and after a
   prim: anything else that moves it leaves the form first.

   FL_LD and FL_ST are one access of site s, the window's check given as ok:
   true when it went to the runtime. With a window, ok first and the runtime
   after; without one, the site's own cache first and the runtime after */
#ifdef KB_WINDOW
AOT_SHARED uint8_t fl_page[KB_WINDOW >> 12];
    #ifdef AOT_PART
extern __attribute__((visibility("hidden"))) uint32_t fl_page_gen;
    #else
AOT_SHARED uint32_t fl_page_gen = ~0u;
    #endif
static __attribute__((noinline)) void fl_pages(struct kb_cpu* cpu) {
    memset(fl_page, 0, sizeof fl_page);
    /* backwards, so the first mapping holding a page wins, as mem.c's find */
    for (int i = cpu->nmaps - 1; i >= 0; i--) {
        const struct kb_mapping* m = &cpu->maps[i];
        if (m->start >= KB_WINDOW) continue;
        uint64_t e = m->end < KB_WINDOW ? m->end : KB_WINDOW;
        int r = (m->prot & (KB_R | KB_W)) ||
                ((m->prot & KB_X) && cpu->arch != KB_X86);
        int w = (m->prot & KB_W) && !(m->prot & KB_X);
        memset(
            fl_page + (m->start >> 12), r | w << 1,
            (size_t) ((e - m->start) >> 12)
        );
    }
    fl_page_gen = cpu->mapgen;
}
    #define FL_PAGES(cpu)                                                      \
        do {                                                                   \
            if (__builtin_expect(fl_page_gen != (cpu)->mapgen, 0))             \
                fl_pages(cpu);                                                 \
        } while (0)
    #define FL_ID(va, w, k)                                                    \
        ((va) < KB_WINDOW && (fl_page[(va) >> 12] & (k)) &&                    \
         ((w) == 1 || ((va) & 4095) <= 4096 - (w)))
    #define FL_LD(s, va, w, v, ok)                                             \
        (__builtin_expect((ok), 1)                                             \
             ? (memcpy((v), AOT_HOST(va), (w)), 0)                             \
             : (*(v) = FL_LOAD(cpu, &fl_ic[s], (va), (w)), 1))
    #define FL_ST(s, va, w, v, ok)                                             \
        (__builtin_expect((ok), 1)                                             \
             ? (memcpy(AOT_HOST(va), (v), (w)), 0)                             \
             : (FL_STORE(cpu, &fl_ic[s], (va), *(v), (w)), 1))
#else
    #define FL_PAGES(cpu) ((void) (cpu))
    #define FL_ID(va, w, k) 0
    #define FL_LD(s, va, w, v, ok)                                             \
        (__builtin_expect(FL_SLOW(&fl_ic[s], gen, (va), (w)), 0)               \
             ? (*(v) = FL_LOAD(cpu, &fl_ic[s], (va), (w)), 1)                  \
             : (memcpy((v), fl_ic[s].host + ((va) - fl_ic[s].lo), (w)), 0))
    #define FL_ST(s, va, w, v, ok)                                             \
        (__builtin_expect(FL_SLOW(&fl_ic[s], gen, (va), (w)), 0)               \
             ? (FL_STORE(cpu, &fl_ic[s], (va), *(v), (w)), 1)                  \
             : (memcpy(fl_ic[s].host + ((va) - fl_ic[s].lo), (v), (w)), 0))
#endif
#endif
