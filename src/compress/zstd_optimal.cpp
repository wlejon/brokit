// The cheapest way through a block of Zstandard, by what its parts cost in
// bits: of every place the best way to have ended a copy there is kept, and the
// next copy may begin after literals from the few of them that lead.

#include "compress/zstd_block.h"

#include <algorithm>
#include <cmath>
#include <limits>

namespace brokit::compress::zstd {

namespace {

constexpr double kNever = std::numeric_limits<double>::infinity();

struct Node {
    double cost = kNever;
    uint32_t literals = 0, match = 0, distance = 0;
    Recent recent{};
};
// `cost` without the literals of the block before it, so that two of these
// compare the same at every later place.
struct Start {
    double cost;
    uint32_t at;
};
constexpr size_t kStarts = 4;

void spread(std::span<const uint32_t> counts, std::span<float> bits, float least, float most) {
    uint32_t total = 0;
    for (uint32_t c : counts) total += c;
    const float all = std::log2(float(std::max(total, 4u)));
    for (size_t k = 0; k < counts.size(); ++k) {
        bits[k] = std::clamp(counts[k] ? all - std::log2(float(counts[k])) : all + 1.5f, least, most);
    }
}

}  // namespace

Prices::Prices(const uint8_t* data, uint32_t size, std::span<const Sequence> sequences, Recent recent) {
    std::array<uint32_t, 256> bytes{};
    std::array<uint32_t, 36> literals{};
    std::array<uint32_t, 53> matches{};
    std::array<uint32_t, kMaxOffsetCode + 1> offsets{};
    const uint8_t* at = data;
    for (const Sequence& s : sequences) {
        for (uint32_t k = 0; k < s.literals; ++k) ++bytes[*at++];
        at += s.match;
        ++literals[literalLengthCode(s.literals)];
        ++matches[matchLengthCode(s.match)];
        ++offsets[log2Floor(offsetValue(recent, s.distance, s.literals == 0))];
    }
    while (at != data + size) ++bytes[*at++];
    spread(bytes, literal, 1, float(kMaxHuffmanBits));
    spread(literals, literalLength, 0.05f, 14);
    spread(matches, matchLength, 0.05f, 14);
    spread(offsets, offset, 0.05f, 14);
}

std::vector<Sequence> cheapestSequences(const Path& p, std::span<const uint32_t> first, std::span<const Match> found,
                                        const Prices& prices) {
    const uint32_t size = p.end - p.from;
    std::vector<double> literals(size_t{size} + 1);
    for (uint32_t k = 0; k < size; ++k) literals[k + 1] = literals[k] + prices.literal[p.data[p.from + k]];
    std::vector<Node> nodes(size_t{size} + 1);
    nodes[0].cost = 0;
    nodes[0].recent = p.recent;
    std::vector<Start> starts;
    const auto begin = [&](uint32_t k) {
        if (nodes[k].cost == kNever) return;
        const Start s{nodes[k].cost - literals[k], k};
        if (starts.size() == kStarts) {
            if (starts.back().cost <= s.cost) return;
            starts.pop_back();
        }
        starts.insert(std::upper_bound(starts.begin(), starts.end(), s, [](const Start& a, const Start& b) { return a.cost < b.cost; }), s);
    };

    uint32_t quiet = 0;   // before here, inside a long copy, nothing is tried
    for (uint32_t k = 0; k < size; ++k) {
        begin(k);
        if (k < quiet) continue;
        const uint32_t pos = p.from + k, most = size - k, far = std::min(p.window, pos);
        for (size_t j = 0; j < starts.size(); ++j) {
            const uint32_t run = k - starts[j].at, l = literalLengthCode(run);
            const Recent here = nodes[starts[j].at].recent;
            const double base = starts[j].cost + literals[k] + prices.literalLength[l] + kLiteralLengths[l].bits;
            const auto copies = [&](uint32_t shortest, uint32_t longest, uint32_t distance) {
                Recent after = here;
                const uint32_t o = log2Floor(offsetValue(after, distance, run == 0));
                const double start = base + prices.offset[o] + o;
                if (longest >= p.nice) {
                    shortest = longest;
                    quiet = std::max(quiet, k + longest);
                }
                for (uint32_t n = shortest; n <= longest; ++n) {
                    const uint32_t m = matchLengthCode(n);
                    const double cost = start + prices.matchLength[m] + kMatchLengths[m].bits;
                    Node& to = nodes[k + n];
                    if (cost < to.cost) to = {cost, run, n, distance, after};
                }
            };
            const Recent near = run ? here : Recent{here[1], here[2], here[0] - 1};
            for (const uint32_t d : near) {
                if (d == 0 || d > far) continue;
                const uint32_t n = sameBytes(p.data + pos - d, p.data + pos, most);
                if (n >= 3) copies(3, n, d);
            }
            if (j >= 2) continue;
            uint32_t least = 3;
            for (size_t m = first[k]; m < first[k + 1]; ++m) {
                copies(std::min(least, found[m].length), found[m].length, found[m].distance);
                least = found[m].length + 1;
            }
        }
    }
    begin(size);

    std::vector<Sequence> out;
    for (uint32_t at = starts.front().at; at;) {
        const Node& n = nodes[at];
        out.push_back({n.literals, n.match, n.distance});
        at -= n.literals + n.match;
    }
    std::reverse(out.begin(), out.end());
    return out;
}

}  // namespace brokit::compress::zstd
