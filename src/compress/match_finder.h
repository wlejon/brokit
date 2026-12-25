#pragma once

// Earlier places where the bytes at a position were seen before: chains of the
// positions whose next four bytes hash alike, over a buffer that slides. Both
// encoders of our own (Brotli, Zstandard) look for their matches here.

#include <algorithm>
#include <bit>
#include <cstddef>
#include <cstdint>
#include <cstring>
#include <vector>

namespace brokit::compress {

struct Match {
    uint32_t length = 0, distance = 0;
};

/// How many bytes at `a` and `b` are the same, at most `most`.
inline uint32_t sameBytes(const uint8_t* a, const uint8_t* b, uint32_t most) {
    uint32_t n = 0;
    if constexpr (std::endian::native == std::endian::little) {
        for (; n + 8 <= most; n += 8) {
            uint64_t x, y;
            std::memcpy(&x, a + n, 8);
            std::memcpy(&y, b + n, 8);
            if (x != y) return n + uint32_t(std::countr_zero(x ^ y)) / 8;
        }
    }
    while (n < most && a[n] == b[n]) ++n;
    return n;
}

inline uint32_t log2Floor(uint32_t v) { return uint32_t(std::bit_width(v)) - 1; }   // of 1 and more

class MatchFinder {
public:
    /// `shortest` is 3 (which keeps a table of its own for those) or 4.
    void setup(uint32_t windowBits, uint32_t hashBits, uint32_t shortest) {
        mask_ = (1u << windowBits) - 1;
        shift_ = 32 - hashBits;
        head_.assign(size_t{1} << hashBits, 0);
        before_.clear();
        if (shortest < 4) near_.assign(size_t{1} << kNearBits, 0);
        next_ = 0;
    }

    /// Positions are counted from the start of the buffer. When its first
    /// `drop` bytes go (a multiple of the window), they are renumbered.
    void slide(uint32_t drop) {
        const auto move = [drop](std::vector<uint32_t>& v) {
            for (uint32_t& p : v) p = p > drop ? p - drop : 0;
        };
        move(head_);
        move(before_);
        move(near_);
        next_ -= std::min(next_, drop);
    }

    /// Makes the positions before `pos` known; `end` is where the buffer's bytes end.
    void know(const uint8_t* data, uint32_t pos, uint32_t end) {
        for (; next_ < pos && next_ + 4 <= end; ++next_) {
            const uint32_t slot = next_ & mask_;
            if (slot >= before_.size()) {
                before_.resize(std::min<size_t>(size_t{mask_} + 1, std::max<size_t>({before_.size() * 2, size_t{slot} + 1, 4096})));
            }
            uint32_t& head = head_[hash(data + next_)];
            before_[slot] = head;
            head = next_ + 1;
            if (!near_.empty()) near_[nearHash(data + next_)] = next_ + 1;
        }
    }
    /// Leaves the positions before `pos` unknown.
    void skip(uint32_t pos) { next_ = std::max(next_, pos); }

    /// Calls `found(length, distance)` for each match at `pos` longer than the
    /// ones before it, nearest first, until it answers false or `depth`
    /// places were tried. At most `most` bytes long and `reach` far.
    template <typename Found>
    void each(const uint8_t* data, uint32_t pos, uint32_t end, uint32_t most, uint32_t reach, uint32_t depth,
              uint32_t longerThan, Found&& found) {
        know(data, pos, end);
        most = std::min(most, end - pos);
        uint32_t best = longerThan;
        if (!near_.empty() && most >= 3 && best < 3) {
            const uint32_t at = near_[nearHash(data + pos)];
            if (at && at <= pos && pos + 1 - at <= std::min(reach, kNearReach)) {
                const uint32_t n = sameBytes(data + at - 1, data + pos, most);
                if (n >= 3 && n > best) {
                    best = n;
                    if (!found(n, pos + 1 - at) || n == most) return;
                }
            }
        }
        if (most < 4 || best >= most) return;
        uint32_t at = head_[hash(data + pos)];
        while (at && depth--) {
            const uint32_t p = at - 1;
            if (p >= pos || pos - p > reach) return;
            if (data[p + best] == data[pos + best]) {
                const uint32_t n = sameBytes(data + p, data + pos, most);
                if (n > best && n >= 4) {
                    best = n;
                    if (!found(n, pos - p) || n == most) return;
                }
            }
            const uint32_t further = before_[p & mask_];
            if (further >= at) return;
            at = further;
        }
    }

private:
    static constexpr uint32_t kNearBits = 14, kNearReach = 1 << 14;
    static uint32_t word(const uint8_t* p) {
        return uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24;
    }
    uint32_t hash(const uint8_t* p) const { return (word(p) * 0x9E3779B1u) >> shift_; }
    static uint32_t nearHash(const uint8_t* p) {
        return ((uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16) * 0x9E3779B1u) >> (32 - kNearBits);
    }

    // Each holds positions plus one, zero for none.
    std::vector<uint32_t> head_, before_, near_;
    uint32_t mask_ = 0, shift_ = 0, next_ = 0;
};

}  // namespace brokit::compress
