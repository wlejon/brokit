// LZMA and LZMA2 decoding. A symbol takes at most kSymbol bytes of input, so
// the loop runs as long as that many lie ahead, and the last few are decoded
// from a copy with zeros after them.

#include "compress/history.h"
#include "compress/lzma.h"
#include "compress/lzma_model.h"

namespace brokit::compress {

namespace {

using namespace lzma;

constexpr size_t kSymbol = 24;
constexpr size_t kSlack = 256 * 1024;

class RangeDecoder {
public:
    const uint8_t* at = nullptr;

    /// False when the first of the five bytes is not zero.
    bool begin() {
        range_ = UINT32_MAX;
        code_ = 0;
        for (int k = 1; k < 5; ++k) code_ = code_ << 8 | at[k];
        at += 5;
        return at[-5] == 0;
    }
    uint32_t bit(Prob& p) {
        normalize();
        const uint32_t bound = (range_ >> kProbBits) * p;
        if (code_ < bound) {
            range_ = bound;
            p = Prob(p + (((1u << kProbBits) - p) >> kMoveBits));
            return 0;
        }
        range_ -= bound;
        code_ -= bound;
        p = Prob(p - (p >> kMoveBits));
        return 1;
    }
    uint32_t tree(Prob* p, uint32_t bits) {
        uint32_t node = 1;
        for (uint32_t k = 0; k < bits; ++k) node = node << 1 | bit(p[node]);
        return node - (1u << bits);
    }
    uint32_t reversed(Prob* p, uint32_t bits) {
        uint32_t node = 1, v = 0;
        for (uint32_t k = 0; k < bits; ++k) {
            const uint32_t b = bit(p[node]);
            node = node << 1 | b;
            v |= b << k;
        }
        return v;
    }
    uint32_t direct(uint32_t bits) {
        uint32_t v = 0;
        for (; bits; --bits) {
            normalize();
            range_ >>= 1;
            const uint32_t b = code_ >= range_;
            if (b) code_ -= range_;
            v = v << 1 | b;
        }
        return v;
    }
    void normalize() {
        if (range_ >= kTop) return;
        range_ <<= 8;
        code_ = code_ << 8 | *at++;
    }
    bool atEnd() const { return code_ == 0; }

private:
    uint32_t range_ = 0, code_ = 0;
};

class Core {
public:
    enum class Result { Input, Output, Done, Mark, Bad };

    History history;
    RangeDecoder range;
    uint64_t window = 0;
    uint64_t left = 0;        // bytes still to be made; at 0, Done

    void newDictionary() { made_ = 0; }
    void newState(const Properties& p) {
        properties_ = p;
        newState();
    }
    void newState() {
        model_.reset(properties_);
        state_ = 0;
        recent_.fill(0);
    }
    /// Bytes that were not compressed are part of the dictionary too.
    void stored(size_t n) { made_ += n; }

    /// Decodes while the next symbol begins before `end` (and may be read past it).
    Result run(const uint8_t* end) {
        const uint32_t positions = (1u << properties_.pb) - 1;
        for (;;) {
            if (!left) return Result::Done;
            if (!history.room(kLongest)) return Result::Output;
            if (range.at >= end) return Result::Input;
            const uint32_t pos = uint32_t(made_) & positions;
            uint32_t length;
            if (!range.bit(model_.match[state_][pos])) {
                literal();
                continue;
            }
            if (!range.bit(model_.repeat[state_])) {
                recent_ = {0, recent_[0], recent_[1], recent_[2]};
                length = kShortest + readLength(model_.length, pos);
                state_ = afterMatch(state_);
                recent_[0] = readDistance(length);
                if (recent_[0] == UINT32_MAX) return Result::Mark;
            } else {
                if (!made_) return Result::Bad;
                if (!range.bit(model_.repeat0[state_])) {
                    if (!range.bit(model_.longRepeat[state_][pos])) {
                        state_ = afterShort(state_);
                        if (!copy(1)) return Result::Bad;
                        continue;
                    }
                } else if (!range.bit(model_.repeat1[state_])) {
                    std::swap(recent_[0], recent_[1]);
                } else if (!range.bit(model_.repeat2[state_])) {
                    recent_ = {recent_[2], recent_[0], recent_[1], recent_[3]};
                } else {
                    recent_ = {recent_[3], recent_[0], recent_[1], recent_[2]};
                }
                length = kShortest + readLength(model_.repeatLength, pos);
                state_ = afterRepeat(state_);
            }
            if (!copy(length)) return Result::Bad;
        }
    }

private:
    bool copy(uint32_t length) {
        const uint64_t d = uint64_t{recent_[0]} + 1;
        if (d > made_ || d > window || length > left) return false;
        history.copy(size_t(d), length);
        made_ += length;
        left -= length;
        return true;
    }
    void literal() {
        const uint8_t before = made_ ? history.back(1) : uint8_t(0);
        Prob* p = model_.literal(properties_, uint32_t(made_), before);
        uint32_t node = 1;
        if (state_ >= 7) {
            // As long as they agree, the byte at the last distance foretells this one.
            uint32_t other = history.back(size_t{recent_[0]} + 1);
            while (node < 0x100) {
                const uint32_t expected = other >> 7 & 1;
                other <<= 1;
                const uint32_t b = range.bit(p[((1 + expected) << 8) + node]);
                node = node << 1 | b;
                if (b != expected) break;
            }
        }
        while (node < 0x100) node = node << 1 | range.bit(p[node]);
        history.put(uint8_t(node));
        ++made_;
        --left;
        state_ = afterLiteral(state_);
    }
    uint32_t readLength(LengthModel& m, uint32_t pos) {
        if (!range.bit(m.choice)) return range.tree(m.low[pos].data(), 3);
        if (!range.bit(m.further)) return 8 + range.tree(m.mid[pos].data(), 3);
        return 16 + range.tree(m.high.data(), 8);
    }
    uint32_t readDistance(uint32_t length) {
        const uint32_t slot = range.tree(model_.slot[lengthState(length)].data(), 6);
        if (slot < kFirstModelled) return slot;
        const uint32_t bits = slot / 2 - 1, base = (2 | (slot & 1)) << bits;
        if (slot < kFirstDirect) return base + range.reversed(model_.special.data() + (base - slot), bits);
        const uint32_t high = range.direct(bits - kAlignBits) << kAlignBits;
        return base + high + range.reversed(model_.align.data(), kAlignBits);
    }

    Properties properties_;
    Model model_;
    uint32_t state_ = 0;
    std::array<uint32_t, 4> recent_{};
    uint64_t made_ = 0;   // since the dictionary was last emptied
};

using Result = Core::Result;

class LzmaDecoder final : public Stream {
public:
    LzmaDecoder(std::span<const uint8_t> properties, uint64_t size, uint64_t maxWindow) {
        Properties p;
        if (properties.size() < 5 || !p.read(properties[0])) {
            fail("the LZMA data has properties that do not exist");
            return;
        }
        for (size_t k = 0; k < 4; ++k) core_.window |= uint64_t{properties[1 + k]} << (8 * k);
        // (What is short needs no larger window than itself.)
        core_.window = std::min<uint64_t>(std::max<uint64_t>(core_.window, 4096), size);
        if (core_.window > maxWindow) {
            fail("the LZMA data needs a larger window than is allowed");
            return;
        }
        core_.history.reset(size_t(core_.window), kSlack);
        core_.newState(p);
        core_.left = size;
        sized_ = size != UINT64_MAX;
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        for (;;) {
            core_.history.drain(out);
            if (over_) return core_.history.waiting() ? Status::OutputFull : Status::End;
            const bool last = op == Op::Finish && in.size() + held_.size() < 64 * 1024;
            if (!begun_) {
                hold(in, 5);
                if (held_.size() < 5) return starved(op);
                core_.range.at = held_.data();
                if (!core_.range.begin()) return fail("the LZMA data is damaged");
                held_.clear();
                begun_ = true;
            }
            Result r;
            if (held_.empty() && in.size() > kSymbol) {
                core_.range.at = in.data();
                r = core_.run(in.data() + in.size() - kSymbol);
                in = in.subspan(size_t(core_.range.at - in.data()));
            } else {
                // Fewer than a symbol may take: from the copy, until past what was held.
                const size_t before = held_.size();
                hold(in, 2 * kSymbol);
                const size_t have = held_.size();
                if (!last && have < 2 * kSymbol && core_.left) {
                    return core_.history.waiting() ? Status::OutputFull : starved(op);
                }
                held_.resize(have + kSymbol);
                core_.range.at = held_.data();
                const bool all = have < 2 * kSymbol;
                r = core_.run(held_.data() + (all ? have : have - kSymbol));
                const size_t used = size_t(core_.range.at - held_.data());
                if (used > have) return cut();
                held_.resize(have);
                if (used >= before) {
                    // The rest is in `in` as well: it goes on from there.
                    const size_t back = have - used;
                    in = {in.data() - back, in.size() + back};
                    held_.clear();
                } else {
                    held_.erase(held_.begin(), held_.begin() + std::ptrdiff_t(used));
                }
                if (r == Result::Input && all) {
                    if (!sized_ || core_.left) return core_.history.waiting() ? Status::OutputFull : cut();
                }
            }
            switch (r) {
            case Result::Bad: return fail("the LZMA data is damaged");
            case Result::Mark:
                if (sized_ && core_.left) return fail("the LZMA data ends too early");
                over_ = true;
                break;
            case Result::Done: over_ = true; break;
            case Result::Output:
                core_.history.drain(out);
                if (core_.history.waiting()) return Status::OutputFull;
                break;
            case Result::Input: break;
            }
        }
    }

private:
    Status cut() { return fail("the compressed data is cut short"); }
    Status starved(Op op) { return op == Op::Finish ? cut() : Status::Ok; }
    void hold(std::span<const uint8_t>& in, size_t want) {
        const size_t n = std::min(in.size(), want - std::min(want, held_.size()));
        held_.insert(held_.end(), in.begin(), in.begin() + std::ptrdiff_t(n));
        in = in.subspan(n);
    }

    Core core_;
    bool sized_ = false, begun_ = false, over_ = false;
    std::vector<uint8_t> held_;
};

class Lzma2Decoder final : public Stream {
public:
    Lzma2Decoder(uint8_t dictionaryCode, uint64_t maxWindow) {
        core_.window = lzma2DictionarySize(dictionaryCode);
        if (!core_.window) {
            fail("the LZMA2 data has a dictionary of no known size");
        } else if (core_.window > maxWindow) {
            fail("the LZMA2 data needs a larger window than is allowed");
        } else {
            core_.history.reset(size_t(core_.window), kSlack);
        }
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        for (;;) {
            const Step s = step(in);
            if (s == Step::Go) continue;
            if (s == Step::Bad) return Status::Error;
            core_.history.drain(out);
            if (core_.history.waiting()) return Status::OutputFull;
            if (s == Step::Output) continue;
            if (s == Step::Over) return Status::End;
            return op == Op::Finish ? fail("the compressed data is cut short") : Status::Ok;
        }
    }

private:
    enum class State { Control, Header, Stored, Chunk, Decode, Over };
    enum class Step { Go, Input, Output, Over, Bad };

    Step bad() {
        fail("the LZMA2 data is damaged");
        return Step::Bad;
    }
    Step go(State next) {
        state_ = next;
        return Step::Go;
    }
    // Until `held_` has `n` bytes.
    bool gather(std::span<const uint8_t>& in, size_t n) {
        const size_t take = std::min(in.size(), n - held_.size());
        held_.insert(held_.end(), in.begin(), in.begin() + std::ptrdiff_t(take));
        in = in.subspan(take);
        return held_.size() == n;
    }

    Step step(std::span<const uint8_t>& in) {
        switch (state_) {
        case State::Control:
            if (in.empty()) return Step::Input;
            control_ = in.front();
            in = in.subspan(1);
            held_.clear();
            if (!control_) return go(State::Over);
            if (control_ < 0x80 && control_ > 2) return bad();
            if (control_ == 1 || control_ >= 0xE0) {
                core_.newDictionary();
                haveDictionary_ = true;
            }
            if (!haveDictionary_) return bad();
            return go(State::Header);
        case State::Header: {
            const bool packed = control_ >= 0x80, fresh = control_ >= 0xC0;
            if (!gather(in, !packed ? 2 : fresh ? 5 : 4)) return Step::Input;
            left_ = (size_t{held_[0]} << 8 | held_[1]) + 1;
            if (!packed) return go(State::Stored);
            core_.left = left_ + (size_t{control_ & 31u} << 16);
            size_ = (size_t{held_[2]} << 8 | held_[3]) + 1;
            if (fresh) {
                Properties p;
                if (!p.read(held_[4]) || p.lc + p.lp > 4) return bad();
                core_.newState(p);
                haveProperties_ = haveState_ = true;
            } else if (control_ >= 0xA0) {
                if (!haveProperties_) return bad();
                core_.newState();
                haveState_ = true;
            }
            if (!haveState_ || size_ < 5) return bad();
            held_.clear();
            return go(State::Chunk);
        }
        case State::Stored:
            // (After it, the state has to be set anew before it is used.)
            haveState_ = false;
            while (left_) {
                if (in.empty()) return Step::Input;
                if (!core_.history.room(1)) return Step::Output;
                const size_t n = std::min({left_, in.size(), core_.history.free()});
                core_.history.append(in.data(), n);
                core_.stored(n);
                in = in.subspan(n);
                left_ -= n;
            }
            return go(State::Control);
        case State::Chunk:
            if (!gather(in, size_)) return Step::Input;
            held_.resize(size_ + kSymbol);
            core_.range.at = held_.data();
            if (!core_.range.begin()) return bad();
            return go(State::Decode);
        case State::Decode: {
            const uint8_t* const end = held_.data() + size_;
            switch (core_.run(end + 1)) {
            case Result::Output: return Step::Output;
            case Result::Done:
                core_.range.normalize();
                if (core_.range.at != end || !core_.range.atEnd()) return bad();
                return go(State::Control);
            default: return bad();
            }
        }
        case State::Over: return Step::Over;
        }
        return Step::Over;
    }

    Core core_;
    State state_ = State::Control;
    uint8_t control_ = 0;
    bool haveDictionary_ = false, haveProperties_ = false, haveState_ = false;
    size_t left_ = 0, size_ = 0;
    std::vector<uint8_t> held_;
};

}  // namespace

uint64_t lzma2DictionarySize(uint8_t code) {
    if (code > 40) return 0;
    return code == 40 ? UINT32_MAX : uint64_t(2 | (code & 1)) << (code / 2 + 11);
}

std::unique_ptr<Stream> makeLzmaDecoder(std::span<const uint8_t> properties, uint64_t size, uint64_t maxWindow) {
    return std::make_unique<LzmaDecoder>(properties, size, maxWindow);
}

std::unique_ptr<Stream> makeLzma2Decoder(uint8_t dictionaryCode, uint64_t maxWindow) {
    return std::make_unique<Lzma2Decoder>(dictionaryCode, maxWindow);
}

}  // namespace brokit::compress
