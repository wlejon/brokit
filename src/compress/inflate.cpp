// The DEFLATE decoder (RFC 1951). Everything is read a whole symbol at a time,
// a length together with its distance: where the input ends within one, its
// bits wait for the rest.

#include "compress/bit_reader.h"
#include "compress/deflate_tables.h"
#include "compress/entropy.h"
#include "compress/history.h"
#include "compress/raw_deflate.h"

#include <algorithm>

namespace brokit::compress {

namespace {

using namespace deflate;

// A prefix code to look up: the next kFirst bits give the symbol, or a second
// table for the codes that are longer.
class Table {
public:
    struct Entry {
        uint16_t symbol = 0;     // or where the second table begins
        uint8_t bits = 0;        // of the whole code; 0 where there is none
        uint8_t further = 0;     // how many bits choose from the second table
    };

    /// False when the lengths are no code: more than there is room for, or
    /// fewer (which only one code alone, or none, may leave).
    bool build(std::span<const uint8_t> lengths) {
        std::array<uint32_t, 16> count{};
        for (uint8_t l : lengths) ++count[l];
        int left = 1;
        uint32_t longest = 0;
        for (uint32_t l = 1; l < 16; ++l) {
            left = left * 2 - int(count[l]);
            if (left < 0) return false;
            if (count[l]) longest = l;
        }
        if (left > 0 && longest > 1) return false;

        std::array<uint16_t, kLiteralSymbols> codes;
        prefixCodes(lengths, codes.data());
        entries_.assign(size_t{1} << kFirst, Entry{});
        std::array<uint8_t, 1 << kFirst> further{};
        for (size_t s = 0; s < lengths.size(); ++s) {
            if (lengths[s] <= kFirst) continue;
            uint8_t& f = further[codes[s] & kMask];
            f = std::max(f, uint8_t(lengths[s] - kFirst));
        }
        for (size_t k = 0; k < further.size(); ++k) {
            if (!further[k]) continue;
            entries_[k] = {uint16_t(entries_.size()), 0, further[k]};
            entries_.resize(entries_.size() + (size_t{1} << further[k]));
        }
        for (size_t s = 0; s < lengths.size(); ++s) {
            const uint32_t l = lengths[s];
            if (!l) continue;
            const Entry e{uint16_t(s), uint8_t(l), 0};
            if (l <= kFirst) {
                for (size_t k = codes[s]; k <= kMask; k += size_t{1} << l) entries_[k] = e;
            } else {
                const Entry head = entries_[codes[s] & kMask];
                for (size_t k = codes[s] >> kFirst; k < size_t{1} << head.further; k += size_t{1} << (l - kFirst)) {
                    entries_[head.symbol + k] = e;
                }
            }
        }
        return true;
    }
    Entry find(uint64_t bits) const {
        const Entry e = entries_[bits & kMask];
        if (!e.further) return e;
        return entries_[e.symbol + (bits >> kFirst & ((1u << e.further) - 1))];
    }

private:
    static constexpr uint32_t kFirst = 10, kMask = (1u << kFirst) - 1;
    std::vector<Entry> entries_;
};

struct Tables {
    Table literals, distances;
};
const Tables& fixedTables() {
    static const Tables t = [] {
        Tables f;
        f.literals.build(kFixedLiterals);
        f.distances.build(kFixedDistances);
        return f;
    }();
    return t;
}

class Inflate final : public Stream {
public:
    Inflate(uint32_t windowBits, std::span<const uint8_t> dictionary) : window_(size_t{1} << windowBits) {
        history_.reset(window_, kSlack);
        if (dictionary.size() > window_) dictionary = dictionary.last(window_);
        if (!dictionary.empty()) history_.preset(dictionary.data(), dictionary.size());
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        bits_.begin(in);
        for (;;) {
            const Step s = step();
            if (s == Step::Go) continue;
            history_.drain(out);
            if (s == Step::Output && !history_.waiting()) continue;
            // (Only what is part of an unfinished symbol stays here: the rest
            // may turn out to lie after the end, and goes back.)
            bits_.finish(in, s == Step::Input);
            if (s == Step::Bad) return Status::Error;
            if (history_.waiting()) return Status::OutputFull;
            if (s == Step::Done) return Status::End;
            return op == Op::Finish ? fail("the compressed data is cut short") : Status::Ok;
        }
    }

private:
    static constexpr size_t kSlack = 128 * 1024;
    enum class State { Block, Stored, Copying, Counts, CodeLengths, Lengths, Symbols, Over };
    enum class Step { Go, Input, Output, Done, Bad };

    Step bad(const char* why) {
        fail(why);
        return Step::Bad;
    }
    Step go(State next) {
        state_ = next;
        return Step::Go;
    }

    Step step() {
        uint32_t v = 0;
        switch (state_) {
        case State::Block:
            if (last_) return go(State::Over);
            bits_.fill();
            if (!bits_.take(3, v)) return Step::Input;
            last_ = v & 1;
            switch (v >> 1) {
            case 0:
                bits_.drop(bits_.count() & 7);
                return go(State::Stored);
            case 1:
                now_ = &fixedTables();
                return go(State::Symbols);
            case 2: return go(State::Counts);
            default: return bad("the compressed data has a block of a kind that does not exist");
            }
        case State::Stored:
            bits_.fill();
            if (!bits_.take(32, v)) return Step::Input;
            if ((v & 0xFFFF) != (~v >> 16)) return bad("the compressed data has a stored block of no sure length");
            left_ = v & 0xFFFF;
            return go(State::Copying);
        case State::Copying:
            while (left_) {
                if (!history_.room(1)) return Step::Output;
                const size_t n = bits_.takeBytes(history_.end(), std::min(left_, history_.free()));
                if (!n) return Step::Input;
                history_.advance(n);
                left_ -= n;
            }
            return go(State::Block);
        case State::Counts:
            bits_.fill();
            if (!bits_.take(14, v)) return Step::Input;
            literals_ = 257 + (v & 31);
            distances_ = 1 + (v >> 5 & 31);
            left_ = 4 + (v >> 10);
            if (literals_ > 286 || distances_ > 30) return bad("the compressed data has too many codes");
            lengths_.fill(0);
            at_ = 0;
            return go(State::CodeLengths);
        case State::CodeLengths:
            for (; at_ < left_; ++at_) {
                bits_.fill();
                if (!bits_.take(3, v)) return Step::Input;
                lengths_[kLengthOrder[at_]] = uint8_t(v);
            }
            if (!codeLengths_.build({lengths_.data(), 19})) return bad("the compressed data has a damaged code");
            lengths_.fill(0);
            at_ = 0;
            return go(State::Lengths);
        case State::Lengths: return lengths();
        case State::Symbols: return symbols();
        case State::Over: return Step::Done;
        }
        return Step::Done;
    }

    Step lengths() {
        const size_t all = size_t{literals_} + distances_;
        while (at_ < all) {
            bits_.fill();
            const uint64_t b = bits_.peek();
            const Table::Entry e = codeLengths_.find(b);
            if (!e.bits) return bits_.count() < 7 ? Step::Input : bad("the compressed data has a damaged code");
            const uint32_t extra = e.symbol < 16 ? 0 : e.symbol == 16 ? 2 : e.symbol == 17 ? 3 : 7;
            if (e.bits + extra > bits_.count()) return Step::Input;
            const uint32_t more = uint32_t(b >> e.bits) & ((1u << extra) - 1);
            bits_.drop(e.bits + extra);
            if (e.symbol < 16) {
                lengths_[at_++] = uint8_t(e.symbol);
                continue;
            }
            const size_t n = more + (e.symbol == 18 ? 11 : 3);
            if (n > all - at_ || (e.symbol == 16 && !at_)) return bad("the compressed data has a damaged code");
            const uint8_t l = e.symbol == 16 ? lengths_[at_ - 1] : uint8_t(0);
            std::fill_n(lengths_.begin() + std::ptrdiff_t(at_), n, l);
            at_ += n;
        }
        if (!lengths_[kEnd]) return bad("the compressed data has a block without an end");
        if (!own_.literals.build({lengths_.data(), literals_}) ||
            !own_.distances.build({lengths_.data() + literals_, distances_})) {
            return bad("the compressed data has a damaged code");
        }
        now_ = &own_;
        return go(State::Symbols);
    }

    Step symbols() {
        const Table &literals = now_->literals, &distances = now_->distances;
        for (;;) {
            if (!history_.room(kLongest)) return Step::Output;
            while (history_.free() >= kLongest) {
                bits_.fill();
                const uint64_t b = bits_.peek();
                const uint32_t have = bits_.count();
                const Table::Entry e = literals.find(b);
                if (e.bits > have) return Step::Input;
                if (!e.bits) return have < 15 ? Step::Input : bad("the compressed data has a code that does not exist");
                if (e.symbol < kEnd) {
                    bits_.drop(e.bits);
                    history_.put(uint8_t(e.symbol));
                    continue;
                }
                if (e.symbol == kEnd) {
                    bits_.drop(e.bits);
                    return go(last_ ? State::Over : State::Block);
                }
                if (e.symbol > kEnd + kLengths.size()) return bad("the compressed data has a length that does not exist");
                const Range length = kLengths[e.symbol - kEnd - 1];
                uint32_t used = e.bits;
                const uint32_t n = length.base + (uint32_t(b >> used) & ((1u << length.bits) - 1));
                used += length.bits;
                const Table::Entry f = distances.find(b >> used);
                if (used + f.bits > have) return Step::Input;
                if (!f.bits) return have < used + 15 ? Step::Input : bad("the compressed data has a code that does not exist");
                if (f.symbol >= kDistances.size()) return bad("the compressed data has a distance that does not exist");
                const Range distance = kDistances[f.symbol];
                used += f.bits;
                const uint32_t d = distance.base + (uint32_t(b >> used) & ((1u << distance.bits) - 1));
                used += distance.bits;
                if (used > have) return Step::Input;
                if (d > history_.size() || d > window_) return bad("the compressed data has a distance too far back");
                bits_.drop(used);
                history_.copy(d, n);
            }
        }
    }

    size_t window_;
    State state_ = State::Block;
    bool last_ = false;
    size_t left_ = 0, at_ = 0;
    uint32_t literals_ = 0, distances_ = 0;
    std::array<uint8_t, kLiteralSymbols + kDistanceSymbols> lengths_{};
    Table codeLengths_;
    Tables own_;
    const Tables* now_ = nullptr;
    BitReader bits_;
    History history_;
};

}  // namespace

std::unique_ptr<Stream> makeRawInflate(uint32_t windowBits, std::span<const uint8_t> dictionary) {
    return std::make_unique<Inflate>(windowBits, dictionary);
}

}  // namespace brokit::compress
