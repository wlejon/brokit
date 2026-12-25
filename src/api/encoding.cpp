#include "api/api.h"
#include "api/arg_reader.h"
#include "api/object_builder.h"
#include "api/text_codec.h"
#include "api/web_natives.h"
#include "embed/embed.h"

#include <memory>
#include <string>
#include <string_view>
#include <vector>

extern "C" void bronze_encoding_main();

namespace brokit::api {

namespace {

// The bytes of a buffer or view (a DataView too), copied out: what allocates
// next may move them. encoding.js has checked the type.
std::string bytesOf(Value v) {
    if (ev::BufferView view = ev::decodeBufferView(v); view.data && view.byteLength)
        return std::string(reinterpret_cast<const char*>(view.data), view.byteLength);
    const uint8_t* data = nullptr;
    size_t len = 0;
    if (bufferBytes(v, &data, &len) && data && len) return std::string(reinterpret_cast<const char*>(data), len);
    return {};
}

std::span<const uint8_t> asBytes(std::string_view s) {
    return {reinterpret_cast<const uint8_t*>(s.data()), s.size()};
}

[[noreturn]] void throwInvalid(TextEncoding e) {
    ev::throwTypeError(std::string("TextDecoder.decode: the data is not valid ") + encodingName(e));
}

// What encoding.js calls, on __brokit_web (web_natives.h).

// encode(string) -> Uint8Array
Value encode(Value, std::span<const Value> a) {
    std::string s = strAt(a, 0);
    scrubSurrogates(s);
    Value arr = ev::createTypedArray(ev::elements::Uint8, static_cast<uint32_t>(s.size()));
    if (!s.empty()) ev::fillTypedArray(arr, asBytes(s));
    return arr;
}

// encodeInto(string, Uint8Array) -> { read, written }
Value encodeInto(Value, std::span<const Value> a) {
    std::string s = strAt(a, 0);
    scrubSurrogates(s);
    double read = 0;
    size_t written = 0;
    if (auto to = ev::typedArrayInfo(argAt(a, 1))) {
        while (written < s.size()) {
            const uint8_t b = static_cast<uint8_t>(s[written]);
            const size_t n = b < 0x80 ? 1 : b < 0xE0 ? 2 : b < 0xF0 ? 3 : 4;
            if (written + n > to.byteLength) break;
            for (size_t k = 0; k < n; ++k) to.data[written + k] = static_cast<uint8_t>(s[written + k]);
            written += n;
            read += n == 4 ? 2 : 1;
        }
    }
    ObjectBuilder out;
    out.set("read", ev::fromDouble(read));
    out.set("written", ev::fromDouble(static_cast<double>(written)));
    return out.build();
}

// encodingOf(label) -> [the encoding's number, its name], or null for a label
// of none
Value encodingOf(Value, std::span<const Value> a) {
    const auto e = encodingOfLabel(strAt(a, 0));
    if (!e) return ev::null();
    ev::Persistent out(ev::makeArray(2));
    ev::Persistent name(ev::fromUtf8(encodingName(*e)));
    out.set(ev::setElement(out.get(), 0, ev::fromDouble(static_cast<double>(*e))));
    out.set(ev::setElement(out.get(), 1, name.get()));
    return out.get();
}

// decodeUtf8(bytes, fatal, ignoreBOM) -> string: UTF-8, all there is of it.
Value decodeUtf8(Value, std::span<const Value> a) {
    const std::string bytes = a.empty() ? std::string() : bytesOf(a[0]);
    std::string_view text = bytes;
    if (boolAt(a, 1)) {
        std::string ignored;
        if (!makeTextDecoder(TextEncoding::Utf8)->decode(asBytes(text), true, true, ignored)) throwInvalid(TextEncoding::Utf8);
    }
    if (!boolAt(a, 2) && text.starts_with("\xEF\xBB\xBF")) text.remove_prefix(3);
    return ev::fromUtf8(text);
}

struct Stream {
    TextEncoding encoding;
    std::unique_ptr<TextStreamDecoder> decoder;
    bool fatal, ignoreBom, more = false, bomSeen = false;
};

// decodeStream(encoding, fatal, ignoreBOM) -> decode(bytes, more)
Value decodeStream(Value, std::span<const Value> a) {
    auto s = std::make_shared<Stream>();
    s->encoding = static_cast<TextEncoding>(u32At(a, 0));
    s->fatal = boolAt(a, 1);
    s->ignoreBom = boolAt(a, 2);
    const bool hasBom = s->encoding == TextEncoding::Utf8 || s->encoding == TextEncoding::Utf16Be ||
                        s->encoding == TextEncoding::Utf16Le;
    return ev::makeFunction(
        [s, hasBom](Value, std::span<const Value> args) -> Value {
            const std::string bytes = args.empty() ? std::string() : bytesOf(args[0]);
            const bool more = boolAt(args, 1);
            if (!s->more) {
                s->decoder = makeTextDecoder(s->encoding);
                s->bomSeen = false;
            }
            s->more = more;
            std::string text;
            if (!s->decoder->decode(asBytes(bytes), !more, s->fatal, text)) throwInvalid(s->encoding);
            if (hasBom && !s->ignoreBom && !s->bomSeen && !text.empty()) {
                s->bomSeen = true;
                if (text.starts_with("\xEF\xBB\xBF")) text.erase(0, 3);
            }
            return ev::fromUtf8(text);
        },
        2, "decode");
}

} // namespace

void installEncoding() {
    defineWebNative("encode", encode, 1);
    defineWebNative("encodeInto", encodeInto, 2);
    defineWebNative("encodingOf", encodingOf, 1);
    defineWebNative("decodeUtf8", decodeUtf8, 3);
    defineWebNative("decodeStream", decodeStream, 3);

    bronze::embed::runEntry(bronze_encoding_main);
}

} // namespace brokit::api
