// 7z: a header at the end tells of folders, each a stream packed by a chain of
// coders that holds one or more files.

#include "compress/archive.h"
#include "compress/bzip2.h"
#include "compress/filters.h"
#include "compress/lz4.h"
#include "compress/lzma.h"

#include <algorithm>
#include <array>
#include <limits>

namespace brokit::compress {

namespace {

constexpr uint64_t kMostHeader = 256u << 20, kMostJoined = 1u << 30;
constexpr size_t kMostCoders = 32, kMostStreams = 32;

enum Id : uint8_t {
    kEnd, kHeader, kArchiveProperties, kAdditionalStreams, kMainStreams, kFiles, kPackInfo, kUnpackInfo, kSubStreams,
    kSize, kCrc, kFolder, kCodersUnpackSize, kNumUnpackStream, kEmptyStream, kEmptyFile, kAnti, kNames, kCreated,
    kAccessed, kModified, kAttributes, kComment, kEncodedHeader
};

struct Damaged {
    const char* why = "the 7z file is damaged";
};

class Bytes {
public:
    explicit Bytes(std::span<const uint8_t> b) : bytes_(b) {}
    size_t left() const { return bytes_.size(); }
    std::span<const uint8_t> take(uint64_t n) {
        if (n > bytes_.size()) throw Damaged{};
        const auto b = bytes_.first(size_t(n));
        bytes_ = bytes_.subspan(size_t(n));
        return b;
    }
    uint8_t byte() { return take(1)[0]; }
    uint64_t little(size_t n) {
        const auto b = take(n);
        uint64_t v = 0;
        for (size_t k = 0; k < n; ++k) v |= uint64_t(b[k]) << (8 * k);
        return v;
    }
    // The first byte's leading ones say how many bytes follow it.
    uint64_t number() {
        const uint8_t first = byte();
        uint64_t v = 0;
        for (uint32_t k = 0, mask = 0x80; k < 8; ++k, mask >>= 1) {
            if (!(first & mask)) return v | uint64_t(first & (mask - 1)) << (8 * k);
            v |= uint64_t(byte()) << (8 * k);
        }
        return v;
    }
    /// A count of things that take at least a bit each.
    size_t count() {
        const uint64_t n = number();
        if (n > uint64_t{bytes_.size()} * 8 + 64) throw Damaged{};
        return size_t(n);
    }
    std::vector<bool> bits(size_t n) {
        std::vector<bool> v(n);
        uint8_t b = 0;
        for (size_t k = 0; k < n; ++k) {
            if (k % 8 == 0) b = byte();
            v[k] = b >> (7 - k % 8) & 1;
        }
        return v;
    }
    std::vector<bool> someOf(size_t n) { return byte() ? std::vector<bool>(n, true) : bits(n); }

private:
    std::span<const uint8_t> bytes_;
};

struct Coder {
    uint64_t method = 0;
    size_t ins = 1;
    std::vector<uint8_t> properties;
};
struct Folder {
    std::vector<Coder> coders;
    struct Bind {
        size_t in, out;
    };
    std::vector<Bind> binds;
    std::vector<size_t> packed;            // which of the coders' inputs come from the file
    std::vector<uint64_t> unpackSizes;     // of each coder's output
    size_t firstPack = 0, main = 0;        // the coder whose output is the folder's
    bool hasCrc = false;
    uint32_t crc = 0;
    uint64_t size() const { return unpackSizes[main]; }
};
struct Part {   // of a folder: a file's content
    uint64_t size = 0;
    bool hasCrc = false;
    uint32_t crc = 0;
};
struct Streams {
    std::vector<uint64_t> packFrom, packSize;
    std::vector<Folder> folders;
    std::vector<std::vector<Part>> parts;
};

Folder readFolder(Bytes& in) {
    Folder f;
    const size_t coders = in.count();
    if (!coders || coders > kMostCoders) throw Damaged{};
    size_t ins = 0;
    for (size_t k = 0; k < coders; ++k) {
        const uint8_t flags = in.byte();
        if (flags & 0xC0 || (flags & 15) > 8) throw Damaged{};
        Coder c;
        for (uint8_t b : in.take(flags & 15)) c.method = c.method << 8 | b;
        if (flags & 0x10) {
            c.ins = in.count();
            if (in.count() != 1 || !c.ins || c.ins > kMostStreams) throw Damaged{"the 7z file has coders that are not known"};
        }
        if (flags & 0x20) {
            const auto p = in.take(in.count());
            c.properties.assign(p.begin(), p.end());
        }
        ins += c.ins;
        f.coders.push_back(std::move(c));
    }
    if (ins > kMostStreams || ins < coders) throw Damaged{};
    std::vector<bool> inBound(ins), outBound(coders);
    for (size_t k = 0; k + 1 < coders; ++k) {
        const size_t i = in.count(), o = in.count();
        if (i >= ins || o >= coders || inBound[i] || outBound[o]) throw Damaged{};
        inBound[i] = outBound[o] = true;
        f.binds.push_back({i, o});
    }
    f.main = size_t(std::find(outBound.begin(), outBound.end(), false) - outBound.begin());
    const size_t packed = ins - f.binds.size();
    if (packed == 1) {
        f.packed.push_back(size_t(std::find(inBound.begin(), inBound.end(), false) - inBound.begin()));
    } else {
        for (size_t k = 0; k < packed; ++k) {
            const size_t i = in.count();
            if (i >= ins || inBound[i]) throw Damaged{};
            inBound[i] = true;
            f.packed.push_back(i);
        }
    }
    return f;
}

void readCrcs(Bytes& in, size_t n, const auto& each) {
    const std::vector<bool> has = in.someOf(n);
    for (size_t k = 0; k < n; ++k) if (has[k]) each(k, uint32_t(in.little(4)));
}

Streams readStreams(Bytes& in, uint64_t end) {
    Streams s;
    uint8_t id = in.byte();
    if (id == kPackInfo) {
        uint64_t at = in.number();
        const size_t n = in.count();
        while ((id = in.byte()) != kEnd) {
            if (id == kSize) {
                for (size_t k = 0; k < n; ++k) {
                    const uint64_t size = in.number();
                    if (at > end || size > end - at) throw Damaged{};
                    s.packFrom.push_back(32 + at);
                    s.packSize.push_back(size);
                    at += size;
                }
            } else if (id == kCrc) {
                readCrcs(in, n, [](size_t, uint32_t) {});
            } else {
                throw Damaged{};
            }
        }
        if (s.packSize.size() != n) throw Damaged{};
        id = in.byte();
    }
    if (id == kUnpackInfo) {
        if (in.byte() != kFolder) throw Damaged{};
        const size_t n = in.count();
        if (in.byte()) throw Damaged{};   // (elsewhere: no writer does)
        size_t pack = 0;
        for (size_t k = 0; k < n; ++k) {
            s.folders.push_back(readFolder(in));
            s.folders.back().firstPack = pack;
            pack += s.folders.back().packed.size();
        }
        if (pack > s.packSize.size()) throw Damaged{};
        if (in.byte() != kCodersUnpackSize) throw Damaged{};
        for (Folder& f : s.folders) for (size_t k = 0; k < f.coders.size(); ++k) f.unpackSizes.push_back(in.number());
        while ((id = in.byte()) != kEnd) {
            if (id != kCrc) throw Damaged{};
            readCrcs(in, n, [&](size_t k, uint32_t crc) {
                s.folders[k].hasCrc = true;
                s.folders[k].crc = crc;
            });
        }
        id = in.byte();
    }
    for (const Folder& f : s.folders) s.parts.push_back(std::vector<Part>(1, Part{f.size(), f.hasCrc, f.crc}));
    if (id == kSubStreams) {
        id = in.byte();
        if (id == kNumUnpackStream) {
            for (size_t k = 0; k < s.folders.size(); ++k) {
                const size_t n = in.count();
                if (n != 1) s.parts[k].assign(n, Part{});
            }
            id = in.byte();
        }
        // All sizes but the last, which is what is left.
        const bool sized = id == kSize;
        for (size_t k = 0; k < s.folders.size(); ++k) {
            uint64_t left = s.folders[k].size();
            std::vector<Part>& parts = s.parts[k];
            for (size_t j = 0; j + 1 < parts.size(); ++j) {
                if (!sized) throw Damaged{};
                parts[j].size = in.number();
                if (parts[j].size > left) throw Damaged{};
                left -= parts[j].size;
            }
            if (!parts.empty()) parts.back().size = left;
        }
        if (sized) id = in.byte();
        while (id != kEnd) {
            if (id != kCrc) throw Damaged{};
            std::vector<Part*> without;
            for (auto& parts : s.parts) for (Part& p : parts) if (!p.hasCrc) without.push_back(&p);
            readCrcs(in, without.size(), [&](size_t k, uint32_t crc) {
                without[k]->hasCrc = true;
                without[k]->crc = crc;
            });
            id = in.byte();
        }
        id = in.byte();
    }
    if (id != kEnd) throw Damaged{};
    return s;
}

// ---- unpacking ---------------------------------------------------------------------------

// A part of the file, which others may read between two reads of this one.
class PackSource final : public Source {
public:
    PackSource(Source& file, uint64_t from, uint64_t size) : file_(file), at_(from), left_(size) {}
    size_t read(std::span<uint8_t> to) override {
        const size_t n = size_t(std::min<uint64_t>(to.size(), left_));
        if (!n) return 0;
        const size_t got = file_.seek(at_) ? file_.read(to.first(n)) : 0;
        if (got < n) error_ = file_.error().empty() ? "the 7z file is cut short" : file_.error();
        at_ += got;
        left_ -= got;
        return got;
    }

private:
    Source& file_;
    uint64_t at_, left_;
};

// No more than `size` bytes, and an error when there are fewer.
class SizedSource final : public Source {
public:
    SizedSource(std::unique_ptr<Source> from, uint64_t size) : from_(std::move(from)), left_(size) {}
    size_t read(std::span<uint8_t> to) override {
        const size_t n = size_t(std::min<uint64_t>(to.size(), left_));
        const size_t got = n ? from_->read(to.first(n)) : 0;
        left_ -= got;
        error_ = from_->error();
        if (got < n && error_.empty()) error_ = "the 7z file is damaged";
        return got;
    }

private:
    std::unique_ptr<Source> from_;
    uint64_t left_;
};

class OwnedSource final : public Source {
public:
    explicit OwnedSource(std::vector<uint8_t> bytes) : bytes_(std::move(bytes)) {}
    size_t read(std::span<uint8_t> to) override {
        const size_t n = std::min(to.size(), bytes_.size() - at_);
        std::copy_n(bytes_.begin() + std::ptrdiff_t(at_), n, to.begin());
        at_ += n;
        return n;
    }

private:
    std::vector<uint8_t> bytes_;
    size_t at_ = 0;
};

std::vector<uint8_t> readAll(Source& from, uint64_t most) {
    std::vector<uint8_t> all;
    for (size_t n = 256 * 1024;; n = std::min<size_t>(n * 2, 16u << 20)) {
        const size_t had = all.size();
        all.resize(had + n);
        const size_t got = from.read({all.data() + had, n});
        all.resize(had + got);
        if (!from.error().empty()) throw Damaged{};
        if (all.size() > most) throw Damaged{"the 7z file has more to be kept in memory than is allowed"};
        if (got < n) return all;
    }
}

class SevenZipReader final : public ArchiveReader {
public:
    SevenZipReader(std::unique_ptr<Source> source, const ArchiveOptions& o)
        : source_(std::move(source)), maxWindowBits_(std::clamp(o.maxWindowBits, 12, 32)) {
        if (!source_->seekable()) {
            fail("a 7z file can be read only from where one can go back in it");
            return;
        }
        try {
            open();
        } catch (const Damaged& d) {
            fail(source_->error().empty() ? d.why : source_->error());
        }
    }
    const char* format() const override { return "7z"; }

    bool next(ArchiveEntry& entry) override {
        if (!error_.empty() || !leave() || now_ == files_.size()) return false;
        const File& f = files_[now_++];
        entry = f.entry;
        if (f.hasStream) {
            open_ = true;
            part_ = f.part;
            left_ = f.part.size;
            crc_ = 0;
            if (folder_ != f.folder) {
                folder_ = f.folder;
                try {
                    unpacked_ = unpack(streams_, f.folder);
                } catch (const Damaged& d) {
                    return fail(d.why);
                }
            }
            if (entry.kind == ArchiveEntry::Kind::Symlink) {
                // The link's text is its content.
                if (left_ > 65536) return fail("the 7z file has a link that is too long");
                entry.target.resize(size_t(left_));
                read({reinterpret_cast<uint8_t*>(entry.target.data()), entry.target.size()});
                if (!leave()) return false;
                entry.size = 0;
            }
        }
        return true;
    }

    size_t read(std::span<uint8_t> to) override {
        if (!open_ || !error_.empty()) return 0;
        const size_t n = size_t(std::min<uint64_t>(to.size(), left_));
        const size_t got = n ? unpacked_->read(to.first(n)) : 0;
        left_ -= got;
        crc_ = crc32(to.first(got), crc_);
        if (got < n) {
            fail(unpacked_->error().empty() ? "the 7z file is damaged" : unpacked_->error());
        } else if (!left_) {
            open_ = false;
            if (part_.hasCrc && part_.crc != crc_) fail("the 7z file is damaged: a checksum does not match");
        }
        return got;
    }

private:
    struct File {
        ArchiveEntry entry;
        bool hasStream = true;
        size_t folder = 0;
        Part part;
    };

    // Past what is left of the entry.
    bool leave() {
        std::vector<uint8_t> waste(open_ ? 64 * 1024 : 0);
        while (open_ && error_.empty()) read(waste);
        return error_.empty();
    }

    void open() {
        std::array<uint8_t, 32> start;
        if (source_->read(start) != start.size()) throw Damaged{"the 7z file is cut short"};
        static constexpr std::array<uint8_t, 6> kMagic{'7', 'z', 0xBC, 0xAF, 0x27, 0x1C};
        if (!std::equal(kMagic.begin(), kMagic.end(), start.begin())) {
            throw Damaged{"this is not a 7z file"};
        }
        Bytes b({start.data() + 8, 24});
        const uint32_t startCrc = uint32_t(b.little(4));
        const uint64_t offset = b.little(8), size = b.little(8);
        const uint32_t headerCrc = uint32_t(b.little(4));
        if (crc32({start.data() + 12, 20}) != startCrc) throw Damaged{};
        if (!size) return;
        const uint64_t all = source_->size() - 32;
        if (offset > all || size > all - offset) throw Damaged{"the 7z file is cut short"};
        if (size > kMostHeader) throw Damaged{"the 7z file has a header that is too large"};
        std::vector<uint8_t> header(static_cast<size_t>(size));
        if (!source_->seek(32 + offset) || source_->read(header) != header.size()) throw Damaged{};
        if (crc32(header) != headerCrc) throw Damaged{};
        // A header may be packed like everything else, more than once.
        for (int depth = 0;; ++depth) {
            Bytes in(header);
            const uint8_t id = in.byte();
            if (id == kHeader) return readHeader(in, all);
            if (id != kEncodedHeader || depth == 4) throw Damaged{};
            const Streams s = readStreams(in, all);
            if (s.folders.size() != 1 || s.folders[0].size() > kMostHeader) throw Damaged{};
            header = readAll(*unpack(s, 0), kMostHeader);
            const Folder& f = s.folders[0];
            if (header.size() != f.size() || (f.hasCrc && crc32(header) != f.crc)) throw Damaged{};
        }
    }

    void readHeader(Bytes& in, uint64_t end) {
        uint8_t id = in.byte();
        if (id == kArchiveProperties) {
            while (in.byte()) in.take(in.number());
            id = in.byte();
        }
        if (id == kAdditionalStreams) throw Damaged{"the 7z file has parts of a kind that cannot be read"};
        if (id == kMainStreams) {
            streams_ = readStreams(in, end);
            id = in.byte();
        }
        if (id == kFiles) readFiles(in);
    }

    void readFiles(Bytes& in) {
        const size_t n = in.count();
        if (n > in.left()) throw Damaged{};   // (a name alone is two bytes)
        std::vector<File> files(n);
        std::vector<bool> empty(n), emptyFile, anti;
        std::vector<uint32_t> attributes(n);
        while (const uint8_t id = in.byte()) {
            Bytes b(in.take(in.number()));
            const auto external = [&] { if (b.byte()) throw Damaged{}; };
            if (id == kEmptyStream) {
                empty = b.bits(n);
            } else if (id == kEmptyFile || id == kAnti) {
                (id == kAnti ? anti : emptyFile) = b.bits(size_t(std::count(empty.begin(), empty.end(), true)));
            } else if (id == kNames) {
                external();
                for (File& f : files) name(b, f.entry.path);
            } else if (id == kModified) {
                const std::vector<bool> has = b.someOf(n);
                external();
                // (In units of 100 ns since 1601.)
                for (size_t k = 0; k < n; ++k) if (has[k]) files[k].entry.modified = double(b.little(8)) / 1e7 - 11644473600.0;
            } else if (id == kAttributes) {
                const std::vector<bool> has = b.someOf(n);
                external();
                for (size_t k = 0; k < n; ++k) if (has[k]) attributes[k] = uint32_t(b.little(4));
            }
        }

        size_t folder = 0, part = 0, nth = 0;
        for (size_t k = 0; k < n; ++k) {
            File& f = files[k];
            using Kind = ArchiveEntry::Kind;
            f.hasStream = !empty[k];
            if (empty[k]) {
                const bool isFile = nth < emptyFile.size() && emptyFile[nth], isAnti = nth < anti.size() && anti[nth];
                ++nth;
                if (!isFile) f.entry.kind = Kind::Directory;
                if (isAnti) f.entry.kind = Kind::Other;   // (a mark that something is to go)
            } else {
                while (folder < streams_.parts.size() && part == streams_.parts[folder].size()) {
                    ++folder;
                    part = 0;
                }
                if (folder == streams_.parts.size()) throw Damaged{};
                f.folder = folder;
                f.part = streams_.parts[folder][part++];
                f.entry.size = f.part.size;
            }
            // Where a Unix program wrote it, its mode is in the upper half.
            const uint32_t a = attributes[k];
            if (a & 0x8000) {
                f.entry.mode = a >> 16 & 07777;
                if ((a >> 28) == 012 && f.hasStream) f.entry.kind = Kind::Symlink;
            } else if (f.entry.kind == Kind::Directory) {
                f.entry.mode = 0755;
            }
        }
        files_ = std::move(files);
    }

    // UTF-16 up to a zero, into UTF-8.
    static void name(Bytes& b, std::string& to) {
        while (uint32_t c = uint32_t(b.little(2))) {
            if (c >= 0xD800 && c < 0xDC00) {
                const uint32_t low = uint32_t(b.little(2));
                if (low < 0xDC00 || low > 0xDFFF) throw Damaged{};
                c = 0x10000 + ((c - 0xD800) << 10) + (low - 0xDC00);
            }
            if (c < 0x80) {
                to += char(c);
            } else if (c < 0x800) {
                to += char(0xC0 | c >> 6);
                to += char(0x80 | (c & 63));
            } else {
                if (c >= 0x10000) {
                    to += char(0xF0 | c >> 18);
                    to += char(0x80 | (c >> 12 & 63));
                } else {
                    to += char(0xE0 | c >> 12);
                }
                to += char(0x80 | (c >> 6 & 63));
                to += char(0x80 | (c & 63));
            }
        }
    }

    std::unique_ptr<Source> unpack(const Streams& s, size_t folder) {
        const Folder& f = s.folders[folder];
        std::vector<bool> open(f.coders.size());
        return output(s, f, f.main, open);
    }

    std::unique_ptr<Source> input(const Streams& s, const Folder& f, size_t in, std::vector<bool>& open) {
        for (const Folder::Bind& b : f.binds) if (b.in == in) return output(s, f, b.out, open);
        for (size_t k = 0; k < f.packed.size(); ++k) {
            const size_t pack = f.firstPack + k;
            if (f.packed[k] == in) return std::make_unique<PackSource>(*source_, s.packFrom[pack], s.packSize[pack]);
        }
        throw Damaged{};
    }

    std::unique_ptr<Source> output(const Streams& s, const Folder& f, size_t coder, std::vector<bool>& open) {
        if (open[coder]) throw Damaged{};   // (a circle)
        open[coder] = true;
        const Coder& c = f.coders[coder];
        size_t first = 0;
        for (size_t k = 0; k < coder; ++k) first += f.coders[k].ins;
        const uint64_t size = f.unpackSizes[coder], window = uint64_t{1} << maxWindowBits_;
        std::span<const uint8_t> p(c.properties);
        if (c.method == 0x0303011B) {
            if (c.ins != 4) throw Damaged{};
            std::array<std::vector<uint8_t>, 4> all;
            uint64_t left = kMostJoined;
            for (size_t k = 0; k < 4; ++k) {
                all[k] = readAll(*input(s, f, first + k, open), left);
                left -= all[k].size();
            }
            std::vector<uint8_t> out;
            if (size > kMostJoined || !joinBcj2(all[0], all[1], all[2], all[3], size_t(size), out)) throw Damaged{};
            return std::make_unique<OwnedSource>(std::move(out));
        }
        if (c.ins != 1) throw Damaged{"the 7z file has coders that are not known"};
        DecoderOptions o;
        o.maxWindowBits = maxWindowBits_;
        std::unique_ptr<Stream> decoder;
        switch (c.method) {
        case 0: return std::make_unique<SizedSource>(input(s, f, first, open), size);
        case 0x21:
            if (p.size() != 1) throw Damaged{};
            decoder = makeLzma2Decoder(p[0], window);
            break;
        case 0x030101: decoder = makeLzmaDecoder(p, size, window); break;
        case 0x03: decoder = makeDeltaDecoder(p.empty() ? 1 : uint32_t{p[0]} + 1); break;
        case 0x04:
        case 0x03030103: decoder = makeBranchDecoder(Branch::X86); break;
        case 0x05:
        case 0x03030205: decoder = makeBranchDecoder(Branch::PowerPc); break;
        case 0x06:
        case 0x03030401: decoder = makeBranchDecoder(Branch::Ia64); break;
        case 0x07:
        case 0x03030501: decoder = makeBranchDecoder(Branch::Arm); break;
        case 0x08:
        case 0x03030701: decoder = makeBranchDecoder(Branch::ArmThumb); break;
        case 0x09:
        case 0x03030805: decoder = makeBranchDecoder(Branch::Sparc); break;
        case 0x0A: {
            uint32_t from = 0;
            for (size_t k = 0; k < p.size() && k < 4; ++k) from |= uint32_t{p[k]} << (8 * k);
            decoder = makeBranchDecoder(Branch::Arm64, from);
            break;
        }
        case 0x040108: decoder = makeDecoder(Format::Raw); break;
        case 0x040202: decoder = makeBzip2Decoder(o); break;
        case 0x04F71101: decoder = makeDecoder(Format::Zstd, o); break;
        case 0x04F71104: decoder = makeLz4Decoder(o); break;
        case 0x06F10701: throw Damaged{"the 7z file is encrypted"};
        case 0x030401: throw Damaged{"the 7z file is packed with PPMd, which cannot be read"};
        default: throw Damaged{"the 7z file is packed by a method that is not known"};
        }
        return std::make_unique<SizedSource>(decodedSource(input(s, f, first, open), std::move(decoder)), size);
    }

    std::unique_ptr<Source> source_;
    int maxWindowBits_;
    Streams streams_;
    std::vector<File> files_;
    size_t now_ = 0, folder_ = std::numeric_limits<size_t>::max();
    std::unique_ptr<Source> unpacked_;
    bool open_ = false;
    Part part_;
    uint64_t left_ = 0;
    uint32_t crc_ = 0;
};

}  // namespace

std::unique_ptr<ArchiveReader> openSevenZip(std::unique_ptr<Source> source, const ArchiveOptions& options) {
    return std::make_unique<SevenZipReader>(std::move(source), options);
}

}  // namespace brokit::compress
