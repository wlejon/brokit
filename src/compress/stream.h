#pragma once

// Compression and decompression, a piece at a time: Brotli (RFC 7932),
// Zstandard (RFC 8878), gzip, zlib and raw DEFLATE, xz, bzip2 and lz4's frames.
// (archive.h reads tar, 7z and rar over them.) A library of its own
// (brokit_compress) that knows nothing of JavaScript, so a host links it alone.
//
// Every direction of every format is a Stream. Decoders are for data from
// anywhere: memory is bounded by the window the options allow, nothing is read
// or written outside the buffers, and damaged data ends in Status::Error with
// a sentence in error().

#include <cstddef>
#include <cstdint>
#include <memory>
#include <span>
#include <string>
#include <string_view>
#include <vector>

namespace brokit::compress {

enum class Format { Gzip, Zlib, Raw, Brotli, Zstd, Xz, Bzip2, Lz4 };

enum class Op {
    Process,   // more input will follow
    Flush,     // an encoder gives out everything it was given so far
    Finish     // there is no more input
};

enum class Status {
    Ok,           // the input is all taken, and what it made is all given
    OutputFull,   // there is more output: call again with room for it, the same `op` and what is left of `in`
    End,          // the stream is over; what a decoder left in `in` is not part of it
    Error
};

class Stream {
public:
    virtual ~Stream() = default;
    /// Takes bytes from the front of `in` and puts bytes at the front of
    /// `out`; both are shortened by what was used.
    virtual Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) = 0;
    /// What was wrong, once run() has answered Error.
    const std::string& error() const { return error_; }

protected:
    Status fail(std::string why) {
        error_ = std::move(why);
        return Status::Error;
    }
    std::string error_;
};

enum class BrotliMode { Generic, Text, Font };

/// What DEFLATE looks for: Filtered leaves short copies alone, HuffmanOnly
/// makes none, Rle only ones of the byte before; Fixed uses the fixed codes.
enum class DeflateStrategy { Default, Filtered, HuffmanOnly, Rle, Fixed };

struct EncoderOptions {
    /// DEFLATE 0 to 10 (6; 10 is many times slower than 9), Brotli 0 to 11
    /// (11), Zstandard 1 to 22 (3), where a negative one is faster than 1, xz
    /// 0 to 9 (6), bzip2 1 to 9 (9), lz4 1 to 12 (1). kDefaultLevel is the
    /// format's own default.
    static constexpr int kDefaultLevel = -1000000;
    int level = kDefaultLevel;
    /// Bits of the window: DEFLATE 9 to 15 (15), Brotli 10 to 24 (22),
    /// Zstandard 10 to 27; 0 leaves it to the level.
    int windowBits = 0;
    BrotliMode mode = BrotliMode::Generic;
    DeflateStrategy strategy = DeflateStrategy::Default;
    /// DEFLATE, 1 to 9: how much memory it takes, and how long its blocks are; 0 leaves it to the level.
    int memLevel = 0;
    /// Zstandard: a checksum of the content after it.
    bool checksum = false;
    /// How much there will be, when it is known. Brotli takes it for a hint;
    /// Zstandard writes it in the frame and refuses to finish with another amount.
    uint64_t contentSize = UINT64_MAX;
    /// Zstandard: a dictionary (one made by `zstd --train`, or any bytes likely
    /// to be repeated); zlib and raw DEFLATE: the bytes before the first.
    std::vector<uint8_t> dictionary;
};

struct DecoderOptions {
    /// The largest window (DEFLATE to 15, Brotli to 24, Zstandard to 31) a
    /// stream may ask for; 0 is 15, 24 and 27.
    int maxWindowBits = 0;
    /// All but Brotli, zlib and raw DEFLATE: one stream may follow another, and their contents are joined.
    bool concatenated = true;
    std::vector<uint8_t> dictionary;
};

std::unique_ptr<Stream> makeEncoder(Format format, const EncoderOptions& options = {});
std::unique_ptr<Stream> makeDecoder(Format format, const DecoderOptions& options = {});
/// Of gzip or zlib, whichever the data turns out to be.
std::unique_ptr<Stream> makeUnzipDecoder();

/// Runs `stream` over all of `in`, appending to `out`; stops at the end of the
/// stream, with what follows it left in `in`. Error too when `out` would pass
/// `limit` bytes; `error`, if given, gets the reason.
Status pump(Stream& stream, std::span<const uint8_t>& in, Op op, std::vector<uint8_t>& out,
            size_t limit = SIZE_MAX, std::string* error = nullptr);

/// The whole of it at once. False, with the reason, for damaged data, data cut
/// short, bytes after the end, or more than `limit` bytes of output.
bool compress(Format format, std::span<const uint8_t> in, std::vector<uint8_t>& out,
              const EncoderOptions& options = {}, std::string* error = nullptr);
bool decompress(Format format, std::span<const uint8_t> in, std::vector<uint8_t>& out,
                size_t limit = SIZE_MAX, const DecoderOptions& options = {}, std::string* error = nullptr);

/// Makes a dictionary of at most `size` bytes (100 KB is usual) for things like
/// `samples`, of which there should be some hundreds: EncoderOptions and
/// DecoderOptions take it for Zstandard. An `id` of 0 is made up from the
/// content. False, with the reason, when the samples have nothing in common.
bool trainZstdDictionary(std::span<const std::span<const uint8_t>> samples, size_t size, std::vector<uint8_t>& dictionary,
                         uint32_t id = 0, std::string* error = nullptr);

/// Whether the Brotli static dictionary is built in (brotli_tables.cpp).
bool hasBrotliDictionary();

uint32_t crc32(std::span<const uint8_t> bytes, uint32_t before = 0);

// ---- HTTP's Content-Encoding ---------------------------------------------------

/// What an Accept-Encoding header may ask for.
inline constexpr std::string_view kAcceptEncoding = "gzip, deflate, br, zstd";

/// A decoder of a body with this Content-Encoding header ("br", or a list in
/// the order they were applied). Null when there is nothing to decode:
/// `unknown` then tells an encoding that is not known from none.
std::unique_ptr<Stream> makeContentDecoder(std::string_view header, bool* unknown = nullptr);

}  // namespace brokit::compress
