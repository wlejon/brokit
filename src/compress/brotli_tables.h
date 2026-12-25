#pragma once

// The fixed tables of Brotli (RFC 7932), shared by its two directions.

#include <array>
#include <cstddef>
#include <cstdint>

namespace brokit::compress::brotli {

struct Range {
    uint32_t base;
    uint8_t bits;
};
extern const std::array<Range, 24> kInsertLengths;
extern const std::array<Range, 24> kCopyLengths;
extern const std::array<Range, 26> kBlockLengths;
extern const std::array<uint8_t, 18> kCodeLengthOrder;

// An insert and copy symbol's cell (its upper bits) names the first of the
// eight insert codes and of the eight copy codes its lower bits choose from.
struct CommandCell {
    uint8_t insert, copy;
};
inline constexpr std::array<CommandCell, 11> kCommandCells{
    {{0, 0}, {0, 8}, {0, 0}, {0, 8}, {8, 0}, {8, 8}, {0, 16}, {16, 0}, {8, 16}, {16, 8}, {16, 16}}};
inline constexpr size_t kCommandSymbols = 704;

enum ContextMode : uint8_t { kLsb6, kMsb6, kUtf8, kSigned };
/// A literal's context from the byte before it and the one before that is
/// kContext[mode][p1] | kContext[mode][256 + p2].
extern const std::array<std::array<uint8_t, 512>, 4> kContext;

inline uint32_t distanceContext(uint32_t copyLength) { return copyLength > 4 ? 3 : copyLength - 2; }

// ---- the static dictionary ------------------------------------------------------

inline constexpr size_t kDictionarySize = 122784;
inline constexpr uint32_t kDictionaryCrc = 0x5136cb04;   // RFC 7932, appendix A
inline constexpr uint32_t kMinWord = 4, kMaxWord = 24;
inline constexpr uint32_t kTransforms = 121;
inline constexpr size_t kMaxTransformed = 24 + 13;       // the longest prefix and suffix are 5 and 8

/// The words of each length lie together: 1 << kWordBits[length] of them, from
/// byte kWordOffsets[length].
extern const std::array<uint8_t, 25> kWordBits;
extern const std::array<uint32_t, 25> kWordOffsets;

/// Null in a build that was not given the dictionary (brotli_tables.cpp).
const uint8_t* dictionary();

/// Writes a word as transform `id` makes it, at most kMaxTransformed bytes;
/// answers how many.
size_t transformWord(uint8_t* to, const uint8_t* word, size_t length, uint32_t id);

}  // namespace brokit::compress::brotli
