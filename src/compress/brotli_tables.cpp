#include "compress/brotli_tables.h"

#include "compress/stream.h"

#include <algorithm>
#include <cstring>
#include <string_view>

namespace brokit::compress::brotli {

const std::array<Range, 24> kInsertLengths{{{0, 0},   {1, 0},   {2, 0},   {3, 0},   {4, 0},     {5, 0},     {6, 1},     {8, 1},
                                            {10, 2},  {14, 2},  {18, 3},  {26, 3},  {34, 4},    {50, 4},    {66, 5},    {98, 5},
                                            {130, 6}, {194, 7}, {322, 8}, {578, 9}, {1090, 10}, {2114, 12}, {6210, 14}, {22594, 24}}};
const std::array<Range, 24> kCopyLengths{{{2, 0},  {3, 0},   {4, 0},   {5, 0},   {6, 0},   {7, 0},   {8, 0},     {9, 0},
                                          {10, 1}, {12, 1},  {14, 2},  {18, 2},  {22, 3},  {30, 3},  {38, 4},    {54, 4},
                                          {70, 5}, {102, 5}, {134, 6}, {198, 7}, {326, 8}, {582, 9}, {1094, 10}, {2118, 24}}};
const std::array<Range, 26> kBlockLengths{{{1, 2},     {5, 2},     {9, 2},     {13, 2},    {17, 3},   {25, 3},   {33, 3},
                                           {41, 3},    {49, 4},    {65, 4},    {81, 4},    {97, 4},   {113, 5},  {145, 5},
                                           {177, 5},   {209, 5},   {241, 6},   {305, 6},   {369, 7},  {497, 8},  {753, 9},
                                           {1265, 10}, {2289, 11}, {4337, 12}, {8433, 13}, {16625, 24}}};
const std::array<uint8_t, 18> kCodeLengthOrder{1, 2, 3, 4, 0, 5, 17, 6, 16, 7, 8, 9, 10, 11, 12, 13, 14, 15};

namespace {

// What kind of ASCII character came last, times four (RFC 7932, 7.1, Lut0).
constexpr uint8_t kLastAscii[128] = {
    0,  0,  0,  0,  0,  0,  0,  0,  0,  4,  4,  0,  0,  4,  0,  0,
    0,  0,  0,  0,  0,  0,  0,  0,  0,  0,  0,  0,  0,  0,  0,  0,
    8,  12, 16, 12, 12, 20, 12, 16, 24, 28, 12, 12, 32, 12, 36, 12,
    44, 44, 44, 44, 44, 44, 44, 44, 44, 44, 32, 32, 24, 40, 28, 12,
    12, 48, 52, 52, 52, 48, 52, 52, 52, 48, 52, 52, 52, 52, 52, 48,
    52, 52, 52, 52, 52, 48, 52, 52, 52, 52, 52, 24, 12, 28, 12, 12,
    12, 56, 60, 60, 60, 56, 60, 60, 60, 56, 60, 60, 60, 60, 60, 56,
    60, 60, 60, 60, 60, 56, 60, 60, 60, 60, 60, 24, 12, 28, 12, 0,
};

constexpr uint8_t beforeLast(int b) {   // Lut1
    if (b <= ' ' || b == 127) return 0;
    if (b >= 224) return 2;
    if (b >= 128) return 0;
    if ((b >= '0' && b <= '9') || (b >= 'A' && b <= 'Z')) return 2;
    return b >= 'a' && b <= 'z' ? 3 : 1;
}

constexpr uint8_t magnitude(int b) {   // Lut2
    if (b == 0) return 0;
    if (b < 16) return 1;
    if (b < 64) return 2;
    if (b < 128) return 3;
    if (b < 192) return 4;
    if (b < 240) return 5;
    return b < 255 ? 6 : 7;
}

constexpr std::array<std::array<uint8_t, 512>, 4> makeContexts() {
    std::array<std::array<uint8_t, 512>, 4> t{};
    for (int b = 0; b < 256; ++b) {
        const size_t k = size_t(b);
        t[kLsb6][k] = uint8_t(b & 63);
        t[kMsb6][k] = uint8_t(b >> 2);
        t[kUtf8][k] = b < 128 ? kLastAscii[b] : b < 192 ? uint8_t(b & 1) : uint8_t(2 + (b & 1));
        t[kUtf8][256 + k] = beforeLast(b);
        t[kSigned][k] = uint8_t(magnitude(b) << 3);
        t[kSigned][256 + k] = magnitude(b);
    }
    return t;
}

}  // namespace

const std::array<std::array<uint8_t, 512>, 4> kContext = makeContexts();

// ---- the static dictionary ------------------------------------------------------

const std::array<uint8_t, 25> kWordBits{0,  0,  0,  0,  10, 10, 11, 11, 10, 10, 10, 10, 10,
                                        9,  9,  8,  7,  7,  8,  7,  7,  6,  6,  5,  5};
const std::array<uint32_t, 25> kWordOffsets{0,     0,     0,      0,      0,      4096,   9216,   21504,  35840,
                                            44032, 53248, 63488,  74752,  87040,  93696,  100864, 104704, 106752,
                                            108928, 113536, 115968, 118528, 119872, 121280, 122016};

// The dictionary's one place: brotli_dictionary.inc, which
// scripts/gen-brotli-dictionary.js writes from a copy of it. Without the file
// a stream that names one of its words is refused, and the encoder names none.
#if __has_include("compress/brotli_dictionary.inc")
namespace {
const uint8_t kWords[] = {
#include "compress/brotli_dictionary.inc"
};
static_assert(sizeof kWords == kDictionarySize);
}  // namespace
const uint8_t* dictionary() { return kWords; }
#else
const uint8_t* dictionary() { return nullptr; }
#endif

namespace {

using namespace std::string_view_literals;

constexpr std::string_view kAffixes[50] = {
    " "sv,      ", "sv,      " of the "sv, " of "sv,   "s "sv,     "."sv,    " and "sv,   " in "sv,       "\""sv,    " to "sv,
    "\">"sv,    "\n"sv,      ". "sv,       "]"sv,      " for "sv,  " a "sv,  " that "sv,  "'"sv,          " with "sv, " from "sv,
    " by "sv,   "("sv,       ". The "sv,   " on "sv,   " as "sv,   " is "sv, "ing "sv,    "\n\t"sv,       ":"sv,     "ed "sv,
    "=\""sv,    " at "sv,    "ly "sv,      ","sv,      "='"sv,     ".com/"sv, ". This "sv, " not "sv,     "er "sv,   "al "sv,
    "ful "sv,   "ive "sv,    "less "sv,    "est "sv,   "ize "sv,   "\xc2\xa0"sv, "ous "sv, " the "sv,     "e "sv,    ""sv,
};

// How the word itself changes: 1 to 9 is that many bytes off its end, 12 to 20
// that many less 11 off its front.
constexpr uint8_t kSame = 0, kUpperFirst = 10, kUpperAll = 11, kOmitFirst = 11;

struct Transform {
    uint8_t prefix, change, suffix;
};
constexpr Transform kTransformList[kTransforms] = {
    {49, 0, 49},  {49, 0, 0},   {0, 0, 0},    {49, 12, 49}, {49, 10, 0},  {49, 0, 47},  {0, 0, 49},   {4, 0, 0},
    {49, 0, 3},   {49, 10, 49}, {49, 0, 6},   {49, 13, 49}, {49, 1, 49},  {1, 0, 0},    {49, 0, 1},   {0, 10, 0},
    {49, 0, 7},   {49, 0, 9},   {48, 0, 0},   {49, 0, 8},   {49, 0, 5},   {49, 0, 10},  {49, 0, 11},  {49, 3, 49},
    {49, 0, 13},  {49, 0, 14},  {49, 14, 49}, {49, 2, 49},  {49, 0, 15},  {49, 0, 16},  {0, 10, 49},  {49, 0, 12},
    {5, 0, 49},   {0, 0, 1},    {49, 15, 49}, {49, 0, 18},  {49, 0, 17},  {49, 0, 19},  {49, 0, 20},  {49, 16, 49},
    {49, 17, 49}, {47, 0, 49},  {49, 4, 49},  {49, 0, 22},  {49, 11, 49}, {49, 0, 23},  {49, 0, 24},  {49, 0, 25},
    {49, 7, 49},  {49, 1, 26},  {49, 0, 27},  {49, 0, 28},  {0, 0, 12},   {49, 0, 29},  {49, 20, 49}, {49, 18, 49},
    {49, 6, 49},  {49, 0, 21},  {49, 10, 1},  {49, 8, 49},  {49, 0, 31},  {49, 0, 32},  {47, 0, 3},   {49, 5, 49},
    {49, 9, 49},  {0, 10, 1},   {49, 10, 8},  {5, 0, 21},   {49, 11, 0},  {49, 10, 10}, {49, 0, 30},  {0, 0, 5},
    {35, 0, 49},  {47, 0, 2},   {49, 10, 17}, {49, 0, 36},  {49, 0, 33},  {5, 0, 0},    {49, 10, 21}, {49, 10, 5},
    {49, 0, 37},  {0, 0, 30},   {49, 0, 38},  {0, 11, 0},   {49, 0, 39},  {0, 11, 49},  {49, 0, 34},  {49, 11, 8},
    {49, 10, 12}, {0, 0, 21},   {49, 0, 40},  {0, 10, 12},  {49, 0, 41},  {49, 0, 42},  {49, 11, 17}, {49, 0, 43},
    {0, 10, 5},   {49, 11, 10}, {0, 0, 34},   {49, 10, 33}, {49, 0, 44},  {49, 11, 5},  {45, 0, 49},  {0, 0, 33},
    {49, 10, 30}, {49, 11, 30}, {49, 0, 46},  {49, 11, 1},  {49, 10, 34}, {0, 10, 33},  {0, 11, 30},  {0, 11, 1},
    {49, 11, 33}, {49, 11, 21}, {49, 11, 12}, {0, 11, 5},   {49, 11, 34}, {0, 11, 12},  {0, 10, 30},  {0, 11, 34},
    {0, 10, 34},
};

// Upper case as Brotli has it: right for ASCII and near enough for the rest.
size_t upper(uint8_t* p, size_t left) {
    if (p[0] < 0xC0) {
        if (p[0] >= 'a' && p[0] <= 'z') p[0] ^= 32;
        return 1;
    }
    if (p[0] < 0xE0) {
        if (left > 1) p[1] ^= 32;
        return 2;
    }
    if (left > 2) p[2] ^= 5;
    return 3;
}

}  // namespace

size_t transformWord(uint8_t* to, const uint8_t* word, size_t length, uint32_t id) {
    const Transform t = kTransformList[id];
    const std::string_view prefix = kAffixes[t.prefix], suffix = kAffixes[t.suffix];
    size_t n = prefix.size();
    std::memcpy(to, prefix.data(), n);
    if (t.change > kOmitFirst) {
        const size_t off = std::min<size_t>(length, size_t(t.change - kOmitFirst));
        word += off;
        length -= off;
    } else if (t.change < kUpperFirst && t.change != kSame) {
        length -= std::min<size_t>(length, t.change);
    }
    if (length) std::memcpy(to + n, word, length);
    if (t.change == kUpperFirst && length) {
        upper(to + n, length);
    } else if (t.change == kUpperAll) {
        for (size_t k = 0; k < length;) k += upper(to + n + k, length - k);
    }
    n += length;
    std::memcpy(to + n, suffix.data(), suffix.size());
    return n + suffix.size();
}

}  // namespace brokit::compress::brotli

namespace brokit::compress {

bool hasBrotliDictionary() { return brotli::dictionary() != nullptr; }

}  // namespace brokit::compress
