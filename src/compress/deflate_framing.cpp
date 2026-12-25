// Gzip (RFC 1952) and zlib (RFC 1950) around raw DEFLATE.

#include "compress/checksums.h"
#include "compress/deflate.h"
#include "compress/input_window.h"
#include "compress/raw_deflate.h"

#include <algorithm>

namespace brokit::compress {

namespace {

class Encoder final : public Stream {
public:
    Encoder(Format format, const EncoderOptions& o) : format_(format) {
        // (A window of 256 bytes is asked for and written as one of 512, as zlib does.)
        const uint32_t windowBits = o.windowBits ? uint32_t(std::clamp(o.windowBits, 9, 15)) : 15;
        if (format == Format::Gzip && !o.dictionary.empty()) {   // (which gzip has no way to say)
            EncoderOptions without = o;
            without.dictionary.clear();
            raw_ = makeRawDeflate(without, windowBits);
        } else {
            raw_ = makeRawDeflate(o, windowBits);
        }
        const int level = o.level == EncoderOptions::kDefaultLevel ? 6 : o.level;
        std::vector<uint8_t>& out = pending_.bytes;
        if (format == Format::Gzip) {
            out = {0x1f, 0x8b, 8, 0, 0, 0, 0, 0, uint8_t(level >= 9 ? 2 : level == 1 ? 4 : 0), 3};
        } else if (format == Format::Zlib) {
            const uint32_t effort = level < 2 ? 0 : level < 6 ? 1 : level == 6 ? 2 : 3;
            uint32_t head = (windowBits - 8) << 12 | 8 << 8 | effort << 6 | (o.dictionary.empty() ? 0 : 32);
            head += 31 - head % 31;
            out = {uint8_t(head >> 8), uint8_t(head)};
            if (!o.dictionary.empty()) big(adler32(o.dictionary));
        }
        check_ = format == Format::Zlib ? 1 : 0;
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        for (;;) {
            if (!pending_.drain(out)) return Status::OutputFull;
            if (over_) return Status::End;
            const std::span<const uint8_t> before = in;
            const Status s = raw_->run(in, out, op);
            const auto taken = before.first(before.size() - in.size());
            if (format_ == Format::Gzip) check_ = crc32(taken, check_);
            if (format_ == Format::Zlib) check_ = adler32(taken, check_);
            total_ += uint32_t(taken.size());
            if (s == Status::Error) return fail(raw_->error());
            if (s != Status::End) return s;
            over_ = true;
            if (format_ == Format::Zlib) big(check_);
            if (format_ == Format::Gzip) {
                for (const uint32_t v : {check_, total_}) {
                    for (int k = 0; k < 4; ++k) pending_.bytes.push_back(uint8_t(v >> (8 * k)));
                }
            }
        }
    }

private:
    void big(uint32_t v) {
        for (int k = 3; k >= 0; --k) pending_.bytes.push_back(uint8_t(v >> (8 * k)));
    }

    Format format_;
    std::unique_ptr<Stream> raw_;
    bool over_ = false;
    uint32_t check_ = 0, total_ = 0;
    Pending pending_;
};

class Decoder final : public Stream {
public:
    Decoder(Format format, const DecoderOptions& o)
        : format_(format), joined_(o.concatenated),
          windowBits_(o.maxWindowBits ? uint32_t(std::clamp(o.maxWindowBits, 8, 15)) : 15), dictionary_(o.dictionary) {
        state_ = format == Format::Raw ? State::Body : State::Header;
        if (format == Format::Raw) raw_ = makeRawInflate(windowBits_, dictionary_);
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        for (;;) {
            switch (state_) {
            case State::Header:
                while (!in.empty() && state_ == State::Header) {
                    const uint8_t b = in.front();
                    in = in.subspan(1);
                    if (!(format_ == Format::Gzip ? gzipByte(b) : zlibByte(b))) return Status::Error;
                }
                if (state_ == State::Header) return starved(op);
                break;
            case State::Body: {
                const std::span<uint8_t> before = out;
                const Status s = raw_->run(in, out, op);
                const auto made = before.first(before.size() - out.size());
                if (format_ == Format::Gzip) check_ = crc32(made, check_);
                if (format_ == Format::Zlib) check_ = adler32(made, check_);
                total_ += uint32_t(made.size());
                if (s == Status::Error) return fail(raw_->error());
                if (s != Status::End) return s;
                state_ = format_ == Format::Raw ? State::Over : State::Trailer;
                at_ = 0;
                trailer_ = 0;
                break;
            }
            case State::Trailer: {
                const uint32_t size = format_ == Format::Gzip ? 8 : 4;
                for (; !in.empty() && at_ < size; ++at_, in = in.subspan(1)) {
                    trailer_ = size == 8 ? trailer_ | uint64_t(in.front()) << (8 * at_) : trailer_ << 8 | in.front();
                }
                if (at_ < size) return starved(op);
                if (uint32_t(trailer_) != check_) return fail("the compressed data's checksum does not match");
                if (size == 8 && uint32_t(trailer_ >> 32) != total_) return fail("the gzip data is not as long as it says");
                state_ = size == 8 && joined_ ? State::Between : State::Over;
                break;
            }
            case State::Between:
                if (in.empty()) return op == Op::Finish ? Status::End : Status::Ok;
                if (in.front() != 0x1f) {
                    state_ = State::Over;
                    break;
                }
                at_ = check_ = total_ = headerBytes_ = 0;
                part_ = Part::Fixed;
                state_ = State::Header;
                break;
            case State::Over: return Status::End;
            }
        }
    }

private:
    enum class State { Header, Body, Trailer, Between, Over };
    enum class Part { Fixed, ExtraSize, Extra, Name, Comment, Checksum };

    Status starved(Op op) { return op == Op::Finish ? fail("the compressed data is cut short") : Status::Ok; }
    bool refuse(const char* why) {
        fail(why);
        return false;
    }
    void body(uint32_t windowBits) {
        raw_ = makeRawInflate(windowBits, dictionary_);
        state_ = State::Body;
    }

    bool zlibByte(uint8_t b) {
        head_ = head_ << 8 | b;
        if (++at_ == 2) {
            if (head_ % 31 || (head_ >> 8 & 15) != 8 || head_ >> 12 > 7) return refuse("this is not zlib data");
            window_ = (head_ >> 12) + 8;
            if (window_ > windowBits_) return refuse("the zlib data has a larger window than is allowed");
            check_ = 1;
            if (head_ & 32) {
                head_ = 0;
                return true;
            }
            dictionary_.clear();
            body(window_);
        } else if (at_ == 6) {
            if (dictionary_.empty()) return refuse("Missing dictionary");
            if (adler32(dictionary_) != head_) return refuse("Bad dictionary");
            body(window_);
        }
        return true;
    }

    // Goes from one part of gzip's header to the next.
    bool gzipByte(uint8_t b) {
        if (++headerBytes_ > 1024 * 1024) return refuse("the gzip header is too large");
        switch (part_) {
        case Part::Fixed:
            if ((at_ == 0 && b != 0x1f) || (at_ == 1 && b != 0x8b)) return refuse("this is not gzip data");
            if (at_ == 2 && b != 8) return refuse("the gzip data is not compressed by DEFLATE");
            if (at_ == 3) flags_ = b;
            if (at_ == 3 && b & 0xE0) return refuse("the gzip header has flags that are not known");
            if (++at_ == 10) after(Part::Fixed);
            break;
        case Part::ExtraSize:
            extra_ |= uint32_t(b) << (8 * at_);
            if (++at_ == 2) after(extra_ ? Part::ExtraSize : Part::Extra);
            break;
        case Part::Extra:
            if (++at_ == extra_) after(Part::Extra);
            break;
        case Part::Name:
        case Part::Comment:
            if (!b) after(part_);
            break;
        case Part::Checksum:
            if (++at_ == 2) after(Part::Checksum);
            break;
        }
        return true;
    }
    void after(Part done) {
        at_ = 0;
        if (done == Part::ExtraSize) {
            part_ = Part::Extra;
        } else if (done < Part::ExtraSize && flags_ & 4) {
            extra_ = 0;
            part_ = Part::ExtraSize;
        } else if (done < Part::Name && flags_ & 8) {
            part_ = Part::Name;
        } else if (done < Part::Comment && flags_ & 16) {
            part_ = Part::Comment;
        } else if (done < Part::Checksum && flags_ & 2) {
            part_ = Part::Checksum;
        } else {
            dictionary_.clear();
            body(15);
        }
    }

    Format format_;
    bool joined_;
    uint32_t windowBits_, window_ = 15;
    std::vector<uint8_t> dictionary_;
    std::unique_ptr<Stream> raw_;
    State state_ = State::Body;
    Part part_ = Part::Fixed;
    uint32_t at_ = 0, extra_ = 0, headerBytes_ = 0, head_ = 0;
    uint8_t flags_ = 0;
    uint64_t trailer_ = 0;
    uint32_t check_ = 0, total_ = 0;
};

}  // namespace

std::unique_ptr<Stream> makeDeflateEncoder(Format format, const EncoderOptions& options) {
    return std::make_unique<Encoder>(format, options);
}

std::unique_ptr<Stream> makeInflateDecoder(Format format, const DecoderOptions& options) {
    return std::make_unique<Decoder>(format, options);
}

}  // namespace brokit::compress
