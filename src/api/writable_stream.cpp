#include "api/api.h"
#include "embed/embed.h"

extern "C" void bronze_transform_stream_main();

namespace brokit::api {

// What is made of a WritableStream and a ReadableStream (readable_stream.cpp
// installs those): TransformStream and the text streams.
void installWritableStream()
{
    bronze::embed::runEntry(bronze_transform_stream_main);
}

} // namespace brokit::api
