#pragma once

// Reading archives: tar in all its dialects (plain or compressed in any format
// of stream.h), 7z and rar5. Entries come one after another, and the content
// of each is read in pieces, so an archive of any size takes no more memory
// than its compression needs. What is damaged ends in an error, never in a
// read outside of a buffer.

#include "compress/stream.h"

#include <filesystem>

namespace brokit::compress {

/// Where an archive's bytes come from.
class Source {
public:
    virtual ~Source() = default;
    /// As many bytes as there are, up to all of `to`; fewer only at the end or after an error.
    virtual size_t read(std::span<uint8_t> to) = 0;
    /// Whether seek() and size() work, which 7z needs.
    virtual bool seekable() const { return false; }
    virtual bool seek(uint64_t) { return false; }
    virtual uint64_t size() const { return UINT64_MAX; }
    const std::string& error() const { return error_; }

protected:
    std::string error_;
};

/// `bytes` has to outlive it.
std::unique_ptr<Source> memorySource(std::span<const uint8_t> bytes);
/// Null, with the reason, when the file cannot be opened.
std::unique_ptr<Source> fileSource(const std::filesystem::path& path, std::string* error = nullptr);
/// What `decoder` makes of `from`.
std::unique_ptr<Source> decodedSource(std::unique_ptr<Source> from, std::unique_ptr<Stream> decoder);

struct ArchiveEntry {
    enum class Kind { File, Directory, Symlink, Hardlink, Other };
    std::string path;      // UTF-8, as it is written: not to be trusted (see extractArchive)
    Kind kind = Kind::File;
    uint64_t size = 0;     // of the content; UINT64_MAX when it is not known beforehand
    double modified = 0;   // seconds since 1970; 0 when it is not known
    uint32_t mode = 0644;  // permissions
    std::string target;    // of a link
    std::string user, group;
    uint32_t uid = 0, gid = 0;
};

struct ArchiveOptions {
    /// The largest window an archive's compression may ask for, in bits.
    int maxWindowBits = 28;
};

class ArchiveReader {
public:
    virtual ~ArchiveReader() = default;
    /// The next entry, whether or not the one before it was read; false at the
    /// end and after an error.
    virtual bool next(ArchiveEntry& entry) = 0;
    /// The entry's content; fewer bytes than there is room for only at its end or after an error.
    virtual size_t read(std::span<uint8_t> to) = 0;
    virtual const char* format() const = 0;
    const std::string& error() const { return error_; }

protected:
    bool fail(std::string why) {
        if (error_.empty()) error_ = std::move(why);
        return false;
    }
    std::string error_;
};

/// Finds out what `source` is. Null, with the reason, when it is no archive.
std::unique_ptr<ArchiveReader> openArchive(std::unique_ptr<Source> source, const ArchiveOptions& options = {},
                                           std::string* error = nullptr);

struct ExtractOptions {
    bool overwrite = true;
    bool links = true;                       // otherwise they are left out
    uint32_t strip = 0;                      // how many of a path's first parts are left out
    uint64_t maxBytes = UINT64_MAX;          // of all files together
    uint64_t maxEntries = 10'000'000;
};
struct Extracted {
    uint64_t files = 0, directories = 0, links = 0, skipped = 0, bytes = 0;
};

/// Writes everything in the archive below `directory`, and nothing elsewhere:
/// a path that is absolute or has `..` in it is an error, no link is followed,
/// and links are made last, only to places below `directory`. False with the
/// reason after an error, where the files before it stay.
bool extractArchive(ArchiveReader& archive, const std::filesystem::path& directory, const ExtractOptions& options,
                    Extracted& done, std::string* error = nullptr);

/// The parts of a path in an archive when it is safe below a directory; empty
/// and `why` set when it is not.
std::vector<std::string> safeArchivePath(std::string_view path, std::string& why);

/// Writes a tar file (ustar, with pax headers for what does not fit it).
class TarWriter {
public:
    explicit TarWriter(std::vector<uint8_t>& out) : out_(out) {}
    /// The content of a file is given whole, or in pieces by write().
    void add(const ArchiveEntry& entry, std::span<const uint8_t> content);
    void begin(const ArchiveEntry& entry);          // entry.size is what will follow
    void write(std::span<const uint8_t> content);
    void end();                                     // of the entry
    void finish();                                  // of the file

private:
    void header(const ArchiveEntry& entry, char type, std::string_view name, uint64_t size);
    std::vector<uint8_t>& out_;
    uint64_t written_ = 0;
};

// The readers of each format, over a source that stands at its first byte.
std::unique_ptr<ArchiveReader> openTar(std::unique_ptr<Source> source);
std::unique_ptr<ArchiveReader> openSevenZip(std::unique_ptr<Source> source, const ArchiveOptions& options);
std::unique_ptr<ArchiveReader> openRar(std::unique_ptr<Source> source, const ArchiveOptions& options);

}  // namespace brokit::compress
