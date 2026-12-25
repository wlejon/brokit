#pragma once

#include "api/text_codec.h"

#include <cstdint>
#include <optional>
#include <string>
#include <string_view>
#include <vector>

namespace brokit::api {

// The URL Standard's URL record. Strings are UTF-8, percent-encoded as the
// parser leaves them; the host is serialized.
struct UrlRecord {
    std::string scheme;
    std::string username, password;
    std::optional<std::string> host;
    std::optional<uint16_t> port;
    bool opaquePath = false;
    std::vector<std::string> path;      // of an opaque path, one string
    std::optional<std::string> query, fragment;

    bool special() const;
    std::string pathname() const;
    std::string hostWithPort() const;
    std::string origin() const;         // "null" for an opaque one
    std::string href(bool withoutFragment = false) const;
};

// The basic URL parser. `input` is valid UTF-8 (scrubSurrogates makes a
// script's string so). `queryEncoding` is a document's, for its links and
// forms.
std::optional<UrlRecord> parseUrl(std::string_view input, const UrlRecord* base = nullptr,
                                  TextEncoding queryEncoding = TextEncoding::Utf8);

// `input` resolved against `base` (none when it is empty), serialized.
std::optional<std::string> resolveUrlString(std::string_view input, std::string_view base,
                                            TextEncoding queryEncoding = TextEncoding::Utf8);

// The setters of the URL class and of HTMLHyperlinkElementUtils (href, which
// is a whole parse, is not one). False for a name that is no part. A value
// that cannot be set leaves the URL as it is.
bool setUrlPart(UrlRecord& url, std::string_view part, std::string_view value,
                TextEncoding queryEncoding = TextEncoding::Utf8);

// The getter of a part by the class's name for it: "protocol", "host", ...
std::optional<std::string> urlPart(const UrlRecord& url, std::string_view part);

// application/x-www-form-urlencoded: one name or value.
std::string formEncode(std::string_view utf8, TextEncoding encoding = TextEncoding::Utf8);
std::string formDecode(std::string_view encoded);

// Percent-decoding, of any bytes.
std::string percentDecode(std::string_view in);

} // namespace brokit::api
