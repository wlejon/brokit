#include "compress/brotli_path.h"

#include <algorithm>
#include <limits>

namespace brokit::compress::brotli {

namespace {

// The best way found to have ended a copy here.
struct Node {
    double cost = std::numeric_limits<double>::infinity();
    uint32_t insert = 0, copy = 0, length = 0, code = 0;
    Ring ring;
};

// Where the literals before the next copy may begin. `cost` leaves out the
// literals of the whole block before it, so that two of these compare the same
// at every later place.
struct Start {
    double cost;
    uint32_t at;
};
constexpr size_t kStarts = 5;

uint32_t nearDistance(const Ring& ring, uint32_t code) {
    if (code < 4) return ring.d[code];
    constexpr int kNear[6] = {-1, 1, -2, 2, -3, 3};
    const int64_t d = int64_t(ring.d[code < 10 ? 0 : 1]) + kNear[(code - 4) % 6];
    return d > 0 ? uint32_t(d) : 0;
}

}  // namespace

void Candidates::search(TreeFinder& finder, const uint8_t* data, uint32_t from, uint32_t end, uint32_t reach,
                        uint32_t depth, uint32_t nice, bool withWords) {
    const uint32_t size = end - from;
    first.assign(size_t{size} + 1, 0);
    firstWord.assign(size_t{size} + 1, 0);
    matches.clear();
    words.clear();
    Match last;          // the longest one found where it was last looked
    uint32_t until = 0;  // inside a match that is long enough, its rest stands for all
    for (uint32_t k = 0; k < size; ++k) {
        const uint32_t pos = from + k;
        first[k] = uint32_t(matches.size());
        firstWord[k] = uint32_t(words.size());
        if (k < until) {
            if (until - k >= 4) matches.push_back({until - k, last.distance});
            continue;
        }
        finder.find(data, pos, end, std::min(reach, pos), depth, nice, matches);
        if (matches.size() > first[k] && matches.back().length >= nice) {
            last = matches.back();
            until = k + last.length;
        }
        if (withWords) Words::get().each(data + pos, size - k, [&](const Word& w) { words.push_back(w); });
    }
    first[size] = uint32_t(matches.size());
    firstWord[size] = uint32_t(words.size());
}

std::vector<Command> cheapestPath(const PathTask& t, const Candidates& found, const BlockCosts& costs, Ring& ring) {
    const uint32_t size = t.end - t.from;
    const size_t alphabet = costs.distances.symbols();
    std::vector<double> literals(size_t{size} + 1);   // of all before each place
    for (uint32_t k = 0; k < size; ++k) literals[k + 1] = literals[k] + costs.literal[k];

    std::vector<Node> nodes(size_t{size} + 1);
    nodes[0].cost = 0;
    nodes[0].ring = t.ring;
    std::vector<Start> starts;
    const auto begin = [&](uint32_t k) {
        if (nodes[k].cost == std::numeric_limits<double>::infinity()) return;
        const Start s{nodes[k].cost - literals[k], k};
        if (starts.size() == kStarts && starts.back().cost <= s.cost) return;
        if (starts.size() == kStarts) starts.pop_back();
        starts.insert(std::upper_bound(starts.begin(), starts.end(), s, [](const Start& a, const Start& b) { return a.cost < b.cost; }), s);
    };

    uint32_t quiet = 0;   // before here, inside a long copy, nothing is tried
    for (uint32_t k = 0; k < size; ++k) {
        begin(k);
        if (k < quiet) continue;
        const uint32_t pos = t.from + k, most = size - k, far = std::min(t.reach, pos);
        const float* command = costs.command.data() + costs.commandType[k] * kCommandSymbols;
        const float* distance = costs.distance.data() + costs.distanceType[k] * 4 * alphabet;

        for (size_t j = 0; j < starts.size(); ++j) {
            const uint32_t run = k - starts[j].at, insert = insertCode(run);
            const Ring here = nodes[starts[j].at].ring;
            const double base = starts[j].cost + literals[k] + kInsertLengths[insert].bits;
            const auto reachTo = [&](uint32_t copy, uint32_t length, uint32_t code, const DistanceSymbol& d, uint32_t back) {
                const uint32_t c = copyCode(length), s = commandSymbol(insert, c, code == 0);
                double cost = base + command[s] + kCopyLengths[c].bits;
                if (s >= 128) cost += distance[distanceContext(length) * alphabet + d.symbol] + float(d.bits);
                Node& to = nodes[k + copy];
                if (cost >= to.cost) return;
                to = {cost, run, copy, length, code, here};
                if (back) to.ring.push(back, code);
            };
            // Each length up to the longest, or that alone when it is long.
            const auto lengths = [&](uint32_t shortest, uint32_t longest, uint32_t code, uint32_t back) {
                const DistanceSymbol d = distanceSymbol(code, costs.distances);
                if (longest >= t.nice) {
                    reachTo(longest, longest, code, d, back);
                    quiet = std::max(quiet, k + longest);
                    return;
                }
                for (uint32_t n = shortest; n <= longest; ++n) reachTo(n, n, code, d, back);
            };

            uint32_t longest = 1;
            for (uint32_t c = 0; c < 16; ++c) {
                const uint32_t d = nearDistance(here, c);
                if (d == 0 || d > far || t.data[pos] != t.data[pos - d]) continue;
                const uint32_t n = sameBytes(t.data + pos - d, t.data + pos, most);
                // (Past the first four, only what they did not reach.)
                const uint32_t least = c < 4 ? 2 : longest + 1;
                if (n >= least) lengths(least, n, c, d);
                longest = std::max(longest, n);
            }
            if (j >= 2) continue;
            uint32_t least = 3;
            for (size_t m = found.first[k]; m < found.first[k + 1]; ++m) {
                const Match& match = found.matches[m];
                if (match.distance > far) break;
                lengths(std::min(least, match.length), match.length, here.code(match.distance), match.distance);
                least = match.length + 1;
            }
            for (size_t m = found.firstWord[k]; m < found.firstWord[k + 1]; ++m) {
                const Word& w = found.words[m];
                const uint32_t code = far + 1 + w.address + 15;
                reachTo(w.copy, w.length, code, distanceSymbol(code, costs.distances), 0);
            }
        }
    }
    begin(size);

    // The end: literals after the last copy, or none.
    const float* command = costs.command.data() + costs.commandType[size - 1] * kCommandSymbols;
    double least = std::numeric_limits<double>::infinity();
    uint32_t at = 0;
    for (const Start& s : starts) {
        const uint32_t run = size - s.at, insert = insertCode(run);
        const double cost = s.cost + literals[size] + (run ? command[commandSymbol(insert, 0, true)] + kInsertLengths[insert].bits : 0);
        if (cost < least) {
            least = cost;
            at = s.at;
        }
    }
    ring = nodes[at].ring;
    std::vector<Command> out;
    if (at < size) out.push_back({size - at, 0, 0, 0});
    while (at) {
        const Node& n = nodes[at];
        out.push_back({n.insert, n.copy, n.length, n.code});
        at -= n.copy + n.insert;
    }
    std::reverse(out.begin(), out.end());
    return out;
}

}  // namespace brokit::compress::brotli
