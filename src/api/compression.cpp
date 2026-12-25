// CompressionStream / DecompressionStream: the native codec under
// js/compression.js, over brokit/src/compress.

#include "api/api.h"
#include "api/arg_reader.h"
#include "api/host_class.h"
#include "api/object_builder.h"

#include "compress/stream.h"

#include <memory>
#include <string>
#include <vector>

extern "C" void bronze_compression_main();

namespace brokit::api {

namespace {

namespace cz = brokit::compress;

constexpr uint64_t kMostDecompressed = 256u << 20;

struct Codec {
    std::unique_ptr<cz::Stream> stream;
    bool compress = false;
    bool ended = false;    // the compressed data is over
    bool closed = false;   // finish() was called
    uint64_t made = 0;
};

HostClass g_codecClass;

Codec* codecOf(Value v) { return static_cast<Codec*>(g_codecClass.unwrap(v)); }

// What the codec makes of `in`, as a Uint8Array.
Value runCodec(Codec& c, std::span<const uint8_t> in, cz::Op op) {
    std::vector<uint8_t> out;
    std::string error;
    if (!c.ended) {
        const size_t limit = c.compress ? SIZE_MAX : size_t(kMostDecompressed - c.made);
        const cz::Status s = cz::pump(*c.stream, in, op, out, limit, &error);
        if (s == cz::Status::Error) return ev::throwTypeError(error);
        c.ended = s == cz::Status::End;
        c.made += out.size();
    }
    if (c.ended && !in.empty()) return ev::throwTypeError("unexpected data after the end of the compressed stream");
    ev::Persistent view(ev::createTypedArray(elements::Uint8, static_cast<uint32_t>(out.size())));
    ev::fillTypedArray(view.get(), out);
    return view.get();
}

Value codecPush(Value self, std::span<const Value> a) {
    Codec* c = codecOf(self);
    if (!c) return ev::throwTypeError("not a compression codec");
    if (c->closed) return ev::throwTypeError("codec is closed");
    if (a.empty()) return ev::throwTypeError("push() expects a chunk");
    const auto info = ev::typedArrayInfo(a[0]);
    if (!info) return ev::throwTypeError("push() expects a TypedArray");
    return runCodec(*c, {info.data, info.byteLength}, cz::Op::Process);
}

Value codecFinish(Value self, std::span<const Value>) {
    Codec* c = codecOf(self);
    if (!c) return ev::throwTypeError("not a compression codec");
    if (c->closed) return ev::throwTypeError("codec is already closed");
    c->closed = true;
    return runCodec(*c, {}, cz::Op::Finish);
}

Value codecCreate(Value, std::span<const Value> a) {
    if (a.size() < 2) return ev::throwTypeError("create(mode, format) expects 2 arguments");
    const std::string mode = ev::toUtf8(a[0]), name = ev::toUtf8(a[1]);
    if (mode != "compress" && mode != "decompress") return ev::throwTypeError("unknown codec mode '" + mode + "'");

    cz::Format format = cz::Format::Raw;
    if (name == "gzip") {
        format = cz::Format::Gzip;
    } else if (name == "deflate") {
        format = cz::Format::Zlib;
    } else if (name == "brotli") {
        format = cz::Format::Brotli;
    } else if (name == "zstd") {
        format = cz::Format::Zstd;
    } else if (name != "deflate-raw") {
        return ev::throwTypeError("Unsupported compression format: '" + name + "'");
    }

    auto codec = std::make_unique<Codec>();
    codec->compress = mode == "compress";
    if (codec->compress) {
        cz::EncoderOptions o;
        if (format == cz::Format::Brotli) o.level = 5;   // (11, its own default, is for files packed once)
        codec->stream = cz::makeEncoder(format, o);
    } else {
        cz::DecoderOptions o;
        o.concatenated = format == cz::Format::Zstd;   // one gzip member is all there may be
        codec->stream = cz::makeDecoder(format, o);
    }
    return g_codecClass.make(codec.release(), [](void* p) { delete static_cast<Codec*>(p); });
}

}  // namespace

void installCompression() {
    g_codecClass.install("__BrokitCodec", 0, nullptr, [](ObjectBuilder& proto) {
        proto.def("push", 1, codecPush);
        proto.def("finish", 0, codecFinish);
    });

    ObjectBuilder ns;
    ns.def("create", 2, codecCreate);
    ev::setGlobalValue("__brokit_compression", ns.get());

    bronze::embed::runEntry(bronze_compression_main);
}

}  // namespace brokit::api
