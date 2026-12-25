#include "compress/archive.h"

#include "compress/bzip2.h"
#include "compress/lz4.h"
#include "compress/lzma.h"

#include <algorithm>
#include <array>
#include <chrono>
#include <cstring>
#include <fstream>
#include <system_error>

namespace brokit::compress {

namespace fs = std::filesystem;

namespace {

class MemorySource final : public Source {
public:
    explicit MemorySource(std::span<const uint8_t> bytes) : bytes_(bytes) {}
    size_t read(std::span<uint8_t> to) override {
        const size_t n = std::min(to.size(), bytes_.size() - at_);
        std::copy_n(bytes_.begin() + std::ptrdiff_t(at_), n, to.begin());
        at_ += n;
        return n;
    }
    bool seekable() const override { return true; }
    bool seek(uint64_t to) override {
        if (to > bytes_.size()) return false;
        at_ = size_t(to);
        return true;
    }
    uint64_t size() const override { return bytes_.size(); }

private:
    std::span<const uint8_t> bytes_;
    size_t at_ = 0;
};

class FileSource final : public Source {
public:
    explicit FileSource(const fs::path& path) : file_(path, std::ios::binary) {
        if (!file_) return;
        file_.seekg(0, std::ios::end);
        const auto end = file_.tellg();
        seekable_ = end != std::ifstream::pos_type(-1);
        if (seekable_) size_ = uint64_t(std::streamoff(end));
        file_.clear();
        if (seekable_) file_.seekg(0);
    }
    bool good() const { return bool(file_); }
    size_t read(std::span<uint8_t> to) override {
        if (to.empty()) return 0;
        file_.read(reinterpret_cast<char*>(to.data()), std::streamsize(to.size()));
        if (file_.bad()) error_ = "the file cannot be read";
        return size_t(file_.gcount());
    }
    bool seekable() const override { return seekable_; }
    bool seek(uint64_t to) override {
        if (!seekable_ || to > size_) return false;
        file_.clear();
        file_.seekg(std::streamoff(to));
        return bool(file_);
    }
    uint64_t size() const override { return size_; }

private:
    std::ifstream file_;
    bool seekable_ = false;
    uint64_t size_ = UINT64_MAX;
};

class DecodedSource final : public Source {
public:
    DecodedSource(std::unique_ptr<Source> from, std::unique_ptr<Stream> decoder)
        : from_(std::move(from)), decoder_(std::move(decoder)), buffer_(64 * 1024) {}

    size_t read(std::span<uint8_t> to) override {
        std::span<uint8_t> room = to;
        while (!room.empty() && !over_ && error_.empty()) {
            if (waiting_.empty() && !ended_) {
                const size_t n = from_->read(buffer_);
                if (!from_->error().empty()) {
                    error_ = from_->error();
                    break;
                }
                waiting_ = std::span<const uint8_t>(buffer_).first(n);
                ended_ = n < buffer_.size();
            }
            const Status s = decoder_->run(waiting_, room, ended_ ? Op::Finish : Op::Process);
            if (s == Status::Error) error_ = decoder_->error();
            over_ = s == Status::End;
        }
        return to.size() - room.size();
    }

private:
    std::unique_ptr<Source> from_;
    std::unique_ptr<Stream> decoder_;
    std::vector<uint8_t> buffer_;
    std::span<const uint8_t> waiting_;
    bool ended_ = false, over_ = false;
};

// The first bytes again, and then the rest.
class LedSource final : public Source {
public:
    LedSource(std::vector<uint8_t> head, std::unique_ptr<Source> rest) : head_(std::move(head)), rest_(std::move(rest)) {}
    size_t read(std::span<uint8_t> to) override {
        const size_t n = std::min(to.size(), head_.size() - at_);
        std::copy_n(head_.begin() + std::ptrdiff_t(at_), n, to.begin());
        at_ += n;
        const size_t more = n < to.size() ? rest_->read(to.subspan(n)) : 0;
        error_ = rest_->error();
        return n + more;
    }

private:
    std::vector<uint8_t> head_;
    size_t at_ = 0;
    std::unique_ptr<Source> rest_;
};

bool begins(std::span<const uint8_t> bytes, std::string_view with) {
    return bytes.size() >= with.size() && std::memcmp(bytes.data(), with.data(), with.size()) == 0;
}

// The decoder of a compressed file with this beginning.
std::unique_ptr<Stream> decoderFor(std::span<const uint8_t> head, const ArchiveOptions& options) {
    DecoderOptions o;
    o.maxWindowBits = options.maxWindowBits;
    if (begins(head, "\x1f\x8b")) return makeDecoder(Format::Gzip);
    if (begins(head, "BZh")) return makeBzip2Decoder(o);
    if (begins(head, std::string_view("\xFD" "7zXZ\0", 6))) return makeXzDecoder(o);
    if (begins(head, "\x28\xB5\x2F\xFD")) return makeDecoder(Format::Zstd, o);
    if (begins(head, "\x04\x22\x4D\x18")) return makeLz4Decoder(o);
    return nullptr;
}

fs::path pathOf(std::string_view utf8) {
    return fs::path(std::u8string(reinterpret_cast<const char8_t*>(utf8.data()), utf8.size()));
}

// The files of one extraction: every step below the root is looked at, so
// that a link that was there before, or came with the archive, is not followed.
class Extraction {
public:
    Extraction(ArchiveReader& archive, const fs::path& root, const ExtractOptions& options, Extracted& done)
        : archive_(archive), root_(root), options_(options), done_(done) {}

    bool run(std::string& why) {
        std::error_code e;
        fs::create_directories(root_, e);
        if (!fs::is_directory(root_, e)) return refuse(why, "the directory cannot be made");
        ArchiveEntry entry;
        uint64_t count = 0;
        while (archive_.next(entry)) {
            if (++count > options_.maxEntries) return refuse(why, "the archive has more entries than are allowed");
            if (!one(entry, why)) {
                why = entry.path + ": " + why;
                return false;
            }
        }
        if (!archive_.error().empty()) return refuse(why, archive_.error());
        for (const Link& l : links_) {
            if (!link(l, why)) return false;
        }
        // Times last, and from the inside out, since what is written into a directory changes its own.
        for (size_t k = times_.size(); k-- > 0;) setTime(times_[k].first, times_[k].second);
        return true;
    }

private:
    struct Link {
        std::vector<std::string> parts, target;   // `target` from the root, for a hard link
        std::string text;                         // as it is written, for a symbolic one
        bool hard;
    };

    static bool refuse(std::string& why, std::string reason) {
        why = std::move(reason);
        return false;
    }

    fs::path place(const std::vector<std::string>& parts) const {
        fs::path p = root_;
        for (const std::string& s : parts) p /= pathOf(s);
        return p;
    }

    // Makes the directories on the way to the last part. False where one is something else.
    bool openWay(const std::vector<std::string>& parts, size_t count, std::string& why) {
        fs::path p = root_;
        for (size_t k = 0; k < count; ++k) {
            p /= pathOf(parts[k]);
            std::error_code e;
            const fs::file_status s = fs::symlink_status(p, e);
            if (fs::is_directory(s) && !fs::is_symlink(s)) continue;
            if (fs::exists(s)) return refuse(why, "there is something in the way that is not a directory");
            if (!fs::create_directory(p, e)) return refuse(why, "a directory cannot be made");
        }
        return true;
    }

    // Whether the place is free, after what may be replaced is gone.
    bool clear(const fs::path& p, std::string& why) {
        std::error_code e;
        const fs::file_status s = fs::symlink_status(p, e);
        if (!fs::exists(s)) return true;
        if (fs::is_directory(s)) return refuse(why, "there is a directory in its place");
        if (!options_.overwrite) return refuse(why, "it exists already");
        if (!fs::remove(p, e)) return refuse(why, "what was there cannot be replaced");
        return true;
    }

    bool one(const ArchiveEntry& entry, std::string& why) {
        std::vector<std::string> parts = safeArchivePath(entry.path, why);
        if (!why.empty()) return false;
        if (options_.strip) parts.erase(parts.begin(), parts.begin() + std::ptrdiff_t(std::min<size_t>(options_.strip, parts.size())));
        using Kind = ArchiveEntry::Kind;
        if (parts.empty()) {
            if (entry.kind != Kind::Directory) ++done_.skipped;
            return true;
        }
        switch (entry.kind) {
        case Kind::Directory:
            if (!openWay(parts, parts.size(), why)) return false;
            if (entry.modified) times_.push_back({place(parts), entry.modified});
            ++done_.directories;
            return true;
        case Kind::File: return file(entry, parts, why);
        case Kind::Symlink:
        case Kind::Hardlink: {
            if (!options_.links) break;
            Link l{std::move(parts), {}, entry.target, entry.kind == Kind::Hardlink};
            if (l.hard) {
                l.target = safeArchivePath(entry.target, why);
                if (!why.empty()) return false;
                if (l.target.size() <= options_.strip) return refuse(why, "it links to something that is left out");
                l.target.erase(l.target.begin(), l.target.begin() + std::ptrdiff_t(options_.strip));
            } else if (!staysInside(l.parts, entry.target)) {
                return refuse(why, "it links to a place outside of the directory");
            }
            links_.push_back(std::move(l));
            return true;
        }
        case Kind::Other: break;
        }
        ++done_.skipped;
        return true;
    }

    bool file(const ArchiveEntry& entry, const std::vector<std::string>& parts, std::string& why) {
        if (!openWay(parts, parts.size() - 1, why)) return false;
        const fs::path to = place(parts);
        if (!clear(to, why)) return false;
        std::ofstream out(to, std::ios::binary | std::ios::trunc);
        if (!out) return refuse(why, "the file cannot be made");
        buffer_.resize(256 * 1024);
        for (;;) {
            const size_t n = archive_.read(buffer_);
            if (n > options_.maxBytes - done_.bytes) return refuse(why, "the archive holds more than is allowed");
            out.write(reinterpret_cast<const char*>(buffer_.data()), std::streamsize(n));
            done_.bytes += n;
            if (n < buffer_.size()) break;
        }
        out.close();
        if (!archive_.error().empty()) return refuse(why, archive_.error());
        if (!out) return refuse(why, "the file cannot be written");
        std::error_code e;
#ifndef _WIN32
        fs::permissions(to, fs::perms(entry.mode & 0777), e);
#endif
        if (entry.modified) setTime(to, entry.modified);
        ++done_.files;
        return true;
    }

    // Whether a link at `parts` that says `target` leads to a place below the
    // root. `..` may only come first: after a name it would mean something
    // else where that name is a link too, now or once it is made.
    static bool staysInside(const std::vector<std::string>& parts, std::string_view target) {
        if (target.empty() || target.front() == '/' || target.find('\0') != std::string_view::npos) return false;
#ifdef _WIN32
        if (target.front() == '\\' || target.find(':') != std::string_view::npos) return false;
#endif
        size_t depth = parts.size() - 1;
        bool named = false;
        for (size_t at = 0; at <= target.size();) {
            const size_t end = std::min(target.find_first_of(separators(), at), target.size());
            const std::string_view part = target.substr(at, end - at);
            at = end + 1;
            if (part.empty() || part == ".") continue;
            if (part != "..") {
                named = true;
            } else if (named || !depth--) {
                return false;
            }
        }
        return true;
    }

    static const char* separators() {
#ifdef _WIN32
        return "/\\";
#else
        return "/";
#endif
    }

    bool link(const Link& l, std::string& why) {
        if (!openWay(l.parts, l.parts.size() - 1, why)) return false;
        const fs::path at = place(l.parts);
        std::error_code e;
        if (l.hard) {
            // (Only to a file, reached without a link: links made by now may be on the way.)
            const fs::path to = place(l.target);
            fs::path p = root_;
            for (const std::string& s : l.target) {
                p /= pathOf(s);
                if (fs::is_symlink(fs::symlink_status(p, e))) return refuse(why, "a link leads through another");
            }
            if (!fs::is_regular_file(fs::symlink_status(to, e))) return refuse(why, "a link leads to no file");
            if (at == to) return true;
            if (!clear(at, why)) return false;
            fs::create_hard_link(to, at, e);
            if (e) {
                e.clear();
                fs::copy_file(to, at, e);
            }
        } else {
            if (!clear(at, why)) return false;
            fs::create_symlink(pathOf(l.text), at, e);
#ifdef _WIN32
            if (e) {   // (making them is a privilege there)
                ++done_.skipped;
                return true;
            }
#endif
        }
        if (e) return refuse(why, "a link cannot be made");
        ++done_.links;
        return true;
    }

    static void setTime(const fs::path& p, double seconds) {
        if (!(seconds > -1e11 && seconds < 1e11)) return;
        const double now = std::chrono::duration<double>(std::chrono::system_clock::now().time_since_epoch()).count();
        std::error_code e;
        // (The two clocks are compared by what they both call now.)
        fs::last_write_time(p, fs::file_time_type::clock::now() +
                                   std::chrono::duration_cast<fs::file_time_type::duration>(std::chrono::duration<double>(seconds - now)), e);
    }

    ArchiveReader& archive_;
    fs::path root_;
    const ExtractOptions& options_;
    Extracted& done_;
    std::vector<Link> links_;
    std::vector<std::pair<fs::path, double>> times_;
    std::vector<uint8_t> buffer_;
};

}  // namespace

std::unique_ptr<Source> memorySource(std::span<const uint8_t> bytes) { return std::make_unique<MemorySource>(bytes); }

std::unique_ptr<Source> fileSource(const fs::path& path, std::string* error) {
    auto s = std::make_unique<FileSource>(path);
    if (s->good()) return s;
    if (error) *error = "the file cannot be opened";
    return nullptr;
}

std::unique_ptr<Source> decodedSource(std::unique_ptr<Source> from, std::unique_ptr<Stream> decoder) {
    return std::make_unique<DecodedSource>(std::move(from), std::move(decoder));
}

std::unique_ptr<ArchiveReader> openArchive(std::unique_ptr<Source> source, const ArchiveOptions& options, std::string* error) {
    for (int layer = 0; layer < 3; ++layer) {
        std::vector<uint8_t> head(512);
        head.resize(source->read(head));
        if (!source->error().empty()) {
            if (error) *error = source->error();
            return nullptr;
        }
        const bool sevenZip = begins(head, "7z\xBC\xAF\x27\x1C"), rar = begins(head, std::string_view("Rar!\x1A\x07\x01\0", 8));
        if (begins(head, std::string_view("Rar!\x1A\x07\0", 7))) {
            if (error) *error = "this is a rar file of the kind before version 5, which cannot be read";
            return nullptr;
        }
        auto decoder = decoderFor(head, options);
        if (source->seekable()) {
            source->seek(0);
        } else {
            source = std::make_unique<LedSource>(std::move(head), std::move(source));
        }
        if (sevenZip) return openSevenZip(std::move(source), options);
        if (rar) return openRar(std::move(source), options);
        if (!decoder) return openTar(std::move(source));
        source = decodedSource(std::move(source), std::move(decoder));
    }
    if (error) *error = "this is no archive";
    return nullptr;
}

std::vector<std::string> safeArchivePath(std::string_view path, std::string& why) {
    why.clear();
    std::vector<std::string> parts;
    const auto refuse = [&](const char* reason) {
        why = reason;
        return std::vector<std::string>{};
    };
    if (path.empty()) return refuse("it has no name");
    if (path.find('\0') != std::string_view::npos) return refuse("its path has a zero in it");
    if (path.front() == '/' || path.front() == '\\') return refuse("its path is absolute");
    for (size_t at = 0; at <= path.size();) {
#ifdef _WIN32
        const size_t end = std::min(path.find_first_of("/\\", at), path.size());
#else
        const size_t end = std::min(path.find('/', at), path.size());
#endif
        std::string part(path.substr(at, end - at));
        at = end + 1;
        if (part.empty() || part == ".") continue;
        if (part == "..") return refuse("its path leads out of the directory");
#ifdef _WIN32
        // Drives, streams and devices, which are names there but no files.
        if (part.find_first_of("<>:\"|?*") != std::string::npos ||
            std::any_of(part.begin(), part.end(), [](char c) { return uint8_t(c) < 32; })) {
            return refuse("its path has characters that Windows does not allow");
        }
        if (part.back() == '.' || part.back() == ' ') return refuse("its path has a part that ends with a dot or a space");
        std::string stem = part.substr(0, part.find('.'));
        while (!stem.empty() && stem.back() == ' ') stem.pop_back();
        for (char& c : stem) if (c >= 'a' && c <= 'z') c = char(c - 32);
        const bool numbered = stem.size() == 4 && (stem.starts_with("COM") || stem.starts_with("LPT")) && stem[3] >= '0' && stem[3] <= '9';
        if (numbered || stem == "CON" || stem == "PRN" || stem == "AUX" || stem == "NUL" || stem == "CONIN$" || stem == "CONOUT$") {
            return refuse("its path has the name of a device");
        }
#endif
        parts.push_back(std::move(part));
    }
    return parts;
}

bool extractArchive(ArchiveReader& archive, const fs::path& directory, const ExtractOptions& options, Extracted& done,
                    std::string* error) {
    std::string why;
    try {
        if (Extraction(archive, directory, options, done).run(why)) return true;
    } catch (const std::system_error&) {   // (from a path that is not UTF-8)
        why = "a name in the archive cannot be one of a file here";
    }
    if (error) *error = why;
    return false;
}

}  // namespace brokit::compress
