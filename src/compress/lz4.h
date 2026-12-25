#pragma once

#include "compress/stream.h"

namespace brokit::compress {

// The LZ4 frame format (version 1.6). Levels 1 to 12 (1). Frames may follow
// one another, with skippable ones between them.
std::unique_ptr<Stream> makeLz4Encoder(const EncoderOptions& options);
std::unique_ptr<Stream> makeLz4Decoder(const DecoderOptions& options);

}  // namespace brokit::compress
