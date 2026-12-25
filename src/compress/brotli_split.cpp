#include "compress/brotli_split.h"

#include "compress/entropy.h"

#include <algorithm>
#include <cmath>
#include <limits>
#include <utility>

namespace brokit::compress::brotli {

namespace {

constexpr uint32_t kMostTypes = 32;   // one bit each in a uint32_t

// What a prefix code of these counts and the symbols in it come to.
double describe(size_t used) { return used <= 4 ? 4.0 + 8.0 * double(used) : 40.0 + 3.5 * double(used); }
double codeBits(std::span<const uint32_t> counts) {
    const size_t used = counts.size() - size_t(std::count(counts.begin(), counts.end(), 0u));
    return used ? entropyBits(counts) + describe(used) : 0;
}

// Joins the histograms (rows of `alphabet`) that are cheaper as one, until none
// are and there are no more than `most`. `map` says which row each became;
// rows no longer in use are zero.
void join(std::vector<uint32_t>& rows, size_t alphabet, size_t most, std::vector<uint32_t>& map) {
    const size_t n = rows.size() / alphabet;
    const auto row = [&](size_t k) { return std::span<uint32_t>(rows.data() + k * alphabet, alphabet); };
    std::vector<double> bits(n);
    std::vector<uint32_t> live;
    map.assign(n, 0);
    for (size_t k = 0; k < n; ++k) {
        map[k] = uint32_t(k);
        bits[k] = codeBits(row(k));
        if (bits[k] > 0) live.push_back(uint32_t(k));
    }
    if (live.empty()) live.push_back(0);
    for (size_t k = 0; k < n; ++k) if (bits[k] <= 0) map[k] = live[0];

    // What two rows come to as one follows from their sums and the symbols
    // that both have, so only the shorter list of symbols is gone through.
    struct Sums {
        std::vector<uint16_t> used;
        uint32_t total = 0;
        double weighed = 0;   // of nLog2 of each count
    };
    std::vector<Sums> sums(n);
    const auto sum = [&](uint32_t k) {
        Sums& s = sums[k];
        s = {};
        const auto r = row(k);
        for (size_t c = 0; c < alphabet; ++c) {
            if (!r[c]) continue;
            s.used.push_back(uint16_t(c));
            s.total += r[c];
            s.weighed += nLog2(r[c]);
        }
    };
    for (uint32_t k : live) sum(k);
    const auto gain = [&](uint32_t a, uint32_t b) {
        if (sums[a].used.size() > sums[b].used.size()) std::swap(a, b);
        const uint32_t *x = rows.data() + a * alphabet, *y = rows.data() + b * alphabet;
        double weighed = sums[a].weighed + sums[b].weighed;
        size_t common = 0;
        for (const uint16_t c : sums[a].used) {
            if (!y[c]) continue;
            ++common;
            weighed += nLog2(x[c] + y[c]) - nLog2(x[c]) - nLog2(y[c]);
        }
        const size_t used = sums[a].used.size() + sums[b].used.size() - common;
        return bits[a] + bits[b] - describe(used) - std::max(0.0, nLog2(sums[a].total + sums[b].total) - weighed);
    };
    const size_t m = live.size();
    std::vector<double> gains(m * m);
    for (size_t a = 0; a < m; ++a) for (size_t b = a + 1; b < m; ++b) gains[a * m + b] = gain(live[a], live[b]);
    std::vector<uint8_t> gone(m);
    for (size_t left = m; left > 1; --left) {
        size_t x = 0, y = 0;
        double best = -std::numeric_limits<double>::infinity();
        for (size_t a = 0; a < m; ++a) {
            if (gone[a]) continue;
            for (size_t b = a + 1; b < m; ++b) {
                if (!gone[b] && gains[a * m + b] > best) {
                    best = gains[a * m + b];
                    x = a;
                    y = b;
                }
            }
        }
        if (best <= 0 && left <= most) break;
        const auto into = row(live[x]), from = row(live[y]);
        for (size_t s = 0; s < alphabet; ++s) {
            into[s] += from[s];
            from[s] = 0;
        }
        gone[y] = 1;
        for (uint32_t& t : map) if (t == live[y]) t = live[x];
        bits[live[x]] = codeBits(into);
        sum(live[x]);
        for (size_t a = 0; a < m; ++a) {
            if (gone[a] || a == x) continue;
            gains[std::min(a, x) * m + std::max(a, x)] = gain(live[a], live[x]);
        }
    }
}

// The types numbered as they first come, and blocks of one type after another joined.
Split tidy(std::span<const uint8_t> type) {
    Split s;
    s.types = 0;
    std::vector<uint32_t> number(256, UINT32_MAX);
    for (size_t k = 0; k < type.size(); ++k) {
        uint32_t& t = number[type[k]];
        if (t == UINT32_MAX) t = s.types++;
        if (!s.type.empty() && s.type.back() == t) {
            ++s.length.back();
        } else {
            s.type.push_back(uint8_t(t));
            s.length.push_back(1);
        }
    }
    return s;
}

// The cheapest sequence of the types that are there, by what each symbol costs
// in each of them and what a switch does; then the types it made, joined.
Split refine(std::span<const uint16_t> symbols, Split s, const SplitOptions& o) {
    const size_t n = symbols.size(), alphabet = o.alphabet;
    std::vector<uint8_t> type(n), cheapest(n);
    std::vector<uint32_t> switched(n), counts;
    std::vector<float> bits;
    for (uint32_t round = 0; round < o.rounds && s.types > 1; ++round) {
        const size_t types = s.types;
        counts.assign(types * alphabet, 0);
        byType(s, [&](size_t k, size_t t) {
            type[k] = uint8_t(t);
            ++counts[t * alphabet + symbols[k]];
        });
        bits.assign(alphabet * types, 0);
        for (size_t t = 0; t < types; ++t) {
            const uint32_t* row = counts.data() + t * alphabet;
            uint64_t total = 0;
            size_t used = 0;
            for (size_t c = 0; c < alphabet; ++c) {
                total += row[c];
                used += row[c] != 0;
            }
            const float all = std::log2(float(total) + 0.5f * float(used) + 1);
            for (size_t c = 0; c < alphabet; ++c) {
                bits[c * types + t] = row[c] ? all - std::log2(float(row[c])) : all + 1;
            }
        }
        std::vector<float> cost(types);
        const float most = float(o.switchBits);
        for (size_t k = 0; k < n; ++k) {
            const float* row = bits.data() + size_t{symbols[k]} * types;
            float least = std::numeric_limits<float>::infinity();
            for (size_t t = 0; t < types; ++t) {
                cost[t] += row[t];
                if (cost[t] < least) {
                    least = cost[t];
                    cheapest[k] = uint8_t(t);
                }
            }
            uint32_t mask = 0;
            for (size_t t = 0; t < types; ++t) {
                cost[t] -= least;
                if (cost[t] >= most) {
                    cost[t] = most;
                    mask |= 1u << t;
                }
            }
            switched[k] = mask;
        }
        uint8_t now = cheapest[n - 1];
        bool moved = false;
        for (size_t k = n; k-- > 0;) {
            if (k + 1 < n && (switched[k] >> now & 1)) now = cheapest[k];
            moved = moved || type[k] != now;
            type[k] = now;
        }
        if (moved) s = tidy(type);
        // Types that are not worth a code of their own.
        counts.assign(size_t{s.types} * alphabet, 0);
        byType(s, [&](size_t k, size_t t) { ++counts[t * alphabet + symbols[k]]; });
        std::vector<uint32_t> map;
        const uint32_t before = s.types;
        join(counts, alphabet, o.mostTypes, map);
        byType(s, [&](size_t k, size_t t) { type[k] = uint8_t(map[t]); });
        s = tidy(type);
        if (!moved && s.types == before) break;
    }
    return s;
}

// Cuts the symbols where their statistics change: each stretch goes on with
// the block before it, or back to a type already seen, or is a new type when
// that saves at least `worth` bits.
Split cut(std::span<const uint16_t> symbols, const SplitOptions& o, uint32_t mostTypes) {
    Split s;
    const uint32_t alphabet = o.alphabet;
    std::vector<uint32_t> counts, now(alphabet), both(alphabet);
    std::vector<double> bits;
    s.types = 0;
    for (size_t at = 0; at < symbols.size();) {
        size_t n = std::min<size_t>(o.stretch, symbols.size() - at);
        if (symbols.size() - at - n < o.stretch / 2) n = symbols.size() - at;
        std::fill(now.begin(), now.end(), 0);
        for (size_t k = 0; k < n; ++k) ++now[symbols[at + k]];
        at += n;
        const double alone = entropyBits(now);
        uint32_t best = 0;
        double bestMore = 1e30;
        for (uint32_t t = 0; t < s.types; ++t) {
            for (uint32_t k = 0; k < alphabet; ++k) both[k] = counts[size_t{t} * alphabet + k] + now[k];
            // (A switch costs its symbols, so staying is a little better.)
            const double more = entropyBits(both) - bits[t] - alone + (t == s.type.back() ? 0 : 25);
            if (more < bestMore) {
                bestMore = more;
                best = t;
            }
        }
        if (s.types == 0 || (bestMore > o.worth && s.types < mostTypes)) {
            best = s.types++;
            counts.resize(size_t{s.types} * alphabet, 0);
            bits.push_back(0);
        }
        uint32_t* into = counts.data() + size_t{best} * alphabet;
        for (uint32_t k = 0; k < alphabet; ++k) into[k] += now[k];
        bits[best] = entropyBits({into, alphabet});
        if (!s.type.empty() && s.type.back() == best) {
            s.length.back() += uint32_t(n);
        } else {
            s.type.push_back(uint8_t(best));
            s.length.push_back(uint32_t(n));
        }
    }
    return s;
}

}  // namespace

Split split(std::span<const uint16_t> symbols, const SplitOptions& o) {
    if (o.mostTypes < 2 || symbols.size() < size_t{o.stretch} * 2) {
        Split s;
        s.type = {0};
        s.length = {uint32_t(symbols.size())};
        return s;
    }
    if (!o.rounds) return cut(symbols, o, o.mostTypes);
    return refine(symbols, cut(symbols, o, kMostTypes), o);
}

Contexts makeContexts(std::vector<uint32_t> rows, size_t alphabet, size_t width, bool contexts, size_t most) {
    const size_t types = rows.size() / alphabet / width;
    std::vector<uint32_t> map(types * width);
    // Within each type first, so that there are few enough to compare all.
    for (size_t t = 0; t < types; ++t) {
        const auto from = rows.begin() + std::ptrdiff_t(t * width * alphabet);
        if (!contexts) {
            for (size_t k = alphabet; k < width * alphabet; ++k) from[std::ptrdiff_t(k % alphabet)] += from[std::ptrdiff_t(k)];
            std::fill_n(map.begin() + std::ptrdiff_t(t * width), width, uint32_t(t * width));
            continue;
        }
        std::vector<uint32_t> own(from, from + std::ptrdiff_t(width * alphabet)), at;
        join(own, alphabet, 16, at);
        std::copy(own.begin(), own.end(), from);
        for (size_t c = 0; c < width; ++c) map[t * width + c] = uint32_t(t * width) + at[c];
    }
    if (contexts && types > 1) {
        std::vector<uint32_t> at;
        join(rows, alphabet, most, at);
        for (uint32_t& t : map) t = at[t];
    }
    // Numbered as they first come.
    Contexts out;
    out.trees = 0;
    std::vector<uint32_t> number(types * width, UINT32_MAX);
    for (uint32_t& t : map) {
        if (number[t] == UINT32_MAX) {
            number[t] = out.trees++;
            const auto from = rows.begin() + std::ptrdiff_t(t * alphabet);
            out.counts.insert(out.counts.end(), from, from + std::ptrdiff_t(alphabet));
        }
        t = number[t];
    }
    out.map = std::move(map);
    return out;
}

}  // namespace brokit::compress::brotli
