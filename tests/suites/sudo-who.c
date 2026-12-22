#include <stdio.h>
#include <stdlib.h>
#include <string.h>
#include <unistd.h>

/* what the sudo transcript's commands run: the ids, and with `kind <hex>` which
 * memory the process has */
static const char* banner(void) {
    static const char text[] = "Linux version";
    for (const char* p = (const char*) 0x10000;
         p < (const char*) 0x40000 - sizeof text; p++)
        if (!memcmp(p, text, sizeof text - 1)) return p;
    return NULL;
}

int main(int argc, char** argv) {
    if (argc == 2 && !strcmp(argv[1], "window")) {
        const char* at = banner();
        if (!at) return 1;
        printf("%lx\n", (unsigned long) at);
        return 0;
    }
    printf(
        "uid=%u euid=%u gid=%u egid=%u\n", getuid(), geteuid(), getgid(),
        getegid()
    );
    if (argc == 3 && !strcmp(argv[1], "kind")) {
        const unsigned char* at =
            (const unsigned char*) strtoul(argv[2], NULL, 16);
        int sum = 0;
        for (int i = 0; i < 16; i++) sum |= at[i];
        printf("KIND %s\n", sum ? "shared" : "own");
    }
    return 0;
}
