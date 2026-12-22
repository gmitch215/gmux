#include <stdexcept>

struct Early {
    Early() {
        throw std::runtime_error("boom");
    }
};
static Early early;

int main() {
    return 0;
}
