#pragma once

// Bits from a stream of bytes, lowest first, over input that comes in pieces.
// What was taken from the input and not used stays here between two calls, or
// goes back to it in whole bytes.

#include <algorithm>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <span>

namespace brokit::compress {

class BitReader {
public:
    void begin(std::span<const uint8_t> in) {
        from_ = at_ = in.data();
        end_ = from_ + in.size();
    }
    /// Shortens `in` by what was taken; `keep` keeps the unused bits for the next call.
    void finish(std::span<const uint8_t>& in, bool keep) {
        const size_t back = keep ? 0 : std::min<size_t>(count_ / 8, size_t(at_ - from_));
        at_ -= back;
        count_ -= uint32_t(back * 8);
        clear();
        in = {at_, size_t(end_ - at_)};
        from_ = at_ = end_ = nullptr;
    }

    /// Takes input until there are at least 56 bits, or no more input.
    void fill() {
        if (count_ >= 56) return;
        if constexpr (std::endian::native == std::endian::little) {
            if (end_ - at_ >= 8) {
                uint64_t w;
                std::memcpy(&w, at_, 8);
                bits_ |= w << count_;
                const uint32_t n = (63 - count_) / 8;
                at_ += n;
                count_ += n * 8;
                return;
            }
        }
        while (count_ < 56 && at_ != end_) {
            bits_ |= uint64_t(*at_++) << count_;
            count_ += 8;
        }
    }

    uint64_t peek() const { return bits_; }   // only the lowest count() of them are sure
    uint32_t count() const { return count_; }
    void drop(uint32_t n) {
        bits_ >>= n;
        count_ -= n;
    }
    /// False, taking nothing, when there are not `n` (at most 32) bits.
    bool take(uint32_t n, uint32_t& value) {
        if (n > count_) return false;
        value = uint32_t(bits_ & ((uint64_t{1} << n) - 1));
        drop(n);
        return true;
    }
    /// To the next whole byte; false when what is passed over is not zero.
    bool align() {
        uint32_t v = 0;
        take(count_ & 7, v);
        return v == 0;
    }

    // From a whole byte on.
    size_t takeBytes(uint8_t* to, size_t n) {
        size_t done = 0;
        for (; done < n && count_ >= 8; ++done) {
            to[done] = uint8_t(bits_);
            drop(8);
        }
        if (done == n) return done;
        bits_ = 0;
        const size_t rest = std::min<size_t>(n - done, size_t(end_ - at_));
        if (rest) std::memcpy(to + done, at_, rest);
        at_ += rest;
        return done + rest;
    }
    size_t skipBytes(size_t n) {
        size_t done = 0;
        for (; done < n && count_ >= 8; ++done) drop(8);
        if (done == n) return done;
        bits_ = 0;
        const size_t rest = std::min<size_t>(n - done, size_t(end_ - at_));
        at_ += rest;
        return done + rest;
    }

private:
    void clear() { bits_ &= count_ < 64 ? (uint64_t{1} << count_) - 1 : ~uint64_t{0}; }

    const uint8_t *from_ = nullptr, *at_ = nullptr, *end_ = nullptr;
    uint64_t bits_ = 0;
    uint32_t count_ = 0;
};

}  // namespace brokit::compress
