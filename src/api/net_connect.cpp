// How TCP sockets begin: listeners, and connections to a name that has several
// addresses. Those are tried in turn, a fresh one each time the last has had
// its moment (250 ms unless told) or has failed, and the first to answer is
// the connection; the rest are closed.
//
// Security default: a listener binds 127.0.0.1 unless a host is passed.
// Exposing a port to the network requires opting in with "0.0.0.0", "::" (IPv6
// and IPv4 on one socket) or a concrete interface address.

#include "api/net_internal.h"

#ifdef _WIN32
#include <mstcpip.h>
#else
#include <poll.h>
#endif

#include <algorithm>
#include <memory>
#include <utility>

namespace brokit::api {

struct DialAddress {
    sockaddr_storage sa{};
    socklen_t size = 0;
    std::string text;
    int port = 0;
};

struct NetDial {
    std::vector<DialAddress> addresses;
    size_t next = 0;                                    // the first not tried
    std::vector<std::pair<socket_t, size_t>> open;      // sockets on their way, and to which address
    std::vector<NetFailure> failures;
    std::chrono::steady_clock::time_point due{};        // when the next is tried though the last is still going
    std::chrono::milliseconds apart{250};
    std::string localAddress;
    int localPort = 0;
};

namespace {

#ifdef _WIN32
constexpr int kRefused = WSAECONNREFUSED;
constexpr int kNoAddress = WSAEADDRNOTAVAIL;
#else
constexpr int kRefused = ECONNREFUSED;
constexpr int kNoAddress = EADDRNOTAVAIL;
#endif

// ── Listening ────────────────────────────────────────────────────────────────

// The listening socket, or none with the system's error in `e` or, for a name
// that has no address, the reason in `unknown`.
socket_t listenOn(const std::string& host, int port, bool v6Only, int& e, std::string& unknown)
{
    addrinfo* res = resolveAddresses(host, port, AF_UNSPEC, SOCK_STREAM, true, unknown);
    if (!res) return BROKIT_INVALID_SOCKET;
    socket_t fd = ::socket(res->ai_family, res->ai_socktype, res->ai_protocol);
    if (fd == BROKIT_INVALID_SOCKET) {
        e = lastSockError();
        freeaddrinfo(res);
        return fd;
    }
#ifndef _WIN32
    int one = 1;
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, reinterpret_cast<const char*>(&one), sizeof(one));
#endif
    if (res->ai_family == AF_INET6) {
        int only = v6Only ? 1 : 0;
        setsockopt(fd, IPPROTO_IPV6, IPV6_V6ONLY, reinterpret_cast<const char*>(&only), sizeof(only));
    }
    if (::bind(fd, res->ai_addr, static_cast<socklen_t>(res->ai_addrlen)) != 0 || ::listen(fd, 511) != 0) {
        e = lastSockError();
        brokit_closesocket(fd);
        fd = BROKIT_INVALID_SOCKET;
    }
    freeaddrinfo(res);
    return fd;
}

// __brokit_net_tcp_listen(port, host, ipv6Only) → id (throws on failure)
Value js_net_tcp_listen(Value, std::span<const Value> args)
{
    ensureSocketsInit();
    if (args.empty()) return ev::throwTypeError("tcp_listen: port required");

    const int port = i32At(args, 0);
    std::string host = strAt(args, 1);
    // Without a host, this machine only; the network is asked for by name (0.0.0.0, ::).
    if (host.empty()) host = "127.0.0.1";
    // http.createServer and WebSocketServer listen through here too.
    const std::string url = socketUrl("tcp-listen", host, port);
    if (auto r = checkNetAccess(url); !r.empty()) return throwAccessError(r, kNetDeniedCode);

    int e = 0;
    std::string unknown;
    socket_t fd = listenOn(host, port, boolAt(args, 2), e, unknown);
    if (fd == BROKIT_INVALID_SOCKET) {
        if (!unknown.empty()) return throwSockError("getaddrinfo ENOTFOUND " + host, "ENOTFOUND");
        return throwSockError(sockErrorString(e), sockErrorCode(e));
    }
    setNonBlocking(fd);

    NetHandle* h = newTcpHandle();
    h->kind = NetHandle::Kind::TcpListener;
    h->fd = fd;
    cacheLocalInfo(h);
    netHandles()[h->id] = h;
    // Held under the port it got (port 0 asks for any).
    holdNet(h, port == 0 && h->localPort ? socketUrl("tcp-listen", host, h->localPort) : url);
    return ev::fromDouble(h->id);
}

// ── Connecting ───────────────────────────────────────────────────────────────

NetFailure failureAt(const DialAddress& a, int e)
{
    return NetFailure{a.text, a.port, sockErrorCode(e), sockErrorString(e)};
}

// `fd` starts from the address asked for, if one was. 0, or the error.
int bindLocal(socket_t fd, const NetDial& d, int family)
{
    if (d.localAddress.empty() && !d.localPort) return 0;
    std::string unknown;
    addrinfo* res = resolveAddresses(d.localAddress, d.localPort, family, SOCK_STREAM, true, unknown);
    if (!res) return kNoAddress;
    const int rc = ::bind(fd, res->ai_addr, static_cast<socklen_t>(res->ai_addrlen));
    const int e = rc == 0 ? 0 : lastSockError();
    freeaddrinfo(res);
    return e;
}

// Windows asks a port of this machine that refused three times more, half a
// second apart, before it says so. Once is enough.
void refuseAtOnce([[maybe_unused]] socket_t fd, [[maybe_unused]] const DialAddress& a)
{
#if defined(_WIN32) && defined(SIO_TCP_INITIAL_RTO) && defined(TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS)
    if (a.text != "::1" && a.text.rfind("127.", 0) != 0) return;
    TCP_INITIAL_RTO_PARAMETERS p{};
    p.Rtt = TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS;
    p.MaxSynRetransmissions = TCP_INITIAL_RTO_NO_SYN_RETRANSMISSIONS;
    DWORD got = 0;
    WSAIoctl(fd, SIO_TCP_INITIAL_RTO, &p, sizeof(p), nullptr, 0, &got, nullptr, nullptr);
#endif
}

// The connection is `fd`; the others on their way are closed.
void opened(NetHandle* h, socket_t fd)
{
    auto& open = h->dial->open;
    open.erase(std::remove_if(open.begin(), open.end(), [fd](const auto& o) { return o.first == fd; }), open.end());
    dialFree(h);
    h->fd = fd;
    h->connecting = false;
    sendAtOnce(fd);
    cacheLocalInfo(h);
    cacheRemoteInfo(h);
    NetEvent ev;
    ev.type = NetEvent::Type::Connect;
    h->events.push_back(std::move(ev));
    flushOutBuf(h);
}

// Tries the next address a connection can be begun to. (It may be open, and
// h->dial gone, on return.)
void tryNext(NetHandle* h)
{
    NetDial& d = *h->dial;
    while (d.next < d.addresses.size()) {
        const size_t at = d.next++;
        const DialAddress& a = d.addresses[at];
        if (d.addresses.size() > 1) h->attempted.push_back(a.text + ":" + std::to_string(a.port));
        const int family = a.sa.ss_family;
        const socket_t fd = ::socket(family, SOCK_STREAM, IPPROTO_TCP);
        if (fd == BROKIT_INVALID_SOCKET) {
            d.failures.push_back(failureAt(a, lastSockError()));
            continue;
        }
        setNonBlocking(fd);
        refuseAtOnce(fd, a);
        int e = bindLocal(fd, d, family);
        if (e == 0) {
            if (::connect(fd, reinterpret_cast<const sockaddr*>(&a.sa), a.size) == 0) {
                opened(h, fd);
                return;
            }
            e = lastSockError();
            if (errInProgress(e)) {
                d.open.emplace_back(fd, at);
                d.due = std::chrono::steady_clock::now() + d.apart;
                return;
            }
        }
        brokit_closesocket(fd);
        d.failures.push_back(failureAt(a, e));
    }
}

// No address answered and none is left: the handle fails, with all of them.
void failIfDone(NetHandle* h)
{
    if (!h->dial || !h->dial->open.empty() || h->dial->next < h->dial->addresses.size()) return;
    std::vector<NetFailure> failures = std::move(h->dial->failures);
    const std::string message = "connect failed: " + failures.front().message;
    const std::string code = failures.front().code;
    failHandle(h, message, code, std::move(failures));
}

enum class Reached { NotYet, Yes, No };

Reached reached(socket_t fd, int& e)
{
    bool failed = false;
#ifdef _WIN32
    fd_set wfds, efds;
    FD_ZERO(&wfds);
    FD_ZERO(&efds);
    FD_SET(fd, &wfds);
    FD_SET(fd, &efds);
    timeval tv = {0, 0};
    if (::select(0, nullptr, &wfds, &efds, &tv) <= 0) return Reached::NotYet;
    failed = FD_ISSET(fd, &efds) != 0;
#else
    pollfd pfd{};
    pfd.fd = fd;
    pfd.events = POLLOUT;
    if (::poll(&pfd, 1, 0) <= 0) return Reached::NotYet;
    failed = (pfd.revents & (POLLERR | POLLHUP | POLLNVAL)) != 0;
#endif
    e = 0;
    socklen_t size = sizeof(e);
    getsockopt(fd, SOL_SOCKET, SO_ERROR, reinterpret_cast<char*>(&e), &size);
    if (e == 0 && !failed) return Reached::Yes;
    if (e == 0) e = kRefused;
    return Reached::No;
}

void addAddresses(NetDial& d, const std::string& host, int port, int family)
{
    std::string unknown;
    addrinfo* res = resolveAddresses(host, port, family, SOCK_STREAM, false, unknown);
    for (addrinfo* a = res; a; a = a->ai_next) {
        if ((a->ai_family != AF_INET && a->ai_family != AF_INET6) || a->ai_addrlen > sizeof(sockaddr_storage)) continue;
        DialAddress to;
        std::memcpy(&to.sa, a->ai_addr, a->ai_addrlen);
        to.size = static_cast<socklen_t>(a->ai_addrlen);
        describeAddr(a->ai_addr, to.size, to.text, to.port);
        d.addresses.push_back(std::move(to));
    }
    if (res) freeaddrinfo(res);
}

// IPv6 and IPv4 by turns, beginning with the kind that came first.
void byTurns(std::vector<DialAddress>& all)
{
    if (all.size() < 3) return;
    std::vector<DialAddress> first, second, out;
    const int family = all.front().sa.ss_family;
    for (auto& a : all) (a.sa.ss_family == family ? first : second).push_back(std::move(a));
    for (size_t i = 0; i < (std::max)(first.size(), second.size()); ++i) {
        if (i < first.size()) out.push_back(std::move(first[i]));
        if (i < second.size()) out.push_back(std::move(second[i]));
    }
    all = std::move(out);
}

// __brokit_net_tcp_connect(host, port, family, apart, localAddress, localPort,
// addresses) → id (throws for a host that has no address). `family` is 0, 4 or
// 6; `apart` is how many ms each address has before the next is tried too, 0
// for the first address only; `addresses` (with commas between) are the host's,
// when they have been looked up already.
Value js_net_tcp_connect(Value, std::span<const Value> args)
{
    ensureSocketsInit();
    if (args.size() < 2) return ev::throwTypeError("tcp_connect: host and port required");

    ArgReader reader(args);
    const std::string host = reader.getString(0);
    const int port = reader.getInt(1, 0);
    const int wanted = reader.getInt(2, 0);
    const int family = wanted == 4 ? AF_INET : wanted == 6 ? AF_INET6 : AF_UNSPEC;
    const int apart = reader.getInt(3, 250);

    // The gate is asked about what is connected to: the name when it is looked
    // up here, each address when the program says what they are.
    std::vector<std::string> given;
    const std::string list = reader.getString(6);
    for (size_t at = 0; at < list.size();) {
        const size_t comma = (std::min)(list.find(',', at), list.size());
        if (comma > at) given.push_back(list.substr(at, comma - at));
        at = comma + 1;
    }
    const bool lookedUp = !given.empty();
    if (!lookedUp) given.push_back(host);
    for (const std::string& one : given) {
        if (auto r = checkNetAccess(socketUrl("tcp", one, port)); !r.empty()) return throwAccessError(r, kNetDeniedCode);
    }

    auto dial = std::make_unique<NetDial>();
    for (const std::string& one : given) addAddresses(*dial, one, port, family);
    if (dial->addresses.empty()) return throwSockError("getaddrinfo ENOTFOUND " + host, "ENOTFOUND");
    if (apart <= 0) dial->addresses.resize(1);
    else dial->apart = std::chrono::milliseconds(apart);
    byTurns(dial->addresses);
    dial->localAddress = reader.getString(4);
    dial->localPort = reader.getInt(5, 0);

    NetHandle* h = newTcpHandle();
    h->dial = dial.release();
    h->connecting = true;
    netHandles()[h->id] = h;
    tryNext(h);
    failIfDone(h);
    if (!h->closed) holdNet(h, socketUrl("tcp", given.front(), port));
    return ev::fromDouble(h->id);
}

} // namespace

void sendAtOnce(socket_t fd)
{
    int one = 1;
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, reinterpret_cast<const char*>(&one), sizeof(one));
}

void dialTick(NetHandle* h)
{
    NetDial& d = *h->dial;
    for (size_t i = 0; i < d.open.size();) {
        const auto [fd, at] = d.open[i];
        int e = 0;
        const Reached state = reached(fd, e);
        if (state == Reached::Yes) {
            opened(h, fd);
            return;
        }
        if (state == Reached::NotYet) {
            ++i;
            continue;
        }
        brokit_closesocket(fd);
        d.failures.push_back(failureAt(d.addresses[at], e));
        d.open.erase(d.open.begin() + static_cast<std::ptrdiff_t>(i));
        d.due = {};     // (the next need not wait for one that failed)
    }
    if (d.next < d.addresses.size() && std::chrono::steady_clock::now() >= d.due) tryNext(h);
    failIfDone(h);
}

double dialWait(const NetHandle* h, const std::function<void(socket_t)>& add)
{
    const NetDial& d = *h->dial;
    for (const auto& o : d.open) add(o.first);
    if (d.next >= d.addresses.size()) return 60000.0;
    const double left = std::chrono::duration<double, std::milli>(d.due - std::chrono::steady_clock::now()).count();
    return left > 0 ? left : 0;
}

void dialFree(NetHandle* h)
{
    if (!h->dial) return;
    for (const auto& o : h->dial->open) brokit_closesocket(o.first);
    delete h->dial;
    h->dial = nullptr;
}

void installNetConnect()
{
    ev::registerFunction("__brokit_net_tcp_listen", js_net_tcp_listen);
    ev::registerFunction("__brokit_net_tcp_connect", js_net_tcp_connect);
}

} // namespace brokit::api
