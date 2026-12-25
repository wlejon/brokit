// require('zlib'): the native half. js/zlib.js has Node's functions and
// classes; each has one of these codecs, over brokit/src/compress.

#include "api/api.h"
#include "api/arg_reader.h"
#include "api/host_class.h"
#include "api/node_natives.h"
#include "api/object_builder.h"

#include "compress/stream.h"

#include <algorithm>
#include <cstring>
#include <memory>
#include <string>
#include <vector>

namespace brokit::api {

namespace {

namespace cz = brokit::compress;

struct ZlibCodec {
    std::unique_ptr<cz::Stream> stream;
    uint64_t made = 0;
    bool ended = false;
};

HostClass g_zlibClass;

ZlibCodec* codecOf(Value v) { return static_cast<ZlibCodec*>(g_zlibClass.unwrap(v)); }

// run(bytes, op, limit): what the codec makes of them. op is 0 to go on, 1 to
// flush, 2 to finish. Undefined once it has made more than `limit` bytes.
Value zlibRun(Value self, std::span<const Value> a) {
    ZlibCodec* c = codecOf(self);
    if (!c) return ev::throwTypeError("not a zlib codec");
    const uint8_t* data = nullptr;
    size_t size = 0;
    if (!bufferBytes(argAt(a, 0), &data, &size)) return ev::throwTypeError("run() expects bytes");
    const ArgReader args(a);
    const uint32_t op = args.getUint(1);
    const uint64_t most = uint64_t(std::clamp(args.getDouble(2, 1e18), 0.0, 1e18));
    std::vector<uint8_t> out;
    if (!c->ended) {
        std::span<const uint8_t> in(data, size);
        std::string error;
        const size_t limit = size_t(std::min<uint64_t>(most - std::min(most, c->made), ev::kMaxArrayBufferBytes));
        const cz::Status s = cz::pump(*c->stream, in, op == 0 ? cz::Op::Process : op == 1 ? cz::Op::Flush : cz::Op::Finish,
                                      out, limit, &error);
        if (s == cz::Status::Error) {
            if (c->stream->error().empty()) return ev::undefined();
            return ev::throwError(error);
        }
        c->ended = s == cz::Status::End;
        c->made += out.size();
    }
    ev::Persistent view(ev::createTypedArray(ev::elements::Uint8, uint32_t(out.size())));
    ev::fillTypedArray(view.get(), out);
    return view.get();
}

Value zlibEnded(Value self, std::span<const Value>) {
    const ZlibCodec* c = codecOf(self);
    if (!c) return ev::throwTypeError("not a zlib codec");
    return ev::fromBool(c->ended);
}

// create(format, compress, level, windowBits, mode, checksum, contentSize, dictionary, memLevel, strategy)
Value zlibCreate(Value, std::span<const Value> a) {
    const ArgReader args(a);
    const std::string name = args.getString(0);
    cz::Format format = cz::Format::Raw;
    if (name == "gzip") {
        format = cz::Format::Gzip;
    } else if (name == "deflate") {
        format = cz::Format::Zlib;
    } else if (name == "brotli") {
        format = cz::Format::Brotli;
    } else if (name == "zstd") {
        format = cz::Format::Zstd;
    } else if (name == "xz") {
        format = cz::Format::Xz;
    } else if (name == "bzip2") {
        format = cz::Format::Bzip2;
    } else if (name == "lz4") {
        format = cz::Format::Lz4;
    } else if (name != "deflate-raw" && name != "unzip") {
        return ev::throwTypeError("unknown compression format: " + name);
    }
    std::vector<uint8_t> dictionary;
    if (args.has(7)) {
        const uint8_t* data = nullptr;
        size_t size = 0;
        if (!bufferBytes(args.get(7), &data, &size)) return ev::throwTypeError("a dictionary must be bytes");
        if (size) dictionary.assign(data, data + size);
    }
    auto codec = std::make_unique<ZlibCodec>();
    if (name == "unzip") {
        codec->stream = cz::makeUnzipDecoder();
    } else if (args.getBool(1)) {
        cz::EncoderOptions o;
        if (args.has(2)) o.level = args.getInt(2);
        o.windowBits = args.getInt(3);
        o.mode = args.getInt(4) == 1 ? cz::BrotliMode::Text : args.getInt(4) == 2 ? cz::BrotliMode::Font : cz::BrotliMode::Generic;
        o.checksum = args.getBool(5);
        if (args.has(6)) o.contentSize = uint64_t(std::max<int64_t>(0, i64At(a, 6)));
        o.dictionary = std::move(dictionary);
        o.memLevel = args.getInt(8);
        o.strategy = cz::DeflateStrategy(std::clamp(args.getInt(9), 0, 4));   // (Z_FILTERED and so on are in its order)
        codec->stream = cz::makeEncoder(format, o);
    } else {
        cz::DecoderOptions o;
        o.maxWindowBits = args.getInt(3);
        o.dictionary = std::move(dictionary);
        codec->stream = cz::makeDecoder(format, o);
    }
    return g_zlibClass.make(codec.release(), [](void* p) { delete static_cast<ZlibCodec*>(p); });
}

// contentDecoder(header): a codec for a body with this Content-Encoding, or
// null when there is nothing to decode or an encoding is not known.
Value zlibContentDecoder(Value, std::span<const Value> a) {
    auto codec = std::make_unique<ZlibCodec>();
    codec->stream = cz::makeContentDecoder(ArgReader(a).getString(0));
    if (!codec->stream) return ev::null();
    return g_zlibClass.make(codec.release(), [](void* p) { delete static_cast<ZlibCodec*>(p); });
}

Value zlibCrc32(Value, std::span<const Value> a) {
    const uint8_t* data = nullptr;
    size_t size = 0;
    if (!bufferBytes(argAt(a, 0), &data, &size)) return ev::throwTypeError("crc32() expects bytes");
    return ev::fromDouble(cz::crc32({data, size}, u32At(a, 1)));
}

// trainDictionary(bytes, sizes, size, id): `bytes` are the samples one after
// another, `sizes` a Uint32Array of how long each is.
Value zlibTrainDictionary(Value, std::span<const Value> a) {
    const uint8_t* data = nullptr;
    const uint8_t* lengths = nullptr;
    size_t size = 0, lengthBytes = 0;
    if (!bufferBytes(argAt(a, 0), &data, &size) || !bufferBytes(argAt(a, 1), &lengths, &lengthBytes)) {
        return ev::throwTypeError("trainDictionary() expects bytes");
    }
    std::vector<std::span<const uint8_t>> samples;
    std::span<const uint8_t> rest(data, size);
    for (size_t at = 0; at + 4 <= lengthBytes; at += 4) {
        uint32_t n = 0;
        std::memcpy(&n, lengths + at, 4);
        if (n > rest.size()) return ev::throwTypeError("the samples are shorter than their sizes say");
        samples.push_back(rest.first(n));
        rest = rest.subspan(n);
    }
    std::vector<uint8_t> dictionary;
    std::string error;
    const ArgReader args(a);
    if (!cz::trainZstdDictionary(samples, args.getUint(2), dictionary, args.getUint(3), &error)) return ev::throwError(error);
    ev::Persistent view(ev::createTypedArray(ev::elements::Uint8, uint32_t(dictionary.size())));
    ev::fillTypedArray(view.get(), dictionary);
    return view.get();
}

}  // namespace

void installZlib() {
    g_zlibClass.install("__BrokitZlibCodec", 0, nullptr, [](ObjectBuilder& proto) {
        proto.def("run", 3, zlibRun);
        proto.def("ended", 0, zlibEnded);
    });
    ObjectBuilder ns;
    ns.def("create", 10, zlibCreate);
    ns.def("trainDictionary", 4, zlibTrainDictionary);
    ns.def("crc32", 2, zlibCrc32);
    ns.def("contentDecoder", 1, zlibContentDecoder);
    ns.set("acceptEncoding", std::string(cz::kAcceptEncoding));
    ev::setGlobalValue("__brokit_zlib", ns.get());
    deferNodeModule("zlib", "zlib");
}

}  // namespace brokit::api
