#include "api/api.h"
#include "embed/embed.h"

extern "C" void bronze_writable_stream_main();
extern "C" void bronze_readable_stream_main();
extern "C" void bronze_readable_byte_stream_main();
extern "C" void bronze_stream_pipe_main();

namespace brokit::api {

// ReadableStream, and WritableStream before it, which it pipes to.
void installReadableStream()
{
    bronze::embed::runEntry(bronze_writable_stream_main);
    bronze::embed::runEntry(bronze_readable_stream_main);
    bronze::embed::runEntry(bronze_readable_byte_stream_main);
    bronze::embed::runEntry(bronze_stream_pipe_main);
}

} // namespace brokit::api
