#include <unistd.h>

#include <chrono>
#include <cstdio>

static long long started =
    std::chrono::system_clock::now().time_since_epoch().count();
static pid_t pid = getpid();

int main() {
    std::printf(
        "clock %s pid %s\n", started > 0 ? "ok" : "bad", pid > 0 ? "ok" : "bad"
    );
    return 0;
}
