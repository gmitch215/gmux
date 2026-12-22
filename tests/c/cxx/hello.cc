#include <iostream>
#include <map>
#include <span>
#include <stdexcept>
#include <string>
#include <vector>

struct Shape {
    virtual ~Shape() = default;
    virtual int sides() const = 0;
};
struct Triangle : Shape {
    int sides() const override {
        return 3;
    }
};
struct Square : Shape {
    int sides() const override {
        return 4;
    }
};

struct Guard {
    std::string name;
    ~Guard() {
        std::cout << "unwound " << name << "\n";
    }
};

static int built = 0;
struct Early {
    Early() {
        built = 7;
    }
};
static Early early;

static int sum(std::span<const int> values) {
    int total = 0;
    for (int v : values) total += v;
    return total;
}

static void deep(int level) {
    Guard guard{"level " + std::to_string(level)};
    if (level == 0) throw std::runtime_error("bottom");
    deep(level - 1);
}

int main() {
    std::vector<Shape*> shapes{new Triangle, new Square};
    for (const Shape* s : shapes) std::cout << "sides " << s->sides() << "\n";
    for (Shape* s : shapes) delete s;

    int numbers[] = {1, 2, 3, 4};
    std::cout << "span " << sum(numbers) << " of " << std::span(numbers).size()
              << "\n";
    std::cout << "static " << built << "\n";

    try {
        deep(2);
    }
    catch (const std::exception& e) {
        std::cout << "caught " << e.what() << "\n";
    }
    try {
        try {
            throw 42;
        }
        catch (int v) {
            std::cout << "inner " << v << "\n";
            throw;
        }
    }
    catch (...) {
        std::cout << "outer\n";
    }

    std::map<std::string, int> counts;
    for (const char* w : {"b", "a", "b"}) counts[w]++;
    for (const auto& [word, n] : counts) std::cout << word << "=" << n << "\n";
    std::cerr << "done\n";
    return 0;
}
