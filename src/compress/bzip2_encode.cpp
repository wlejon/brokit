// The bzip2 encoder: runs, the Burrows-Wheeler transform by a suffix array
// (SA-IS, so no input is slow), move to front, and up to six prefix codes that
// take turns every fifty symbols.

#include "compress/bzip2.h"
#include "compress/entropy.h"
#include "compress/input_window.h"

#include <algorithm>
#include <array>

namespace brokit::compress {

namespace {

constexpr uint32_t kGroup = 50, kMostGroups = 6, kLongestCode = 17;
constexpr uint32_t kNone = UINT32_MAX;

constexpr auto kCrc = [] {
    std::array<uint32_t, 256> t{};
    for (uint32_t k = 0; k < 256; ++k) {
        uint32_t v = k << 24;
        for (int b = 0; b < 8; ++b) v = v & 0x80000000 ? v << 1 ^ 0x04C11DB7 : v << 1;
        t[k] = v;
    }
    return t;
}();

// The suffix array of text[0, n) by induced sorting (Nong, Zhang and Chan),
// whose symbols are below `alphabet`. The end sorts before everything.
template <typename Symbol>
void suffixArray(const Symbol* text, uint32_t n, uint32_t alphabet, std::vector<uint32_t>& sa) {
    sa.assign(n, kNone);
    if (n < 2) {
        if (n) sa[0] = 0;
        return;
    }
    // Whether a suffix is smaller than the one after it.
    std::vector<bool> small(n);
    for (uint32_t k = n - 1; k-- > 0;) small[k] = text[k] < text[k + 1] || (text[k] == text[k + 1] && small[k + 1]);
    const auto leftmost = [&](uint32_t k) { return k && small[k] && !small[k - 1]; };

    std::vector<uint32_t> count(size_t{alphabet} + 1), bucket(alphabet);
    for (uint32_t k = 0; k < n; ++k) ++count[size_t{text[k]} + 1];
    for (uint32_t c = 0; c < alphabet; ++c) count[c + 1] += count[c];
    const auto starts = [&] { std::copy_n(count.begin(), alphabet, bucket.begin()); };
    const auto ends = [&] { std::copy_n(count.begin() + 1, alphabet, bucket.begin()); };

    // From the leftmost small suffixes in place, the order of all others.
    const auto induce = [&] {
        starts();
        sa[bucket[text[n - 1]]++] = n - 1;
        for (uint32_t k = 0; k < n; ++k) {
            const uint32_t at = sa[k];
            if (at != kNone && at && !small[at - 1]) sa[bucket[text[at - 1]]++] = at - 1;
        }
        ends();
        for (uint32_t k = n; k-- > 0;) {
            const uint32_t at = sa[k];
            if (at != kNone && at && small[at - 1]) sa[--bucket[text[at - 1]]] = at - 1;
        }
    };

    std::vector<uint32_t> places;
    for (uint32_t k = 1; k < n; ++k) if (leftmost(k)) places.push_back(k);
    ends();
    for (uint32_t k : places) sa[--bucket[text[k]]] = k;
    induce();
    if (places.empty()) return;

    // The pieces from one of them to the next are now in order: they get
    // names, and the text of names is sorted in turn where two are the same.
    std::vector<uint32_t> name(n, kNone);
    const auto alike = [&](uint32_t a, uint32_t b) {
        for (uint32_t k = 0;; ++k) {
            const bool endA = a + k == n, endB = b + k == n;
            if (endA || endB) return false;
            if (text[a + k] != text[b + k] || small[a + k] != small[b + k]) return false;
            if (k && (leftmost(a + k) || leftmost(b + k))) return leftmost(a + k) && leftmost(b + k);
        }
    };
    uint32_t names = 0, before = kNone;
    for (uint32_t k = 0; k < n; ++k) {
        const uint32_t at = sa[k];
        if (!leftmost(at)) continue;
        if (before == kNone || !alike(before, at)) ++names;
        name[at] = names - 1;
        before = at;
    }
    std::vector<uint32_t> order;
    if (names < places.size()) {
        std::vector<uint32_t> shorter;
        shorter.reserve(places.size());
        for (uint32_t k : places) shorter.push_back(name[k]);
        suffixArray(shorter.data(), uint32_t(shorter.size()), names, order);
    } else {
        order.resize(places.size());
        for (uint32_t k = 0; k < places.size(); ++k) order[name[places[k]]] = k;
    }
    std::fill(sa.begin(), sa.end(), kNone);
    ends();
    for (size_t k = order.size(); k-- > 0;) {
        const uint32_t at = places[order[k]];
        sa[--bucket[text[at]]] = at;
    }
    induce();
}

class BigWriter {
public:
    explicit BigWriter(std::vector<uint8_t>& out) : out_(out) {}
    void put(uint64_t v, uint32_t bits) {
        while (bits > 32) {
            bits -= 32;
            put(v >> bits & UINT32_MAX, 32);
        }
        hold_ = hold_ << bits | (v & ((uint64_t{1} << bits) - 1));
        for (count_ += bits; count_ >= 8;) {
            count_ -= 8;
            out_.push_back(uint8_t(hold_ >> count_));
        }
    }
    void align() {
        if (count_) put(0, 8 - count_);
    }

private:
    std::vector<uint8_t>& out_;
    uint64_t hold_ = 0;
    uint32_t count_ = 0;
};

class Encoder final : public Stream {
public:
    explicit Encoder(const EncoderOptions& o) {
        const int level = o.level == EncoderOptions::kDefaultLevel ? 9 : std::clamp(o.level, 1, 9);
        // (A few less than the block may have, as all readers are used to.)
        most_ = uint32_t(level) * 100000 - 19;
        writer_.put(0x425A68, 24);
        writer_.put(uint64_t('0' + level), 8);
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        for (;;) {
            if (!pending_.drain(out)) return Status::OutputFull;
            if (over_) return Status::End;
            size_t k = 0;
            while (k < in.size() && text_.size() + 5 <= most_) add(in[k++]);
            in = in.subspan(k);
            const bool last = op == Op::Finish && in.empty();
            if (!in.empty() || ((last || op == Op::Flush) && (!text_.empty() || same_))) {
                block();
            } else if (last) {
                writer_.put(0x177245385090, 48);
                writer_.put(all_, 32);
                writer_.align();
                over_ = true;
            } else {
                return Status::Ok;
            }
        }
    }

private:
    // Four alike are followed by how many more there are.
    void add(uint8_t b) {
        crc_ = crc_ << 8 ^ kCrc[crc_ >> 24 ^ b];
        if (same_ && (b != last_ || same_ == 259)) endRun();
        last_ = b;
        if (++same_ <= 4) text_.push_back(b);
    }
    void endRun() {
        if (same_ >= 4) text_.push_back(uint8_t(same_ - 4));
        same_ = 0;
    }

    void block() {
        endRun();
        const uint32_t n = uint32_t(text_.size());
        sortRotations(text_, order_);
        const uint32_t origin = uint32_t(std::find(order_.begin(), order_.end(), 0u) - order_.begin());

        // Moved to the front, with runs of the first in digits one and two.
        std::array<bool, 256> used{};
        for (uint8_t b : text_) used[b] = true;
        std::vector<uint8_t> list;
        for (uint32_t b = 0; b < 256; ++b) if (used[b]) list.push_back(uint8_t(b));
        const uint32_t end = uint32_t(list.size()) + 1, alphabet = end + 1;
        std::vector<uint16_t> symbols;
        symbols.reserve(size_t{n} + 1);
        uint32_t zeros = 0;
        const auto flush = [&] {
            for (; zeros; zeros = (zeros - 1) >> 1) symbols.push_back(uint16_t(zeros & 1 ? 0 : 1));
        };
        for (const uint32_t from : order_) {
            const uint8_t b = text_[from ? from - 1 : n - 1];
            if (list[0] == b) {
                ++zeros;
                continue;
            }
            flush();
            uint32_t k = 1;
            uint8_t moved = list[0];
            for (;; ++k) {
                std::swap(moved, list[k]);
                if (moved == b) break;
            }
            list[0] = b;
            symbols.push_back(uint16_t(k + 1));
        }
        flush();
        symbols.push_back(uint16_t(end));

        writer_.put(0x314159265359, 48);
        writer_.put(~crc_, 32);
        writer_.put(0, 1);
        writer_.put(origin, 24);
        all_ = (all_ << 1 | all_ >> 31) ^ ~crc_;
        uint32_t ranges = 0;
        for (uint32_t r = 0; r < 16; ++r) {
            const bool any = std::any_of(used.begin() + r * 16, used.begin() + r * 16 + 16, [](bool u) { return u; });
            ranges = ranges << 1 | uint32_t(any);
        }
        writer_.put(ranges, 16);
        for (uint32_t r = 0; r < 16; ++r) {
            if (!(ranges >> (15 - r) & 1)) continue;
            for (uint32_t k = 0; k < 16; ++k) writer_.put(used[r * 16 + k], 1);
        }
        putSymbols(symbols, alphabet);
        text_.clear();
        crc_ = UINT32_MAX;
    }

    void putSymbols(const std::vector<uint16_t>& symbols, uint32_t alphabet) {
        const size_t n = symbols.size();
        const uint32_t groups = n < 200 ? 2 : n < 600 ? 3 : n < 1200 ? 4 : n < 2400 ? 5 : 6;
        std::array<std::array<uint8_t, 258>, kMostGroups> lengths{};
        std::array<uint32_t, 258> counts{};
        for (uint16_t s : symbols) ++counts[s];

        // To begin with, each code is good at its share of the symbols.
        size_t left = n;
        for (uint32_t g = 0, s = 0; g < groups; ++g) {
            const size_t share = left / (groups - g);
            const uint32_t from = s;
            size_t sum = 0;
            while (s < alphabet && (sum < share || s == from)) sum += counts[s++];
            left -= std::min(left, sum);
            for (uint32_t k = 0; k < alphabet; ++k) lengths[g][k] = k >= from && k < s ? 0 : 15;
        }

        // Then each group chooses, and the codes follow what chose them.
        std::vector<uint8_t> selectors((n + kGroup - 1) / kGroup);
        for (int round = 0; round < 6; ++round) {
            std::array<std::array<uint32_t, 258>, kMostGroups> chosen{};
            for (size_t k = 0; k < selectors.size(); ++k) {
                const size_t from = k * kGroup, end = std::min(n, from + kGroup);
                uint32_t least = UINT32_MAX, best = 0;
                for (uint32_t g = 0; g < groups; ++g) {
                    uint32_t cost = 0;
                    for (size_t j = from; j < end; ++j) cost += lengths[g][symbols[j]];
                    if (cost < least) {
                        least = cost;
                        best = g;
                    }
                }
                selectors[k] = uint8_t(best);
                for (size_t j = from; j < end; ++j) ++chosen[best][symbols[j]];
            }
            for (uint32_t g = 0; g < groups; ++g) {
                // (Every symbol has a code in every one of them.)
                for (uint32_t s = 0; s < alphabet; ++s) chosen[g][s] = std::max(1u, chosen[g][s] * 4);
                prefixLengths({chosen[g].data(), alphabet}, kLongestCode, lengths[g].data());
            }
        }

        writer_.put(groups, 3);
        writer_.put(selectors.size(), 15);
        std::array<uint8_t, kMostGroups> front{0, 1, 2, 3, 4, 5};
        for (uint8_t g : selectors) {
            uint32_t k = 0;
            while (front[k] != g) ++k;
            std::rotate(front.begin(), front.begin() + k, front.begin() + k + 1);
            for (; k; --k) writer_.put(1, 1);
            writer_.put(0, 1);
        }
        std::array<std::array<uint32_t, 258>, kMostGroups> codes{};
        for (uint32_t g = 0; g < groups; ++g) {
            uint32_t now = lengths[g][0];
            writer_.put(now, 5);
            for (uint32_t s = 0; s < alphabet; ++s) {
                for (; now < lengths[g][s]; ++now) writer_.put(2, 2);
                for (; now > lengths[g][s]; --now) writer_.put(3, 2);
                writer_.put(0, 1);
            }
            uint32_t code = 0;
            for (uint32_t l = 1; l <= kLongestCode; ++l, code <<= 1) {
                for (uint32_t s = 0; s < alphabet; ++s) if (lengths[g][s] == l) codes[g][s] = code++;
            }
        }
        for (size_t k = 0; k < n; ++k) {
            const uint32_t g = selectors[k / kGroup];
            writer_.put(codes[g][symbols[k]], lengths[g][symbols[k]]);
        }
    }

    uint32_t most_ = 0, all_ = 0, crc_ = UINT32_MAX, same_ = 0;
    uint8_t last_ = 0;
    bool over_ = false;
    std::vector<uint8_t> text_;
    std::vector<uint32_t> order_;
    Pending pending_;
    BigWriter writer_{pending_.bytes};
};

}  // namespace

void sortRotations(std::span<const uint8_t> text, std::vector<uint32_t>& order) {
    // The suffixes of the text twice over begin as its rotations do.
    const uint32_t n = uint32_t(text.size());
    std::vector<uint8_t> twice(text.begin(), text.end());
    twice.insert(twice.end(), text.begin(), text.end());
    suffixArray(twice.data(), 2 * n, 256, order);
    std::erase_if(order, [n](uint32_t k) { return k >= n; });
}

std::unique_ptr<Stream> makeBzip2Encoder(const EncoderOptions& options) { return std::make_unique<Encoder>(options); }

}  // namespace brokit::compress
