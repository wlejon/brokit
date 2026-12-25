// Tar: the headers of Unix version 7, ustar, GNU (long names, large numbers,
// sparse files) and pax, in any mixture.

#include "compress/archive.h"

#include <algorithm>
#include <array>
#include <charconv>
#include <cstdio>
#include <map>

namespace brokit::compress {

namespace {

constexpr size_t kBlock = 512, kMostExtra = 8 * 1024 * 1024;
using Block = std::array<uint8_t, kBlock>;

std::string text(const Block& b, size_t from, size_t size) {
    const auto begin = b.begin() + std::ptrdiff_t(from), end = begin + std::ptrdiff_t(size);
    return std::string(begin, std::find(begin, end, uint8_t(0)));
}

// Octal digits, or the bytes of a large number after a first one of 0x80 (or 0xFF, for less than zero).
bool number(const Block& b, size_t from, size_t size, int64_t& v) {
    if (b[from] & 0x80) {
        const bool negative = b[from] & 0x40;
        uint64_t n = negative ? ~uint64_t{0} : 0;
        for (size_t k = 0; k < size; ++k) {
            const uint8_t byte = k ? b[from + k] : uint8_t(negative ? b[from] : b[from] & 0x7F);
            if (n >> 55 != (negative ? 0x1FFu : 0u)) return false;
            n = n << 8 | byte;
        }
        v = int64_t(n);
        return true;
    }
    uint64_t n = 0;
    size_t k = 0;
    while (k < size && b[from + k] == ' ') ++k;
    for (; k < size && b[from + k] >= '0' && b[from + k] <= '7'; ++k) {
        if (n >> 60) return false;
        n = n << 3 | uint64_t(b[from + k] - '0');
    }
    if (k < size && b[from + k] && b[from + k] != ' ') return false;
    v = int64_t(n);
    return true;
}

bool decimal(std::string_view s, uint64_t& v) {
    const auto r = std::from_chars(s.data(), s.data() + s.size(), v);
    return r.ec == std::errc{} && r.ptr == s.data() + s.size();
}
// Seconds with a fraction. (Not every library's from_chars takes doubles.)
double seconds(std::string_view s) {
    const bool negative = s.starts_with('-');
    if (negative) s.remove_prefix(1);
    double v = 0, unit = 0;
    for (char c : s) {
        if (c == '.' && !unit) {
            unit = 1;
        } else if (c < '0' || c > '9') {
            return 0;
        } else if (unit) {
            v += (c - '0') * (unit /= 10);
        } else {
            v = v * 10 + (c - '0');
        }
    }
    return negative ? -v : v;
}

using Extra = std::map<std::string, std::string, std::less<>>;

class TarReader final : public ArchiveReader {
public:
    explicit TarReader(std::unique_ptr<Source> source) : source_(std::move(source)) {}
    const char* format() const override { return "tar"; }

    bool next(ArchiveEntry& entry) override {
        if (!error_.empty() || over_) return false;
        if (!skip(left_ + padding_)) return false;
        left_ = padding_ = 0;
        pieces_.clear();
        piece_ = 0;
        at_ = 0;
        extra_.clear();
        std::string longName, longLink;
        for (;;) {
            Block b;
            if (!header(b)) return false;
            const char type = char(b[156]);
            int64_t size = 0;
            if (!number(b, 124, 12, size) || size < 0) return fail("the tar file is damaged: an entry has no size");
            if (type == 'x' || type == 'X' || type == 'g' || type == 'L' || type == 'K') {
                std::string content;
                if (!whole(uint64_t(size), content)) return false;
                if (type == 'L' || type == 'K') {
                    content.resize(std::min(content.find('\0'), content.size()));
                    (type == 'L' ? longName : longLink) = std::move(content);
                } else if (!records(content, type == 'g' ? global_ : extra_)) {
                    return fail("the tar file is damaged: an extended header cannot be read");
                }
                continue;
            }
            if (type == 'V') {   // a volume's name
                if (!skip(rounded(uint64_t(size)))) return false;
                continue;
            }
            if (type == 'M' || type == 'N') return fail("the tar file has parts of a kind that cannot be read");
            return begin(b, type, uint64_t(size), longName, longLink, entry);
        }
    }

    size_t read(std::span<uint8_t> to) override {
        size_t done = 0;
        while (done < to.size() && at_ < size_ && error_.empty()) {
            // What is between the pieces of a sparse file is zeros.
            while (piece_ < pieces_.size() && at_ >= pieces_[piece_].from + pieces_[piece_].size) ++piece_;
            const bool data = piece_ < pieces_.size() && at_ >= pieces_[piece_].from;
            const uint64_t until = data                       ? pieces_[piece_].from + pieces_[piece_].size
                                   : piece_ < pieces_.size() ? pieces_[piece_].from
                                                             : size_;
            const size_t n = size_t(std::min<uint64_t>(to.size() - done, until - at_));
            if (data) {
                if (!exactly(to.subspan(done, n))) break;
                left_ -= n;
            } else {
                std::fill_n(to.begin() + std::ptrdiff_t(done), n, uint8_t(0));
            }
            done += n;
            at_ += n;
        }
        return done;
    }

private:
    struct Piece {
        uint64_t from, size;
    };
    static uint64_t rounded(uint64_t n) { return (n + kBlock - 1) & ~uint64_t{kBlock - 1}; }

    bool cut() { return fail(source_->error().empty() ? "the tar file is cut short" : source_->error()); }
    bool exactly(std::span<uint8_t> to) { return source_->read(to) == to.size() || cut(); }
    bool skip(uint64_t n) {
        std::array<uint8_t, 16384> waste;
        while (n) {
            const size_t some = size_t(std::min<uint64_t>(n, waste.size()));
            if (!exactly({waste.data(), some})) return false;
            n -= some;
        }
        return true;
    }
    bool whole(uint64_t size, std::string& content) {
        if (size > kMostExtra) return fail("the tar file has a header that is too large");
        content.resize(size_t(size));
        return exactly({reinterpret_cast<uint8_t*>(content.data()), content.size()}) && skip(rounded(size) - size);
    }

    // The next header with something in it. Two empty ones are the end, and so is where the file ends.
    bool header(Block& b) {
        for (int empty = 0;;) {
            const size_t n = source_->read(b);
            if (!n && source_->error().empty() && first_) return fail("this is no archive");
            if (!n && source_->error().empty()) {
                over_ = true;
                return false;
            }
            if (n < b.size()) return first_ && source_->error().empty() ? fail("this is no archive") : cut();
            if (std::all_of(b.begin(), b.end(), [](uint8_t v) { return v == 0; })) {
                if (++empty < 2) continue;
                over_ = true;
                return false;
            }
            int64_t said = 0;
            uint32_t sum = 0;
            int32_t old = 0;   // (some old programs added up signed bytes)
            for (size_t k = 0; k < b.size(); ++k) {
                const uint8_t v = k >= 148 && k < 156 ? uint8_t(' ') : b[k];
                sum += v;
                old += int8_t(v);
            }
            if (!number(b, 148, 8, said) || (said != int64_t(sum) && said != int64_t(old))) {
                return fail(first_ ? "this is no archive" : "the tar file is damaged: a header's checksum does not match");
            }
            first_ = false;
            return true;
        }
    }

    // "length key=value\n", over and over.
    static bool records(std::string_view s, Extra& to) {
        uint64_t offset = 0;
        std::string map;
        while (!s.empty() && s.front()) {
            const size_t space = s.find(' ');
            uint64_t length = 0;
            if (space == std::string_view::npos || !decimal(s.substr(0, space), length)) return false;
            if (length < space + 3 || length > s.size() || s[size_t(length) - 1] != '\n') return false;
            const std::string_view record = s.substr(space + 1, size_t(length) - space - 2);
            s.remove_prefix(size_t(length));
            const size_t equals = record.find('=');
            if (equals == std::string_view::npos) return false;
            const std::string key(record.substr(0, equals));
            const std::string_view value = record.substr(equals + 1);
            // (The first version of GNU's sparse files repeats these two.)
            if (key == "GNU.sparse.offset") {
                if (!decimal(value, offset)) return false;
            } else if (key == "GNU.sparse.numbytes") {
                map += (map.empty() ? "" : ",") + std::to_string(offset) + "," + std::string(value);
            } else {
                to[key] = value;
            }
        }
        if (!map.empty()) to["GNU.sparse.map"] = map;
        return true;
    }
    // An empty value takes back what a header for all files said.
    const std::string* find(std::string_view key) const {
        for (const Extra* e : {&extra_, &global_}) {
            if (const auto at = e->find(key); at != e->end()) return at->second.empty() ? nullptr : &at->second;
        }
        return nullptr;
    }

    bool begin(const Block& b, char type, uint64_t size, std::string& longName, std::string& longLink, ArchiveEntry& entry) {
        entry = {};
        const bool ustar = std::equal(b.begin() + 257, b.begin() + 262, "ustar"), gnu = ustar && b[262] == ' ';
        entry.path = text(b, 0, 100);
        if (ustar && !gnu) {
            // (The star program has its times where the prefix ends.)
            const bool star = std::equal(b.begin() + 508, b.begin() + 511, "tar");
            if (const std::string prefix = text(b, 345, star ? 131 : 155); !prefix.empty()) entry.path = prefix + "/" + entry.path;
        }
        entry.target = text(b, 157, 100);
        if (!longName.empty()) entry.path = std::move(longName);
        if (!longLink.empty()) entry.target = std::move(longLink);
        int64_t v = 0;
        if (number(b, 100, 8, v)) entry.mode = uint32_t(v) & 07777;
        if (number(b, 108, 8, v)) entry.uid = uint32_t(v);
        if (number(b, 116, 8, v)) entry.gid = uint32_t(v);
        if (number(b, 136, 12, v)) entry.modified = double(v);
        if (ustar) {
            entry.user = text(b, 265, 32);
            entry.group = text(b, 297, 32);
        }
        uint64_t n = 0;
        if (const auto* s = find("path")) entry.path = *s;
        if (const auto* s = find("linkpath")) entry.target = *s;
        if (const auto* s = find("uname")) entry.user = *s;
        if (const auto* s = find("gname")) entry.group = *s;
        if (const auto* s = find("uid"); s && decimal(*s, n)) entry.uid = uint32_t(n);
        if (const auto* s = find("gid"); s && decimal(*s, n)) entry.gid = uint32_t(n);
        if (const auto* s = find("mtime")) entry.modified = seconds(*s);
        if (const auto* s = find("size"); s && !decimal(*s, size)) return fail("the tar file is damaged: an entry has no size");

        using Kind = ArchiveEntry::Kind;
        switch (type) {
        case '1': entry.kind = Kind::Hardlink; break;
        case '2': entry.kind = Kind::Symlink; break;
        case '3':
        case '4':
        case '6': entry.kind = Kind::Other; break;
        case '5':
        case 'D': entry.kind = Kind::Directory; break;
        default: entry.kind = Kind::File; break;   // (and so are kinds that are not known)
        }
        // Before ustar a directory was a file whose name ends with a slash.
        if (entry.kind == Kind::File && !entry.path.empty() && entry.path.back() == '/') entry.kind = Kind::Directory;
        // Only a file has content: for the others the size is of something else, or of nothing.
        if (type >= '2' && type <= '6') size = 0;
        if (type == '1' && !find("size") && !find("path")) size = ustar && !gnu ? size : 0;
        if (size > UINT64_MAX - kBlock) return fail("the tar file is damaged: an entry is too large");
        left_ = size;
        padding_ = rounded(size) - size;

        if (!(type == 'S' ? oldSparse(b) : sparse(entry))) return false;
        if (pieces_.empty() && type != 'S' && !sparse_) {
            size_ = size;
            pieces_.push_back({0, size});
        }
        sparse_ = false;
        uint64_t until = 0, sum = 0;
        for (const Piece& p : pieces_) {
            if (p.from < until || p.size > size_ || p.from > size_ - p.size) return fail("the tar file is damaged: a sparse file's map");
            until = p.from + p.size;
            sum += p.size;
        }
        if (sum > left_) return fail("the tar file is damaged: a sparse file's map");
        entry.size = entry.kind == Kind::File ? size_ : 0;
        if (entry.kind != Kind::File) size_ = 0;
        return true;
    }

    // Four pieces in the header, and 21 in each block after it as long as one says there are more.
    bool oldSparse(const Block& b) {
        int64_t size = 0;
        if (!number(b, 483, 12, size) || size < 0) return fail("the tar file is damaged: an entry has no size");
        size_ = uint64_t(size);
        const auto some = [&](const Block& from, size_t at, size_t count) {
            for (size_t k = 0; k < count; ++k, at += 24) {
                if (!from[at]) return true;
                int64_t offset = 0, n = 0;
                if (!number(from, at, 12, offset) || !number(from, at + 12, 12, n) || offset < 0 || n < 0) return false;
                if (n) pieces_.push_back({uint64_t(offset), uint64_t(n)});
            }
            return true;
        };
        bool more = b[482] != 0, good = some(b, 386, 4);
        while (good && more) {
            Block next;
            if (!exactly(next)) return false;
            good = some(next, 0, 21) && pieces_.size() < 1'000'000;
            more = next[504] != 0;
        }
        return good || fail("the tar file is damaged: a sparse file's map");
    }

    // GNU's sparse files in pax headers: the map is in them, or before the content.
    bool sparse(ArchiveEntry& entry) {
        const std::string *map = find("GNU.sparse.map"), *major = find("GNU.sparse.major");
        if (!map && !(major && *major == "1")) return true;
        const auto damaged = [&] { return fail("the tar file is damaged: a sparse file's map"); };
        const std::string* size = find("GNU.sparse.realsize");
        if (!size) size = find("GNU.sparse.size");
        if (!size || !decimal(*size, size_)) return damaged();
        if (const auto* name = find("GNU.sparse.name")) entry.path = *name;
        sparse_ = true;
        std::vector<uint64_t> numbers;
        if (map) {
            std::string_view s = *map;
            while (!s.empty()) {
                const size_t end = std::min(s.find(','), s.size());
                uint64_t v = 0;
                if (!decimal(s.substr(0, end), v)) return damaged();
                numbers.push_back(v);
                s.remove_prefix(std::min(end + 1, s.size()));
            }
        } else {
            // Lines with the count and then the pairs, in whole blocks.
            uint64_t want = 1, v = 0;
            bool counted = false, digits = false;
            while (numbers.size() < want) {
                Block b;
                if (left_ < b.size()) return damaged();
                if (!exactly(b)) return false;
                left_ -= b.size();
                for (size_t k = 0; k < b.size() && numbers.size() < want; ++k) {
                    if (b[k] >= '0' && b[k] <= '9' && v < uint64_t{1} << 58) {
                        v = v * 10 + uint64_t(b[k] - '0');
                        digits = true;
                    } else if (b[k] == '\n' && digits) {
                        if (counted) {
                            numbers.push_back(v);
                        } else if (v > 1'000'000) {
                            return damaged();
                        } else {
                            counted = true;
                            want = v * 2;
                        }
                        v = 0;
                        digits = false;
                    } else {
                        return damaged();
                    }
                }
                if (counted && !want) break;
            }
        }
        if (numbers.size() % 2) return damaged();
        for (size_t k = 0; k < numbers.size(); k += 2) if (numbers[k + 1]) pieces_.push_back({numbers[k], numbers[k + 1]});
        return true;
    }

    std::unique_ptr<Source> source_;
    bool over_ = false, first_ = true, sparse_ = false;
    Extra global_, extra_;
    uint64_t left_ = 0, padding_ = 0;   // of what is stored
    uint64_t at_ = 0, size_ = 0;        // of the content
    std::vector<Piece> pieces_;
    size_t piece_ = 0;
};

void field(Block& b, size_t from, size_t size, std::string_view s) {
    std::copy_n(s.begin(), std::min(size, s.size()), b.begin() + std::ptrdiff_t(from));
}
void octal(Block& b, size_t from, size_t size, uint64_t v) {
    for (size_t k = size - 1; k-- > 0; v >>= 3) b[from + k] = uint8_t('0' + (v & 7));
}

}  // namespace

std::unique_ptr<ArchiveReader> openTar(std::unique_ptr<Source> source) { return std::make_unique<TarReader>(std::move(source)); }

void TarWriter::header(const ArchiveEntry& e, char type, std::string_view name, uint64_t size) {
    constexpr uint64_t kOctal = uint64_t{1} << 33;   // eleven digits
    Block b{};
    // A name of up to 255 bytes may be cut at a slash.
    std::string_view prefix;
    if (name.size() > 100) {
        const size_t slash = name.find('/', name.size() - 101);
        if (slash != std::string_view::npos && slash <= 155) {
            prefix = name.substr(0, slash);
            name.remove_prefix(slash + 1);
        }
    }
    field(b, 0, 100, name);
    octal(b, 100, 8, e.mode & 07777);
    octal(b, 108, 8, std::min(e.uid, 07777777u));
    octal(b, 116, 8, std::min(e.gid, 07777777u));
    octal(b, 124, 12, size < kOctal ? size : 0);
    octal(b, 136, 12, e.modified > 0 && e.modified < double(kOctal) ? uint64_t(e.modified) : 0);
    b[156] = uint8_t(type);
    if (type == '1' || type == '2') field(b, 157, 100, e.target);
    field(b, 257, 8, std::string_view("ustar\0" "00", 8));
    field(b, 265, 31, e.user);
    field(b, 297, 31, e.group);
    field(b, 345, 155, prefix);
    std::fill_n(b.begin() + 148, 8, uint8_t(' '));
    uint32_t sum = 0;
    for (uint8_t v : b) sum += v;
    octal(b, 148, 7, sum);
    b[154] = 0;
    out_.insert(out_.end(), b.begin(), b.end());
}

void TarWriter::begin(const ArchiveEntry& entry) {
    using Kind = ArchiveEntry::Kind;
    std::string name = entry.path;
    if (entry.kind == Kind::Directory && !name.ends_with('/')) name += '/';
    std::string extra;
    const auto record = [&](std::string_view key, std::string_view value) {
        // The length counts its own digits.
        const size_t rest = key.size() + value.size() + 3;
        size_t length = rest + 1;
        while (rest + std::to_string(length).size() != length) ++length;
        extra.append(std::to_string(length)).append(" ").append(key).append("=").append(value).append("\n");
    };
    const auto plain = [](std::string_view s) { return std::all_of(s.begin(), s.end(), [](char c) { return uint8_t(c) < 128; }); };
    const size_t slash = name.size() > 100 ? name.find('/', name.size() - 101) : 0;
    if (!plain(name) || (name.size() > 100 && (slash > 155 || slash + 1 == name.size()))) record("path", name);
    const bool link = entry.kind == Kind::Symlink || entry.kind == Kind::Hardlink;
    if (link && (entry.target.size() > 100 || !plain(entry.target))) record("linkpath", entry.target);
    const uint64_t size = entry.kind == Kind::File ? entry.size : 0;
    if (size >> 33) record("size", std::to_string(size));
    if (entry.modified < 0 || entry.modified != double(int64_t(entry.modified))) {
        char s[64];
        std::snprintf(s, sizeof s, "%.6f", entry.modified);
        record("mtime", s);
    }
    if (entry.uid > 07777777) record("uid", std::to_string(entry.uid));
    if (entry.gid > 07777777) record("gid", std::to_string(entry.gid));
    if (!extra.empty()) {
        ArchiveEntry h;
        h.size = extra.size();
        header(h, 'x', "PaxHeader", extra.size());
        write({reinterpret_cast<const uint8_t*>(extra.data()), extra.size()});
        end();
    }
    const char type = entry.kind == Kind::Directory ? '5' : entry.kind == Kind::Symlink ? '2' : entry.kind == Kind::Hardlink ? '1' : '0';
    header(entry, type, name, size);
}

void TarWriter::write(std::span<const uint8_t> content) {
    out_.insert(out_.end(), content.begin(), content.end());
    written_ += content.size();
}

void TarWriter::end() {
    out_.resize(out_.size() + size_t((0 - written_) & (kBlock - 1)));
    written_ = 0;
}

void TarWriter::add(const ArchiveEntry& entry, std::span<const uint8_t> content) {
    ArchiveEntry e = entry;
    e.size = content.size();
    begin(e);
    if (e.kind == ArchiveEntry::Kind::File) write(content);
    end();
}

void TarWriter::finish() { out_.resize(out_.size() + 2 * kBlock); }

}  // namespace brokit::compress
