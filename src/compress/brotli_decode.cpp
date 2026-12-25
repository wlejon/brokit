// The Brotli decoder (RFC 7932). It is a machine of small steps: each reads at
// most 56 bits and either takes all it needs or takes nothing, so a stream may
// be cut anywhere between two calls.

#include "compress/bit_reader.h"
#include "compress/brotli.h"
#include "compress/brotli_tables.h"
#include "compress/history.h"

#include <algorithm>
#include <array>
#include <cstring>

namespace brokit::compress {

namespace {

using namespace brotli;

// ---- prefix codes ---------------------------------------------------------------

// A code is looked up by its first eight bits, and one longer than that again
// by the rest of it, in a table of the size its fellows need.
struct Entry {
    uint16_t value = 0;
    uint8_t bits = 0;   // over 8: `value` is where the second table is, of bits - 8 bits
};
constexpr uint32_t kRootBits = 8, kRootSize = 1u << kRootBits, kMaxLength = 15;

uint32_t reversed(uint32_t code, uint32_t bits) {
    uint32_t r = 0;
    for (uint32_t k = 0; k < bits; ++k) r |= ((code >> k) & 1) << (bits - 1 - k);
    return r;
}

// Appends the table of the canonical code with these lengths, which fill the
// code space exactly.
void appendCode(std::vector<Entry>& out, std::span<const uint8_t> lengths) {
    const size_t root = out.size();
    out.resize(root + kRootSize);
    std::array<uint32_t, kMaxLength + 1> count{}, next{};
    for (uint8_t l : lengths) ++count[l];
    count[0] = 0;
    for (uint32_t l = 1; l <= kMaxLength; ++l) next[l] = (next[l - 1] + count[l - 1]) << 1;
    std::vector<uint16_t> codes(lengths.size());
    std::array<uint8_t, kRootSize> longest{};
    for (size_t s = 0; s < lengths.size(); ++s) {
        const uint32_t l = lengths[s];
        if (!l) continue;
        const uint32_t r = reversed(next[l]++, l);
        codes[s] = uint16_t(r);
        if (l > kRootBits) longest[r & (kRootSize - 1)] = std::max(longest[r & (kRootSize - 1)], uint8_t(l));
    }
    for (uint32_t r = 0; r < kRootSize; ++r) {
        if (!longest[r]) continue;
        out[root + r] = {uint16_t(out.size() - root), longest[r]};
        out.resize(out.size() + (size_t{1} << (longest[r] - kRootBits)));
    }
    for (size_t s = 0; s < lengths.size(); ++s) {
        const uint32_t l = lengths[s];
        if (!l) continue;
        if (l <= kRootBits) {
            for (uint32_t k = codes[s]; k < kRootSize; k += 1u << l) out[root + k] = {uint16_t(s), uint8_t(l)};
        } else {
            const Entry up = out[root + (codes[s] & (kRootSize - 1))];
            const uint32_t own = l - kRootBits, size = 1u << (up.bits - kRootBits);
            for (uint32_t k = codes[s] >> kRootBits; k < size; k += 1u << own) {
                out[root + up.value + k] = {uint16_t(s), uint8_t(own)};
            }
        }
    }
}

void appendSingle(std::vector<Entry>& out, uint32_t symbol) {
    out.resize(out.size() + kRootSize, Entry{uint16_t(symbol), 0});
}

struct Trees {
    std::vector<Entry> entries;
    std::vector<uint32_t> at;
    const Entry* tree(size_t k) const { return entries.data() + at[k]; }
    void clear() {
        entries.clear();
        at.clear();
    }
};

enum class Step { Go, Input, Output, Done, Bad };

// ---- the decoder ----------------------------------------------------------------

class Decoder final : public Stream {
public:
    explicit Decoder(int maxWindowBits) : maxWindow_(maxWindowBits > 0 ? maxWindowBits : 24) {}

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        bits_.begin(in);
        for (;;) {
            const Step r = state_ == State::Over ? Step::Done : step();
            if (r == Step::Go) continue;
            if (r == Step::Bad) return Status::Error;
            history_.drain(out);
            if (history_.waiting()) {
                bits_.finish(in, r == Step::Input);
                return Status::OutputFull;
            }
            if (r == Step::Output) continue;
            bits_.finish(in, r == Step::Input);
            if (r == Step::Done) return Status::End;
            return op == Op::Finish ? fail("the Brotli data is cut short") : Status::Ok;
        }
    }

private:
    enum class State {
        Window, Header, Skip, Raw,
        BlockTypes, BlockTypeCode, BlockLengthCode, FirstBlock,
        DistanceParams, Modes, MapTrees, MapRuns, MapCode, MapSymbols, MapOrder, TreeCodes,
        Command, CopyLength, Literals, Distance, Copy, Word, BlockEnd, Over
    };
    enum class CodeState { Kind, LengthCodes, Lengths };

    struct Blocks {
        uint32_t types = 1, type = 0, before = 1, left = 0;
        std::vector<Entry> typeCode, lengthCode;
    };

    Step bad(const char* why) {
        fail(std::string("damaged Brotli data: ") + why);
        return Step::Bad;
    }
    Step go(State next) {
        state_ = next;
        return Step::Go;
    }

    bool symbol(const Entry* table, uint32_t& value) {
        Entry e = table[bits_.peek() & (kRootSize - 1)];
        uint32_t n = e.bits;
        if (n > kRootBits) {
            e = table[e.value + ((bits_.peek() >> kRootBits) & ((1u << (n - kRootBits)) - 1))];
            n = kRootBits + e.bits;
        }
        if (n > bits_.count()) return false;
        bits_.drop(n);
        value = e.value;
        return true;
    }

    // One to 256, in 1 to 11 bits.
    static bool small(BitReader& b, uint32_t& value) {
        uint32_t more, n, low;
        if (!b.take(1, more)) return false;
        value = 1;
        if (!more) return true;
        if (!b.take(3, n) || !b.take(n, low)) return false;
        value = (1u << n) + low + 1;
        return true;
    }

    Step step() {
        switch (state_) {
        case State::Window: return window();
        case State::Header: return header();
        case State::Skip: return skip();
        case State::Raw: return raw();
        case State::BlockTypes: return blockTypes();
        case State::BlockTypeCode: return blockTypeCode();
        case State::BlockLengthCode: return blockLengthCode();
        case State::FirstBlock: return firstBlock();
        case State::DistanceParams: return distanceParams();
        case State::Modes: return modes();
        case State::MapTrees: return mapTrees();
        case State::MapRuns: return mapRuns();
        case State::MapCode: return mapCode();
        case State::MapSymbols: return mapSymbols();
        case State::MapOrder: return mapOrder();
        case State::TreeCodes: return treeCodes();
        case State::Command: return command();
        case State::CopyLength: return copyLength();
        case State::Literals: return literals();
        case State::Distance: return distance();
        case State::Copy: return copy();
        case State::Word: return putWord();
        case State::BlockEnd: return blockEnd();
        case State::Over: break;
        }
        return Step::Done;
    }

    Step window() {
        bits_.fill();
        BitReader b = bits_;
        uint32_t v, wide = 16;
        if (!b.take(1, v)) return Step::Input;
        if (v) {
            if (!b.take(3, v)) return Step::Input;
            if (v) {
                wide = 17 + v;
            } else {
                if (!b.take(3, v)) return Step::Input;
                if (v == 1) return bad("a window size that does not exist");
                wide = v ? 8 + v : 17;
            }
        }
        bits_ = b;
        if (int(wide) > maxWindow_) {
            fail("the Brotli data wants a window of " + std::to_string(wide) + " bits, over the limit of " +
                 std::to_string(maxWindow_));
            return Step::Bad;
        }
        reach_ = (size_t{1} << wide) - 16;
        history_.reset(size_t{1} << wide, std::max(size_t{1} << wide, size_t{1} << 16));
        return go(State::Header);
    }

    Step header() {
        bits_.fill();
        BitReader b = bits_;
        uint32_t last, v, nibbles;
        if (!b.take(1, last)) return Step::Input;
        if (last) {
            if (!b.take(1, v)) return Step::Input;
            if (v) {
                bits_ = b;
                last_ = true;
                return go(State::BlockEnd);
            }
        }
        if (!b.take(2, nibbles)) return Step::Input;
        if (nibbles == 3) {
            uint32_t bytes, size = 0;
            if (!b.take(1, v)) return Step::Input;
            if (v) return bad("a reserved bit is set");
            if (!b.take(2, bytes)) return Step::Input;
            for (uint32_t k = 0; k < bytes; ++k) {
                if (!b.take(8, v)) return Step::Input;
                if (k && k + 1 == bytes && !v) return bad("a length has a zero too many");
                size |= v << (8 * k);
            }
            bits_ = b;
            last_ = last != 0;
            left_ = bytes ? size + 1 : 0;
            if (!bits_.align()) return bad("padding that is not zero");
            return go(State::Skip);
        }
        nibbles += 4;
        uint32_t size = 0;
        for (uint32_t k = 0; k < nibbles; ++k) {
            if (!b.take(4, v)) return Step::Input;
            if (k >= 4 && k + 1 == nibbles && !v) return bad("a length has a zero too many");
            size |= v << (4 * k);
        }
        uint32_t plain = 0;
        if (!last && !b.take(1, plain)) return Step::Input;
        bits_ = b;
        last_ = last != 0;
        left_ = size + 1;
        if (plain) {
            if (!bits_.align()) return bad("padding that is not zero");
            return go(State::Raw);
        }
        kind_ = 0;
        return go(State::BlockTypes);
    }

    Step skip() {
        left_ -= uint32_t(bits_.skipBytes(left_));
        return left_ ? Step::Input : go(State::BlockEnd);
    }

    Step raw() {
        while (left_) {
            if (!history_.room(1)) return Step::Output;
            const size_t n = bits_.takeBytes(history_.end(), std::min<size_t>(left_, history_.free()));
            if (!n) return Step::Input;
            history_.advance(n);
            total_ += n;
            left_ -= uint32_t(n);
        }
        return go(State::BlockEnd);
    }

    // ---- a prefix code's own description (3.4, 3.5) ------------------------------

    // Go once the code is read and appended to `out`.
    Step readCode(std::vector<Entry>& out, uint32_t alphabet) {
        for (;;) {
            bits_.fill();
            switch (codeState_) {
            case CodeState::Kind: {
                BitReader b = bits_;
                uint32_t skip;
                if (!b.take(2, skip)) return Step::Input;
                lengths_.fill(0);
                if (skip == 1) return simpleCode(b, out, alphabet);
                bits_ = b;
                index_ = skip;
                space_ = 32;
                used_ = 0;
                codeState_ = CodeState::LengthCodes;
                break;
            }
            case CodeState::LengthCodes: {
                static constexpr uint8_t kBits[16] = {2, 2, 2, 3, 2, 2, 2, 4, 2, 2, 2, 3, 2, 2, 2, 4};
                static constexpr uint8_t kLength[16] = {0, 4, 3, 2, 0, 4, 3, 1, 0, 4, 3, 2, 0, 4, 3, 5};
                while (index_ < 18 && space_ > 0) {
                    bits_.fill();
                    const uint32_t k = bits_.peek() & 15;
                    if (kBits[k] > bits_.count()) return Step::Input;
                    bits_.drop(kBits[k]);
                    const uint8_t l = kLength[k];
                    lengths_[kCodeLengthOrder[index_++]] = l;
                    if (l) {
                        space_ -= 32 >> l;
                        ++used_;
                    }
                }
                if (used_ != 1 && space_ != 0) return bad("a prefix code of code lengths that is not whole");
                lengthCode_.clear();
                const std::span<const uint8_t> own(lengths_.data(), 18);
                if (used_ == 1) {
                    uint32_t only = 0;
                    while (!own[only]) ++only;
                    appendSingle(lengthCode_, only);
                } else {
                    appendCode(lengthCode_, own);
                }
                lengths_.fill(0);
                index_ = 0;
                space_ = 32768;
                previous_ = 8;
                repeat_ = 0;
                repeated_ = 0;
                codeState_ = CodeState::Lengths;
                break;
            }
            case CodeState::Lengths:
                while (index_ < alphabet && space_ > 0) {
                    bits_.fill();
                    const BitReader before = bits_;
                    uint32_t l, extra;
                    if (!symbol(lengthCode_.data(), l)) return Step::Input;
                    if (l < 16) {
                        repeat_ = 0;
                        lengths_[index_++] = uint8_t(l);
                        if (l) {
                            previous_ = l;
                            space_ -= 32768 >> l;
                        }
                        continue;
                    }
                    const uint32_t wide = l == 16 ? 2 : 3, length = l == 16 ? previous_ : 0;
                    if (!bits_.take(wide, extra)) {
                        bits_ = before;
                        return Step::Input;
                    }
                    if (repeated_ != length) {
                        repeat_ = 0;
                        repeated_ = length;
                    }
                    const uint32_t old = repeat_;
                    if (repeat_) repeat_ = (repeat_ - 2) << wide;
                    repeat_ += extra + 3;
                    const uint32_t n = repeat_ - old;
                    if (n > alphabet - index_) return bad("a prefix code of more symbols than there are");
                    for (uint32_t k = 0; k < n; ++k) lengths_[index_++] = uint8_t(length);
                    if (length) space_ -= int32_t(n << (15 - length));
                }
                if (space_ != 0) return bad("a prefix code that is not whole");
                appendCode(out, {lengths_.data(), alphabet});
                codeState_ = CodeState::Kind;
                return Step::Go;
            }
        }
    }

    Step simpleCode(BitReader b, std::vector<Entry>& out, uint32_t alphabet) {
        uint32_t n, wide = 0, shape = 0, s[4] = {};
        if (!b.take(2, n)) return Step::Input;
        ++n;
        while ((alphabet - 1) >> wide) ++wide;
        for (uint32_t k = 0; k < n; ++k) {
            if (!b.take(wide, s[k])) return Step::Input;
            if (s[k] >= alphabet) return bad("a symbol that does not exist");
            for (uint32_t j = 0; j < k; ++j) if (s[j] == s[k]) return bad("a symbol given twice");
        }
        if (n == 4 && !b.take(1, shape)) return Step::Input;
        bits_ = b;
        if (n == 1) {
            appendSingle(out, s[0]);
            return Step::Go;
        }
        static constexpr uint8_t kShapes[4][4] = {{1, 1, 0, 0}, {1, 2, 2, 0}, {2, 2, 2, 2}, {1, 2, 3, 3}};
        for (uint32_t k = 0; k < n; ++k) lengths_[s[k]] = kShapes[n - 2 + shape][k];
        appendCode(out, {lengths_.data(), alphabet});
        return Step::Go;
    }

    // ---- a meta-block's header (9.2) ----------------------------------------------

    Step blockTypes() {
        bits_.fill();
        BitReader b = bits_;
        Blocks& k = blocks_[kind_];
        uint32_t types;
        if (!small(b, types)) return Step::Input;
        bits_ = b;
        k.types = types;
        k.type = 0;
        k.before = 1;
        k.left = UINT32_MAX;   // (a meta-block has at most 2^24 of anything)
        k.typeCode.clear();
        k.lengthCode.clear();
        return types > 1 ? go(State::BlockTypeCode) : nextKind();
    }
    Step nextKind() { return go(++kind_ < 3 ? State::BlockTypes : State::DistanceParams); }

    Step blockTypeCode() {
        const Step r = readCode(blocks_[kind_].typeCode, blocks_[kind_].types + 2);
        return r == Step::Go ? go(State::BlockLengthCode) : r;
    }
    Step blockLengthCode() {
        const Step r = readCode(blocks_[kind_].lengthCode, uint32_t(kBlockLengths.size()));
        return r == Step::Go ? go(State::FirstBlock) : r;
    }
    bool blockLength(Blocks& k) {
        uint32_t s, extra;
        if (!symbol(k.lengthCode.data(), s) || !bits_.take(kBlockLengths[s].bits, extra)) return false;
        k.left = kBlockLengths[s].base + extra;
        return true;
    }
    Step firstBlock() {
        bits_.fill();
        const BitReader before = bits_;
        if (!blockLength(blocks_[kind_])) {
            bits_ = before;
            return Step::Input;
        }
        return nextKind();
    }

    bool switchBlock(Blocks& k) {
        bits_.fill();
        const BitReader before = bits_;
        uint32_t s;
        if (!symbol(k.typeCode.data(), s) || !blockLength(k)) {
            bits_ = before;
            return false;
        }
        uint32_t type = s == 0 ? k.before : s == 1 ? k.type + 1 : s - 2;
        if (type >= k.types) type -= k.types;
        k.before = k.type;
        k.type = type;
        return true;
    }

    Step distanceParams() {
        bits_.fill();
        if (bits_.count() < 6) return Step::Input;
        uint32_t v = 0;
        bits_.take(2, postfix_);
        bits_.take(4, v);
        direct_ = v << postfix_;
        index_ = 0;
        return go(State::Modes);
    }

    Step modes() {
        for (; index_ < blocks_[0].types; ++index_) {
            bits_.fill();
            uint32_t v;
            if (!bits_.take(2, v)) return Step::Input;
            modes_[index_] = uint8_t(v);
        }
        kind_ = 0;
        return go(State::MapTrees);
    }

    // The literals' context map (kind_ 0), then the distances' (1).
    std::vector<uint8_t>& map() { return kind_ ? distanceMap_ : literalMap_; }
    Step mapTrees() {
        bits_.fill();
        BitReader b = bits_;
        uint32_t n;
        if (!small(b, n)) return Step::Input;
        bits_ = b;
        trees_[kind_] = n;
        map().assign(kind_ ? blocks_[2].types * size_t{4} : blocks_[0].types * size_t{64}, 0);
        return n > 1 ? go(State::MapRuns) : nextMap();
    }
    Step nextMap() {
        if (++kind_ < 2) return go(State::MapTrees);
        for (Trees& t : codes_) t.clear();
        kind_ = 0;
        return go(State::TreeCodes);
    }
    Step mapRuns() {
        bits_.fill();
        BitReader b = bits_;
        uint32_t any, v = 0;
        if (!b.take(1, any) || (any && !b.take(4, v))) return Step::Input;
        bits_ = b;
        runs_ = any ? v + 1 : 0;
        mapCode_.clear();
        return go(State::MapCode);
    }
    Step mapCode() {
        const Step r = readCode(mapCode_, trees_[kind_] + runs_);
        if (r != Step::Go) return r;
        index_ = 0;
        return go(State::MapSymbols);
    }
    Step mapSymbols() {
        std::vector<uint8_t>& m = map();
        while (index_ < m.size()) {
            bits_.fill();
            const BitReader before = bits_;
            uint32_t s, extra;
            if (!symbol(mapCode_.data(), s)) return Step::Input;
            if (s > runs_ || s == 0) {
                m[index_++] = uint8_t(s ? s - runs_ : 0);
                continue;
            }
            if (!bits_.take(s, extra)) {
                bits_ = before;
                return Step::Input;
            }
            const uint32_t n = (1u << s) + extra;
            if (n > m.size() - index_) return bad("a context map of more contexts than there are");
            index_ += n;   // (the map is zero to begin with)
        }
        return go(State::MapOrder);
    }
    Step mapOrder() {
        bits_.fill();
        uint32_t moved;
        if (!bits_.take(1, moved)) return Step::Input;
        if (moved) {
            std::array<uint8_t, 256> front;
            for (size_t k = 0; k < front.size(); ++k) front[k] = uint8_t(k);
            for (uint8_t& v : map()) {
                const size_t at = v;
                const uint8_t tree = front[at];
                v = tree;
                if (at) {
                    std::memmove(front.data() + 1, front.data(), at);
                    front[0] = tree;
                }
            }
        }
        return nextMap();
    }

    Step treeCodes() {
        const uint32_t counts[3] = {trees_[0], blocks_[1].types, trees_[1]};
        const uint32_t sizes[3] = {256, uint32_t(kCommandSymbols), 16 + direct_ + (48u << postfix_)};
        for (; kind_ < 3; ++kind_) {
            Trees& t = codes_[kind_];
            while (t.at.size() < counts[kind_]) {
                const uint32_t at = uint32_t(t.entries.size());
                const Step r = readCode(t.entries, sizes[kind_]);
                if (r != Step::Go) return r;
                t.at.push_back(at);
            }
        }
        return go(State::Command);
    }

    // ---- commands (9.3) -------------------------------------------------------------

    Step command() {
        Blocks& k = blocks_[1];
        if (!k.left && !switchBlock(k)) return Step::Input;
        bits_.fill();
        const BitReader before = bits_;
        uint32_t s, extra;
        if (!symbol(codes_[1].tree(k.type), s)) return Step::Input;
        const CommandCell cell = kCommandCells[s >> 6];
        const Range insert = kInsertLengths[cell.insert + ((s >> 3) & 7)];
        if (!bits_.take(insert.bits, extra)) {
            bits_ = before;
            return Step::Input;
        }
        --k.left;
        insert_ = insert.base + extra;
        copyCode_ = cell.copy + (s & 7);
        sameDistance_ = s < 128;
        if (insert_ > left_) return bad("more literals than the block has bytes");
        return go(State::CopyLength);
    }

    Step copyLength() {
        bits_.fill();
        uint32_t extra;
        if (!bits_.take(kCopyLengths[copyCode_].bits, extra)) return Step::Input;
        copy_ = kCopyLengths[copyCode_].base + extra;
        return go(State::Literals);
    }

    Step literals() {
        Blocks& k = blocks_[0];
        while (insert_) {
            if (!k.left && !switchBlock(k)) return Step::Input;
            if (!history_.room(1)) return Step::Output;
            const size_t n = std::min<size_t>({insert_, k.left, history_.free()});
            const uint8_t* contexts = kContext[modes_[k.type]].data();
            const uint8_t* trees = literalMap_.data() + size_t{k.type} * 64;
            uint8_t p1 = history_.back(1), p2 = history_.back(2);
            size_t done = 0;
            for (; done < n; ++done) {
                bits_.fill();
                uint32_t v;
                if (!symbol(codes_[0].tree(trees[contexts[p1] | contexts[256 + p2]]), v)) break;
                history_.put(uint8_t(v));
                p2 = p1;
                p1 = uint8_t(v);
            }
            insert_ -= uint32_t(done);
            left_ -= uint32_t(done);
            total_ += done;
            k.left -= uint32_t(done);
            if (done < n) return Step::Input;
        }
        return go(left_ ? State::Distance : State::BlockEnd);
    }

    Step distance() {
        uint32_t code = 0;
        size_t d = 0;
        if (!sameDistance_) {
            Blocks& k = blocks_[2];
            if (!k.left && !switchBlock(k)) return Step::Input;
            bits_.fill();
            const BitReader before = bits_;
            const uint8_t tree = distanceMap_[size_t{k.type} * 4 + distanceContext(copy_)];
            if (!symbol(codes_[2].tree(tree), code)) return Step::Input;
            if (code >= 16 + direct_) {
                const uint32_t v = code - 16 - direct_, high = v >> postfix_, low = v & ((1u << postfix_) - 1);
                const uint32_t wide = 1 + (high >> 1);
                uint32_t extra;
                if (!bits_.take(wide, extra)) {
                    bits_ = before;
                    return Step::Input;
                }
                const size_t offset = (size_t{2 + (high & 1)} << wide) - 4;
                d = ((offset + extra) << postfix_) + low + direct_ + 1;
            } else if (code >= 16) {
                d = code - 15;
            }
            --k.left;
        }
        if (code < 4) {
            d = ring_[(ringAt_ + 3 - code) & 3];
        } else if (code < 16) {
            static constexpr int8_t kNear[6] = {-1, 1, -2, 2, -3, 3};
            const int64_t near = int64_t(ring_[(ringAt_ + (code < 10 ? 3 : 2)) & 3]) + kNear[(code - 4) % 6];
            if (near <= 0) return bad("a distance of nothing");
            d = size_t(near);
        }
        const size_t reach = size_t(std::min<uint64_t>(reach_, total_));
        if (d > reach) return word(d - reach - 1);
        if (code) {
            ring_[ringAt_ & 3] = uint32_t(d);
            ++ringAt_;
        }
        if (copy_ > left_) return bad("a copy past the end of its block");
        distance_ = d;
        return go(State::Copy);
    }

    // A distance past the window names a word of the static dictionary.
    Step word(size_t address) {
        if (copy_ < kMinWord || copy_ > kMaxWord) return bad("a distance past the window");
        if ((address >> kWordBits[copy_]) >= kTransforms) return bad("a distance past the dictionary");
        if (!dictionary()) {
            fail("the Brotli data uses the static dictionary, which this build does not have");
            return Step::Bad;
        }
        address_ = address;
        return go(State::Word);
    }
    Step putWord() {
        if (!history_.room(kMaxTransformed)) return Step::Output;
        const uint32_t wide = kWordBits[copy_];
        const size_t index = address_ & ((size_t{1} << wide) - 1);
        const size_t n = transformWord(history_.end(), dictionary() + kWordOffsets[copy_] + index * copy_, copy_,
                                       uint32_t(address_ >> wide));
        if (n > left_) return bad("a word past the end of its block");
        history_.advance(n);
        total_ += n;
        left_ -= uint32_t(n);
        return go(left_ ? State::Command : State::BlockEnd);
    }

    Step copy() {
        while (copy_) {
            if (!history_.room(1)) return Step::Output;
            const size_t n = std::min<size_t>(copy_, history_.free());
            history_.copy(distance_, n);
            copy_ -= uint32_t(n);
            left_ -= uint32_t(n);
            total_ += n;
        }
        return go(left_ ? State::Command : State::BlockEnd);
    }

    Step blockEnd() {
        if (!last_) return go(State::Header);
        if (!bits_.align()) return bad("padding that is not zero");
        return go(State::Over);
    }

    int maxWindow_;
    State state_ = State::Window;
    BitReader bits_;
    History history_;
    uint64_t total_ = 0;
    size_t reach_ = 0;
    bool last_ = false;
    uint32_t left_ = 0;   // bytes of the meta-block to come

    CodeState codeState_ = CodeState::Kind;
    std::array<uint8_t, kCommandSymbols> lengths_{};   // (no alphabet is larger)
    std::vector<Entry> lengthCode_, mapCode_;
    uint32_t index_ = 0, used_ = 0, previous_ = 8, repeat_ = 0, repeated_ = 0, runs_ = 0;
    int32_t space_ = 0;

    uint32_t kind_ = 0;
    std::array<Blocks, 3> blocks_;   // literals, commands, distances
    uint32_t postfix_ = 0, direct_ = 0;
    std::array<uint8_t, 256> modes_{};
    std::array<uint32_t, 2> trees_{};
    std::vector<uint8_t> literalMap_, distanceMap_;
    std::array<Trees, 3> codes_;

    uint32_t insert_ = 0, copy_ = 0, copyCode_ = 0;
    bool sameDistance_ = false;
    size_t distance_ = 0, address_ = 0;
    std::array<uint32_t, 4> ring_{16, 15, 11, 4};
    uint32_t ringAt_ = 0;   // the oldest of them, which the next replaces
};

}  // namespace

std::unique_ptr<Stream> makeBrotliDecoder(const DecoderOptions& options) {
    return std::make_unique<Decoder>(options.maxWindowBits);
}

}  // namespace brokit::compress
