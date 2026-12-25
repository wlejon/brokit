// TLS client connections for node:tls and node:https, over the TLS curl was
// built with (the one fetch uses): curl connects and shakes hands
// (CURLOPT_CONNECT_ONLY), and curl_easy_send/recv carry the bytes. Each is a
// TcpConn handle of net.cpp, so writing, reading, ending and events are what
// they are for any socket. A connection already open can be handed over, which
// is how STARTTLS protocols go secure. curl has no server side.

#include "api/net_internal.h"
#include "api/node_natives.h"

#include <curl/curl.h>

#include <string>

namespace brokit::api {

struct TlsConn {
    CURL* easy = nullptr;
    curl_slist* connectTo = nullptr;
    socket_t given = BROKIT_INVALID_SOCKET; // the open socket handed over
    bool taken = false;                     // curl has it, and closes it
    bool done = false;                      // the handshake is over
    CURLcode result = CURLE_OK;
    char error[CURL_ERROR_SIZE] = {};
};

namespace {

// Closed by tlsClose(), and by no destructor: at the end of the process that
// would wait for curl's own threads, which Windows has ended by then.
thread_local CURLM* g_multi = nullptr;

CURLM* multi()
{
    if (!g_multi) g_multi = curl_multi_init();
    return g_multi;
}

curl_socket_t openGiven(void* self, curlsocktype, struct curl_sockaddr*)
{
    auto* t = static_cast<TlsConn*>(self);
    if (t->taken) return CURL_SOCKET_BAD;   // (one socket is one try)
    t->taken = true;
    return t->given;
}

int alreadyConnected(void*, curl_socket_t, curlsocktype)
{
    return CURL_SOCKOPT_ALREADY_CONNECTED;
}

size_t discard(char*, size_t size, size_t n, void*) { return size * n; }

const char* nodeCode(CURLcode rc, long osError)
{
    switch (rc) {
    case CURLE_COULDNT_RESOLVE_HOST: return "ENOTFOUND";
    case CURLE_COULDNT_CONNECT:
#ifndef _WIN32
        if (osError == EHOSTUNREACH) return "EHOSTUNREACH";
        if (osError == ENETUNREACH) return "ENETUNREACH";
#else
        if (osError == WSAEHOSTUNREACH) return "EHOSTUNREACH";
        if (osError == WSAENETUNREACH) return "ENETUNREACH";
#endif
        return "ECONNREFUSED";
    case CURLE_OPERATION_TIMEDOUT: return "ETIMEDOUT";
    case CURLE_PEER_FAILED_VERIFICATION: return "UNABLE_TO_VERIFY_LEAF_SIGNATURE";
    case CURLE_SSL_CONNECT_ERROR: return "EPROTO";
    default: return "ERR_SSL_TLS_ERROR";
    }
}

std::string stringOf(const ev::Persistent& options, const char* name)
{
    const Value v = ev::getProperty(options.get(), name);
    return ev::isString(v) ? ev::toUtf8(v) : std::string();
}

void setBlob(CURL* easy, CURLoption option, std::string& bytes)
{
    if (bytes.empty()) return;
    curl_blob blob{bytes.data(), bytes.size(), CURL_BLOB_COPY};
    curl_easy_setopt(easy, option, &blob);
}

// __brokit_tls_connect({ id, host, port, servername, verify, http, ca, cert,
// key, passphrase }) → the handle's id: a new one, or `id`, an open socket
// that goes on as TLS.
Value js_tls_connect(Value, std::span<const Value> args)
{
    ensureSocketsInit();
    if (args.empty() || !ev::isObject(args[0])) return ev::throwTypeError("tls_connect: options required");
    ev::Persistent options{args[0]};
    const std::string host = stringOf(options, "host");
    const int port = toInt32Modular(ev::toDouble(ev::getProperty(options.get(), "port")));
    std::string servername = stringOf(options, "servername");
    const bool verify = ev::toBool(ev::getProperty(options.get(), "verify"));
    const bool http = ev::toBool(ev::getProperty(options.get(), "http"));
    std::string ca = stringOf(options, "ca");
    std::string cert = stringOf(options, "cert");
    std::string key = stringOf(options, "key");
    const std::string passphrase = stringOf(options, "passphrase");
    const Value idValue = ev::getProperty(options.get(), "id");
    const int id = ev::isUndefined(idValue) ? 0 : toInt32Modular(ev::toDouble(idValue));
    if (servername.empty()) servername = host;

    NetHandle* h = nullptr;
    std::string url;
    if (id) {
        // (Asked about when it was connected.)
        h = findHandle(id);
        if (!h || h->closed || h->connecting || h->tls || h->kind != NetHandle::Kind::TcpConn || !h->outBuf.empty())
            return ev::throwError("tls: the socket is not open");
    } else {
        url = socketUrl("tcp", host, port);
        if (auto r = checkNetAccess(url); !r.empty()) return throwAccessError(r, kNetDeniedCode);
    }

    auto* t = new TlsConn();
    t->easy = curl_easy_init();
    if (!t->easy || !multi()) {
        if (t->easy) curl_easy_cleanup(t->easy);
        delete t;
        return ev::throwError("tls: out of memory");
    }
    CURL* e = t->easy;
    auto bracket = [](const std::string& name) {
        return name.find(':') != std::string::npos && name.front() != '[' ? "[" + name + "]" : name;
    };
    const std::string portText = std::to_string(port ? port : 443);
    // The name is the certificate's, the address is where to go.
    curl_easy_setopt(e, CURLOPT_URL, ("https://" + bracket(servername) + ":" + portText + "/").c_str());
    if (servername != host && !host.empty()) {
        t->connectTo = curl_slist_append(nullptr, ("::" + bracket(host) + ":" + portText).c_str());
        curl_easy_setopt(e, CURLOPT_CONNECT_TO, t->connectTo);
    }
    curl_easy_setopt(e, CURLOPT_CONNECT_ONLY, 1L);
    curl_easy_setopt(e, CURLOPT_PROXY, "");
    curl_easy_setopt(e, CURLOPT_FRESH_CONNECT, 1L);
    curl_easy_setopt(e, CURLOPT_NOSIGNAL, 1L);
    curl_easy_setopt(e, CURLOPT_WRITEFUNCTION, discard);
    curl_easy_setopt(e, CURLOPT_ERRORBUFFER, t->error);
    curl_easy_setopt(e, CURLOPT_HTTP_VERSION, static_cast<long>(CURL_HTTP_VERSION_1_1));
    curl_easy_setopt(e, CURLOPT_SSL_ENABLE_ALPN, http ? 1L : 0L);
    curl_easy_setopt(e, CURLOPT_SSL_VERIFYPEER, verify ? 1L : 0L);
    curl_easy_setopt(e, CURLOPT_SSL_VERIFYHOST, verify ? 2L : 0L);
    curl_easy_setopt(e, CURLOPT_CERTINFO, 1L);
    setBlob(e, CURLOPT_CAINFO_BLOB, ca);
    if (!cert.empty()) {
        curl_easy_setopt(e, CURLOPT_SSLCERTTYPE, "PEM");
        curl_easy_setopt(e, CURLOPT_SSLKEYTYPE, "PEM");
        setBlob(e, CURLOPT_SSLCERT_BLOB, cert);
        setBlob(e, CURLOPT_SSLKEY_BLOB, key);
        if (!passphrase.empty()) curl_easy_setopt(e, CURLOPT_KEYPASSWD, passphrase.c_str());
    }

    if (h) {
        t->given = h->fd;
        curl_easy_setopt(e, CURLOPT_OPENSOCKETFUNCTION, openGiven);
        curl_easy_setopt(e, CURLOPT_OPENSOCKETDATA, t);
        curl_easy_setopt(e, CURLOPT_SOCKOPTFUNCTION, alreadyConnected);
        // The address is not looked up: there is nowhere to connect to.
        curl_slist_free_all(t->connectTo);
        t->connectTo = curl_slist_append(nullptr, ("::127.0.0.1:" + portText).c_str());
        curl_easy_setopt(e, CURLOPT_CONNECT_TO, t->connectTo);
    } else {
        h = newTcpHandle();
        netHandles()[h->id] = h;
        holdNet(h, url);
    }
    h->tls = t;
    h->connecting = true;
    curl_easy_setopt(e, CURLOPT_PRIVATE, t);
    curl_multi_add_handle(multi(), e);
    return ev::fromDouble(h->id);
}

// __brokit_tls_certificates(id) → [["Subject:...", "Issuer:...", ...], ...],
// the peer's first
Value js_tls_certificates(Value, std::span<const Value> args)
{
    NetHandle* h = findHandle(i32At(args, 0));
    ArrayBuilder out;
    if (!h || !h->tls) return out.build();
    curl_certinfo* info = nullptr;
    if (curl_easy_getinfo(h->tls->easy, CURLINFO_CERTINFO, &info) != CURLE_OK || !info) return out.build();
    for (int i = 0; i < info->num_of_certs; ++i) {
        ArrayBuilder fields;
        for (const curl_slist* s = info->certinfo[i]; s; s = s->next) fields.push(ev::fromUtf8(s->data));
        out.push(fields.build());
    }
    return out.build();
}

} // namespace

TlsState tlsConnect(NetHandle* h, std::string& message, std::string& code)
{
    int running = 0;
    curl_multi_perform(multi(), &running);
    int left = 0;
    while (CURLMsg* msg = curl_multi_info_read(multi(), &left)) {
        if (msg->msg != CURLMSG_DONE) continue;
        char* who = nullptr;
        curl_easy_getinfo(msg->easy_handle, CURLINFO_PRIVATE, &who);
        if (auto* t = reinterpret_cast<TlsConn*>(who)) {
            t->done = true;
            t->result = msg->data.result;
        }
    }
    TlsConn* t = h->tls;
    if (!t->done) return TlsState::Connecting;
    if (t->result == CURLE_OK) {
        curl_socket_t fd = CURL_SOCKET_BAD;
        curl_easy_getinfo(t->easy, CURLINFO_ACTIVESOCKET, &fd);
        if (fd != CURL_SOCKET_BAD) {
            h->fd = fd;
            return TlsState::Open;
        }
        t->result = CURLE_COULDNT_CONNECT;
    }
    long osError = 0;
    curl_easy_getinfo(t->easy, CURLINFO_OS_ERRNO, &osError);
    message = t->error[0] ? t->error : curl_easy_strerror(t->result);
    code = nodeCode(t->result, osError);
    return TlsState::Failed;
}

int tlsSend(NetHandle* h, const uint8_t* data, size_t size)
{
    size_t sent = 0;
    const CURLcode rc = curl_easy_send(h->tls->easy, data, size > (1u << 20) ? (1u << 20) : size, &sent);
    if (rc == CURLE_AGAIN) return 0;
    return rc == CURLE_OK ? static_cast<int>(sent) : -1;
}

int tlsRecv(NetHandle* h, char* data, size_t size)
{
    size_t got = 0;
    const CURLcode rc = curl_easy_recv(h->tls->easy, data, size, &got);
    if (rc == CURLE_AGAIN) return -2;
    return rc == CURLE_OK ? static_cast<int>(got) : -1;
}

void tlsFree(NetHandle* h)
{
    TlsConn* t = h->tls;
    h->tls = nullptr;
    if (!t) return;
    curl_multi_remove_handle(multi(), t->easy);
    curl_easy_cleanup(t->easy);   // (a CONNECT_ONLY connection is closed with its handle)
    curl_slist_free_all(t->connectTo);
    if (t->given != BROKIT_INVALID_SOCKET && !t->taken) brokit_closesocket(t->given);
    delete t;
}

void tlsClose()
{
    if (g_multi) curl_multi_cleanup(g_multi);
    g_multi = nullptr;
}

void installNodeTlsNatives()
{
    ev::registerFunction("__brokit_tls_connect", js_tls_connect, 1);
    ev::registerFunction("__brokit_tls_certificates", js_tls_certificates, 1);
}

} // namespace brokit::api
