// The connection between a process and one it forked (js/node_ipc.js): a Unix
// socket, on Windows too, in a directory of its own under a name nobody can
// guess, which the child finds in its environment (BROKIT_CHANNEL). The bytes
// are net.cpp's to carry: each end is a TcpConn handle, as an accepted
// connection is. What is here is making the two ends, and handing an open
// socket to the other process: as the system's description of a duplicate on
// Windows, and elsewhere as a descriptor over a second socket beside the first.
//
// The access gate is not asked: a channel exists only for a child that was
// allowed to be started, and leads nowhere else.

#include "api/net_internal.h"
#include "api/node_natives.h"

#ifdef _WIN32
#include <afunix.h>
#include <windows.h>
#else
#include <sys/stat.h>
#include <sys/un.h>
#endif

#include <atomic>
#include <cstdlib>
#include <filesystem>
#include <random>
#include <string>
#include <unordered_map>

namespace brokit::api {

namespace {

namespace fs = std::filesystem;

constexpr const char* kVariable = "BROKIT_CHANNEL";
constexpr size_t kNameLength = 32;

struct Link {
    std::string dir;                                // the parent's to remove; empty once it has
    socket_t handles = BROKIT_INVALID_SOCKET;       // carries descriptors (not on Windows)
    socket_t handlesWait = BROKIT_INVALID_SOCKET;   // where the child connects for it
};

std::unordered_map<int, Link>& links()
{
    static thread_local std::unordered_map<int, Link> all;
    return all;
}

int addLink(Link link)
{
    static thread_local int next = 1;
    const int id = next++;
    links()[id] = std::move(link);
    return id;
}

std::string channelDir(const std::string& name)
{
    std::error_code ec;
    const std::u8string dir = (fs::temp_directory_path(ec) / ("brokit-" + name)).u8string();
    return std::string(dir.begin(), dir.end());
}

fs::path pathOf(const std::string& utf8) { return fs::path(std::u8string(utf8.begin(), utf8.end())); }

bool addressOf(const std::string& path, sockaddr_un& out)
{
    out = {};
    out.sun_family = AF_UNIX;
    if (path.size() >= sizeof(out.sun_path)) return false;
    std::memcpy(out.sun_path, path.data(), path.size());
    return true;
}

// A socket no other child inherits.
socket_t unixSocket()
{
    const socket_t fd = ::socket(AF_UNIX, SOCK_STREAM, 0);
    if (fd == BROKIT_INVALID_SOCKET) return fd;
#ifdef _WIN32
    SetHandleInformation(reinterpret_cast<HANDLE>(fd), HANDLE_FLAG_INHERIT, 0);
#else
    fcntl(fd, F_SETFD, FD_CLOEXEC);
#ifdef __APPLE__
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &one, sizeof(one));
#endif
#endif
    return fd;
}

socket_t listenAt(const std::string& path)
{
    sockaddr_un address;
    if (!addressOf(path, address)) return BROKIT_INVALID_SOCKET;
    const socket_t fd = unixSocket();
    if (fd == BROKIT_INVALID_SOCKET) return fd;
    if (::bind(fd, reinterpret_cast<sockaddr*>(&address), sizeof(address)) != 0 || ::listen(fd, 1) != 0) {
        brokit_closesocket(fd);
        return BROKIT_INVALID_SOCKET;
    }
    setNonBlocking(fd);
    return fd;
}

socket_t connectTo(const std::string& path)
{
    sockaddr_un address;
    if (!addressOf(path, address)) return BROKIT_INVALID_SOCKET;
    const socket_t fd = unixSocket();
    if (fd == BROKIT_INVALID_SOCKET) return fd;
    if (::connect(fd, reinterpret_cast<sockaddr*>(&address), sizeof(address)) != 0) {
        brokit_closesocket(fd);
        return BROKIT_INVALID_SOCKET;
    }
    return fd;
}

void closeQuietly(socket_t& fd)
{
    if (fd != BROKIT_INVALID_SOCKET) brokit_closesocket(fd);
    fd = BROKIT_INVALID_SOCKET;
}

void removeDir(Link& link)
{
    if (link.dir.empty()) return;
    std::error_code ec;
    const fs::path dir = pathOf(link.dir);
    fs::remove(dir / "m", ec);
    fs::remove(dir / "h", ec);
    fs::remove(dir, ec);
    link.dir.clear();
}

#ifndef _WIN32
// The child's second connection is there before its first is.
void acceptHandles(Link& link)
{
    if (link.handlesWait == BROKIT_INVALID_SOCKET) return;
    link.handles = ::accept(link.handlesWait, nullptr, nullptr);
    if (link.handles != BROKIT_INVALID_SOCKET) fcntl(link.handles, F_SETFD, FD_CLOEXEC);
    closeQuietly(link.handlesWait);
}
#endif

int adopt(socket_t fd, NetHandle::Kind kind)
{
    setNonBlocking(fd);
    NetHandle* h = newTcpHandle();
    h->kind = kind;
    h->fd = fd;
    netHandles()[h->id] = h;
    return h->id;
}

// __brokit_ipc_listen() -> { listener, link, name }: the end that waits; name
// is what the child's BROKIT_CHANNEL has to be.
Value js_listen(Value, std::span<const Value>)
{
    ensureSocketsInit();
    std::random_device random;
    std::string name;
    while (name.size() < kNameLength) {
        const unsigned v = random();
        for (int shift = 0; shift < 32 && name.size() < kNameLength; shift += 4) name += "0123456789abcdef"[(v >> shift) & 15];
    }
    Link link;
    const std::string dir = channelDir(name);
#ifdef _WIN32
    // (The user's own temporary directory lets nobody else in.)
    std::error_code ec;
    const bool made = fs::create_directory(pathOf(dir), ec);
#else
    const bool made = ::mkdir(dir.c_str(), 0700) == 0;
#endif
    if (!made) return ev::throwError("fork: no directory for the channel: " + dir);
    link.dir = dir;
    socket_t fd = listenAt(dir + "/m");
#ifndef _WIN32
    if (fd != BROKIT_INVALID_SOCKET) {
        link.handlesWait = listenAt(dir + "/h");
        if (link.handlesWait == BROKIT_INVALID_SOCKET) closeQuietly(fd);
    }
#endif
    if (fd == BROKIT_INVALID_SOCKET) {
        removeDir(link);
        return ev::throwError("fork: no socket for the channel in " + dir);
    }
    const int listener = adopt(fd, NetHandle::Kind::TcpListener);
    ObjectBuilder out;
    out.set("listener", static_cast<double>(listener));
    out.set("link", static_cast<double>(addLink(std::move(link))));
    out.set("name", name);
    return out.build();
}

// __brokit_ipc_ready(link): the child has connected; nothing is left on disk.
Value js_ready(Value, std::span<const Value> args)
{
    auto it = links().find(i32At(args, 0));
    if (it == links().end()) return ev::undefined();
#ifndef _WIN32
    acceptHandles(it->second);
#endif
    removeDir(it->second);
    return ev::undefined();
}

// __brokit_ipc_open() -> { id, link }: the end this process was started with,
// once; null when it has none, or its parent is gone. The variable is taken
// out of the environment, so that its own children do not see it.
Value js_open(Value, std::span<const Value>)
{
    static std::atomic<bool> taken{false};
    if (taken.exchange(true)) return ev::null();
    std::string name;
#ifdef _WIN32
    char text[kNameLength + 2] = {};
    const DWORD n = GetEnvironmentVariableA(kVariable, text, sizeof(text));
    if (n > 0 && n < sizeof(text)) name.assign(text, n);
    SetEnvironmentVariableA(kVariable, nullptr);
    _putenv_s(kVariable, "");
#else
    if (const char* text = std::getenv(kVariable)) name = text;
    ::unsetenv(kVariable);
#endif
    if (name.size() != kNameLength || name.find_first_not_of("0123456789abcdef") != std::string::npos) return ev::null();
    ensureSocketsInit();
    const std::string dir = channelDir(name);
    Link link;
#ifndef _WIN32
    link.handles = connectTo(dir + "/h");
    if (link.handles == BROKIT_INVALID_SOCKET) return ev::null();
#endif
    const socket_t fd = connectTo(dir + "/m");
    if (fd == BROKIT_INVALID_SOCKET) {
        closeQuietly(link.handles);
        return ev::null();
    }
    const int id = adopt(fd, NetHandle::Kind::TcpConn);
    ObjectBuilder out;
    out.set("id", static_cast<double>(id));
    out.set("link", static_cast<double>(addLink(std::move(link))));
    return out.build();
}

// __brokit_ipc_give(link, id, pid): the open socket `id` goes to the process
// at the other end, whose number is `pid`. Answers what take() there needs, a
// Uint8Array, or undefined. Ours stays open: it is to be closed when the other
// has said that it has it.
Value js_give(Value, std::span<const Value> args)
{
    auto it = links().find(i32At(args, 0));
    NetHandle* h = findHandle(i32At(args, 1));
    if (it == links().end()) return ev::throwError("send: the channel is closed");
    if (!h || h->closed || h->connecting || h->tls) return ev::throwError("send: the socket cannot be sent");
#ifdef _WIN32
    WSAPROTOCOL_INFOW info{};
    if (WSADuplicateSocketW(h->fd, u32At(args, 2), &info) != 0)
        return ev::throwError("send: the socket cannot be sent: winsock error " + std::to_string(WSAGetLastError()));
    const auto* bytes = reinterpret_cast<const uint8_t*>(&info);
    ev::Persistent buffer{ev::createArrayBuffer(std::span<const uint8_t>(bytes, sizeof(info)))};
    return ev::createTypedArrayView(elements::Uint8, buffer.get(), 0, static_cast<uint32_t>(sizeof(info)));
#else
    char byte = 1;
    iovec part{&byte, 1};
    alignas(cmsghdr) char control[CMSG_SPACE(sizeof(int))] = {};
    msghdr message{};
    message.msg_iov = &part;
    message.msg_iovlen = 1;
    message.msg_control = control;
    message.msg_controllen = sizeof(control);
    cmsghdr* c = CMSG_FIRSTHDR(&message);
    c->cmsg_level = SOL_SOCKET;
    c->cmsg_type = SCM_RIGHTS;
    c->cmsg_len = CMSG_LEN(sizeof(int));
    std::memcpy(CMSG_DATA(c), &h->fd, sizeof(int));
    int flags = MSG_DONTWAIT;
#ifdef MSG_NOSIGNAL
    flags |= MSG_NOSIGNAL;
#endif
    if (::sendmsg(it->second.handles, &message, flags) != 1)
        return ev::throwError(std::string("send: the socket cannot be sent: ") + std::strerror(errno));
    return ev::undefined();
#endif
}

// __brokit_ipc_take(link, listener?, what give() answered) -> the number of
// the socket the other end gave: they come in the order they were given. It
// is paused, unless it is a listener.
Value js_take(Value, std::span<const Value> args)
{
    auto it = links().find(i32At(args, 0));
    const bool listener = boolAt(args, 1);
    if (it == links().end()) return ev::throwError("the channel is closed");
    socket_t fd = BROKIT_INVALID_SOCKET;
#ifdef _WIN32
    const uint8_t* bytes = nullptr;
    size_t size = 0;
    WSAPROTOCOL_INFOW info{};
    if (args.size() < 3 || !bufferBytes(args[2], &bytes, &size) || size != sizeof(info)) return ev::throwTypeError("not a socket");
    std::memcpy(&info, bytes, sizeof(info));
    fd = WSASocketW(FROM_PROTOCOL_INFO, FROM_PROTOCOL_INFO, FROM_PROTOCOL_INFO, &info, 0, WSA_FLAG_OVERLAPPED | WSA_FLAG_NO_HANDLE_INHERIT);
#else
    char byte = 0;
    iovec part{&byte, 1};
    alignas(cmsghdr) char control[CMSG_SPACE(sizeof(int))] = {};
    msghdr message{};
    message.msg_iov = &part;
    message.msg_iovlen = 1;
    message.msg_control = control;
    message.msg_controllen = sizeof(control);
    if (::recvmsg(it->second.handles, &message, MSG_DONTWAIT) == 1) {
        const cmsghdr* c = CMSG_FIRSTHDR(&message);
        if (c && c->cmsg_level == SOL_SOCKET && c->cmsg_type == SCM_RIGHTS && c->cmsg_len == CMSG_LEN(sizeof(int)))
            std::memcpy(&fd, CMSG_DATA(c), sizeof(int));
    }
    if (fd != BROKIT_INVALID_SOCKET) fcntl(fd, F_SETFD, FD_CLOEXEC);
#endif
    if (fd == BROKIT_INVALID_SOCKET) return ev::throwError("the socket did not arrive");
    const int id = adopt(fd, listener ? NetHandle::Kind::TcpListener : NetHandle::Kind::TcpConn);
    findHandle(id)->paused = !listener;
    return ev::fromDouble(id);
}

void drop(Link& link)
{
    closeQuietly(link.handles);
    closeQuietly(link.handlesWait);
    removeDir(link);
}

// __brokit_ipc_drop(link): the channel is over. (Its connection is closed as
// any is.)
Value js_drop(Value, std::span<const Value> args)
{
    auto it = links().find(i32At(args, 0));
    if (it == links().end()) return ev::undefined();
    drop(it->second);
    links().erase(it);
    return ev::undefined();
}

} // namespace

void resetIpc()
{
    for (auto& [id, link] : links()) drop(link);
    links().clear();
}

void installNodeIpcNatives()
{
    ev::registerFunction("__brokit_ipc_listen", js_listen, 0);
    ev::registerFunction("__brokit_ipc_ready", js_ready, 1);
    ev::registerFunction("__brokit_ipc_open", js_open, 0);
    ev::registerFunction("__brokit_ipc_give", js_give, 3);
    ev::registerFunction("__brokit_ipc_take", js_take, 3);
    ev::registerFunction("__brokit_ipc_drop", js_drop, 1);
}

} // namespace brokit::api
