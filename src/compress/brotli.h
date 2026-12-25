#pragma once

#include "compress/stream.h"

namespace brokit::compress {

std::unique_ptr<Stream> makeBrotliDecoder(const DecoderOptions& options);
std::unique_ptr<Stream> makeBrotliEncoder(const EncoderOptions& options);

}  // namespace brokit::compress
