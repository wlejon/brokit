#pragma once

// The fixed tables of DEFLATE (RFC 1951), shared by its two directions.

#include "compress/match_finder.h"

#include <array>
#include <cstdint>

namespace brokit::compress::deflate {

struct Range {
    uint16_t base;
    uint8_t bits;
};
/// Of the symbols from 257 on.
inline constexpr std::array<Range, 29> kLengths = [] {
    std::array<Range, 29> t{};
    for (uint32_t c = 0; c < 28; ++c) {
        const uint32_t bits = c < 8 ? 0 : c / 4 - 1;
        t[c] = {uint16_t(3 + (c < 8 ? c : (4 + (c & 3)) << bits)), uint8_t(bits)};
    }
    t[28] = {258, 0};
    return t;
}();
inline constexpr std::array<Range, 30> kDistances = [] {
    std::array<Range, 30> t{};
    for (uint32_t c = 0; c < 30; ++c) {
        const uint32_t bits = c < 4 ? 0 : c / 2 - 1;
        t[c] = {uint16_t(1 + (c < 4 ? c : (2 + (c & 1)) << bits)), uint8_t(bits)};
    }
    return t;
}();
static_assert(kLengths[27].base == 227 && kDistances[29].base == 24577);

inline uint32_t lengthCode(uint32_t n) {
    if (n == 258) return 28;
    if (n < 11) return n - 3;
    const uint32_t b = log2Floor(n - 3);
    return 4 * (b - 1) + ((n - 3) >> (b - 2) & 3);
}
inline uint32_t distanceCode(uint32_t d) {
    if (d < 5) return d - 1;
    const uint32_t b = log2Floor(d - 1);
    return 2 * b + ((d - 1) >> (b - 1) & 1);
}

inline constexpr uint32_t kLiteralSymbols = 288, kDistanceSymbols = 32, kEnd = 256;
inline constexpr uint32_t kLongest = 258;

inline constexpr std::array<uint8_t, 19> kLengthOrder{16, 17, 18, 0, 8, 7, 9, 6, 10, 5, 11, 4, 12, 3, 13, 2, 14, 1, 15};

/// The lengths of the fixed codes.
inline constexpr std::array<uint8_t, kLiteralSymbols> kFixedLiterals = [] {
    std::array<uint8_t, kLiteralSymbols> t{};
    for (uint32_t s = 0; s < t.size(); ++s) t[s] = s < 144 ? 8 : s < 256 ? 9 : s < 280 ? 7 : 8;
    return t;
}();
inline constexpr std::array<uint8_t, kDistanceSymbols> kFixedDistances = [] {
    std::array<uint8_t, kDistanceSymbols> t{};
    for (uint8_t& l : t) l = 5;
    return t;
}();

}  // namespace brokit::compress::deflate
