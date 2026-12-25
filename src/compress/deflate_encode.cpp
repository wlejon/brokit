// The DEFLATE encoder (RFC 1951): 128 KB of input at a time, parsed greedily or
// lazily, cut into blocks where the statistics change, each block written the
// way that takes the fewest bits. Level 10 goes on from there: it looks for the
// cheapest way through at what the blocks' codes cost, over and over.

#include "compress/deflate_tables.h"
#include "compress/entropy.h"
#include "compress/input_window.h"
#include "compress/raw_deflate.h"
#include "compress/tree_finder.h"

#include <algorithm>
#include <bit>
#include <cmath>
#include <limits>
#include <utility>

namespace brokit::compress {

namespace {

using namespace deflate;

struct Level {
    uint32_t depth, lazy, nice;
    uint32_t cuts;      // places tried to cut a block in two; 0: never
    uint32_t passes;    // over the cheapest path
};
constexpr Level kLevels[11] = {
    {0, 0, 0, 0, 0},     {1, 0, 32, 0, 0},     {3, 0, 64, 0, 0},     {8, 0, 128, 0, 0},
    {10, 1, 64, 1, 0},   {16, 1, 128, 1, 0},   {32, 1, 258, 1, 0},   {64, 2, 258, 1, 0},
    {160, 2, 258, 3, 0}, {600, 3, 258, 3, 0},  {600, 3, 258, 7, 15},
};

// A literal, or a copy as its length and distance.
struct Item {
    uint16_t length;     // 0 for a literal
    uint16_t distance;   // or the byte; 32768 fits
};

struct Counts {
    std::array<uint32_t, kLiteralSymbols> literals{};
    std::array<uint32_t, kDistanceSymbols> distances{};
    uint64_t extra = 0;   // bits
    uint64_t bytes = 0;

    explicit Counts(std::span<const Item> items) {
        for (const Item& i : items) {
            if (!i.length) {
                ++literals[i.distance];
                ++bytes;
                continue;
            }
            const uint32_t l = lengthCode(i.length), d = distanceCode(i.distance);
            ++literals[kEnd + 1 + l];
            ++distances[d];
            extra += kLengths[l].bits + kDistances[d].bits;
            bytes += i.length;
        }
        ++literals[kEnd];
    }
    uint64_t bits(std::span<const uint8_t> literalLengths, std::span<const uint8_t> distanceLengths) const {
        uint64_t b = extra;
        for (size_t k = 0; k < literals.size(); ++k) b += uint64_t{literals[k]} * literalLengths[k];
        for (size_t k = 0; k < distances.size(); ++k) b += uint64_t{distances[k]} * distanceLengths[k];
        return b;
    }
};

// The codes of a block, and how they are written.
struct Codes {
    std::array<uint8_t, kLiteralSymbols> literals{};
    std::array<uint8_t, kDistanceSymbols> distances{};
    struct Symbol {
        uint8_t symbol, extra;
    };
    std::vector<Symbol> symbols;
    std::array<uint8_t, 19> lengths{};
    uint32_t literalCount = 257, distanceCount = 1, lengthCount = 4;
    uint64_t headerBits = 0;

    // The lengths of both, with their runs; which kinds of run are used is up to `kinds`.
    void describe(uint32_t kinds) {
        for (literalCount = 286; literalCount > 257 && !literals[literalCount - 1];) --literalCount;
        for (distanceCount = 30; distanceCount > 1 && !distances[distanceCount - 1];) --distanceCount;
        std::array<uint8_t, 320> all{};
        std::copy_n(literals.begin(), literalCount, all.begin());
        std::copy_n(distances.begin(), distanceCount, all.begin() + std::ptrdiff_t(literalCount));
        const size_t n = size_t{literalCount} + distanceCount;
        symbols.clear();
        for (size_t k = 0; k < n;) {
            const uint8_t l = all[k];
            size_t same = 1;
            while (k + same < n && all[k + same] == l) ++same;
            k += same;
            if (l == 0) {
                while (same >= 11 && (kinds & 4)) {
                    const size_t run = std::min<size_t>(same, 138);
                    symbols.push_back({18, uint8_t(run - 11)});
                    same -= run;
                }
                while (same >= 3 && (kinds & 2)) {
                    const size_t run = std::min<size_t>(same, 10);
                    symbols.push_back({17, uint8_t(run - 3)});
                    same -= run;
                }
            } else if (kinds & 1) {
                symbols.push_back({l, 0});
                --same;
                while (same >= 3) {
                    // (Seven as four and three, not six and one.)
                    const size_t run = same == 7 ? 4 : std::min<size_t>(same, 6);
                    symbols.push_back({16, uint8_t(run - 3)});
                    same -= run;
                }
            }
            for (; same; --same) symbols.push_back({l, 0});
        }
        std::array<uint32_t, 19> counts{};
        for (const Symbol& s : symbols) ++counts[s.symbol];
        prefixLengths(counts, 7, lengths.data());
        // (One code alone would not be whole, which some decoders refuse.)
        if (std::count(lengths.begin(), lengths.end(), 0) == 18) lengths[lengths[0] ? 18 : 0] = 1;
        for (lengthCount = 19; lengthCount > 4 && !lengths[kLengthOrder[lengthCount - 1]];) --lengthCount;
        headerBits = 14 + 3 * lengthCount;
        for (const Symbol& s : symbols) headerBits += lengths[s.symbol] + extraBits(s.symbol);
    }
    static uint32_t extraBits(uint32_t symbol) { return symbol < 16 ? 0 : symbol == 16 ? 2 : symbol == 17 ? 3 : 7; }

    static Codes of(const Counts& c, bool smooth, bool thorough) {
        Counts d = c;
        if (smooth) {
            smoothForRuns(d.literals);
            smoothForRuns(d.distances);
        }
        // At least two distances, for the decoders that refuse fewer.
        size_t used = d.distances.size() - size_t(std::count(d.distances.begin(), d.distances.end(), 0u));
        for (size_t k = 0; used < 2; ++k) {
            if (d.distances[k]) continue;
            d.distances[k] = 1;
            ++used;
        }
        Codes out;
        prefixLengths(d.literals, 15, out.literals.data());
        prefixLengths(d.distances, 15, out.distances.data());
        // (Smoothing never names the symbols that do not exist.)
        out.describe(7);
        for (uint32_t kinds = 0; thorough && kinds < 7; ++kinds) {
            Codes other;
            other.literals = out.literals;
            other.distances = out.distances;
            other.describe(kinds);
            if (other.headerBits < out.headerBits) out = std::move(other);
        }
        return out;
    }
};

enum class Kind { Stored, Fixed, Dynamic };

struct Block {
    std::span<const Item> items;
    uint64_t bytes = 0, bits = 0;
    Kind kind = Kind::Stored;
    Codes codes;
};

class Encoder final : public Stream {
public:
    Encoder(const EncoderOptions& o, uint32_t windowBits)
        : level_(kLevels[o.level == EncoderOptions::kDefaultLevel ? 6 : std::clamp(o.level, 0, 10)]),
          strategy_(o.strategy), window_(1u << windowBits) {
        mostItems_ = o.memLevel ? size_t{1} << (std::clamp(o.memLevel, 1, 9) + 6) : size_t{1} << 15;
        if (o.memLevel) level_.cuts = 0;   // (blocks no longer than asked for, as zlib has them)
        input_.setup(15, 128 * 1024);
        if (!o.dictionary.empty()) {
            input_.preset(std::span<const uint8_t>(o.dictionary).last(std::min(o.dictionary.size(), size_t{window_})));
        }
        uint32_t hashBits = o.memLevel ? uint32_t(std::clamp(o.memLevel, 1, 9)) + 7 : 16;
        if (o.contentSize < 1 << 15) hashBits = std::min(hashBits, uint32_t(std::bit_width(o.contentSize + o.dictionary.size())) + 1);
        hashBits = std::max(hashBits, 8u);
        if (level_.passes) {
            tree_.setup(15, hashBits);
        } else {
            finder_.setup(15, hashBits, 3);
        }
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        for (;;) {
            if (!pending_.drain(out)) return Status::OutputFull;
            if (over_) return Status::End;
            if (!in.empty() && !input_.full()) {
                flushed_ = false;
                if (const uint32_t drop = input_.take(in)) level_.passes ? tree_.slide(drop) : finder_.slide(drop);
            }
            const bool last = op == Op::Finish && in.empty();
            if (last || (input_.full() && !in.empty()) || (op == Op::Flush && input_.waiting())) {
                encode(last);
                if (last) writer_.align();
                over_ = last;
            } else if (op == Op::Flush && !flushed_) {
                // An empty stored block, which ends on a whole byte.
                writer_.put(0, 3);
                writer_.align();
                writer_.put(0xFFFF0000, 32);
                flushed_ = true;
            } else {
                return Status::Ok;
            }
        }
    }

private:
    void encode(bool last) {
        const uint8_t* data = input_.data();
        const uint32_t from = uint32_t(input_.start()), end = uint32_t(input_.end());
        if (!level_.depth) {
            stored(data + from, end - from, last);
            input_.encoded();
            return;
        }
        std::vector<Item> items;
        if (level_.passes && strategy_ == DeflateStrategy::Default) {
            items = cheapest(data, from, end);
        } else {
            if (level_.passes) search(data, from, end);
            items = lazy(data, from, end);
        }
        const std::vector<Block> blocks = divide(items);
        const uint8_t* at = data + from;
        for (size_t k = 0; k < blocks.size();) {
            const Block& b = blocks[k++];
            uint64_t bytes = b.bytes;
            if (b.kind == Kind::Stored) {
                // (Those next to each other need only one header.)
                while (k < blocks.size() && blocks[k].kind == Kind::Stored) bytes += blocks[k++].bytes;
                stored(at, size_t(bytes), last && k == blocks.size());
            } else {
                put(b, last && k == blocks.size());
            }
            at += bytes;
        }
        input_.encoded();
    }

    // ---- finding copies ---------------------------------------------------------------

    struct Copy {
        uint32_t length = 0, distance = 0;
        int score = 0;
    };

    Copy longest(const uint8_t* data, uint32_t pos, uint32_t end) {
        Copy best;
        if (strategy_ == DeflateStrategy::HuffmanOnly) return best;
        const uint32_t most = std::min(end - pos, kLongest);
        if (strategy_ == DeflateStrategy::Rle) {
            const uint32_t n = pos ? sameBytes(data + pos - 1, data + pos, most) : 0;
            if (n >= 3) best = {n, 1, 135 * int(n)};
            return best;
        }
        const uint32_t least = strategy_ == DeflateStrategy::Filtered ? 6 : 3;
        const auto match = [&](uint32_t n, uint32_t d) {
            n = std::min(n, most);
            const int s = 135 * int(n) - 30 * int(log2Floor(d));
            if (n >= least && s > best.score) best = {n, d, s};
            return n < level_.nice;
        };
        if (level_.passes) {
            for (size_t m = first_[pos - from_]; m < first_[pos - from_ + 1]; ++m) match(found_[m].length, found_[m].distance);
        } else {
            finder_.each(data, pos, end, most, std::min(window_, pos), level_.depth, 0, match);
        }
        return best;
    }

    std::vector<Item> lazy(const uint8_t* data, uint32_t from, uint32_t end) {
        std::vector<Item> items;
        items.reserve((end - from) / 3);
        const auto literal = [&](uint32_t pos) { items.push_back({0, data[pos]}); };
        for (uint32_t pos = from; pos < end;) {
            Copy c = longest(data, pos, end);
            if (c.score <= 135) {
                literal(pos++);
                continue;
            }
            for (uint32_t k = 0; k < level_.lazy && c.length < level_.nice && pos + 1 < end; ++k) {
                const Copy later = longest(data, pos + 1, end);
                if (later.score < c.score + 90) break;
                c = later;
                literal(pos++);
            }
            items.push_back({uint16_t(c.length), uint16_t(c.distance)});
            pos += c.length;
            if (level_.depth < 3 && c.length > 16) finder_.skip(pos - 4);
        }
        return items;
    }

    void search(const uint8_t* data, uint32_t from, uint32_t end) {
        first_.clear();
        found_.clear();
        from_ = from;
        for (uint32_t pos = from; pos < end; ++pos) {
            first_.push_back(uint32_t(found_.size()));
            tree_.find(data, pos, std::min(end, pos + kLongest), std::min(window_, pos), level_.depth, kLongest, found_);
        }
        first_.push_back(uint32_t(found_.size()));
    }

    // ---- the cheapest path ------------------------------------------------------------

    struct Prices {
        std::array<float, 256> literal;
        std::array<float, kLongest + 1> length;
        std::array<float, 30> distance;

        explicit Prices(const Counts& c) {
            const auto bits = [](std::span<const uint32_t> counts) {
                uint32_t total = 0;
                for (uint32_t n : counts) total += n;
                const float all = std::log2(float(std::max(total, 2u)));
                std::vector<float> b;
                for (uint32_t n : counts) b.push_back(std::clamp(n ? all - std::log2(float(n)) : all, 1.0f, 15.0f));
                return b;
            };
            const std::vector<float> l = bits(c.literals), d = bits(c.distances);
            std::copy_n(l.begin(), 256, literal.begin());
            length.fill(0);
            for (uint32_t n = 3; n <= kLongest; ++n) length[n] = l[kEnd + 1 + lengthCode(n)] + kLengths[lengthCode(n)].bits;
            for (size_t k = 0; k < distance.size(); ++k) distance[k] = d[k] + kDistances[k].bits;
        }
    };

    std::vector<Item> path(const uint8_t* data, uint32_t size, std::span<const Block> blocks) const {
        struct Node {
            double cost = std::numeric_limits<double>::infinity();
            Item by{0, 0};
        };
        std::vector<Node> nodes(size_t{size} + 1);
        nodes[0].cost = 0;
        size_t place = 0;
        for (const Block& b : blocks) {
            const Prices p{Counts(b.items)};
            for (const size_t until = place + b.bytes; place < until; ++place) {
                const double here = nodes[place].cost;
                if (const double cost = here + p.literal[data[place]]; cost < nodes[place + 1].cost) {
                    nodes[place + 1] = {cost, {0, data[place]}};
                }
                uint32_t n = 3;
                for (size_t m = first_[place]; m < first_[place + 1]; ++m) {
                    const uint32_t d = found_[m].distance;
                    const double start = here + p.distance[distanceCode(d)];
                    for (const uint32_t longest = std::min(found_[m].length, kLongest); n <= longest; ++n) {
                        if (const double cost = start + p.length[n]; cost < nodes[place + n].cost) {
                            nodes[place + n] = {cost, {uint16_t(n), uint16_t(d)}};
                        }
                    }
                }
            }
        }
        std::vector<Item> items;
        for (size_t at = size; at;) {
            items.push_back(nodes[at].by);
            at -= std::max<size_t>(1, nodes[at].by.length);
        }
        std::reverse(items.begin(), items.end());
        return items;
    }

    std::vector<Item> cheapest(const uint8_t* data, uint32_t from, uint32_t end) {
        search(data, from, end);
        std::vector<Item> best = lazy(data, from, end), items = best;
        uint64_t least = UINT64_MAX;
        uint32_t idle = 0;
        for (uint32_t pass = 0;; ++pass) {
            const std::vector<Block> blocks = divide(items);
            uint64_t bits = 0;
            for (const Block& b : blocks) bits += b.bits;
            idle = bits < least ? 0 : idle + 1;
            if (bits < least) {
                least = bits;
                best = items;
            }
            if (pass == level_.passes || idle == 3 || items.empty()) return best;
            // (The blocks look into `items`, which must stay until the path is found.)
            std::vector<Item> next = path(data + from, end - from, blocks);
            items = std::move(next);
        }
    }

    // ---- blocks -------------------------------------------------------------------------

    Block price(std::span<const Item> items) const {
        const Counts c(items);
        Block b;
        b.items = items;
        b.bytes = c.bytes;
        b.bits = 3 + c.bits(kFixedLiterals, kFixedDistances);
        b.kind = Kind::Fixed;
        if (strategy_ == DeflateStrategy::Fixed) return b;
        for (const bool smooth : {false, true}) {
            if (smooth && level_.depth < 16) break;
            Codes codes = Codes::of(c, smooth, level_.passes != 0);
            const uint64_t bits = 3 + codes.headerBits + c.bits(codes.literals, codes.distances);
            if (bits >= b.bits) continue;
            b.bits = bits;
            b.kind = Kind::Dynamic;
            b.codes = std::move(codes);
        }
        // (Each 65535 bytes stored take four more, and up to ten bits before them.)
        const uint64_t stored = c.bytes * 8 + (c.bytes / 65535 + 1) * 42;
        if (stored < b.bits) {
            b.bits = stored;
            b.kind = Kind::Stored;
        }
        return b;
    }

    std::vector<Block> divide(std::span<const Item> items) const {
        std::vector<Block> out;
        do {
            const auto some = items.first(std::min(items.size(), mostItems_));
            items = items.subspan(some.size());
            cut(price(some), out);
        } while (!items.empty());
        return out;
    }
    // A block, or the two that are cheaper than it, and so on.
    void cut(Block whole, std::vector<Block>& out) const {
        const size_t n = whole.items.size();
        if (level_.cuts && n >= 1024) {
            Block one, two;
            uint64_t least = whole.bits;
            for (uint32_t k = 1; k <= level_.cuts; ++k) {
                const size_t at = n * k / (level_.cuts + 1);
                Block a = price(whole.items.first(at)), b = price(whole.items.subspan(at));
                if (a.bits + b.bits >= least) continue;
                least = a.bits + b.bits;
                one = std::move(a);
                two = std::move(b);
            }
            if (least < whole.bits) {
                cut(std::move(one), out);
                cut(std::move(two), out);
                return;
            }
        }
        out.push_back(std::move(whole));
    }

    void stored(const uint8_t* data, size_t size, bool last) {
        do {
            const size_t n = std::min<size_t>(size, 65535);
            size -= n;
            writer_.put(last && !size, 3);
            writer_.align();
            writer_.put(uint32_t(n) | uint32_t(~n & 0xFFFF) << 16, 32);
            writer_.out().insert(writer_.out().end(), data, data + n);
            data += n;
        } while (size);
    }

    void put(const Block& b, bool last) {
        writer_.put(uint32_t(last) | (b.kind == Kind::Fixed ? 1 : 2) << 1, 3);
        const bool fixed = b.kind == Kind::Fixed;
        const std::span<const uint8_t> literalLengths = fixed ? std::span<const uint8_t>(kFixedLiterals) : b.codes.literals;
        const std::span<const uint8_t> distanceLengths = fixed ? std::span<const uint8_t>(kFixedDistances) : b.codes.distances;
        if (!fixed) {
            const Codes& c = b.codes;
            writer_.put(c.literalCount - 257, 5);
            writer_.put(c.distanceCount - 1, 5);
            writer_.put(c.lengthCount - 4, 4);
            for (uint32_t k = 0; k < c.lengthCount; ++k) writer_.put(c.lengths[kLengthOrder[k]], 3);
            std::array<uint16_t, 19> bits;
            prefixCodes(c.lengths, bits.data());
            for (const Codes::Symbol& s : c.symbols) {
                writer_.put(bits[s.symbol], c.lengths[s.symbol]);
                writer_.put(s.extra, Codes::extraBits(s.symbol));
            }
        }
        std::array<uint16_t, kLiteralSymbols> literals;
        std::array<uint16_t, kDistanceSymbols> distances;
        prefixCodes(literalLengths, literals.data());
        prefixCodes(distanceLengths, distances.data());
        for (const Item& i : b.items) {
            if (!i.length) {
                writer_.put(literals[i.distance], literalLengths[i.distance]);
                continue;
            }
            const uint32_t l = lengthCode(i.length), d = distanceCode(i.distance), s = kEnd + 1 + l;
            writer_.put(literals[s] | uint32_t(i.length - kLengths[l].base) << literalLengths[s], literalLengths[s] + kLengths[l].bits);
            writer_.put(distances[d] | uint32_t(i.distance - kDistances[d].base) << distanceLengths[d],
                        distanceLengths[d] + kDistances[d].bits);
        }
        writer_.put(literals[kEnd], literalLengths[kEnd]);
    }

    Level level_;
    DeflateStrategy strategy_;
    uint32_t window_;
    size_t mostItems_;
    bool over_ = false, flushed_ = false;
    InputWindow input_;
    MatchFinder finder_;
    TreeFinder tree_;              // at the level with passes
    std::vector<uint32_t> first_;  // found_[first_[k], first_[k + 1]) are at from_ + k
    std::vector<Match> found_;
    uint32_t from_ = 0;
    Pending pending_;
    BitWriter writer_{pending_.bytes};
};

}  // namespace

std::unique_ptr<Stream> makeRawDeflate(const EncoderOptions& options, uint32_t windowBits) {
    return std::make_unique<Encoder>(options, windowBits);
}

}  // namespace brokit::compress
