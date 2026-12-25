#include "api/api.h"
#include "api/arg_reader.h"
#include "api/idna.h"
#include "api/text_codec.h"
#include "api/url_parser.h"
#include "api/web_natives.h"
#include "embed/embed.h"

#include <string>

extern "C" void bronze_webidl_main();
extern "C" void bronze_url_class_main();
extern "C" void bronze_url_pattern_main();
extern "C" void bronze_url_main();

namespace brokit::api {

namespace {

std::string usvAt(std::span<const Value> a, size_t i) {
    std::string s = strAt(a, i);
    scrubSurrogates(s);
    return s;
}

// The parts of a URL as url_class.js reads them, a line each (no part of a
// URL has a line end in it).
Value partsOf(const UrlRecord& url) {
    std::string out = url.href();
    for (const char* part : {"origin", "protocol", "username", "password", "host", "hostname", "port", "pathname",
                             "search", "hash"}) {
        out += '\n';
        out += urlPart(url, part).value_or("");
    }
    return ev::fromUtf8(out);
}

// urlParse(url, base?) -> the parts, or null
Value urlParse(Value, std::span<const Value> a) {
    std::optional<UrlRecord> base;
    if (hasArg(a, 1) && !(base = parseUrl(usvAt(a, 1)))) return ev::null();
    const auto url = parseUrl(usvAt(a, 0), base ? &*base : nullptr);
    return url ? partsOf(*url) : ev::null();
}

// urlSet(href, part, value) -> the parts
Value urlSet(Value, std::span<const Value> a) {
    auto url = parseUrl(usvAt(a, 0));
    if (!url) return ev::throwTypeError("urlSet: not a URL");
    setUrlPart(*url, strAt(a, 1), usvAt(a, 2));
    return partsOf(*url);
}

// urlCanonical(kind, value, protocol) -> what the parser makes of one part of
// a URL (url_pattern.js), or null
Value urlCanonical(Value, std::span<const Value> a) {
    const std::string kind = strAt(a, 0), value = usvAt(a, 1);
    if (value.empty()) return ev::fromUtf8("");
    if (kind == "protocol") {
        const auto url = parseUrl(value + "://dummy.invalid/");
        return url ? ev::fromUtf8(url->scheme) : ev::null();
    }
    if (kind == "opaque-pathname") {
        const auto url = parseUrl("data:" + value);
        return url ? ev::fromUtf8(url->pathname()) : ev::null();
    }
    if (kind == "port") {
        // (A scheme's own port is none.)
        const std::string protocol = strAt(a, 2);
        const auto url = parseUrl((protocol.empty() ? "none" : protocol) + "://dummy.invalid:" + value + '/');
        return url && url->path.size() == 1 ? ev::fromUtf8(*urlPart(*url, "port")) : ev::null();
    }
    auto url = parseUrl("https://dummy.invalid/");
    if (kind == "hostname") {
        if (value.find_first_of("/?#\\:") != std::string::npos && value.front() != '[') return ev::null();
        url->host.reset();
        setUrlPart(*url, "hostname", value);
        return url->host ? ev::fromUtf8(*url->host) : ev::null();
    }
    if (kind == "pathname") {
        // A pattern's part need not start with a slash: one is added, and taken off again.
        const bool slash = value.front() == '/';
        setUrlPart(*url, "pathname", slash ? value : "/-" + value);
        return ev::fromUtf8(url->pathname().substr(slash ? 0 : 2));
    }
    setUrlPart(*url, kind, kind == "search" ? '?' + value : kind == "hash" ? '#' + value : value);
    const std::string part = urlPart(*url, kind).value_or("");
    return ev::fromUtf8((kind == "search" || kind == "hash") && !part.empty() ? part.substr(1) : part);
}

} // namespace

void installURL() {
    defineWebNative("urlParse", urlParse, 2);
    defineWebNative("urlSet", urlSet, 3);
    defineWebNative("urlCanonical", urlCanonical, 3);
    defineWebNative("formEncode", [](Value, std::span<const Value> a) { return ev::fromUtf8(formEncode(usvAt(a, 0))); }, 1);
    defineWebNative("formDecode", [](Value, std::span<const Value> a) { return ev::fromUtf8(formDecode(usvAt(a, 0))); }, 1);
    defineWebNative("domainToAscii", [](Value, std::span<const Value> a) {
        const auto url = parseUrl("ws://" + usvAt(a, 0));
        return ev::fromUtf8(url && url->host ? *url->host : std::string());
    }, 1);
    defineWebNative("domainToUnicode", [](Value, std::span<const Value> a) {
        const auto url = parseUrl("ws://" + usvAt(a, 0));
        return ev::fromUtf8(url && url->host ? domainToUnicode(*url->host).value_or(*url->host) : std::string());
    }, 1);

    bronze::embed::runEntry(bronze_webidl_main);
    bronze::embed::runEntry(bronze_url_class_main);
    bronze::embed::runEntry(bronze_url_pattern_main);
    bronze::embed::runEntry(bronze_url_main);
}

} // namespace brokit::api
