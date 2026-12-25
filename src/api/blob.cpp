#include "api/api.h"
#include "api/host_class.h"
#include "api/arg_reader.h"
#include "api/text_codec.h"
#include "api/web_natives.h"
#include "runtime/runtime.h"

#include <algorithm>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <functional>
#include <memory>
#include <string>
#include <string_view>
#include <vector>

extern "C" void bronze_blob_main();

// The bytes behind Blob and File, whose classes are js/blob.js's.

namespace brokit::api {

namespace {

inline constexpr uint32_t kBlobTag = 0x424C4F42u; // 'BLOB'
inline constexpr uint32_t kFileTag = 0x46494C45u; // 'FILE'

// A blob's bytes, which never change: every blob, snapshot and URL made of one
// shares them, on any thread.
class SharedBytes {
public:
    SharedBytes& operator=(std::vector<uint8_t>&& v) {
        held_ = std::make_shared<const std::vector<uint8_t>>(std::move(v));
        return *this;
    }
    template <class It>
    void assign(It from, It to) { *this = std::vector<uint8_t>(from, to); }
    operator const std::vector<uint8_t>&() const { return all(); }
    const uint8_t* data() const { return all().data(); }
    size_t size() const { return all().size(); }
    auto begin() const { return all().begin(); }
    auto end() const { return all().end(); }

private:
    const std::vector<uint8_t>& all() const {
        static const std::vector<uint8_t> none;
        return held_ ? *held_ : none;
    }
    std::shared_ptr<const std::vector<uint8_t>> held_;
};

struct BlobData {
    uint32_t tag = kBlobTag;
    SharedBytes bytes;
    std::string type;
    // **A blob whose bytes are still on the disk** (`makeFileOnDisk`): a File a
    // host built for a dropped or picked file. Its `size` and `slice` need no
    // bytes, and the first thing that does reads its range once into `bytes`
    // (`ensureLoaded`). Reading the file up front made a 12 GB drop a minute of
    // frozen window and then a crash, for a page that wanted only its path.
    std::string diskPath;
    uint64_t diskOffset = 0;
    uint64_t diskSize = 0;
    bool onDisk = false;
};

/// The blob's length, whether or not its bytes have been read.
uint64_t blobSize(const BlobData* b) {
    return b->onDisk ? b->diskSize : static_cast<uint64_t>(b->bytes.size());
}

/// The bytes of a disk-backed blob. A file that has gone or shrunk leaves what
/// could be read (possibly nothing): the bytes are what the disk has, which is
/// the most a later read can say.
std::vector<uint8_t> readDisk(const BlobData* b) {
    std::vector<uint8_t> out;
#if defined(_WIN32)
    // The path is UTF-8, which fopen would read in the ANSI code page.
    std::FILE* f = _wfopen(
        std::filesystem::path(std::u8string(b->diskPath.begin(), b->diskPath.end())).c_str(), L"rb");
#else
    std::FILE* f = std::fopen(b->diskPath.c_str(), "rb");
#endif
    if (!f) return out;
    out.resize(static_cast<size_t>(b->diskSize));
    size_t got = 0;
#if defined(_WIN32)
    if (_fseeki64(f, static_cast<__int64>(b->diskOffset), SEEK_SET) == 0)
#else
    if (fseeko(f, static_cast<off_t>(b->diskOffset), SEEK_SET) == 0)
#endif
        got = std::fread(out.data(), 1, out.size(), f);
    std::fclose(f);
    out.resize(got);
    return out;
}

/// Reads a disk-backed blob's bytes into it, once.
void ensureLoaded(BlobData* b) {
    if (!b || !b->onDisk) return;
    b->onDisk = false;
    b->bytes = readDisk(b);
}

struct FileData {
    uint32_t tag = kFileTag;
    BlobData blob;
    std::string name;
    double lastModified = 0;
    // Path relative to the directory the file was picked or dropped from;
    // empty for a File built any other way.
    std::string webkitRelativePath;
};

HostClass g_blobClass;
HostClass g_fileClass;

void blobDtor(void* p) { delete static_cast<BlobData*>(p); }
void fileDtor(void* p) { delete static_cast<FileData*>(p); }

// Brand first (host_class.h): a payload's own tag is read only once the
// handle is known to be one this class made.
FileData* getFileData(Value v) {
    auto* f = static_cast<FileData*>(g_fileClass.unwrap(v));
    if (!f || f->tag != kFileTag) return nullptr;
    return f;
}

BlobData* getBlobData(Value v) {
    if (FileData* f = getFileData(v)) return &f->blob;
    auto* b = static_cast<BlobData*>(g_blobClass.unwrap(v));
    return (b && b->tag == kBlobTag) ? b : nullptr;
}

std::string usvAt(std::span<const Value> a, size_t i) {
    std::string s = strAt(a, i);
    scrubSurrogates(s);
    return s;
}

// The bytes of the parts blob.js has converted: strings, blobs, buffers and
// views (a DataView too).
std::vector<uint8_t> bytesOfParts(Value list) {
    std::vector<uint8_t> out;
    const ev::Persistent parts(list);
    const uint32_t count = saturateU32(ev::toDouble(ev::getProperty(parts.get(), "length")));
    for (uint32_t i = 0; i < count; ++i) {
        const Value part = ev::getElement(parts.get(), i);
        if (BlobData* b = getBlobData(part)) {
            ensureLoaded(b);
            out.insert(out.end(), b->bytes.begin(), b->bytes.end());
        } else if (ev::isString(part)) {
            std::string s = ev::toUtf8(part);
            scrubSurrogates(s);
            out.insert(out.end(), s.begin(), s.end());
        } else if (const ev::BufferView view = ev::decodeBufferView(part); view.data) {
            out.insert(out.end(), view.data, view.data + view.byteLength);
        } else {
            const uint8_t* data = nullptr;
            size_t len = 0;
            if (bufferBytes(part, &data, &len) && data) out.insert(out.end(), data, data + len);
        }
    }
    return out;
}

std::string base64Encode(const std::vector<uint8_t>& in) {
    static const char* kAlphabet =
        "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    std::string out;
    out.reserve(((in.size() + 2) / 3) * 4);
    size_t i = 0;
    for (; i + 2 < in.size(); i += 3) {
        const uint32_t n = (uint32_t(in[i]) << 16) | (uint32_t(in[i + 1]) << 8) |
                           uint32_t(in[i + 2]);
        out += kAlphabet[(n >> 18) & 63];
        out += kAlphabet[(n >> 12) & 63];
        out += kAlphabet[(n >> 6) & 63];
        out += kAlphabet[n & 63];
    }
    if (i + 1 == in.size()) {
        const uint32_t n = uint32_t(in[i]) << 16;
        out += kAlphabet[(n >> 18) & 63];
        out += kAlphabet[(n >> 12) & 63];
        out += "==";
    } else if (i + 2 == in.size()) {
        const uint32_t n = (uint32_t(in[i]) << 16) | (uint32_t(in[i + 1]) << 8);
        out += kAlphabet[(n >> 18) & 63];
        out += kAlphabet[(n >> 12) & 63];
        out += kAlphabet[(n >> 6) & 63];
        out += '=';
    }
    return out;
}

thread_local HostTaskPoster g_hostTaskPoster;

// ---- what blob.js calls, on __brokit_web (web_natives.h) ---------------------

// blobMake(parts, type)
Value blobMake(Value, std::span<const Value> a) {
    auto* b = new BlobData();
    b->type = strAt(a, 1);
    b->bytes = bytesOfParts(argAt(a, 0));
    return g_blobClass.make(b, blobDtor);
}

// fileMake(parts, type, name, lastModified, webkitRelativePath)
Value fileMake(Value, std::span<const Value> a) {
    auto* f = new FileData();
    f->blob.type = strAt(a, 1);
    f->name = usvAt(a, 2);
    f->lastModified = numAt(a, 3);
    f->webkitRelativePath = usvAt(a, 4);
    f->blob.bytes = bytesOfParts(argAt(a, 0));
    return g_fileClass.make(f, fileDtor);
}

// blobSize(value) -> its size, or -1 for what is no Blob
Value blobSizeOf(Value, std::span<const Value> a) {
    const BlobData* b = getBlobData(argAt(a, 0));
    return ev::fromDouble(b ? static_cast<double>(blobSize(b)) : -1.0);
}

Value blobTypeOf(Value, std::span<const Value> a) {
    const BlobData* b = getBlobData(argAt(a, 0));
    return ev::fromUtf8(b ? std::string_view(b->type) : std::string_view());
}

// blobSlice(blob, from, to, type), from and to within it
Value blobSlice(Value, std::span<const Value> a) {
    const BlobData* b = getBlobData(argAt(a, 0));
    if (!b) return ev::throwTypeError("Blob.slice: not called on a Blob");
    const uint64_t size = blobSize(b);
    const uint64_t from = std::min(static_cast<uint64_t>(std::max<int64_t>(i64At(a, 1), 0)), size);
    const uint64_t to = std::clamp(static_cast<uint64_t>(std::max<int64_t>(i64At(a, 2), 0)), from, size);

    auto* slice = new BlobData();
    slice->type = strAt(a, 3);
    if (b->onDisk) {
        // A range of the same file, still unread.
        slice->onDisk = true;
        slice->diskPath = b->diskPath;
        slice->diskOffset = b->diskOffset + from;
        slice->diskSize = to - from;
    } else {
        slice->bytes.assign(b->bytes.begin() + static_cast<ptrdiff_t>(from), b->bytes.begin() + static_cast<ptrdiff_t>(to));
    }
    return g_blobClass.make(slice, blobDtor);
}

// blobRead(blob, from, to) -> Uint8Array
Value blobRead(Value, std::span<const Value> a) {
    BlobData* b = getBlobData(argAt(a, 0));
    if (!b) return ev::throwTypeError("Blob: not called on a Blob");
    ensureLoaded(b);
    const size_t size = b->bytes.size();
    const size_t from = std::min(static_cast<size_t>(std::max<int64_t>(i64At(a, 1), 0)), size);
    const size_t to = std::clamp(static_cast<size_t>(std::max<int64_t>(i64At(a, 2), 0)), from, size);
    const std::vector<uint8_t> bytes(b->bytes.begin() + static_cast<ptrdiff_t>(from), b->bytes.begin() + static_cast<ptrdiff_t>(to));
    const ev::Persistent out(ev::createTypedArray(ev::elements::Uint8, static_cast<uint32_t>(bytes.size())));
    if (!bytes.empty()) ev::fillTypedArray(out.get(), std::span<const uint8_t>(bytes));
    return out.get();
}

// blobText(blob, encoding) -> its text ("decode": a byte order mark first)
Value blobText(Value, std::span<const Value> a) {
    BlobData* b = getBlobData(argAt(a, 0));
    if (!b) return ev::fromUtf8("");
    ensureLoaded(b);
    return ev::fromUtf8(decodeText(b->bytes, static_cast<TextEncoding>(u32At(a, 1))));
}

// blobBinary(blob) -> a character for each byte
Value blobBinary(Value, std::span<const Value> a) {
    BlobData* b = getBlobData(argAt(a, 0));
    if (!b) return ev::fromUtf8("");
    ensureLoaded(b);
    std::string utf8;
    utf8.reserve(b->bytes.size() * 2);
    for (uint8_t c : b->bytes) {
        if (c < 0x80) {
            utf8 += static_cast<char>(c);
        } else {
            utf8 += static_cast<char>(0xC0 | (c >> 6));
            utf8 += static_cast<char>(0x80 | (c & 0x3F));
        }
    }
    return ev::fromUtf8(utf8);
}

Value blobBase64(Value, std::span<const Value> a) {
    BlobData* b = getBlobData(argAt(a, 0));
    if (!b) return ev::fromUtf8("");
    ensureLoaded(b);
    return ev::fromUtf8(base64Encode(b->bytes));
}

// fileFacts(file) -> [name, lastModified, webkitRelativePath], or null for
// what is no File
Value fileFactsOf(Value, std::span<const Value> a) {
    FileFacts facts;
    if (!fileFacts(argAt(a, 0), facts)) return ev::null();
    return hostArrayOf(3, [&facts](size_t i) {
        return i == 1 ? ev::fromDouble(facts.lastModified) : ev::fromUtf8(i == 0 ? facts.name : facts.webkitRelativePath);
    });
}

// postTask(fn): fn is called in a task of its own, by the host's poster where
// it has set one.
Value postTask(Value, std::span<const Value> a) {
    const ev::Persistent fn(argAt(a, 0));
    if (g_hostTaskPoster) {
        g_hostTaskPoster([fn] { ev::call(fn.get(), ev::undefined(), {}); });
        return ev::undefined();
    }
    const ev::Persistent setTimeoutFn(ev::getProperty(ev::getGlobal("globalThis"), "setTimeout"));
    if (ev::isFunction(setTimeoutFn.get())) {
        const Value args[2] = {fn.get(), ev::fromDouble(0)};
        ev::call(setTimeoutFn.get(), ev::undefined(), args);
    }
    return ev::undefined();
}

} // namespace

bool blobBytes(Value val, const uint8_t** data, size_t* len, std::string* type) {
    BlobData* b = getBlobData(val);
    if (!b) return false;
    ensureLoaded(b);
    *data = b->bytes.data();
    *len = b->bytes.size();
    if (type) *type = b->type;
    return true;
}

Value makeFileOnDisk(const std::string& path, const std::string& name,
                     const std::string& type, double lastModified, uint64_t size) {
    auto* f = new FileData();
    f->blob.type = type;
    f->blob.onDisk = true;
    f->blob.diskPath = path;
    f->blob.diskSize = size;
    f->name = name;
    f->lastModified = lastModified;
    return g_fileClass.make(f, fileDtor);
}

bool fileFacts(Value val, FileFacts& out) {
    const FileData* f = getFileData(val);
    if (!f) return false;
    out.name = f->name;
    out.lastModified = f->lastModified;
    out.webkitRelativePath = f->webkitRelativePath;
    return true;
}

struct BlobSnapshot {
    BlobData blob;
    bool isFile = false;
    FileFacts facts;
};

std::shared_ptr<const BlobSnapshot> blobSnapshot(Value val) {
    const BlobData* b = getBlobData(val);
    if (!b) return nullptr;
    auto out = std::make_shared<BlobSnapshot>();
    out->blob = *b;
    out->isFile = fileFacts(val, out->facts);
    return out;
}

Value blobOfSnapshot(const BlobSnapshot& from) {
    if (!from.isFile) return g_blobClass.make(new BlobData(from.blob), blobDtor);
    auto* f = new FileData();
    f->blob = from.blob;
    f->name = from.facts.name;
    f->lastModified = from.facts.lastModified;
    f->webkitRelativePath = from.facts.webkitRelativePath;
    return g_fileClass.make(f, fileDtor);
}

void readBlobSnapshot(const BlobSnapshot& from, std::vector<uint8_t>& bytes, std::string& type) {
    if (from.blob.onDisk) bytes = readDisk(&from.blob);
    else bytes.assign(from.blob.bytes.begin(), from.blob.bytes.end());
    type = from.blob.type;
}

Value makeBlob(std::span<const uint8_t> bytes, const std::string& type) {
    auto* b = new BlobData();
    b->bytes.assign(bytes.begin(), bytes.end());
    b->type = type;
    return g_blobClass.make(b, blobDtor);
}

Value makeFile(std::span<const uint8_t> bytes, const std::string& type, const FileFacts& facts) {
    auto* f = new FileData();
    f->blob.bytes.assign(bytes.begin(), bytes.end());
    f->blob.type = type;
    f->name = facts.name;
    f->lastModified = facts.lastModified;
    f->webkitRelativePath = facts.webkitRelativePath;
    return g_fileClass.make(f, fileDtor);
}

bool setFileWebkitRelativePath(Value file, std::string_view path) {
    FileData* f = getFileData(file);
    if (!f) return false;
    f->webkitRelativePath.assign(path.begin(), path.end());
    return true;
}

void setHostTaskPoster(HostTaskPoster poster) {
    g_hostTaskPoster = std::move(poster);
}

void installBlob() {
    defineWebNative("nativeNewline", [](Value, std::span<const Value>) {
#if defined(_WIN32)
        return ev::fromUtf8("\r\n");
#else
        return ev::fromUtf8("\n");
#endif
    }, 0);
    defineWebNative("blobMake", blobMake, 2);
    defineWebNative("fileMake", fileMake, 5);
    defineWebNative("blobSize", blobSizeOf, 1);
    defineWebNative("blobType", blobTypeOf, 1);
    defineWebNative("blobSlice", blobSlice, 4);
    defineWebNative("blobRead", blobRead, 3);
    defineWebNative("blobText", blobText, 2);
    defineWebNative("blobBinary", blobBinary, 1);
    defineWebNative("blobBase64", blobBase64, 1);
    defineWebNative("fileFacts", fileFactsOf, 1);
    defineWebNative("postTask", postTask, 1);
    // blobClone(value) -> a Blob or File like it, or null for what is none
    defineWebNative("blobClone", [](Value, std::span<const Value> a) {
        const auto held = blobSnapshot(argAt(a, 0));
        return held ? blobOfSnapshot(*held) : ev::null();
    }, 1);

    bronze::embed::runEntry(bronze_blob_main);

    // The handles made here are of the classes that made.
    g_blobClass.bind("Blob");
    g_fileClass.bind("File");
    g_fileClass.inherit(g_blobClass);
}

} // namespace brokit::api
