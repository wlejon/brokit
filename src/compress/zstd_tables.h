#pragma once

// The fixed tables of Zstandard (RFC 8878), shared by its two directions.

#include <array>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <span>

namespace brokit::compress::zstd {

inline constexpr uint32_t kMagic = 0xFD2FB528, kSkippableMagic = 0x184D2A50, kDictionaryMagic = 0xEC30A437;
inline constexpr size_t kMaxBlock = 128 * 1024;
inline constexpr uint32_t kMaxHuffmanBits = 11;

struct Length {
    uint32_t base;
    uint8_t bits;
};
inline constexpr std::array<Length, 36> kLiteralLengths{
    {{0, 0},    {1, 0},    {2, 0},    {3, 0},     {4, 0},     {5, 0},     {6, 0},      {7, 0},      {8, 0},
     {9, 0},    {10, 0},   {11, 0},   {12, 0},    {13, 0},    {14, 0},    {15, 0},     {16, 1},     {18, 1},
     {20, 1},   {22, 1},   {24, 2},   {28, 2},    {32, 3},    {40, 3},    {48, 4},     {64, 6},     {128, 7},
     {256, 8},  {512, 9},  {1024, 10}, {2048, 11}, {4096, 12}, {8192, 13}, {16384, 14}, {32768, 15}, {65536, 16}}};
inline constexpr std::array<Length, 53> kMatchLengths = [] {
    std::array<Length, 53> t{};
    constexpr uint8_t kBits[21] = {1, 1, 1, 1, 2, 2, 3, 3, 4, 4, 5, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16};
    uint32_t base = 3;
    for (size_t k = 0; k < t.size(); ++k) {
        t[k] = {base, k < 32 ? uint8_t(0) : kBits[k - 32]};
        base += 1u << t[k].bits;
    }
    return t;
}();
static_assert(kMatchLengths[42].base == 99 && kMatchLengths[43].base == 131 && kMatchLengths[52].base == 65539);

// The predefined distributions, of which -1 is "less than one".
inline constexpr std::array<int16_t, 36> kLiteralLengthNorm{4, 3, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 2, 1, 1,  1,  2,  2,
                                                            2, 2, 2, 2, 2, 2, 2, 3, 2, 1, 1, 1, 1, 1, -1, -1, -1, -1};
inline constexpr std::array<int16_t, 53> kMatchLengthNorm{
    1, 4, 3, 2, 2, 2, 2, 2, 2, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1,
    1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1, -1, -1};
inline constexpr std::array<int16_t, 29> kOffsetNorm{1, 1, 1, 1, 1, 1, 2, 2, 2, 1, 1, 1,  1,  1, 1,
                                                     1, 1, 1, 1, 1, 1, 1, 1, 1, -1, -1, -1, -1, -1};

constexpr bool wholeNorm(std::span<const int16_t> norm, uint32_t log) {
    int sum = 0;
    for (int16_t n : norm) sum += n < 0 ? 1 : n;
    return sum == 1 << log;
}
static_assert(wholeNorm(kLiteralLengthNorm, 6) && wholeNorm(kMatchLengthNorm, 6) && wholeNorm(kOffsetNorm, 5));

inline constexpr uint32_t kMaxLiteralLengthLog = 9, kMaxMatchLengthLog = 9, kMaxOffsetLog = 8, kMaxOffsetCode = 31;

/// Which symbol each state of an FSE table of 1 << log states stands for
/// (4.1.1): the rare ones from the end, the others spread by a fixed step.
/// The norm must be whole.
inline void spreadStates(std::span<const int16_t> norm, uint32_t log, uint8_t* symbolOf) {
    const uint32_t size = 1u << log, step = (size >> 1) + (size >> 3) + 3;
    uint32_t high = size;
    for (size_t s = 0; s < norm.size(); ++s) if (norm[s] < 0) symbolOf[--high] = uint8_t(s);
    uint32_t at = 0;
    for (size_t s = 0; s < norm.size(); ++s) {
        for (int k = 0; k < norm[s]; ++k) {
            symbolOf[at] = uint8_t(s);
            do at = (at + step) & (size - 1);
            while (at >= high);
        }
    }
}

}  // namespace brokit::compress::zstd
