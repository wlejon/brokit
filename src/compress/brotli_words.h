#pragma once

// Which words of Brotli's static dictionary a piece of input begins with.

#include "compress/brotli_tables.h"
#include "compress/match_finder.h"

#include <algorithm>
#include <vector>

namespace brokit::compress::brotli {

struct Word {
    uint32_t copy, length, address;   // `address` past the window
};

/// Only in a build that has the dictionary.
class Words {
public:
    static const Words& get() {
        static const Words w;
        return w;
    }
    /// Calls `found(Word)` for the words, whole or cut, that `p` starts with.
    template <typename Found>
    void each(const uint8_t* p, uint32_t most, Found&& found) const {
        if (most < 4) return;
        look(p, p, most, false, found);
        if (p[0] >= 'A' && p[0] <= 'Z') {
            uint8_t lower[kMaxWord];
            const uint32_t n = std::min(most, kMaxWord);
            std::copy_n(p, n, lower);
            lower[0] ^= 32;
            look(lower, p, most, true, found);
        }
    }

private:
    struct Item {
        uint16_t next, index;
        uint8_t length;
    };
    Words() : head_(1u << kBits) {
        items_.push_back({});
        for (uint32_t l = kMaxWord; l >= kMinWord; --l) {
            for (uint32_t k = 0; k < 1u << kWordBits[l]; ++k) {
                uint16_t& head = head_[hash(dictionary() + kWordOffsets[l] + k * l)];
                items_.push_back({head, uint16_t(k), uint8_t(l)});
                head = uint16_t(items_.size() - 1);
            }
        }
    }
    static constexpr uint32_t kBits = 14;
    static uint32_t hash(const uint8_t* p) {
        return ((uint32_t(p[0]) | uint32_t(p[1]) << 8 | uint32_t(p[2]) << 16 | uint32_t(p[3]) << 24) * 0x9E3779B1u) >>
               (32 - kBits);
    }
    template <typename Found>
    void look(const uint8_t* p, const uint8_t* real, uint32_t most, bool upper, Found& found) const {
        // The transforms that leave the last 0 to 9 bytes out.
        static constexpr uint8_t kCut[10] = {0, 12, 27, 23, 42, 63, 56, 48, 59, 64};
        for (uint32_t at = head_[hash(p)]; at; at = items_[at].next) {
            const Item& w = items_[at];
            const uint32_t l = w.length, bits = kWordBits[l];
            const uint32_t n = sameBytes(dictionary() + kWordOffsets[l] + w.index * l, p, std::min(l, most));
            const auto give = [&](uint32_t transform, uint32_t copy) {
                found(Word{copy, l, transform << bits | w.index});
            };
            if (n == l) {
                give(upper ? 9 : 0, l);
                if (l < most && real[l] == ' ') give(upper ? 4 : 1, l + 1);
            } else if (!upper && n >= 4 && l - n < 10) {
                give(kCut[l - n], n);
            }
        }
    }
    std::vector<uint16_t> head_;
    std::vector<Item> items_;
};

}  // namespace brokit::compress::brotli
