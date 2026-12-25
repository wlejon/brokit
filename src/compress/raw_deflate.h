#pragma once

#include "compress/stream.h"

namespace brokit::compress {

// DEFLATE (RFC 1951) by itself; deflate_framing.cpp puts gzip's and zlib's
// headers and checksums around it. Only the dictionary's end within the window
// counts. The decoder ends right after the last block's last byte.
std::unique_ptr<Stream> makeRawDeflate(const EncoderOptions& options, uint32_t windowBits);
std::unique_ptr<Stream> makeRawInflate(uint32_t windowBits, std::span<const uint8_t> dictionary);

}  // namespace brokit::compress
