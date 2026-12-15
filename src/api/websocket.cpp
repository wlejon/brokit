#include "api/api.h"
#include "api/access_policy.h"
#include "api/arg_reader.h"
#include "api/object_builder.h"

#include <cstring>
#include <string>
#include <vector>
#include <unordered_map>
#include <span>
#include <array>
#include <thread>
#include <chrono>

#include <curl/curl.h>

namespace brokit::api {

// ---------------------------------------------------------------------------
// Per-connection state
// ---------------------------------------------------------------------------
struct WSConnection {
    CURL* easy = nullptr;
    int id = 0;

    // Connection state: 0=connecting, 1=open, 2=closing, 3=closed
    int state = 0;

    // Promise for initial connection
    PersistentSlot promise;

    // Buffered received messages (text or binary)
    struct Message {
        std::vector<uint8_t> data;
        bool binary = false;
    };
    std::vector<Message> inbox;

    // Partial frame accumulator
    std::vector<uint8_t> partialData;
    bool partialBinary = false;

    // Close info
    int closeCode = 0;
    std::string closeReason;

    // Whether connection was established (upgrade completed)
    bool connected = false;

    // Error message if connection failed
    std::string errorMsg;

    // Ticks a closed (state 3) connection has survived without a JS reader
    // claiming its close event.
    int closedSweeps = 0;

    struct curl_slist* headers = nullptr;

    // The access policy's word on the redirects curl follows during the
    // upgrade: the last URL it allowed, and the refusal that stopped one.
    std::string checkedUrl;
    std::string refusal;

    // Held open under the access gate (access_policy.h), and the error name a
    // revocation gives the program's error event.
    uint64_t held = 0;
    std::string errorName;

    ~WSConnection() {
        releaseHeldAccess(held);
        if (headers) curl_slist_free_all(headers);
    }
};

// ---------------------------------------------------------------------------
// Per-thread state
// ---------------------------------------------------------------------------
static thread_local CURLM* g_ws_multi = nullptr;
static thread_local std::unordered_map<int, WSConnection*> g_ws_conns;
static thread_local std::vector<WSConnection*> g_ws_connecting; // handles in curl_multi
static thread_local int g_ws_nextId = 1;

// Dummy write callback — curl WS with CONNECT_ONLY doesn't use it after upgrade
static size_t wsWriteCallback(char*, size_t size, size_t nmemb, void*)
{
    return size * nmemb;
}

// ws_connect asks the policy for the URL it was given; this asks it for a
// redirect curl follows during the upgrade, before the request is sent, on
// the JS thread that runs __brokit_ws_tick.
static int wsPrereqCallback(void* clientp, char*, char*, int, int)
{
    auto* conn = static_cast<WSConnection*>(clientp);
    char* url = nullptr;
    curl_easy_getinfo(conn->easy, CURLINFO_EFFECTIVE_URL, &url);
    if (!url || conn->checkedUrl == url) return CURL_PREREQFUNC_OK;
    std::string refusal = checkNetAccess(url);
    if (!refusal.empty()) {
        conn->refusal = std::move(refusal);
        return CURL_PREREQFUNC_ABORT;
    }
    conn->checkedUrl = url;
    return CURL_PREREQFUNC_OK;
}

// The grant the connection was opened under was taken back: a connecting one
// fails its open with the refusal, an open one is cut (close code 1008,
// policy violation) after an error event naming why.
static void revokeConnection(int id, const std::string& refusal)
{
    auto it = g_ws_conns.find(id);
    if (it == g_ws_conns.end()) return;
    WSConnection* conn = it->second;
    if (conn->state == 3) return;
    if (conn->easy && g_ws_multi) curl_multi_remove_handle(g_ws_multi, conn->easy);
    for (auto it2 = g_ws_connecting.begin(); it2 != g_ws_connecting.end(); ++it2) {
        if (*it2 == conn) { g_ws_connecting.erase(it2); break; }
    }
    if (conn->easy) { curl_easy_cleanup(conn->easy); conn->easy = nullptr; }
    conn->state = 3;
    conn->closeCode = 1008;
    conn->closeReason = refusalText(refusal);
    if (conn->promise.valid()) {
        ev::Persistent err{newAccessError(refusal, kNetDeniedCode)};
        ev::rejectPromise(conn->promise.get(), err.get());
        conn->promise.reset();
    } else {
        conn->errorMsg = refusalText(refusal);
        conn->errorName = refusalName(refusal);
    }
}

// ---------------------------------------------------------------------------
// __brokit_ws_connect(url, protocols?) → { id, promise }
// ---------------------------------------------------------------------------
static bronze::Value js_ws_connect(bronze::Value, std::span<const bronze::Value> args)
{
    ArgReader reader(args);
    std::string url = reader.getString(0, "");
    if (url.empty()) return ev::throwTypeError("ws_connect: URL required");

    std::string protocols = reader.getString(1, "");

    if (auto r = checkNetAccess(url); !r.empty()) return throwAccessError(r, kNetDeniedCode);

    auto* conn = new WSConnection();
    conn->id = g_ws_nextId++;
    conn->state = 0; // connecting
    conn->checkedUrl = url;

    conn->easy = curl_easy_init();
    if (!conn->easy) {
        delete conn;
        return ev::throwError("ws_connect: curl_easy_init failed");
    }
    if (accessPolicyActive()) {
        curl_easy_setopt(conn->easy, CURLOPT_PREREQFUNCTION, wsPrereqCallback);
        curl_easy_setopt(conn->easy, CURLOPT_PREREQDATA, conn);
    }

    curl_easy_setopt(conn->easy, CURLOPT_URL, url.c_str());
    curl_easy_setopt(conn->easy, CURLOPT_PROTOCOLS_STR, "http,https,ws,wss");
    curl_easy_setopt(conn->easy, CURLOPT_REDIR_PROTOCOLS_STR, "http,https,ws,wss");
    curl_easy_setopt(conn->easy, CURLOPT_CONNECT_ONLY, 2L); // WebSocket upgrade
    curl_easy_setopt(conn->easy, CURLOPT_WRITEFUNCTION, wsWriteCallback);
    curl_easy_setopt(conn->easy, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(conn->easy, CURLOPT_TIMEOUT, 30L);
    curl_easy_setopt(conn->easy, CURLOPT_USERAGENT, "brokit/0.5");

    if (!protocols.empty()) {
        for (unsigned char c : protocols) {
            if (c == '\r' || c == '\n' || c == '\0') {
                curl_easy_cleanup(conn->easy);
                delete conn;
                return ev::throwTypeError("ws_connect: invalid WebSocket subprotocol");
            }
        }
        // Set WebSocket sub-protocols via headers
        std::string header = "Sec-WebSocket-Protocol: " + protocols;
        conn->headers = curl_slist_append(conn->headers, header.c_str());
        curl_easy_setopt(conn->easy, CURLOPT_HTTPHEADER, conn->headers);
    }

    // Create promise for connection result
    conn->promise.set(ev::createPromise());

    // Add to multi
    if (!g_ws_multi) {
        g_ws_multi = curl_multi_init();
    }
    curl_multi_add_handle(g_ws_multi, conn->easy);
    g_ws_connecting.push_back(conn);
    g_ws_conns[conn->id] = conn;
    const int id = conn->id;
    conn->held = holdGatedAccess(ev::AccessKind::Net, url,
                                 [id](const std::string& refusal) { revokeConnection(id, refusal); });

    // Return { id, promise }
    ObjectBuilder result;
    result.set("id", static_cast<double>(conn->id));
    result.set("promise", conn->promise.get());
    return result.build();
}

static CURLcode ws_send_all(CURL* easy, const void* buffer, size_t buflen, unsigned int flags)
{
    const uint8_t* ptr = static_cast<const uint8_t*>(buffer);
    size_t offset = 0;
    CURLcode rc = CURLE_OK;

    for (int retry = 0; retry < 50; retry++) {
        size_t sent = 0;
        rc = curl_ws_send(easy, ptr + offset, buflen - offset, &sent, 0, flags);
        offset += sent;
        if (rc == CURLE_OK) {
            if (offset >= buflen) return CURLE_OK;
        } else if (rc == CURLE_AGAIN) {
            std::this_thread::sleep_for(std::chrono::milliseconds(2));
        } else {
            return rc;
        }
    }
    return rc;
}

// ---------------------------------------------------------------------------
// __brokit_ws_send(id, data, binary) → bool
// ---------------------------------------------------------------------------
static bronze::Value js_ws_send(bronze::Value, std::span<const bronze::Value> args)
{
    ArgReader reader(args);
    if (args.size() < 2) return ev::fromBool(false);

    int id = reader.getInt(0, 0);
    bool binary = reader.getBool(2, false);

    // Extract payload BEFORE looking up conn so JS getters cannot close/free conn mid-call.
    std::vector<uint8_t> payload;
    if (binary) {
        bronze::Value dataVal = args[1];
        if (!ev::typedArrayInfo(args[1]) && !ev::arrayBufferInfo(args[1]) && ev::isObject(args[1])) {
            bronze::Value u8 = ev::getProperty(args[1], "_u8");
            dataVal = ev::isObject(u8) ? u8 : args[1];
        }
        const uint8_t* blobData = nullptr;
        size_t blobLen = 0;
        if (auto info = ev::typedArrayInfo(dataVal)) {
            if (info.data && info.byteLength) payload.assign(info.data, info.data + info.byteLength);
        } else if (auto info = ev::arrayBufferInfo(dataVal)) {
            if (info.data && info.byteLength) payload.assign(info.data, info.data + info.byteLength);
        } else if (blobBytes(dataVal, &blobData, &blobLen)) {
            if (blobData && blobLen) payload.assign(blobData, blobData + blobLen);
        } else {
            return ev::fromBool(false);
        }
    } else {
        std::string str = ev::toUtf8(args[1]);
        payload.assign(str.begin(), str.end());
    }

    auto it = g_ws_conns.find(id);
    if (it == g_ws_conns.end() || it->second->state != 1) return ev::fromBool(false);
    WSConnection* conn = it->second;

    CURLcode rc = ws_send_all(conn->easy, payload.data(), payload.size(),
                              binary ? CURLWS_BINARY : CURLWS_TEXT);
    return ev::fromBool(rc == CURLE_OK);
}

// ---------------------------------------------------------------------------
// __brokit_ws_close(id, code?, reason?) → bool
// ---------------------------------------------------------------------------
static bronze::Value js_ws_close(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.empty()) return ev::fromBool(false);

    ArgReader reader(args);
    int id = reader.getInt(0, 0);

    auto it = g_ws_conns.find(id);
    if (it == g_ws_conns.end()) return ev::fromBool(false);

    WSConnection* conn = it->second;
    if (conn->state >= 2) return ev::fromBool(false); // already closing/closed

    // If still connecting, abort immediately
    if (conn->state == 0) {
        if (conn->easy && g_ws_multi) {
            curl_multi_remove_handle(g_ws_multi, conn->easy);
            for (auto it2 = g_ws_connecting.begin(); it2 != g_ws_connecting.end(); ++it2) {
                if (*it2 == conn) { g_ws_connecting.erase(it2); break; }
            }
        }
        if (conn->easy) { curl_easy_cleanup(conn->easy); conn->easy = nullptr; }
        conn->state = 3; // closed
        conn->closeCode = 1006;
        conn->promise.reset();
        g_ws_conns.erase(it);
        delete conn;
        return ev::fromBool(true);
    }

    conn->state = 2; // closing

    int code = reader.getInt(1, 1000);
    std::string reason = reader.getString(2, "");

    // Close frame: 2-byte network-order code + reason
    std::vector<uint8_t> payload;
    payload.push_back(static_cast<uint8_t>((code >> 8) & 0xFF));
    payload.push_back(static_cast<uint8_t>(code & 0xFF));
    payload.insert(payload.end(), reason.begin(), reason.end());

    ws_send_all(conn->easy, payload.data(), payload.size(), CURLWS_CLOSE);

    conn->closeCode = code;
    conn->closeReason = reason;

    return ev::fromBool(true);
}

// ---------------------------------------------------------------------------
// __brokit_ws_recv(id) → { type, data, binary, code, reason } | null
// ---------------------------------------------------------------------------
static bronze::Value js_ws_recv(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.empty()) return ev::null();

    ArgReader reader(args);
    int id = reader.getInt(0, 0);

    auto it = g_ws_conns.find(id);
    if (it == g_ws_conns.end()) return ev::null();

    WSConnection* conn = it->second;

    if (!conn->inbox.empty()) {
        auto msg = std::move(conn->inbox.front());
        conn->inbox.erase(conn->inbox.begin());

        ObjectBuilder result;
        result.set("type", "message");
        result.set("binary", msg.binary);

        if (msg.binary) {
            ev::Persistent ab{ev::createArrayBuffer(std::span<const uint8_t>(msg.data.data(), msg.data.size()))};
            bronze::Value u8 = ev::createTypedArrayView(elements::Uint8, ab.get(), 0, static_cast<uint32_t>(msg.data.size()));
            result.set("data", u8);
        } else {
            result.set("data", std::string(reinterpret_cast<const char*>(msg.data.data()), msg.data.size()));
        }
        return result.build();
    }

    // Check if connection has an error
    if (!conn->errorMsg.empty()) {
        ObjectBuilder result;
        result.set("type", "error");
        result.set("data", conn->errorMsg);
        if (!conn->errorName.empty()) {
            result.set("name", conn->errorName);
            result.set("code", kNetDeniedCode);
        }
        conn->errorMsg.clear();
        conn->errorName.clear();
        return result.build();
    }

    // Check if closed
    if (conn->state == 3) {
        ObjectBuilder result;
        result.set("type", "close");
        result.set("code", static_cast<double>(conn->closeCode));
        result.set("reason", conn->closeReason);
        g_ws_conns.erase(it);
        if (conn->easy) {
            if (g_ws_multi) curl_multi_remove_handle(g_ws_multi, conn->easy);
            curl_easy_cleanup(conn->easy);
        }
        delete conn;
        return result.build();
    }

    return ev::null();
}

// ---------------------------------------------------------------------------
// __brokit_ws_state(id) → int (0=connecting, 1=open, 2=closing, 3=closed, -1=gone)
// ---------------------------------------------------------------------------
static bronze::Value js_ws_state(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.empty()) return ev::fromDouble(-1);
    ArgReader reader(args);
    int id = reader.getInt(0, 0);
    auto it = g_ws_conns.find(id);
    if (it == g_ws_conns.end()) return ev::fromDouble(-1);
    return ev::fromDouble(it->second->state);
}

// ---------------------------------------------------------------------------
// Tick: pump connecting handles and poll for incoming frames
// ---------------------------------------------------------------------------
static bronze::Value js_ws_tick(bronze::Value, std::span<const bronze::Value>)
{
    if (!g_ws_multi && g_ws_conns.empty()) return ev::fromDouble(0);

    // Pump curl_multi for connecting handles
    if (g_ws_multi && !g_ws_connecting.empty()) {
        int running = 0;
        curl_multi_perform(g_ws_multi, &running);

        CURLMsg* msg;
        int msgs_in_queue;
        while ((msg = curl_multi_info_read(g_ws_multi, &msgs_in_queue))) {
            if (msg->msg != CURLMSG_DONE) continue;

            CURL* easy = msg->easy_handle;
            WSConnection* conn = nullptr;

            for (auto it2 = g_ws_connecting.begin(); it2 != g_ws_connecting.end(); ++it2) {
                if ((*it2)->easy == easy) {
                    conn = *it2;
                    g_ws_connecting.erase(it2);
                    break;
                }
            }
            if (!conn) continue;

            if (msg->data.result != CURLE_OK)
                curl_multi_remove_handle(g_ws_multi, easy);

            if (msg->data.result == CURLE_OK) {
                conn->state = 1; // open
                conn->connected = true;
                if (conn->promise.valid()) {
                    ev::resolvePromise(conn->promise.get(), ev::fromBool(true));
                    conn->promise.reset();
                }
            } else {
                conn->state = 3; // closed (failed)
                const bool refused = !conn->refusal.empty();
                conn->errorMsg = refused ? conn->refusal : curl_easy_strerror(msg->data.result);
                if (conn->promise.valid()) {
                    ev::Persistent err{refused ? newAccessError(conn->errorMsg, kNetDeniedCode)
                                               : newError("Error", conn->errorMsg)};
                    ev::rejectPromise(conn->promise.get(), err.get());
                    conn->promise.reset();
                }
            }
        }
    }

    // Call JS drain to deliver connection results from promise resolution
    {
        bronze::Value drainFn = ev::getGlobal("__brokit_ws_drain_all");
        if (ev::isFunction(drainFn)) {
            ev::call(drainFn, ev::undefined(), {});
        }
    }

    // Poll open connections for incoming frames
    for (auto& [id, conn] : g_ws_conns) {
        if (conn->state != 1 && conn->state != 2) continue;
        if (!conn->easy) continue;

        char buf[4096];
        for (int polls = 0; polls < 10; polls++) {
            size_t nread = 0;
            const struct curl_ws_frame* meta = nullptr;
            CURLcode rc = curl_ws_recv(conn->easy, buf, sizeof(buf), &nread, &meta);

            if (rc == CURLE_AGAIN) break;
            if (rc != CURLE_OK) {
                if (conn->state != 3) {
                    conn->state = 3;
                    if (conn->closeCode == 0) conn->closeCode = 1006;
                    if (conn->errorMsg.empty())
                        conn->errorMsg = std::string("curl_ws_recv: ") +
                                         curl_easy_strerror(rc);
                }
                break;
            }

            if (!meta) break;

            if (meta->flags & CURLWS_CLOSE) {
                if (nread >= 2) {
                    conn->closeCode = (static_cast<uint8_t>(buf[0]) << 8) |
                                       static_cast<uint8_t>(buf[1]);
                    if (nread > 2) {
                        conn->closeReason.assign(buf + 2, nread - 2);
                    }
                } else {
                    conn->closeCode = 1005;
                }
                conn->state = 3;
                break;
            }

            if (meta->flags & CURLWS_PING) {
                ws_send_all(conn->easy, buf, nread, CURLWS_PONG);
                continue;
            }

            if ((meta->flags & CURLWS_TEXT) || (meta->flags & CURLWS_BINARY)) {
                bool binary = (meta->flags & CURLWS_BINARY) != 0;

                conn->partialData.insert(conn->partialData.end(), buf, buf + nread);
                conn->partialBinary = binary;

                if (meta->bytesleft == 0) {
                    WSConnection::Message msg;
                    msg.data = std::move(conn->partialData);
                    msg.binary = conn->partialBinary;
                    conn->inbox.push_back(std::move(msg));
                    conn->partialData.clear();
                }
            } else if (meta->flags & CURLWS_CONT) {
                conn->partialData.insert(conn->partialData.end(), buf, buf + nread);
                if (meta->bytesleft == 0) {
                    WSConnection::Message msg;
                    msg.data = std::move(conn->partialData);
                    msg.binary = conn->partialBinary;
                    conn->inbox.push_back(std::move(msg));
                    conn->partialData.clear();
                }
            }
        }
    }

    // Drain events to JS instances after frame polling
    {
        bronze::Value drainFn = ev::getGlobal("__brokit_ws_drain_all");
        if (ev::isFunction(drainFn)) {
            ev::call(drainFn, ev::undefined(), {});
        }
    }

    // Reap orphaned closed connections
    for (auto it = g_ws_conns.begin(); it != g_ws_conns.end();) {
        WSConnection* conn = it->second;
        if (conn->state == 3 && conn->inbox.empty() && ++conn->closedSweeps > 1) {
            if (conn->easy) {
                if (g_ws_multi) curl_multi_remove_handle(g_ws_multi, conn->easy);
                curl_easy_cleanup(conn->easy);
            }
            delete conn;
            it = g_ws_conns.erase(it);
        } else {
            ++it;
        }
    }

    return ev::fromDouble(0);
}

// ---------------------------------------------------------------------------
// __brokit_ws_has_pending() → bool
// ---------------------------------------------------------------------------
static bronze::Value js_ws_has_pending(bronze::Value, std::span<const bronze::Value>)
{
    if (!g_ws_connecting.empty()) return ev::fromBool(true);
    for (auto& [id, conn] : g_ws_conns) {
        if (conn->state == 1 || conn->state == 2) return ev::fromBool(true);
        if (!conn->inbox.empty()) return ev::fromBool(true);
        if (conn->state == 3) return ev::fromBool(true);
    }
    return ev::fromBool(false);
}

// ---------------------------------------------------------------------------
// Install
// ---------------------------------------------------------------------------
void installWebSocket()
{
    ev::registerFunction("__brokit_ws_connect", js_ws_connect);
    ev::registerFunction("__brokit_ws_send", js_ws_send);
    ev::registerFunction("__brokit_ws_close", js_ws_close);
    ev::registerFunction("__brokit_ws_recv", js_ws_recv);
    ev::registerFunction("__brokit_ws_state", js_ws_state);
    ev::registerFunction("__brokit_ws_tick", js_ws_tick);
    ev::registerFunction("__brokit_ws_has_pending", js_ws_has_pending);
}

void uninstallWebSocket()
{
    for (auto& [id, conn] : g_ws_conns) {
        if (!conn) continue;
        if (conn->easy) {
            if (g_ws_multi) curl_multi_remove_handle(g_ws_multi, conn->easy);
            curl_easy_cleanup(conn->easy);
            conn->easy = nullptr;
        }
        conn->promise.reset();
        delete conn;
    }
    g_ws_connecting.clear();
    g_ws_conns.clear();
    if (g_ws_multi) {
        curl_multi_cleanup(g_ws_multi);
        g_ws_multi = nullptr;
    }
}

} // namespace brokit::api
