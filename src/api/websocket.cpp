#include "api/net_internal.h"
#include "api/websocket_frames.h"

#include <algorithm>
#include <cstring>
#include <string>
#include <vector>
#include <unordered_map>
#include <span>
#include <array>
#include <deque>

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

    // The framing is ours: curl's refuses the frames of an extension, so it
    // does the handshake and then carries bytes.
    WebSocketFrames frames;
    std::string extensions, protocol;   // what the server agreed to

    // Frames not yet taken by the socket, in the order they were sent. The
    // first may be partly gone.
    struct Outgoing {
        std::vector<uint8_t> data;
        size_t sent = 0;
        size_t content = 0;   // the size of the message in it; 0 for a control frame
    };
    std::deque<Outgoing> outbox;
    // Bytes of messages the socket took from send() since the last tick:
    // bufferedAmount goes down between turns of the event loop, not within one.
    size_t takenThisTurn = 0;
    // Bytes of messages that went with a failed connection, unsent:
    // bufferedAmount does not go back to zero as a socket closes.
    size_t lost = 0;
    // The last tick stopped reading at its budget, with more to be had.
    bool moreToRead = false;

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
    }
    conn->headers = curl_slist_append(
        conn->headers, (std::string("Sec-WebSocket-Extensions: ") + WebSocketFrames::kOffer).c_str());
    curl_easy_setopt(conn->easy, CURLOPT_HTTPHEADER, conn->headers);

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

// The bytes of messages the socket has not taken.
static size_t ws_waiting(const WSConnection* conn)
{
    size_t bytes = 0;
    for (const auto& out : conn->outbox)
        bytes += out.sent ? (std::min)(out.content, out.data.size() - out.sent) : out.content;
    return bytes;
}

// Hand the socket as much of the outbox as it takes now; the tick sends the
// rest as it drains. False when the connection has failed, which closes it.
static bool ws_flush(WSConnection* conn)
{
    while (!conn->outbox.empty()) {
        WSConnection::Outgoing& out = conn->outbox.front();
        size_t sent = 0;
        const CURLcode rc = curl_easy_send(conn->easy, out.data.data() + out.sent,
                                           out.data.size() - out.sent, &sent);
        out.sent += sent;
        if (rc == CURLE_AGAIN) return true;
        if (rc != CURLE_OK) {
            conn->lost += ws_waiting(conn);
            conn->outbox.clear();
            if (conn->state != 3) {
                conn->state = 3;
                if (conn->closeCode == 0) conn->closeCode = 1006;
                if (conn->errorMsg.empty())
                    conn->errorMsg = std::string("WebSocket send: ") + curl_easy_strerror(rc);
            }
            return false;
        }
        if (out.sent < out.data.size()) {
            if (sent == 0) return true;
            continue;
        }
        conn->outbox.pop_front();
    }
    return true;
}

static bool ws_send(WSConnection* conn, std::span<const uint8_t> data, WebSocketFrames::Opcode opcode)
{
    const bool message = opcode == WebSocketFrames::kText || opcode == WebSocketFrames::kBinary;
    conn->outbox.push_back({conn->frames.frame(opcode, data), 0, message ? data.size() : 0});
    return ws_flush(conn);
}

// The payload of a close frame.
static std::vector<uint8_t> closePayload(int code, std::string_view reason)
{
    // (A control frame holds 125 bytes; the cut is not within a character.)
    if (reason.size() > 123) {
        size_t n = 123;
        while (n && (static_cast<uint8_t>(reason[n]) & 0xC0) == 0x80) --n;
        reason = reason.substr(0, n);
    }
    std::vector<uint8_t> payload{static_cast<uint8_t>((code >> 8) & 0xFF), static_cast<uint8_t>(code & 0xFF)};
    payload.insert(payload.end(), reason.begin(), reason.end());
    return payload;
}

// The value of a header of the server's answer to the handshake.
static std::string answerHeader(CURL* easy, const char* name)
{
    struct curl_header* h = nullptr;
    if (curl_easy_header(easy, name, 0, CURLH_HEADER | CURLH_1XX, -1, &h) != CURLHE_OK || !h) return {};
    return h->value;
}

// What the server sent, taken apart. False once the connection is over.
static bool ws_receive(WSConnection* conn, std::span<const uint8_t> bytes)
{
    std::vector<WebSocketFrames::Received> frames;
    int code = 0;
    std::string why;
    const bool good = conn->frames.feed(bytes, frames, code, why);
    for (WebSocketFrames::Received& f : frames) {
        switch (f.opcode) {
        case WebSocketFrames::kClose:
            // An answer to ours, or one to answer.
            if (conn->state == 1 &&
                !ws_send(conn, std::span<const uint8_t>(f.data).first(std::min<size_t>(f.data.size(), 2)), WebSocketFrames::kClose)) {
                conn->errorMsg.clear();   // (the server did not wait for it: closed all the same)
            }
            if (f.data.size() >= 2) {
                conn->closeCode = (f.data[0] << 8) | f.data[1];
                if (f.data.size() > 2) conn->closeReason.assign(f.data.begin() + 2, f.data.end());
            } else {
                conn->closeCode = 1005;
            }
            conn->state = 3;
            return false;
        case WebSocketFrames::kPing:
            if (conn->state == 1 && !ws_send(conn, f.data, WebSocketFrames::kPong)) return false;
            break;
        case WebSocketFrames::kPong:
            break;
        default:
            conn->inbox.push_back({std::move(f.data), f.opcode == WebSocketFrames::kBinary});
        }
    }
    if (good) return true;
    if (conn->state == 1) ws_send(conn, closePayload(code, why), WebSocketFrames::kClose);
    conn->state = 3;
    conn->closeCode = 1006;
    if (conn->errorMsg.empty()) conn->errorMsg = "WebSocket: " + why;
    return false;
}

bool addWebSocketFds(const std::function<void(socket_t, bool)>& add)
{
    // A handshake has no one socket of ours to wait on (a name being looked
    // up has none at all), and a read that stopped at its budget is ready now.
    bool ready = !g_ws_connecting.empty();
    for (auto& [id, conn] : g_ws_conns) {
        if (!conn->inbox.empty() || conn->moreToRead) ready = true;
        if ((conn->state != 1 && conn->state != 2) || !conn->easy) continue;
        curl_socket_t fd = CURL_SOCKET_BAD;
        if (curl_easy_getinfo(conn->easy, CURLINFO_ACTIVESOCKET, &fd) != CURLE_OK ||
            fd == CURL_SOCKET_BAD) continue;
        add(fd, !conn->outbox.empty());
    }
    return ready;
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
    const size_t queued = ws_waiting(conn) + payload.size();
    const bool sent = ws_send(conn, payload, binary ? WebSocketFrames::kBinary : WebSocketFrames::kText);
    const size_t waiting = ws_waiting(conn);
    // (Of a send that failed, what was left is in `lost`.)
    if (sent && queued > waiting) conn->takenThisTurn += queued - waiting;
    return ev::fromBool(sent);
}

// ---------------------------------------------------------------------------
// __brokit_ws_buffered(id) → bytes of data given to send() that the socket had
// not taken when this turn of the event loop began (the last tick)
// ---------------------------------------------------------------------------
static bronze::Value js_ws_buffered(bronze::Value, std::span<const bronze::Value> args)
{
    ArgReader reader(args);
    auto it = g_ws_conns.find(args.empty() ? -1 : reader.getInt(0, -1));
    if (it == g_ws_conns.end()) return ev::fromDouble(0);
    const WSConnection* conn = it->second;
    return ev::fromDouble(static_cast<double>(ws_waiting(conn) + conn->takenThisTurn + conn->lost));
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

    conn->closeCode = code;
    conn->closeReason = reason;

    // (Behind whatever is still to go: a close does not cut off what was sent.)
    ws_send(conn, closePayload(code, reason), WebSocketFrames::kClose);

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
        result.set("unsent", static_cast<double>(ws_waiting(conn) + conn->lost));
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
    for (auto& [id, conn] : g_ws_conns) conn->takenThisTurn = 0;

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

            std::string why;
            if (msg->data.result == CURLE_OK) {
                conn->extensions = answerHeader(easy, "Sec-WebSocket-Extensions");
                conn->protocol = answerHeader(easy, "Sec-WebSocket-Protocol");
            }
            if (msg->data.result == CURLE_OK && conn->frames.accept(conn->extensions, why)) {
                conn->state = 1; // open
                conn->connected = true;
                if (conn->promise.valid()) {
                    ObjectBuilder agreed;
                    agreed.set("extensions", conn->extensions);
                    agreed.set("protocol", conn->protocol);
                    ev::resolvePromise(conn->promise.get(), agreed.get());
                    conn->promise.reset();
                }
            } else {
                conn->state = 3; // closed (failed)
                const bool refused = !conn->refusal.empty();
                conn->errorMsg = refused ? conn->refusal : !why.empty() ? why : curl_easy_strerror(msg->data.result);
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

        if (!ws_flush(conn)) continue;

        // A tick reads what has come, to a budget that leaves the page its
        // frame: a large message takes a few ticks, not a few hundred.
        static thread_local std::vector<char> room(64 * 1024);
        constexpr size_t kBudget = 8 * 1024 * 1024;
        char* const buf = room.data();
        conn->moreToRead = false;
        for (size_t taken = 0;;) {
            if (taken >= kBudget) { conn->moreToRead = true; break; }
            size_t nread = 0;
            const CURLcode rc = curl_easy_recv(conn->easy, buf, room.size(), &nread);
            if (rc == CURLE_AGAIN) break;
            if (rc != CURLE_OK || nread == 0) {   // (nothing: the server is gone, without a close)
                conn->state = 3;
                if (conn->closeCode == 0) conn->closeCode = 1006;
                if (conn->errorMsg.empty())
                    conn->errorMsg = std::string("WebSocket receive: ") +
                                     curl_easy_strerror(rc != CURLE_OK ? rc : CURLE_GOT_NOTHING);
                break;
            }
            taken += nread;
            if (!ws_receive(conn, {reinterpret_cast<const uint8_t*>(buf), nread})) break;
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
    ev::registerFunction("__brokit_ws_buffered", js_ws_buffered);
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
