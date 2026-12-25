#include "compress/brotli_metablock.h"

#include <algorithm>
#include <cmath>
#include <cstring>

namespace brokit::compress::brotli {

namespace {

// ---- prefix codes ---------------------------------------------------------------

struct Code {
    std::vector<uint8_t> length;
    std::vector<uint16_t> bits;
    void put(BitWriter& w, uint32_t symbol) const { w.put(bits[symbol], length[symbol]); }
};

// One to 256, in 1 to 11 bits.
void putSmall(BitWriter& w, uint32_t n) {
    if (n == 1) return w.put(0, 1);
    const uint32_t bits = log2Floor(n - 1);
    w.put(1, 1);
    w.put(bits, 3);
    w.put(n - 1 - (1u << bits), bits);
}

// The code lengths as symbols, with their runs; a symbol's extra bits go beside it.
struct LengthSymbol {
    uint8_t symbol, extra;
};
std::vector<LengthSymbol> lengthSymbols(std::span<const uint8_t> lengths) {
    std::vector<LengthSymbol> out;
    size_t n = lengths.size();
    while (n && !lengths[n - 1]) --n;
    // A run is a number in base 8 (zeros) or 4, its highest digit first.
    const auto run = [&out](uint8_t symbol, uint32_t bits, size_t count) {
        const size_t from = out.size();
        count -= 3;
        for (;;) {
            out.push_back({symbol, uint8_t(count & ((1u << bits) - 1))});
            count >>= bits;
            if (!count) break;
            --count;
        }
        std::reverse(out.begin() + ptrdiff_t(from), out.end());
    };
    uint8_t previous = 8;
    for (size_t k = 0; k < n;) {
        const uint8_t l = lengths[k];
        size_t same = 1;
        while (k + same < n && lengths[k + same] == l) ++same;
        k += same;
        if (l && l != previous) {
            out.push_back({l, 0});
            previous = l;
            --same;
        }
        if (same < 3) {
            for (; same; --same) out.push_back({l, 0});
        } else {
            l ? run(16, 2, same) : run(17, 3, same);
        }
    }
    return out;
}

// About what a code of these lengths and all that is coded with it come to.
double wholeBits(std::span<const uint32_t> counts, std::span<const uint8_t> lengths) {
    double bits = 0;
    for (size_t s = 0; s < counts.size(); ++s) bits += double(counts[s]) * lengths[s];
    std::array<uint32_t, 18> own{};
    for (const LengthSymbol& s : lengthSymbols(lengths)) {
        ++own[s.symbol];
        if (s.symbol >= 16) bits += s.symbol == 16 ? 2 : 3;
    }
    return bits + entropyBits(own);
}

// Makes the code of these counts and writes it; `smooth` tries one whose
// lengths are more alike.
Code putCode(BitWriter& w, std::span<const uint32_t> counts, bool smooth = false) {
    const uint32_t alphabet = uint32_t(counts.size());
    Code c;
    c.length.assign(alphabet, 0);
    c.bits.assign(alphabet, 0);
    prefixLengths(counts, 15, c.length.data());
    uint32_t used[4] = {}, n = 0;
    for (uint32_t s = 0; s < alphabet; ++s) {
        if (!c.length[s]) continue;
        if (n < 4) used[n] = s;
        ++n;
    }
    if (n <= 4) {
        const uint32_t wide = uint32_t(std::bit_width(alphabet - 1));
        n = std::max(n, 1u);
        std::sort(used, used + n, [&](uint32_t a, uint32_t b) {
            return c.length[a] != c.length[b] ? c.length[a] < c.length[b] : a < b;
        });
        w.put(1, 2);
        w.put(n - 1, 2);
        for (uint32_t k = 0; k < n; ++k) w.put(used[k], wide);
        if (n == 4) w.put(c.length[used[0]] == 1, 1);
        if (n == 1) c.length[used[0]] = 0;
        prefixCodes(c.length, c.bits.data());
        return c;
    }
    if (smooth) {
        std::vector<uint32_t> even(counts.begin(), counts.end());
        smoothForRuns(even);
        std::vector<uint8_t> length(alphabet);
        prefixLengths(even, 15, length.data());
        if (wholeBits(counts, length) < wholeBits(counts, c.length)) c.length.swap(length);
    }
    prefixCodes(c.length, c.bits.data());

    const std::vector<LengthSymbol> symbols = lengthSymbols(c.length);
    std::array<uint32_t, 18> own{};
    for (const LengthSymbol& s : symbols) ++own[s.symbol];
    std::array<uint8_t, 18> length{};
    std::array<uint16_t, 18> bits{};
    prefixLengths(own, 5, length.data());
    const size_t kinds = size_t(18 - std::count(own.begin(), own.end(), 0u));
    size_t last = 18, first = 0;
    if (kinds > 1) while (!length[kCodeLengthOrder[last - 1]]) --last;
    if (!length[kCodeLengthOrder[0]] && !length[kCodeLengthOrder[1]]) first = length[kCodeLengthOrder[2]] ? 2 : 3;
    w.put(uint32_t(first), 2);
    static constexpr uint8_t kValue[6] = {0, 7, 3, 2, 1, 15}, kBits[6] = {2, 4, 3, 2, 2, 4};
    for (size_t k = first; k < last; ++k) {
        const uint8_t l = length[kCodeLengthOrder[k]];
        w.put(kValue[l], kBits[l]);
    }
    if (kinds == 1) length.fill(0);
    prefixCodes(length, bits.data());
    for (const LengthSymbol& s : symbols) {
        w.put(bits[s.symbol], length[s.symbol]);
        if (s.symbol >= 16) w.put(s.extra, s.symbol == 16 ? 2 : 3);
    }
    return c;
}

std::vector<Code> putTrees(BitWriter& w, std::span<const uint32_t> counts, size_t alphabet, bool smooth) {
    std::vector<Code> codes;
    for (size_t at = 0; at < counts.size(); at += alphabet) codes.push_back(putCode(w, counts.subspan(at, alphabet), smooth));
    return codes;
}

// ---- block types ------------------------------------------------------------------

uint32_t blockLengthCode(uint32_t n) {
    uint32_t c = uint32_t(kBlockLengths.size()) - 1;
    while (kBlockLengths[c].base > n) --c;
    return c;
}

// Writes the switches between the blocks of one kind as its symbols go by.
class Blocks {
public:
    explicit Blocks(const Split& s) : split_(s) {
        uint32_t now = 0, before = 1;
        for (size_t k = 0; k < split_.type.size(); ++k) {
            const uint32_t t = split_.type[k];
            code_.push_back(uint16_t(t == now + 1 ? 1 : t == before ? 0 : t + 2));
            if (k) {
                before = now;
                now = t;
            }
        }
        left_ = split_.length[0];
    }
    void header(BitWriter& w) {
        putSmall(w, split_.types);
        if (split_.types < 2) return;
        std::vector<uint32_t> types(split_.types + 2), lengths(kBlockLengths.size());
        for (size_t k = 0; k < code_.size(); ++k) {
            if (k) ++types[code_[k]];
            ++lengths[blockLengthCode(split_.length[k])];
        }
        types_ = putCode(w, types);
        lengths_ = putCode(w, lengths);
        putLength(w, split_.length[0]);
    }
    /// Before each symbol: the type of the block it is in.
    uint32_t next(BitWriter& w) {
        if (!left_) {
            ++at_;
            types_.put(w, code_[at_]);
            left_ = split_.length[at_];
            putLength(w, left_);
        }
        --left_;
        return split_.type[at_];
    }

private:
    void putLength(BitWriter& w, uint32_t n) {
        const uint32_t c = blockLengthCode(n);
        lengths_.put(w, c);
        w.put(n - kBlockLengths[c].base, kBlockLengths[c].bits);
    }
    const Split& split_;
    std::vector<uint16_t> code_;
    Code types_, lengths_;
    size_t at_ = 0;
    uint32_t left_ = 0;
};

// ---- context maps -----------------------------------------------------------------

void putContextMap(BitWriter& w, const Contexts& c) {
    putSmall(w, c.trees);
    if (c.trees < 2) return;
    // Each by how long ago it was last used.
    std::vector<uint32_t> front(c.trees), ago;
    for (uint32_t k = 0; k < c.trees; ++k) front[k] = k;
    for (uint32_t t : c.map) {
        const auto at = std::find(front.begin(), front.end(), t);
        ago.push_back(uint32_t(at - front.begin()));
        std::rotate(front.begin(), at, at + 1);
    }
    uint32_t longest = 0;
    for (size_t k = 0, run = 0; k < ago.size(); ++k) {
        run = ago[k] ? 0 : run + 1;
        longest = std::max(longest, uint32_t(run));
    }
    const uint32_t runs = longest > 1 ? std::min(log2Floor(longest), 6u) : 0;
    struct Symbol {
        uint32_t symbol, bits, extra;
    };
    std::vector<Symbol> symbols;
    std::vector<uint32_t> counts(c.trees + runs);
    for (size_t k = 0; k < ago.size();) {
        if (ago[k]) {
            symbols.push_back({ago[k++] + runs, 0, 0});
            continue;
        }
        size_t run = 0;
        while (k < ago.size() && !ago[k]) ++run, ++k;
        while (run) {
            const uint32_t s = std::min(log2Floor(uint32_t(run)), runs);
            const uint32_t n = uint32_t(std::min<size_t>(run, (size_t{2} << s) - 1));
            symbols.push_back({s, s, n - (1u << s)});
            run -= n;
        }
    }
    for (const Symbol& s : symbols) ++counts[s.symbol];
    w.put(runs > 0, 1);
    if (runs) w.put(runs - 1, 4);
    const Code code = putCode(w, counts);
    for (const Symbol& s : symbols) {
        code.put(w, s.symbol);
        w.put(s.extra, s.bits);
    }
    w.put(1, 1);
}

void putLength(BitWriter& w, size_t size, bool plain) {
    const uint32_t v = uint32_t(size - 1);
    const uint32_t nibbles = std::max<uint32_t>(4, (uint32_t(std::bit_width(v)) + 3) / 4);
    w.put(0, 1);
    w.put(nibbles - 4, 2);
    w.put(v, nibbles * 4);
    w.put(plain, 1);
}

uint32_t symbolOf(const Command& c) {
    return commandSymbol(insertCode(c.insert), c.copy ? copyCode(c.length) : 0, !c.copy || c.code == 0);
}

// The parameters with which these commands' distances take the fewest bits.
DistanceParams bestDistances(std::span<const Command> commands) {
    std::vector<uint32_t> codes;
    for (const Command& c : commands) if (c.copy && symbolOf(c) >= 128) codes.push_back(c.code);
    DistanceParams best;
    double least = 1e300;
    std::vector<uint32_t> counts;
    for (uint32_t postfix = 0; postfix < 4; ++postfix) {
        for (uint32_t direct = 0; direct < 16; ++direct) {
            const DistanceParams p{postfix, direct << postfix};
            counts.assign(p.symbols(), 0);
            double bits = 0;
            for (uint32_t code : codes) {
                const DistanceSymbol d = distanceSymbol(code, p);
                ++counts[d.symbol];
                bits += d.bits;
            }
            // (Each symbol in use has to be described, too.)
            bits += entropyBits(counts) + 5.0 * double(p.symbols() - size_t(std::count(counts.begin(), counts.end(), 0u)));
            if (bits < least) {
                least = bits;
                best = p;
            }
        }
    }
    return best;
}

// What each symbol of a histogram costs; one that was not seen, a little more
// than the rarest that was.
void spread(std::span<const uint32_t> counts, float* bits) {
    uint32_t total = 0, kinds = 0;
    for (uint32_t c : counts) {
        total += c;
        kinds += c != 0;
    }
    const float all = std::log2(float(std::max(total, 2u)));
    for (size_t k = 0; k < counts.size(); ++k) {
        bits[k] = !counts[k] ? all + 2 : kinds == 1 ? 0.0f : std::max(all - std::log2(float(counts[k])), 1.0f);
    }
}

// The type of the block the next symbol of a kind is in.
class TypeNow {
public:
    explicit TypeNow(const Split& s) : split_(s), left_(s.length[0]) {}
    uint8_t type() {
        while (!left_ && at_ + 1 < split_.type.size()) left_ = split_.length[++at_];
        return split_.type[at_];
    }
    void next() {
        type();
        if (left_) --left_;
    }

private:
    const Split& split_;
    size_t at_ = 0;
    uint32_t left_;
};

}  // namespace

void writePlainBlock(BitWriter& w, const uint8_t* data, size_t size) {
    putLength(w, size, true);
    w.align();
    w.out().insert(w.out().end(), data, data + size);
}

MetaBlock::MetaBlock(const uint8_t* data, size_t from, size_t size, std::vector<Command> commands,
                     const MetaBlockOptions& o)
    : data_(data), from_(from), size_(size), thorough_(o.thorough), commands_(std::move(commands)),
      distances_(o.thorough ? bestDistances(commands_) : o.distances) {
    const uint32_t alphabet = distances_.symbols();
    literals_.reserve(size / 2);
    symbols_.reserve(commands_.size());
    size_t at = from;
    for (const Command& c : commands_) {
        for (uint32_t k = 0; k < c.insert; ++k, ++at) {
            literals_.push_back(data[at]);
            p1_.push_back(at > 0 ? data[at - 1] : uint8_t(0));
            p2_.push_back(at > 1 ? data[at - 2] : uint8_t(0));
        }
        const uint32_t symbol = symbolOf(c);
        symbols_.push_back(uint16_t(symbol));
        if (c.copy && symbol >= 128) {
            places_.push_back(uint16_t(distanceSymbol(c.code, distances_).symbol));
            near_.push_back(uint8_t(distanceContext(c.length)));
        }
        at += c.copy;
    }

    if (thorough_) {
        literalSplit_ = split(literals_, {256, 512, 150, o.literalTypes, 28, 6});
        commandSplit_ = split(symbols_, {uint32_t(kCommandSymbols), 512, 250, o.otherTypes, 14, 6});
        distanceSplit_ = split(places_, {alphabet, 256, 100, o.otherTypes, 15, 6});
    } else {
        literalSplit_ = split(literals_, {256, 1024, 400, o.literalTypes, 0, 0});
        commandSplit_ = split(symbols_, {uint32_t(kCommandSymbols), 1024, 500, o.otherTypes, 0, 0});
        distanceSplit_ = split(places_, {alphabet, 512, 150, o.otherTypes, 0, 0});
    }

    // The way of making a context that tells most of the next byte, for each
    // type or for all.
    const size_t types = literalSplit_.types;
    modes_.assign(types, kUtf8);
    if (o.contexts) {
        std::vector<double> least(types, 1e300);
        std::vector<uint32_t> rows;
        for (const ContextMode m : {kUtf8, kSigned, kLsb6, kMsb6}) {
            if (!o.allModes && (m == kLsb6 || m == kMsb6)) continue;
            const size_t groups = thorough_ ? types : 1;
            rows.assign(groups * 64 * 256, 0);
            const auto& t = kContext[m];
            byType(literalSplit_, [&](size_t k, size_t type) {
                ++rows[((thorough_ ? type : 0) * 64 + size_t(t[p1_[k]] | t[256 + p2_[k]])) * 256 + literals_[k]];
            });
            for (size_t g = 0; g < groups; ++g) {
                double bits = 0;
                for (size_t c = 0; c < 64; ++c) bits += entropyBits({rows.data() + (g * 64 + c) * 256, 256});
                if (bits >= least[g]) continue;
                least[g] = bits;
                modes_[g] = m;
            }
        }
        if (!thorough_) std::fill(modes_.begin(), modes_.end(), modes_[0]);
    }

    const size_t most = thorough_ ? 128 : 64;
    std::vector<uint32_t> rows(types * 64 * 256);
    byType(literalSplit_, [&](size_t k, size_t type) {
        ++rows[(type * 64 + literalContext(type, k)) * 256 + literals_[k]];
    });
    literalMap_ = makeContexts(std::move(rows), 256, 64, o.contexts, most);

    rows.assign(size_t{distanceSplit_.types} * 4 * alphabet, 0);
    byType(distanceSplit_, [&](size_t k, size_t type) { ++rows[(type * 4 + near_[k]) * alphabet + places_[k]]; });
    distanceMap_ = makeContexts(std::move(rows), alphabet, 4, o.contexts, most);

    commandCounts_.assign(size_t{commandSplit_.types} * kCommandSymbols, 0);
    byType(commandSplit_, [&](size_t k, size_t type) { ++commandCounts_[type * kCommandSymbols + symbols_[k]]; });
}

void MetaBlock::write(BitWriter& w) const {
    putLength(w, size_, false);
    Blocks literalBlocks(literalSplit_), commandBlocks(commandSplit_), distanceBlocks(distanceSplit_);
    literalBlocks.header(w);
    commandBlocks.header(w);
    distanceBlocks.header(w);
    w.put(distances_.postfix, 2);
    w.put(distances_.direct >> distances_.postfix, 4);
    for (const ContextMode m : modes_) w.put(m, 2);
    putContextMap(w, literalMap_);
    putContextMap(w, distanceMap_);
    const std::vector<Code> literalCodes = putTrees(w, literalMap_.counts, 256, thorough_);
    const std::vector<Code> commandCodes = putTrees(w, commandCounts_, kCommandSymbols, thorough_);
    const std::vector<Code> distanceCodes = putTrees(w, distanceMap_.counts, distances_.symbols(), thorough_);

    size_t literal = 0;
    for (size_t k = 0; k < commands_.size(); ++k) {
        const Command& c = commands_[k];
        commandCodes[commandBlocks.next(w)].put(w, symbols_[k]);
        const Range insert = kInsertLengths[insertCode(c.insert)];
        w.put(c.insert - insert.base, insert.bits);
        if (c.copy) {
            const Range copy = kCopyLengths[copyCode(c.length)];
            w.put(c.length - copy.base, copy.bits);
        }
        for (uint32_t n = c.insert; n; --n, ++literal) {
            const size_t type = literalBlocks.next(w);
            literalCodes[literalMap_.map[type * 64 + literalContext(type, literal)]].put(w, literals_[literal]);
        }
        if (c.copy && symbols_[k] >= 128) {
            const DistanceSymbol d = distanceSymbol(c.code, distances_);
            const size_t type = distanceBlocks.next(w);
            distanceCodes[distanceMap_.map[type * 4 + distanceContext(c.length)]].put(w, d.symbol);
            w.put(d.extra, d.bits);
        }
    }
}

BlockCosts MetaBlock::costs() const {
    const size_t alphabet = distances_.symbols();
    BlockCosts out;
    out.distances = distances_;
    std::vector<float> literal(literalMap_.counts.size()), distance(distanceMap_.counts.size());
    for (size_t at = 0; at < literal.size(); at += 256) spread({literalMap_.counts.data() + at, 256}, literal.data() + at);
    for (size_t at = 0; at < distance.size(); at += alphabet) {
        spread({distanceMap_.counts.data() + at, alphabet}, distance.data() + at);
    }
    out.command.resize(commandCounts_.size());
    for (size_t at = 0; at < out.command.size(); at += kCommandSymbols) {
        spread({commandCounts_.data() + at, kCommandSymbols}, out.command.data() + at);
    }
    for (const uint32_t tree : distanceMap_.map) {
        const auto row = distance.begin() + ptrdiff_t(tree * alphabet);
        out.distance.insert(out.distance.end(), row, row + ptrdiff_t(alphabet));
    }

    TypeNow literalNow(literalSplit_), commandNow(commandSplit_), distanceNow(distanceSplit_);
    out.literal.reserve(size_);
    size_t at = from_;
    for (size_t k = 0; k < commands_.size(); ++k) {
        const Command& c = commands_[k];
        out.commandType.insert(out.commandType.end(), c.insert + c.copy, commandNow.type());
        out.distanceType.insert(out.distanceType.end(), c.insert + c.copy, distanceNow.type());
        for (uint32_t n = 0; n < c.insert + c.copy; ++n, ++at) {
            const size_t type = literalNow.type();
            const auto& t = kContext[modes_[type]];
            const size_t context = size_t(t[at > 0 ? data_[at - 1] : 0] | t[256 + (at > 1 ? data_[at - 2] : 0)]);
            out.literal.push_back(literal[literalMap_.map[type * 64 + context] * 256 + data_[at]]);
            if (n < c.insert) literalNow.next();
        }
        commandNow.next();
        if (c.copy && symbols_[k] >= 128) distanceNow.next();
    }
    return out;
}

}  // namespace brokit::compress::brotli
