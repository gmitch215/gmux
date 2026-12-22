#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

static int order[4];
static int count;
static char* heap;
static long pid;

__attribute__((constructor)) static void last(void) {
    order[count++] = 3;
}

__attribute__((constructor(102))) static void second(void) {
    order[count++] = 2;
}

// allocates and asks the kernel, as a constructor does after libc is up
__attribute__((constructor(101))) static void first(void) {
    heap = malloc(64);
    strcpy(heap, "alloc ok");
    pid = getpid();
    order[count++] = 1;
}

__attribute__((destructor)) static void done(void) {
    puts("destructor once");
}

int main(void) {
    printf(
        "%s pid %s order %d%d%d count %d\n", heap, pid > 0 ? "ok" : "bad",
        order[0], order[1], order[2], count
    );
    return count == 3 ? 0 : 1;
}
