#pragma once

#include "compress/stream.h"

#include <array>

namespace brokit::compress {

/// A dictionary (RFC 8878, 5): what `zstd --train` makes, or, without its
/// magic number, all content.
struct ZstdDictionary {
    uint32_t id = 0;
    std::span<const uint8_t> content;
    std::array<uint32_t, 3> recent{1, 4, 8};   // the last distances to begin with

    // The codes a frame's first block may use, where the dictionary has them.
    struct Shares {
        std::vector<int16_t> norm;   // of 1 << log
        uint32_t log = 0;
    };
    bool entropy = false;
    std::array<uint8_t, 256> literalBits{};   // the length of each byte's Huffman code
    Shares literalLengths, offsets, matchLengths;
};
/// False for one that is damaged. The content is a part of `bytes`.
bool readZstdDictionary(std::span<const uint8_t> bytes, ZstdDictionary& to);

std::unique_ptr<Stream> makeZstdDecoder(const DecoderOptions& options);
std::unique_ptr<Stream> makeZstdEncoder(const EncoderOptions& options);

}  // namespace brokit::compress
