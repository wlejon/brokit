#pragma once

#include <cstddef>
#include <cstdint>
#include <functional>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>

namespace brokit::api {

// The encodings of the Encoding Standard. From Ibm866 to XMacCyrillic they are
// in the order of the generated single-byte tables.
enum class TextEncoding : uint8_t {
    Utf8,
    Ibm866, Iso8859_2, Iso8859_3, Iso8859_4, Iso8859_5, Iso8859_6, Iso8859_7, Iso8859_8, Iso8859_8I,
    Iso8859_10, Iso8859_13, Iso8859_14, Iso8859_15, Iso8859_16, Koi8R, Koi8U, Macintosh, Windows874,
    Windows1250, Windows1251, Windows1252, Windows1253, Windows1254, Windows1255, Windows1256,
    Windows1257, Windows1258, XMacCyrillic,
    Gbk, Gb18030, Big5, EucJp, Iso2022Jp, ShiftJis, EucKr,
    Replacement, Utf16Be, Utf16Le, XUserDefined,
};

// "Get an encoding": a label in any case, ASCII white space around it.
std::optional<TextEncoding> encodingOfLabel(std::string_view label);

// The encoding's name, as the standard writes it ("UTF-8", "windows-1252").
const char* encodingName(TextEncoding e);

// "Decode", one-shot: `fallback`'s decoder, unless a byte order mark says
// another encoding. As UTF-8, invalid sequences as U+FFFD.
std::string decodeText(std::span<const uint8_t> bytes, TextEncoding fallback);

// One encoding's decoder. Chunks may split a sequence anywhere.
class TextStreamDecoder {
public:
    virtual ~TextStreamDecoder() = default;
    // Appends what `in` gives, as UTF-8; with `last`, what an unfinished sequence gives
    // too, and the decoder is as new. False (fatal only) at an invalid one.
    bool decode(std::span<const uint8_t> in, bool last, bool fatal, std::string& out);

protected:
    enum : int32_t { kMore = -1, kError = -2 };
    // The code point `byte` completes, kMore or kError. Bytes it does not take
    // are given to `again` and come back before the next.
    virtual int32_t feed(uint8_t byte) = 0;
    // The end: kError for an unfinished sequence, else kMore.
    virtual int32_t finish() = 0;
    virtual void reset() = 0;
    void again(uint8_t byte) { again_ += static_cast<char>(byte); }

    int32_t second_ = 0;  // a code point after the one feed returned (Big5's pairs)

private:
    std::string again_;     // taken from the back
};

std::unique_ptr<TextStreamDecoder> makeTextDecoder(TextEncoding e);

// Encodes valid UTF-8 with the encoding's encoder (UTF-8's for UTF-16 and
// replacement, as forms and URLs do). `unmappable` is called where there is no
// byte for a code point.
void encodeText(TextEncoding e, std::string_view utf8, const std::function<void(uint8_t)>& byte,
                const std::function<void(char32_t)>& unmappable);

// Makes the UTF-8 of a script's string valid: a lone surrogate, which
// ev::toUtf8 writes in three bytes, becomes U+FFFD, which has three too.
void scrubSurrogates(std::string& utf8);

// The UTF-8 decoder: invalid sequences as U+FFFD, a byte order mark kept.
std::string repairUtf8(std::string_view bytes);

} // namespace brokit::api
