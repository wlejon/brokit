// What a UDP socket can be set to (js/dgram.js): multicast groups, how far its
// datagrams go, its buffers, and whether its port may be shared.
//
// Joining a group is asked of the access gate as binding to it would be: it
// lets in what the network sends there.

#include "api/net_internal.h"

#ifndef _WIN32
#include <net/if.h>
#endif

#include <cstdlib>

namespace brokit::api {

namespace {

// Sets one option of the socket; false leaves the reason in lastSockError().
template <typename T>
bool setOption(socket_t fd, int level, int name, const T& value)
{
    return ::setsockopt(fd, level, name, reinterpret_cast<const char*>(&value), static_cast<socklen_t>(sizeof(value))) == 0;
}

// The interface after `%` in "::%eth0" or "::%2": its number, 0 for any.
unsigned scopeOf(const std::string& address)
{
    const size_t at = address.find('%');
    if (at == std::string::npos) return 0;
    const std::string name = address.substr(at + 1);
#ifndef _WIN32
    if (const unsigned index = ::if_nametoindex(name.c_str())) return index;
#endif
    return static_cast<unsigned>(std::strtoul(name.c_str(), nullptr, 10));
}

bool address4(const std::string& text, in_addr& out)
{
    out.s_addr = htonl(INADDR_ANY);
    return text.empty() || ::inet_pton(AF_INET, text.c_str(), &out) == 1;
}

bool address6(const std::string& text, in6_addr& out)
{
    return ::inet_pton(AF_INET6, text.substr(0, text.find('%')).c_str(), &out) == 1;
}

// A group's address, or a source's, for the options that take either family.
bool addressOf(const std::string& text, bool ipv6, sockaddr_storage& out)
{
    std::memset(&out, 0, sizeof(out));
    if (ipv6) {
        auto* a = reinterpret_cast<sockaddr_in6*>(&out);
        a->sin6_family = AF_INET6;
        return address6(text, a->sin6_addr);
    }
    auto* a = reinterpret_cast<sockaddr_in*>(&out);
    a->sin_family = AF_INET;
    return !text.empty() && address4(text, a->sin_addr);
}

Value throwBad(const std::string& what)
{
    return throwSockError(what + " EINVAL", "EINVAL");
}

// (id, name, group, interface) joins or leaves a group; with a source, that
// source's datagrams alone.
Value membership(NetHandle* h, const std::string& name, std::span<const Value> args)
{
    const std::string group = strAt(args, 2), local = strAt(args, 3), source = strAt(args, 4);
    const bool join = name == "join";
    if (join) {
        if (auto r = checkNetAccess(socketUrl("udp-bind", group, h->localPort)); !r.empty()) return throwAccessError(r, kNetDeniedCode);
    }
    const std::string call = source.empty() ? (join ? "addMembership" : "dropMembership")
                                            : (join ? "addSourceSpecificMembership" : "dropSourceSpecificMembership");
    bool ok = false;
    if (!source.empty()) {
        if (h->ipv6) {
            group_source_req req{};
            req.gsr_interface = scopeOf(local);
            if (!addressOf(group, true, req.gsr_group) || !addressOf(source, true, req.gsr_source)) return throwBad(call);
            ok = setOption(h->fd, IPPROTO_IPV6, join ? MCAST_JOIN_SOURCE_GROUP : MCAST_LEAVE_SOURCE_GROUP, req);
        } else {
            ip_mreq_source req{};
            in_addr from{}, to{}, at{};
            if (group.empty() || !address4(source, from) || !address4(group, to) || !address4(local, at)) return throwBad(call);
            req.imr_multiaddr = to;
            req.imr_sourceaddr = from;
            req.imr_interface = at;
            ok = setOption(h->fd, IPPROTO_IP, join ? IP_ADD_SOURCE_MEMBERSHIP : IP_DROP_SOURCE_MEMBERSHIP, req);
        }
    } else if (h->ipv6) {
        ipv6_mreq req{};
        if (!address6(group, req.ipv6mr_multiaddr)) return throwBad(call);
        req.ipv6mr_interface = scopeOf(local);
        ok = setOption(h->fd, IPPROTO_IPV6, join ? IPV6_JOIN_GROUP : IPV6_LEAVE_GROUP, req);
    } else {
        ip_mreq req{};
        if (group.empty() || !address4(group, req.imr_multiaddr) || !address4(local, req.imr_interface)) return throwBad(call);
        ok = setOption(h->fd, IPPROTO_IP, join ? IP_ADD_MEMBERSHIP : IP_DROP_MEMBERSHIP, req);
    }
    if (ok) return ev::undefined();
    const int e = lastSockError();
    return throwSockError(call + " " + sockErrorCode(e) + ": " + sockErrorString(e), sockErrorCode(e));
}

// (id, name, value) sets; the two buffers without a value are read.
Value js_net_udp_option(Value, std::span<const Value> args)
{
    NetHandle* h = findHandle(i32At(args, 0));
    const std::string name = strAt(args, 1);
    if (!h || h->kind != NetHandle::Kind::Udp || h->closed) return throwSockError(name + " EBADF", "EBADF");
    if (name == "join" || name == "leave") return membership(h, name, args);

    const int value = i32At(args, 2);
    bool ok = false;
    if (name == "recvBuffer" || name == "sendBuffer") {
        const int option = name == "recvBuffer" ? SO_RCVBUF : SO_SNDBUF;
        if (!hasArg(args, 2)) {
            int size = 0;
            socklen_t length = sizeof(size);
            if (::getsockopt(h->fd, SOL_SOCKET, option, reinterpret_cast<char*>(&size), &length) == 0) return ev::fromDouble(size);
        } else {
            ok = setOption(h->fd, SOL_SOCKET, option, value);
        }
    } else if (name == "ttl") {
        ok = h->ipv6 ? setOption(h->fd, IPPROTO_IPV6, IPV6_UNICAST_HOPS, value) : setOption(h->fd, IPPROTO_IP, IP_TTL, value);
    } else if (name == "multicastTtl") {
        ok = h->ipv6 ? setOption(h->fd, IPPROTO_IPV6, IPV6_MULTICAST_HOPS, value) : setOption(h->fd, IPPROTO_IP, IP_MULTICAST_TTL, value);
    } else if (name == "multicastLoop") {
        ok = h->ipv6 ? setOption(h->fd, IPPROTO_IPV6, IPV6_MULTICAST_LOOP, value) : setOption(h->fd, IPPROTO_IP, IP_MULTICAST_LOOP, value);
    } else if (name == "multicastInterface") {
        const std::string local = strAt(args, 2);
        if (h->ipv6) {
            ok = setOption(h->fd, IPPROTO_IPV6, IPV6_MULTICAST_IF, scopeOf(local));
        } else {
            in_addr at{};
            if (!address4(local, at)) return throwBad("setMulticastInterface");
            ok = setOption(h->fd, IPPROTO_IP, IP_MULTICAST_IF, at);
        }
    } else if (name == "v6only") {
        ok = setOption(h->fd, IPPROTO_IPV6, IPV6_V6ONLY, value);
    } else if (name == "reuse") {
        ok = setOption(h->fd, SOL_SOCKET, SO_REUSEADDR, value);
#ifdef __APPLE__
        // (There the port is shared by the second of the two.)
        ok = ok && setOption(h->fd, SOL_SOCKET, SO_REUSEPORT, value);
#endif
    } else {
        return throwBad(name);
    }
    if (ok) return ev::undefined();
    const int e = lastSockError();
    return throwSockError(name + " " + sockErrorCode(e) + ": " + sockErrorString(e), sockErrorCode(e));
}

} // namespace

void installNetUdp()
{
    ev::registerFunction("__brokit_net_udp_option", js_net_udp_option, 5);
}

} // namespace brokit::api
