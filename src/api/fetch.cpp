#include "api/api.h"
#include "api/access_policy.h"
#include "api/arg_reader.h"
#include "api/fetch_internal.h"
#include "api/fs_async.h"
#include "api/object_builder.h"
#include "compress/stream.h"
#include "embed/embed_unread_options.h"

#include <algorithm>
#include <atomic>
#include <chrono>
#include <filesystem>
#include <string>
#include <vector>
#include <memory>
#include <unordered_map>
#include <span>
#include <array>

#include <curl/curl.h>

extern "C" void bronze_fetch_helpers_main();

namespace brokit::api {

// ---------------------------------------------------------------------------
// Per-request state
// ---------------------------------------------------------------------------
struct FetchRequest {
    CURL* easy = nullptr;

    PersistentSlot promise;

    std::vector<std::string> headers;
    long statusCode = 0;
    std::string statusText;
    std::string url;

    std::vector<uint8_t> requestBody;
    struct curl_slist* requestHeaders = nullptr;
    std::string mode = "cors";
    std::string credentials = "same-origin";
    std::string cache = "default";
    std::string redirect = "follow";
    std::string referrer;

    int streamId = 0;
    bool headersResolved = false;
    bool bodyComplete = false;
    bool hasReceivedData = false;
    std::vector<std::vector<uint8_t>> chunks;
    PersistentSlot waitCallback;

    // The last response's Content-Encoding, taken off as the body comes;
    // `decoder` is null for a body that is as it was sent.
    std::string contentEncoding;
    std::unique_ptr<compress::Stream> decoder;
    bool decoded = false;         // the encoded body is over
    uint64_t bodyBytes = 0;       // of the body as the page gets it
    std::string decodeError;

    // A file:, data: or blob: response, already built, waiting for the next
    // tick to settle the promise. Held here rather than resolved in fetch()
    // itself so an abort that lands between the call and the tick still wins.
    PersistentSlot localResponse;
    std::shared_ptr<PoolRead> localFile;   // the file it is made of, while that is read
    std::string localPath;

    // The access policy's word on the redirects curl follows: the last URL it
    // allowed (so a request is asked of once), and the refusal that stopped
    // one, for the rejection.
    std::string checkedUrl;
    std::string refusal;

    // Held under the access gate while the transfer runs (access_policy.h);
    // a grant taken back ends it, and revokedBy is what the body's reader
    // then errors with.
    uint64_t held = 0;
    std::string revokedBy;

    std::chrono::steady_clock::time_point started = std::chrono::steady_clock::now();

    ~FetchRequest() {
        releaseHeldAccess(held);
        if (easy) {
            curl_easy_cleanup(easy);
            easy = nullptr;
        }
        if (requestHeaders) curl_slist_free_all(requestHeaders);
    }
};

// ---------------------------------------------------------------------------
// Per-thread state
// ---------------------------------------------------------------------------
namespace {

struct FetchState {
    CURLM* multi = nullptr;
    std::unordered_map<int, std::unique_ptr<FetchRequest>> streams;
    std::vector<FetchRequest*> pending; // non-owning view into streams
    std::vector<int> localPending;      // stream ids with a localResponse to settle
    int nextStreamId = 1;
};

static thread_local FetchState g_fetchState;

// addFetchUrlMount's origins and the directories they serve. An origin is
// matched whole, up to the "/" after it.
static thread_local std::vector<std::pair<std::string, std::string>> g_urlMounts;

// The file a mounted URL names, or "" for a URL of no mounted origin.
static std::string urlMountPath(const std::string& url) {
    for (const auto& [origin, dir] : g_urlMounts) {
        if (url.size() > origin.size() && url.compare(0, origin.size(), origin) == 0 && url[origin.size()] == '/') {
            // fileUrlToPath percent-decodes and drops the query and fragment.
            std::string path = fileUrlToPath("file:" + url.substr(origin.size()));
            return dir + path;
        }
    }
    return {};
}

std::atomic<void (*)(const FetchTiming&)> g_fetchObserver{nullptr};

// Tells the observer of a request that is over. `easy` is its transfer, or
// null for a local one.
void reportFetch(const FetchRequest& req, CURL* easy) {
    const auto observer = g_fetchObserver.load(std::memory_order_acquire);
    if (!observer) return;
    FetchTiming t;
    t.url = req.url;
    t.totalMs = std::chrono::duration<double, std::milli>(std::chrono::steady_clock::now() - req.started).count();
    t.status = easy ? static_cast<int>(req.statusCode) : 200;
    if (easy) {
        auto ms = [easy](CURLINFO what) {
            curl_off_t us = 0;
            curl_easy_getinfo(easy, what, &us);
            return static_cast<double>(us) / 1000.0;
        };
        t.lookupMs = ms(CURLINFO_NAMELOOKUP_TIME_T);
        t.connectMs = ms(CURLINFO_CONNECT_TIME_T);
        t.tlsMs = ms(CURLINFO_APPCONNECT_TIME_T);
        t.requestMs = ms(CURLINFO_PRETRANSFER_TIME_T);
        t.responseMs = ms(CURLINFO_STARTTRANSFER_TIME_T);
        curl_off_t down = 0;
        long headers = 0, version = 0;
        curl_easy_getinfo(easy, CURLINFO_SIZE_DOWNLOAD_T, &down);
        curl_easy_getinfo(easy, CURLINFO_HEADER_SIZE, &headers);
        curl_easy_getinfo(easy, CURLINFO_HTTP_VERSION, &version);
        t.transferred = static_cast<double>(down) + static_cast<double>(headers);
        t.decoded = static_cast<double>(req.bodyBytes);
        t.protocol = version == CURL_HTTP_VERSION_2_0   ? "h2"
                     : version == CURL_HTTP_VERSION_1_1 ? "http/1.1"
                     : version == CURL_HTTP_VERSION_1_0 ? "http/1.0"
                     : version == CURL_HTTP_VERSION_3   ? "h3"
                                                        : "";
    }
    observer(t);
}

void removePending(FetchState& s, FetchRequest* req) {
    for (auto it = s.pending.begin(); it != s.pending.end(); ++it) {
        if (*it == req) { s.pending.erase(it); return; }
    }
}

void removeLocalPending(FetchState& s, int streamId) {
    for (auto it = s.localPending.begin(); it != s.localPending.end(); ++it) {
        if (*it == streamId) { s.localPending.erase(it); return; }
    }
}

} // namespace

// Response construction — the fetch_helpers.js bridge, headers and the
// file:, data: and blob: responses — lives in fetch_response.cpp.

// fetch() asks the policy for the URL it was given; this asks it for each
// redirect curl follows, so an allowed URL cannot hand the request on to one
// that is not. curl calls it before it sends a request (once connected), on
// the JS thread that runs __brokit_fetch_tick.
static int prereqCallback(void* clientp, char*, char*, int, int)
{
    auto* req = static_cast<FetchRequest*>(clientp);
    char* url = nullptr;
    curl_easy_getinfo(req->easy, CURLINFO_EFFECTIVE_URL, &url);
    if (!url || req->checkedUrl == url) return CURL_PREREQFUNC_OK;
    std::string refusal = checkNetAccess(url);
    if (!refusal.empty()) {
        req->refusal = std::move(refusal);
        return CURL_PREREQFUNC_ABORT;
    }
    req->checkedUrl = url;
    return CURL_PREREQFUNC_OK;
}

// ---------------------------------------------------------------------------
// curl callbacks and HTTP responses
// ---------------------------------------------------------------------------

// Hands the page what `in` decodes to. False, with decodeError set, for a body
// that is damaged or too large.
static bool decodeBody(FetchRequest& req, std::span<const uint8_t> in, compress::Op op)
{
    constexpr uint64_t kMostDecoded = uint64_t{1} << 30;
    if (req.decoded) return true;   // (what follows the encoded body is not part of it)
    std::vector<uint8_t> out;
    std::string error;
    const compress::Status s =
        compress::pump(*req.decoder, in, op, out, static_cast<size_t>(kMostDecoded - req.bodyBytes), &error);
    if (s == compress::Status::Error) {
        req.decodeError = "fetch: the response's Content-Encoding (" + req.contentEncoding + ") cannot be decoded: " + error;
        return false;
    }
    req.decoded = s == compress::Status::End;
    req.bodyBytes += out.size();
    if (!out.empty()) req.chunks.push_back(std::move(out));
    return true;
}

static size_t writeCallback(char* ptr, size_t size, size_t nmemb, void* userdata)
{
    auto* req = static_cast<FetchRequest*>(userdata);
    size_t bytes = size * nmemb;
    if (!bytes) return 0;
    if (!req->hasReceivedData) req->decoder = compress::makeContentDecoder(req->contentEncoding);
    req->hasReceivedData = true;
    if (req->decoder) {
        const std::span<const uint8_t> in(reinterpret_cast<const uint8_t*>(ptr), bytes);
        return decodeBody(*req, in, compress::Op::Process) ? bytes : CURL_WRITEFUNC_ERROR;
    }
    req->chunks.emplace_back(ptr, ptr + bytes);
    req->bodyBytes += bytes;
    return bytes;
}

static size_t headerCallback(char* buffer, size_t size, size_t nitems, void* userdata)
{
    auto* req = static_cast<FetchRequest*>(userdata);
    size_t bytes = size * nitems;
    std::string line(buffer, bytes);
    while (!line.empty() && (line.back() == '\r' || line.back() == '\n'))
        line.pop_back();
    if (!line.empty()) {
        if (line.find("HTTP/") == 0) {
            // (Those of a redirect are not the answer's.)
            req->headers.clear();
            req->statusText.clear();
            req->contentEncoding.clear();
            auto spacePos = line.find(' ');
            if (spacePos != std::string::npos) {
                auto secondSpace = line.find(' ', spacePos + 1);
                if (secondSpace != std::string::npos) {
                    req->statusText = line.substr(secondSpace + 1);
                }
            }
        } else {
            if (const size_t colon = line.find(':');
                colon != std::string::npos && curl_strequal(line.substr(0, colon).c_str(), "content-encoding")) {
                if (!req->contentEncoding.empty()) req->contentEncoding += ',';
                req->contentEncoding += line.substr(colon + 1);
            }
            req->headers.push_back(line);
        }
    }
    return bytes;
}

// Build a Response object for a streaming response
static bronze::Value buildStreamingResponse(FetchRequest* req)
{
    return buildResponse(static_cast<int>(req->statusCode), req->statusText, req->url, req->headers, std::nullopt,
                         req->streamId);
}

// Build a Response for one that is over and had no body
static bronze::Value buildCompleteResponse(FetchRequest* req)
{
    return buildResponse(static_cast<int>(req->statusCode), req->statusText, req->url, req->headers,
                         std::span<const uint8_t>());
}

// ---------------------------------------------------------------------------
// Stream natives
// ---------------------------------------------------------------------------

// __brokit_fetch_stream_read(streamId) → {value: Uint8Array, done: false} | {done: true} | null
static bronze::Value js_fetch_stream_read(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.empty()) return ev::null();
    ArgReader reader(args);
    int streamId = reader.getInt(0, 0);

    auto& s = g_fetchState;
    auto it = s.streams.find(streamId);
    if (it == s.streams.end() || !it->second) {
        ObjectBuilder obj;
        obj.set("done", true);
        obj.set("value", ev::undefined());
        return obj.build();
    }

    FetchRequest* req = it->second.get();

    if (!req->chunks.empty()) {
        auto chunk = std::move(req->chunks.front());
        req->chunks.erase(req->chunks.begin());

        ObjectBuilder obj;
        obj.set("done", false);
        ev::Persistent ab{ev::createArrayBuffer(std::span<const uint8_t>(chunk.data(), chunk.size()))};
        bronze::Value u8 = ev::createTypedArrayView(elements::Uint8, ab.get(), 0, static_cast<uint32_t>(chunk.size()));
        obj.set("value", u8);
        return obj.build();
    }

    if (req->bodyComplete) {
        ObjectBuilder obj;
        obj.set("done", true);
        obj.set("value", ev::undefined());
        if (!req->revokedBy.empty()) obj.set("error", newAccessError(req->revokedBy, kNetDeniedCode));
        else if (!req->decodeError.empty()) obj.set("error", newError("TypeError", req->decodeError));
        if (req->headersResolved && !req->easy) {
            s.streams.erase(it);
        }
        return obj.build();
    }

    return ev::null();
}

// __brokit_fetch_stream_wait(streamId, callback)
static bronze::Value js_fetch_stream_wait(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.size() < 2) return ev::undefined();
    ArgReader reader(args);
    int streamId = reader.getInt(0, 0);
    bronze::Value cb = reader.get(1);

    auto& s = g_fetchState;
    auto it = s.streams.find(streamId);
    if (it == s.streams.end()) return ev::undefined();

    FetchRequest* req = it->second.get();
    req->waitCallback.set(cb);
    return ev::undefined();
}

// ---------------------------------------------------------------------------
// AbortSignal support
// ---------------------------------------------------------------------------
static bronze::Value makeAbortError()
{
    ev::Persistent err{newError("Error", "The operation was aborted.")};
    ev::Persistent name{ev::fromUtf8("AbortError")};
    err.set(ev::setProperty(err.get(), "name", name.get()));
    return err.get();
}

static bool signalIsAborted(bronze::Value signal)
{
    bronze::Value abortedVal = ev::getProperty(signal, "aborted");
    return ev::isBool(abortedVal) && ev::toBool(abortedVal);
}

// Abort the request: by its signal (an AbortError), or because the host took
// back the grant it was made under (`refusal`: the access error, which a body
// already being read errors with too).
static void abortRequest(int streamId, const std::string& refusal = {})
{
    auto& s = g_fetchState;
    auto it = s.streams.find(streamId);
    if (it == s.streams.end() || !it->second) return;
    FetchRequest* req = it->second.get();
    if (!refusal.empty()) {
        if (!req->easy) return;  // finished: nothing is held
        req->held = 0;
        req->revokedBy = refusal;
    }
    releaseHeldAccess(req->held);

    if (req->easy) {
        removePending(s, req);
        if (s.multi) curl_multi_remove_handle(s.multi, req->easy);
        curl_easy_cleanup(req->easy);
        req->easy = nullptr;
    }
    removeLocalPending(s, streamId);
    req->localResponse.reset();
    req->bodyComplete = true;
    req->chunks.clear();

    const bool hadPromise = !req->headersResolved;
    if (hadPromise) {
        if (req->promise.valid()) {
            ev::Persistent err{refusal.empty() ? makeAbortError() : newAccessError(refusal, kNetDeniedCode)};
            ev::rejectPromise(req->promise.get(), err.get());
            req->promise.reset();
        }
        req->headersResolved = true;
    }
    if (req->waitCallback.valid()) {
        PersistentSlot cb = std::move(req->waitCallback);
        req->waitCallback.reset();
        ev::call(cb.get(), ev::undefined(), {});
    }
    if (hadPromise) s.streams.erase(it);
}

// Subscribe `abortRequest(streamId)` to the signal's abort event.
static void attachAbortListener(bronze::Value signal, int streamId)
{
    if (!ev::isObject(signal)) return;
    ev::Persistent signalRoot(signal);
    ev::Persistent handler(ev::makeFunction([streamId](bronze::Value, std::span<const bronze::Value>) -> bronze::Value {
        abortRequest(streamId);
        return ev::undefined();
    }, 0, "abortHandler"));

    ev::Persistent addFn{ev::getProperty(signalRoot.get(), "addEventListener")};
    if (ev::isFunction(addFn.get())) {
        std::array<bronze::Value, 2> lArgs = { ev::fromUtf8("abort"), handler.get() };
        ev::call(addFn.get(), signalRoot.get(), lArgs);
    }
}

// Park a local response, built already or of a file still being read (`file`,
// at `path`), until a tick settles the promise, unless an abort got there first.
static bronze::Value queueLocalResponse(FetchState& s, const std::string& url,
                                        bronze::Value response, bronze::Value signal,
                                        std::shared_ptr<PoolRead> file = nullptr, std::string path = {})
{
    ev::Persistent responseRoot(response);
    ev::Persistent signalRoot(signal);

    auto req = std::make_unique<FetchRequest>();
    req->url = url;
    req->streamId = s.nextStreamId++;
    req->bodyComplete = true;
    req->localResponse.set(responseRoot.get());
    req->localFile = std::move(file);
    req->localPath = std::move(path);
    req->promise.set(ev::createPromise());

    int streamId = req->streamId;
    FetchRequest* raw = req.get();
    s.streams.emplace(streamId, std::move(req));
    s.localPending.push_back(streamId);

    attachAbortListener(signalRoot.get(), streamId);
    return raw->promise.get();
}

// Settle every parked local response whose bytes are there. Runs none of the
// page's JS (settling only queues reaction jobs), so the id list can be walked
// without re-entrancy concerns.
static int settleLocalResponses(FetchState& s)
{
    if (s.localPending.empty()) return 0;
    std::vector<int> ids;
    ids.swap(s.localPending);

    int completed = 0;
    for (int id : ids) {
        auto it = s.streams.find(id);
        if (it == s.streams.end() || !it->second) continue;
        FetchRequest* req = it->second.get();
        if (const PoolRead* file = req->localFile.get()) {
            if (!file->done.load(std::memory_order_acquire)) {
                s.localPending.push_back(id);
                continue;
            }
            req->localResponse.set(buildFileResponse(
                req->url, req->localPath,
                file->found ? std::optional<std::span<const uint8_t>>(file->bytes) : std::nullopt));
        }
        if (req->promise.valid()) {
            ev::resolvePromise(req->promise.get(), req->localResponse.get());
            req->promise.reset();
        }
        req->localResponse.reset();
        req->headersResolved = true;
        if (!isDataUrl(req->url) && !isBlobUrl(req->url)) reportFetch(*req, nullptr);
        s.streams.erase(it);
        completed++;
    }
    return completed;
}

// ---------------------------------------------------------------------------
// Tick: pump curl_multi, resolve streaming responses, notify waiting readers
// ---------------------------------------------------------------------------
static bronze::Value js_fetch_tick(bronze::Value, std::span<const bronze::Value>)
{
    auto& s = g_fetchState;
    int completed = settleLocalResponses(s);
    if (!s.multi || s.pending.empty()) return ev::fromDouble(completed);

    curl_multi_poll(s.multi, nullptr, 0, 50, nullptr);

    int running = 0;
    curl_multi_perform(s.multi, &running);

    // Phase 1: resolve streaming responses that have received data.
    // Snapshot stream IDs before invoking JS callbacks so reentrant abort/fetch cannot invalidate iterators.
    std::vector<int> pendingIds;
    pendingIds.reserve(s.pending.size());
    for (FetchRequest* req : s.pending) pendingIds.push_back(req->streamId);
    for (int id : pendingIds) {
        auto it = s.streams.find(id);
        if (it == s.streams.end()) continue;
        FetchRequest* req = it->second.get();
        if (req && req->easy && !req->headersResolved && req->hasReceivedData) {
            curl_easy_getinfo(req->easy, CURLINFO_RESPONSE_CODE, &req->statusCode);
            char* effectiveUrl = nullptr;
            curl_easy_getinfo(req->easy, CURLINFO_EFFECTIVE_URL, &effectiveUrl);
            if (effectiveUrl) req->url = effectiveUrl;

            req->headersResolved = true;
            PersistentSlot p = std::move(req->promise);
            req->promise.reset();
            ev::Persistent response{buildStreamingResponse(req)};
            if (p.valid()) {
                ev::resolvePromise(p.get(), response.get());
            }
        }
    }

    // Phase 2: notify waiting stream readers (snapshot IDs first).
    std::vector<int> streamIds;
    streamIds.reserve(s.streams.size());
    for (const auto& [id, reqOwn] : s.streams) streamIds.push_back(id);
    for (int id : streamIds) {
        auto it = s.streams.find(id);
        if (it == s.streams.end()) continue;
        FetchRequest* req = it->second.get();
        if (!req) continue;
        if ((!req->chunks.empty() || req->bodyComplete) && req->waitCallback.valid()) {
            PersistentSlot cb = std::move(req->waitCallback);
            req->waitCallback.reset();
            ev::call(cb.get(), ev::undefined(), {});
        }
    }

    // Phase 3: handle completed requests.
    CURLMsg* msg;
    int msgs_in_queue;
    while ((msg = curl_multi_info_read(s.multi, &msgs_in_queue))) {
        if (msg->msg != CURLMSG_DONE) continue;

        CURL* easy = msg->easy_handle;
        FetchRequest* req = nullptr;
        for (FetchRequest* p : s.pending) {
            if (p->easy == easy) { req = p; break; }
        }
        if (!req) continue;
        removePending(s, req);

        curl_multi_remove_handle(s.multi, easy);
        req->bodyComplete = true;

        const bool wasStreaming = req->headersResolved;
        const CURLcode result = msg->data.result;
        if (req->decoder && req->decodeError.empty()) decodeBody(*req, {}, compress::Op::Finish);
        if (!wasStreaming && result == CURLE_OK) {
            curl_easy_getinfo(easy, CURLINFO_RESPONSE_CODE, &req->statusCode);
            char* effectiveUrl = nullptr;
            curl_easy_getinfo(easy, CURLINFO_EFFECTIVE_URL, &effectiveUrl);
            if (effectiveUrl) req->url = effectiveUrl;
        }

        reportFetch(*req, easy);

        // Clean up native resources and detach callbacks BEFORE invoking JS,
        // because promise resolution or stream callbacks may re-enter or abort.
        curl_easy_cleanup(easy);
        req->easy = nullptr;
        releaseHeldAccess(req->held);
        req->headersResolved = true;

        PersistentSlot promise = std::move(req->promise);
        req->promise.reset();
        PersistentSlot waitCb = std::move(req->waitCallback);
        req->waitCallback.reset();

        const int streamId = req->streamId;
        bool shouldResolve = false;
        ev::Persistent settledVal;
        if (!wasStreaming && promise.valid()) {
            if (result == CURLE_OK) {
                settledVal.set(buildCompleteResponse(req));
                shouldResolve = true;
            } else if (!req->refusal.empty()) {
                settledVal.set(newAccessError(req->refusal, kNetDeniedCode));
            } else {
                const char* errMsg = curl_easy_strerror(result);
                settledVal.set(newError("TypeError", errMsg ? errMsg : "fetch failed"));
            }
        }

        if (!wasStreaming) {
            s.streams.erase(streamId);
        }

        if (!wasStreaming && promise.valid()) {
            if (shouldResolve) ev::resolvePromise(promise.get(), settledVal.get());
            else ev::rejectPromise(promise.get(), settledVal.get());
        }

        if (waitCb.valid()) {
            ev::call(waitCb.get(), ev::undefined(), {});
        }

        completed++;
    }

    return ev::fromDouble(completed);
}

// ---------------------------------------------------------------------------
// fetch(url, options?) — returns Promise
// ---------------------------------------------------------------------------
// The file a local path, a file: URL or a mounted URL origin names: an fs Read,
// never network.
static std::string localFileOf(const std::string& url)
{
    std::string target = isFileUrl(url) ? fileUrlToPath(url) : url;
    if (std::string mounted = urlMountPath(url); !mounted.empty()) target = std::move(mounted);
    // A URL's path is resolved lexically ("a.js/../b" is "b", as a browser's
    // URL parser has it), never by the file system, which refuses ".." after a
    // file.
    if (target.find("..") != std::string::npos || target.find("/./") != std::string::npos) {
        std::string normal = std::filesystem::path(target).lexically_normal().generic_string();
        if (!normal.empty()) target = std::move(normal);
    }
    return resolveLocalPath(target);
}

// (url): the Response of a file, a data: or a blob: URL, whose bytes are at
// hand; undefined where there is none (http, a revoked blob:). A synchronous
// XMLHttpRequest's.
static bronze::Value js_fetch_local(bronze::Value, std::span<const bronze::Value> args)
{
    ArgReader reader(args);
    const std::string url = reader.getString(0, "");
    if (url.empty() || isHttpUrl(url)) return ev::undefined();
    if (isDataUrl(url)) return buildDataUrlResponse(url);
    if (isBlobUrl(url)) {
        bool found = false;
        const bronze::Value response = buildBlobUrlResponse(url, &found);
        return found ? response : ev::undefined();
    }
    const std::string resolved = localFileOf(url);
    if (auto r = fsRefusal(resolved, FsAccess::Read); !r.empty())
        return throwAccessError(r, kFsDeniedCode, absoluteFsPath(resolved));
    return buildFileResponse(url, resolved);
}

static bronze::Value js_fetch(bronze::Value, std::span<const bronze::Value> args)
{
    if (args.empty()) return ev::throwTypeError("fetch: URL required");

    ArgReader reader(args);
    std::string url = reader.getString(0, "");

    auto& s = g_fetchState;

    // The signal comes first, for every scheme: a signal that is already
    // aborted rejects before any I/O, and a live one is subscribed to below.
    ev::Persistent signal;
    if (args.size() >= 2 && ev::isObject(args[1])) {
        signal.set(ev::getProperty(args[1], "signal"));
        if (!ev::isObject(signal.get())) {
            signal.set(ev::undefined());
        } else if (signalIsAborted(signal.get())) {
            ev::Persistent p{ev::createPromise()};
            ev::Persistent err{makeAbortError()};
            ev::rejectPromise(p.get(), err.get());
            return p.get();
        }
    }

    if (!isHttpUrl(url)) {
        // A method, headers and body say nothing to a file or a blob, as on the web.
        if (args.size() >= 2) ev::noteOptionsTaken(args[1]);
        bronze::Value response;
        if (isDataUrl(url)) {
            response = buildDataUrlResponse(url);
        } else if (isBlobUrl(url)) {
            bool found = false;
            response = buildBlobUrlResponse(url, &found);
            if (!found) {
                // Fetch's blob scheme fetch: a URL with no entry in the blob
                // URL store (revoked, or never minted) is a network error,
                // which fetch() reports as a TypeError rejection, not a 404.
                ev::Persistent p(ev::createPromise());
                ev::Persistent msg(ev::fromUtf8(
                    "fetch: " + url + " is not a live object URL (revoked, or never created)"));
                ev::Persistent ctor(ev::getGlobal("TypeError"));
                auto err = ev::construct(ctor.get(), std::array<bronze::Value, 1>{msg.get()});
                ev::Persistent errP(err.value);
                ev::rejectPromise(p.get(), errP.get());
                return p.get();
            }
        } else {
            std::string resolved = localFileOf(url);
            if (auto r = fsRefusal(resolved, FsAccess::Read); !r.empty())
                return rejectedAccessPromise(r, kFsDeniedCode, absoluteFsPath(resolved));
            // Read on fs's pool: a slow disk (or a virus scanner that looks at
            // each file as it opens) holds no frame up.
            auto file = std::make_shared<PoolRead>();
            file->most = kMaxFileResponseBytes;
            readOnPool(resolved, file);
            return queueLocalResponse(s, url, ev::undefined(), signal.get(), std::move(file), std::move(resolved));
        }
        return queueLocalResponse(s, url, response, signal.get());
    }

    if (auto r = checkNetAccess(url); !r.empty()) return rejectedAccessPromise(r, kNetDeniedCode);

    auto req = std::make_unique<FetchRequest>();
    req->url = url;
    req->checkedUrl = url;
    req->streamId = s.nextStreamId++;

    req->easy = curl_easy_init();
    if (!req->easy) {
        return ev::throwError("fetch: curl_easy_init failed");
    }
    if (accessPolicyActive()) {
        curl_easy_setopt(req->easy, CURLOPT_PREREQFUNCTION, prereqCallback);
        curl_easy_setopt(req->easy, CURLOPT_PREREQDATA, req.get());
    }
    // http and https only, redirects included: curl's other schemes (file:,
    // ftp:, ...) would reach past both the policy's net and fs checks.
    curl_easy_setopt(req->easy, CURLOPT_PROTOCOLS_STR, "http,https");
    curl_easy_setopt(req->easy, CURLOPT_REDIR_PROTOCOLS_STR, "http,https");

    curl_easy_setopt(req->easy, CURLOPT_URL, req->url.c_str());
    curl_easy_setopt(req->easy, CURLOPT_WRITEFUNCTION, writeCallback);
    curl_easy_setopt(req->easy, CURLOPT_WRITEDATA, req.get());
    curl_easy_setopt(req->easy, CURLOPT_HEADERFUNCTION, headerCallback);
    curl_easy_setopt(req->easy, CURLOPT_HEADERDATA, req.get());
    curl_easy_setopt(req->easy, CURLOPT_FOLLOWLOCATION, 1L);
    curl_easy_setopt(req->easy, CURLOPT_MAXREDIRS, 10L);
    curl_easy_setopt(req->easy, CURLOPT_CONNECTTIMEOUT, 30L);
    curl_easy_setopt(req->easy, CURLOPT_USERAGENT, "brokit/0.5");

    bool ownEncodings = false, ranged = false;   // Accept-Encoding and Range among the caller's headers
    if (args.size() >= 2 && ev::isObject(args[1])) {
        // A reference into the rooted args span: it stays current across the
        // allocating calls below, where a copy would go stale.
        const bronze::Value& opt = args[1];

        bronze::Value mVal = ev::getProperty(opt, "mode");
        if (ev::isString(mVal)) {
            std::string m = ev::toUtf8(mVal);
            if (m != "cors" && m != "no-cors" && m != "same-origin" && m != "navigate")
                return ev::throwTypeError("fetch: invalid mode '" + m + "'");
            req->mode = m;
        }
        bronze::Value cVal = ev::getProperty(opt, "credentials");
        if (ev::isString(cVal)) {
            std::string c = ev::toUtf8(cVal);
            if (c != "omit" && c != "same-origin" && c != "include")
                return ev::throwTypeError("fetch: invalid credentials '" + c + "'");
            req->credentials = c;
            if (c == "omit") curl_easy_setopt(req->easy, CURLOPT_COOKIE, nullptr);
        }
        bronze::Value caVal = ev::getProperty(opt, "cache");
        if (ev::isString(caVal)) {
            std::string ca = ev::toUtf8(caVal);
            if (ca != "default" && ca != "no-store" && ca != "reload" && ca != "no-cache" &&
                ca != "force-cache" && ca != "only-if-cached")
                return ev::throwTypeError("fetch: invalid cache '" + ca + "'");
            req->cache = ca;
            if (ca == "no-store" || ca == "reload") curl_easy_setopt(req->easy, CURLOPT_FRESH_CONNECT, 1L);
        }
        bronze::Value rVal = ev::getProperty(opt, "redirect");
        if (ev::isString(rVal)) {
            std::string r = ev::toUtf8(rVal);
            if (r != "follow" && r != "error" && r != "manual")
                return ev::throwTypeError("fetch: invalid redirect '" + r + "'");
            req->redirect = r;
            if (r == "error" || r == "manual") curl_easy_setopt(req->easy, CURLOPT_FOLLOWLOCATION, 0L);
        }
        auto hasHeaderCtrl = [](const std::string& sv) {
            for (unsigned char c : sv) {
                if (c == '\r' || c == '\n' || c == '\0') return true;
            }
            return false;
        };

        bronze::Value refVal = ev::getProperty(opt, "referrer");
        if (ev::isUndefined(refVal)) refVal = ev::getProperty(opt, "referer");
        if (ev::isString(refVal)) {
            req->referrer = ev::toUtf8(refVal);
            if (hasHeaderCtrl(req->referrer)) {
                return ev::throwTypeError("fetch: invalid referrer header");
            }
            if (!req->referrer.empty() && req->referrer != "no-referrer") {
                curl_easy_setopt(req->easy, CURLOPT_REFERER, req->referrer.c_str());
            } else if (req->referrer == "no-referrer") {
                curl_easy_setopt(req->easy, CURLOPT_REFERER, nullptr);
            }
        }

        bool sendsBody = false;
        bronze::Value methodVal = ev::getProperty(opt, "method");
        if (ev::isString(methodVal)) {
            std::string method = ev::toUtf8(methodVal);
            if (method.empty() || hasHeaderCtrl(method) || method.find(' ') != std::string::npos) {
                return ev::throwTypeError("fetch: invalid HTTP method");
            }
            curl_easy_setopt(req->easy, CURLOPT_CUSTOMREQUEST, method.c_str());
            // (Else curl waits for the body its Content-Length tells of.)
            if (method == "HEAD") curl_easy_setopt(req->easy, CURLOPT_NOBODY, 1L);
            if (method == "POST" || method == "PUT" || method == "PATCH") {
                sendsBody = true;
                curl_easy_setopt(req->easy, CURLOPT_POST, 1L);
            }
        }

        ev::Persistent headersVal{ev::getProperty(opt, "headers")};
        if (ev::isObject(headersVal.get())) {
            ev::Persistent objCtor{ev::getGlobal("Object")};
            ev::Persistent keysFn{ev::getProperty(objCtor.get(), "keys")};
            auto keysRes = ev::call(keysFn.get(), ev::undefined(), std::array<bronze::Value, 1>{headersVal.get()});
            if (!keysRes.thrown) {
                ev::Persistent keysArr{keysRes.value};
                bronze::Value lenVal = ev::getProperty(keysArr.get(), "length");
                int len = ev::isDouble(lenVal) ? saturateI32(ev::toDouble(lenVal)) : 0;
                for (int i = 0; i < len; ++i) {
                    bronze::Value k = ev::getElement(keysArr.get(), i);
                    if (ev::isString(k)) {
                        std::string key = ev::toUtf8(k);
                        bronze::Value val = ev::getProperty(headersVal.get(), key);
                        if (ev::isString(val)) {
                            std::string v = ev::toUtf8(val);
                            if (key.empty() || hasHeaderCtrl(key) || key.find(':') != std::string::npos ||
                                hasHeaderCtrl(v)) {
                                return ev::throwTypeError("fetch: invalid HTTP header");
                            }
                            if (curl_strequal(key.c_str(), "accept-encoding")) ownEncodings = true;
                            if (curl_strequal(key.c_str(), "range")) ranged = true;
                            std::string line = key + ": " + v;
                            req->requestHeaders = curl_slist_append(req->requestHeaders, line.c_str());
                        }
                    }
                }
            }
        }

        bronze::Value bodyVal = ev::getProperty(opt, "body");
        if (auto info = ev::typedArrayInfo(bodyVal)) {
            req->requestBody.assign(info.data, info.data + info.byteLength);
        } else if (auto info = ev::arrayBufferInfo(bodyVal)) {
            req->requestBody.assign(info.data, info.data + info.byteLength);
        } else if (ev::isString(bodyVal)) {
            std::string body = ev::toUtf8(bodyVal);
            req->requestBody.assign(body.begin(), body.end());
        }

        // With none, curl would read the body from stdin, and wait there for good.
        if (sendsBody || !req->requestBody.empty()) {
            curl_easy_setopt(req->easy, CURLOPT_POSTFIELDSIZE_LARGE, static_cast<curl_off_t>(req->requestBody.size()));
            curl_easy_setopt(req->easy, CURLOPT_POSTFIELDS,
                             req->requestBody.empty() ? "" : reinterpret_cast<const char*>(req->requestBody.data()));
        }
    }

    if (!ownEncodings) {
        // (Part of an encoded body cannot be decoded.)
        const std::string line = "Accept-Encoding: " + std::string(ranged ? "identity" : compress::kAcceptEncoding);
        req->requestHeaders = curl_slist_append(req->requestHeaders, line.c_str());
    }
    curl_easy_setopt(req->easy, CURLOPT_HTTPHEADER, req->requestHeaders);

    req->promise.set(ev::createPromise());

    if (!s.multi) {
        s.multi = curl_multi_init();
    }
    curl_multi_add_handle(s.multi, req->easy);

    int streamId = req->streamId;
    FetchRequest* raw = req.get();

    s.streams.emplace(streamId, std::move(req));
    s.pending.push_back(raw);
    raw->held = holdGatedAccess(ev::AccessKind::Net, url,
                                [streamId](const std::string& refusal) { abortRequest(streamId, refusal); });

    attachAbortListener(signal.get(), streamId);

    return raw->promise.get();
}

static bronze::Value js_fetch_has_pending(bronze::Value, std::span<const bronze::Value>)
{
    auto& s = g_fetchState;
    if (!s.pending.empty() || !s.localPending.empty()) return ev::fromBool(true);
    for (auto& [id, req] : s.streams) {
        if (req && req->waitCallback.valid()) return ev::fromBool(true);
    }
    return ev::fromBool(false);
}

void installFetch()
{
    static bool curlInited = false;
    if (!curlInited) {
        curl_global_init(CURL_GLOBAL_DEFAULT);
        curlInited = true;
    }

    ev::registerFunction("fetch", js_fetch);
    ev::registerFunction("__brokit_fetch_local", js_fetch_local);
    ev::registerFunction("__brokit_fetch_tick", js_fetch_tick);
    ev::registerFunction("__brokit_fetch_has_pending", js_fetch_has_pending);
    ev::registerFunction("__brokit_fetch_stream_read", js_fetch_stream_read);
    ev::registerFunction("__brokit_fetch_stream_wait", js_fetch_stream_wait);

    bronze::embed::runEntry(bronze_fetch_helpers_main);
}


void setFetchObserver(void (*observer)(const FetchTiming&)) {
    g_fetchObserver.store(observer, std::memory_order_release);
}

int settleLocalFetches(double waitMs)
{
    FetchState& s = g_fetchState;
    if (s.localPending.empty()) return 0;
    const auto anyReady = [&s] {
        return std::any_of(s.localPending.begin(), s.localPending.end(), [&s](int id) {
            const auto it = s.streams.find(id);
            const PoolRead* file = it != s.streams.end() && it->second ? it->second->localFile.get() : nullptr;
            return !file || file->done.load(std::memory_order_acquire);
        });
    };
    if (!anyReady() && (waitMs <= 0 || !waitPoolRead(waitMs, anyReady))) return 0;
    return settleLocalResponses(s);
}

void uninstallFetch()
{
    auto& s = g_fetchState;

    for (auto& [id, reqOwn] : s.streams) {
        FetchRequest* req = reqOwn.get();
        if (!req) continue;
        if (req->easy) {
            if (s.multi) curl_multi_remove_handle(s.multi, req->easy);
            curl_easy_cleanup(req->easy);
            req->easy = nullptr;
        }
        req->promise.reset();
        req->waitCallback.reset();
        req->localResponse.reset();
    }
    s.pending.clear();
    s.localPending.clear();
    s.streams.clear();

    if (s.multi) {
        curl_multi_cleanup(s.multi);
        s.multi = nullptr;
    }
}

void addFetchUrlMount(const std::string& origin, const std::string& absPath)
{
    if (origin.empty() || absPath.empty()) return;
    for (auto& m : g_urlMounts) {
        if (m.first == origin) { m.second = absPath; return; }
    }
    g_urlMounts.emplace_back(origin, absPath);
}

void clearFetchUrlMounts()
{
    g_urlMounts.clear();
}

} // namespace brokit::api
