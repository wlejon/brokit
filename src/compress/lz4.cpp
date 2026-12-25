#include "compress/lz4.h"

#include "compress/checksums.h"
#include "compress/history.h"
#include "compress/input_window.h"
#include "compress/match_finder.h"

#include <algorithm>

namespace brokit::compress {

namespace {

constexpr uint32_t kMagic = 0x184D2204, kSkippable = 0x184D2A50, kWindow = 65535, kShortest = 4;
constexpr uint32_t kStoredBit = 1u << 31;

uint32_t little(const uint8_t* p) {
    return uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24;
}
void put(std::vector<uint8_t>& out, uint64_t v, size_t n) {
    for (size_t k = 0; k < n; ++k) out.push_back(uint8_t(v >> (8 * k)));
}
uint32_t hashOf(std::span<const uint8_t> bytes) {
    Xxh32 h;
    h.add(bytes);
    return h.value();
}

class Decoder final : public Stream {
public:
    explicit Decoder(const DecoderOptions& o) : joined_(o.concatenated), dictionary_(o.dictionary) {
        if (dictionary_.size() > kWindow) dictionary_.erase(dictionary_.begin(), dictionary_.end() - kWindow);
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        for (;;) {
            history_.drain(out);
            if (history_.waiting()) return Status::OutputFull;
            switch (state_) {
            case State::Magic: {
                if (over_) return Status::End;
                if (frames_ && !joined_) return Status::End;
                if (frames_ && held_.empty() && in.empty()) return op == Op::Finish ? Status::End : Status::Ok;
                if (!gather(in, 4)) return starved(op);
                const uint32_t magic = little(held_.data());
                if (magic >> 4 == kSkippable >> 4) {
                    next(State::SkipSize);
                } else if (magic == kMagic) {
                    next(State::Flags);
                } else if (frames_) {
                    // Not of the stream: what this call took of it goes back.
                    const size_t back = std::min(taken_, held_.size());
                    in = {in.data() - back, in.size() + back};
                    over_ = true;
                } else {
                    return fail("this is not lz4 data");
                }
                break;
            }
            case State::SkipSize:
                if (!gather(in, 4)) return starved(op);
                left_ = little(held_.data());
                next(State::Skip);
                break;
            case State::Skip: {
                const size_t n = std::min<size_t>(left_, in.size());
                in = in.subspan(n);
                left_ -= uint32_t(n);
                if (left_) return starved(op);
                ++frames_;
                next(State::Magic);
                break;
            }
            case State::Flags:
                if (!gather(in, 2)) return starved(op);
                flags_ = held_[0];
                most_ = size_t{1} << (8 + 2 * (held_[1] >> 4 & 7));
                if (flags_ >> 6 != 1 || flags_ & 2 || held_[1] & 0x8F || most_ < 1 << 16) {
                    return fail("the lz4 data is of a kind that is not known");
                }
                state_ = State::Header;
                break;
            case State::Header: {
                const size_t size = 2 + (flags_ & 8 ? 8 : 0) + (flags_ & 1 ? 4 : 0) + 1;
                if (!gather(in, size)) return starved(op);
                if (uint8_t(hashOf({held_.data(), size - 1}) >> 8) != held_[size - 1]) return damaged();
                said_ = UINT64_MAX;
                if (flags_ & 8) said_ = little(held_.data() + 2) | uint64_t{little(held_.data() + 6)} << 32;
                if (flags_ & 1 && dictionary_.empty()) return fail("the lz4 data needs a dictionary");
                beginBlocks();
                made_ = 0;
                content_.reset();
                next(State::BlockSize);
                break;
            }
            case State::BlockSize: {
                if (!gather(in, 4)) return starved(op);
                const uint32_t v = little(held_.data());
                stored_ = v >> 31;
                size_ = v & ~kStoredBit;
                if (size_ > most_) return damaged();
                next(v ? State::Block : State::End);
                break;
            }
            case State::Block: {
                const size_t all = size_ + (flags_ & 16 ? 4 : 0);
                if (!gather(in, all)) return starved(op);
                const std::span<const uint8_t> block(held_.data(), size_);
                if (flags_ & 16 && hashOf(block) != little(held_.data() + size_)) return mismatched();
                if (flags_ & 32) beginBlocks();
                if (!history_.room(most_)) return damaged();
                const size_t before = history_.size();
                if (stored_) {
                    history_.append(block.data(), block.size());
                } else if (!decode(block)) {
                    return damaged();
                }
                const size_t n = history_.size() - before;
                made_ += n;
                if (flags_ & 4) content_.add({history_.end() - n, n});
                next(State::BlockSize);
                break;
            }
            case State::End:
                if (!gather(in, flags_ & 4 ? 4 : 0)) return starved(op);
                if (flags_ & 4 && content_.value() != little(held_.data())) return mismatched();
                if (said_ != UINT64_MAX && made_ != said_) return fail("the lz4 data is not as long as it says");
                ++frames_;
                next(State::Magic);
                break;
            }
        }
    }

private:
    enum class State { Magic, SkipSize, Skip, Flags, Header, BlockSize, Block, End };

    Status damaged() { return fail("the lz4 data is damaged"); }
    Status mismatched() { return fail("the lz4 data's checksum does not match"); }
    Status starved(Op op) { return op == Op::Finish ? fail("the compressed data is cut short") : Status::Ok; }
    void next(State s) {
        state_ = s;
        held_.clear();
    }
    bool gather(std::span<const uint8_t>& in, size_t n) {
        const size_t take = std::min(in.size(), n - held_.size());
        held_.insert(held_.end(), in.begin(), in.begin() + std::ptrdiff_t(take));
        in = in.subspan(take);
        taken_ = take;
        return held_.size() == n;
    }
    // Nothing before what comes next but the dictionary.
    void beginBlocks() {
        history_.reset(kWindow + 1, 2 * most_);
        if (!dictionary_.empty()) history_.preset(dictionary_.data(), dictionary_.size());
    }

    static bool longer(std::span<const uint8_t> in, size_t& at, size_t& n) {
        for (uint8_t b = 255; b == 255; ++at) {
            if (at == in.size()) return false;
            b = in[at];
            n += b;
        }
        return true;
    }
    bool decode(std::span<const uint8_t> in) {
        const size_t limit = history_.size() + most_;
        for (size_t at = 0; at < in.size();) {
            const uint8_t token = in[at++];
            size_t literals = token >> 4;
            if (literals == 15 && !longer(in, at, literals)) return false;
            if (literals > in.size() - at || literals > limit - history_.size()) return false;
            history_.append(in.data() + at, literals);
            at += literals;
            if (at == in.size()) return true;   // the last sequence has no copy
            if (in.size() - at < 2) return false;
            const size_t distance = in[at] | size_t{in[at + 1]} << 8;
            at += 2;
            size_t length = token & 15;
            if (length == 15 && !longer(in, at, length)) return false;
            length += kShortest;
            if (!distance || distance > history_.size() || length > limit - history_.size()) return false;
            history_.copy(distance, length);
        }
        return false;
    }

    bool joined_, over_ = false, stored_ = false;
    std::vector<uint8_t> dictionary_, held_;
    State state_ = State::Magic;
    History history_;
    Xxh32 content_;
    size_t most_ = 0, size_ = 0, taken_ = 0;
    uint64_t said_ = 0, made_ = 0, frames_ = 0;
    uint32_t left_ = 0;
    uint8_t flags_ = 0;
};

class Encoder final : public Stream {
public:
    explicit Encoder(const EncoderOptions& o) : contentSize_(o.contentSize) {
        const int level = o.level == EncoderOptions::kDefaultLevel ? 1 : std::clamp(o.level, 1, 12);
        depth_ = 1u << (level - 1);
        lazy_ = level < 3 ? 0 : level < 9 ? 1 : 2;
        input_.setup(16, kBlock);
        std::span<const uint8_t> dictionary(o.dictionary);
        dictionary = dictionary.last(std::min<size_t>(dictionary.size(), kWindow));
        input_.preset(dictionary);
        finder_.setup(16, level < 3 ? 14 : 16, 4);

        std::vector<uint8_t>& out = pending_.bytes;
        put(out, kMagic, 4);
        const bool sized = contentSize_ != UINT64_MAX;
        // Blocks that reach back into the ones before them, and a checksum of all.
        out.push_back(uint8_t(0x44 | (sized ? 8 : 0)));
        out.push_back(5 << 4);   // of at most 256 KB
        if (sized) put(out, contentSize_, 8);
        out.push_back(uint8_t(hashOf(std::span<const uint8_t>(out).subspan(4)) >> 8));
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        for (;;) {
            if (!pending_.drain(out)) return Status::OutputFull;
            if (over_) return Status::End;
            if (!in.empty() && !input_.full()) {
                if (const uint32_t drop = input_.take(in)) finder_.slide(drop);
            }
            const bool last = op == Op::Finish && in.empty();
            if (input_.waiting() && (last || input_.full() || op == Op::Flush)) {
                encode();
            } else if (last) {
                if (contentSize_ != UINT64_MAX && total_ != contentSize_) return fail("the content is not as long as was said");
                put(pending_.bytes, 0, 4);
                put(pending_.bytes, hash_.value(), 4);
                over_ = true;
            } else {
                return Status::Ok;
            }
        }
    }

private:
    static constexpr size_t kBlock = 256 * 1024;
    // The format wants the last bytes of a block to be literals.
    static constexpr uint32_t kLastLiterals = 5, kLastCopy = 12;

    static void putLength(std::vector<uint8_t>& out, size_t n) {
        if (n < 15) return;
        for (n -= 15; n >= 255; n -= 255) out.push_back(255);
        out.push_back(uint8_t(n));
    }
    static void putSequence(std::vector<uint8_t>& out, std::span<const uint8_t> literals, const Match& m) {
        const size_t rest = m.length ? m.length - kShortest : 0;
        out.push_back(uint8_t(std::min<size_t>(literals.size(), 15) << 4 | std::min<size_t>(rest, 15)));
        putLength(out, literals.size());
        out.insert(out.end(), literals.begin(), literals.end());
        if (!m.length) return;
        put(out, m.distance, 2);
        putLength(out, rest);
    }

    Match longest(const uint8_t* data, uint32_t pos, uint32_t end) {
        Match best;
        finder_.each(data, pos, end, end - kLastLiterals - pos, std::min(kWindow, pos), depth_, 0,
                     [&](uint32_t n, uint32_t d) {
                         best = {n, d};
                         return true;
                     });
        return best;
    }

    void encode() {
        const uint8_t* data = input_.data();
        const uint32_t from = uint32_t(input_.start()), end = uint32_t(input_.end()), size = end - from;
        hash_.add({data + from, size});
        total_ += size;
        std::vector<uint8_t>& out = pending_.bytes;
        const size_t head = out.size();
        put(out, 0, 4);
        uint32_t pos = from, since = from;
        while (pos + kLastCopy < end) {
            Match m = longest(data, pos, end);
            if (m.length < kShortest) {
                pos += depth_ < 4 ? 1 + std::min((pos - since) >> 6, 32u) : 1;
                continue;
            }
            for (uint32_t k = 0; k < lazy_ && pos + 1 + kLastCopy < end; ++k) {
                const Match later = longest(data, pos + 1, end);
                if (later.length <= m.length + 1) break;
                m = later;
                ++pos;
            }
            // (The bytes before may be the same too.)
            while (pos > since && m.distance < pos && data[pos - 1] == data[pos - 1 - m.distance]) {
                --pos;
                ++m.length;
            }
            putSequence(out, {data + since, pos - since}, m);
            pos += m.length;
            since = pos;
            if (depth_ < 4) finder_.skip(pos - 2);
        }
        putSequence(out, {data + since, end - since}, {});
        size_t packed = out.size() - head - 4;
        if (packed >= size) {
            out.resize(head + 4);
            out.insert(out.end(), data + from, data + end);
            packed = size | size_t{kStoredBit};
        }
        for (size_t k = 0; k < 4; ++k) out[head + k] = uint8_t(packed >> (8 * k));
        input_.encoded();
    }

    uint64_t contentSize_, total_ = 0;
    uint32_t depth_ = 1, lazy_ = 0;
    bool over_ = false;
    InputWindow input_;
    MatchFinder finder_;
    Xxh32 hash_;
    Pending pending_;
};

}  // namespace

std::unique_ptr<Stream> makeLz4Encoder(const EncoderOptions& options) { return std::make_unique<Encoder>(options); }
std::unique_ptr<Stream> makeLz4Decoder(const DecoderOptions& options) { return std::make_unique<Decoder>(options); }

}  // namespace brokit::compress
