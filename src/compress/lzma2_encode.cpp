// The LZMA2 encoder: a megabyte of input at a time, parsed along the cheapest
// path through up to a thousand positions at what the adaptive model's codes
// cost just then, in chunks of at most 64 KB. A chunk that did not get smaller
// is stored.

#include "compress/input_window.h"
#include "compress/lzma.h"
#include "compress/lzma_model.h"
#include "compress/tree_finder.h"

#include <cmath>

namespace brokit::compress {

namespace {

using namespace lzma;

struct Level {
    uint32_t windowBits, depth, nice;
};
constexpr Level kLevels[10] = {{18, 4, 24},   {20, 6, 32},   {21, 10, 48},  {22, 16, 64},   {22, 24, 96},
                               {23, 40, 128}, {23, 64, 192}, {24, 96, 273}, {25, 160, 273}, {26, 256, 273}};

// ---- prices -----------------------------------------------------------------------------

constexpr uint32_t kPriceBits = 4;   // a bit costs 16
const std::array<uint8_t, 128>& prices() {
    static const auto t = [] {
        std::array<uint8_t, 128> p{};
        for (size_t k = 0; k < p.size(); ++k) p[k] = uint8_t(std::lround(-16 * std::log2((double(k) + 0.5) / 128)));
        return p;
    }();
    return t;
}
const std::array<uint8_t, 128>& kPrice = prices();
inline uint32_t priceOf(Prob p, uint32_t bit) { return kPrice[(bit ? 2048 - p : p) >> 4]; }
uint32_t treePrice(const Prob* p, uint32_t bits, uint32_t symbol) {
    uint32_t cost = 0;
    for (uint32_t node = symbol + (1u << bits); node > 1; node >>= 1) cost += priceOf(p[node >> 1], node & 1);
    return cost;
}
uint32_t reversedPrice(const Prob* p, uint32_t bits, uint32_t symbol) {
    uint32_t cost = 0, node = 1;
    for (; bits; --bits, symbol >>= 1) {
        cost += priceOf(p[node], symbol & 1);
        node = node << 1 | (symbol & 1);
    }
    return cost;
}

// ---- range coding ------------------------------------------------------------------------

class RangeEncoder {
public:
    std::vector<uint8_t> bytes;

    void begin() {
        bytes.clear();
        low_ = 0;
        range_ = UINT32_MAX;
        held_ = 0;
        waiting_ = 1;
    }
    size_t size() const { return bytes.size() + size_t(waiting_) + 4; }   // once finished
    void bit(Prob& p, uint32_t b) {
        const uint32_t bound = (range_ >> kProbBits) * p;
        if (!b) {
            range_ = bound;
            p = Prob(p + (((1u << kProbBits) - p) >> kMoveBits));
        } else {
            low_ += bound;
            range_ -= bound;
            p = Prob(p - (p >> kMoveBits));
        }
        while (range_ < kTop) {
            range_ <<= 8;
            shift();
        }
    }
    void tree(Prob* p, uint32_t bits, uint32_t symbol) {
        uint32_t node = 1;
        while (bits--) {
            const uint32_t b = symbol >> bits & 1;
            bit(p[node], b);
            node = node << 1 | b;
        }
    }
    void reversed(Prob* p, uint32_t bits, uint32_t symbol) {
        uint32_t node = 1;
        for (; bits; --bits, symbol >>= 1) {
            bit(p[node], symbol & 1);
            node = node << 1 | (symbol & 1);
        }
    }
    void direct(uint32_t bits, uint32_t symbol) {
        while (bits--) {
            range_ >>= 1;
            if (symbol >> bits & 1) low_ += range_;
            while (range_ < kTop) {
                range_ <<= 8;
                shift();
            }
        }
    }
    void finish() {
        for (int k = 0; k < 5; ++k) shift();
    }

private:
    // The top byte goes out once no carry can reach it any more.
    void shift() {
        if (uint32_t(low_) < 0xFF000000u || low_ >> 32) {
            const uint8_t carry = uint8_t(low_ >> 32);
            uint8_t b = held_;
            do {
                bytes.push_back(uint8_t(b + carry));
                b = 0xFF;
            } while (--waiting_);
            held_ = uint8_t(low_ >> 24);
        }
        ++waiting_;
        low_ = (low_ & 0x00FFFFFF) << 8;
    }

    uint64_t low_ = 0, waiting_ = 1;
    uint32_t range_ = 0;
    uint8_t held_ = 0;
};

uint32_t slotOf(uint32_t distance) {   // of the distance less one
    if (distance < 4) return distance;
    const uint32_t b = log2Floor(distance);
    return 2 * b + (distance >> (b - 1) & 1);
}

// ---- the encoder ---------------------------------------------------------------------------

class Encoder final : public Stream {
public:
    Encoder(const Level& level, uint32_t windowBits, uint64_t contentSize) : level_(level), window_(1u << windowBits) {
        input_.setup(windowBits, kBlock);
        uint32_t hashBits = std::min(20u, windowBits);
        if (contentSize < 1 << 20) hashBits = std::clamp(uint32_t(std::bit_width(contentSize)), 10u, hashBits);
        tree_.setup(windowBits, hashBits);
        pairs_.assign(65536, 0);
        nodes_.resize(kMostNodes + kLongest + 1);
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        for (;;) {
            if (!pending_.drain(out)) return Status::OutputFull;
            if (over_) return Status::End;
            if (!in.empty() && !input_.full()) {
                if (const uint32_t drop = input_.take(in)) {
                    tree_.slide(drop);
                    for (uint32_t& p : pairs_) p = p > drop ? p - drop : 0;
                    paired_ -= std::min(paired_, drop);
                }
            }
            const bool last = op == Op::Finish && in.empty();
            if (!last && (!input_.waiting() || (op == Op::Process && !input_.full()))) return Status::Ok;
            encode();
            if (last) {
                pending_.bytes.push_back(0);
                over_ = true;
            }
        }
    }

private:
    static constexpr size_t kBlock = 1 << 20;
    static constexpr uint32_t kMostNodes = 1024, kFullChunk = 57000, kRepeats = 4;
    static constexpr uint32_t kNone = UINT32_MAX;

    void encode() {
        data_ = input_.data();
        end_ = uint32_t(input_.end());
        for (uint32_t pos = uint32_t(input_.start()); pos < end_;) {
            if (freshState_) {
                model_.reset(properties_);
                state_ = 0;
                recent_.fill(0);
                priced_ = false;
            }
            const uint32_t from = pos;
            range_.begin();
            while (pos < end_ && range_.size() < kFullChunk) pos = some(pos);
            range_.finish();
            chunk(from, pos - from);
        }
        input_.encoded();
    }

    void chunk(uint32_t from, uint32_t size) {
        std::vector<uint8_t>& out = pending_.bytes;
        const size_t packed = range_.bytes.size();
        if (packed > 65536 || packed + 6 >= size) {
            for (uint32_t n; size; from += n, size -= n) {
                n = std::min(size, 65536u);
                out.push_back(begun_ ? 2 : 1);
                begun_ = true;
                out.push_back(uint8_t((n - 1) >> 8));
                out.push_back(uint8_t(n - 1));
                out.insert(out.end(), data_ + from, data_ + from + n);
            }
            freshState_ = true;
            return;
        }
        const uint32_t mode = !begun_ ? 3 : !haveProperties_ ? 2 : freshState_ ? 1 : 0;
        out.push_back(uint8_t(0x80 | mode << 5 | (size - 1) >> 16));
        out.push_back(uint8_t((size - 1) >> 8));
        out.push_back(uint8_t(size - 1));
        out.push_back(uint8_t((packed - 1) >> 8));
        out.push_back(uint8_t(packed - 1));
        if (mode >= 2) out.push_back(properties_.byte());
        out.insert(out.end(), range_.bytes.begin(), range_.bytes.end());
        begun_ = haveProperties_ = true;
        freshState_ = false;
    }

    // ---- writing symbols ----------------------------------------------------------------

    void putLiteral(uint32_t pos) {
        range_.bit(model_.match[state_][pos & 3], 0);
        Prob* p = model_.literal(properties_, pos, pos ? data_[pos - 1] : uint8_t(0));
        const uint32_t symbol = data_[pos] | 0x100u;
        uint32_t node = 1;
        uint32_t left = 8;
        if (state_ >= 7) {
            const uint32_t other = data_[pos - recent_[0] - 1];
            while (left) {
                --left;
                const uint32_t expected = other >> left & 1, b = symbol >> left & 1;
                range_.bit(p[((1 + expected) << 8) + node], b);
                node = node << 1 | b;
                if (b != expected) break;
            }
        }
        while (left) {
            --left;
            const uint32_t b = symbol >> left & 1;
            range_.bit(p[node], b);
            node = node << 1 | b;
        }
        state_ = afterLiteral(state_);
    }

    void putLength(LengthModel& m, uint32_t position, uint32_t length) {
        uint32_t n = length - kShortest;
        range_.bit(m.choice, n >= 8);
        if (n < 8) return range_.tree(m.low[position].data(), 3, n);
        n -= 8;
        range_.bit(m.further, n >= 8);
        if (n < 8) return range_.tree(m.mid[position].data(), 3, n);
        range_.tree(m.high.data(), 8, n - 8);
    }

    // `what` is one of the last four distances, or kRepeats and more for the distance (less one) itself.
    void putCopy(uint32_t pos, uint32_t length, uint32_t what) {
        const uint32_t position = pos & 3;
        range_.bit(model_.match[state_][position], 1);
        range_.bit(model_.repeat[state_], what < kRepeats);
        if (what < kRepeats) {
            range_.bit(model_.repeat0[state_], what != 0);
            if (!what) {
                range_.bit(model_.longRepeat[state_][position], length != 1);
            } else {
                range_.bit(model_.repeat1[state_], what != 1);
                if (what > 1) range_.bit(model_.repeat2[state_], what != 2);
            }
            use(recent_, what);
            if (length == 1) {
                state_ = afterShort(state_);
                return;
            }
            putLength(model_.repeatLength, position, length);
            state_ = afterRepeat(state_);
            return;
        }
        putLength(model_.length, position, length);
        state_ = afterMatch(state_);
        const uint32_t distance = what - kRepeats, slot = slotOf(distance);
        use(recent_, what);
        range_.tree(model_.slot[lengthState(length)].data(), 6, slot);
        if (slot < kFirstModelled) return;
        const uint32_t bits = slot / 2 - 1, base = (2 | (slot & 1)) << bits, rest = distance - base;
        if (slot < kFirstDirect) return range_.reversed(model_.special.data() + (base - slot), bits, rest);
        range_.direct(bits - kAlignBits, rest >> kAlignBits);
        range_.reversed(model_.align.data(), kAlignBits, rest & 15);
    }

    using Recent = std::array<uint32_t, 4>;
    static void use(Recent& r, uint32_t what) {
        const uint32_t d = what < kRepeats ? r[what] : what - kRepeats;
        for (uint32_t k = std::min(what, 3u); k; --k) r[k] = r[k - 1];
        r[0] = d;
    }

    // ---- what symbols cost ---------------------------------------------------------------

    struct LengthPrices {
        std::array<std::array<uint32_t, kLongest + 1>, 4> of;
        void set(const LengthModel& m) {
            const uint32_t low = priceOf(m.choice, 0), rest = priceOf(m.choice, 1);
            const uint32_t mid = rest + priceOf(m.further, 0), high = rest + priceOf(m.further, 1);
            std::array<uint32_t, 256> top;
            for (uint32_t n = 0; n < top.size(); ++n) top[n] = high + treePrice(m.high.data(), 8, n);
            for (size_t position = 0; position < of.size(); ++position) {
                for (uint32_t n = 0; n + kShortest <= kLongest; ++n) {
                    of[position][n + kShortest] = n < 8    ? low + treePrice(m.low[position].data(), 3, n)
                                                  : n < 16 ? mid + treePrice(m.mid[position].data(), 3, n - 8)
                                                           : top[n - 16];
                }
            }
        }
    };

    void setPrices() {
        lengthPrices_.set(model_.length);
        repeatPrices_.set(model_.repeatLength);
        for (size_t s = 0; s < 4; ++s) {
            for (uint32_t slot = 0; slot < 64; ++slot) {
                slotPrices_[s][slot] = treePrice(model_.slot[s].data(), 6, slot);
                if (slot >= kFirstDirect) slotPrices_[s][slot] += (slot / 2 - 1 - kAlignBits) << kPriceBits;
            }
            for (uint32_t d = 0; d < kNearDistances; ++d) {
                const uint32_t slot = slotOf(d);
                uint32_t cost = slotPrices_[s][slot];
                if (slot >= kFirstModelled) {
                    const uint32_t bits = slot / 2 - 1, base = (2 | (slot & 1)) << bits;
                    cost += reversedPrice(model_.special.data() + (base - slot), bits, d - base);
                }
                nearPrices_[s][d] = cost;
            }
        }
        for (uint32_t a = 0; a < alignPrices_.size(); ++a) alignPrices_[a] = reversedPrice(model_.align.data(), kAlignBits, a);
        priced_ = true;
        sincePriced_ = 0;
    }
    uint32_t distancePrice(uint32_t distance, uint32_t slot, uint32_t length) const {
        const uint32_t s = lengthState(length);
        return distance < kNearDistances ? nearPrices_[s][distance] : slotPrices_[s][slot] + alignPrices_[distance & 15];
    }
    uint32_t literalPrice(uint32_t pos, uint32_t state, uint32_t distance) const {
        const Prob* p = model_.literal(properties_, pos, pos ? data_[pos - 1] : uint8_t(0));
        const uint32_t symbol = data_[pos];
        if (state < 7) return treePrice(p, 8, symbol);
        const uint32_t other = data_[pos - distance - 1];
        uint32_t cost = 0, node = 1, offset = 0x100;
        for (uint32_t k = 8; k-- > 0;) {
            const uint32_t b = symbol >> k & 1, expected = other >> k & 1;
            cost += priceOf(p[offset ? ((1 + expected) << 8) + node : node], b);
            if (b != expected) offset = 0;
            node = node << 1 | b;
        }
        return cost;
    }

    // ---- the cheapest path -----------------------------------------------------------------

    struct Node {
        uint32_t cost, state;
        Recent recent;
        uint32_t length, what;   // of the symbol that leads here; `what` is kNone for a literal
    };

    // Encodes from `pos` to the next place that every cheap path goes through.
    uint32_t some(uint32_t pos) {
        if (!priced_ || sincePriced_ >= 2048) setPrices();
        nodes_[0] = {0, state_, recent_, 0, 0};
        uint32_t reached = 0;   // the furthest node that has a price
        const auto reach = [&](uint32_t node) {
            while (reached < node) nodes_[++reached].cost = UINT32_MAX;
        };
        uint32_t at = 0, lastLength = 0, lastWhat = 0;
        for (;; ++at) {
            if (at && (at == reached || at >= kMostNodes)) break;
            const uint32_t place = pos + at, position = place & 3, most = std::min(end_ - place, kLongest);
            const Node here = nodes_[at];
            const uint32_t s = here.state;
            reach(at + 1);
            const auto offer = [&](uint32_t length, uint32_t cost, uint32_t what) {
                Node& to = nodes_[at + length];
                if (cost >= to.cost) return;
                to.cost = cost;
                to.length = length;
                to.what = what;
            };
            // What the matches are is always asked for, since each position is known only once.
            matches_.clear();
            tree_.find(data_, place, place + most, std::min(window_, place), level_.depth, level_.nice, matches_);
            const uint32_t pair = pairAt(place);

            // Each node's state and distances follow from the symbol that led to it.
            const uint32_t plain = here.cost + priceOf(model_.match[s][position], 0);
            offer(1, plain + literalPrice(place, s, here.recent[0]), kNone);

            const uint32_t copy = here.cost + priceOf(model_.match[s][position], 1);
            const uint32_t repeat = copy + priceOf(model_.repeat[s], 1);
            uint32_t longest = 0;
            for (uint32_t k = 0; k < kRepeats && most >= 1; ++k) {
                const uint32_t d = here.recent[k] + 1;
                if (d > place || d > window_) continue;
                const uint32_t n = sameBytes(data_ + place - d, data_ + place, most);
                uint32_t cost = repeat;
                if (k == 0) {
                    cost += priceOf(model_.repeat0[s], 0);
                    if (n >= 1) offer(1, cost + priceOf(model_.longRepeat[s][position], 0), 0);
                    cost += priceOf(model_.longRepeat[s][position], 1);
                } else {
                    cost += priceOf(model_.repeat0[s], 1) + priceOf(model_.repeat1[s], k != 1);
                    if (k > 1) cost += priceOf(model_.repeat2[s], k != 2);
                }
                if (n < 2) continue;
                if (n >= level_.nice && n > longest) {
                    lastLength = longest = n;
                    lastWhat = k;
                    continue;
                }
                reach(at + n);
                for (uint32_t l = 2; l <= n; ++l) offer(l, cost + repeatPrices_.of[position][l], k);
            }
            if (longest) break;
            if (!matches_.empty() && matches_.back().length >= level_.nice) {
                lastLength = std::min(matches_.back().length, most);
                lastWhat = matches_.back().distance - 1 + kRepeats;
                break;
            }

            const uint32_t match = copy + priceOf(model_.repeat[s], 0);
            uint32_t l = 2;
            if (pair && most >= 2) {
                reach(at + 2);
                offer(2, match + lengthPrices_.of[position][2] + distancePrice(pair - 1, slotOf(pair - 1), 2),
                      pair - 1 + kRepeats);
            }
            for (const Match& m : matches_) {
                const uint32_t d = m.distance - 1, slot = slotOf(d), n = std::min(m.length, most);
                reach(at + n);
                for (; l <= n; ++l) offer(l, match + lengthPrices_.of[position][l] + distancePrice(d, slot, l), d + kRepeats);
            }
            settle(at + 1);
        }

        // Back along the path, then forwards writing it.
        path_.clear();
        for (uint32_t n = at; n;) {
            path_.push_back({nodes_[n].length, nodes_[n].what});
            n -= nodes_[n].length;
        }
        for (size_t k = path_.size(); k-- > 0;) {
            if (path_[k].what == kNone) {
                putLiteral(pos);
            } else {
                putCopy(pos, path_[k].length, path_[k].what);
            }
            pos += path_[k].length;
        }
        if (lastLength) {
            putCopy(pos, lastLength, lastWhat);
            pos += lastLength;
        }
        sincePriced_ += at + lastLength;
        return pos;
    }

    // No cheaper way to node `n` will be found: what the model is in there.
    void settle(uint32_t n) {
        Node& to = nodes_[n];
        const Node& from = nodes_[n - to.length];
        to.recent = from.recent;
        if (to.what == kNone) {
            to.state = afterLiteral(from.state);
            return;
        }
        use(to.recent, to.what);
        to.state = to.what >= kRepeats ? afterMatch(from.state) : to.length == 1 ? afterShort(from.state) : afterRepeat(from.state);
    }

    // How far back the two bytes at `place` were last seen, if that is near enough to be of use; else 0.
    uint32_t pairAt(uint32_t place) {
        for (; paired_ < place; ++paired_) pairs_[data_[paired_] | uint32_t(data_[paired_ + 1]) << 8] = paired_ + 1;
        if (place + 1 >= end_) return 0;
        const uint32_t seen = pairs_[data_[place] | uint32_t(data_[place + 1]) << 8];
        return seen && place + 1 - seen <= std::min(kNearDistances, window_) ? place + 1 - seen : 0;
    }

    struct Symbol {
        uint32_t length, what;
    };

    Level level_;
    uint32_t window_;
    const Properties properties_{};   // lc 3, lp 0, pb 2
    InputWindow input_;
    TreeFinder tree_;
    std::vector<uint32_t> pairs_;     // the last place of each two bytes, plus one
    uint32_t paired_ = 0;             // the places before it are in there
    const uint8_t* data_ = nullptr;
    uint32_t end_ = 0;

    Model model_;
    uint32_t state_ = 0;
    Recent recent_{};
    RangeEncoder range_;
    bool begun_ = false, haveProperties_ = false, freshState_ = true, over_ = false;

    LengthPrices lengthPrices_, repeatPrices_;
    std::array<std::array<uint32_t, 64>, 4> slotPrices_{};
    std::array<std::array<uint32_t, kNearDistances>, 4> nearPrices_{};
    std::array<uint32_t, 1 << kAlignBits> alignPrices_{};
    bool priced_ = false;
    uint32_t sincePriced_ = 0;

    std::vector<Node> nodes_;
    std::vector<Match> matches_;
    std::vector<Symbol> path_;
    Pending pending_;
};

}  // namespace

std::unique_ptr<Stream> makeLzma2Encoder(int level, int windowBits, uint64_t contentSize, uint8_t& dictionaryCode) {
    const Level& l = kLevels[level == EncoderOptions::kDefaultLevel ? 6 : std::clamp(level, 0, 9)];
    uint32_t bits = windowBits ? uint32_t(std::clamp(windowBits, 12, 27)) : l.windowBits;
    while (bits > 12 && contentSize <= uint64_t{1} << (bits - 1)) --bits;
    dictionaryCode = uint8_t((bits - 12) * 2);
    return std::make_unique<Encoder>(l, bits, contentSize);
}

}  // namespace brokit::compress
