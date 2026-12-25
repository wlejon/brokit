#pragma once

#include "compress/stream.h"

namespace brokit::compress {

// Levels 1 to 9 (9) are the size of a block in units of 100,000 bytes.
std::unique_ptr<Stream> makeBzip2Encoder(const EncoderOptions& options);
std::unique_ptr<Stream> makeBzip2Decoder(const DecoderOptions& options);

/// The order of `text`'s rotations: order[k] is where the k-th smallest begins.
void sortRotations(std::span<const uint8_t> text, std::vector<uint32_t>& order);

}  // namespace brokit::compress
