#pragma once

// The encoder's second half: a parsed piece of input, as one meta-block.

#include "compress/brotli_split.h"
#include "compress/brotli_tables.h"
#include "compress/entropy.h"
#include "compress/match_finder.h"

#include <array>
#include <cstdint>
#include <span>
#include <vector>

namespace brokit::compress::brotli {

// `insert` literals, then a copy. `code` is the distance as Brotli numbers it:
// 0 to 15 are the last distances and their neighbours, and distance + 15 the
// others. A word of the dictionary may come out longer or shorter (`copy`)
// than the length it is asked for by (`length`).
struct Command {
    uint32_t insert = 0, copy = 0, length = 0, code = 0;
};

inline uint32_t insertCode(uint32_t n) {
    if (n < 6) return n;
    if (n < 130) {
        const uint32_t b = log2Floor(n - 2) - 1;
        return (b << 1) + ((n - 2) >> b) + 2;
    }
    if (n < 2114) return log2Floor(n - 66) + 10;
    return n < 6210 ? 21 : n < 22594 ? 22 : 23;
}
inline uint32_t copyCode(uint32_t n) {
    if (n < 10) return n - 2;
    if (n < 134) {
        const uint32_t b = log2Floor(n - 6) - 1;
        return (b << 1) + ((n - 6) >> b) + 4;
    }
    return n < 2118 ? log2Floor(n - 70) + 12 : 23;
}
inline uint32_t commandSymbol(uint32_t insert, uint32_t copy, bool sameDistance) {
    const uint32_t low = (insert & 7) << 3 | (copy & 7);
    if (sameDistance && insert < 8 && copy < 16) return (copy >> 3) << 6 | low;
    constexpr uint8_t kCells[3][3] = {{2, 3, 6}, {4, 5, 8}, {7, 9, 10}};
    return uint32_t(kCells[insert >> 3][copy >> 3]) << 6 | low;
}

// NPOSTFIX and NDIRECT.
struct DistanceParams {
    uint32_t postfix = 0, direct = 0;
    uint32_t symbols() const { return 16 + direct + (48u << postfix); }
};
struct DistanceSymbol {
    uint32_t symbol, bits, extra;
};
inline DistanceSymbol distanceSymbol(uint32_t code, const DistanceParams& p) {
    if (code < 16 + p.direct) return {code, 0, 0};
    const uint32_t d = (4u << p.postfix) + (code - 16 - p.direct);
    const uint32_t bucket = log2Floor(d) - 1, high = (d >> bucket) & 1, bits = bucket - p.postfix;
    return {16 + p.direct + ((2 * (bits - 1) + high) << p.postfix) + (d & ((1u << p.postfix) - 1)), bits,
            (d - ((2 + high) << bucket)) >> p.postfix};
}

// The last four distances, newest first.
struct Ring {
    std::array<uint32_t, 4> d{4, 11, 15, 16};
    /// The code of a distance within the window.
    uint32_t code(uint32_t distance) const {
        for (uint32_t k = 0; k < 4; ++k) if (d[k] == distance) return k;
        for (uint32_t k = 0; k < 2; ++k) {
            const uint32_t off = distance - d[k] + 3;   // (0 to 6 for -3 to 3)
            constexpr uint8_t kNear[7] = {8, 6, 4, 0, 5, 7, 9};
            if (off < 7 && off != 3) return kNear[off] + 6 * k;
        }
        return distance + 15;
    }
    void push(uint32_t distance, uint32_t code) {
        if (code) d = {distance, d[0], d[1], d[2]};
    }
};

struct MetaBlockOptions {
    DistanceParams distances;
    uint32_t literalTypes = 1, otherTypes = 1;   // most block types
    bool contexts = false;    // literal and distance contexts
    bool allModes = false;    // tries each way of making a literal's context
    bool thorough = false;    // finer blocks, each type's own mode, the best DistanceParams, smoother codes
};

/// What everything at each place of a meta-block costs in its codes, in bits.
struct BlockCosts {
    DistanceParams distances;
    std::vector<float> literal;                       // the byte at each place, as a literal
    std::vector<uint8_t> commandType, distanceType;   // of the blocks each place is in
    std::vector<float> command;                       // a row of kCommandSymbols for each type
    std::vector<float> distance;                      // a row of distances.symbols() for each type * 4 + distanceContext
};

/// `data[from, from + size)` as the meta-block these commands make of it (not
/// the last one), with its codes chosen. The bytes before `from`, of which
/// there are at least two or none, were written before. What the last command
/// would copy is left out when its `copy` is 0. `data` has to stay.
class MetaBlock {
public:
    MetaBlock(const uint8_t* data, size_t from, size_t size, std::vector<Command> commands,
              const MetaBlockOptions& options);
    void write(BitWriter& w) const;
    BlockCosts costs() const;

private:
    size_t literalContext(size_t type, size_t literal) const {
        const auto& t = kContext[modes_[type]];
        return size_t(t[p1_[literal]] | t[256 + p2_[literal]]);
    }

    const uint8_t* data_;
    size_t from_, size_;
    bool thorough_;
    std::vector<Command> commands_;
    DistanceParams distances_;
    // The symbols of each kind, in order; for literals the two bytes before
    // each, for distances the context of the copy.
    std::vector<uint16_t> literals_, symbols_, places_;
    std::vector<uint8_t> p1_, p2_, near_;
    Split literalSplit_, commandSplit_, distanceSplit_;
    std::vector<ContextMode> modes_;   // of each literal type
    Contexts literalMap_, distanceMap_;
    std::vector<uint32_t> commandCounts_;
};

/// The same bytes as they are.
void writePlainBlock(BitWriter& w, const uint8_t* data, size_t size);

}  // namespace brokit::compress::brotli
