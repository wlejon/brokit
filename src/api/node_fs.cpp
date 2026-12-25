// The natives fs keeps out of fs.cpp because few programs use them: readlink
// and link. Installed when node_fs.js is first run.

#include "api/access_policy.h"
#include "api/arg_reader.h"
#include "api/fs_async.h"
#include "api/node_natives.h"

#include <filesystem>
#include <string>

namespace fs = std::filesystem;

namespace brokit::api {

namespace {

fs::path u8p(const std::string& s) { return fs::path(std::u8string(s.begin(), s.end())); }

std::string u8s(const fs::path& p) {
    const std::u8string s = p.u8string();
    return std::string(s.begin(), s.end());
}

// readlinkSync(path)
Value js_readlinkSync(Value, std::span<const Value> a) {
    if (a.empty()) return ev::throwTypeError("readlinkSync: path required");
    const std::string resolved = resolveFsPathOnThread(ev::toUtf8(a[0]));
    // The link itself is what is read, not what it points to.
    if (auto r = fsRefusal(resolved, FsAccess::Read, false); !r.empty()) return throwFsDenied(r, resolved, false);
    std::error_code ec;
    const fs::path target = fs::read_symlink(u8p(resolved), ec);
    if (ec) return throwFsError("readlink", resolved.c_str(), ec);
    return ev::fromUtf8(u8s(target));
}

// linkSync(existing, path): a second name for the same file, so it takes what
// reading and writing that file would.
Value js_linkSync(Value, std::span<const Value> a) {
    if (a.size() < 2) return ev::throwTypeError("linkSync: existing path and new path required");
    const std::string from = resolveFsPathOnThread(ev::toUtf8(a[0]));
    const std::string to = resolveFsPathOnThread(ev::toUtf8(a[1]), /*forCreate=*/true);
    if (auto r = fsRefusal(from, FsAccess::Read); !r.empty()) return throwFsDenied(r, from);
    if (auto r = fsRefusal(from, FsAccess::Write); !r.empty()) return throwFsDenied(r, from);
    if (auto r = fsRefusal(to, FsAccess::Write); !r.empty()) return throwFsDenied(r, to);
    std::error_code ec;
    fs::create_hard_link(u8p(from), u8p(to), ec);
    if (ec) return throwFsError("link", from.c_str(), ec);
    return ev::undefined();
}

} // namespace

void installNodeFsNatives() {
    ev::setGlobalFunction("__brokit_fs_readlinkSync", 1, js_readlinkSync);
    ev::setGlobalFunction("__brokit_fs_linkSync", 2, js_linkSync);
}

} // namespace brokit::api
