#include "api/idna.h"

#include <algorithm>
#include <cstdint>
#include <iterator>
#include <utility>
#include <vector>

namespace brokit::api {

namespace {

struct IdnaMapping {
    char32_t start;   // up to the next entry's
    uint8_t status;
    uint16_t offset;  // into kIdnaPool
    uint8_t length;
};
struct CodePointRange {
    char32_t first, last;
    uint8_t value;
};
struct Decomposition {
    char32_t cp, first, second;  // second is 0 for a singleton
};
struct Composition {
    char32_t first, second, cp;
};

#include "api/idna_tables.inc"

// The generator's numbers.
enum Status : uint8_t { kValid, kIgnored, kMapped, kDisallowed };
enum Bidi : uint8_t { kON, kL, kR, kAL, kEN, kES, kET, kAN, kCS, kNSM, kBN };
enum Joining : uint8_t { kU, kC, kD, kRight, kLeft, kT };

const IdnaMapping& mappingOf(char32_t cp) {
    auto it = std::upper_bound(std::begin(kIdnaMapping), std::end(kIdnaMapping), cp,
                               [](char32_t c, const IdnaMapping& m) { return c < m.start; });
    return *(it - 1);   // (the first entry starts at 0)
}

template <size_t N>
uint8_t rangeValue(const CodePointRange (&table)[N], char32_t cp) {
    auto it = std::upper_bound(std::begin(table), std::end(table), cp,
                               [](char32_t c, const CodePointRange& r) { return c < r.first; });
    if (it == std::begin(table)) return 0;
    --it;
    return cp <= it->last ? it->value : 0;
}

// ---- normalization (UAX 15, form C) ----------------------------------------

constexpr char32_t kSBase = 0xAC00, kLBase = 0x1100, kVBase = 0x1161, kTBase = 0x11A7;
constexpr char32_t kLCount = 19, kVCount = 21, kTCount = 28;
constexpr char32_t kSCount = kLCount * kVCount * kTCount;

void decompose(char32_t cp, std::u32string& out) {
    if (cp >= kSBase && cp < kSBase + kSCount) {
        const char32_t s = cp - kSBase;
        out += kLBase + s / (kVCount * kTCount);
        out += kVBase + (s % (kVCount * kTCount)) / kTCount;
        if (s % kTCount) out += kTBase + s % kTCount;
        return;
    }
    auto it = std::lower_bound(std::begin(kDecompositions), std::end(kDecompositions), cp,
                               [](const Decomposition& d, char32_t c) { return d.cp < c; });
    if (it == std::end(kDecompositions) || it->cp != cp) {
        out += cp;
        return;
    }
    decompose(it->first, out);
    if (it->second) decompose(it->second, out);
}

char32_t compose(char32_t a, char32_t b) {
    if (a >= kLBase && a < kLBase + kLCount && b >= kVBase && b < kVBase + kVCount)
        return kSBase + ((a - kLBase) * kVCount + (b - kVBase)) * kTCount;
    if (a >= kSBase && a < kSBase + kSCount && (a - kSBase) % kTCount == 0 && b > kTBase && b < kTBase + kTCount)
        return a + (b - kTBase);
    auto it = std::lower_bound(std::begin(kCompositions), std::end(kCompositions), std::pair(a, b),
                               [](const Composition& c, const std::pair<char32_t, char32_t>& p) {
                                   return c.first != p.first ? c.first < p.first : c.second < p.second;
                               });
    return it != std::end(kCompositions) && it->first == a && it->second == b ? it->cp : 0;
}

std::u32string toNfc(const std::u32string& in) {
    if (std::all_of(in.begin(), in.end(), [](char32_t c) { return c < 0x300; })) return in;
    std::u32string s;
    s.reserve(in.size());
    for (char32_t c : in) decompose(c, s);

    std::vector<uint8_t> ccc(s.size());
    for (size_t i = 0; i < s.size(); ++i) ccc[i] = rangeValue(kCombiningClasses, s[i]);
    for (size_t i = 0; i < s.size();) {
        if (!ccc[i]) { ++i; continue; }
        size_t end = i;
        while (end < s.size() && ccc[end]) ++end;
        std::vector<std::pair<uint8_t, char32_t>> run;
        for (size_t k = i; k < end; ++k) run.emplace_back(ccc[k], s[k]);
        std::stable_sort(run.begin(), run.end(), [](const auto& a, const auto& b) { return a.first < b.first; });
        for (size_t k = i; k < end; ++k) { ccc[k] = run[k - i].first; s[k] = run[k - i].second; }
        i = end;
    }

    std::u32string out;
    size_t starter = std::u32string::npos;
    uint8_t last = 0;   // the class of the last code point kept since the starter
    for (size_t i = 0; i < s.size(); ++i) {
        if (starter != std::u32string::npos && (out.size() == starter + 1 || (last && last < ccc[i]))) {
            if (const char32_t c = compose(out[starter], s[i])) {
                out[starter] = c;
                continue;
            }
        }
        if (!ccc[i]) starter = out.size();
        last = ccc[i];
        out += s[i];
    }
    return out;
}

// ---- punycode (RFC 3492) ---------------------------------------------------

constexpr uint32_t kBase = 36, kTMin = 1, kTMax = 26;

uint32_t adapt(uint32_t delta, uint32_t points, bool first) {
    delta = first ? delta / 700 : delta / 2;
    delta += delta / points;
    uint32_t k = 0;
    for (; delta > ((kBase - kTMin) * kTMax) / 2; k += kBase) delta /= kBase - kTMin;
    return k + (kBase - kTMin + 1) * delta / (delta + 38);
}

uint32_t threshold(uint32_t k, uint32_t bias) {
    return k <= bias ? kTMin : k >= bias + kTMax ? kTMax : k - bias;
}

bool punycodeDecode(std::u32string_view in, std::u32string& out) {
    out.clear();
    const size_t dash = in.rfind(U'-');
    size_t at = 0;
    if (dash != std::u32string_view::npos) {
        out.assign(in.substr(0, dash));
        at = dash + 1;
    }
    uint32_t n = 128, bias = 72;
    uint64_t i = 0;
    while (at < in.size()) {
        const uint64_t before = i;
        uint64_t w = 1;
        for (uint32_t k = kBase;; k += kBase) {
            if (at >= in.size()) return false;
            const char32_t c = in[at++];
            uint32_t digit;
            if (c >= U'0' && c <= U'9') digit = c - U'0' + 26;
            else if (c >= U'a' && c <= U'z') digit = c - U'a';
            else if (c >= U'A' && c <= U'Z') digit = c - U'A';
            else return false;
            i += digit * w;
            if (i > UINT32_MAX) return false;
            const uint32_t t = threshold(k, bias);
            if (digit < t) break;
            w *= kBase - t;
            if (w > UINT32_MAX) return false;
        }
        const uint32_t points = static_cast<uint32_t>(out.size()) + 1;
        bias = adapt(static_cast<uint32_t>(i - before), points, before == 0);
        const uint64_t cp = n + i / points;
        if (cp > 0x10FFFF || (cp >= 0xD800 && cp <= 0xDFFF)) return false;
        n = static_cast<uint32_t>(cp);
        i %= points;
        out.insert(out.begin() + static_cast<ptrdiff_t>(i), static_cast<char32_t>(n));
        ++i;
    }
    return true;
}

bool punycodeEncode(const std::u32string& in, std::string& out) {
    size_t basic = 0;
    for (char32_t c : in) {
        if (c < 128) { out += static_cast<char>(c); ++basic; }
    }
    if (basic) out += '-';
    uint32_t n = 128, bias = 72;
    uint64_t delta = 0;
    size_t handled = basic;
    while (handled < in.size()) {
        char32_t m = 0x110000;
        for (char32_t c : in) if (c >= n && c < m) m = c;
        delta += static_cast<uint64_t>(m - n) * (handled + 1);
        if (delta > UINT32_MAX) return false;
        n = m;
        for (char32_t c : in) {
            if (c < n) ++delta;
            if (c != n) continue;
            uint32_t q = static_cast<uint32_t>(delta);
            for (uint32_t k = kBase;; k += kBase) {
                const uint32_t t = threshold(k, bias);
                const uint32_t digit = q < t ? q : t + (q - t) % (kBase - t);
                out += static_cast<char>(digit < 26 ? 'a' + digit : '0' + digit - 26);
                if (q < t) break;
                q = (q - t) / (kBase - t);
            }
            bias = adapt(static_cast<uint32_t>(delta), static_cast<uint32_t>(handled) + 1, handled == basic);
            delta = 0;
            ++handled;
        }
        ++delta;
        ++n;
    }
    return true;
}

// ---- the validity criteria (UTS 46, 4.1) -----------------------------------

// RFC 5892, appendices A.1 and A.2.
bool joinersValid(const std::u32string& label) {
    for (size_t i = 0; i < label.size(); ++i) {
        const char32_t c = label[i];
        if (c != 0x200C && c != 0x200D) continue;
        if (i > 0 && rangeValue(kCombiningClasses, label[i - 1]) == 9) continue;   // (a virama)
        if (c == 0x200D) return false;
        size_t before = i;
        uint8_t left = kT, right = kT;
        while (before > 0 && left == kT) left = rangeValue(kJoiningTypes, label[--before]);
        for (size_t after = i + 1; after < label.size() && right == kT; ++after) right = rangeValue(kJoiningTypes, label[after]);
        if ((left != kLeft && left != kD) || (right != kRight && right != kD)) return false;
    }
    return true;
}

// RFC 5893, section 2.
bool bidiValid(const std::u32string& label) {
    if (label.empty()) return true;
    const uint8_t first = rangeValue(kBidiClasses, label[0]);
    const bool rtl = first == kR || first == kAL;
    if (!rtl && first != kL) return false;
    uint8_t last = kNSM;
    bool en = false, an = false;
    for (char32_t c : label) {
        const uint8_t b = rangeValue(kBidiClasses, c);
        switch (b) {
            case kR: case kAL: case kAN: if (!rtl) return false; break;
            case kL: if (rtl) return false; break;
            default: break;
        }
        en |= b == kEN;
        an |= b == kAN;
        if (b != kNSM) last = b;
    }
    if (!rtl) return last == kL || last == kEN;
    return !(en && an) && (last == kR || last == kAL || last == kEN || last == kAN);
}

bool labelValid(const std::u32string& label) {
    if (label.empty()) return true;
    if (label.starts_with(U"xn--")) return false;
    if (rangeValue(kMarks, label[0])) return false;
    for (char32_t c : label) {
        if (c == U'.' || mappingOf(c).status != kValid) return false;
    }
    return joinersValid(label);
}

std::u32string decodeUtf8(std::string_view in) {
    std::u32string out;
    out.reserve(in.size());
    for (size_t i = 0; i < in.size();) {
        const unsigned char b = static_cast<unsigned char>(in[i]);
        const size_t n = b < 0x80 ? 1 : b < 0xE0 ? 2 : b < 0xF0 ? 3 : 4;
        char32_t c = n == 1 ? b : b & (0x7F >> n);
        for (size_t k = 1; k < n && i + k < in.size(); ++k) c = (c << 6) | (static_cast<unsigned char>(in[i + k]) & 0x3F);
        out += c;
        i += n;
    }
    return out;
}

void appendUtf8(char32_t c, std::string& out) {
    if (c < 0x80) {
        out += static_cast<char>(c);
    } else if (c < 0x800) {
        out += static_cast<char>(0xC0 | (c >> 6));
        out += static_cast<char>(0x80 | (c & 0x3F));
    } else if (c < 0x10000) {
        out += static_cast<char>(0xE0 | (c >> 12));
        out += static_cast<char>(0x80 | ((c >> 6) & 0x3F));
        out += static_cast<char>(0x80 | (c & 0x3F));
    } else {
        out += static_cast<char>(0xF0 | (c >> 18));
        out += static_cast<char>(0x80 | ((c >> 12) & 0x3F));
        out += static_cast<char>(0x80 | ((c >> 6) & 0x3F));
        out += static_cast<char>(0x80 | (c & 0x3F));
    }
}

bool isAscii(const std::u32string& s) {
    return std::all_of(s.begin(), s.end(), [](char32_t c) { return c < 0x80; });
}

// UTS 46, 4: the labels of a domain, mapped, normalized and decoded. False for
// one with an error.
bool process(std::string_view domain, std::vector<std::u32string>& labels) {
    std::u32string mapped;
    for (char32_t c : decodeUtf8(domain)) {
        const IdnaMapping& m = mappingOf(c);
        if (m.status == kIgnored) continue;
        if (m.status == kMapped) mapped.append(kIdnaPool + m.offset, m.length);
        else mapped += c;   // (a disallowed one fails its label)
    }
    mapped = toNfc(mapped);

    for (size_t at = 0;;) {
        const size_t dot = mapped.find(U'.', at);
        labels.push_back(mapped.substr(at, dot == std::u32string::npos ? dot : dot - at));
        if (dot == std::u32string::npos) break;
        at = dot + 1;
    }

    bool bidi = false;
    for (std::u32string& label : labels) {
        if (label.starts_with(U"xn--")) {
            if (!isAscii(label)) return false;
            std::u32string decoded;
            if (!punycodeDecode(std::u32string_view(label).substr(4), decoded)) return false;
            if (decoded.empty() || isAscii(decoded) || toNfc(decoded) != decoded) return false;
            label = std::move(decoded);
        }
        if (!labelValid(label)) return false;
        for (char32_t c : label) {
            const uint8_t b = rangeValue(kBidiClasses, c);
            bidi |= b == kR || b == kAL || b == kAN;
        }
    }
    return !bidi || std::all_of(labels.begin(), labels.end(), bidiValid);
}

} // namespace

std::optional<std::string> domainToAscii(std::string_view domain) {
    std::vector<std::u32string> labels;
    if (!process(domain, labels)) return std::nullopt;
    std::string out;
    for (size_t i = 0; i < labels.size(); ++i) {
        if (i) out += '.';
        if (isAscii(labels[i])) {
            for (char32_t c : labels[i]) out += static_cast<char>(c);
        } else {
            out += "xn--";
            if (!punycodeEncode(labels[i], out)) return std::nullopt;
        }
    }
    return out;
}

std::optional<std::string> domainToUnicode(std::string_view domain) {
    std::vector<std::u32string> labels;
    if (!process(domain, labels)) return std::nullopt;
    std::string out;
    for (size_t i = 0; i < labels.size(); ++i) {
        if (i) out += '.';
        for (char32_t c : labels[i]) appendUtf8(c, out);
    }
    return out;
}

} // namespace brokit::api
