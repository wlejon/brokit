// require('archive'): the native half, over brokit/src/compress/archive.h.
// js/archive.js has the module.

#include "compress/archive.h"

#include "api/access_policy.h"
#include "api/arg_reader.h"
#include "api/fs_async.h"
#include "api/host_class.h"
#include "api/node_natives.h"
#include "api/object_builder.h"

#include <algorithm>
#include <filesystem>
#include <memory>
#include <string>
#include <vector>

namespace brokit::api {

namespace {

namespace cz = brokit::compress;

struct OpenArchive {
    std::vector<uint8_t> bytes;   // when it is not a file
    std::unique_ptr<cz::ArchiveReader> reader;
};

struct TarFile {
    std::vector<uint8_t> bytes;
    cz::TarWriter writer{bytes};
};

HostClass g_archiveClass, g_tarClass;

std::filesystem::path u8p(const std::string& s) { return std::filesystem::path(std::u8string(s.begin(), s.end())); }

constexpr const char* kKinds[] = {"file", "directory", "symlink", "link", "other"};

// The archive that `source`, a path or bytes, holds. Null after a refusal, or
// with `error` set.
std::unique_ptr<OpenArchive> openFrom(Value source, int maxWindowBits, FsCheck& check, std::string& path, std::string& error) {
    auto a = std::make_unique<OpenArchive>();
    std::unique_ptr<cz::Source> from;
    const uint8_t* data = nullptr;
    size_t size = 0;
    if (bufferBytes(source, &data, &size)) {
        if (size) a->bytes.assign(data, data + size);
        from = cz::memorySource(a->bytes);
    } else {
        path = resolveFsPathOnThread(ev::toUtf8(source));
        check = fsCheck(path, FsAccess::Read);
        if (!check.refusal.empty()) return nullptr;
        from = cz::fileSource(u8p(check.resolved.empty() ? path : check.resolved), &error);
        if (!from) return nullptr;
    }
    cz::ArchiveOptions o;
    if (maxWindowBits) o.maxWindowBits = std::clamp(maxWindowBits, 10, 31);
    a->reader = cz::openArchive(std::move(from), o, &error);
    if (!a->reader) return nullptr;
    return a;
}

Value bytesOf(std::span<const uint8_t> bytes) {
    ev::Persistent view(ev::createTypedArray(ev::elements::Uint8, uint32_t(bytes.size())));
    ev::fillTypedArray(view.get(), bytes);
    return view.get();
}

// ---- reading ---------------------------------------------------------------

OpenArchive* archiveOf(Value v) { return static_cast<OpenArchive*>(g_archiveClass.unwrap(v)); }

// open(source, maxWindowBits)
Value archiveOpen(Value, std::span<const Value> a) {
    FsCheck check;
    std::string path, error;
    auto opened = openFrom(argAt(a, 0), ArgReader(a).getInt(1), check, path, error);
    if (!check.refusal.empty()) return throwFsDenied(check.refusal, path);
    if (!opened) return ev::throwError(error.empty() ? "this is no archive" : error);
    return g_archiveClass.make(opened.release(), [](void* p) { delete static_cast<OpenArchive*>(p); });
}

Value archiveFormat(Value self, std::span<const Value>) {
    const OpenArchive* h = archiveOf(self);
    if (!h) return ev::throwTypeError("not an archive");
    return ev::fromUtf8(h->reader->format());
}

// next(): the next entry, or null after the last.
Value archiveNext(Value self, std::span<const Value>) {
    OpenArchive* h = archiveOf(self);
    if (!h) return ev::throwTypeError("not an archive");
    cz::ArchiveEntry e;
    if (!h->reader->next(e)) {
        if (!h->reader->error().empty()) return ev::throwError(h->reader->error());
        return ev::null();
    }
    ObjectBuilder o;
    o.set("path", e.path);
    o.set("type", std::string(kKinds[size_t(e.kind)]));
    o.set("size", e.size == UINT64_MAX ? -1.0 : double(e.size));
    o.set("modified", e.modified);
    o.set("mode", double(e.mode));
    o.set("target", e.target);
    o.set("user", e.user);
    o.set("group", e.group);
    o.set("uid", double(e.uid));
    o.set("gid", double(e.gid));
    return o.build();
}

// read(most): the next bytes of the entry; none at its end.
Value archiveRead(Value self, std::span<const Value> a) {
    OpenArchive* h = archiveOf(self);
    if (!h) return ev::throwTypeError("not an archive");
    std::vector<uint8_t> room(std::clamp<uint32_t>(ArgReader(a).getUint(0, 65536), 1, 64u << 20));
    room.resize(h->reader->read(room));
    if (!h->reader->error().empty()) return ev::throwError(h->reader->error());
    return bytesOf(room);
}

// extract(source, directory, overwrite, links, strip, maxBytes, maxEntries, maxWindowBits)
Value archiveExtract(Value, std::span<const Value> a) {
    const ArgReader args(a);
    const std::string directory = resolveFsPathOnThread(args.getString(1), true);
    const FsCheck to = fsCheck(directory, FsAccess::Write);
    if (!to.refusal.empty()) return throwFsDenied(to.refusal, directory);
    FsCheck check;
    std::string path, error;
    const auto opened = openFrom(argAt(a, 0), args.getInt(7), check, path, error);
    if (!check.refusal.empty()) return throwFsDenied(check.refusal, path);
    if (!opened) return ev::throwError(error.empty() ? "this is no archive" : error);
    cz::ExtractOptions o;
    o.overwrite = args.getBool(2, true);
    o.links = args.getBool(3, true);
    o.strip = args.getUint(4);
    if (args.has(5)) o.maxBytes = uint64_t(std::max<int64_t>(0, i64At(a, 5)));
    if (args.has(6)) o.maxEntries = uint64_t(std::max<int64_t>(0, i64At(a, 6)));
    cz::Extracted done;
    if (!cz::extractArchive(*opened->reader, u8p(to.resolved.empty() ? directory : to.resolved), o, done, &error)) {
        return ev::throwError(error);
    }
    ObjectBuilder r;
    r.set("files", double(done.files));
    r.set("directories", double(done.directories));
    r.set("links", double(done.links));
    r.set("skipped", double(done.skipped));
    r.set("bytes", double(done.bytes));
    return r.build();
}

// ---- writing tar -----------------------------------------------------------

TarFile* tarOf(Value v) { return static_cast<TarFile*>(g_tarClass.unwrap(v)); }

Value tarCreate(Value, std::span<const Value>) {
    return g_tarClass.make(new TarFile, [](void* p) { delete static_cast<TarFile*>(p); });
}

// add(path, type, content, modified, mode, target, user, group, uid, gid)
Value tarAdd(Value self, std::span<const Value> a) {
    TarFile* t = tarOf(self);
    if (!t) return ev::throwTypeError("not a tar file");
    const ArgReader args(a);
    cz::ArchiveEntry e;
    e.path = args.getString(0);
    const std::string type = args.getString(1);
    const auto* kind = std::find(std::begin(kKinds), std::end(kKinds) - 1, type);
    if (kind == std::end(kKinds) - 1) return ev::throwTypeError("unknown type of entry: " + type);
    e.kind = cz::ArchiveEntry::Kind(kind - std::begin(kKinds));
    e.modified = args.getDouble(3);
    e.mode = args.getUint(4) & 07777;
    e.target = args.getString(5);
    e.user = args.getString(6);
    e.group = args.getString(7);
    e.uid = args.getUint(8);
    e.gid = args.getUint(9);
    const uint8_t* data = nullptr;
    size_t size = 0;
    if (args.has(2) && !bufferBytes(args.get(2), &data, &size)) return ev::throwTypeError("the content must be bytes");
    e.size = size;
    t->writer.add(e, {data, size});
    return ev::undefined();
}

Value tarFinish(Value self, std::span<const Value>) {
    TarFile* t = tarOf(self);
    if (!t) return ev::throwTypeError("not a tar file");
    t->writer.finish();
    if (t->bytes.size() > ev::kMaxArrayBufferBytes) return ev::throwError("the tar file is too large for one buffer");
    const std::vector<uint8_t> bytes = std::move(t->bytes);
    t->bytes.clear();
    return bytesOf(bytes);
}

} // namespace

void installArchiveNatives() {
    g_archiveClass.install("__BrokitArchive", 0, nullptr, [](ObjectBuilder& proto) {
        proto.def("format", 0, archiveFormat);
        proto.def("next", 0, archiveNext);
        proto.def("read", 1, archiveRead);
    });
    g_tarClass.install("__BrokitTarFile", 0, nullptr, [](ObjectBuilder& proto) {
        proto.def("add", 10, tarAdd);
        proto.def("finish", 0, tarFinish);
    });
    ObjectBuilder ns;
    ns.def("open", 2, archiveOpen);
    ns.def("extract", 8, archiveExtract);
    ns.def("tar", 0, tarCreate);
    ev::setGlobalValue("__brokit_archive", ns.get());
}

} // namespace brokit::api
