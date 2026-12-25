// dns's natives: names looked up as the system does it (getaddrinfo), and the
// records of a name asked of its DNS servers (DnsQuery on Windows, the C
// library's resolver elsewhere). Each question waits on a thread of its own;
// js/node_dns.js asks for the answer by number.

#include "api/net_internal.h"
#include "api/node_natives.h"

#ifdef _WIN32
#include <windows.h>
#include <windns.h>
#pragma comment(lib, "dnsapi.lib")
#else
#ifdef __APPLE__
#define BIND_8_COMPAT 1
#endif
#include <arpa/nameser.h>
#include <resolv.h>
#endif

#include <atomic>
#include <cstdio>
#include <memory>
#include <string>
#include <thread>
#include <unordered_map>
#include <vector>

namespace brokit::api {

namespace {

using Record = std::vector<std::string>;

struct Question {
    std::atomic<bool> done{false};
    std::string code;               // empty: it was answered
    std::string message;
    std::vector<Record> records;
};

std::unordered_map<int, std::shared_ptr<Question>>& questions() {
    static thread_local std::unordered_map<int, std::shared_ptr<Question>> all;
    return all;
}

template <typename Work>
Value ask(Work work) {
    static thread_local int next = 1;
    ensureSocketsInit();
    auto q = std::make_shared<Question>();
    const int id = next++;
    questions()[id] = q;
    std::thread([q, work = std::move(work)] {
        work(*q);
        q->done.store(true, std::memory_order_release);
        wakeNetWait();
    }).detach();
    return ev::fromDouble(id);
}

std::string textOf(const sockaddr* a) {
    char text[INET6_ADDRSTRLEN] = {};
    if (a->sa_family == AF_INET) inet_ntop(AF_INET, &reinterpret_cast<const sockaddr_in*>(a)->sin_addr, text, sizeof(text));
    else inet_ntop(AF_INET6, &reinterpret_cast<const sockaddr_in6*>(a)->sin6_addr, text, sizeof(text));
    return text;
}

const char* lookupCode(int rc) {
    switch (rc) {
    case EAI_AGAIN: return "EAI_AGAIN";
    case EAI_FAIL: return "EAI_FAIL";
    case EAI_MEMORY: return "EAI_MEMORY";
    case EAI_FAMILY: return "EAI_FAMILY";
    default: return "ENOTFOUND";
    }
}

// __brokit_dns_lookup(host, family: 0, 4 or 6) -> a question's number; each
// record is [address, "4" or "6"]
Value js_lookup(Value, std::span<const Value> a) {
    const std::string host = strAt(a, 0);
    const int family = i32At(a, 1);
    if (auto r = checkNetAccess(socketUrl("tcp", host, 0)); !r.empty()) return throwAccessError(r, kNetDeniedCode);
    return ask([host, family](Question& q) {
        addrinfo hints{};
        hints.ai_family = family == 4 ? AF_INET : family == 6 ? AF_INET6 : AF_UNSPEC;
        hints.ai_socktype = SOCK_STREAM;   // (each address once)
        addrinfo* found = nullptr;
        const int rc = getaddrinfo(host.c_str(), nullptr, &hints, &found);
        if (rc != 0) {
            q.code = lookupCode(rc);
            return;
        }
        for (const addrinfo* at = found; at; at = at->ai_next) {
            if (at->ai_family == AF_INET || at->ai_family == AF_INET6)
                q.records.push_back({textOf(at->ai_addr), at->ai_family == AF_INET6 ? "6" : "4"});
        }
        freeaddrinfo(found);
        if (q.records.empty()) q.code = "ENOTFOUND";
    });
}

// __brokit_dns_service(address, port) -> a question's number; one record,
// [host name, service name]
Value js_service(Value, std::span<const Value> a) {
    const std::string address = strAt(a, 0);
    const int port = i32At(a, 1);
    if (auto r = checkNetAccess(socketUrl("tcp", address, port)); !r.empty()) return throwAccessError(r, kNetDeniedCode);
    return ask([address, port](Question& q) {
        sockaddr_storage storage{};
        socklen_t size = 0;
        auto* v4 = reinterpret_cast<sockaddr_in*>(&storage);
        auto* v6 = reinterpret_cast<sockaddr_in6*>(&storage);
        if (inet_pton(AF_INET, address.c_str(), &v4->sin_addr) == 1) {
            v4->sin_family = AF_INET;
            v4->sin_port = htons(static_cast<uint16_t>(port));
            size = sizeof(sockaddr_in);
        } else if (inet_pton(AF_INET6, address.c_str(), &v6->sin6_addr) == 1) {
            v6->sin6_family = AF_INET6;
            v6->sin6_port = htons(static_cast<uint16_t>(port));
            size = sizeof(sockaddr_in6);
        } else {
            q.code = "ENOTFOUND";
            return;
        }
        char host[1025] = {}, service[64] = {};
        const int rc = getnameinfo(reinterpret_cast<sockaddr*>(&storage), size, host, sizeof(host), service, sizeof(service),
                                   NI_NAMEREQD);
        if (rc != 0) q.code = lookupCode(rc);
        else q.records.push_back({host, service});
    });
}

// ── Records ──────────────────────────────────────────────────────────────────
// Each is its fields as text: A and AAAA [address, ttl]; NS, CNAME and PTR
// [name]; MX [exchange, priority]; SRV [name, port, priority, weight];
// TXT its strings; SOA [server, hostmaster, serial, refresh, retry, expire, minimum].

struct RecordType { const char* name; int number; };
const RecordType kTypes[] = {{"A", 1}, {"NS", 2}, {"CNAME", 5}, {"SOA", 6}, {"PTR", 12}, {"MX", 15}, {"TXT", 16}, {"AAAA", 28}, {"SRV", 33}};

#ifdef _WIN32

std::string narrow(const wchar_t* s) {
    if (!s) return {};
    const int n = WideCharToMultiByte(CP_UTF8, 0, s, -1, nullptr, 0, nullptr, nullptr);
    std::string out(static_cast<size_t>(n > 0 ? n - 1 : 0), '\0');
    if (n > 1) WideCharToMultiByte(CP_UTF8, 0, s, -1, out.data(), n, nullptr, nullptr);
    return out;
}

void query(const std::string& name, int type, Question& q) {
    const int n = MultiByteToWideChar(CP_UTF8, 0, name.c_str(), -1, nullptr, 0);
    std::wstring wide(static_cast<size_t>(n > 0 ? n : 1), L'\0');
    if (n > 0) MultiByteToWideChar(CP_UTF8, 0, name.c_str(), -1, wide.data(), n);
    PDNS_RECORD list = nullptr;
    const DNS_STATUS status = DnsQuery_W(wide.c_str(), static_cast<WORD>(type), DNS_QUERY_STANDARD, nullptr, &list, nullptr);
    if (status != 0) {
        q.code = status == DNS_ERROR_RCODE_NAME_ERROR ? "ENOTFOUND" : status == DNS_INFO_NO_RECORDS ? "ENODATA"
                 : status == ERROR_TIMEOUT ? "ETIMEOUT" : status == DNS_ERROR_RCODE_REFUSED ? "EREFUSED" : "ESERVFAIL";
        return;
    }
    for (auto* r = reinterpret_cast<DNS_RECORDW*>(list); r; r = r->pNext) {
        if (r->wType != type || r->Flags.S.Section != DnsSectionAnswer) continue;
        char text[INET6_ADDRSTRLEN] = {};
        switch (type) {
        case 1:
            inet_ntop(AF_INET, &r->Data.A.IpAddress, text, sizeof(text));
            q.records.push_back({text, std::to_string(r->dwTtl)});
            break;
        case 28:
            inet_ntop(AF_INET6, &r->Data.AAAA.Ip6Address, text, sizeof(text));
            q.records.push_back({text, std::to_string(r->dwTtl)});
            break;
        case 2: case 5: case 12:
            q.records.push_back({narrow(r->Data.PTR.pNameHost)});
            break;
        case 15:
            q.records.push_back({narrow(r->Data.MX.pNameExchange), std::to_string(r->Data.MX.wPreference)});
            break;
        case 33:
            q.records.push_back({narrow(r->Data.SRV.pNameTarget), std::to_string(r->Data.SRV.wPort),
                                 std::to_string(r->Data.SRV.wPriority), std::to_string(r->Data.SRV.wWeight)});
            break;
        case 16: {
            Record parts;
            for (DWORD i = 0; i < r->Data.TXT.dwStringCount; ++i) parts.push_back(narrow(r->Data.TXT.pStringArray[i]));
            q.records.push_back(std::move(parts));
            break;
        }
        case 6:
            q.records.push_back({narrow(r->Data.SOA.pNamePrimaryServer), narrow(r->Data.SOA.pNameAdministrator),
                                 std::to_string(r->Data.SOA.dwSerialNo), std::to_string(r->Data.SOA.dwRefresh),
                                 std::to_string(r->Data.SOA.dwRetry), std::to_string(r->Data.SOA.dwExpire),
                                 std::to_string(r->Data.SOA.dwDefaultTtl)});
            break;
        default: break;
        }
    }
    DnsRecordListFree(list, DnsFreeRecordList);
    if (q.records.empty()) q.code = "ENODATA";
}

std::vector<std::string> servers() {
    std::vector<std::string> out;
    std::vector<uint8_t> buffer(4096);
    DWORD size = static_cast<DWORD>(buffer.size());
    if (DnsQueryConfig(DnsConfigDnsServerList, 0, nullptr, nullptr, buffer.data(), &size) != 0) return out;
    const auto* list = reinterpret_cast<const IP4_ARRAY*>(buffer.data());
    for (DWORD i = 0; i < list->AddrCount; ++i) {
        char text[INET_ADDRSTRLEN] = {};
        inet_ntop(AF_INET, &list->AddrArray[i], text, sizeof(text));
        out.push_back(text);
    }
    return out;
}

#else

void query(const std::string& name, int type, Question& q) {
    std::vector<unsigned char> answer(65536);
    const int size = res_query(name.c_str(), ns_c_in, type, answer.data(), static_cast<int>(answer.size()));
    if (size < 0) {
        q.code = h_errno == HOST_NOT_FOUND ? "ENOTFOUND" : h_errno == NO_DATA ? "ENODATA" : "ESERVFAIL";
        return;
    }
    ns_msg message;
    if (ns_initparse(answer.data(), size, &message) < 0) {
        q.code = "EBADRESP";
        return;
    }
    const unsigned char* const end = ns_msg_end(message);
    auto nameAt = [&](const unsigned char*& at) {
        char text[NS_MAXDNAME] = {};
        const int used = dn_expand(ns_msg_base(message), end, at, text, sizeof(text));
        if (used < 0) { at = end; return std::string(); }
        at += used;
        return std::string(text);
    };
    auto number = [&](const unsigned char*& at, int bytes) {
        uint32_t v = 0;
        for (int i = 0; i < bytes && at < end; ++i) v = (v << 8) | *at++;
        return std::to_string(v);
    };
    for (int i = 0; i < ns_msg_count(message, ns_s_an); ++i) {
        ns_rr rr;
        if (ns_parserr(&message, ns_s_an, i, &rr) < 0) break;
        if (ns_rr_type(rr) != type) continue;
        const unsigned char* at = ns_rr_rdata(rr);
        const unsigned char* const stop = at + ns_rr_rdlen(rr);
        char text[INET6_ADDRSTRLEN] = {};
        switch (type) {
        case 1: case 28:
            if (stop - at < (type == 1 ? 4 : 16)) break;
            inet_ntop(type == 1 ? AF_INET : AF_INET6, at, text, sizeof(text));
            q.records.push_back({text, std::to_string(ns_rr_ttl(rr))});
            break;
        case 2: case 5: case 12:
            q.records.push_back({nameAt(at)});
            break;
        case 15: {
            const std::string priority = number(at, 2);
            q.records.push_back({nameAt(at), priority});
            break;
        }
        case 33: {
            const std::string priority = number(at, 2), weight = number(at, 2), port = number(at, 2);
            q.records.push_back({nameAt(at), port, priority, weight});
            break;
        }
        case 16: {
            Record parts;
            while (at < stop) {
                const size_t length = *at++;
                if (length > static_cast<size_t>(stop - at)) break;
                parts.emplace_back(reinterpret_cast<const char*>(at), length);
                at += length;
            }
            q.records.push_back(std::move(parts));
            break;
        }
        case 6: {
            Record soa;
            soa.push_back(nameAt(at));
            soa.push_back(nameAt(at));
            for (int n = 0; n < 5; ++n) soa.push_back(number(at, 4));
            q.records.push_back(std::move(soa));
            break;
        }
        default: break;
        }
    }
    if (q.records.empty()) q.code = "ENODATA";
}

std::vector<std::string> servers() {
    std::vector<std::string> out;
    if (FILE* f = std::fopen("/etc/resolv.conf", "r")) {
        char line[512], address[128];
        while (std::fgets(line, sizeof(line), f)) {
            if (std::sscanf(line, " nameserver %127s", address) == 1) out.emplace_back(address);
        }
        std::fclose(f);
    }
    return out;
}

#endif

// __brokit_dns_query(name, type) -> a question's number
Value js_query(Value, std::span<const Value> a) {
    const std::string name = strAt(a, 0), typeName = strAt(a, 1);
    int type = 0;
    for (const RecordType& t : kTypes) if (typeName == t.name) type = t.number;
    if (type == 0) return ev::throwTypeError("dns: no such record type: " + typeName);
    if (auto r = checkNetAccess(socketUrl("udp", name, 53)); !r.empty()) return throwAccessError(r, kNetDeniedCode);
    return ask([name, type](Question& q) { query(name, type, q); });
}

// __brokit_dns_answer(number) -> null while it is being asked; then the
// records, or the code of what went wrong. Told once.
Value js_answer(Value, std::span<const Value> a) {
    auto it = questions().find(i32At(a, 0));
    if (it == questions().end()) return ev::fromUtf8("ECANCELLED");
    if (!it->second->done.load(std::memory_order_acquire)) return ev::null();
    const std::shared_ptr<Question> q = it->second;
    questions().erase(it);
    if (!q->code.empty()) return ev::fromUtf8(q->code);
    ArrayBuilder out;
    for (const Record& record : q->records) {
        ArrayBuilder fields;
        for (const std::string& field : record) fields.push(ev::fromUtf8(field));
        out.push(fields.build());
    }
    return out.build();
}

Value js_servers(Value, std::span<const Value>) {
    ArrayBuilder out;
    for (const std::string& s : servers()) out.push(ev::fromUtf8(s));
    return out.build();
}

} // namespace

bool dnsHasPending() { return !questions().empty(); }

void resetDns() { questions().clear(); }

void installNodeDnsNatives() {
    ev::registerFunction("__brokit_dns_lookup", js_lookup, 2);
    ev::registerFunction("__brokit_dns_service", js_service, 2);
    ev::registerFunction("__brokit_dns_query", js_query, 2);
    ev::registerFunction("__brokit_dns_answer", js_answer, 1);
    ev::registerFunction("__brokit_dns_servers", js_servers, 0);
}

} // namespace brokit::api
