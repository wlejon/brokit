#include "api/api.h"
#include "api/arg_reader.h"
#include "embed/embed.h"

#include <string>
#include <string_view>

extern "C" void bronze_encoding_main();

namespace brokit::api {

namespace {

uint64_t encoderEncodeDirect(uint64_t, uint64_t, uint32_t argc, const uint64_t* argv) {
    Value arg0 = argc > 0 ? Value::fromRawBits(argv[0]) : ev::undefined();
    std::string s = !ev::isUndefined(arg0) ? ev::toUtf8(arg0) : "";
    Value arr = ev::createTypedArray(ev::elements::Uint8, static_cast<uint32_t>(s.size()));
    if (!s.empty()) {
        ev::fillTypedArray(arr, std::span<const uint8_t>(reinterpret_cast<const uint8_t*>(s.data()), s.size()));
    }
    return arr.rawBits();
}

uint64_t decoderDecodeDirect(uint64_t, uint64_t, uint32_t argc, const uint64_t* argv) {
    if (argc == 0) return ev::fromUtf8("").rawBits();
    Value arg0 = Value::fromRawBits(argv[0]);
    if (ev::isUndefined(arg0) || ev::isNull(arg0)) {
        return ev::fromUtf8("").rawBits();
    }
    const uint8_t* data = nullptr;
    size_t len = 0;
    if (!bufferBytes(arg0, &data, &len)) {
        return ev::throwTypeError("TextDecoder.decode: expected ArrayBuffer or TypedArray").rawBits();
    }
    if (len == 0 || !data) {
        return ev::fromUtf8("").rawBits();
    }
    // Copy out first: `data` points into the heap, and fromUtf8 allocates the
    // result string before it reads its input, so a collection there would
    // leave it reading the buffer's abandoned address.
    const std::string bytes(reinterpret_cast<const char*>(data), len);
    return ev::fromUtf8(bytes).rawBits();
}

} // namespace

void installEncoding() {
    ev::setGlobalValue("__brokit_textencoder_encode",
                       ev::makeDirectFunction(encoderEncodeDirect, 1, "__brokit_textencoder_encode"));
    ev::setGlobalValue("__brokit_textdecoder_decode",
                       ev::makeDirectFunction(decoderDecodeDirect, 1, "__brokit_textdecoder_decode"));

    bronze::embed::runEntry(bronze_encoding_main);
}

} // namespace brokit::api
