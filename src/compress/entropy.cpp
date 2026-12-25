#include "compress/entropy.h"

#include <algorithm>
#include <array>
#include <cmath>
#include <cstring>

namespace brokit::compress {

double nLog2(uint32_t n) {
    static const auto small = [] {
        std::array<float, 4096> t{};
        for (size_t k = 1; k < t.size(); ++k) t[k] = float(double(k) * std::log2(double(k)));
        return t;
    }();
    return n < small.size() ? small[n] : double(n) * std::log2(double(n));
}

double entropyBits(std::span<const uint32_t> counts) {
    uint32_t total = 0;
    double sum = 0;
    for (uint32_t c : counts) {
        if (!c) continue;
        total += c;
        sum += nLog2(c);
    }
    return std::max(0.0, nLog2(total) - sum);
}

namespace {

struct Leaf {
    uint32_t count, symbol;
};

// The optimal lengths of at most `limit`, by package-merge: each level holds
// the leaves and the pairs of the level before it, cheapest first, and a leaf
// is as deep as the number of levels it is taken from.
void packageMerge(std::span<const Leaf> leaves, uint32_t limit, std::vector<uint8_t>& depth) {
    const size_t n = leaves.size();
    std::vector<std::vector<uint8_t>> paired(limit);
    std::vector<uint64_t> before, now;
    for (std::vector<uint8_t>& level : paired) {
        now.clear();
        size_t leaf = 0, pair = 0;
        while (leaf < n || pair + 1 < before.size()) {
            const bool two = pair + 1 < before.size() &&
                             (leaf == n || before[pair] + before[pair + 1] < leaves[leaf].count);
            if (two) {
                now.push_back(before[pair] + before[pair + 1]);
                pair += 2;
            } else {
                now.push_back(leaves[leaf++].count);
            }
            level.push_back(two);
        }
        before.swap(now);
    }
    std::fill(depth.begin(), depth.end(), uint8_t(0));
    size_t taken = 2 * n - 2;
    for (size_t level = limit; level-- > 0 && taken;) {
        const size_t pairs = size_t(std::count(paired[level].begin(), paired[level].begin() + std::ptrdiff_t(taken), 1));
        for (size_t k = 0; k < taken - pairs; ++k) ++depth[k];
        taken = pairs * 2;
    }
}

}  // namespace

void prefixLengths(std::span<const uint32_t> counts, uint32_t limit, uint8_t* lengths) {
    std::memset(lengths, 0, counts.size());
    std::vector<Leaf> leaves;
    for (size_t s = 0; s < counts.size(); ++s) {
        if (counts[s]) leaves.push_back({counts[s], uint32_t(s)});
    }
    const size_t n = leaves.size();
    if (n < 2) {
        if (n) lengths[leaves[0].symbol] = 1;
        return;
    }
    std::sort(leaves.begin(), leaves.end(), [](const Leaf& a, const Leaf& b) {
        return a.count != b.count ? a.count < b.count : a.symbol < b.symbol;
    });

    // Huffman's tree by two queues, the leaves and the nodes made of them,
    // each already in order.
    std::vector<uint64_t> weight(2 * n - 1);
    std::vector<uint32_t> parent(2 * n - 1);
    std::vector<uint8_t> depth(2 * n - 1);
    for (size_t k = 0; k < n; ++k) weight[k] = leaves[k].count;
    size_t leaf = 0, node = n;
    for (size_t made = n; made < 2 * n - 1; ++made) {
        const auto next = [&] {
            if (leaf < n && (node >= made || weight[leaf] <= weight[node])) return leaf++;
            return node++;
        };
        const size_t a = next(), b = next();
        weight[made] = weight[a] + weight[b];
        parent[a] = parent[b] = uint32_t(made);
    }
    uint32_t deepest = 0;
    depth[2 * n - 2] = 0;
    for (size_t k = 2 * n - 2; k-- > 0;) {
        const uint32_t d = depth[parent[k]] + 1u;
        depth[k] = uint8_t(std::min(d, 255u));
        deepest = std::max(deepest, d);
    }
    if (deepest > limit) packageMerge(leaves, limit, depth);
    for (size_t k = 0; k < n; ++k) lengths[leaves[k].symbol] = depth[k];
}

void smoothForRuns(std::span<uint32_t> counts) {
    size_t n = counts.size();
    while (n && !counts[n - 1]) --n;
    if (!n) return;
    // Runs that are long enough as they are stay.
    std::vector<uint8_t> keep(n);
    for (size_t k = 0; k < n;) {
        size_t same = 1;
        while (k + same < n && counts[k + same] == counts[k]) ++same;
        if (same >= (counts[k] ? 7u : 5u)) std::fill_n(keep.begin() + std::ptrdiff_t(k), same, uint8_t(1));
        k += same;
    }
    // Neighbours that are nearly alike become alike.
    size_t from = 0;
    uint64_t sum = 0;
    uint32_t near = counts[0];
    for (size_t k = 0; k <= n; ++k) {
        const uint32_t c = k < n ? counts[k] : 0;
        if (k == n || keep[k] || (c > near ? c - near : near - c) >= 4) {
            const size_t stride = k - from;
            if (sum && stride >= 4) {
                const uint32_t mean = uint32_t(std::max<uint64_t>(1, (sum + stride / 2) / stride));
                for (size_t j = from; j < k; ++j) counts[j] = mean;
            }
            if (k == n) return;
            from = k;
            sum = 0;
            near = k + 3 < n ? uint32_t((uint64_t{c} + counts[k + 1] + counts[k + 2] + counts[k + 3] + 2) / 4) : c;
        }
        sum += c;
    }
}

void prefixCodes(std::span<const uint8_t> lengths, uint16_t* codes) {
    std::array<uint32_t, 17> count{}, next{};
    for (uint8_t l : lengths) ++count[l];
    count[0] = 0;
    for (size_t l = 1; l < next.size(); ++l) next[l] = (next[l - 1] + count[l - 1]) << 1;
    for (size_t s = 0; s < lengths.size(); ++s) {
        const uint32_t l = lengths[s];
        uint32_t code = l ? next[l]++ : 0, r = 0;
        for (uint32_t k = 0; k < l; ++k, code >>= 1) r = r << 1 | (code & 1);
        codes[s] = uint16_t(r);
    }
}

}  // namespace brokit::compress
