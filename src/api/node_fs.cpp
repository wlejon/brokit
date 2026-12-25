// The natives fs keeps out of fs.cpp because few programs use them: readlink,
// link and statfs. Installed when node_fs.js is first run.

#include "api/access_policy.h"
#include "api/arg_reader.h"
#include "api/fs_async.h"
#include "api/node_natives.h"
#include "api/object_builder.h"

#include <cerrno>
#include <filesystem>
#include <string>
#include <system_error>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#elif defined(__APPLE__)
#include <sys/mount.h>
#include <sys/param.h>
#else
#include <sys/vfs.h>
#endif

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

// statfs(path) -> [type, bsize, blocks, bfree, bavail, files, ffree], each a
// text: they are larger than a number holds exactly
Value js_statfs(Value, std::span<const Value> a) {
    if (a.empty()) return ev::throwTypeError("statfs: path required");
    const std::string resolved = resolveFsPathOnThread(ev::toUtf8(a[0]));
    if (auto r = fsRefusal(resolved, FsAccess::Read); !r.empty()) return throwFsDenied(r, resolved);
    unsigned long long n[7] = {};
#ifdef _WIN32
    // The volume a path is on is asked for by a directory.
    std::error_code ec;
    fs::path at = fs::absolute(u8p(resolved), ec);
    if (!ec && !fs::exists(at, ec) && !ec) ec = std::make_error_code(std::errc::no_such_file_or_directory);
    if (ec) return throwFsError("statfs", resolved.c_str(), ec);
    if (!fs::is_directory(at, ec)) at = at.parent_path();
    std::wstring dir = at.wstring();
    if (!dir.empty() && dir.back() != L'\\' && dir.back() != L'/') dir += L'\\';
    wchar_t root[MAX_PATH + 1] = {};
    DWORD perCluster = 0, perSector = 0, unused1 = 0, unused2 = 0;
    ULARGE_INTEGER mine, total, left;
    if (!GetVolumePathNameW(dir.c_str(), root, MAX_PATH) ||
        !GetDiskFreeSpaceW(root, &perSector, &unused1, &unused2, &perCluster) ||
        !GetDiskFreeSpaceExW(dir.c_str(), &mine, &total, &left))
        return throwFsError("statfs", resolved.c_str(), std::error_code(static_cast<int>(GetLastError()), std::system_category()));
    n[1] = static_cast<unsigned long long>(perSector) * perCluster;
    if (n[1] == 0) n[1] = 4096;
    n[2] = total.QuadPart / n[1];
    n[3] = left.QuadPart / n[1];
    n[4] = mine.QuadPart / n[1];
#else
    struct statfs s;
    if (::statfs(resolved.c_str(), &s) != 0)
        return throwFsError("statfs", resolved.c_str(), std::error_code(errno, std::generic_category()));
    n[0] = static_cast<unsigned long long>(s.f_type);
    n[1] = static_cast<unsigned long long>(s.f_bsize);
    n[2] = s.f_blocks;
    n[3] = s.f_bfree;
    n[4] = s.f_bavail;
    n[5] = s.f_files;
    n[6] = s.f_ffree;
#endif
    return hostArrayOf(7, [&n](size_t i) { return ev::fromUtf8(std::to_string(n[i])); });
}

} // namespace

void installNodeFsNatives() {
    ev::setGlobalFunction("__brokit_fs_statfs", 1, js_statfs);
    ev::setGlobalFunction("__brokit_fs_readlinkSync", 1, js_readlinkSync);
    ev::setGlobalFunction("__brokit_fs_linkSync", 2, js_linkSync);
}

} // namespace brokit::api
