// Training a Zstandard dictionary: the pieces that most of the samples have in
// common, the most useful last (where they are nearest), and entropy tables of
// what the samples come to with them.

#include "compress/xxh64.h"
#include "compress/zstd_block.h"

#include <algorithm>
#include <utility>

namespace brokit::compress {

namespace {

using namespace zstd;
using Sample = std::span<const uint8_t>;

constexpr size_t kPiece = 8;                 // bytes that are counted together
constexpr uint32_t kHashBits = 20;
constexpr size_t kMostHeader = 512;          // an upper limit of the tables' size
constexpr size_t kMostMeasured = 300;        // samples

uint32_t hash(const uint8_t* p) {
    uint64_t v = 0;
    for (size_t k = 0; k < kPiece; ++k) v |= uint64_t(p[k]) << (8 * k);
    return uint32_t((v * 0x9E3779B185EBCA87u) >> (64 - kHashBits));
}

struct Corpus {
    std::vector<uint8_t> bytes;
    std::vector<uint32_t> hashes;    // of the piece at each place; UINT32_MAX where a sample ends
    std::vector<uint32_t> samples;   // that have each hash
};

Corpus gather(std::span<const Sample> samples) {
    Corpus c;
    c.samples.assign(size_t{1} << kHashBits, 0);
    std::vector<uint32_t> last(size_t{1} << kHashBits, UINT32_MAX);
    for (size_t s = 0; s < samples.size(); ++s) {
        const Sample& sample = samples[s];
        c.bytes.insert(c.bytes.end(), sample.begin(), sample.end());
        for (size_t k = 0; k < sample.size(); ++k) {
            if (k + kPiece > sample.size()) {
                c.hashes.push_back(UINT32_MAX);
                continue;
            }
            const uint32_t h = hash(sample.data() + k);
            c.hashes.push_back(h);
            if (last[h] == uint32_t(s)) continue;
            last[h] = uint32_t(s);
            ++c.samples[h];
        }
    }
    return c;
}

// At most `size` bytes made of segments of `length`: the best of each part of
// the corpus in turn, where a piece counts only until it is taken.
std::vector<uint8_t> select(const Corpus& c, size_t size, size_t length) {
    std::vector<uint32_t> worth(c.samples);
    for (uint32_t& w : worth) if (w < 2) w = 0;
    std::vector<uint16_t> inside(worth.size());
    std::vector<uint8_t> out(size);
    size_t left = size;
    const size_t n = c.bytes.size(), parts = std::max<size_t>(1, std::min(size / length, n / (length * 4)));
    const size_t each = (n + parts - 1) / parts;
    size_t fruitless = 0;
    for (size_t part = 0; left >= kPiece && fruitless < parts; part = (part + 1) % parts) {
        const size_t from = part * each, end = std::min(n, from + each);
        uint64_t score = 0, best = 0;
        size_t at = 0;
        const auto counted = [&](size_t k) { return c.hashes[k] != UINT32_MAX; };
        const auto leave = [&](size_t k) {
            if (counted(k) && --inside[c.hashes[k]] == 0) score -= worth[c.hashes[k]];
        };
        size_t first = from;
        for (size_t k = from; k < end; ++k) {
            if (counted(k) && inside[c.hashes[k]]++ == 0) score += worth[c.hashes[k]];
            if (k - first + kPiece > length) leave(first++);
            if (score > best) {
                best = score;
                at = first;
            }
        }
        for (; first < end; ++first) leave(first);
        if (!best) {
            ++fruitless;
            continue;
        }
        fruitless = 0;
        // Without the ends that nothing has in common.
        size_t stop = std::min({at + length, end, n});
        const auto useless = [&](size_t k) { return !counted(k) || !worth[c.hashes[k]]; };
        while (at < stop && useless(at)) ++at;
        size_t tail = stop;
        while (tail > at && useless(tail - 1)) --tail;
        stop = std::min(stop, tail + kPiece - 1);
        for (size_t k = at; k < tail; ++k) if (counted(k)) worth[c.hashes[k]] = 0;
        const size_t take = std::min(stop - at, left);
        left -= take;
        std::copy_n(c.bytes.begin() + std::ptrdiff_t(at), take, out.begin() + std::ptrdiff_t(left));
    }
    out.erase(out.begin(), out.begin() + std::ptrdiff_t(left));
    return out;
}

struct Counts {
    std::array<uint32_t, 256> literals{};
    std::array<uint32_t, 36> literalLengths{};
    std::array<uint32_t, 53> matchLengths{};
    std::array<uint32_t, kMaxOffsetCode + 1> offsets{};

    double bits() const {
        double b = entropyBits(literals) + entropyBits(literalLengths) + entropyBits(matchLengths) + entropyBits(offsets);
        for (size_t k = 0; k < literalLengths.size(); ++k) b += double(literalLengths[k]) * kLiteralLengths[k].bits;
        for (size_t k = 0; k < matchLengths.size(); ++k) b += double(matchLengths[k]) * kMatchLengths[k].bits;
        for (size_t k = 0; k < offsets.size(); ++k) b += double(offsets[k]) * double(k);
        return b;
    }
};

// What the symbols of the samples' first blocks are, each written after `content`.
Counts measure(std::span<const Sample> samples, std::span<const uint8_t> content) {
    Counts c;
    const size_t step = std::max<size_t>(1, samples.size() / kMostMeasured);
    const uint32_t start = uint32_t(content.size());
    uint32_t bits = 10;
    while (bits < 27 && (uint64_t{1} << bits) < content.size() + kMaxBlock) ++bits;
    for (size_t s = 0; s < samples.size(); s += step) {
        const Sample sample = samples[s].first(std::min(samples[s].size(), kMaxBlock));
        std::vector<uint8_t> data(content.begin(), content.end());
        data.insert(data.end(), sample.begin(), sample.end());
        MatchFinder finder;
        finder.setup(bits, 15, 4);
        const uint32_t end = uint32_t(data.size());
        Recent recent{1, 4, 8};
        uint32_t since = start;
        for (uint32_t pos = start; pos < end;) {
            Match best;
            int most = 100;
            const auto consider = [&](uint32_t n, uint32_t d, int cost) {
                if (135 * int(n) - cost > most) {
                    most = 135 * int(n) - cost;
                    best = {n, d};
                }
                return true;
            };
            for (const uint32_t d : recent) {
                if (d && d <= pos) consider(sameBytes(data.data() + pos - d, data.data() + pos, end - pos), d, 200);
            }
            finder.each(data.data(), pos, end, end - pos, pos, 16, 0,
                        [&](uint32_t n, uint32_t d) { return consider(n, d, 30 * int(log2Floor(d) + 1)); });
            if (best.length < 3) {
                ++c.literals[data[pos++]];
                continue;
            }
            const uint32_t run = pos - since;
            ++c.literalLengths[literalLengthCode(run)];
            ++c.matchLengths[matchLengthCode(best.length)];
            ++c.offsets[log2Floor(offsetValue(recent, best.distance, run == 0))];
            pos += best.length;
            since = pos;
        }
    }
    return c;
}

bool putTables(std::vector<uint8_t>& out, Counts c, size_t contentSize) {
    // Every symbol gets a code, since what is to come may have any of them.
    for (uint32_t& n : c.literals) n = n * 4 + 1;
    Huffman h;
    for (int tries = 0; tries < 32; ++tries) {
        h = Huffman::of(c.literals, kMaxHuffmanBits);
        if (!h.description.empty()) break;
        // (Codes too even, or too uneven, to be described.)
        const auto most = std::max_element(c.literals.begin(), c.literals.end());
        if (*std::min_element(h.length.begin(), h.length.end()) == 8) {
            *most += *most / 2 + 256;
        } else {
            for (uint32_t& n : c.literals) n = n / 2 + 1;
        }
    }
    if (h.description.empty()) return false;
    out.insert(out.end(), h.description.begin(), h.description.end());
    // (No distance is longer than the content and a block of what follows it.)
    const uint32_t farthest = log2Floor(uint32_t(contentSize + kMaxBlock) + 3);
    BitWriter w(out);
    for (uint32_t k = 0; k <= farthest; ++k) c.offsets[k] = c.offsets[k] * 4 + 1;
    for (uint32_t& n : c.matchLengths) n = n * 4 + 1;
    for (uint32_t& n : c.literalLengths) n = n * 4 + 1;
    putNorm(w, normalize({c.offsets.data(), farthest + 1}, 8), 8);
    putNorm(w, normalize(c.matchLengths, 9), 9);
    putNorm(w, normalize(c.literalLengths, 9), 9);
    return true;
}

}  // namespace

bool trainZstdDictionary(std::span<const std::span<const uint8_t>> samples, size_t size, std::vector<uint8_t>& dictionary,
                         uint32_t id, std::string* error) {
    const auto refuse = [&](const char* why) {
        if (error) *error = why;
        return false;
    };
    if (size < kMostHeader + 256) return refuse("a Zstandard dictionary takes at least 768 bytes");
    uint64_t total = 0;
    for (const Sample& s : samples) total += s.size();
    if (total >= UINT32_MAX / 2) return refuse("there is too much to train a dictionary with (2 GB is the most)");
    size = std::min<size_t>(size, 64u << 20);

    const Corpus corpus = gather(samples);
    std::vector<uint8_t> content;
    Counts counts;
    double least = 0;
    for (const size_t length : {48, 160, 512, 2048}) {
        std::vector<uint8_t> next = select(corpus, size - kMostHeader, length);
        if (next.size() < 8) continue;
        const Counts now = measure(samples, next);
        const double bits = now.bits();
        if (!content.empty() && bits >= least) continue;
        content = std::move(next);
        counts = now;
        least = bits;
    }
    if (content.empty()) return refuse("the samples have nothing in common");

    if (!id) {
        Xxh64 h;
        h.add(content.data(), content.size());
        id = uint32_t(h.value() % ((1u << 31) - 32768)) + 32768;   // (the numbers below are for registered ones)
    }
    dictionary.clear();
    const auto put = [&](uint32_t v) { for (int k = 0; k < 4; ++k) dictionary.push_back(uint8_t(v >> (8 * k))); };
    put(kDictionaryMagic);
    put(id);
    if (!putTables(dictionary, counts, content.size())) return refuse("the samples' bytes have no code that can be written");
    for (const uint32_t d : {1u, 4u, 8u}) put(d);
    dictionary.insert(dictionary.end(), content.begin(), content.end());
    return true;
}

}  // namespace brokit::compress
