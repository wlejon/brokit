#include "compress/stream.h"

#include "compress/brotli.h"
#include "compress/bzip2.h"
#include "compress/deflate.h"
#include "compress/lz4.h"
#include "compress/lzma.h"
#include "compress/pipe.h"
#include "compress/zstd.h"

#include <algorithm>
#include <utility>

namespace brokit::compress {

namespace {

constexpr size_t kPiece = 64 * 1024;

// Chooses the decoder by the first two bytes.
class Choosing final : public Stream {
public:
    using Choose = std::unique_ptr<Stream> (*)(uint8_t, uint8_t);
    explicit Choosing(Choose choose) : choose_(choose) {}

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        while (!chosen_ && head_.size() < 2 && !in.empty()) {
            head_.push_back(in.front());
            in = in.subspan(1);
        }
        if (!chosen_) {
            if (head_.size() < 2) return op == Op::Finish ? fail("the compressed data is cut short") : Status::Ok;
            chosen_ = choose_(head_[0], head_[1]);
        }
        Status s = Status::Ok;
        if (given_ < head_.size()) {
            std::span<const uint8_t> head = std::span<const uint8_t>(head_).subspan(given_);
            s = chosen_->run(head, out, Op::Process);
            given_ = head_.size() - head.size();
        }
        if (s == Status::Ok) s = chosen_->run(in, out, op);
        return s == Status::Error ? fail(chosen_->error()) : s;
    }

private:
    Choose choose_;
    std::vector<uint8_t> head_;
    size_t given_ = 0;
    std::unique_ptr<Stream> chosen_;
};

// "deflate" is zlib's format, and from some servers DEFLATE without it.
std::unique_ptr<Stream> chooseDeflate(uint8_t a, uint8_t b) {
    const bool zlib = (a & 15) == 8 && (a >> 4) <= 7 && (a * 256 + b) % 31 == 0;
    return makeInflateDecoder(zlib ? Format::Zlib : Format::Raw, {});
}
std::unique_ptr<Stream> chooseUnzip(uint8_t a, uint8_t b) {
    return makeInflateDecoder(a == 0x1f && b == 0x8b ? Format::Gzip : Format::Zlib, {});
}

}  // namespace

std::unique_ptr<Stream> makeEncoder(Format format, const EncoderOptions& options) {
    switch (format) {
    case Format::Brotli: return makeBrotliEncoder(options);
    case Format::Zstd: return makeZstdEncoder(options);
    case Format::Xz: return makeXzEncoder(options);
    case Format::Bzip2: return makeBzip2Encoder(options);
    case Format::Lz4: return makeLz4Encoder(options);
    default: return makeDeflateEncoder(format, options);
    }
}

std::unique_ptr<Stream> makeDecoder(Format format, const DecoderOptions& options) {
    switch (format) {
    case Format::Brotli: return makeBrotliDecoder(options);
    case Format::Zstd: return makeZstdDecoder(options);
    case Format::Xz: return makeXzDecoder(options);
    case Format::Bzip2: return makeBzip2Decoder(options);
    case Format::Lz4: return makeLz4Decoder(options);
    default: return makeInflateDecoder(format, options);
    }
}

std::unique_ptr<Stream> makeUnzipDecoder() { return std::make_unique<Choosing>(chooseUnzip); }

Status pump(Stream& stream, std::span<const uint8_t>& in, Op op, std::vector<uint8_t>& out, size_t limit,
            std::string* error) {
    std::vector<uint8_t> buffer(kPiece);
    for (;;) {
        std::span<uint8_t> room(buffer);
        const Status s = stream.run(in, room, op);
        const size_t made = buffer.size() - room.size();
        if (s == Status::Error) {
            if (error) *error = stream.error();
            return s;
        }
        if (made > limit - std::min(limit, out.size())) {
            if (error) *error = "there is more of it than " + std::to_string(limit) + " bytes";
            return Status::Error;
        }
        out.insert(out.end(), buffer.begin(), buffer.begin() + std::ptrdiff_t(made));
        if (s != Status::OutputFull) return s;
    }
}

bool compress(Format format, std::span<const uint8_t> in, std::vector<uint8_t>& out, const EncoderOptions& options,
              std::string* error) {
    EncoderOptions o = options;
    o.contentSize = in.size();
    return pump(*makeEncoder(format, o), in, Op::Finish, out, SIZE_MAX, error) == Status::End;
}

bool decompress(Format format, std::span<const uint8_t> in, std::vector<uint8_t>& out, size_t limit,
                const DecoderOptions& options, std::string* error) {
    if (pump(*makeDecoder(format, options), in, Op::Finish, out, limit, error) != Status::End) return false;
    if (in.empty()) return true;
    if (error) *error = "there is something after the compressed data";
    return false;
}

std::unique_ptr<Stream> makeContentDecoder(std::string_view header, bool* unknown) {
    if (unknown) *unknown = false;
    std::unique_ptr<Stream> all;
    size_t count = 0;
    // The last one applied is the first to come off.
    while (!header.empty()) {
        const size_t comma = header.rfind(',');
        std::string_view name = comma == std::string_view::npos ? header : header.substr(comma + 1);
        header = comma == std::string_view::npos ? std::string_view{} : header.substr(0, comma);
        const size_t from = name.find_first_not_of(" \t"), to = name.find_last_not_of(" \t\r\n");
        name = from == std::string_view::npos || to == std::string_view::npos || to < from
                   ? std::string_view{}
                   : name.substr(from, to - from + 1);
        std::string lower(name);
        for (char& c : lower) if (c >= 'A' && c <= 'Z') c = char(c + 32);
        std::unique_ptr<Stream> next;
        if (lower.empty() || lower == "identity") continue;
        if (lower == "gzip" || lower == "x-gzip") {
            next = makeDecoder(Format::Gzip);
        } else if (lower == "deflate") {
            next = std::make_unique<Choosing>(chooseDeflate);
        } else if (lower == "br") {
            next = makeDecoder(Format::Brotli);
        } else if (lower == "zstd") {
            // (RFC 9659: no more than 8 MB of window over HTTP.)
            DecoderOptions o;
            o.maxWindowBits = 23;
            next = makeDecoder(Format::Zstd, o);
        }
        if (!next || ++count > 4) {
            if (unknown) *unknown = true;
            return nullptr;
        }
        if (all) next = piped(std::move(all), std::move(next));
        all = std::move(next);
    }
    return all;
}

}  // namespace brokit::compress
