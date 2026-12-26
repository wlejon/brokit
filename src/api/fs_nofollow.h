// Opening a path the access gate checked without following a link put in
// after the check, and reading and writing through the descriptor (POSIX).
// fs_async's workers run on the pool after the gate was asked on the JS
// thread: a script that swaps a checked file for a symlink in between must
// not have the worker follow it.
#pragma once

#if !defined(_WIN32)

#include <cstdint>
#include <string>

namespace brokit::api {

/// Opens `resolved`, an absolute, symlink-free path as the gate checked it
/// (resolveAccessPath), with openat a component at a time and O_NOFOLLOW at
/// every one: a symlink found anywhere on the way was put there after the
/// check, and the open fails (ELOOP, ENOTDIR) rather than following it.
/// `flags` as for open(2); O_NOFOLLOW and O_CLOEXEC are added. The
/// descriptor, or -1 with errno set.
int openNoFollow(const std::string& resolved, int flags, unsigned mode = 0666);

struct FdRead {
    int err = 0;            // errno of a failed read, 0 on success
    bool isDir = false;     // the descriptor is a directory (EISDIR)
    bool tooLarge = false;  // the slice exceeds UINT32_MAX bytes
    std::string data;
};

/// The bytes of [offset, offset + length) of `fd` (to its end when
/// !hasLength). A regular file of known size is read with pread; one of size
/// 0 (proc files, pipes) is read to its end, skipping `offset` bytes.
FdRead readFdRange(int fd, bool hasOffset, uint64_t offset, bool hasLength, uint64_t length);

/// Writes all of `data` to `fd`: 0, or the errno of the failed write.
int writeFdAll(int fd, const char* data, size_t len);
int writeFdAll(int fd, const std::string& data);

}  // namespace brokit::api

#endif
