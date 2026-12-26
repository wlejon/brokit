// See fs_nofollow.h.

#include "api/fs_nofollow.h"

#if !defined(_WIN32)

#include <algorithm>
#include <cerrno>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>

namespace brokit::api {

namespace {

// How a directory on the way is opened: for traversal only where the system
// has it (Linux O_PATH, else O_SEARCH), so a folder that may be searched but
// not listed is still walked through.
#if defined(O_PATH)
constexpr int kDirFlags = O_PATH | O_DIRECTORY;
#elif defined(O_SEARCH)
constexpr int kDirFlags = O_SEARCH | O_DIRECTORY;
#else
constexpr int kDirFlags = O_RDONLY | O_DIRECTORY;
#endif

}  // namespace

int openNoFollow(const std::string& resolved, int flags, unsigned mode)
{
    if (resolved.empty() || resolved[0] != '/') {
        errno = EINVAL;
        return -1;
    }
    int dir = ::open("/", kDirFlags | O_CLOEXEC);
    if (dir < 0) return -1;
    size_t pos = 1;
    for (;;) {
        const size_t slash = resolved.find('/', pos);
        const std::string comp = resolved.substr(pos, slash == std::string::npos ? std::string::npos : slash - pos);
        if (slash == std::string::npos) {
            if (comp.empty()) {  // the path was "/" itself
                errno = EISDIR;
                ::close(dir);
                return -1;
            }
            const int fd = ::openat(dir, comp.c_str(), flags | O_NOFOLLOW | O_CLOEXEC, static_cast<mode_t>(mode));
            const int e = errno;
            ::close(dir);
            errno = e;
            return fd;
        }
        pos = slash + 1;
        if (comp.empty() || comp == ".") continue;
        const int sub = ::openat(dir, comp.c_str(), kDirFlags | O_NOFOLLOW | O_CLOEXEC);
        const int e = errno;
        ::close(dir);
        if (sub < 0) {
            errno = e;
            return -1;
        }
        dir = sub;
    }
}

FdRead readFdRange(int fd, bool hasOffset, uint64_t offset, bool hasLength, uint64_t length)
{
    FdRead r;
    struct stat st{};
    if (::fstat(fd, &st) != 0) {
        r.err = errno;
        return r;
    }
    if (S_ISDIR(st.st_mode)) {
        r.isDir = true;
        return r;
    }
    const uint64_t off = hasOffset ? offset : 0;
    if (S_ISREG(st.st_mode) && st.st_size > 0) {
        const uint64_t size = static_cast<uint64_t>(st.st_size);
        if (off >= size) return r;
        const uint64_t avail = size - off;
        const uint64_t want = hasLength ? std::min(avail, length) : avail;
        if (want > UINT32_MAX) {
            r.tooLarge = true;
            return r;
        }
        r.data.resize(static_cast<size_t>(want));
        size_t got = 0;
        while (got < r.data.size()) {
            const ssize_t n = ::pread(fd, r.data.data() + got, r.data.size() - got, static_cast<off_t>(off + got));
            if (n < 0 && errno == EINTR) continue;
            if (n < 0) {
                r.err = errno;
                return r;
            }
            if (n == 0) break;
            got += static_cast<size_t>(n);
        }
        r.data.resize(got);
        return r;
    }
    // Size unknown (a proc file, a pipe): skip `off`, then read to the end or
    // `length`.
    char buf[16384];
    uint64_t skip = off;
    uint64_t left = hasLength ? length : UINT64_MAX;
    while (left > 0) {
        const size_t step = static_cast<size_t>(std::min<uint64_t>(skip > 0 ? skip : left, sizeof(buf)));
        const ssize_t n = ::read(fd, buf, step);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) {
            r.err = errno;
            return r;
        }
        if (n == 0) break;
        if (skip > 0) {
            skip -= static_cast<uint64_t>(n);
            continue;
        }
        if (r.data.size() + static_cast<size_t>(n) > UINT32_MAX) {
            r.tooLarge = true;
            r.data.clear();
            return r;
        }
        r.data.append(buf, static_cast<size_t>(n));
        left -= static_cast<uint64_t>(n);
    }
    return r;
}

int writeFdAll(int fd, const char* data, size_t len)
{
    size_t done = 0;
    while (done < len) {
        const ssize_t n = ::write(fd, data + done, len - done);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0) return errno;
        done += static_cast<size_t>(n);
    }
    return 0;
}

int writeFdAll(int fd, const std::string& data)
{
    return writeFdAll(fd, data.data(), data.size());
}

}  // namespace brokit::api

#endif
