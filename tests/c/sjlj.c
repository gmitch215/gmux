#include <setjmp.h>
#include <stdio.h>

static jmp_buf env;

static void deep(int n, int v) {
    if (n == 0) _longjmp(env, v);
    deep(n - 1, v);
}

// a local changed after _setjmp is read back after the jump only when volatile
static int round_trip(int n, int v) {
    volatile int armed = 0;
    int r = _setjmp(env);
    if (r) return armed ? r : -2;
    armed = 1;
    deep(n, v);
    return -1;
}

static void check(const char* what, int got, int want) {
    printf(
        "%s %s: got %d, want %d\n", got == want ? "PASS" : "FAIL", what, got,
        want
    );
}

int main(void) {
    check("depth 0 returns 7", round_trip(0, 7), 7);
    check("depth 3 returns 9", round_trip(3, 9), 9);
    check("value 0 becomes 1", round_trip(2, 0), 1);
    int same = 0;
    for (int i = 1; i <= 50; i++) same += round_trip(1, i) == i;
    check("50 round trips", same, 50);
    return 0;
}
