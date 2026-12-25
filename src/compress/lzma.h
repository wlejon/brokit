#pragma once

#include "compress/stream.h"

namespace brokit::compress {

// LZMA and LZMA2 without a container: xz and 7z files hold them.

/// `properties` are the five bytes 7z and .lzma files keep: lc/lp/pb and the
/// dictionary's size. `size` is what will come out, or UINT64_MAX when a mark
/// ends it. A stream that asks for more than `maxWindow` bytes is refused.
std::unique_ptr<Stream> makeLzmaDecoder(std::span<const uint8_t> properties, uint64_t size, uint64_t maxWindow);
std::unique_ptr<Stream> makeLzma2Decoder(uint8_t dictionaryCode, uint64_t maxWindow);
/// Levels 0 to 9; `dictionaryCode` is told how large the window is.
std::unique_ptr<Stream> makeLzma2Encoder(int level, int windowBits, uint64_t contentSize, uint8_t& dictionaryCode);

/// Of LZMA2's one byte; 0 when there is no such size.
uint64_t lzma2DictionarySize(uint8_t code);

// The .xz file format.
std::unique_ptr<Stream> makeXzDecoder(const DecoderOptions& options);
std::unique_ptr<Stream> makeXzEncoder(const EncoderOptions& options);

}  // namespace brokit::compress
