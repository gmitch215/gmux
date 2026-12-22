#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <exception>
#include <stdexcept>
#include <unistd.h>

struct Guard {
    ~Guard() {
        std::puts("guard destroyed");
    }
};

static void handler() {
    std::puts("handler ran");
    std::fflush(stdout);
    _exit(7);
}

static void thrower() noexcept {
    throw std::runtime_error("boom");
}

int main(int argc, char** argv) {
    const char* mode = argc > 1 ? argv[1] : "";
    if (!std::strcmp(mode, "abort")) std::abort();
    if (!std::strcmp(mode, "terminate")) std::terminate();
    if (!std::strcmp(mode, "handler")) {
        std::set_terminate(handler);
        std::terminate();
    }
    if (!std::strcmp(mode, "catch-terminate")) {
        try {
            throw std::runtime_error("boom");
        }
        catch (...) {
            std::terminate();
        }
    }
    if (!std::strcmp(mode, "uncaught")) throw std::runtime_error("boom");
    if (!std::strcmp(mode, "noexcept")) thrower();
    // exit does not unwind, so the guard never runs
    if (!std::strcmp(mode, "exit-in-try")) {
        try {
            Guard guard;
            std::exit(3);
        }
        catch (...) {
            return 9;
        }
    }
    return 0;
}
