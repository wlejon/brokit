#include "api/url_parser.h"

#include "api/idna.h"

#include <algorithm>
#include <array>
#include <cstring>

// The URL Standard's parser, state for state. It reads bytes: every code point
// it looks for is ASCII, and every other byte is percent-encoded as it is.

namespace brokit::api {

namespace {

bool isAlpha(int c) { return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z'); }
bool isDigit(int c) { return c >= '0' && c <= '9'; }
char lower(char c) { return c >= 'A' && c <= 'Z' ? static_cast<char>(c + 32) : c; }

int hexValue(int c) {
    if (c >= '0' && c <= '9') return c - '0';
    if (c >= 'a' && c <= 'f') return c - 'a' + 10;
    if (c >= 'A' && c <= 'F') return c - 'A' + 10;
    return -1;
}

std::string lowered(std::string_view s) {
    std::string out(s);
    for (char& c : out) c = lower(c);
    return out;
}

// ---- percent-encode sets -----------------------------------------------------

using ByteSet = std::array<bool, 256>;

ByteSet setOf(const ByteSet& base, std::string_view more) {
    ByteSet s = base;
    for (char c : more) s[static_cast<unsigned char>(c)] = true;
    return s;
}

struct EncodeSets {
    ByteSet c0{}, fragment, query, specialQuery, path, userinfo, form;
    EncodeSets() {
        for (int c = 0; c < 256; ++c) c0[static_cast<size_t>(c)] = c <= 0x1F || c > 0x7E;
        fragment = setOf(c0, " \"<>`");
        query = setOf(c0, " \"#<>");
        specialQuery = setOf(query, "'");
        path = setOf(query, "?^`{}");
        userinfo = setOf(path, "/:;=@[\\]|");
        form = setOf(userinfo, "$%&+,!'()~");
    }
};

const EncodeSets& sets() {
    static const EncodeSets s;
    return s;
}

void appendPercent(uint8_t b, std::string& out) {
    static constexpr char kHex[] = "0123456789ABCDEF";
    out += '%';
    out += kHex[b >> 4];
    out += kHex[b & 15];
}

void appendEncoded(char c, const ByteSet& set, std::string& out) {
    const uint8_t b = static_cast<uint8_t>(c);
    if (set[b]) appendPercent(b, out);
    else out += c;
}

std::string percentEncode(std::string_view in, const ByteSet& set) {
    std::string out;
    for (char c : in) appendEncoded(c, set, out);
    return out;
}

std::string percentEncodeAs(TextEncoding encoding, std::string_view in, const ByteSet& set, bool spaceAsPlus) {
    std::string out;
    encodeText(
        encoding, in,
        [&](uint8_t b) {
            if (spaceAsPlus && b == ' ') out += '+';
            else if (set[b]) appendPercent(b, out);
            else out += static_cast<char>(b);
        },
        [&](char32_t c) { out += "%26%23" + std::to_string(static_cast<uint32_t>(c)) + "%3B"; });
    return out;
}

// ---- schemes ----------------------------------------------------------------

// The default port of a special scheme, 0 for file, -1 for the others.
int defaultPort(std::string_view scheme) {
    if (scheme == "http" || scheme == "ws") return 80;
    if (scheme == "https" || scheme == "wss") return 443;
    if (scheme == "ftp") return 21;
    if (scheme == "file") return 0;
    return -1;
}

bool isSpecial(std::string_view scheme) { return defaultPort(scheme) >= 0; }

// ---- hosts --------------------------------------------------------------------

bool forbiddenHostByte(char c) {
    return c == 0 || std::strchr("\t\n\r #/:<>?@[\\]^|", c) != nullptr;
}

bool forbiddenDomainByte(char c) {
    const uint8_t b = static_cast<uint8_t>(c);
    return forbiddenHostByte(c) || b <= 0x1F || b == '%' || b == 0x7F;
}

// An IPv4 number, saturated: 2^40 stands for all that is too large.
std::optional<uint64_t> ipv4Number(std::string_view s) {
    if (s.empty()) return std::nullopt;
    unsigned radix = 10;
    if (s.size() >= 2 && s[0] == '0' && (s[1] == 'x' || s[1] == 'X')) { radix = 16; s.remove_prefix(2); }
    else if (s.size() >= 2 && s[0] == '0') { radix = 8; s.remove_prefix(1); }
    uint64_t v = 0;
    for (char c : s) {
        const int d = hexValue(c);
        if (d < 0 || static_cast<unsigned>(d) >= radix) return std::nullopt;
        v = std::min<uint64_t>(v * radix + static_cast<unsigned>(d), uint64_t{1} << 40);
    }
    return v;
}

std::vector<std::string_view> splitDots(std::string_view s) {
    std::vector<std::string_view> parts;
    for (size_t at = 0;;) {
        const size_t dot = s.find('.', at);
        parts.push_back(s.substr(at, dot == std::string_view::npos ? dot : dot - at));
        if (dot == std::string_view::npos) return parts;
        at = dot + 1;
    }
}

bool endsInNumber(std::string_view s) {
    auto parts = splitDots(s);
    if (parts.back().empty()) {
        if (parts.size() == 1) return false;
        parts.pop_back();
    }
    const std::string_view last = parts.back();
    if (!last.empty() && std::all_of(last.begin(), last.end(), [](char c) { return isDigit(c); })) return true;
    return ipv4Number(last).has_value();
}

std::optional<std::string> parseIpv4(std::string_view s) {
    auto parts = splitDots(s);
    if (parts.back().empty() && parts.size() > 1) parts.pop_back();
    if (parts.size() > 4) return std::nullopt;
    std::vector<uint64_t> numbers;
    for (std::string_view p : parts) {
        const auto n = ipv4Number(p);
        if (!n) return std::nullopt;
        numbers.push_back(*n);
    }
    for (size_t i = 0; i + 1 < numbers.size(); ++i) if (numbers[i] > 255) return std::nullopt;
    if (numbers.back() >= uint64_t{1} << (8 * (5 - numbers.size()))) return std::nullopt;
    uint64_t v = numbers.back();
    for (size_t i = 0; i + 1 < numbers.size(); ++i) v += numbers[i] << (8 * (3 - i));
    return std::to_string(v >> 24) + '.' + std::to_string((v >> 16) & 255) + '.' + std::to_string((v >> 8) & 255) + '.' +
           std::to_string(v & 255);
}

std::optional<std::string> parseIpv6(std::string_view s) {
    std::array<uint16_t, 8> address{};
    int piece = 0, compress = -1;
    size_t p = 0;
    auto at = [&](size_t i) -> int { return i < s.size() ? static_cast<unsigned char>(s[i]) : -1; };
    if (at(p) == ':') {
        if (at(p + 1) != ':') return std::nullopt;
        p += 2;
        compress = ++piece;
    }
    while (at(p) != -1) {
        if (piece == 8) return std::nullopt;
        if (at(p) == ':') {
            if (compress != -1) return std::nullopt;
            ++p;
            compress = ++piece;
            continue;
        }
        unsigned value = 0, length = 0;
        while (length < 4 && hexValue(at(p)) >= 0) {
            value = value * 16 + static_cast<unsigned>(hexValue(at(p)));
            ++p;
            ++length;
        }
        if (at(p) == '.') {
            if (length == 0) return std::nullopt;
            p -= length;
            if (piece > 6) return std::nullopt;
            int seen = 0;
            while (at(p) != -1) {
                int part = -1;
                if (seen > 0) {
                    if (at(p) != '.' || seen >= 4) return std::nullopt;
                    ++p;
                }
                if (!isDigit(at(p))) return std::nullopt;
                while (isDigit(at(p))) {
                    const int n = at(p) - '0';
                    if (part == -1) part = n;
                    else if (part == 0) return std::nullopt;
                    else part = part * 10 + n;
                    if (part > 255) return std::nullopt;
                    ++p;
                }
                auto& to = address[static_cast<size_t>(piece)];
                to = static_cast<uint16_t>(to * 0x100 + part);
                ++seen;
                if (seen == 2 || seen == 4) ++piece;
            }
            if (seen != 4) return std::nullopt;
            break;
        }
        if (at(p) == ':') {
            ++p;
            if (at(p) == -1) return std::nullopt;
        } else if (at(p) != -1) {
            return std::nullopt;
        }
        address[static_cast<size_t>(piece++)] = static_cast<uint16_t>(value);
    }
    if (compress != -1) {
        int swaps = piece - compress;
        piece = 7;
        while (piece != 0 && swaps > 0) {
            std::swap(address[static_cast<size_t>(piece)], address[static_cast<size_t>(compress + swaps - 1)]);
            --piece;
            --swaps;
        }
    } else if (piece != 8) {
        return std::nullopt;
    }

    // The longest run of zeroes, of two or more, is "::".
    size_t bestAt = 8, bestLength = 1;
    for (size_t i = 0; i < 8;) {
        size_t end = i;
        while (end < 8 && address[end] == 0) ++end;
        if (end - i > bestLength) { bestAt = i; bestLength = end - i; }
        i = end + 1;
    }
    std::string out = "[";
    for (size_t i = 0; i < 8; ++i) {
        if (i == bestAt) {
            out += i == 0 ? "::" : ":";
            i += bestLength - 1;
            continue;
        }
        static constexpr char kHex[] = "0123456789abcdef";
        bool started = false;
        for (int shift = 12; shift >= 0; shift -= 4) {
            const int d = (address[i] >> shift) & 15;
            if (d || started || shift == 0) { out += kHex[d]; started = true; }
        }
        if (i != 7) out += ':';
    }
    return out + ']';
}

std::optional<std::string> parseHost(std::string_view input, bool opaque) {
    if (!input.empty() && input.front() == '[') {
        if (input.back() != ']') return std::nullopt;
        return parseIpv6(input.substr(1, input.size() - 2));
    }
    if (opaque) {
        if (std::any_of(input.begin(), input.end(), forbiddenHostByte)) return std::nullopt;
        return percentEncode(input, sets().c0);
    }
    std::string domain = percentDecode(input);
    const bool ascii = std::all_of(domain.begin(), domain.end(), [](char c) { return static_cast<uint8_t>(c) < 0x80; });
    if (ascii) domain = lowered(domain);
    // An ASCII domain with no punycode in it is itself.
    if (!ascii || domain.starts_with("xn--") || domain.find(".xn--") != std::string::npos) {
        auto mapped = domainToAscii(ascii ? domain : repairUtf8(domain));
        if (!mapped) return std::nullopt;
        domain = std::move(*mapped);
    }
    if (domain.empty() || std::any_of(domain.begin(), domain.end(), forbiddenDomainByte)) return std::nullopt;
    if (endsInNumber(domain)) return parseIpv4(domain);
    return domain;
}

// ---- paths --------------------------------------------------------------------

bool isDriveLetter(std::string_view s) { return s.size() == 2 && isAlpha(s[0]) && (s[1] == ':' || s[1] == '|'); }

bool startsWithDriveLetter(std::string_view s) {
    return s.size() >= 2 && isDriveLetter(s.substr(0, 2)) &&
           (s.size() == 2 || s[2] == '/' || s[2] == '\\' || s[2] == '?' || s[2] == '#');
}

bool isSingleDot(std::string_view s) { return s == "." || lowered(s) == "%2e"; }

bool isDoubleDot(std::string_view s) {
    if (s == "..") return true;
    const std::string l = lowered(s);
    return l == ".%2e" || l == "%2e." || l == "%2e%2e";
}

void shortenPath(UrlRecord& url) {
    if (url.scheme == "file" && url.path.size() == 1 && url.path[0].size() == 2 && isAlpha(url.path[0][0]) &&
        url.path[0][1] == ':')
        return;
    if (!url.path.empty()) url.path.pop_back();
}

bool hasCredentials(const UrlRecord& url) { return !url.username.empty() || !url.password.empty(); }

bool cannotHaveCredentialsOrPort(const UrlRecord& url) {
    return !url.host || url.host->empty() || url.scheme == "file";
}

// ---- the parser ---------------------------------------------------------------

enum class State {
    None, SchemeStart, Scheme, NoScheme, SpecialRelativeOrAuthority, PathOrAuthority, Relative, RelativeSlash,
    SpecialAuthoritySlashes, SpecialAuthorityIgnoreSlashes, Authority, Host, Hostname, Port, File, FileSlash,
    FileHost, PathStart, Path, OpaquePath, Query, Fragment,
};

// False for a failure. With an override, `url` is changed by no more than what
// the setter's part is.
bool run(std::string_view given, const UrlRecord* base, TextEncoding queryEncoding, UrlRecord& url,
         State override = State::None) {
    std::string input;
    if (override == State::None) {
        auto trimmed = [](char c) { return static_cast<unsigned char>(c) <= 0x20; };
        while (!given.empty() && trimmed(given.front())) given.remove_prefix(1);
        while (!given.empty() && trimmed(given.back())) given.remove_suffix(1);
    }
    for (char c : given) if (c != '\t' && c != '\n' && c != '\r') input += c;

    const bool overridden = override != State::None;
    State state = overridden ? override : State::SchemeStart;
    std::string buffer;
    bool atSignSeen = false, insideBrackets = false, passwordTokenSeen = false;
    const EncodeSets& set = sets();
    const auto size = static_cast<ptrdiff_t>(input.size());

    for (ptrdiff_t p = 0;; ++p) {
        const int c = p < size ? static_cast<unsigned char>(input[static_cast<size_t>(p)]) : -1;
        const char ch = static_cast<char>(c);
        const std::string_view here = std::string_view(input).substr(static_cast<size_t>(std::min(p, size)));
        const bool backslash = c == '\\' && isSpecial(url.scheme);
        const bool delimiter = c == -1 || c == '/' || c == '?' || c == '#' || backslash;

        switch (state) {
            case State::SchemeStart:
                if (isAlpha(c)) {
                    buffer += lower(ch);
                    state = State::Scheme;
                } else if (!overridden) {
                    state = State::NoScheme;
                    --p;
                } else {
                    return false;
                }
                break;

            case State::Scheme:
                if (isAlpha(c) || isDigit(c) || c == '+' || c == '-' || c == '.') {
                    buffer += lower(ch);
                } else if (c == ':') {
                    if (overridden) {
                        if (isSpecial(url.scheme) != isSpecial(buffer)) return true;
                        if ((hasCredentials(url) || url.port) && buffer == "file") return true;
                        if (url.scheme == "file" && (!url.host || url.host->empty())) return true;
                        url.scheme = buffer;
                        if (url.port && *url.port == defaultPort(url.scheme)) url.port.reset();
                        return true;
                    }
                    url.scheme = buffer;
                    buffer.clear();
                    if (url.scheme == "file") {
                        state = State::File;
                    } else if (isSpecial(url.scheme)) {
                        state = base && base->scheme == url.scheme ? State::SpecialRelativeOrAuthority
                                                                   : State::SpecialAuthoritySlashes;
                    } else if (here.size() > 1 && here[1] == '/') {
                        state = State::PathOrAuthority;
                        ++p;
                    } else {
                        url.opaquePath = true;
                        url.path = {""};
                        state = State::OpaquePath;
                    }
                } else if (!overridden) {
                    buffer.clear();
                    state = State::NoScheme;
                    p = -1;
                } else {
                    return false;
                }
                break;

            case State::NoScheme:
                if (!base || (base->opaquePath && c != '#')) return false;
                if (base->opaquePath) {
                    url.scheme = base->scheme;
                    url.opaquePath = true;
                    url.path = base->path;
                    url.query = base->query;
                    url.fragment = "";
                    state = State::Fragment;
                } else {
                    state = base->scheme == "file" ? State::File : State::Relative;
                    --p;
                }
                break;

            case State::SpecialRelativeOrAuthority:
                if (here.starts_with("//")) {
                    state = State::SpecialAuthorityIgnoreSlashes;
                    ++p;
                } else {
                    state = State::Relative;
                    --p;
                }
                break;

            case State::PathOrAuthority:
                if (c == '/') {
                    state = State::Authority;
                } else {
                    state = State::Path;
                    --p;
                }
                break;

            case State::Relative:
                url.scheme = base->scheme;
                if (c == '/') {
                    state = State::RelativeSlash;
                } else if (c == '\\' && isSpecial(url.scheme)) {
                    state = State::RelativeSlash;
                } else {
                    url.username = base->username;
                    url.password = base->password;
                    url.host = base->host;
                    url.port = base->port;
                    url.path = base->path;
                    url.query = base->query;
                    if (c == '?') {
                        url.query = "";
                        state = State::Query;
                    } else if (c == '#') {
                        url.fragment = "";
                        state = State::Fragment;
                    } else if (c != -1) {
                        url.query.reset();
                        shortenPath(url);
                        state = State::Path;
                        --p;
                    }
                }
                break;

            case State::RelativeSlash:
                if (isSpecial(url.scheme) && (c == '/' || c == '\\')) {
                    state = State::SpecialAuthorityIgnoreSlashes;
                } else if (c == '/') {
                    state = State::Authority;
                } else {
                    url.username = base->username;
                    url.password = base->password;
                    url.host = base->host;
                    url.port = base->port;
                    state = State::Path;
                    --p;
                }
                break;

            case State::SpecialAuthoritySlashes:
                state = State::SpecialAuthorityIgnoreSlashes;
                if (here.starts_with("//")) ++p;
                else --p;
                break;

            case State::SpecialAuthorityIgnoreSlashes:
                if (c != '/' && c != '\\') {
                    state = State::Authority;
                    --p;
                }
                break;

            case State::Authority:
                if (c == '@') {
                    if (atSignSeen) buffer.insert(0, "%40");
                    atSignSeen = true;
                    for (char b : buffer) {
                        if (b == ':' && !passwordTokenSeen) passwordTokenSeen = true;
                        else appendEncoded(b, set.userinfo, passwordTokenSeen ? url.password : url.username);
                    }
                    buffer.clear();
                } else if (delimiter) {
                    if (atSignSeen && buffer.empty()) return false;
                    p -= static_cast<ptrdiff_t>(buffer.size()) + 1;
                    buffer.clear();
                    state = State::Host;
                } else {
                    buffer += ch;
                }
                break;

            case State::Host:
            case State::Hostname:
                if (overridden && url.scheme == "file") {
                    --p;
                    state = State::FileHost;
                } else if (c == ':' && !insideBrackets) {
                    if (buffer.empty() || override == State::Hostname) return false;
                    auto host = parseHost(buffer, !isSpecial(url.scheme));
                    if (!host) return false;
                    url.host = std::move(host);
                    buffer.clear();
                    state = State::Port;
                } else if (delimiter) {
                    --p;
                    if (isSpecial(url.scheme) && buffer.empty()) return false;
                    if (overridden && buffer.empty() && (hasCredentials(url) || url.port)) return false;
                    auto host = parseHost(buffer, !isSpecial(url.scheme));
                    if (!host) return false;
                    url.host = std::move(host);
                    buffer.clear();
                    state = State::PathStart;
                    if (overridden) return true;
                } else {
                    if (c == '[') insideBrackets = true;
                    if (c == ']') insideBrackets = false;
                    buffer += ch;
                }
                break;

            case State::Port:
                if (isDigit(c)) {
                    buffer += ch;
                } else if (delimiter || overridden) {
                    if (!buffer.empty()) {
                        unsigned port = 0;
                        for (char d : buffer) {
                            port = port * 10 + static_cast<unsigned>(d - '0');
                            if (port > 65535) return false;
                        }
                        if (static_cast<int>(port) == defaultPort(url.scheme)) url.port.reset();
                        else url.port = static_cast<uint16_t>(port);
                        buffer.clear();
                        if (overridden) return true;
                    }
                    if (overridden) return false;
                    state = State::PathStart;
                    --p;
                } else {
                    return false;
                }
                break;

            case State::File:
                url.scheme = "file";
                url.host = "";
                if (c == '/' || c == '\\') {
                    state = State::FileSlash;
                } else if (base && base->scheme == "file") {
                    url.host = base->host;
                    url.path = base->path;
                    url.query = base->query;
                    if (c == '?') {
                        url.query = "";
                        state = State::Query;
                    } else if (c == '#') {
                        url.fragment = "";
                        state = State::Fragment;
                    } else if (c != -1) {
                        url.query.reset();
                        if (!startsWithDriveLetter(here)) shortenPath(url);
                        else url.path.clear();
                        state = State::Path;
                        --p;
                    }
                } else {
                    state = State::Path;
                    --p;
                }
                break;

            case State::FileSlash:
                if (c == '/' || c == '\\') {
                    state = State::FileHost;
                } else {
                    if (base && base->scheme == "file") {
                        url.host = base->host;
                        if (!startsWithDriveLetter(here) && !base->path.empty() && isDriveLetter(base->path[0]) &&
                            base->path[0][1] == ':')
                            url.path.push_back(base->path[0]);
                    }
                    state = State::Path;
                    --p;
                }
                break;

            case State::FileHost:
                if (c == -1 || c == '/' || c == '\\' || c == '?' || c == '#') {
                    --p;
                    if (!overridden && isDriveLetter(buffer)) {
                        state = State::Path;   // (which takes the buffer)
                    } else if (buffer.empty()) {
                        url.host = "";
                        if (overridden) return true;
                        state = State::PathStart;
                    } else {
                        auto host = parseHost(buffer, !isSpecial(url.scheme));
                        if (!host) return false;
                        if (*host == "localhost") host->clear();
                        url.host = std::move(host);
                        if (overridden) return true;
                        buffer.clear();
                        state = State::PathStart;
                    }
                } else {
                    buffer += ch;
                }
                break;

            case State::PathStart:
                if (isSpecial(url.scheme)) {
                    state = State::Path;
                    if (c != '/' && c != '\\') --p;
                } else if (!overridden && c == '?') {
                    url.query = "";
                    state = State::Query;
                } else if (!overridden && c == '#') {
                    url.fragment = "";
                    state = State::Fragment;
                } else if (c != -1) {
                    state = State::Path;
                    if (c != '/') --p;
                } else if (overridden && !url.host) {
                    url.path.push_back("");
                }
                break;

            case State::Path:
                if (c == -1 || c == '/' || backslash || (!overridden && (c == '?' || c == '#'))) {
                    const bool slash = c == '/' || backslash;
                    if (isDoubleDot(buffer)) {
                        shortenPath(url);
                        if (!slash) url.path.push_back("");
                    } else if (isSingleDot(buffer)) {
                        if (!slash) url.path.push_back("");
                    } else {
                        if (url.scheme == "file" && url.path.empty() && isDriveLetter(buffer)) buffer[1] = ':';
                        url.path.push_back(buffer);
                    }
                    buffer.clear();
                    if (c == '?') {
                        url.query = "";
                        state = State::Query;
                    } else if (c == '#') {
                        url.fragment = "";
                        state = State::Fragment;
                    }
                } else {
                    appendEncoded(ch, set.path, buffer);
                }
                break;

            case State::OpaquePath:
                if (c == '?') {
                    url.query = "";
                    state = State::Query;
                } else if (c == '#') {
                    url.fragment = "";
                    state = State::Fragment;
                } else if (c == ' ') {
                    url.path[0] += here.size() > 1 && (here[1] == '?' || here[1] == '#') ? "%20" : " ";
                } else if (c != -1) {
                    appendEncoded(ch, set.c0, url.path[0]);
                }
                break;

            case State::Query:
                if (c == -1 || (!overridden && c == '#')) {
                    // (A document's encoding is not for ws and wss.)
                    const TextEncoding encoding =
                        !isSpecial(url.scheme) || url.scheme == "ws" || url.scheme == "wss" ? TextEncoding::Utf8 : queryEncoding;
                    const ByteSet& querySet = isSpecial(url.scheme) ? set.specialQuery : set.query;
                    *url.query += encoding == TextEncoding::Utf8 ? percentEncode(buffer, querySet)
                                                                 : percentEncodeAs(encoding, buffer, querySet, false);
                    buffer.clear();
                    if (c == '#') {
                        url.fragment = "";
                        state = State::Fragment;
                    }
                } else {
                    buffer += ch;
                }
                break;

            case State::Fragment:
                if (c != -1) appendEncoded(ch, set.fragment, *url.fragment);
                break;

            case State::None: return false;
        }
        // (A state that stepped back at the end looks at the end again.)
        if (p >= size) return true;
    }
}

} // namespace

// ---- serializing ----------------------------------------------------------------

bool UrlRecord::special() const { return isSpecial(scheme); }

std::string UrlRecord::pathname() const {
    if (opaquePath) return path.empty() ? std::string() : path[0];
    std::string out;
    for (const std::string& segment : path) { out += '/'; out += segment; }
    return out;
}

std::string UrlRecord::hostWithPort() const {
    if (!host) return {};
    return port ? *host + ':' + std::to_string(*port) : *host;
}

std::string UrlRecord::href(bool withoutFragment) const {
    std::string out = scheme + ':';
    if (host) {
        out += "//";
        if (hasCredentials(*this)) {
            out += username;
            if (!password.empty()) out += ':' + password;
            out += '@';
        }
        out += hostWithPort();
    } else if (!opaquePath && path.size() > 1 && path[0].empty()) {
        out += "/.";
    }
    out += pathname();
    if (query) out += '?' + *query;
    if (!withoutFragment && fragment) out += '#' + *fragment;
    return out;
}

std::string UrlRecord::origin() const {
    if (scheme == "blob") {
        const auto inner = parseUrl(pathname());
        if (!inner || (inner->scheme != "http" && inner->scheme != "https")) return "null";
        return inner->origin();
    }
    // (bro: is a page's own scheme in its runtime, and has an origin there.)
    if ((special() && scheme != "file") || (scheme == "bro" && host)) return scheme + "://" + hostWithPort();
    return "null";
}

std::optional<UrlRecord> parseUrl(std::string_view input, const UrlRecord* base, TextEncoding queryEncoding) {
    UrlRecord url;
    if (!run(input, base, queryEncoding, url)) return std::nullopt;
    return url;
}

std::optional<std::string> resolveUrlString(std::string_view input, std::string_view base, TextEncoding queryEncoding) {
    std::optional<UrlRecord> parsedBase;
    if (!base.empty() && !(parsedBase = parseUrl(base))) return std::nullopt;
    const auto url = parseUrl(input, parsedBase ? &*parsedBase : nullptr, queryEncoding);
    return url ? std::optional(url->href()) : std::nullopt;
}

// ---- the class's parts ------------------------------------------------------------

std::optional<std::string> urlPart(const UrlRecord& url, std::string_view part) {
    if (part == "href") return url.href();
    if (part == "origin") return url.origin();
    if (part == "protocol") return url.scheme + ':';
    if (part == "username") return url.username;
    if (part == "password") return url.password;
    if (part == "host") return url.hostWithPort();
    if (part == "hostname") return url.host.value_or("");
    if (part == "port") return url.port ? std::to_string(*url.port) : std::string();
    if (part == "pathname") return url.pathname();
    if (part == "search") return url.query && !url.query->empty() ? '?' + *url.query : std::string();
    if (part == "hash") return url.fragment && !url.fragment->empty() ? '#' + *url.fragment : std::string();
    return std::nullopt;
}

bool setUrlPart(UrlRecord& url, std::string_view part, std::string_view value, TextEncoding queryEncoding) {
    // Run on a copy, so what fails halfway leaves nothing.
    auto parse = [&](std::string_view input, State state) {
        UrlRecord changed = url;
        if (run(input, nullptr, queryEncoding, changed, state)) url = std::move(changed);
    };
    if (part == "protocol") {
        parse(std::string(value) + ':', State::SchemeStart);
    } else if (part == "username" || part == "password") {
        if (cannotHaveCredentialsOrPort(url)) return true;
        (part == "username" ? url.username : url.password) = percentEncode(value, sets().userinfo);
    } else if (part == "host" || part == "hostname") {
        if (url.opaquePath) return true;
        if (part == "hostname") { parse(value, State::Hostname); return true; }
        // "host:port" sets the host even when the port is not one.
        UrlRecord changed = url;
        const bool ok = run(value, nullptr, queryEncoding, changed, State::Host);
        if (ok || changed.host != url.host) url = std::move(changed);
    } else if (part == "port") {
        if (cannotHaveCredentialsOrPort(url)) return true;
        if (value.empty()) url.port.reset();
        else parse(value, State::Port);
    } else if (part == "pathname") {
        if (url.opaquePath) return true;
        url.path.clear();
        run(value, nullptr, queryEncoding, url, State::PathStart);
    } else if (part == "search" || part == "hash") {
        const bool search = part == "search";
        auto& to = search ? url.query : url.fragment;
        if (value.empty()) { to.reset(); return true; }
        if (value.front() == (search ? '?' : '#')) value.remove_prefix(1);
        to = "";
        run(value, nullptr, queryEncoding, url, search ? State::Query : State::Fragment);
    } else {
        return false;
    }
    return true;
}

// ---- application/x-www-form-urlencoded ----------------------------------------------

std::string formEncode(std::string_view utf8, TextEncoding encoding) {
    return percentEncodeAs(encoding, utf8, sets().form, true);
}

std::string percentDecode(std::string_view in) {
    std::string out;
    out.reserve(in.size());
    for (size_t i = 0; i < in.size(); ++i) {
        if (in[i] == '%' && i + 2 < in.size() &&hexValue(static_cast<unsigned char>(in[i + 1])) >= 0 &&
            hexValue(static_cast<unsigned char>(in[i + 2])) >= 0) {
            out += static_cast<char>(hexValue(static_cast<unsigned char>(in[i + 1])) * 16 +
                                     hexValue(static_cast<unsigned char>(in[i + 2])));
            i += 2;
        } else {
            out += in[i];
        }
    }
    return out;
}

std::string formDecode(std::string_view encoded) {
    std::string s(encoded);
    std::replace(s.begin(), s.end(), '+', ' ');
    return repairUtf8(percentDecode(s));
}

} // namespace brokit::api
