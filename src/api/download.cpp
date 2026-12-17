// require('download'), the native half: one file from an http(s) URL to disk
// on a thread of its own, so the bytes never pass through JavaScript.
//
//   __brokit_download.start(url, dest, opts) -> id   (throws a refusal)
//   __brokit_download.poll(id)   -> { state, done, total, status, url, sha256, bytes, error, code }
//   __brokit_download.cancel(id)
//
// js/download.js polls on a timer and settles the promise. A job:
//   * writes `<dest>.part`, and with `resume` picks up the bytes a former
//     attempt left there with a Range request (a server that ignores the
//     range starts the file over);
//   * retries a dropped connection, a stall (under 1 byte/s for 60 s), a
//     timeout, 408, 429 and 5xx, `retries` times with a growing pause;
//   * follows redirects itself (up to 10), so that request headers naming a
//     credential (Authorization, Cookie, Proxy-Authorization) go to the URL's
//     own host only, never to the host a redirect hands it to; with an access
//     gate installed, each new URL is asked about on the JS thread (poll()
//     answers it) before the request is sent;
//   * hashes the bytes (SHA-256) as they arrive, and on the last byte checks
//     the expected size and sha256 when given; a mismatch deletes the part
//     file. A match, or no expectation, renames it over `dest`.
//
// Jobs belong to the JS thread that started them (a thread_local table): a
// page reset cancels them (resetDownloads), and the thread's exit joins them.

#include "api/api.h"
#include "api/access_policy.h"
#include "api/arg_reader.h"
#include "api/crypto_hash.h"
#include "api/fs_async.h"
#include "api/object_builder.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <map>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#include <curl/curl.h>

extern "C" void bronze_download_main();

namespace brokit::api {

namespace {

namespace fs = std::filesystem;

fs::path u8path(const std::string& s) { return fs::path(std::u8string(s.begin(), s.end())); }

std::string lower(std::string s)
{
    for (char& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}

// scheme://host[:port], lower-cased: what "the same host" compares.
std::string originOf(const std::string& url)
{
    const size_t scheme = url.find("://");
    if (scheme == std::string::npos) return lower(url);
    size_t end = url.find_first_of("/?#", scheme + 3);
    std::string authority = url.substr(scheme + 3, end == std::string::npos ? std::string::npos : end - scheme - 3);
    const size_t at = authority.rfind('@');
    if (at != std::string::npos) authority = authority.substr(at + 1);
    return lower(url.substr(0, scheme)) + "://" + lower(authority);
}

bool isCredentialHeader(const std::string& name)
{
    const std::string n = lower(name);
    return n == "authorization" || n == "cookie" || n == "proxy-authorization";
}

enum class State { Running, Check, Done, Failed, Cancelled };

struct Job {
    // Fixed at start.
    std::string url, dest, part;  // dest, part: absolute paths
    std::vector<std::pair<std::string, std::string>> headers;
    std::string sha256;           // expected, lower-case hex; empty: none
    int64_t size = -1;            // expected; -1: none
    bool resume = true;
    int retries = 4;
    bool gate = false;            // ask the JS thread about each new URL

    std::atomic<bool> cancel{false};
    std::atomic<uint64_t> done{0};
    std::atomic<uint64_t> total{0};

    std::mutex mu;
    std::condition_variable cv;
    State state = State::Running;
    std::string checkUrl;         // State::Check: the URL waiting for the gate
    int verdict = 0;              // 0: waiting, 1: allowed, 2: refused
    std::string refusal;
    long status = 0;
    std::string finalUrl, digest, error, code;
    uint64_t bytes = 0;

    std::thread th;

    ~Job()
    {
        cancel.store(true);
        cv.notify_all();
        if (th.joinable()) th.join();
    }

    void finish(State st, std::string err = {}, std::string c = {})
    {
        std::lock_guard<std::mutex> lk(mu);
        state = st;
        error = std::move(err);
        code = std::move(c);
    }

    // Wait for the JS thread's answer about `u`. False when refused or cancelled.
    bool askGate(const std::string& u)
    {
        std::unique_lock<std::mutex> lk(mu);
        state = State::Check;
        checkUrl = u;
        verdict = 0;
        cv.wait(lk, [&] { return verdict != 0 || cancel.load(); });
        state = State::Running;
        return verdict == 1 && !cancel.load();
    }

    bool sleepUnlessCancelled(int ms)
    {
        std::unique_lock<std::mutex> lk(mu);
        return !cv.wait_for(lk, std::chrono::milliseconds(ms), [&] { return cancel.load(); });
    }
};

// One request's state, shared with curl's callbacks.
struct Transfer {
    Job* job = nullptr;
    const fs::path* part = nullptr;
    uint64_t have = 0;                  // bytes on disk when the request was sent
    std::unique_ptr<IncrementalHash>* hasher = nullptr;
    std::ofstream out;
    bool opened = false;
    bool restarted = false;             // a 200 to a ranged request: the file began again
    bool ioError = false;
    bool badRange = false;
    // From the response's headers (the last response's, a redirect resets them).
    long status = 0;
    int64_t contentLength = -1;
    int64_t rangeStart = -1;
    int64_t rangeTotal = -1;
    std::string body;                   // an error response's first bytes, for the message
};

size_t onHeader(char* data, size_t size, size_t nitems, void* userp)
{
    auto* t = static_cast<Transfer*>(userp);
    const size_t n = size * nitems;
    std::string line(data, n);
    while (!line.empty() && (line.back() == '\r' || line.back() == '\n')) line.pop_back();
    if (line.rfind("HTTP/", 0) == 0) {
        t->status = 0;
        t->contentLength = t->rangeStart = t->rangeTotal = -1;
        const size_t sp = line.find(' ');
        if (sp != std::string::npos) t->status = std::strtol(line.c_str() + sp + 1, nullptr, 10);
        return n;
    }
    const size_t colon = line.find(':');
    if (colon == std::string::npos) return n;
    const std::string name = lower(line.substr(0, colon));
    std::string value = line.substr(colon + 1);
    value.erase(0, value.find_first_not_of(" \t"));
    if (name == "content-length") {
        t->contentLength = std::strtoll(value.c_str(), nullptr, 10);
    } else if (name == "content-range") {
        // bytes <start>-<end>/<total>, or bytes */<total> on a 416.
        const size_t sp = value.find(' ');
        const std::string spec = sp == std::string::npos ? value : value.substr(sp + 1);
        const size_t slash = spec.find('/');
        if (spec[0] != '*') t->rangeStart = std::strtoll(spec.c_str(), nullptr, 10);
        if (slash != std::string::npos && spec.compare(slash + 1, 1, "*") != 0)
            t->rangeTotal = std::strtoll(spec.c_str() + slash + 1, nullptr, 10);
    }
    return n;
}

size_t onBody(char* data, size_t size, size_t nmemb, void* userp)
{
    auto* t = static_cast<Transfer*>(userp);
    const size_t n = size * nmemb;
    if (t->job->cancel.load()) return 0;
    if (t->status != 200 && t->status != 206) {
        if (t->body.size() < 2048) t->body.append(data, std::min<size_t>(n, 2048 - t->body.size()));
        return n;  // a redirect's or an error's body: not the file
    }
    if (!t->opened) {
        bool append = false;
        if (t->status == 206) {
            if (t->rangeStart != static_cast<int64_t>(t->have)) { t->badRange = true; return 0; }
            append = true;
        } else if (t->have > 0) {
            // The server sent the whole file instead of the rest of it.
            t->restarted = true;
            t->have = 0;
            *t->hasher = IncrementalHash::create("sha256");
            t->job->done.store(0);
        }
        t->out.open(*t->part, std::ios::binary | (append ? std::ios::app : std::ios::trunc));
        if (!t->out) { t->ioError = true; return 0; }
        t->opened = true;
        const int64_t total = t->status == 206 ? t->rangeTotal : t->contentLength;
        if (total >= 0) t->job->total.store(static_cast<uint64_t>(total));
    }
    t->out.write(data, static_cast<std::streamsize>(n));
    if (!t->out) { t->ioError = true; return 0; }
    (*t->hasher)->update(reinterpret_cast<const uint8_t*>(data), n);
    t->job->done.fetch_add(n);
    return n;
}

int onProgress(void* p, curl_off_t, curl_off_t, curl_off_t, curl_off_t)
{
    return static_cast<Job*>(p)->cancel.load() ? 1 : 0;
}

// Hash the first `n` bytes of `file` into `h`.
bool hashFile(const fs::path& file, uint64_t n, IncrementalHash& h, const Job& job)
{
    std::ifstream in(file, std::ios::binary);
    if (!in) return false;
    std::vector<char> buf(1 << 20);
    while (n > 0) {
        if (job.cancel.load()) return false;
        const size_t take = static_cast<size_t>(std::min<uint64_t>(n, buf.size()));
        in.read(buf.data(), static_cast<std::streamsize>(take));
        if (in.gcount() != static_cast<std::streamsize>(take)) return false;
        h.update(reinterpret_cast<const uint8_t*>(buf.data()), take);
        n -= take;
    }
    return true;
}

bool transient(long status) { return status == 408 || status == 429 || status >= 500; }

void run(Job* job)
{
    const fs::path part = u8path(job->part);
    const fs::path dest = u8path(job->dest);
    std::error_code ec;
    fs::create_directories(dest.parent_path(), ec);
    if (ec) { job->finish(State::Failed, "cannot create the folder of " + job->dest + ": " + ec.message(), "io"); return; }

    const std::string origin = originOf(job->url);
    std::string lastErr = "the download failed";
    for (int attempt = 0; attempt <= job->retries; ++attempt) {
        if (attempt > 0 && !job->sleepUnlessCancelled((std::min)(8000, 500 << (std::min)(attempt - 1, 4)))) break;
        if (job->cancel.load()) break;

        // What a former attempt (or a former run) left on disk.
        uint64_t have = 0;
        if (job->resume && fs::exists(part, ec)) have = fs::file_size(part, ec);
        if (ec || !job->resume || (job->size >= 0 && have > static_cast<uint64_t>(job->size))) {
            fs::remove(part, ec);
            have = 0;
        }
        std::unique_ptr<IncrementalHash> hasher = IncrementalHash::create("sha256");
        if (have > 0 && !hashFile(part, have, *hasher, *job)) {
            if (job->cancel.load()) break;
            fs::remove(part, ec);
            have = 0;
            hasher = IncrementalHash::create("sha256");
        }
        job->done.store(have);
        if (job->size >= 0) job->total.store(static_cast<uint64_t>(job->size));

        // One request, following redirects by hand.
        std::string url = job->url;
        std::unique_ptr<Transfer> tp;
        CURLcode rc = CURLE_OK;
        bool refused = false;
        for (int hop = 0;; ++hop) {
            if (hop > 10) { job->finish(State::Failed, "too many redirects from " + job->url, "http"); return; }
            tp = std::make_unique<Transfer>();
            Transfer& t = *tp;
            t.job = job;
            t.part = &part;
            t.have = have;
            t.hasher = &hasher;
            CURL* easy = curl_easy_init();
            if (!easy) { job->finish(State::Failed, "curl_easy_init failed", "io"); return; }
            curl_slist* hdrs = nullptr;
            const bool sameOrigin = originOf(url) == origin;
            for (const auto& [name, value] : job->headers) {
                if (!sameOrigin && isCredentialHeader(name)) continue;
                hdrs = curl_slist_append(hdrs, (name + ": " + value).c_str());
            }
            curl_easy_setopt(easy, CURLOPT_URL, url.c_str());
            curl_easy_setopt(easy, CURLOPT_PROTOCOLS_STR, "http,https");
            curl_easy_setopt(easy, CURLOPT_FOLLOWLOCATION, 0L);
            curl_easy_setopt(easy, CURLOPT_HTTPHEADER, hdrs);
            curl_easy_setopt(easy, CURLOPT_USERAGENT, "brokit/0.5");
            curl_easy_setopt(easy, CURLOPT_CONNECTTIMEOUT, 30L);
            curl_easy_setopt(easy, CURLOPT_LOW_SPEED_LIMIT, 1L);
            curl_easy_setopt(easy, CURLOPT_LOW_SPEED_TIME, 60L);
            curl_easy_setopt(easy, CURLOPT_HEADERFUNCTION, onHeader);
            curl_easy_setopt(easy, CURLOPT_HEADERDATA, &t);
            curl_easy_setopt(easy, CURLOPT_WRITEFUNCTION, onBody);
            curl_easy_setopt(easy, CURLOPT_WRITEDATA, &t);
            curl_easy_setopt(easy, CURLOPT_NOPROGRESS, 0L);
            curl_easy_setopt(easy, CURLOPT_XFERINFOFUNCTION, onProgress);
            curl_easy_setopt(easy, CURLOPT_XFERINFODATA, job);
            // CURLOPT_RANGE, not RESUME_FROM: curl fails a resume the server
            // answers with the whole file, where onBody starts the file over.
            const std::string range = std::to_string(have) + "-";
            if (have > 0) curl_easy_setopt(easy, CURLOPT_RANGE, range.c_str());
            rc = curl_easy_perform(easy);
            char* redirect = nullptr;
            std::string next;
            if (rc == CURLE_OK && t.status >= 300 && t.status < 400 &&
                curl_easy_getinfo(easy, CURLINFO_REDIRECT_URL, &redirect) == CURLE_OK && redirect)
                next = redirect;
            curl_easy_cleanup(easy);
            curl_slist_free_all(hdrs);
            if (t.out.is_open()) t.out.close();
            if (next.empty()) break;
            if (job->cancel.load()) break;
            if (job->gate && !job->askGate(next)) { refused = true; break; }
            url = next;
        }
        Transfer& t = *tp;
        if (job->cancel.load()) break;
        if (refused) {
            std::lock_guard<std::mutex> lk(job->mu);
            job->state = State::Failed;
            job->error = job->refusal.empty() ? "the redirect to " + job->checkUrl + " was refused" : job->refusal;
            job->code = kNetDeniedCode;
            return;
        }
        {
            std::lock_guard<std::mutex> lk(job->mu);
            job->status = t.status;
            job->finalUrl = url;
        }
        if (t.ioError) { job->finish(State::Failed, "cannot write " + job->part + " (disk full?)", "io"); return; }
        if (t.badRange) {
            // The server answered another range than the one asked: start over.
            fs::remove(part, ec);
            lastErr = "the server sent the wrong range of " + url;
            continue;
        }
        if (rc != CURLE_OK) {
            lastErr = std::string(curl_easy_strerror(rc)) + " (" + url + ")";
            continue;
        }
        if (t.status == 416 && have > 0) {
            // Nothing past what is on disk: complete when the server says the
            // file is that long, else stale (start over).
            const bool complete = (t.rangeTotal >= 0 && static_cast<uint64_t>(t.rangeTotal) == have) ||
                                  (job->size >= 0 && static_cast<uint64_t>(job->size) == have);
            if (!complete) {
                fs::remove(part, ec);
                lastErr = "HTTP 416 for " + url;
                continue;
            }
            job->total.store(have);
        } else if (t.status != 200 && t.status != 206) {
            const std::string msg = "HTTP " + std::to_string(t.status) + " for " + url;
            if (transient(t.status)) { lastErr = msg; continue; }
            job->finish(State::Failed, msg, "http");
            return;
        }

        // The whole file? A short body resumes on the next attempt.
        const uint64_t got = fs::exists(part, ec) ? fs::file_size(part, ec) : 0;
        const uint64_t want = job->total.load();
        if (want > 0 && got < want) {
            lastErr = "the connection closed after " + std::to_string(got) + " of " + std::to_string(want) + " bytes";
            continue;
        }
        std::vector<uint8_t> d;
        hasher->finish(d);
        const std::string digest = hexOf(d);
        if (job->size >= 0 && got != static_cast<uint64_t>(job->size)) {
            fs::remove(part, ec);
            job->finish(State::Failed, job->url + " is " + std::to_string(got) + " bytes, not the " +
                                           std::to_string(job->size) + " expected", "integrity");
            return;
        }
        if (!job->sha256.empty() && digest != job->sha256) {
            fs::remove(part, ec);
            job->finish(State::Failed, job->url + " does not match sha256 " + job->sha256 + " (its bytes hash to " +
                                           digest + ")", "integrity");
            return;
        }
        fs::rename(part, dest, ec);
        if (ec) {
            std::error_code rmEc;
            fs::remove(dest, rmEc);
            ec.clear();
            fs::rename(part, dest, ec);
        }
        if (ec) { job->finish(State::Failed, "cannot move " + job->part + " to " + job->dest + ": " + ec.message(), "io"); return; }
        std::lock_guard<std::mutex> lk(job->mu);
        job->digest = digest;
        job->bytes = got;
        job->state = State::Done;
        return;
    }
    if (job->cancel.load()) { job->finish(State::Cancelled, "cancelled", "ABORT_ERR"); return; }
    job->finish(State::Failed, lastErr, "network");
}

// ---------------------------------------------------------------------------
// The JS thread's table and the natives
// ---------------------------------------------------------------------------

struct Table {
    int next = 1;
    std::map<int, std::unique_ptr<Job>> jobs;
};

Table& table()
{
    thread_local Table t;  // its destructor cancels and joins what is left
    return t;
}

Job* jobOf(std::span<const Value> args)
{
    if (args.empty()) return nullptr;
    auto it = table().jobs.find(static_cast<int>(ev::toDouble(args[0])));
    return it == table().jobs.end() ? nullptr : it->second.get();
}

std::string stringProp(Value obj, const char* key)
{
    Value v = ev::getProperty(obj, key);
    return ev::isString(v) ? ev::toUtf8(v) : std::string();
}

// start(url, dest, opts): the job's id.
Value dlStart(Value, std::span<const Value> args)
{
    if (args.size() < 2 || !ev::isString(args[0]) || !ev::isString(args[1]))
        return ev::throwTypeError("download(url, dest): url and dest must be strings");
    auto job = std::make_unique<Job>();
    job->url = ev::toUtf8(args[0]);
    const std::string scheme = lower(job->url.substr(0, job->url.find("://")));
    if (job->url.find("://") == std::string::npos || (scheme != "http" && scheme != "https"))
        return ev::throwTypeError("download: url must be http: or https:, not " + job->url);
    if (auto r = checkNetAccess(job->url); !r.empty()) return throwAccessError(r, kNetDeniedCode);

    const std::string destArg = ev::toUtf8(args[1]);
    if (destArg.empty()) return ev::throwTypeError("download: dest must be a path");
    const std::string resolved = resolveFsPathOnThread(destArg, true);
    FsCheck dc = fsCheck(resolved, FsAccess::Write);
    if (!dc.refusal.empty()) return throwFsDenied(dc.refusal, resolved);
    FsCheck pc = fsCheck(resolved + ".part", FsAccess::Write);
    if (!pc.refusal.empty()) return throwFsDenied(pc.refusal, resolved + ".part");
    std::error_code ec;
    if (dc.resolved.empty()) {
        const std::u8string abs = fs::absolute(u8path(resolved), ec).lexically_normal().u8string();
        job->dest.assign(abs.begin(), abs.end());
    } else {
        job->dest = dc.resolved;
    }
    job->part = pc.resolved.empty() ? job->dest + ".part" : pc.resolved;

    if (args.size() > 2 && ev::isObject(args[2])) {
        ev::Persistent opts(args[2]);
        // headers: [name, value, name, value, ...] (download.js flattens them).
        Value hv = ev::getProperty(opts.get(), "headers");
        if (ev::isObject(hv)) {
            ev::Persistent headers(hv);
            Value lenV = ev::getProperty(headers.get(), "length");
            const uint32_t n = ev::isNumber(lenV) ? std::min<uint32_t>(saturateU32(ev::toDouble(lenV)), 512) : 0;
            for (uint32_t i = 0; i + 1 < n; i += 2) {
                Value k = ev::getElement(headers.get(), i);
                if (!ev::isString(k)) continue;
                const std::string name = ev::toUtf8(k);
                Value v = ev::getElement(headers.get(), i + 1);
                const std::string value = ev::isString(v) ? ev::toUtf8(v) : std::string();
                if (name.empty() || name.find_first_of("\r\n:") != std::string::npos ||
                    value.find_first_of("\r\n") != std::string::npos)
                    return ev::throwTypeError("download: header '" + name + "' holds a line break or a colon");
                job->headers.emplace_back(name, value);
            }
        }
        job->sha256 = lower(stringProp(opts.get(), "sha256"));
        Value sz = ev::getProperty(opts.get(), "size");
        if (ev::isNumber(sz) && ev::toDouble(sz) >= 0) job->size = static_cast<int64_t>(ev::toDouble(sz));
        Value rs = ev::getProperty(opts.get(), "resume");
        if (!ev::isUndefined(rs)) job->resume = ev::toBool(rs);
        Value rt = ev::getProperty(opts.get(), "retries");
        if (ev::isNumber(rt)) job->retries = std::clamp(static_cast<int>(ev::toDouble(rt)), 0, 20);
    }
    if (!job->sha256.empty() &&
        (job->sha256.size() != 64 || job->sha256.find_first_not_of("0123456789abcdef") != std::string::npos))
        return ev::throwTypeError("download: sha256 must be 64 hex digits");
    job->gate = accessPolicyActive();

    Job* raw = job.get();
    raw->th = std::thread([raw] { run(raw); });
    const int id = table().next++;
    table().jobs[id] = std::move(job);
    return ev::fromDouble(id);
}

const char* stateName(State s)
{
    switch (s) {
    case State::Running:
    case State::Check: return "running";
    case State::Done: return "done";
    case State::Failed: return "failed";
    case State::Cancelled: return "cancelled";
    }
    return "failed";
}

// poll(id): where the job is; a settled job is forgotten by the poll that reports it.
Value dlPoll(Value, std::span<const Value> args)
{
    Job* job = jobOf(args);
    if (!job) return ev::null();
    // A redirect waiting for the gate is asked about here, on the JS thread.
    std::string ask;
    {
        std::lock_guard<std::mutex> lk(job->mu);
        if (job->state == State::Check && job->verdict == 0) ask = job->checkUrl;
    }
    if (!ask.empty()) {
        std::string r = checkNetAccess(ask);
        std::lock_guard<std::mutex> lk(job->mu);
        job->refusal = r;
        job->verdict = r.empty() ? 1 : 2;
        job->cv.notify_all();
    }
    ObjectBuilder o;
    State st;
    {
        std::lock_guard<std::mutex> lk(job->mu);
        st = job->state;
        o.set("state", ev::fromUtf8(stateName(st)));
        o.set("status", ev::fromDouble(static_cast<double>(job->status)));
        o.set("url", ev::fromUtf8(job->finalUrl));
        o.set("sha256", ev::fromUtf8(job->digest));
        o.set("bytes", ev::fromDouble(static_cast<double>(job->bytes)));
        o.set("error", ev::fromUtf8(job->error));
        o.set("code", ev::fromUtf8(job->code));
        o.set("path", ev::fromUtf8(job->dest));
    }
    o.set("done", ev::fromDouble(static_cast<double>(job->done.load())));
    o.set("total", ev::fromDouble(static_cast<double>(job->total.load())));
    ev::Persistent result(o.get());
    if (st == State::Done || st == State::Failed || st == State::Cancelled)
        table().jobs.erase(static_cast<int>(ev::toDouble(args[0])));  // joins: the thread has returned
    return result.get();
}

Value dlCancel(Value, std::span<const Value> args)
{
    if (Job* job = jobOf(args)) {
        job->cancel.store(true);
        job->cv.notify_all();
    }
    return ev::undefined();
}

} // namespace

void resetDownloads()
{
    table().jobs.clear();  // each cancels and joins
}

void installDownload()
{
    ObjectBuilder ns;
    ns.def("start", 3, dlStart);
    ns.def("poll", 1, dlPoll);
    ns.def("cancel", 1, dlCancel);
    ev::setGlobalValue("__brokit_download", ns.get());
    bronze::embed::runEntry(bronze_download_main);
}

} // namespace brokit::api
