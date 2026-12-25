#include "compress/zstd_block.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <utility>

namespace brokit::compress::zstd {

namespace {

void putBytes(std::vector<uint8_t>& out, uint64_t v, size_t n) {
    for (size_t k = 0; k < n; ++k) out.push_back(uint8_t(v >> (8 * k)));
}

uint32_t accuracyFor(size_t total, size_t kinds, uint32_t most) {
    const uint32_t wanted = uint32_t(std::bit_width(total)) > 2 ? uint32_t(std::bit_width(total)) - 2 : 0;
    return std::min(most, std::max({5u, wanted, uint32_t(std::bit_width(kinds))}));
}

constexpr double kNever = 1e30;

// What these symbols take in this code; kNever when it has not got all of them.
double bitsIn(const FseCode& code, std::span<const uint32_t> counts) {
    if (!code.known) return kNever;
    double bits = code.log;
    for (size_t s = 0; s < counts.size(); ++s) {
        if (!counts[s]) continue;
        if (!code.log) {
            if (s != code.single) return kNever;
            continue;
        }
        const uint32_t n = code.share(s);
        if (!n) return kNever;
        bits += counts[s] * (code.log - std::log2(double(n)));
    }
    return bits;
}

// One of a block's three tables: how it was written (2 bits), and the code,
// which was that of the block before.
uint32_t putTable(std::vector<uint8_t>& out, std::span<const uint8_t> symbols, std::span<const int16_t> usual,
                  uint32_t usualLog, uint32_t mostLog, size_t alphabet, FseCode& code) {
    std::vector<uint32_t> counts(alphabet);
    for (uint8_t s : symbols) ++counts[s];
    const size_t kinds = alphabet - size_t(std::count(counts.begin(), counts.end(), 0u));
    const double again = bitsIn(code, counts);
    FseCode fixed;
    fixed.build(usual, usualLog);
    const double predefined = bitsIn(fixed, counts);

    if (kinds == 1) {
        if (again <= 8 && again <= predefined) return 3;
        if (predefined <= 8) {
            code = std::move(fixed);
            return 0;
        }
        out.push_back(symbols[0]);
        code.only(symbols[0]);
        return 1;
    }
    const uint32_t log = accuracyFor(symbols.size(), kinds, mostLog);
    FseCode own;
    own.build(normalize(counts, log), log);
    std::vector<uint8_t> description;
    BitWriter w(description);
    putNorm(w, own.norm, log);
    const double made = bitsIn(own, counts) + 8.0 * double(description.size());
    if (again <= made && again <= predefined) return 3;
    if (predefined <= made) {
        code = std::move(fixed);
        return 0;
    }
    code = std::move(own);
    out.insert(out.end(), description.begin(), description.end());
    return 2;
}

// ---- literals ------------------------------------------------------------------------

uint64_t bitsIn(const Huffman& h, std::span<const uint32_t> counts) {
    if (!h.known) return UINT64_MAX;
    uint64_t bits = 0;
    for (size_t s = 0; s < 256; ++s) {
        if (counts[s] && !h.length[s]) return UINT64_MAX;
        bits += uint64_t{counts[s]} * h.length[s];
    }
    return bits;
}

void putHuffman(std::vector<uint8_t>& out, const Huffman& h, std::span<const uint8_t> bytes) {
    BitWriter w(out);
    for (size_t k = bytes.size(); k-- > 0;) w.put(h.code[bytes[k]], h.length[bytes[k]]);
    w.put(1, 1);
    w.align();
}

void putLiterals(std::vector<uint8_t>& out, std::span<const uint8_t> literals, Huffman& before) {
    const size_t n = literals.size();
    const auto plainHeader = [&](uint32_t kind) {
        if (n < 32) {
            putBytes(out, kind | n << 3, 1);
        } else if (n < 4096) {
            putBytes(out, kind | 1 << 2 | n << 4, 2);
        } else {
            putBytes(out, kind | 3 << 2 | n << 4, 3);
        }
    };
    std::array<uint32_t, 256> counts{};
    for (uint8_t b : literals) ++counts[b];
    if (n > 3 && counts[literals[0]] == n) {
        plainHeader(1);
        out.push_back(literals[0]);
        return;
    }
    const uint64_t again = n >= 8 ? bitsIn(before, counts) : UINT64_MAX;
    Huffman own;
    uint64_t made = UINT64_MAX;
    if (n >= 32 && entropyBits(counts) / 8 < double(n) * 0.98) {
        for (uint32_t limit = kMaxHuffmanBits; limit >= 9; --limit) {
            Huffman h = Huffman::of(counts, limit);
            if (h.description.empty()) continue;
            const uint64_t bits = bitsIn(h, counts) + 8 * h.description.size();
            if (bits >= made) continue;
            made = bits;
            own = std::move(h);
        }
    }
    const bool reuse = again != UINT64_MAX && again <= made;
    if (reuse || made != UINT64_MAX) {
        const Huffman& h = reuse ? before : own;
        std::vector<uint8_t> body;
        if (!reuse) body = h.description;
        const bool single = n < 256;
        if (single) {
            putHuffman(body, h, literals);
        } else {
            const size_t jump = body.size(), each = (n + 3) / 4;
            body.resize(jump + 6);
            for (size_t k = 0; k < 4; ++k) {
                const size_t from = body.size();
                putHuffman(body, h, literals.subspan(k * each, k < 3 ? each : n - 3 * each));
                const size_t size = body.size() - from;
                if (k < 3) {
                    body[jump + 2 * k] = uint8_t(size);
                    body[jump + 2 * k + 1] = uint8_t(size >> 8);
                }
            }
        }
        const size_t headers = n < 1024 ? 3 : n < 16384 ? 4 : 5, plain = n < 32 ? 1 : n < 4096 ? 2 : 3;
        if (body.size() + headers < n + plain) {
            const uint64_t size = body.size(), kind = reuse ? 3 : 2;
            if (n < 1024) {
                putBytes(out, kind | (single ? 0 : 1) << 2 | uint64_t{n} << 4 | size << 14, 3);
            } else if (n < 16384) {
                putBytes(out, kind | 2 << 2 | uint64_t{n} << 4 | size << 18, 4);
            } else {
                putBytes(out, kind | 3 << 2 | uint64_t{n} << 4 | size << 22, 5);
            }
            out.insert(out.end(), body.begin(), body.end());
            if (!reuse) before = std::move(own);
            return;
        }
    }
    plainHeader(0);
    out.insert(out.end(), literals.begin(), literals.end());
}

void putSequences(std::vector<uint8_t>& out, std::span<const Sequence> sequences, Carried& c) {
    const size_t n = sequences.size();
    if (n < 128) {
        out.push_back(uint8_t(n));
    } else if (n < 0x7F00) {
        out.push_back(uint8_t((n >> 8) + 128));
        out.push_back(uint8_t(n));
    } else {
        out.push_back(255);
        putBytes(out, n - 0x7F00, 2);
    }
    if (!n) return;
    std::vector<uint8_t> l(n), o(n), m(n);
    std::vector<uint32_t> offsets(n);
    for (size_t k = 0; k < n; ++k) {
        offsets[k] = offsetValue(c.recent, sequences[k].distance, sequences[k].literals == 0);
        l[k] = uint8_t(literalLengthCode(sequences[k].literals));
        o[k] = uint8_t(log2Floor(offsets[k]));
        m[k] = uint8_t(matchLengthCode(sequences[k].match));
    }
    const size_t modes = out.size();
    out.push_back(0);
    FseCode &lc = c.literalLengths, &oc = c.offsets, &mc = c.matchLengths;
    uint32_t mode = putTable(out, l, kLiteralLengthNorm, 6, kMaxLiteralLengthLog, 36, lc) << 6;
    mode |= putTable(out, o, kOffsetNorm, 5, kMaxOffsetLog, kMaxOffsetCode + 1, oc) << 4;
    mode |= putTable(out, m, kMatchLengthNorm, 6, kMaxMatchLengthLog, 53, mc) << 2;
    out[modes] = uint8_t(mode);

    BitWriter w(out);
    const auto extras = [&](size_t k) {
        const Sequence& s = sequences[k];
        w.put(s.literals - kLiteralLengths[l[k]].base, kLiteralLengths[l[k]].bits);
        w.put(s.match - kMatchLengths[m[k]].base, kMatchLengths[m[k]].bits);
        w.put(offsets[k] - (1u << o[k]), o[k]);
    };
    uint32_t ls = lc.begin(l[n - 1]), os = oc.begin(o[n - 1]), ms = mc.begin(m[n - 1]);
    extras(n - 1);
    for (size_t k = n - 1; k-- > 0;) {
        os = oc.step(w, os, o[k]);
        ms = mc.step(w, ms, m[k]);
        ls = lc.step(w, ls, l[k]);
        extras(k);
    }
    mc.end(w, ms);
    oc.end(w, os);
    lc.end(w, ls);
    w.put(1, 1);
    w.align();
}

}  // namespace

uint32_t offsetValue(Recent& r, uint32_t d, bool noLiterals) {
    uint32_t which = 3;
    if (d == r[0] && !noLiterals) return 1;
    if (d == r[1]) {
        which = 1;
    } else if (d == r[2]) {
        which = 2;
    } else if (noLiterals && d == r[0] - 1) {
        r = {d, r[0], r[1]};
        return 3;
    }
    if (which != 1) r[2] = r[1];
    r[1] = r[0];
    r[0] = d;
    return which == 3 ? d + 3 : which + 1 - noLiterals;
}

// ---- FSE ----------------------------------------------------------------------------

void FseCode::build(std::span<const int16_t> n, uint32_t accuracy) {
    known = true;
    log = accuracy;
    norm.assign(n.begin(), n.end());
    std::vector<uint8_t> symbolOf(size_t{1} << log);
    spreadStates(norm, log, symbolOf.data());
    first.assign(norm.size() + 1, 0);
    for (size_t s = 0; s < norm.size(); ++s) first[s + 1] = uint16_t(first[s] + share(s));
    std::vector<uint16_t> next(first);
    states.resize(symbolOf.size());
    for (size_t k = 0; k < symbolOf.size(); ++k) states[next[symbolOf[k]]++] = uint16_t(k);
}

void FseCode::only(uint32_t symbol) {
    known = true;
    log = 0;
    single = symbol;
    norm.clear();
}

std::vector<int16_t> normalize(std::span<const uint32_t> counts, uint32_t log) {
    uint64_t total = 0;
    for (uint32_t c : counts) total += c;
    std::vector<int16_t> norm(counts.size());
    const int size = 1 << log;
    int sum = 0;
    for (size_t s = 0; s < counts.size(); ++s) {
        if (!counts[s]) continue;
        norm[s] = int16_t(std::max<uint64_t>(1, uint64_t{counts[s]} * uint64_t(size) / total));
        sum += norm[s];
    }
    // One state after another to (or from) where it changes most (least).
    while (sum != size) {
        const int by = sum < size ? 1 : -1;
        size_t best = counts.size();
        double worth = -std::numeric_limits<double>::infinity();
        for (size_t s = 0; s < counts.size(); ++s) {
            if (!counts[s] || norm[s] + by < 1) continue;
            const double w = counts[s] * std::log2(double(norm[s] + by) / norm[s]);
            if (w > worth) {
                worth = w;
                best = s;
            }
        }
        norm[best] = int16_t(norm[best] + by);
        sum += by;
    }
    while (!norm.back()) norm.pop_back();
    return norm;
}

void putNorm(BitWriter& w, std::span<const int16_t> norm, uint32_t log) {
    w.put(log - 5, 4);
    int left = 1 << log;
    for (size_t s = 0; left > 0; ++s) {
        const uint32_t bits = uint32_t(std::bit_width(uint32_t(left + 1)));
        const uint32_t low = (1u << (bits - 1)) - 1, spare = (1u << bits) - 1 - uint32_t(left + 1);
        const uint32_t v = uint32_t(norm[s] + 1);
        if (v < spare) {
            w.put(v, bits - 1);
        } else {
            w.put(v > low ? v + spare : v, bits);
        }
        left -= norm[s] < 0 ? 1 : norm[s];
        if (norm[s]) continue;
        uint32_t more = 0;
        while (!norm[s + 1]) ++s, ++more;
        for (; more >= 3; more -= 3) w.put(3, 2);
        w.put(more, 2);
    }
    w.align();
}

// ---- Huffman ------------------------------------------------------------------------

void Huffman::assign() {
    known = true;
    const uint32_t longest = *std::max_element(length.begin(), length.end());
    // The longest codes are the lowest, symbols of one length in order.
    uint32_t at = 0;
    for (uint32_t l = longest; l; --l) {
        for (size_t s = 0; s < 256; ++s) {
            if (length[s] != l) continue;
            code[s] = uint16_t(at >> (longest - l));
            at += 1u << (longest - l);
        }
    }
}

Huffman Huffman::of(std::span<const uint32_t> counts, uint32_t limit) {
    Huffman h;
    prefixLengths(counts, limit, h.length.data());
    h.assign();
    uint32_t longest = 0;
    size_t last = 0;
    for (size_t s = 0; s < 256; ++s) {
        longest = std::max<uint32_t>(longest, h.length[s]);
        if (h.length[s]) last = s;
    }
    // Weights of all but the last symbol, which follows from the others.
    std::vector<uint8_t> weights(last);
    std::array<uint32_t, kMaxHuffmanBits + 2> weightCounts{};
    for (size_t s = 0; s < last; ++s) {
        weights[s] = uint8_t(h.length[s] ? longest + 1 - h.length[s] : 0);
        ++weightCounts[weights[s]];
    }
    const size_t kinds = weightCounts.size() - size_t(std::count(weightCounts.begin(), weightCounts.end(), 0u));
    if (last > 2 && kinds > 1) {
        const uint32_t log = accuracyFor(last, kinds, 6);
        FseCode fse;
        fse.build(normalize(weightCounts, log), log);
        std::vector<uint8_t> out{0};
        BitWriter w(out);
        putNorm(w, fse.norm, log);
        // Two states take turns, from the last weight back to the first.
        uint32_t state[2];
        state[(last - 1) & 1] = fse.begin(weights[last - 1]);
        state[(last - 2) & 1] = fse.begin(weights[last - 2]);
        for (size_t k = last - 2; k-- > 0;) state[k & 1] = fse.step(w, state[k & 1], weights[k]);
        fse.end(w, state[1]);
        fse.end(w, state[0]);
        w.put(1, 1);
        w.align();
        if (out.size() <= 128) {
            out[0] = uint8_t(out.size() - 1);
            h.description = std::move(out);
        }
    }
    if (last <= 128 && (h.description.empty() || 1 + (last + 1) / 2 < h.description.size())) {
        h.description.assign(1 + (last + 1) / 2, 0);
        h.description[0] = uint8_t(127 + last);
        for (size_t s = 0; s < last; ++s) h.description[1 + s / 2] |= uint8_t(s & 1 ? weights[s] : weights[s] << 4);
    }
    return h;
}

Carried::Carried(const ZstdDictionary& d) : recent(d.recent) {
    if (!d.entropy) return;
    literals.length = d.literalBits;
    literals.assign();
    literalLengths.build(d.literalLengths.norm, d.literalLengths.log);
    offsets.build(d.offsets.norm, d.offsets.log);
    matchLengths.build(d.matchLengths.norm, d.matchLengths.log);
}

// ---- blocks ---------------------------------------------------------------------------

void putBlock(std::vector<uint8_t>& out, const uint8_t* data, uint32_t size, std::span<const Sequence> sequences,
              bool last, Carried& carried) {
    const auto header = [&](uint32_t kind, size_t n) { putBytes(out, uint64_t(last) | kind << 1 | uint64_t{n} << 3, 3); };
    if (size > 3 && sameBytes(data, data + 1, size - 1) == size - 1) {
        header(1, size);
        out.push_back(data[0]);
        return;
    }
    std::vector<uint8_t> literals, body;
    const uint8_t* at = data;
    for (const Sequence& s : sequences) {
        literals.insert(literals.end(), at, at + s.literals);
        at += s.literals + s.match;
    }
    literals.insert(literals.end(), at, data + size);
    Carried after = carried;
    putLiterals(body, literals, after.literals);
    putSequences(body, sequences, after);
    if (body.size() < size) {
        carried = std::move(after);
        header(2, body.size());
        out.insert(out.end(), body.begin(), body.end());
    } else {
        header(0, size);
        out.insert(out.end(), data, data + size);
    }
}

void putBlocks(std::vector<uint8_t>& out, const uint8_t* data, uint32_t size, std::span<const Sequence> sequences,
               bool last, Carried& carried) {
    if (size < 8192 || sequences.size() < 64) return putBlock(out, data, size, sequences, last, carried);
    std::vector<uint8_t> whole, halves;
    Carried one = carried, two = carried;
    putBlock(whole, data, size, sequences, last, one);
    const auto first = sequences.first(sequences.size() / 2), second = sequences.subspan(first.size());
    uint32_t half = 0;
    for (const Sequence& s : first) half += s.literals + s.match;
    putBlock(halves, data, half, first, false, two);
    putBlock(halves, data + half, size - half, second, last, two);
    if (halves.size() < whole.size()) {
        putBlocks(out, data, half, first, false, carried);
        putBlocks(out, data + half, size - half, second, last, carried);
    } else {
        out.insert(out.end(), whole.begin(), whole.end());
        carried = std::move(one);
    }
}

}  // namespace brokit::compress::zstd
