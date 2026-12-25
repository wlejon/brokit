// The bzip2 decoder. Bits come highest first.

#include "compress/bzip2.h"

#include <algorithm>
#include <array>

namespace brokit::compress {

namespace {

constexpr uint64_t kBlockMagic = 0x314159265359, kEndMagic = 0x177245385090;
constexpr uint32_t kGroup = 50, kMostGroups = 6, kMostSelectors = 18002, kLongestCode = 20;

// The bzip2 CRC-32 has its bits the other way round than the usual one.
constexpr auto kCrc = [] {
    std::array<uint32_t, 256> t{};
    for (uint32_t k = 0; k < 256; ++k) {
        uint32_t v = k << 24;
        for (int b = 0; b < 8; ++b) v = v & 0x80000000 ? v << 1 ^ 0x04C11DB7 : v << 1;
        t[k] = v;
    }
    return t;
}();

class Bits {
public:
    void begin(std::span<const uint8_t> in) { in_ = in; }
    /// What is left; the bits of whole bytes that came from it go back too, if asked.
    std::span<const uint8_t> finish(std::span<const uint8_t> all, bool back) {
        size_t used = all.size() - in_.size();
        if (back) {
            const size_t n = std::min<size_t>(count_ / 8, used);
            used -= n;
            hold_ >>= 8 * n;
            count_ -= uint32_t(8 * n);
        }
        in_ = {};
        return all.subspan(used);
    }
    /// Whether there are `n` (at most 56) bits.
    bool have(uint32_t n) {
        while (count_ < n) {
            if (in_.empty()) return false;
            hold_ = hold_ << 8 | in_.front();
            in_ = in_.subspan(1);
            count_ += 8;
        }
        return true;
    }
    /// The next `n` of them, zeros where there are fewer.
    uint32_t peek(uint32_t n) const {
        const uint64_t v = count_ >= n ? hold_ >> (count_ - n) : hold_ << (n - count_);
        return uint32_t(v & ((uint64_t{1} << n) - 1));
    }
    void drop(uint32_t n) { count_ -= n; }
    uint64_t take(uint32_t n) {
        count_ -= n;
        return hold_ >> count_ & ((uint64_t{1} << n) - 1);
    }
    uint32_t count() const { return count_; }
    void align() { count_ -= count_ & 7; }

private:
    std::span<const uint8_t> in_;
    uint64_t hold_ = 0;
    uint32_t count_ = 0;
};

// A canonical code, found by comparing with where each length's codes end.
struct Code {
    std::array<uint32_t, kLongestCode + 2> end{};      // of the codes of a length, moved to the top of 20 bits
    std::array<uint32_t, kLongestCode + 1> offset{};   // from a code to its place in `symbols`
    std::array<uint16_t, 258> symbols{};

    bool build(std::span<const uint8_t> lengths) {
        std::array<uint32_t, kLongestCode + 1> count{};
        for (uint8_t l : lengths) ++count[l];
        uint32_t code = 0, place = 0;
        for (uint32_t l = 1; l <= kLongestCode; ++l) {
            code <<= 1;
            offset[l] = place - code;
            for (size_t s = 0; s < lengths.size(); ++s) if (lengths[s] == l) symbols[place++] = uint16_t(s);
            code += count[l];
            if (code > 1u << l) return false;
            end[l] = code << (kLongestCode - l);
        }
        return true;
    }
    // The length of the code that `next` (20 bits) begins with; 21 for none.
    uint32_t length(uint32_t next) const {
        uint32_t l = 1;
        while (l <= kLongestCode && next >= end[l]) ++l;
        return l;
    }
};

class Decoder final : public Stream {
public:
    explicit Decoder(const DecoderOptions& o) : joined_(o.concatenated) {}

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        const std::span<const uint8_t> all = in;
        bits_.begin(in);
        for (;;) {
            const Step s = step(out);
            if (s == Step::Go) continue;
            in = bits_.finish(all, s == Step::Over);
            if (s == Step::Bad) return error_.empty() ? fail("the bzip2 data is damaged") : Status::Error;
            if (s == Step::Output) return Status::OutputFull;
            if (s == Step::Over) return Status::End;
            if (op != Op::Finish) return Status::Ok;
            // (Between two streams is a place to end.)
            if (state_ == State::Head && streams_ && !bits_.count()) return Status::End;
            return fail("the compressed data is cut short");
        }
    }

private:
    enum class State { Head, Magic, Origin, Used, Selectors, Lengths, Symbols, Output, Tail, Over };
    enum class Step { Go, Input, Output, Over, Bad };

    Step go(State next) {
        state_ = next;
        at_ = 0;
        return Step::Go;
    }

    Step step(std::span<uint8_t>& out) {
        switch (state_) {
        case State::Head: {
            if (!bits_.have(32)) {
                // What follows a stream and does not begin another is not of it.
                if (streams_ && bits_.count() >= 8 && bits_.peek(8) != 'B') return go(State::Over);
                return Step::Input;
            }
            const uint32_t v = bits_.peek(32), level = (v & 255) - '0';
            if (v >> 8 != 0x425A68 || level < 1 || level > 9) {
                if (streams_) return go(State::Over);
                fail("this is not bzip2 data");
                return Step::Bad;
            }
            bits_.drop(32);
            most_ = level * 100000;
            all_ = 0;
            return go(State::Magic);
        }
        case State::Magic: {
            if (!bits_.have(48)) return Step::Input;
            const uint64_t magic = bits_.take(48);
            if (magic == kEndMagic) return go(State::Tail);
            return magic == kBlockMagic ? go(State::Origin) : Step::Bad;
        }
        case State::Origin:
            if (!bits_.have(56)) return Step::Input;
            want_ = uint32_t(bits_.take(32));
            if (bits_.take(1)) {
                fail("the bzip2 data has a block of a kind that was given up long ago");
                return Step::Bad;
            }
            origin_ = uint32_t(bits_.take(23));
            return go(State::Used);
        case State::Used: return used();
        case State::Selectors: return selectors();
        case State::Lengths: return lengths();
        case State::Symbols: return symbols();
        case State::Output: return output(out);
        case State::Tail:
            if (!bits_.have(32)) return Step::Input;
            if (uint32_t(bits_.take(32)) != all_) {
                fail("the bzip2 data's checksum does not match");
                return Step::Bad;
            }
            bits_.align();
            ++streams_;
            return go(joined_ ? State::Head : State::Over);
        case State::Over: return Step::Over;
        }
        return Step::Over;
    }

    // Which bytes occur: sixteen bits for the ranges, then sixteen for each of them.
    Step used() {
        if (at_ == 0) {
            if (!bits_.have(17)) return Step::Input;
            // (One bit of the origin's 24 was still ahead.)
            origin_ = origin_ << 1 | uint32_t(bits_.take(1));
            ranges_ = uint32_t(bits_.take(16));
            used_.clear();
            at_ = 1;
        }
        for (; at_ <= 16; ++at_) {
            if (!(ranges_ >> (16 - at_) & 1)) continue;
            if (!bits_.have(16)) return Step::Input;
            const uint32_t v = uint32_t(bits_.take(16));
            for (uint32_t k = 0; k < 16; ++k) if (v >> (15 - k) & 1) used_.push_back(uint8_t((at_ - 1) * 16 + k));
        }
        if (used_.empty()) return Step::Bad;
        if (!bits_.have(18)) return Step::Input;
        groups_ = uint32_t(bits_.take(3));
        selectors_ = uint32_t(bits_.take(15));
        if (groups_ < 2 || groups_ > kMostGroups || !selectors_) return Step::Bad;
        front_ = {0, 1, 2, 3, 4, 5};
        selector_.clear();
        return go(State::Selectors);
    }

    // Which code each group of fifty symbols has, moved to the front and in unary.
    Step selectors() {
        for (; at_ < selectors_; ++at_) {
            bits_.have(kMostGroups);
            uint32_t k = 0;
            while (k < bits_.count() && k < groups_ && bits_.peek(k + 1) & 1) ++k;
            if (k == groups_) return Step::Bad;
            if (k == bits_.count()) return Step::Input;
            bits_.drop(k + 1);
            std::rotate(front_.begin(), front_.begin() + k, front_.begin() + k + 1);
            if (at_ < kMostSelectors) selector_.push_back(front_[0]);   // (some writers have more than can be used)
        }
        go(State::Lengths);
        group_ = 0;
        length_ = 0;
        return Step::Go;
    }

    Step lengths() {
        const size_t alphabet = used_.size() + 2;
        for (; group_ < groups_; ++group_, at_ = 0, length_ = 0) {
            if (!length_) {
                if (!bits_.have(5)) return Step::Input;
                length_ = uint32_t(bits_.take(5));
                if (!length_) return Step::Bad;
            }
            while (at_ < alphabet) {
                if (length_ < 1 || length_ > kLongestCode) return Step::Bad;
                bits_.have(2);
                if (!bits_.count()) return Step::Input;
                if (!bits_.peek(1)) {
                    bits_.drop(1);
                    lengths_[at_++] = uint8_t(length_);
                    continue;
                }
                if (bits_.count() < 2) return Step::Input;
                length_ += bits_.take(2) == 2 ? 1 : uint32_t(-1);
            }
            if (!codes_[group_].build({lengths_.data(), alphabet})) return Step::Bad;
        }
        go(State::Symbols);
        words_.clear();
        counts_.fill(0);
        run_ = 0;
        runBit_ = 1;
        list_ = used_;
        return Step::Go;
    }

    // Moved to the front, with runs of its first written in a kind of binary.
    Step symbols() {
        const uint32_t end = uint32_t(used_.size()) + 1;
        for (;;) {
            if (at_ / kGroup >= selector_.size()) return Step::Bad;
            const Code& code = codes_[selector_[at_ / kGroup]];
            bits_.have(kLongestCode);
            const uint32_t next = bits_.peek(kLongestCode), l = code.length(next);
            if (l > bits_.count()) return bits_.count() < kLongestCode ? Step::Input : Step::Bad;
            if (l > kLongestCode) return Step::Bad;
            bits_.drop(l);
            const uint32_t symbol = code.symbols[(next >> (kLongestCode - l)) + code.offset[l]];
            ++at_;
            if (symbol < 2) {
                if (runBit_ > most_) return Step::Bad;
                run_ += runBit_ << symbol;
                runBit_ <<= 1;
                continue;
            }
            if (run_) {
                if (run_ > most_ - words_.size()) return Step::Bad;
                words_.insert(words_.end(), run_, list_[0]);
                counts_[list_[0]] += run_;
                run_ = 0;
            }
            runBit_ = 1;
            if (symbol == end) return unsort();
            if (words_.size() == most_) return Step::Bad;
            const auto from = list_.begin() + std::ptrdiff_t(symbol - 1);
            const uint8_t b = *from;
            std::move_backward(list_.begin(), from, from + 1);
            list_[0] = b;
            words_.push_back(b);
            ++counts_[b];
        }
    }

    // From the last column to a chain through the text: each word gets, above
    // its byte, where the next one is.
    Step unsort() {
        if (origin_ >= words_.size()) return Step::Bad;
        uint32_t sum = 0;
        for (uint32_t& c : counts_) {
            const uint32_t n = c;
            c = sum;
            sum += n;
        }
        for (size_t k = 0; k < words_.size(); ++k) words_[counts_[words_[k] & 255]++] |= uint32_t(k) << 8;
        place_ = words_[origin_] >> 8;
        left_ = uint32_t(words_.size());
        same_ = repeat_ = 0;
        last_ = 256;
        crc_ = UINT32_MAX;
        return go(State::Output);
    }

    // After four alike comes how many more there are.
    Step output(std::span<uint8_t>& out) {
        size_t k = 0;
        for (;;) {
            if (repeat_) {
                const size_t n = std::min<size_t>(repeat_, out.size() - k);
                for (size_t j = 0; j < n; ++j) crc_ = crc_ << 8 ^ kCrc[crc_ >> 24 ^ last_];
                std::fill_n(out.begin() + std::ptrdiff_t(k), n, uint8_t(last_));
                k += n;
                repeat_ -= uint32_t(n);
                if (repeat_) break;
            }
            if (!left_) break;
            const uint32_t w = words_[place_], b = w & 255;
            if (same_ == 4) {
                place_ = w >> 8;
                --left_;
                repeat_ = b;
                same_ = 0;
                last_ = last_ & 255;
                continue;
            }
            if (k == out.size()) break;
            place_ = w >> 8;
            --left_;
            same_ = b == last_ && same_ ? same_ + 1 : 1;
            last_ = b;
            out[k++] = uint8_t(b);
            crc_ = crc_ << 8 ^ kCrc[crc_ >> 24 ^ b];
        }
        out = out.subspan(k);
        if (repeat_ || left_) return Step::Output;
        if (~crc_ != want_) {
            fail("the bzip2 data's checksum does not match");
            return Step::Bad;
        }
        all_ = (all_ << 1 | all_ >> 31) ^ want_;
        return go(State::Magic);
    }

    bool joined_;
    State state_ = State::Head;
    Bits bits_;
    size_t at_ = 0;
    uint64_t streams_ = 0;
    uint32_t most_ = 0, all_ = 0, want_ = 0, crc_ = 0, origin_ = 0, ranges_ = 0;
    uint32_t groups_ = 0, selectors_ = 0, group_ = 0, length_ = 0;
    std::vector<uint8_t> used_, list_, selector_;
    std::array<uint8_t, kMostGroups> front_{};
    std::array<uint8_t, 258> lengths_{};
    std::array<Code, kMostGroups> codes_;
    std::vector<uint32_t> words_;
    std::array<uint32_t, 256> counts_{};
    uint32_t run_ = 0, runBit_ = 1;
    uint32_t place_ = 0, left_ = 0, same_ = 0, repeat_ = 0, last_ = 256;
};

}  // namespace

std::unique_ptr<Stream> makeBzip2Decoder(const DecoderOptions& options) { return std::make_unique<Decoder>(options); }

}  // namespace brokit::compress
