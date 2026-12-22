#include <cstdio>
#include <string>

static std::string text(100, 'x');

int main() {
    std::printf("alloc %zu %c\n", text.size(), text[99]);
    return text.size() == 100 ? 0 : 1;
}
