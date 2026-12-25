#pragma once

// The second half of Zstandard's encoder: a block's sequences, as bytes; and
// the entropy codes it writes them with, which a dictionary begins with too.

#include "compress/entropy.h"
#include "compress/match_finder.h"
#include "compress/zstd.h"
#include "compress/zstd_tables.h"

#include <array>
#include <cstdint>
#include <span>
#include <vector>

namespace brokit::compress::zstd {

/// Literals, and then a copy from `distance` back.
struct Sequence {
    uint32_t literals, match, distance;
};

inline uint32_t literalLengthCode(uint32_t n) {
    if (n < 16) return n;
    if (n >= 64) return log2Floor(n) + 19;
    uint32_t c = 24;
    while (kLiteralLengths[c].base > n) --c;
    return c;
}
inline uint32_t matchLengthCode(uint32_t n) {
    if (n < 35) return n - 3;
    if (n >= 131) return log2Floor(n - 3) + 36;
    uint32_t c = 42;
    while (kMatchLengths[c].base > n) --c;
    return c;
}

using Recent = std::array<uint32_t, 3>;   // the last distances, newest first
/// How a distance is written (1 to 3 name a recent one), which makes it the most recent.
uint32_t offsetValue(Recent& recent, uint32_t distance, bool noLiterals);

struct FseCode {
    bool known = false;
    uint32_t log = 0;     // 0: `single`, which takes no bits
    uint32_t single = 0;
    std::vector<int16_t> norm;
    std::vector<uint16_t> first, states;   // each symbol's states in order, from states[first[symbol]]

    void build(std::span<const int16_t> n, uint32_t accuracy);
    void only(uint32_t symbol);
    /// How many of the 1 << log states are the symbol's.
    uint32_t share(size_t s) const { return s >= norm.size() ? 0u : norm[s] < 0 ? 1u : uint32_t(norm[s]); }

    /// The state that ends with `symbol`; with the most bits to follow it.
    uint32_t begin(uint32_t symbol) const { return log ? states[first[symbol]] + (1u << log) : 0; }
    uint32_t step(BitWriter& w, uint32_t state, uint32_t symbol) const {
        if (!log) return 0;
        const uint32_t n = share(symbol);
        uint32_t bits = uint32_t(std::bit_width(state) - std::bit_width(n));
        if ((state >> bits) < n) --bits;
        w.put(state & ((1u << bits) - 1), bits);
        return states[first[symbol] + (state >> bits) - n] + (1u << log);
    }
    void end(BitWriter& w, uint32_t state) const { w.put(log ? state - (1u << log) : 0, log); }
};

/// The counts as shares of 1 << log, at least one each.
std::vector<int16_t> normalize(std::span<const uint32_t> counts, uint32_t log);
/// A distribution as it is written (4.1.1).
void putNorm(BitWriter& w, std::span<const int16_t> norm, uint32_t log);

struct Huffman {
    bool known = false;
    std::array<uint8_t, 256> length{};
    std::array<uint16_t, 256> code{};
    std::vector<uint8_t> description;   // empty: it cannot be written

    /// Of these counts, no code longer than `limit` bits.
    static Huffman of(std::span<const uint32_t> counts, uint32_t limit);
    /// Its codes, from the lengths.
    void assign();
};

/// What a block takes over from the ones before it.
struct Carried {
    Recent recent{1, 4, 8};
    Huffman literals;
    FseCode literalLengths, offsets, matchLengths;

    Carried() = default;
    explicit Carried(const ZstdDictionary& d);
};

/// `data[0, size)`, which these sequences and the literals after them make,
/// as one block with its header; as it is where that is no longer.
void putBlock(std::vector<uint8_t>& out, const uint8_t* data, uint32_t size, std::span<const Sequence> sequences,
              bool last, Carried& carried);
/// The same as several blocks, where the statistics change enough to be worth it.
void putBlocks(std::vector<uint8_t>& out, const uint8_t* data, uint32_t size, std::span<const Sequence> sequences,
               bool last, Carried& carried);

// ---- the optimal parser (zstd_optimal.cpp) ------------------------------------------

/// What each part of a sequence costs, in bits.
struct Prices {
    std::array<float, 256> literal;
    std::array<float, 36> literalLength;
    std::array<float, 53> matchLength;
    std::array<float, kMaxOffsetCode + 1> offset;

    /// As in the block that these sequences make of `data[0, size)`.
    Prices(const uint8_t* data, uint32_t size, std::span<const Sequence> sequences, Recent recent);
};

struct Path {
    const uint8_t* data;
    uint32_t from, end;
    uint32_t window;    // how far a distance may go, where there is as much
    uint32_t nice;      // a copy this long is taken whole
    Recent recent;
};
/// The cheapest sequences for a block, of the matches found[first[k], first[k + 1]) at each place.
std::vector<Sequence> cheapestSequences(const Path& path, std::span<const uint32_t> first, std::span<const Match> found,
                                        const Prices& prices);

}  // namespace brokit::compress::zstd
