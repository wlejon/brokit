// Raw TCP/UDP sockets — the native layer under the `net` and `dgram`
// Node-compat modules (js/net.js, js/dgram.js) and the WebSocketServer
// (js/websocket_server.js).
//
// Architecture mirrors websocket.cpp exactly: nonblocking OS sockets held in a
// global handle table, pumped by a host-driven `__brokit_net_tick()`, with
// per-handle event queues drained from JS via `__brokit_net_poll(id)` inside a
// `globalThis.__brokit_net_drain_all` hook the tick invokes. No threads — the
// host (bro's frame loop / headless advanceTime / worker loop / brokit's test
// harness) calls tick at its own cadence, so all socket IO happens on the JS
// thread. write() says whether the kernel took everything, and a 'drain' event
// when it has, which is what net.js's streams wait on; a paused socket is not
// read. A TLS client connection is a TcpConn whose bytes go through curl
// (node_tls.cpp).
//
// Security default: listeners (TCP listen + UDP bind) bind 127.0.0.1 unless an
// explicit host is passed. Exposing a port to the network requires opting in
// with "0.0.0.0" / "::" / a concrete interface address.

#include "api/net_internal.h"
#include "api/node_natives.h"
#ifndef _WIN32
#include <poll.h>
#endif

namespace brokit::api {

// ---------------------------------------------------------------------------
// Platform helpers
// ---------------------------------------------------------------------------

void ensureSocketsInit()
{
#ifdef _WIN32
    static bool done = false;
    if (!done) {
        WSADATA wsa;
        WSAStartup(MAKEWORD(2, 2), &wsa);
        done = true;
    }
#endif
}

bool setNonBlocking(socket_t fd)
{
#ifdef _WIN32
    u_long mode = 1;
    return ioctlsocket(fd, FIONBIO, &mode) == 0;
#else
    int flags = fcntl(fd, F_GETFL, 0);
    return flags >= 0 && fcntl(fd, F_SETFL, flags | O_NONBLOCK) == 0;
#endif
}

// thread_local: each JS thread owns and pumps only its own sockets
static thread_local std::unordered_map<int, NetHandle*> g_handles;
static thread_local int g_nextId = 1;

std::unordered_map<int, NetHandle*>& netHandles()
{
    return g_handles;
}

NetHandle* newTcpHandle()
{
    auto* h = new NetHandle();
    h->kind = NetHandle::Kind::TcpConn;
    h->id = g_nextId++;
    return h;
}

NetHandle* findHandle(int id)
{
    auto it = g_handles.find(id);
    return it == g_handles.end() ? nullptr : it->second;
}

namespace {

int lastSockError()
{
#ifdef _WIN32
    return WSAGetLastError();
#else
    return errno;
#endif
}

bool errWouldBlock(int e)
{
#ifdef _WIN32
    return e == WSAEWOULDBLOCK;
#else
    return e == EWOULDBLOCK || e == EAGAIN;
#endif
}

bool errInProgress(int e)
{
#ifdef _WIN32
    return e == WSAEWOULDBLOCK || e == WSAEINPROGRESS;
#else
    return e == EINPROGRESS;
#endif
}

std::string sockErrorString(int e)
{
#ifdef _WIN32
    char* buf = nullptr;
    DWORD n = FormatMessageA(
        FORMAT_MESSAGE_ALLOCATE_BUFFER | FORMAT_MESSAGE_FROM_SYSTEM |
            FORMAT_MESSAGE_IGNORE_INSERTS,
        nullptr, static_cast<DWORD>(e), 0, reinterpret_cast<char*>(&buf), 0, nullptr);
    std::string s = (n && buf) ? std::string(buf, n) : ("winsock error " + std::to_string(e));
    if (buf) LocalFree(buf);
    while (!s.empty() && (s.back() == '\n' || s.back() == '\r' || s.back() == ' '))
        s.pop_back();
    return s;
#else
    return std::strerror(e);
#endif
}

// Numeric address + port from a sockaddr.
void describeAddr(const sockaddr* sa, socklen_t salen, std::string& address, int& port)
{
    char host[NI_MAXHOST] = {0};
    char serv[NI_MAXSERV] = {0};
    if (getnameinfo(sa, salen, host, sizeof(host), serv, sizeof(serv),
                    NI_NUMERICHOST | NI_NUMERICSERV) == 0) {
        address = host;
        port = std::atoi(serv);
    } else {
        address.clear();
        port = 0;
    }
}

// The error's name as Node has it; "" for one that has no use for it.
const char* sockErrorCode(int e)
{
#ifdef _WIN32
#define BROKIT_SOCK_ERROR(name) case WSA##name: return #name;
#else
#define BROKIT_SOCK_ERROR(name) case name: return #name;
#endif
    switch (e) {
    BROKIT_SOCK_ERROR(EADDRINUSE)
    BROKIT_SOCK_ERROR(EADDRNOTAVAIL)
    BROKIT_SOCK_ERROR(ECONNREFUSED)
    BROKIT_SOCK_ERROR(ECONNRESET)
    BROKIT_SOCK_ERROR(ECONNABORTED)
    BROKIT_SOCK_ERROR(ETIMEDOUT)
    BROKIT_SOCK_ERROR(EHOSTUNREACH)
    BROKIT_SOCK_ERROR(ENETUNREACH)
    BROKIT_SOCK_ERROR(EACCES)
    BROKIT_SOCK_ERROR(EINVAL)
    default: break;
    }
#ifndef _WIN32
    if (e == EPIPE) return "EPIPE";
#endif
    return "";
#undef BROKIT_SOCK_ERROR
}

// Thrown to the caller, with Node's code where there is one.
bronze::Value throwSockError(const std::string& message, const char* code)
{
    return *code ? throwAccessError(message, code) : ev::throwError(message);
}

void cacheLocalInfo(NetHandle* h)
{
    sockaddr_storage ss;
    socklen_t slen = sizeof(ss);
    if (getsockname(h->fd, reinterpret_cast<sockaddr*>(&ss), &slen) == 0)
        describeAddr(reinterpret_cast<sockaddr*>(&ss), slen, h->localAddress, h->localPort);
}

void cacheRemoteInfo(NetHandle* h)
{
    sockaddr_storage ss;
    socklen_t slen = sizeof(ss);
    if (getpeername(h->fd, reinterpret_cast<sockaddr*>(&ss), &slen) == 0)
        describeAddr(reinterpret_cast<sockaddr*>(&ss), slen, h->remoteAddress, h->remotePort);
}

void hardClose(NetHandle* h)
{
    if (h->tls) {
        tlsFree(h);
    } else if (h->fd != BROKIT_INVALID_SOCKET) {
        brokit_closesocket(h->fd);
    }
    h->fd = BROKIT_INVALID_SOCKET;
    h->closed = true;
    releaseHeldAccess(h->held);
}

void queueClose(NetHandle* h, bool hadError)
{
    NetEvent ev;
    ev.type = NetEvent::Type::Close;
    ev.hadError = hadError;
    h->events.push_back(std::move(ev));
}

void failHandle(NetHandle* h, const std::string& msg, const std::string& code = {})
{
    if (h->closed) return;
    h->errored = true;
    NetEvent ev;
    ev.type = NetEvent::Type::Error;
    ev.message = msg;
    ev.errorCode = code;
    h->events.push_back(std::move(ev));
    hardClose(h);
    queueClose(h, true);
}

// The grant the socket was opened under was taken back: it errors with the
// refusal (a PermissionRevoked for a revoked grant) and closes.
void revokeHandle(int id, const std::string& refusal)
{
    NetHandle* h = findHandle(id);
    if (!h || h->closed) return;
    h->errored = true;
    NetEvent ev;
    ev.type = NetEvent::Type::Error;
    ev.message = refusalText(refusal);
    ev.errorName = refusalName(refusal);
    ev.errorCode = kNetDeniedCode;
    h->events.push_back(std::move(ev));
    hardClose(h);
    queueClose(h, true);
}

} // namespace

void holdNet(NetHandle* h, std::string subject)
{
    h->accessSubject = subject;
    const int id = h->id;
    h->held = holdGatedAccess(ev::AccessKind::Net, std::move(subject),
                              [id](const std::string& refusal) { revokeHandle(id, refusal); });
}

namespace {

// data: string | ArrayBuffer | any TypedArray/DataView → bytes.
bool valueToBytes(bronze::Value v, std::vector<uint8_t>& out)
{
    if (ev::isString(v)) {
        std::string s = ev::toUtf8(v);
        out.assign(s.begin(), s.end());
        return true;
    }
    if (auto info = ev::typedArrayInfo(v)) {
        out.assign(info.data, info.data + info.byteLength);
        return true;
    }
    if (auto info = ev::arrayBufferInfo(v)) {
        out.assign(info.data, info.data + info.byteLength);
        return true;
    }
    return false;
}

// Resolve host:port. family: AF_UNSPEC / AF_INET / AF_INET6.
addrinfo* resolve(const std::string& host, int port, int family, int socktype,
                  bool passive, std::string& err)
{
    addrinfo hints = {};
    hints.ai_family = family;
    hints.ai_socktype = socktype;
    hints.ai_flags = passive ? AI_PASSIVE : 0;
    addrinfo* res = nullptr;
    const std::string portStr = std::to_string(port);
    int rc = getaddrinfo(host.empty() ? nullptr : host.c_str(), portStr.c_str(),
                         &hints, &res);
    if (rc != 0) {
#ifdef _WIN32
        err = sockErrorString(rc);
#else
        err = gai_strerror(rc);
#endif
        return nullptr;
    }
    return res;
}

void flushOutBuf(NetHandle* h)
{
    size_t sent = 0;
    while (sent < h->outBuf.size()) {
        const size_t left = h->outBuf.size() - sent;
        int n;
        if (h->tls) {
            n = tlsSend(h, h->outBuf.data() + sent, left);
            if (n == 0) break;
            if (n < 0) { failHandle(h, "TLS write failed", "EPIPE"); return; }
        } else {
#ifdef MSG_NOSIGNAL
            constexpr int flags = MSG_NOSIGNAL;    // (a peer that is gone is EPIPE, not SIGPIPE)
#else
            constexpr int flags = 0;
#endif
            n = ::send(h->fd, reinterpret_cast<const char*>(h->outBuf.data() + sent),
                       static_cast<int>(left > (1u << 30) ? (1u << 30) : left), flags);
        }
        if (n > 0) {
            sent += static_cast<size_t>(n);
            continue;
        }
        int e = lastSockError();
        if (errWouldBlock(e)) break;
        failHandle(h, "send failed: " + sockErrorString(e), sockErrorCode(e));
        return;
    }
    if (sent) h->outBuf.erase(h->outBuf.begin(), h->outBuf.begin() + static_cast<std::ptrdiff_t>(sent));
    if (h->endRequested && !h->wroteShutdown && h->outBuf.empty()) {
#ifdef _WIN32
        shutdown(h->fd, SD_SEND);
#else
        shutdown(h->fd, SHUT_WR);
#endif
        h->wroteShutdown = true;
    }
    if (h->tellDrained && h->outBuf.empty()) {
        h->tellDrained = false;
        NetEvent ev;
        ev.type = NetEvent::Type::Drain;
        h->events.push_back(std::move(ev));
    }
}

void connected(NetHandle* h)
{
    h->connecting = false;
    h->addresses.clear();
    cacheLocalInfo(h);
    cacheRemoteInfo(h);
    NetEvent ev;
    ev.type = NetEvent::Type::Connect;
    h->events.push_back(std::move(ev));
    flushOutBuf(h);
}

// Begins with the next of the host's addresses. With none left the connection
// has failed, with `error`, the last one's.
void connectNext(NetHandle* h, int error)
{
    h->connecting = false;
    while (!h->addresses.empty()) {
        const NetHandle::Address to = h->addresses.front();
        h->addresses.pop_front();
        if (h->fd != BROKIT_INVALID_SOCKET) brokit_closesocket(h->fd);
        h->fd = ::socket(to.at.ss_family, SOCK_STREAM, IPPROTO_TCP);
        if (h->fd == BROKIT_INVALID_SOCKET) {
            error = lastSockError();
            continue;
        }
        setNonBlocking(h->fd);
        if (::connect(h->fd, reinterpret_cast<const sockaddr*>(&to.at), to.size) == 0) return connected(h);
        error = lastSockError();
        if (errInProgress(error)) {
            h->connecting = true;
            return;
        }
    }
    failHandle(h, "connect failed: " + sockErrorString(error), sockErrorCode(error));
}

} // namespace

// ---------------------------------------------------------------------------
// __brokit_net_tcp_listen(port, host) → id (throws on failure)
// ---------------------------------------------------------------------------
static bronze::Value js_net_tcp_listen(bronze::Value, std::span<const bronze::Value> args)
{
    ensureSocketsInit();
    if (args.empty()) return ev::throwTypeError("tcp_listen: port required");

    ArgReader reader(args);
    int port = reader.getInt(0, 0);
    std::string host = reader.getString(1, "127.0.0.1");
    // http.createServer and WebSocketServer listen through here too.
    const std::string url = socketUrl("tcp-listen", host, port);
    if (auto r = checkNetAccess(url); !r.empty())
        return throwAccessError(r, kNetDeniedCode);

    std::string err;
    addrinfo* res = resolve(host, port, AF_UNSPEC, SOCK_STREAM, true, err);
    if (!res) return ev::throwError("listen: " + err);

    socket_t fd = ::socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (fd == BROKIT_INVALID_SOCKET) {
        std::string msg = sockErrorString(lastSockError());
        freeaddrinfo(res);
        return ev::throwError("listen: socket: " + msg);
    }
#ifndef _WIN32
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&one),
               sizeof(one));
#endif
    if (::bind(fd, res->ai_addr, static_cast<socklen_t>(res->ai_addrlen)) != 0 ||
        ::listen(fd, 511) != 0) {
        const int e = lastSockError();
        freeaddrinfo(res);
        brokit_closesocket(fd);
        return throwSockError("listen " + host + ":" + std::to_string(port) + ": " + sockErrorString(e), sockErrorCode(e));
    }
    freeaddrinfo(res);
    setNonBlocking(fd);

    auto* h = new NetHandle();
    h->kind = NetHandle::Kind::TcpListener;
    h->id = g_nextId++;
    h->fd = fd;
    cacheLocalInfo(h);
    g_handles[h->id] = h;
    // Held under the port it got (port 0 asks for any).
    holdNet(h, port == 0 && h->localPort ? socketUrl("tcp-listen", host, h->localPort) : url);
    return ev::fromDouble(h->id);
}

// ---------------------------------------------------------------------------
// __brokit_net_tcp_connect(host, port) → id (throws on immediate failure)
// ---------------------------------------------------------------------------
static bronze::Value js_net_tcp_connect(bronze::Value, std::span<const bronze::Value> args)
{
    ensureSocketsInit();
    if (args.size() < 2) return ev::throwTypeError("tcp_connect: host and port required");

    ArgReader reader(args);
    std::string host = reader.getString(0, "");
    int port = reader.getInt(1, 0);
    const std::string url = socketUrl("tcp", host, port);
    if (auto r = checkNetAccess(url); !r.empty())
        return throwAccessError(r, kNetDeniedCode);

    std::string err;
    addrinfo* res = resolve(host, port, AF_UNSPEC, SOCK_STREAM, false, err);
    if (!res) return throwSockError("getaddrinfo ENOTFOUND " + host, "ENOTFOUND");

    auto* h = newTcpHandle();
    for (const addrinfo* a = res; a; a = a->ai_next) {
        NetHandle::Address address{};
        if (a->ai_addrlen > sizeof(address.at)) continue;
        std::memcpy(&address.at, a->ai_addr, a->ai_addrlen);
        address.size = static_cast<socklen_t>(a->ai_addrlen);
        h->addresses.push_back(address);
    }
    freeaddrinfo(res);
    connectNext(h, 0);
    g_handles[h->id] = h;
    if (!h->closed) holdNet(h, url);
    return ev::fromDouble(h->id);
}

// ---------------------------------------------------------------------------
// __brokit_net_write(id, data) → 0 closed, 1 all of it is with the kernel,
// 2 it is queued, and a 'drain' event says when it has gone
// ---------------------------------------------------------------------------
static bronze::Value js_net_write(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.size() < 2) return ev::fromDouble(0);
    ArgReader reader(args);
    int id = reader.getInt(0, 0);

    std::vector<uint8_t> bytes;
    if (!valueToBytes(reader.get(1), bytes))
        return ev::throwTypeError("write: data must be a string, ArrayBuffer or TypedArray");

    NetHandle* h = findHandle(id);
    if (!h || h->kind != NetHandle::Kind::TcpConn || h->closed ||
        h->endRequested || h->wroteShutdown)
        return ev::fromDouble(0);

    h->outBuf.insert(h->outBuf.end(), bytes.begin(), bytes.end());
    if (!h->connecting) flushOutBuf(h);
    if (h->closed) return ev::fromDouble(2);   // (its error is on the way)
    if (h->outBuf.empty()) return ev::fromDouble(1);
    h->tellDrained = true;
    return ev::fromDouble(2);
}

// ---------------------------------------------------------------------------
// __brokit_net_half_open(id) — the peer's end leaves our side open until end()
// __brokit_net_pause(id, on) — leave what comes in the kernel
// __brokit_net_ref(id, on) — whether it counts in __brokit_net_has_pending
// ---------------------------------------------------------------------------
static bronze::Value js_net_ref(bronze::Value, std::span<const bronze::Value> args)
{
    if (NetHandle* h = findHandle(i32At(args, 0))) h->unrefed = !boolAt(args, 1);
    return ev::undefined();
}

static bronze::Value js_net_half_open(bronze::Value, std::span<const bronze::Value> args)
{
    if (NetHandle* h = findHandle(i32At(args, 0))) h->halfOpen = true;
    return ev::undefined();
}

static bronze::Value js_net_pause(bronze::Value, std::span<const bronze::Value> args)
{
    if (NetHandle* h = findHandle(i32At(args, 0))) h->paused = boolAt(args, 1);
    return ev::undefined();
}

// ---------------------------------------------------------------------------
// __brokit_net_end(id) — graceful: FIN after pending writes drain. True when
// it has gone already, else a 'drain' event says when.
// ---------------------------------------------------------------------------
static bronze::Value js_net_end(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.empty()) return ev::fromBool(false);
    ArgReader reader(args);
    NetHandle* h = findHandle(reader.getInt(0, 0));
    if (!h || h->kind != NetHandle::Kind::TcpConn || h->closed) return ev::fromBool(false);
    h->endRequested = true;
    if (!h->connecting) {
        flushOutBuf(h);
        if (h->peerEof && h->wroteShutdown && !h->closed) {
            hardClose(h);
            queueClose(h, false);
        }
    }
    if (h->closed || h->wroteShutdown) return ev::fromBool(true);
    h->tellDrained = true;
    return ev::fromBool(false);
}

// ---------------------------------------------------------------------------
// __brokit_net_close(id) — immediate teardown
// ---------------------------------------------------------------------------
static bronze::Value js_net_close(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.empty()) return ev::fromBool(false);
    ArgReader reader(args);
    NetHandle* h = findHandle(reader.getInt(0, 0));
    if (!h || h->closed) return ev::fromBool(false);
    hardClose(h);
    queueClose(h, false);
    return ev::fromBool(true);
}

// ---------------------------------------------------------------------------
// __brokit_net_udp_open(ipv6?) → id
// ---------------------------------------------------------------------------
static bronze::Value js_net_udp_open(bronze::Value, std::span<const bronze::Value> args)
{
    ensureSocketsInit();
    ArgReader reader(args);
    bool ipv6 = reader.getBool(0, false);

    socket_t fd = ::socket(ipv6 ? AF_INET6 : AF_INET, SOCK_DGRAM, IPPROTO_UDP);
    if (fd == BROKIT_INVALID_SOCKET)
        return ev::throwError("udp_open: " + sockErrorString(lastSockError()));
    setNonBlocking(fd);

    auto* h = new NetHandle();
    h->kind = NetHandle::Kind::Udp;
    h->id = g_nextId++;
    h->fd = fd;
    h->ipv6 = ipv6;
    g_handles[h->id] = h;
    return ev::fromDouble(h->id);
}

// ---------------------------------------------------------------------------
// __brokit_net_udp_bind(id, port, host) → bool (throws on bind failure)
// ---------------------------------------------------------------------------
static bronze::Value js_net_udp_bind(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.size() < 2) return ev::throwTypeError("udp_bind: id and port required");
    ArgReader reader(args);
    int id = reader.getInt(0, 0);
    int port = reader.getInt(1, 0);
    bool hasHost = args.size() >= 3 && !ev::isUndefined(args[2]) && !ev::isNull(args[2]);
    std::string hostArg = hasHost ? reader.getString(2, "") : std::string();

    NetHandle* h = findHandle(id);
    if (!h || h->kind != NetHandle::Kind::Udp || h->closed) return ev::fromBool(false);

    std::string defaultHost = h->ipv6 ? "::1" : "127.0.0.1";
    std::string host = hasHost ? hostArg : defaultHost;
    const std::string url = socketUrl("udp-bind", host, port);
    if (auto r = checkNetAccess(url); !r.empty())
        return throwAccessError(r, kNetDeniedCode);

    std::string err;
    addrinfo* res = resolve(host, port, h->ipv6 ? AF_INET6 : AF_INET,
                            SOCK_DGRAM, true, err);
    if (!res) return ev::throwError("udp bind: " + err);

    int rc = ::bind(h->fd, res->ai_addr, static_cast<socklen_t>(res->ai_addrlen));
    freeaddrinfo(res);
    if (rc != 0)
        return ev::throwError("udp bind " + host + ":" + std::to_string(port) + ": " +
                              sockErrorString(lastSockError()));
    cacheLocalInfo(h);
    releaseHeldAccess(h->held);
    holdNet(h, port == 0 && h->localPort ? socketUrl("udp-bind", host, h->localPort) : url);
    return ev::fromBool(true);
}

// ---------------------------------------------------------------------------
// __brokit_net_udp_send(id, data, port, host) → bool
// ---------------------------------------------------------------------------
static bronze::Value js_net_udp_send(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.size() < 4) return ev::fromBool(false);
    ArgReader reader(args);
    int id = reader.getInt(0, 0);

    std::vector<uint8_t> bytes;
    if (!valueToBytes(reader.get(1), bytes))
        return ev::throwTypeError("send: data must be a string, ArrayBuffer or TypedArray");

    int port = reader.getInt(2, 0);
    std::string host = reader.getString(3, "");
    // Asked per datagram: a UDP socket has no connection to ask about once.
    if (auto r = checkNetAccess(socketUrl("udp", host, port)); !r.empty())
        return throwAccessError(r, kNetDeniedCode);

    NetHandle* h = findHandle(id);
    if (!h || h->kind != NetHandle::Kind::Udp || h->closed) return ev::fromBool(false);

    std::string err;
    addrinfo* res = resolve(host, port, h->ipv6 ? AF_INET6 : AF_INET,
                            SOCK_DGRAM, false, err);
    if (!res) {
        failHandle(h, "udp send resolve: " + err);
        return ev::fromBool(false);
    }
    int n = ::sendto(h->fd, reinterpret_cast<const char*>(bytes.data()),
                     static_cast<int>(bytes.size()), 0, res->ai_addr,
                     static_cast<socklen_t>(res->ai_addrlen));
    freeaddrinfo(res);
    if (n < 0) {
        int e = lastSockError();
        if (errWouldBlock(e)) return ev::fromBool(false);
        failHandle(h, "udp send: " + sockErrorString(e));
        return ev::fromBool(false);
    }
    return ev::fromBool(true);
}

// ---------------------------------------------------------------------------
// __brokit_net_set_broadcast(id, on) → bool
// ---------------------------------------------------------------------------
static bronze::Value js_net_set_broadcast(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.size() < 2) return ev::fromBool(false);
    ArgReader reader(args);
    NetHandle* h = findHandle(reader.getInt(0, 0));
    if (!h || h->kind != NetHandle::Kind::Udp || h->closed) return ev::fromBool(false);
    int on = reader.getBool(1, false) ? 1 : 0;
    int rc = setsockopt(h->fd, SOL_SOCKET, SO_BROADCAST,
                        reinterpret_cast<const char*>(&on), sizeof(on));
    return ev::fromBool(rc == 0);
}

// ---------------------------------------------------------------------------
// __brokit_net_info(id) → { localAddress, localPort, remoteAddress, remotePort }
// ---------------------------------------------------------------------------
static bronze::Value js_net_info(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.empty()) return ev::null();
    ArgReader reader(args);
    NetHandle* h = findHandle(reader.getInt(0, 0));
    if (!h) return ev::null();
    if (!h->closed && h->localAddress.empty()) cacheLocalInfo(h);

    ObjectBuilder obj;
    obj.set("localAddress", h->localAddress);
    obj.set("localPort", static_cast<double>(h->localPort));
    obj.set("remoteAddress", h->remoteAddress);
    obj.set("remotePort", static_cast<double>(h->remotePort));
    return obj.build();
}

// ---------------------------------------------------------------------------
// __brokit_net_poll(id) → event object | null
// ---------------------------------------------------------------------------
static bronze::Value js_net_poll(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.empty()) return ev::null();
    ArgReader reader(args);
    int id = reader.getInt(0, 0);
    auto it = g_handles.find(id);
    if (it == g_handles.end()) return ev::null();
    NetHandle* h = it->second;
    if (h->events.empty()) return ev::null();

    NetEvent evNet = std::move(h->events.front());
    h->events.pop_front();

    ObjectBuilder obj;
    switch (evNet.type) {
    case NetEvent::Type::Accept:
        obj.set("type", "accept");
        obj.set("connId", static_cast<double>(evNet.connId));
        obj.set("address", evNet.address);
        obj.set("port", static_cast<double>(evNet.port));
        break;
    case NetEvent::Type::Connect:
        obj.set("type", "connect");
        break;
    case NetEvent::Type::Data: {
        obj.set("type", "data");
        ev::Persistent ab{ev::createArrayBuffer(std::span<const uint8_t>(evNet.data.data(), evNet.data.size()))};
        bronze::Value u8 = ev::createTypedArrayView(elements::Uint8, ab.get(), 0, static_cast<uint32_t>(evNet.data.size()));
        obj.set("data", u8);
        break;
    }
    case NetEvent::Type::End:
        obj.set("type", "end");
        break;
    case NetEvent::Type::Drain:
        obj.set("type", "drain");
        break;
    case NetEvent::Type::Message: {
        obj.set("type", "message");
        ev::Persistent ab{ev::createArrayBuffer(std::span<const uint8_t>(evNet.data.data(), evNet.data.size()))};
        bronze::Value u8 = ev::createTypedArrayView(elements::Uint8, ab.get(), 0, static_cast<uint32_t>(evNet.data.size()));
        obj.set("data", u8);
        obj.set("address", evNet.address);
        obj.set("port", static_cast<double>(evNet.port));
        obj.set("family", evNet.family);
        break;
    }
    case NetEvent::Type::Error:
        obj.set("type", "error");
        obj.set("message", evNet.message);
        if (!evNet.errorName.empty()) obj.set("name", evNet.errorName);
        if (!evNet.errorCode.empty()) obj.set("code", evNet.errorCode);
        break;
    case NetEvent::Type::Close:
        obj.set("type", "close");
        obj.set("hadError", evNet.hadError);
        g_handles.erase(it);
        delete h;
        break;
    }
    return obj.build();
}

// ---------------------------------------------------------------------------
// __brokit_net_tick() — pump every socket, then let JS drain
// ---------------------------------------------------------------------------
static bronze::Value js_net_tick(bronze::Value, std::span<const bronze::Value>)
{
    if (g_handles.empty()) return ev::fromDouble(0);

    // Snapshot ids — TcpListener::accept appends new connection ids so data
    // already on a freshly accepted socket is read in the same tick.
    std::vector<int> ids;
    ids.reserve(g_handles.size());
    for (auto& [id, h] : g_handles) ids.push_back(id);

    for (size_t idx = 0; idx < ids.size(); ++idx) {
        int id = ids[idx];
        auto it = g_handles.find(id);
        if (it == g_handles.end()) continue;
        NetHandle* h = it->second;
        if (h->closed) continue;

        switch (h->kind) {
        case NetHandle::Kind::TcpListener: {
            for (int i = 0; i < 16; i++) {
                sockaddr_storage ss;
                socklen_t slen = sizeof(ss);
                socket_t cfd = ::accept(h->fd, reinterpret_cast<sockaddr*>(&ss), &slen);
                if (cfd == BROKIT_INVALID_SOCKET) break;
                setNonBlocking(cfd);

                auto* c = new NetHandle();
                c->kind = NetHandle::Kind::TcpConn;
                c->id = g_nextId++;
                c->fd = cfd;
                c->paused = h->paused;    // (js/node_cluster.js: another process is to read it)
                describeAddr(reinterpret_cast<sockaddr*>(&ss), slen,
                             c->remoteAddress, c->remotePort);
                cacheLocalInfo(c);
                g_handles[c->id] = c;
                ids.push_back(c->id);
                // Served under the listener's grant: revoked with it.
                if (h->held) holdNet(c, h->accessSubject);

                NetEvent evNet;
                evNet.type = NetEvent::Type::Accept;
                evNet.connId = c->id;
                evNet.address = c->remoteAddress;
                evNet.port = c->remotePort;
                h->events.push_back(std::move(evNet));
            }
            break;
        }
        case NetHandle::Kind::TcpConn: {
            if (h->connecting && h->tls) {
                std::string message, code;
                const TlsState state = tlsConnect(h, message, code);
                if (state == TlsState::Connecting) break;
                if (state == TlsState::Failed) { failHandle(h, message, code); break; }
                h->connecting = false;
                cacheLocalInfo(h);
                cacheRemoteInfo(h);
                NetEvent evNet;
                evNet.type = NetEvent::Type::Connect;
                h->events.push_back(std::move(evNet));
                flushOutBuf(h);
                break;
            }
            if (h->connecting) {
                bool ready = false;
                bool errFlag = false;
#ifdef _WIN32
                fd_set wfds, efds;
                FD_ZERO(&wfds);
                FD_ZERO(&efds);
                FD_SET(h->fd, &wfds);
                FD_SET(h->fd, &efds);
                timeval tv = {0, 0};
                int sel = ::select(0, nullptr, &wfds, &efds, &tv);
                if (sel > 0) {
                    ready = true;
                    errFlag = FD_ISSET(h->fd, &efds) != 0;
                }
#else
                pollfd pfd{};
                pfd.fd = h->fd;
                pfd.events = POLLOUT;
                int pr = ::poll(&pfd, 1, 0);
                if (pr > 0) {
                    ready = true;
                    errFlag = (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) != 0;
                }
#endif
                if (ready) {
                    int soerr = 0;
                    socklen_t elen = sizeof(soerr);
                    getsockopt(h->fd, SOL_SOCKET, SO_ERROR,
                               reinterpret_cast<char*>(&soerr), &elen);
                    if (soerr == 0 && !errFlag) {
                        connected(h);
                    } else {
#ifdef _WIN32
                        if (!soerr) soerr = WSAECONNREFUSED;
#else
                        if (!soerr) soerr = ECONNREFUSED;
#endif
                        connectNext(h, soerr);
                    }
                }
                break;
            }

            // Read: drain what's available, bounded per tick.
            char buf[65536];
            for (int i = 0; i < 8 && !h->closed && !h->paused && !h->peerEof; i++) {
                int n;
                if (h->tls) {
                    n = tlsRecv(h, buf, sizeof(buf));
                    if (n == -2) break;
                    if (n < 0) { failHandle(h, "TLS read failed", "ECONNRESET"); break; }
                } else {
                    n = ::recv(h->fd, buf, sizeof(buf), 0);
                }
                if (n > 0) {
                    NetEvent evNet;
                    evNet.type = NetEvent::Type::Data;
                    evNet.data.assign(buf, buf + n);
                    h->events.push_back(std::move(evNet));
                    continue;
                }
                if (n == 0) {
                    if (!h->peerEof) {
                        h->peerEof = true;
                        NetEvent evNet;
                        evNet.type = NetEvent::Type::End;
                        h->events.push_back(std::move(evNet));
                        if (!h->halfOpen) h->endRequested = true;
                    }
                    break;
                }
                int e = lastSockError();
                if (errWouldBlock(e)) break;
#ifdef _WIN32
                bool reset = (e == WSAECONNRESET || e == WSAECONNABORTED);
#else
                bool reset = (e == ECONNRESET);
#endif
                if (reset)
                    failHandle(h, "read ECONNRESET", "ECONNRESET");
                else
                    failHandle(h, "recv failed: " + sockErrorString(e), sockErrorCode(e));
                break;
            }
            if (h->closed) break;

            flushOutBuf(h);
            if (h->closed) break;

            if (h->peerEof && h->wroteShutdown) {
                hardClose(h);
                queueClose(h, false);
            }
            break;
        }
        case NetHandle::Kind::Udp: {
            char buf[65536];
            for (int i = 0; i < 16 && !h->closed; i++) {
                sockaddr_storage ss;
                socklen_t slen = sizeof(ss);
                int n = ::recvfrom(h->fd, buf, sizeof(buf), 0,
                                   reinterpret_cast<sockaddr*>(&ss), &slen);
                if (n < 0) {
                    int e = lastSockError();
#ifdef _WIN32
                    if (e == WSAECONNRESET) continue;
#endif
                    if (!errWouldBlock(e))
                        failHandle(h, "recvfrom failed: " + sockErrorString(e));
                    break;
                }
                NetEvent evNet;
                evNet.type = NetEvent::Type::Message;
                evNet.data.assign(buf, buf + n);
                describeAddr(reinterpret_cast<sockaddr*>(&ss), slen, evNet.address, evNet.port);
                evNet.family = (ss.ss_family == AF_INET6) ? "IPv6" : "IPv4";
                h->events.push_back(std::move(evNet));
            }
            break;
        }
        }
    }

    // Deliver queued events to the JS wrappers
    {
        bronze::Value drainFn = ev::getGlobal("__brokit_net_drain_all");
        if (ev::isFunction(drainFn)) {
            ev::call(drainFn, ev::undefined(), {});
        }
    }

    // Reap orphans
    for (auto it = g_handles.begin(); it != g_handles.end();) {
        NetHandle* h = it->second;
        if (h->closed && ++h->closedSweeps > 1) {
            delete h;
            it = g_handles.erase(it);
        } else {
            ++it;
        }
    }

    return ev::fromDouble(0);
}

// ---------------------------------------------------------------------------
// __brokit_net_has_pending() → bool
// ---------------------------------------------------------------------------
static bronze::Value js_net_has_pending(bronze::Value, std::span<const bronze::Value>)
{
    for (auto& [id, h] : g_handles) {
        if (h->unrefed) continue;
        if (!h->closed) return ev::fromBool(true);
        if (!h->events.empty()) return ev::fromBool(true);
    }
    if (stdinHasPending() || dnsHasPending()) return ev::fromBool(true);
    return ev::fromBool(false);
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------
void installNet()
{
    ev::registerFunction("__brokit_net_tcp_listen", js_net_tcp_listen);
    ev::registerFunction("__brokit_net_tcp_connect", js_net_tcp_connect);
    ev::registerFunction("__brokit_net_write", js_net_write);
    ev::registerFunction("__brokit_net_end", js_net_end);
    ev::registerFunction("__brokit_net_half_open", js_net_half_open);
    ev::registerFunction("__brokit_net_pause", js_net_pause);
    ev::registerFunction("__brokit_net_ref", js_net_ref);
    ev::registerFunction("__brokit_net_close", js_net_close);
    ev::registerFunction("__brokit_net_udp_open", js_net_udp_open);
    ev::registerFunction("__brokit_net_udp_bind", js_net_udp_bind);
    ev::registerFunction("__brokit_net_udp_send", js_net_udp_send);
    ev::registerFunction("__brokit_net_set_broadcast", js_net_set_broadcast);
    ev::registerFunction("__brokit_net_info", js_net_info);
    ev::registerFunction("__brokit_net_poll", js_net_poll);
    ev::registerFunction("__brokit_net_tick", js_net_tick);
    ev::registerFunction("__brokit_net_has_pending", js_net_has_pending);
}

void uninstallNet()
{
    for (auto& [id, h] : g_handles) {
        if (!h) continue;
        hardClose(h);
        delete h;
    }
    g_handles.clear();
}

} // namespace brokit::api
