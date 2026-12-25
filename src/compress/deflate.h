#pragma once

#include "compress/stream.h"

namespace brokit::compress {

// Gzip (RFC 1952), Zlib (RFC 1950) and Raw (RFC 1951).
std::unique_ptr<Stream> makeDeflateEncoder(Format format, const EncoderOptions& options);
std::unique_ptr<Stream> makeInflateDecoder(Format format, const DecoderOptions& options);

}  // namespace brokit::compress
