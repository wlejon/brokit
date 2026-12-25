#pragma once

// Which symbols of a meta-block share a prefix code: the cut into blocks of a
// few types, and the contexts that go together within them.

#include <cstddef>
#include <cstdint>
#include <span>
#include <vector>

namespace brokit::compress::brotli {

struct Split {
    uint32_t types = 1;
    std::vector<uint8_t> type;        // of each block
    std::vector<uint32_t> length;
};

struct SplitOptions {
    uint32_t alphabet = 0;
    uint32_t stretch = 0;      // of symbols, looked at together at first
    double worth = 0;          // bits a new type has to save
    uint32_t mostTypes = 1;
    double switchBits = 0;     // what going from one block to the next costs
    uint32_t rounds = 0;       // of moving the borders to where they are best
};
Split split(std::span<const uint16_t> symbols, const SplitOptions& options);

/// Calls `each(k, type)` for every symbol with the type of its block.
template <typename Each>
void byType(const Split& s, Each&& each) {
    size_t k = 0;
    for (size_t b = 0; b < s.type.size(); ++b) {
        for (uint32_t n = s.length[b]; n; --n) each(k++, size_t{s.type[b]});
    }
}

struct Contexts {
    std::vector<uint32_t> map;       // of type * width + context
    std::vector<uint32_t> counts;    // a row for each tree
    uint32_t trees = 1;
};

/// Which contexts share a tree. `rows` has a histogram of `alphabet` symbols
/// for each of the `width` contexts of each type; without `contexts` those of
/// a type all share one.
Contexts makeContexts(std::vector<uint32_t> rows, size_t alphabet, size_t width, bool contexts, size_t most);

}  // namespace brokit::compress::brotli
