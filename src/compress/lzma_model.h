#pragma once

// LZMA's adaptive model, which its decoder and encoder keep alike.

#include <algorithm>
#include <array>
#include <cstdint>
#include <vector>

namespace brokit::compress::lzma {

using Prob = uint16_t;
inline constexpr uint32_t kProbBits = 11, kMoveBits = 5, kTop = 1u << 24;
inline constexpr Prob kEven = 1 << (kProbBits - 1);

inline constexpr uint32_t kStates = 12, kPositions = 16, kLongest = 273, kShortest = 2;
/// Distances (less one) from kNearDistances on have their low bits in the
/// align coder, and equiprobable ones above those.
inline constexpr uint32_t kFirstModelled = 4, kFirstDirect = 14, kNearDistances = 128, kAlignBits = 4;

inline uint32_t afterLiteral(uint32_t s) { return s < 4 ? 0 : s < 10 ? s - 3 : s - 6; }
inline uint32_t afterMatch(uint32_t s) { return s < 7 ? 7 : 10; }
inline uint32_t afterRepeat(uint32_t s) { return s < 7 ? 8 : 11; }
inline uint32_t afterShort(uint32_t s) { return s < 7 ? 9 : 11; }
inline uint32_t lengthState(uint32_t length) { return std::min(length - kShortest, 3u); }

struct Properties {
    uint32_t lc = 3, lp = 0, pb = 2;
    /// From the byte that holds the three of them.
    bool read(uint8_t b) {
        if (b >= 9 * 5 * 5) return false;
        lc = b % 9;
        lp = b / 9 % 5;
        pb = b / 45;
        return true;
    }
    uint8_t byte() const { return uint8_t((pb * 5 + lp) * 9 + lc); }
};

struct LengthModel {
    Prob choice, further;
    std::array<std::array<Prob, 8>, kPositions> low, mid;
    std::array<Prob, 256> high;
};

struct Model {
    std::array<std::array<Prob, kPositions>, kStates> match, longRepeat;
    std::array<Prob, kStates> repeat, repeat0, repeat1, repeat2;
    std::array<std::array<Prob, 64>, 4> slot;
    std::array<Prob, kNearDistances> special;   // at base - slot + node
    std::array<Prob, 1 << kAlignBits> align;
    LengthModel length, repeatLength;
    std::vector<Prob> literals;

    void reset(const Properties& p) {
        for (auto* t : {&match, &longRepeat}) for (auto& row : *t) row.fill(kEven);
        for (auto* t : {&repeat, &repeat0, &repeat1, &repeat2}) t->fill(kEven);
        for (auto& row : slot) row.fill(kEven);
        special.fill(kEven);
        align.fill(kEven);
        for (LengthModel* l : {&length, &repeatLength}) {
            l->choice = l->further = kEven;
            for (auto* t : {&l->low, &l->mid}) for (auto& row : *t) row.fill(kEven);
            l->high.fill(kEven);
        }
        literals.assign(size_t{0x300} << (p.lc + p.lp), kEven);
    }
    Prob* literal(const Properties& p, uint32_t pos, uint8_t before) {
        const uint32_t k = ((pos & ((1u << p.lp) - 1)) << p.lc) + (uint32_t{before} >> (8 - p.lc));
        return literals.data() + size_t{0x300} * k;
    }
    const Prob* literal(const Properties& p, uint32_t pos, uint8_t before) const {
        return const_cast<Model*>(this)->literal(p, pos, before);
    }
};

}  // namespace brokit::compress::lzma
