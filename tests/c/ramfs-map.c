// the second process of tests/c/ramfs.c: maps a whole file over the region that
// the first process holds a page of, checks what the first one wrote and writes
// a byte for it; with a third argument it maps a range twice and exits
#define _GNU_SOURCE
#include <errno.h>
#include <fcntl.h>
#include <stdio.h>
#include <stdlib.h>
#include <sys/mman.h>
#include <unistd.h>

int main(int argc, char** argv) {
    if (argc < 3) return 1;
    size_t len = strtoul(argv[2], NULL, 10);
    long pg = sysconf(_SC_PAGESIZE);
    int f = open(argv[1], O_RDWR);
    if (f < 0) return 2;
    if (argc > 3) {
        // a third argument: map the range, then its first page, and exit
        char* a = mmap(0, len, PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
        char* b = mmap(0, pg, PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
        return a != MAP_FAILED && b == a ? 0 : 6;
    }
    char* m = mmap(0, len, PROT_READ | PROT_WRITE, MAP_SHARED, f, 0);
    if (m == MAP_FAILED) {
        printf("ramfs-map errno=%d\n", errno);
        return 3;
    }
    if (m[0] != 'X' || m[pg * 100] != 'Y') return 4;
    m[pg * 150] = 'W';
    return munmap(m, len) == 0 ? 0 : 5;
}
