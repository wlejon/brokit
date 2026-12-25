// The .xz file format (version 1.2.0): blocks of LZMA2, with filters before it
// when reading, each with a checksum, and an index of them all.

#include "compress/checksums.h"
#include "compress/filters.h"
#include "compress/input_window.h"
#include "compress/lzma.h"
#include "compress/pipe.h"

#include <algorithm>
#include <array>

namespace brokit::compress {

namespace {

constexpr std::array<uint8_t, 6> kHeadMagic{0xFD, '7', 'z', 'X', 'Z', 0};
constexpr std::array<uint8_t, 2> kFootMagic{'Y', 'Z'};
constexpr uint8_t kNoCheck = 0, kCrc32 = 1, kCrc64 = 4, kSha256 = 10;

uint32_t little(const uint8_t* p) {
    return uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24;
}
void put(std::vector<uint8_t>& out, uint64_t v, size_t n) {
    for (size_t k = 0; k < n; ++k) out.push_back(uint8_t(v >> (8 * k)));
}
void putNumber(std::vector<uint8_t>& out, uint64_t v) {
    for (; v >= 0x80; v >>= 7) out.push_back(uint8_t(v | 0x80));
    out.push_back(uint8_t(v));
}

// The checksum of a block's content.
class Check {
public:
    static size_t size(uint8_t kind) { return kind ? size_t{4} << ((kind - 1) / 3) : 0; }

    void begin(uint8_t kind) {
        kind_ = kind;
        crc32_ = 0;
        crc64_ = 0;
        sha_.reset();
    }
    void add(std::span<const uint8_t> bytes) {
        if (kind_ == kCrc32) crc32_ = crc32(bytes, crc32_);
        if (kind_ == kCrc64) crc64_ = crc64(bytes, crc64_);
        if (kind_ == kSha256) sha_.add(bytes);
    }
    // Nothing for a kind that is not known here, which cannot be checked.
    std::vector<uint8_t> value() const {
        std::vector<uint8_t> v;
        if (kind_ == kCrc32) put(v, crc32_, 4);
        if (kind_ == kCrc64) put(v, crc64_, 8);
        if (kind_ == kSha256) {
            const auto s = sha_.value();
            v.assign(s.begin(), s.end());
        }
        return v;
    }

private:
    uint8_t kind_ = kNoCheck;
    uint32_t crc32_ = 0;
    uint64_t crc64_ = 0;
    Sha256 sha_;
};

// The sizes of all blocks, as a digest: a file may have any number of them.
struct Records {
    uint64_t count = 0, unpadded = 0, content = 0;
    Sha256 digest;
    void add(uint64_t blockSize, uint64_t contentSize) {
        ++count;
        unpadded += (blockSize + 3) & ~uint64_t{3};
        content += contentSize;
        std::vector<uint8_t> bytes;
        put(bytes, blockSize, 8);
        put(bytes, contentSize, 8);
        digest.add(bytes);
    }
    bool same(const Records& o) const {
        return count == o.count && unpadded == o.unpadded && content == o.content && digest.value() == o.digest.value();
    }
};

class Decoder final : public Stream {
public:
    explicit Decoder(const DecoderOptions& o)
        : maxWindow_(uint64_t{1} << (o.maxWindowBits ? std::clamp(o.maxWindowBits, 12, 32) : 27)), joined_(o.concatenated) {}

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        for (;;) {
            switch (state_) {
            case State::Magic:
                if (!gather(in, 12)) return starved(op);
                if (!std::equal(kHeadMagic.begin(), kHeadMagic.end(), held_.begin())) return fail("this is not xz data");
                if (little(held_.data() + 8) != crc32({held_.data() + 6, 2})) return damaged();
                if (held_[6] || held_[7] > 15) return fail("the xz data is of a newer kind");
                kind_ = held_[7];
                blocks_ = {};
                next(State::BlockSize);
                break;
            case State::BlockSize:
                if (!gather(in, 1)) return starved(op);
                if (!held_[0]) {
                    index_ = {};
                    indexSize_ = 1;
                    indexCrc_ = crc32(held_);
                    next(State::IndexCount);
                } else {
                    state_ = State::BlockHeader;
                }
                break;
            case State::BlockHeader: {
                const size_t size = (size_t{held_[0]} + 1) * 4;
                if (!gather(in, size)) return starved(op);
                if (little(held_.data() + size - 4) != crc32({held_.data(), size - 4})) return damaged();
                if (!beginBlock(size)) return Status::Error;
                next(State::Block);
                break;
            }
            case State::Block: {
                const std::span<uint8_t> before = out;
                const size_t had = in.size();
                const Status s = block_->run(in, out, op);
                packed_ += had - in.size();
                const auto made = before.first(before.size() - out.size());
                content_ += made.size();
                check_.add(made);
                if (s == Status::Error) return fail(block_->error());
                if (packed_ > saidPacked_ || content_ > saidContent_) return damaged();
                if (s != Status::End) return s;
                if ((saidPacked_ != UINT64_MAX && packed_ != saidPacked_) ||
                    (saidContent_ != UINT64_MAX && content_ != saidContent_)) {
                    return damaged();
                }
                block_.reset();
                next(State::Check);
                break;
            }
            case State::Check: {
                const size_t padding = size_t(0 - packed_) & 3;
                if (!gather(in, padding + Check::size(kind_))) return starved(op);
                for (size_t k = 0; k < padding; ++k) if (held_[k]) return damaged();
                const std::vector<uint8_t> want = check_.value();
                if (!std::equal(want.begin(), want.end(), held_.begin() + std::ptrdiff_t(padding))) {
                    return fail("the xz data's checksum does not match");
                }
                blocks_.add(headerSize_ + packed_ + Check::size(kind_), content_);
                next(State::BlockSize);
                break;
            }
            case State::IndexCount:
            case State::IndexPacked:
            case State::IndexContent: {
                uint64_t v = 0;
                if (const Number n = number(in, v); n != Number::Read) return n == Number::Bad ? damaged() : starved(op);
                if (state_ == State::IndexCount) {
                    if (v != blocks_.count) return damaged();
                    next(v ? State::IndexPacked : State::IndexEnd);
                } else if (state_ == State::IndexPacked) {
                    recordPacked_ = v;
                    next(State::IndexContent);
                } else {
                    index_.add(recordPacked_, v);
                    next(index_.count < blocks_.count ? State::IndexPacked : State::IndexEnd);
                }
                break;
            }
            case State::IndexEnd: {
                const size_t padding = size_t(0 - indexSize_) & 3;
                if (!gather(in, padding + 4)) return starved(op);
                for (size_t k = 0; k < padding; ++k) if (held_[k]) return damaged();
                if (little(held_.data() + padding) != crc32({held_.data(), padding}, indexCrc_)) return damaged();
                if (!index_.same(blocks_)) return damaged();
                indexSize_ += padding + 4;
                next(State::Foot);
                break;
            }
            case State::Foot:
                if (!gather(in, 12)) return starved(op);
                if (little(held_.data()) != crc32({held_.data() + 4, 6}) ||
                    (uint64_t{little(held_.data() + 4)} + 1) * 4 != indexSize_ || held_[8] || held_[9] != kind_ ||
                    held_[10] != kFootMagic[0] || held_[11] != kFootMagic[1]) {
                    return damaged();
                }
                next(State::Between);
                break;
            case State::Between:
                if (!joined_) return Status::End;
                // Zeros in fours, and perhaps another stream.
                while (!in.empty() && !in.front()) {
                    in = in.subspan(1);
                    ++zeros_;
                }
                if (in.empty()) {
                    if (op != Op::Finish) return Status::Ok;
                    return zeros_ % 4 ? damaged() : Status::End;
                }
                if (in.front() != kHeadMagic[0] || zeros_ % 4) return Status::End;
                zeros_ = 0;
                next(State::Magic);
                break;
            }
        }
    }

private:
    enum class State {
        Magic, BlockSize, BlockHeader, Block, Check, IndexCount, IndexPacked, IndexContent, IndexEnd, Foot, Between
    };
    enum class Number { Read, Input, Bad };

    Status damaged() { return fail("the xz data is damaged"); }
    Status starved(Op op) { return op == Op::Finish ? fail("the compressed data is cut short") : Status::Ok; }
    void next(State s) {
        state_ = s;
        held_.clear();
    }
    bool gather(std::span<const uint8_t>& in, size_t n) {
        const size_t take = std::min(in.size(), n - held_.size());
        held_.insert(held_.end(), in.begin(), in.begin() + std::ptrdiff_t(take));
        in = in.subspan(take);
        return held_.size() == n;
    }

    // Seven bits to a byte, at most nine of them, and no longer than needed.
    static bool finished(std::span<const uint8_t> bytes, uint64_t& v) {
        v = 0;
        for (size_t k = 0; k < bytes.size(); ++k) v |= uint64_t(bytes[k] & 0x7F) << (7 * k);
        return bytes.size() == 1 || bytes.back() != 0;
    }
    Number number(std::span<const uint8_t>& in, uint64_t& v) {
        while (!in.empty()) {
            held_.push_back(in.front());
            in = in.subspan(1);
            if (held_.back() & 0x80) {
                if (held_.size() == 9) return Number::Bad;
                continue;
            }
            indexCrc_ = crc32(held_, indexCrc_);
            indexSize_ += held_.size();
            return finished(held_, v) ? Number::Read : Number::Bad;
        }
        return Number::Input;
    }

    bool beginBlock(size_t size) {
        std::span<const uint8_t> h(held_);
        h = h.subspan(2, size - 6);
        const uint8_t flags = held_[1];
        bool good = !(flags & 0x3C);
        const auto read = [&]() -> uint64_t {
            size_t n = 0;
            while (n < h.size() && n < 9 && h[n] & 0x80) ++n;
            uint64_t v = 0;
            if (n >= h.size() || n == 9 || !finished(h.first(n + 1), v)) {
                good = false;
                return 0;
            }
            h = h.subspan(n + 1);
            return v;
        };
        headerSize_ = size;
        packed_ = content_ = 0;
        saidPacked_ = flags & 0x40 ? read() : UINT64_MAX;
        saidContent_ = flags & 0x80 ? read() : UINT64_MAX;
        // The last filter is LZMA2; the others are undone after it, last to first.
        std::vector<std::unique_ptr<Stream>> filters;
        const size_t count = (flags & 3) + size_t{1};
        for (size_t k = 0; k < count && good; ++k) {
            const uint64_t id = read(), length = read();
            if (!good || length > h.size()) {
                good = false;
                break;
            }
            const auto properties = h.first(size_t(length));
            h = h.subspan(size_t(length));
            const bool last = k + 1 == count;
            if (last != (id == 0x21)) {
                fail("the xz data has filters that are not known");
                return false;
            }
            if (id == 0x21 || id == 0x03) {
                if (length != 1) good = false;
                else if (last) filters.push_back(makeLzma2Decoder(properties[0], maxWindow_));
                else filters.push_back(makeDeltaDecoder(uint32_t{properties[0]} + 1));
                continue;
            }
            static constexpr std::array<Branch, 7> kBranches{Branch::X86, Branch::PowerPc, Branch::Ia64, Branch::Arm,
                                                             Branch::ArmThumb, Branch::Sparc, Branch::Arm64};
            if (id < 4 || id > 10) {
                fail("the xz data has filters that are not known");
                return false;
            }
            if (length != 0 && length != 4) good = false;
            else filters.push_back(makeBranchDecoder(kBranches[size_t(id) - 4], length ? little(properties.data()) : 0));
        }
        if (!good || std::any_of(h.begin(), h.end(), [](uint8_t b) { return b != 0; })) {
            damaged();
            return false;
        }
        block_ = std::move(filters.back());
        for (size_t k = filters.size() - 1; k-- > 0;) block_ = piped(std::move(block_), std::move(filters[k]));
        check_.begin(kind_);
        return true;
    }

    uint64_t maxWindow_;
    bool joined_;
    State state_ = State::Magic;
    std::vector<uint8_t> held_;
    uint8_t kind_ = 0;
    std::unique_ptr<Stream> block_;
    size_t headerSize_ = 0;
    uint64_t packed_ = 0, content_ = 0, saidPacked_ = 0, saidContent_ = 0;
    brokit::compress::Check check_;
    Records blocks_, index_;
    uint64_t indexSize_ = 0, recordPacked_ = 0, zeros_ = 0;
    uint32_t indexCrc_ = 0;
};

class Encoder final : public Stream {
public:
    explicit Encoder(const EncoderOptions& o) {
        uint8_t code = 0;
        lzma_ = makeLzma2Encoder(o.level, o.windowBits, o.contentSize, code);
        std::vector<uint8_t>& out = pending_.bytes;
        out.assign(kHeadMagic.begin(), kHeadMagic.end());
        put(out, 0, 1);
        put(out, kCrc64, 1);
        put(out, crc32({out.data() + 6, 2}), 4);
        // One filter, no sizes, and zeros up to a multiple of four.
        const std::array<uint8_t, 8> header{2, 0, 0x21, 1, code, 0, 0, 0};
        out.insert(out.end(), header.begin(), header.end());
        put(out, crc32(header), 4);
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        for (;;) {
            if (!pending_.drain(out)) return Status::OutputFull;
            if (over_) return Status::End;
            const std::span<const uint8_t> before = in;
            const size_t room = out.size();
            const Status s = lzma_->run(in, out, op);
            const auto taken = before.first(before.size() - in.size());
            check_ = crc64(taken, check_);
            content_ += taken.size();
            packed_ += room - out.size();
            if (s != Status::End) return s;
            end();
            over_ = true;
        }
    }

private:
    void end() {
        std::vector<uint8_t>& out = pending_.bytes;
        put(out, 0, size_t(0 - packed_) & 3);
        put(out, check_, 8);
        const size_t from = out.size();
        out.push_back(0);
        putNumber(out, 1);
        putNumber(out, 12 + packed_ + 8);
        putNumber(out, content_);
        while ((out.size() - from) & 3) out.push_back(0);
        put(out, crc32({out.data() + from, out.size() - from}), 4);
        std::vector<uint8_t> foot;
        put(foot, (out.size() - from) / 4 - 1, 4);
        put(foot, 0, 1);
        put(foot, kCrc64, 1);
        put(out, crc32(foot), 4);
        out.insert(out.end(), foot.begin(), foot.end());
        out.insert(out.end(), kFootMagic.begin(), kFootMagic.end());
    }

    std::unique_ptr<Stream> lzma_;
    uint64_t check_ = 0, content_ = 0, packed_ = 0;
    bool over_ = false;
    Pending pending_;
};

}  // namespace

std::unique_ptr<Stream> makeXzDecoder(const DecoderOptions& options) { return std::make_unique<Decoder>(options); }
std::unique_ptr<Stream> makeXzEncoder(const EncoderOptions& options) { return std::make_unique<Encoder>(options); }

}  // namespace brokit::compress
