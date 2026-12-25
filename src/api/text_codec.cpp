#include "api/text_codec.h"

#include <algorithm>
#include <cstring>
#include <iterator>
#include <unordered_map>
#include <utility>

namespace brokit::api {

namespace {

struct EncodingLabel {
    const char* label;
    uint8_t encoding;
};
struct Gb18030Range {
    uint32_t pointer, cp;
};

#include "api/encoding_tables.inc"

bool in(uint32_t c, uint32_t first, uint32_t last) { return c >= first && c <= last; }

template <typename T, size_t N>
int32_t indexed(const T (&index)[N], uint32_t pointer) {
    return pointer < N ? static_cast<int32_t>(index[pointer]) : 0;
}

// ---- decoders -------------------------------------------------------------------

class Utf8Decoder final : public TextStreamDecoder {
    int32_t cp_ = 0;
    int needed_ = 0;
    uint8_t lower_ = 0x80, upper_ = 0xBF;

    int32_t feed(uint8_t b) override {
        if (!needed_) {
            if (b < 0x80) return b;
            if (in(b, 0xC2, 0xDF)) { needed_ = 1; cp_ = b & 0x1F; return kMore; }
            if (in(b, 0xE0, 0xEF)) {
                if (b == 0xE0) lower_ = 0xA0;
                if (b == 0xED) upper_ = 0x9F;
                needed_ = 2;
                cp_ = b & 0xF;
                return kMore;
            }
            if (in(b, 0xF0, 0xF4)) {
                if (b == 0xF0) lower_ = 0x90;
                if (b == 0xF4) upper_ = 0x8F;
                needed_ = 3;
                cp_ = b & 7;
                return kMore;
            }
            return kError;
        }
        if (b < lower_ || b > upper_) {
            reset();
            again(b);
            return kError;
        }
        lower_ = 0x80;
        upper_ = 0xBF;
        cp_ = (cp_ << 6) | (b & 0x3F);
        return --needed_ ? static_cast<int32_t>(kMore) : cp_;
    }
    int32_t finish() override { return needed_ ? kError : kMore; }
    void reset() override { needed_ = 0; lower_ = 0x80; upper_ = 0xBF; }
};

class SingleByteDecoder final : public TextStreamDecoder {
public:
    explicit SingleByteDecoder(TextEncoding e)
        : table_(kSingleByte[static_cast<size_t>(e) - static_cast<size_t>(TextEncoding::Ibm866)]) {}

private:
    const uint16_t* table_;
    int32_t feed(uint8_t b) override {
        if (b < 0x80) return b;
        return table_[b - 0x80] ? static_cast<int32_t>(table_[b - 0x80]) : kError;
    }
    int32_t finish() override { return kMore; }
    void reset() override {}
};

int32_t gb18030RangeCodePoint(uint32_t pointer) {
    if (in(pointer, 39420, 188999) || pointer > 1237575) return 0;
    if (pointer == 7457) return 0xE7C7;
    auto it = std::upper_bound(std::begin(kGb18030Ranges), std::end(kGb18030Ranges), pointer,
                               [](uint32_t p, const Gb18030Range& r) { return p < r.pointer; });
    --it;
    return static_cast<int32_t>(it->cp + pointer - it->pointer);
}

class Gb18030Decoder final : public TextStreamDecoder {
    uint8_t first_ = 0, second_byte_ = 0, third_ = 0;

    int32_t feed(uint8_t b) override {
        if (third_) {
            const uint32_t first = first_, second = second_byte_, third = third_;
            reset();
            if (!in(b, 0x30, 0x39)) {
                again(b);
                again(static_cast<uint8_t>(third));
                again(static_cast<uint8_t>(second));
                return kError;
            }
            const int32_t c = gb18030RangeCodePoint((first - 0x81) * 12600 + (second - 0x30) * 1260 + (third - 0x81) * 10 + b - 0x30);
            return c ? c : kError;
        }
        if (second_byte_) {
            if (in(b, 0x81, 0xFE)) { third_ = b; return kMore; }
            again(b);
            again(second_byte_);
            reset();
            return kError;
        }
        if (first_) {
            if (in(b, 0x30, 0x39)) { second_byte_ = b; return kMore; }
            const uint32_t lead = first_;
            first_ = 0;
            if (in(b, 0x40, 0x7E) || in(b, 0x80, 0xFE)) {
                if (const int32_t c = indexed(kGb18030, (lead - 0x81) * 190 + b - (b < 0x7F ? 0x40u : 0x41u))) return c;
            }
            if (b < 0x80) again(b);
            return kError;
        }
        if (b < 0x80) return b;
        if (b == 0x80) return 0x20AC;
        if (b == 0xFF) return kError;
        first_ = b;
        return kMore;
    }
    int32_t finish() override { return first_ ? kError : kMore; }
    void reset() override { first_ = second_byte_ = third_ = 0; }
};

// The decoders whose sequences are of two bytes.
class LeadByteDecoder : public TextStreamDecoder {
protected:
    uint8_t lead_ = 0;
    int32_t finish() override { return lead_ ? kError : kMore; }
    void reset() override { lead_ = 0; }
    int32_t unpaired(uint8_t b) {
        if (b < 0x80) again(b);
        return kError;
    }
};

class Big5Decoder final : public LeadByteDecoder {
    int32_t feed(uint8_t b) override {
        if (lead_) {
            const uint32_t lead = lead_;
            lead_ = 0;
            if (in(b, 0x40, 0x7E) || in(b, 0xA1, 0xFE)) {
                const uint32_t pointer = (lead - 0x81) * 157 + b - (b < 0x7F ? 0x40u : 0x62u);
                if (pointer == 1133 || pointer == 1135 || pointer == 1164 || pointer == 1166) {
                    second_ = pointer == 1133 || pointer == 1164 ? 0x0304 : 0x030C;
                    return pointer < 1164 ? 0xCA : 0xEA;
                }
                if (const int32_t c = indexed(kBig5, pointer)) return c;
            }
            return unpaired(b);
        }
        if (b < 0x80) return b;
        if (!in(b, 0x81, 0xFE)) return kError;
        lead_ = b;
        return kMore;
    }
};

class EucJpDecoder final : public LeadByteDecoder {
    bool jis0212_ = false;
    int32_t feed(uint8_t b) override {
        if (lead_ == 0x8E && in(b, 0xA1, 0xDF)) {
            lead_ = 0;
            return 0xFF61 - 0xA1 + b;
        }
        if (lead_ == 0x8F && in(b, 0xA1, 0xFE)) {
            jis0212_ = true;
            lead_ = b;
            return kMore;
        }
        if (lead_) {
            const uint32_t lead = lead_;
            const bool jis0212 = jis0212_;
            reset();
            if (in(lead, 0xA1, 0xFE) && in(b, 0xA1, 0xFE)) {
                const uint32_t pointer = (lead - 0xA1) * 94 + b - 0xA1;
                if (const int32_t c = jis0212 ? indexed(kJis0212, pointer) : indexed(kJis0208, pointer)) return c;
            }
            return unpaired(b);
        }
        if (b < 0x80) return b;
        if (b != 0x8E && b != 0x8F && !in(b, 0xA1, 0xFE)) return kError;
        lead_ = b;
        return kMore;
    }
    void reset() override { lead_ = 0; jis0212_ = false; }
};

class ShiftJisDecoder final : public LeadByteDecoder {
    int32_t feed(uint8_t b) override {
        if (lead_) {
            const uint32_t lead = lead_;
            lead_ = 0;
            if (in(b, 0x40, 0x7E) || in(b, 0x80, 0xFC)) {
                const uint32_t pointer = (lead - (lead < 0xA0 ? 0x81u : 0xC1u)) * 188 + b - (b < 0x7F ? 0x40u : 0x41u);
                if (in(pointer, 8836, 10715)) return static_cast<int32_t>(0xE000 - 8836 + pointer);
                if (const int32_t c = indexed(kJis0208, pointer)) return c;
            }
            return unpaired(b);
        }
        if (b <= 0x80) return b;
        if (in(b, 0xA1, 0xDF)) return 0xFF61 - 0xA1 + b;
        if (!in(b, 0x81, 0x9F) && !in(b, 0xE0, 0xFC)) return kError;
        lead_ = b;
        return kMore;
    }
};

class EucKrDecoder final : public LeadByteDecoder {
    int32_t feed(uint8_t b) override {
        if (lead_) {
            const uint32_t lead = lead_;
            lead_ = 0;
            if (in(b, 0x41, 0xFE)) {
                if (const int32_t c = indexed(kEucKr, (lead - 0x81) * 190 + b - 0x41)) return c;
            }
            return unpaired(b);
        }
        if (b < 0x80) return b;
        if (!in(b, 0x81, 0xFE)) return kError;
        lead_ = b;
        return kMore;
    }
};

class Iso2022JpDecoder final : public TextStreamDecoder {
    enum class S { Ascii, Roman, Katakana, Lead, Trail, EscapeStart, Escape };
    S state_ = S::Ascii, output_ = S::Ascii;
    uint8_t lead_ = 0;
    bool any_ = false;   // the standard's output flag

    int32_t escape() { state_ = S::EscapeStart; return kMore; }

    int32_t feed(uint8_t b) override {
        switch (state_) {
            case S::Ascii:
            case S::Roman:
                if (b == 0x1B) return escape();
                any_ = false;
                if (b >= 0x80 || b == 0x0E || b == 0x0F) return kError;
                if (state_ == S::Roman && b == 0x5C) return 0xA5;
                if (state_ == S::Roman && b == 0x7E) return 0x203E;
                return b;
            case S::Katakana:
                if (b == 0x1B) return escape();
                any_ = false;
                return in(b, 0x21, 0x5F) ? 0xFF61 - 0x21 + b : static_cast<int32_t>(kError);
            case S::Lead:
                if (b == 0x1B) return escape();
                any_ = false;
                if (!in(b, 0x21, 0x7E)) return kError;
                lead_ = b;
                state_ = S::Trail;
                return kMore;
            case S::Trail: {
                if (b == 0x1B) { state_ = S::EscapeStart; return kError; }
                state_ = S::Lead;
                if (!in(b, 0x21, 0x7E)) return kError;
                const int32_t c = indexed(kJis0208, (lead_ - 0x21u) * 94 + b - 0x21);
                return c ? c : static_cast<int32_t>(kError);
            }
            case S::EscapeStart:
                if (b == 0x24 || b == 0x28) { lead_ = b; state_ = S::Escape; return kMore; }
                again(b);
                any_ = false;
                state_ = output_;
                return kError;
            case S::Escape: {
                const uint8_t lead = lead_;
                lead_ = 0;
                bool found = true;
                S to = S::Ascii;
                if (lead == 0x28 && b == 0x42) to = S::Ascii;
                else if (lead == 0x28 && b == 0x4A) to = S::Roman;
                else if (lead == 0x28 && b == 0x49) to = S::Katakana;
                else if (lead == 0x24 && (b == 0x40 || b == 0x42)) to = S::Lead;
                else found = false;
                if (found) {
                    state_ = output_ = to;
                    const bool twice = any_;
                    any_ = true;
                    return twice ? kError : kMore;
                }
                again(b);
                again(lead);
                any_ = false;
                state_ = output_;
                return kError;
            }
        }
        return kError;
    }
    int32_t finish() override {
        switch (state_) {
            case S::Trail: state_ = S::Lead; return kError;
            case S::EscapeStart: state_ = output_; any_ = false; return kError;
            case S::Escape:
                again(lead_);
                lead_ = 0;
                any_ = false;
                state_ = output_;
                return kError;
            default: return kMore;
        }
    }
    void reset() override { state_ = output_ = S::Ascii; lead_ = 0; any_ = false; }
};

class ReplacementDecoder final : public TextStreamDecoder {
    bool told_ = false;
    int32_t feed(uint8_t) override {
        if (told_) return kMore;
        told_ = true;
        return kError;
    }
    int32_t finish() override { return kMore; }
    void reset() override { told_ = false; }
};

class Utf16Decoder final : public TextStreamDecoder {
public:
    explicit Utf16Decoder(bool bigEndian) : bigEndian_(bigEndian) {}

private:
    const bool bigEndian_;
    int first_ = -1;
    int32_t lead_ = 0;

    int32_t feed(uint8_t b) override {
        if (first_ < 0) { first_ = b; return kMore; }
        const uint8_t a = static_cast<uint8_t>(first_);
        first_ = -1;
        const int32_t unit = bigEndian_ ? (a << 8) | b : (b << 8) | a;
        if (lead_) {
            const int32_t lead = lead_;
            lead_ = 0;
            if (in(static_cast<uint32_t>(unit), 0xDC00, 0xDFFF)) return 0x10000 + ((lead - 0xD800) << 10) + (unit - 0xDC00);
            again(b);
            again(a);
            return kError;
        }
        if (in(static_cast<uint32_t>(unit), 0xD800, 0xDBFF)) { lead_ = unit; return kMore; }
        return in(static_cast<uint32_t>(unit), 0xDC00, 0xDFFF) ? static_cast<int32_t>(kError) : unit;
    }
    int32_t finish() override { return first_ >= 0 || lead_ ? kError : kMore; }
    void reset() override { first_ = -1; lead_ = 0; }
};

class XUserDefinedDecoder final : public TextStreamDecoder {
    int32_t feed(uint8_t b) override { return b < 0x80 ? b : 0xF780 + b - 0x80; }
    int32_t finish() override { return kMore; }
    void reset() override {}
};

void append(int32_t c, std::string& out) {
    if (c < 0x80) {
        out += static_cast<char>(c);
        return;
    }
    if (c < 0x800) {
        out += static_cast<char>(0xC0 | (c >> 6));
    } else {
        if (c < 0x10000) {
            out += static_cast<char>(0xE0 | (c >> 12));
        } else {
            out += static_cast<char>(0xF0 | (c >> 18));
            out += static_cast<char>(0x80 | ((c >> 12) & 0x3F));
        }
        out += static_cast<char>(0x80 | ((c >> 6) & 0x3F));
    }
    out += static_cast<char>(0x80 | (c & 0x3F));
}

// ---- encoders -------------------------------------------------------------------

// Code point -> pointer: the first of an index's, or the last.
using Pointers = std::unordered_map<uint32_t, uint16_t>;

template <typename T, size_t N>
Pointers invert(const T (&index)[N], bool (*use)(uint32_t pointer) = nullptr) {
    Pointers out;
    out.reserve(N);
    for (uint32_t p = 0; p < N; ++p) {
        if (index[p] && (!use || use(p))) out.emplace(static_cast<uint32_t>(index[p]), static_cast<uint16_t>(p));
    }
    return out;
}

int pointerOf(const Pointers& pointers, uint32_t c) {
    const auto it = pointers.find(c);
    return it == pointers.end() ? -1 : it->second;
}

int big5Pointer(uint32_t c) {
    static const Pointers pointers = [] {
        Pointers p = invert(kBig5, [](uint32_t at) { return at >= (0xA1 - 0x81) * 157; });
        for (uint32_t twice : {0x2550u, 0x255Eu, 0x2561u, 0x256Au, 0x5341u, 0x5345u}) {
            for (uint32_t at = 0; at < std::size(kBig5); ++at) if (kBig5[at] == twice) p[twice] = static_cast<uint16_t>(at);
        }
        return p;
    }();
    return pointerOf(pointers, c);
}

int gb18030Pointer(uint32_t c) {
    static const Pointers pointers = invert(kGb18030);
    return pointerOf(pointers, c);
}

int eucKrPointer(uint32_t c) {
    static const Pointers pointers = invert(kEucKr);
    return pointerOf(pointers, c);
}

int jis0208Pointer(uint32_t c) {
    static const Pointers pointers = invert(kJis0208);
    return pointerOf(pointers, c);
}

int shiftJisPointer(uint32_t c) {
    static const Pointers pointers = invert(kJis0208, [](uint32_t at) { return at < 8272 || at > 8835; });
    return pointerOf(pointers, c);
}

// What GB18030-2022 moved out of the private use area still encodes.
uint16_t gb18030Private(uint32_t c) {
    static constexpr struct { uint16_t cp, bytes; } kMoved[] = {
        {0xE78D, 0xA6D9}, {0xE78E, 0xA6DA}, {0xE78F, 0xA6DB}, {0xE790, 0xA6DC}, {0xE791, 0xA6DD}, {0xE792, 0xA6DE},
        {0xE793, 0xA6DF}, {0xE794, 0xA6EC}, {0xE795, 0xA6ED}, {0xE796, 0xA6F3}, {0xE81E, 0xFE59}, {0xE826, 0xFE61},
        {0xE82B, 0xFE66}, {0xE82C, 0xFE67}, {0xE832, 0xFE6D}, {0xE843, 0xFE7E}, {0xE854, 0xFE90}, {0xE864, 0xFEA0},
    };
    for (const auto& m : kMoved) if (m.cp == c) return m.bytes;
    return 0;
}

constexpr uint16_t kHalfwidthKatakana[63] = {
    0x3002, 0x300C, 0x300D, 0x3001, 0x30FB, 0x30F2, 0x30A1, 0x30A3, 0x30A5, 0x30A7, 0x30A9, 0x30E3, 0x30E5,
    0x30E7, 0x30C3, 0x30FC, 0x30A2, 0x30A4, 0x30A6, 0x30A8, 0x30AA, 0x30AB, 0x30AD, 0x30AF, 0x30B1, 0x30B3,
    0x30B5, 0x30B7, 0x30B9, 0x30BB, 0x30BD, 0x30BF, 0x30C1, 0x30C4, 0x30C6, 0x30C8, 0x30CA, 0x30CB, 0x30CC,
    0x30CD, 0x30CE, 0x30CF, 0x30D2, 0x30D5, 0x30D8, 0x30DB, 0x30DE, 0x30DF, 0x30E0, 0x30E1, 0x30E2, 0x30E4,
    0x30E6, 0x30E8, 0x30E9, 0x30EA, 0x30EB, 0x30EC, 0x30ED, 0x30EF, 0x30F3, 0x309B, 0x309C,
};

struct Encoder {
    TextEncoding e;
    const std::function<void(uint8_t)>& byte;
    const std::function<void(char32_t)>& unmappable;
    enum class Jis { Ascii, Roman, Jis0208 } jis = Jis::Ascii;

    void put(uint32_t b) { byte(static_cast<uint8_t>(b)); }
    void pair(int pointer, int columns, uint32_t leadOffset, uint32_t trailOffset, uint32_t trailOffsetHigh) {
        const uint32_t lead = static_cast<uint32_t>(pointer / columns), trail = static_cast<uint32_t>(pointer % columns);
        put(lead + leadOffset);
        put(trail + (trail < 0x3F ? trailOffset : trailOffsetHigh));
    }
    void enter(Jis to) {
        jis = to;
        put(0x1B);
        put(to == Jis::Jis0208 ? 0x24 : 0x28);
        put(to == Jis::Roman ? 0x4A : 0x42);
    }

    void iso2022Jp(uint32_t c) {
        if (jis != Jis::Jis0208 && (c == 0x0E || c == 0x0F || c == 0x1B)) return unmappable(0xFFFD);
        if (jis == Jis::Roman && (c == 0xA5 || c == 0x203E)) return put(c == 0xA5 ? 0x5C : 0x7E);
        if (c < 0x80) {
            if (jis != Jis::Ascii && !(jis == Jis::Roman && c != 0x5C && c != 0x7E)) enter(Jis::Ascii);
            if (c == 0x0E || c == 0x0F || c == 0x1B) return unmappable(0xFFFD);
            return put(c);
        }
        if (c == 0xA5 || c == 0x203E) {
            enter(Jis::Roman);
            return put(c == 0xA5 ? 0x5C : 0x7E);
        }
        if (c == 0x2212) c = 0xFF0D;
        if (in(c, 0xFF61, 0xFF9F)) c = kHalfwidthKatakana[c - 0xFF61];
        const int pointer = jis0208Pointer(c);
        if (pointer < 0) {
            if (jis == Jis::Jis0208) enter(Jis::Ascii);
            return unmappable(c);
        }
        if (jis != Jis::Jis0208) enter(Jis::Jis0208);
        put(static_cast<uint32_t>(pointer / 94) + 0x21);
        put(static_cast<uint32_t>(pointer % 94) + 0x21);
    }

    void gb(uint32_t c) {
        if (c == 0xE5E5) return unmappable(c);
        if (e == TextEncoding::Gbk && c == 0x20AC) return put(0x80);
        if (const uint16_t moved = gb18030Private(c)) {
            put(moved >> 8);
            return put(moved & 255);
        }
        if (const int pointer = gb18030Pointer(c); pointer >= 0) return pair(pointer, 190, 0x81, 0x40, 0x41);
        if (e == TextEncoding::Gbk) return unmappable(c);
        uint32_t pointer = 7457;
        if (c != 0xE7C7) {
            auto it = std::upper_bound(std::begin(kGb18030Ranges), std::end(kGb18030Ranges), c,
                                       [](uint32_t cp, const Gb18030Range& r) { return cp < r.cp; });
            --it;
            pointer = it->pointer + c - it->cp;
        }
        put(pointer / 12600 + 0x81);
        put(pointer % 12600 / 1260 + 0x30);
        put(pointer % 1260 / 10 + 0x81);
        put(pointer % 10 + 0x30);
    }

    void operator()(uint32_t c) {
        if (e == TextEncoding::Iso2022Jp) return iso2022Jp(c);
        if (c < 0x80) return put(c);
        switch (e) {
            case TextEncoding::Gbk:
            case TextEncoding::Gb18030: return gb(c);
            case TextEncoding::Big5: {
                const int pointer = big5Pointer(c);
                return pointer < 0 ? unmappable(c) : pair(pointer, 157, 0x81, 0x40, 0x62);
            }
            case TextEncoding::EucKr: {
                const int pointer = eucKrPointer(c);
                return pointer < 0 ? unmappable(c) : pair(pointer, 190, 0x81, 0x41, 0x41);
            }
            case TextEncoding::EucJp:
            case TextEncoding::ShiftJis: {
                const bool euc = e == TextEncoding::EucJp;
                if (c == 0x80 && !euc) return put(c);
                if (c == 0xA5) return put(0x5C);
                if (c == 0x203E) return put(0x7E);
                if (in(c, 0xFF61, 0xFF9F)) {
                    if (euc) put(0x8E);
                    return put(c - 0xFF61 + 0xA1);
                }
                if (c == 0x2212) c = 0xFF0D;
                const int pointer = euc ? jis0208Pointer(c) : shiftJisPointer(c);
                if (pointer < 0) return unmappable(c);
                if (euc) return pair(pointer, 94, 0xA1, 0xA1, 0xA1);
                return pair(pointer, 188, pointer / 188 < 0x1F ? 0x81 : 0xC1, 0x40, 0x41);
            }
            case TextEncoding::XUserDefined:
                return in(c, 0xF780, 0xF7FF) ? put(c - 0xF780 + 0x80) : unmappable(c);
            default: break;
        }
        const uint16_t* table = kSingleByte[static_cast<size_t>(e) - static_cast<size_t>(TextEncoding::Ibm866)];
        for (uint32_t k = 0; k < 128; ++k) if (table[k] == c) return put(k + 0x80);
        unmappable(c);
    }

    void end() { if (e == TextEncoding::Iso2022Jp && jis != Jis::Ascii) enter(Jis::Ascii); }
};

} // namespace

// ---- the interface ----------------------------------------------------------------

std::optional<TextEncoding> encodingOfLabel(std::string_view label) {
    auto space = [](char c) { return c == ' ' || c == '\t' || c == '\n' || c == '\f' || c == '\r'; };
    while (!label.empty() && space(label.front())) label.remove_prefix(1);
    while (!label.empty() && space(label.back())) label.remove_suffix(1);
    std::string key(label);
    for (char& c : key) if (c >= 'A' && c <= 'Z') c = static_cast<char>(c + 32);
    auto it = std::lower_bound(std::begin(kEncodingLabels), std::end(kEncodingLabels), key,
                               [](const EncodingLabel& l, const std::string& k) { return k.compare(l.label) > 0; });
    if (it == std::end(kEncodingLabels) || key != it->label) return std::nullopt;
    return static_cast<TextEncoding>(it->encoding);
}

const char* encodingName(TextEncoding e) { return kEncodingNames[static_cast<size_t>(e)]; }

std::unique_ptr<TextStreamDecoder> makeTextDecoder(TextEncoding e) {
    switch (e) {
        case TextEncoding::Utf8: return std::make_unique<Utf8Decoder>();
        case TextEncoding::Gbk:
        case TextEncoding::Gb18030: return std::make_unique<Gb18030Decoder>();
        case TextEncoding::Big5: return std::make_unique<Big5Decoder>();
        case TextEncoding::EucJp: return std::make_unique<EucJpDecoder>();
        case TextEncoding::Iso2022Jp: return std::make_unique<Iso2022JpDecoder>();
        case TextEncoding::ShiftJis: return std::make_unique<ShiftJisDecoder>();
        case TextEncoding::EucKr: return std::make_unique<EucKrDecoder>();
        case TextEncoding::Replacement: return std::make_unique<ReplacementDecoder>();
        case TextEncoding::Utf16Be: return std::make_unique<Utf16Decoder>(true);
        case TextEncoding::Utf16Le: return std::make_unique<Utf16Decoder>(false);
        case TextEncoding::XUserDefined: return std::make_unique<XUserDefinedDecoder>();
        default: return std::make_unique<SingleByteDecoder>(e);
    }
}

bool TextStreamDecoder::decode(std::span<const uint8_t> input, bool last, bool fatal, std::string& out) {
    auto take = [&](int32_t c) {
        if (c == kMore) return true;
        if (c == kError) {
            if (fatal) {
                reset();
                again_.clear();
                return false;
            }
            out += "\xEF\xBF\xBD";
            return true;
        }
        append(c, out);
        if (second_) append(std::exchange(second_, 0), out);
        return true;
    };
    for (size_t i = 0; i < input.size() || !again_.empty();) {
        uint8_t b;
        if (again_.empty()) {
            b = input[i++];
        } else {
            b = static_cast<uint8_t>(again_.back());
            again_.pop_back();
        }
        if (!take(feed(b))) return false;
    }
    if (!last) return true;
    for (;;) {
        if (!take(finish())) return false;
        if (again_.empty()) break;
        while (!again_.empty()) {
            const uint8_t b = static_cast<uint8_t>(again_.back());
            again_.pop_back();
            if (!take(feed(b))) return false;
        }
    }
    reset();
    return true;
}

std::string decodeText(std::span<const uint8_t> bytes, TextEncoding fallback) {
    if (bytes.size() >= 3 && bytes[0] == 0xEF && bytes[1] == 0xBB && bytes[2] == 0xBF) {
        fallback = TextEncoding::Utf8;
        bytes = bytes.subspan(3);
    } else if (bytes.size() >= 2 && ((bytes[0] == 0xFE && bytes[1] == 0xFF) || (bytes[0] == 0xFF && bytes[1] == 0xFE))) {
        fallback = bytes[0] == 0xFE ? TextEncoding::Utf16Be : TextEncoding::Utf16Le;
        bytes = bytes.subspan(2);
    }
    if (fallback == TextEncoding::Utf8) return repairUtf8(std::string_view(reinterpret_cast<const char*>(bytes.data()), bytes.size()));
    std::string out;
    out.reserve(bytes.size());
    makeTextDecoder(fallback)->decode(bytes, true, false, out);
    return out;
}

void encodeText(TextEncoding e, std::string_view utf8, const std::function<void(uint8_t)>& byte,
                const std::function<void(char32_t)>& unmappable) {
    if (e == TextEncoding::Utf8 || e == TextEncoding::Replacement || e == TextEncoding::Utf16Be || e == TextEncoding::Utf16Le) {
        for (char c : utf8) byte(static_cast<uint8_t>(c));
        return;
    }
    Encoder encoder{e, byte, unmappable};
    for (size_t i = 0; i < utf8.size();) {
        const uint8_t b = static_cast<uint8_t>(utf8[i]);
        const size_t n = b < 0x80 ? 1 : b < 0xE0 ? 2 : b < 0xF0 ? 3 : 4;
        uint32_t c = n == 1 ? b : b & (0x7Fu >> n);
        for (size_t k = 1; k < n && i + k < utf8.size(); ++k) c = (c << 6) | (static_cast<uint8_t>(utf8[i + k]) & 0x3Fu);
        encoder(c);
        i += n;
    }
    encoder.end();
}

void scrubSurrogates(std::string& s) {
    for (size_t i = s.find('\xED'); i != std::string::npos && i + 2 < s.size(); i = s.find('\xED', i + 3)) {
        if (static_cast<uint8_t>(s[i + 1]) >= 0xA0) {
            s[i] = '\xEF';
            s[i + 1] = '\xBF';
            s[i + 2] = '\xBD';
        }
    }
}

std::string repairUtf8(std::string_view bytes) {
    std::string out;
    out.reserve(bytes.size());
    for (size_t i = 0; i < bytes.size();) {
        const uint8_t b = static_cast<uint8_t>(bytes[i]);
        if (b < 0x80) { out += bytes[i++]; continue; }
        const size_t n = in(b, 0xC2, 0xDF) ? 2 : in(b, 0xE0, 0xEF) ? 3 : in(b, 0xF0, 0xF4) ? 4 : 0;
        size_t have = 1;
        for (; have < n && i + have < bytes.size(); ++have) {
            const uint8_t t = static_cast<uint8_t>(bytes[i + have]);
            uint8_t lower = 0x80, upper = 0xBF;
            if (have == 1) {
                if (b == 0xE0) lower = 0xA0;
                if (b == 0xED) upper = 0x9F;
                if (b == 0xF0) lower = 0x90;
                if (b == 0xF4) upper = 0x8F;
            }
            if (t < lower || t > upper) break;
        }
        if (n && have == n) out += bytes.substr(i, n);
        else out += "\xEF\xBF\xBD";
        i += have;
    }
    return out;
}

} // namespace brokit::api
