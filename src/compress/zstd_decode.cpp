// The Zstandard decoder (RFC 8878). Headers and compressed blocks (which are
// at most 128 KB) are collected whole before they are read; everything else
// passes straight through.

#include "compress/history.h"
#include "compress/xxh64.h"
#include "compress/zstd.h"
#include "compress/zstd_tables.h"

#include <algorithm>
#include <cstring>

namespace brokit::compress {

namespace {

using namespace zstd;

// Thrown and caught in this file: a block's reader is many small functions deep.
struct Damaged {
    const char* why;
};

uint64_t littleEndian(const uint8_t* p, size_t n) {
    uint64_t v = 0;
    for (size_t k = 0; k < n; ++k) v |= uint64_t(p[k]) << (8 * k);
    return v;
}

struct Bytes {
    const uint8_t *at, *end;
    size_t left() const { return size_t(end - at); }
    const uint8_t* take(size_t n) {
        if (n > left()) throw Damaged{"a part of a block is cut short"};
        const uint8_t* p = at;
        at += n;
        return p;
    }
};

// Bits written forward and read backward, from the last one set.
class BackwardBits {
public:
    explicit BackwardBits(std::span<const uint8_t> bytes) : bytes_(bytes) {
        if (bytes.empty() || !bytes.back()) throw Damaged{"a stream of bits has no end mark"};
        left_ = int64_t(bytes.size() * 8) - std::countl_zero(bytes.back()) - 1;
    }
    /// The next `n` (at most 32) bits; past the end, zeros.
    uint32_t peek(uint32_t n) const {
        if (int64_t(n) <= left_) return uint32_t(load(uint64_t(left_) - n) & ((uint64_t{1} << n) - 1));
        if (left_ <= 0) return 0;
        return uint32_t((load(0) & ((uint64_t{1} << left_) - 1)) << (n - uint32_t(left_)));
    }
    void drop(uint32_t n) { left_ -= n; }
    uint32_t take(uint32_t n) {
        const uint32_t v = peek(n);
        left_ -= n;
        return v;
    }
    int64_t left() const { return left_; }   // below zero once more was taken than there was

private:
    // At least 57 bits from bit `from` on.
    uint64_t load(uint64_t from) const {
        const size_t byte = size_t(from >> 3);
        uint64_t v = 0;
        if (std::endian::native == std::endian::little && byte + 8 <= bytes_.size()) {
            std::memcpy(&v, bytes_.data() + byte, 8);
        } else {
            v = littleEndian(bytes_.data() + byte, std::min<size_t>(8, bytes_.size() - byte));
        }
        return v >> (from & 7);
    }
    std::span<const uint8_t> bytes_;
    int64_t left_ = 0;
};

// ---- FSE ----------------------------------------------------------------------------

struct FseTable {
    struct State {
        uint16_t base = 0;
        uint8_t symbol = 0, bits = 0;
    };
    std::array<State, 1 << kMaxLiteralLengthLog> states;
    uint32_t log = 0;
    bool known = false;

    void build(std::span<const int16_t> norm, uint32_t accuracy) {
        log = accuracy;
        known = true;
        std::array<uint8_t, 1 << kMaxLiteralLengthLog> symbolOf{};
        spreadStates(norm, log, symbolOf.data());
        std::array<uint16_t, 256> next{};
        for (size_t s = 0; s < norm.size(); ++s) next[s] = uint16_t(norm[s] < 0 ? 1 : norm[s]);
        for (uint32_t k = 0; k < 1u << log; ++k) {
            const uint32_t n = next[symbolOf[k]]++;
            const uint32_t bits = log + 1 - uint32_t(std::bit_width(n));
            states[k] = {uint16_t((n << bits) - (1u << log)), symbolOf[k], uint8_t(bits)};
        }
    }
    void single(uint8_t symbol) {
        log = 0;
        known = true;
        states[0] = {0, symbol, 0};
    }
};

// A distribution (4.1.1) of at most `symbols` symbols, and its table.
void readFse(Bytes& in, FseTable& table, size_t symbols, uint32_t mostLog, ZstdDictionary::Shares* keep = nullptr) {
    // Read as one number of bits after another, at most 16 each.
    size_t bit = 0;
    const size_t bits = in.left() * 8;
    const auto peek = [&](uint32_t n) {
        const size_t byte = bit >> 3;
        const uint64_t v = byte < in.left() ? littleEndian(in.at + byte, std::min<size_t>(4, in.left() - byte)) : 0;
        return uint32_t(v >> (bit & 7)) & ((1u << n) - 1);
    };
    const uint32_t log = peek(4) + 5;
    bit += 4;
    if (log > mostLog) throw Damaged{"an entropy table is finer than allowed"};
    std::array<int16_t, 256> norm{};
    int left = 1 << log;
    size_t s = 0;
    while (left > 0 && s < symbols) {
        const uint32_t n = uint32_t(std::bit_width(uint32_t(left + 1)));
        const uint32_t low = (1u << (n - 1)) - 1, spare = (1u << n) - 1 - uint32_t(left + 1);
        uint32_t v = peek(n);
        if ((v & low) < spare) {
            v &= low;
            bit += n - 1;
        } else {
            if (v > low) v -= spare;
            bit += n;
        }
        const int p = int(v) - 1;
        left -= p < 0 ? 1 : p;
        norm[s++] = int16_t(p);
        if (p == 0) {
            for (uint32_t more = 3; more == 3;) {
                more = peek(2);
                bit += 2;
                s += more;
                if (bit > bits || s > symbols) throw Damaged{"an entropy table has too many symbols"};
            }
        }
    }
    if (left != 0 || bit > bits) throw Damaged{"an entropy table is not whole"};
    in.take((bit + 7) / 8);
    table.build({norm.data(), s}, log);
    if (keep) *keep = {{norm.begin(), norm.begin() + std::ptrdiff_t(s)}, log};
}

// ---- Huffman ------------------------------------------------------------------------

struct HuffmanTable {
    struct Entry {
        uint8_t symbol = 0, bits = 0;
    };
    std::array<Entry, 1 << kMaxHuffmanBits> entries;
    uint32_t log = 0;   // 0 until there is one

    void read(Bytes& in) {
        std::array<uint8_t, 256> weights{};
        size_t n = 0;
        const uint32_t head = *in.take(1);
        if (head >= 128) {
            n = head - 127;
            const uint8_t* p = in.take((n + 1) / 2);
            for (size_t k = 0; k < n; ++k) weights[k] = k & 1 ? p[k / 2] & 15 : p[k / 2] >> 4;
        } else {
            const uint8_t* p = in.take(head);
            Bytes own{p, p + head};
            FseTable t;
            readFse(own, t, 16, 6);
            BackwardBits b({own.at, own.left()});
            uint32_t one = b.take(t.log), two = b.take(t.log);
            for (;;) {
                // (Two states take turns; the one whose turn does not come
                // for want of bits still stands for a last weight.)
                if (n >= 254) throw Damaged{"a Huffman table has too many symbols"};
                const FseTable::State now = t.states[one];
                weights[n++] = now.symbol;
                if (b.left() < now.bits) {
                    weights[n++] = t.states[two].symbol;
                    break;
                }
                one = two;
                two = now.base + b.take(now.bits);
            }
        }
        uint32_t sum = 0;
        for (size_t k = 0; k < n; ++k) {
            if (weights[k] > kMaxHuffmanBits) throw Damaged{"a Huffman code is too long"};
            if (weights[k]) sum += 1u << (weights[k] - 1);
        }
        const uint32_t bits = uint32_t(std::bit_width(sum));
        if (!sum || bits > kMaxHuffmanBits) throw Damaged{"a Huffman code is too long"};
        const uint32_t rest = (1u << bits) - sum;
        if (!std::has_single_bit(rest)) throw Damaged{"a Huffman table is not whole"};
        weights[n++] = uint8_t(std::bit_width(rest));

        log = bits;
        size_t at = 0;
        for (uint32_t w = 1; w <= bits; ++w) {
            for (size_t s = 0; s < n; ++s) {
                if (weights[s] != w) continue;
                std::fill_n(entries.begin() + std::ptrdiff_t(at), size_t{1} << (w - 1),
                            Entry{uint8_t(s), uint8_t(bits + 1 - w)});
                at += size_t{1} << (w - 1);
            }
        }
    }

    void decode(std::span<const uint8_t> in, uint8_t* out, size_t n) const {
        BackwardBits b(in);
        for (size_t k = 0; k < n; ++k) {
            const Entry e = entries[b.peek(log)];
            b.drop(e.bits);
            out[k] = e.symbol;
        }
        if (b.left() != 0) throw Damaged{"a stream of literals does not end where it should"};
    }
};

struct Entropy {
    HuffmanTable literals;
    FseTable literalLengths, offsets, matchLengths;
    std::array<uint32_t, 3> recent{1, 4, 8};
};

ZstdDictionary readDictionary(std::span<const uint8_t> bytes, Entropy& start) {
    ZstdDictionary d;
    Bytes in{bytes.data(), bytes.data() + bytes.size()};
    if (bytes.size() >= 8 && littleEndian(bytes.data(), 4) == kDictionaryMagic) {
        in.take(4);
        d.id = uint32_t(littleEndian(in.take(4), 4));
        start.literals.read(in);
        for (size_t k = 0; k < size_t{1} << start.literals.log; ++k) {
            d.literalBits[start.literals.entries[k].symbol] = start.literals.entries[k].bits;
        }
        readFse(in, start.offsets, kMaxOffsetCode + 1, kMaxOffsetLog, &d.offsets);
        readFse(in, start.matchLengths, 53, kMaxMatchLengthLog, &d.matchLengths);
        readFse(in, start.literalLengths, 36, kMaxLiteralLengthLog, &d.literalLengths);
        d.entropy = true;
        const uint8_t* recent = in.take(12);
        for (size_t k = 0; k < 3; ++k) {
            d.recent[k] = uint32_t(littleEndian(recent + 4 * k, 4));
            if (!d.recent[k] || d.recent[k] > in.left()) throw Damaged{"a distance past its content"};
        }
        start.recent = d.recent;
    }
    d.content = {in.at, in.left()};
    return d;
}

// ---- the decoder --------------------------------------------------------------------

class Decoder final : public Stream {
public:
    explicit Decoder(const DecoderOptions& o)
        : maxWindow_(uint64_t{1} << (o.maxWindowBits > 0 ? std::min(o.maxWindowBits, 31) : 27)),
          joined_(o.concatenated) {
        try {
            const ZstdDictionary d = readDictionary(o.dictionary, start_);
            dictionaryId_ = d.id;
            content_.assign(d.content.begin(), d.content.end());
        } catch (const Damaged& d) {
            fail(std::string("the Zstandard dictionary is damaged: ") + d.why);
        }
    }

    Status run(std::span<const uint8_t>& in, std::span<uint8_t>& out, Op op) override {
        if (!error_.empty()) return Status::Error;
        for (;;) {
            Step s;
            try {
                s = step(in);
            } catch (const Damaged& d) {
                return fail(std::string("damaged Zstandard data: ") + d.why);
            }
            if (s == Step::Go) continue;
            if (s == Step::Bad) return Status::Error;
            history_.drain(out);
            if (history_.waiting()) return Status::OutputFull;
            if (s == Step::Output) continue;
            if (s == Step::Done) return Status::End;
            if (op != Op::Finish) return Status::Ok;
            if (state_ == State::Magic && hold_.empty() && frames_) return Status::End;
            return fail("the Zstandard data is cut short");
        }
    }

private:
    enum class State { Magic, SkipSize, Skip, Descriptor, Header, Block, Raw, Repeat, Compressed, FrameEnd, Checksum, Over };
    enum class Step { Go, Input, Output, Done, Bad };

    Step go(State next) {
        state_ = next;
        return Step::Go;
    }

    // The next `n` bytes in one piece, once they are all there.
    const uint8_t* gather(std::span<const uint8_t>& in, size_t n) {
        if (hold_.empty() && in.size() >= n) {
            const uint8_t* p = in.data();
            in = in.subspan(n);
            return p;
        }
        const size_t more = std::min(in.size(), n - hold_.size());
        hold_.insert(hold_.end(), in.begin(), in.begin() + std::ptrdiff_t(more));
        in = in.subspan(more);
        if (hold_.size() < n) return nullptr;
        whole_.swap(hold_);
        hold_.clear();
        return whole_.data();
    }

    Step step(std::span<const uint8_t>& in) {
        switch (state_) {
        case State::Magic: {
            const uint8_t* p = gather(in, 4);
            if (!p) return Step::Input;
            const uint32_t magic = uint32_t(littleEndian(p, 4));
            if ((magic & ~15u) == kSkippableMagic) return go(State::SkipSize);
            if (magic == kMagic) return go(State::Descriptor);
            fail(frames_ ? "there is something else after the Zstandard data" : "this is not Zstandard data");
            return Step::Bad;
        }
        case State::SkipSize: {
            const uint8_t* p = gather(in, 4);
            if (!p) return Step::Input;
            left_ = size_t(littleEndian(p, 4));
            return go(State::Skip);
        }
        case State::Skip: {
            const size_t n = std::min(in.size(), left_);
            in = in.subspan(n);
            left_ -= n;
            if (left_) return Step::Input;
            ++frames_;
            return go(State::Magic);
        }
        case State::Descriptor: {
            const uint8_t* p = gather(in, 1);
            if (!p) return Step::Input;
            descriptor_ = *p;
            if (descriptor_ & 8) throw Damaged{"a reserved bit is set"};
            return go(State::Header);
        }
        case State::Header: return header(in);
        case State::Block: {
            const uint8_t* p = gather(in, 3);
            if (!p) return Step::Input;
            const uint32_t v = uint32_t(littleEndian(p, 3));
            last_ = v & 1;
            left_ = v >> 3;
            if (left_ > maxBlock_) throw Damaged{"a block is larger than allowed"};
            switch ((v >> 1) & 3) {
            case 0: return go(State::Raw);
            case 1: return go(State::Repeat);
            case 2: return go(State::Compressed);
            default: throw Damaged{"a block of a kind that does not exist"};
            }
        }
        case State::Raw:
            while (left_) {
                if (!history_.room(1)) return Step::Output;
                const size_t n = std::min({left_, in.size(), history_.free()});
                if (!n) return Step::Input;
                history_.append(in.data(), n);
                in = in.subspan(n);
                left_ -= n;
                made(n);
            }
            return blockEnd();
        case State::Repeat: {
            if (!history_.room(maxBlock_)) return Step::Output;
            const uint8_t* p = gather(in, 1);
            if (!p) return Step::Input;
            std::memset(history_.end(), *p, left_);
            history_.advance(left_);
            made(left_);
            return blockEnd();
        }
        case State::Compressed: {
            if (!history_.room(maxBlock_)) return Step::Output;
            const uint8_t* p = gather(in, left_);
            if (!p) return Step::Input;
            const size_t before = history_.size();
            block({p, p + left_});
            made(history_.size() - before);
            return blockEnd();
        }
        case State::FrameEnd:
            if (contentSize_ != UINT64_MAX && total_ != contentSize_) {
                throw Damaged{"the content is not as long as it says"};
            }
            return go(descriptor_ & 4 ? State::Checksum : State::Over);
        case State::Checksum: {
            const uint8_t* p = gather(in, 4);
            if (!p) return Step::Input;
            if (uint32_t(littleEndian(p, 4)) != uint32_t(hash_.value())) {
                throw Damaged{"the checksum does not match"};
            }
            return go(State::Over);
        }
        case State::Over:
            if (!joined_) return Step::Done;
            // (The next frame starts a history of its own.)
            if (history_.waiting()) return Step::Output;
            ++frames_;
            return go(State::Magic);
        }
        return Step::Done;
    }

    Step blockEnd() { return go(last_ ? State::FrameEnd : State::Block); }

    // The last `n` bytes of the history are new.
    void made(size_t n) {
        total_ += n;
        if (total_ > contentSize_) throw Damaged{"the content is longer than it says"};
        if (descriptor_ & 4) hash_.add(history_.end() - n, n);
    }

    Step header(std::span<const uint8_t>& in) {
        const bool single = descriptor_ & 32;
        const uint32_t idBytes = "\0\1\2\4"[descriptor_ & 3], sizeFlag = descriptor_ >> 6;
        const uint32_t sizeBytes = sizeFlag ? 1u << sizeFlag : single ? 1 : 0;
        const uint8_t* p = gather(in, (single ? 0 : 1) + idBytes + sizeBytes);
        if (!p) return Step::Input;
        uint64_t window = 0;
        if (!single) {
            window = uint64_t{1} << (10 + (*p >> 3));
            window += window / 8 * (*p & 7);
            ++p;
        }
        const uint32_t id = uint32_t(littleEndian(p, idBytes));
        p += idBytes;
        contentSize_ = sizeBytes ? littleEndian(p, sizeBytes) + (sizeBytes == 2 ? 256 : 0) : UINT64_MAX;
        if (single) window = contentSize_;
        if (window > maxWindow_) {
            fail("the Zstandard data wants a window of " + std::to_string(window) + " bytes, over the limit of " +
                 std::to_string(maxWindow_));
            return Step::Bad;
        }
        if (id && id != dictionaryId_) {
            fail("the Zstandard data was made with dictionary " + std::to_string(id));
            return Step::Bad;
        }
        maxBlock_ = std::min<size_t>(size_t(window), kMaxBlock);
        history_.reset(std::max<size_t>(size_t(window), 1024) + content_.size(),
                       std::max<size_t>(size_t(window), 2 * kMaxBlock));
        history_.preset(content_.data(), content_.size());
        now_ = start_;
        total_ = 0;
        hash_.reset();
        return go(State::Block);
    }

    // ---- a compressed block (3.1.1.3) --------------------------------------------------

    void block(Bytes in) {
        literalSection(in);
        const uint32_t head = *in.take(1);
        size_t count = head;
        if (head == 255) {
            count = size_t(littleEndian(in.take(2), 2)) + 0x7F00;
        } else if (head >= 128) {
            count = ((head - 128) << 8) + *in.take(1);
        }
        size_t literal = 0, made = 0;
        if (count) {
            const uint32_t modes = *in.take(1);
            if (modes & 3) throw Damaged{"a reserved bit is set"};
            table(in, modes >> 6, now_.literalLengths, kLiteralLengthNorm, 6, 36, kMaxLiteralLengthLog);
            table(in, (modes >> 4) & 3, now_.offsets, kOffsetNorm, 5, kMaxOffsetCode + 1, kMaxOffsetLog);
            table(in, (modes >> 2) & 3, now_.matchLengths, kMatchLengthNorm, 6, 53, kMaxMatchLengthLog);
            const FseTable &lt = now_.literalLengths, &ot = now_.offsets, &mt = now_.matchLengths;
            BackwardBits b({in.at, in.left()});
            uint32_t l = b.take(lt.log), o = b.take(ot.log), m = b.take(mt.log);
            for (size_t k = 0; k < count; ++k) {
                const FseTable::State ls = lt.states[l], os = ot.states[o], ms = mt.states[m];
                const uint32_t offset = (1u << os.symbol) + b.take(os.symbol);
                const size_t match = kMatchLengths[ms.symbol].base + b.take(kMatchLengths[ms.symbol].bits);
                const size_t literals = kLiteralLengths[ls.symbol].base + b.take(kLiteralLengths[ls.symbol].bits);
                if (k + 1 < count) {
                    l = ls.base + b.take(ls.bits);
                    m = ms.base + b.take(ms.bits);
                    o = os.base + b.take(os.bits);
                }
                if (b.left() < 0) throw Damaged{"the sequences are cut short"};
                const size_t distance = distanceOf(offset, literals == 0);
                if (literals > literalCount_ - literal) throw Damaged{"more literals than there are"};
                made += literals + match;
                if (made > maxBlock_) throw Damaged{"a block is larger than allowed"};
                history_.append(literals_.data() + literal, literals);
                literal += literals;
                if (distance > history_.size()) throw Damaged{"a distance past the window"};
                history_.copy(distance, match);
            }
            if (b.left() != 0) throw Damaged{"the sequences do not end where they should"};
        } else if (in.left()) {
            throw Damaged{"there is something after a block's literals"};
        }
        const size_t rest = literalCount_ - literal;
        if (made + rest > maxBlock_) throw Damaged{"a block is larger than allowed"};
        history_.append(literals_.data() + literal, rest);
    }

    size_t distanceOf(uint32_t offset, bool noLiterals) {
        std::array<uint32_t, 3>& r = now_.recent;
        if (offset > 3) {
            r = {offset - 3, r[0], r[1]};
            return r[0];
        }
        const uint32_t which = offset - 1 + noLiterals;
        if (which == 0) return r[0];
        const uint32_t d = which == 3 ? r[0] - 1 : r[which];
        if (!d) throw Damaged{"a distance of nothing"};
        if (which != 1) r[2] = r[1];
        r[1] = r[0];
        r[0] = d;
        return d;
    }

    static void table(Bytes& in, uint32_t mode, FseTable& t, std::span<const int16_t> norm, uint32_t log,
                      size_t symbols, uint32_t mostLog) {
        if (mode == 0) {
            t.build(norm, log);
        } else if (mode == 1) {
            const uint8_t s = *in.take(1);
            if (s >= symbols) throw Damaged{"a symbol that does not exist"};
            t.single(s);
        } else if (mode == 2) {
            readFse(in, t, symbols, mostLog);
        } else if (!t.known) {
            throw Damaged{"an entropy table is used before there is one"};
        }
    }

    void literalSection(Bytes& in) {
        const uint8_t* p = in.at;
        const uint32_t head = *in.take(1), kind = head & 3, format = (head >> 2) & 3;
        if (kind < 2) {
            const size_t bytes = format == 1 ? 2 : format == 3 ? 3 : 1;
            in.take(bytes - 1);
            literalCount_ = size_t(littleEndian(p, bytes) >> (format & 1 ? 4 : 3));
            sized();
            if (kind == 0) {
                if (literalCount_) std::memcpy(literals_.data(), in.take(literalCount_), literalCount_);
            } else {
                std::fill_n(literals_.begin(), literalCount_, *in.take(1));
            }
            return;
        }
        const size_t bytes = format < 2 ? 3 : format + 2;
        const uint32_t wide = format < 2 ? 10 : format == 2 ? 14 : 18;
        in.take(bytes - 1);
        const uint64_t v = littleEndian(p, bytes) >> 4;
        literalCount_ = size_t(v & ((1u << wide) - 1));
        const size_t packed = size_t((v >> wide) & ((1u << wide) - 1));
        sized();
        const uint8_t* q = in.take(packed);
        Bytes own{q, q + packed};
        if (kind == 2) {
            now_.literals.read(own);
        } else if (!now_.literals.log) {
            throw Damaged{"a Huffman table is used before there is one"};
        }
        if (format == 0) {
            now_.literals.decode({own.at, own.left()}, literals_.data(), literalCount_);
            return;
        }
        const uint8_t* jump = own.take(6);
        const size_t each = (literalCount_ + 3) / 4;
        if (each * 3 > literalCount_) throw Damaged{"four streams of too few literals"};
        for (size_t k = 0; k < 4; ++k) {
            const size_t size = k < 3 ? size_t(littleEndian(jump + 2 * k, 2)) : own.left();
            const uint8_t* s = own.take(size);
            now_.literals.decode({s, size}, literals_.data() + k * each, k < 3 ? each : literalCount_ - 3 * each);
        }
    }
    void sized() {
        if (literalCount_ > maxBlock_) throw Damaged{"a block is larger than allowed"};
        if (literals_.size() < literalCount_) literals_.resize(literalCount_);
    }

    uint64_t maxWindow_;
    bool joined_;
    State state_ = State::Magic;
    std::vector<uint8_t> hold_, whole_;
    uint32_t frames_ = 0;
    uint8_t descriptor_ = 0;
    bool last_ = false;
    size_t left_ = 0, maxBlock_ = 0;
    uint64_t contentSize_ = UINT64_MAX, total_ = 0;
    History history_;
    Xxh64 hash_;

    Entropy start_, now_;   // as a frame begins, and as they are
    std::vector<uint8_t> literals_;
    size_t literalCount_ = 0;

    std::vector<uint8_t> content_;
    uint32_t dictionaryId_ = 0;
};

}  // namespace

bool readZstdDictionary(std::span<const uint8_t> bytes, ZstdDictionary& to) {
    try {
        Entropy start;
        to = readDictionary(bytes, start);
        return true;
    } catch (const Damaged&) {
        return false;
    }
}

std::unique_ptr<Stream> makeZstdDecoder(const DecoderOptions& options) { return std::make_unique<Decoder>(options); }

}  // namespace brokit::compress
