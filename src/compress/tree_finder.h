#pragma once

// Every useful match at a position, for the encoders that weigh them all: the
// earlier positions whose next four bytes hash alike lie in a binary tree
// ordered by what follows them, so that the way down to a new position passes
// the nearest one of each length.

#include "compress/match_finder.h"

namespace brokit::compress {

class TreeFinder {
public:
    void setup(uint32_t windowBits, uint32_t hashBits) {
        mask_ = (1u << windowBits) - 1;
        shift_ = 32 - hashBits;
        head_.assign(size_t{1} << hashBits, 0);
        near_.assign(size_t{1} << kNearBits, 0);
        child_.clear();
        next_ = 0;
    }

    /// As MatchFinder's.
    void slide(uint32_t drop) {
        for (std::vector<uint32_t>* v : {&head_, &near_, &child_}) {
            for (uint32_t& p : *v) p = p > drop ? p - drop : 0;
        }
        next_ -= std::min(next_, drop);
    }

    /// Appends the matches at `pos` to `out`, each longer and further than the
    /// one before it, at most `reach` far. Positions are to be asked for in
    /// order, each once; the ones left out are made known all the same. No
    /// more than `depth` places are tried, and none past a match of `nice` bytes.
    void find(const uint8_t* data, uint32_t pos, uint32_t end, uint32_t reach, uint32_t depth, uint32_t nice,
              std::vector<Match>& out) {
        know(data, pos, end, depth, nice);
        if (next_ != pos || pos + 4 > end) return;
        insert(data, pos, end, reach, depth, nice, &out);
        ++next_;
    }

    /// Makes the positions before `pos` known.
    void know(const uint8_t* data, uint32_t pos, uint32_t end, uint32_t depth, uint32_t nice) {
        for (; next_ < pos && next_ + 4 <= end; ++next_) insert(data, next_, end, 0, depth, nice, nullptr);
    }

private:
    static constexpr uint32_t kNearBits = 15, kNearReach = 1 << 16;
    static uint32_t word3(const uint8_t* p) { return uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16; }

    void insert(const uint8_t* data, uint32_t pos, uint32_t end, uint32_t reach, uint32_t depth, uint32_t nice,
                std::vector<Match>* out) {
        const uint32_t most = end - pos, limit = std::min(most, nice), slot = pos & mask_;
        if (child_.size() < 2 * (size_t{slot} + 1)) {
            child_.resize(std::min<size_t>(2 * (size_t{mask_} + 1), std::max<size_t>({child_.size() * 2, 2 * (size_t{slot} + 1), 8192})));
        }
        uint32_t best = 2;
        uint32_t& near = near_[(word3(data + pos) * 0x9E3779B1u) >> (32 - kNearBits)];
        if (out && near && pos + 1 - near <= std::min(reach, kNearReach)) {
            const uint32_t n = sameBytes(data + near - 1, data + pos, most);
            if (n > best) {
                best = n;
                out->push_back({n, pos + 1 - near});
            }
        }
        near = pos + 1;

        uint32_t& head = head_[((word3(data + pos) | uint32_t(data[pos + 3]) << 24) * 0x9E3779B1u) >> shift_];
        uint32_t at = head;
        head = pos + 1;
        // Where the next position that sorts before (after) this one goes, and
        // how many bytes the last one that did shares with it.
        uint32_t *less = &child_[2 * size_t{slot}], *more = less + 1;
        uint32_t sameLess = 0, sameMore = 0;
        while (at && depth--) {
            const uint32_t p = at - 1;
            if (pos - p > mask_) break;
            uint32_t* const pair = &child_[2 * size_t{p & mask_}];
            uint32_t n = std::min(sameLess, sameMore);
            n += sameBytes(data + p + n, data + pos + n, limit - n);
            if (out && n > best && pos - p <= reach) {
                // (Counted from the start: near the end of what was known, the
                // order of two positions may have been settled too early.)
                const uint32_t real = sameBytes(data + p, data + pos, most);
                if (real > best && real >= 4) {
                    best = real;
                    out->push_back({real, pos - p});
                }
            }
            if (n >= limit) {
                *less = pair[0];
                *more = pair[1];
                return;
            }
            if (data[p + n] < data[pos + n]) {
                *less = at;
                less = pair + 1;
                at = *less;
                sameLess = n;
            } else {
                *more = at;
                more = pair;
                at = *more;
                sameMore = n;
            }
        }
        *less = *more = 0;
    }

    // Positions plus one, zero for none.
    std::vector<uint32_t> head_, near_, child_;
    uint32_t mask_ = 0, shift_ = 0, next_ = 0;
};

}  // namespace brokit::compress
