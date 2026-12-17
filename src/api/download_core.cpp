// FileDownload: see download_core.h.

#include "api/download_core.h"

#include "api/crypto_hash.h"

#include <algorithm>
#include <atomic>
#include <cctype>
#include <chrono>
#include <condition_variable>
#include <cstdlib>
#include <filesystem>
#include <fstream>
#include <mutex>
#include <thread>

#include <curl/curl.h>

namespace brokit::api {

namespace fs = std::filesystem;

namespace {

fs::path u8path(const std::string& s) { return fs::path(std::u8string(s.begin(), s.end())); }

std::string lower(std::string s)
{
    for (char& c : s) c = static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    return s;
}

bool isCredentialHeader(const std::string& name)
{
    const std::string n = lower(name);
    return n == "authorization" || n == "cookie" || n == "proxy-authorization";
}

bool transient(long status) { return status == 408 || status == 429 || status >= 500; }

} // namespace

std::string downloadOriginOf(const std::string& url)
{
    const size_t scheme = url.find("://");
    if (scheme == std::string::npos) return lower(url);
    size_t end = url.find_first_of("/?#", scheme + 3);
    std::string authority = url.substr(scheme + 3, end == std::string::npos ? std::string::npos : end - scheme - 3);
    const size_t at = authority.rfind('@');
    if (at != std::string::npos) authority = authority.substr(at + 1);
    return lower(url.substr(0, scheme)) + "://" + lower(authority);
}

using State = FileDownload::State;

struct FileDownload::Impl {
    DownloadSpec spec;
    std::string part;

    std::atomic<bool> cancel{false};
    std::atomic<uint64_t> done{0};
    std::atomic<uint64_t> total{0};

    mutable std::mutex mu;
    mutable std::condition_variable cv;  // cancel, the gate's answer, settling
    State state = State::Running;
    std::string checkUrl;
    int verdict = 0;  // 0: waiting, 1: allowed, 2: refused
    std::string refusal, refusalCode;
    long status = 0;
    std::string finalUrl, digest, error, code;
    uint64_t bytes = 0;

    std::thread th;

    void finish(State st, std::string err = {}, std::string c = {})
    {
        std::lock_guard<std::mutex> lk(mu);
        state = st;
        error = std::move(err);
        code = std::move(c);
        cv.notify_all();
    }

    // Wait for the answer about `u`. False when refused or cancelled.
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

    void run();
};

namespace {

// The hashes a download keeps as its bytes arrive.
struct Hashes {
    const DownloadSpec* spec = nullptr;
    std::unique_ptr<IncrementalHash> sha256, blob;

    void reset()
    {
        sha256 = IncrementalHash::create("sha256");
        blob.reset();
        if (!spec->gitSha1.empty() && spec->size >= 0) {
            blob = IncrementalHash::create("sha1");
            const std::string head = "blob " + std::to_string(spec->size) + std::string(1, '\0');
            blob->update(reinterpret_cast<const uint8_t*>(head.data()), head.size());
        }
    }
    void update(const uint8_t* d, size_t n)
    {
        sha256->update(d, n);
        if (blob) blob->update(d, n);
    }
};

// One request's state, shared with curl's callbacks.
struct Transfer {
    FileDownload::Impl* job = nullptr;
    const fs::path* part = nullptr;
    uint64_t have = 0;  // bytes on disk when the request was sent
    Hashes* hashes = nullptr;
    std::ofstream out;
    bool opened = false;
    bool ioError = false;
    bool badRange = false;
    // From the response's headers (the last response's, a redirect resets them).
    long status = 0;
    int64_t contentLength = -1;
    int64_t rangeStart = -1;
    int64_t rangeTotal = -1;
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
        if (!spec.empty() && spec[0] != '*') t->rangeStart = std::strtoll(spec.c_str(), nullptr, 10);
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
    if (t->status != 200 && t->status != 206) return n;  // a redirect's or an error's body: not the file
    if (!t->opened) {
        bool append = false;
        if (t->status == 206) {
            if (t->rangeStart != static_cast<int64_t>(t->have)) { t->badRange = true; return 0; }
            append = true;
        } else if (t->have > 0) {
            // The server sent the whole file instead of the rest of it.
            t->have = 0;
            t->hashes->reset();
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
    t->hashes->update(reinterpret_cast<const uint8_t*>(data), n);
    t->job->done.fetch_add(n);
    return n;
}

int onProgress(void* p, curl_off_t, curl_off_t, curl_off_t, curl_off_t)
{
    return static_cast<FileDownload::Impl*>(p)->cancel.load() ? 1 : 0;
}

// Hash the first `n` bytes of `file` into `h`.
bool hashFile(const fs::path& file, uint64_t n, Hashes& h, const std::atomic<bool>& cancel)
{
    std::ifstream in(file, std::ios::binary);
    if (!in) return false;
    std::vector<char> buf(1 << 20);
    while (n > 0) {
        if (cancel.load()) return false;
        const size_t take = static_cast<size_t>(std::min<uint64_t>(n, buf.size()));
        in.read(buf.data(), static_cast<std::streamsize>(take));
        if (in.gcount() != static_cast<std::streamsize>(take)) return false;
        h.update(reinterpret_cast<const uint8_t*>(buf.data()), take);
        n -= take;
    }
    return true;
}

} // namespace

void FileDownload::Impl::run()
{
    const fs::path partPath = u8path(part);
    const fs::path dest = u8path(spec.dest);
    std::error_code ec;
    fs::create_directories(dest.parent_path(), ec);
    if (ec) { finish(State::Failed, "cannot create the folder of " + spec.dest + ": " + ec.message(), "io"); return; }

    const std::string origin = downloadOriginOf(spec.url);
    std::string lastErr = "the download failed";
    for (int attempt = 0; attempt <= spec.retries; ++attempt) {
        if (attempt > 0 && !sleepUnlessCancelled((std::min)(8000, 500 << (std::min)(attempt - 1, 4)))) break;
        if (cancel.load()) break;

        // What a former attempt (or a former run) left on disk.
        uint64_t have = 0;
        if (spec.resume && fs::exists(partPath, ec)) have = fs::file_size(partPath, ec);
        if (ec || !spec.resume || (spec.size >= 0 && have > static_cast<uint64_t>(spec.size))) {
            fs::remove(partPath, ec);
            have = 0;
        }
        Hashes hashes;
        hashes.spec = &spec;
        hashes.reset();
        if (have > 0 && !hashFile(partPath, have, hashes, cancel)) {
            if (cancel.load()) break;
            fs::remove(partPath, ec);
            have = 0;
            hashes.reset();
        }
        done.store(have);
        if (spec.size >= 0) total.store(static_cast<uint64_t>(spec.size));

        // The whole file already on disk (a former run stopped before the
        // rename): nothing to ask for.
        const bool complete = spec.size >= 0 && have == static_cast<uint64_t>(spec.size) && have > 0;

        // One request, following redirects by hand.
        std::string url = spec.url;
        std::unique_ptr<Transfer> tp = std::make_unique<Transfer>();
        CURLcode rc = CURLE_OK;
        bool refused = false;
        for (int hop = 0; !complete; ++hop) {
            if (hop > 10) { finish(State::Failed, "too many redirects from " + spec.url, "http"); return; }
            tp = std::make_unique<Transfer>();
            Transfer& t = *tp;
            t.job = this;
            t.part = &partPath;
            t.have = have;
            t.hashes = &hashes;
            CURL* easy = curl_easy_init();
            if (!easy) { finish(State::Failed, "curl_easy_init failed", "io"); return; }
            curl_slist* hdrs = nullptr;
            const bool sameOrigin = downloadOriginOf(url) == origin;
            for (const auto& [name, value] : spec.headers) {
                if (!sameOrigin && isCredentialHeader(name)) continue;
                hdrs = curl_slist_append(hdrs, (name + ": " + value).c_str());
            }
            curl_easy_setopt(easy, CURLOPT_URL, url.c_str());
            curl_easy_setopt(easy, CURLOPT_PROTOCOLS_STR, "http,https");
            curl_easy_setopt(easy, CURLOPT_FOLLOWLOCATION, 0L);
            curl_easy_setopt(easy, CURLOPT_HTTPHEADER, hdrs);
            curl_easy_setopt(easy, CURLOPT_USERAGENT, spec.userAgent.c_str());
            curl_easy_setopt(easy, CURLOPT_CONNECTTIMEOUT, 30L);
            curl_easy_setopt(easy, CURLOPT_LOW_SPEED_LIMIT, 1L);
            curl_easy_setopt(easy, CURLOPT_LOW_SPEED_TIME, 60L);
            curl_easy_setopt(easy, CURLOPT_HEADERFUNCTION, onHeader);
            curl_easy_setopt(easy, CURLOPT_HEADERDATA, &t);
            curl_easy_setopt(easy, CURLOPT_WRITEFUNCTION, onBody);
            curl_easy_setopt(easy, CURLOPT_WRITEDATA, &t);
            curl_easy_setopt(easy, CURLOPT_NOPROGRESS, 0L);
            curl_easy_setopt(easy, CURLOPT_XFERINFOFUNCTION, onProgress);
            curl_easy_setopt(easy, CURLOPT_XFERINFODATA, this);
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
            if (cancel.load()) break;
            if (spec.gate && !askGate(next)) { refused = true; break; }
            url = next;
        }
        Transfer& t = *tp;
        if (cancel.load()) break;
        if (refused) {
            std::lock_guard<std::mutex> lk(mu);
            state = State::Failed;
            error = refusal.empty() ? "the redirect to " + checkUrl + " was refused" : refusal;
            code = refusalCode;
            cv.notify_all();
            return;
        }
        {
            std::lock_guard<std::mutex> lk(mu);
            status = complete ? 200 : t.status;
            finalUrl = url;
        }
        if (!complete) {
            if (t.ioError) { finish(State::Failed, "cannot write " + part + " (disk full?)", "io"); return; }
            if (t.badRange) {
                // The server answered another range than the one asked: start over.
                fs::remove(partPath, ec);
                lastErr = "the server sent the wrong range of " + url;
                continue;
            }
            if (rc != CURLE_OK) {
                lastErr = std::string(curl_easy_strerror(rc)) + " (" + url + ")";
                continue;
            }
            if (t.status == 416 && have > 0) {
                // Nothing past what is on disk: complete when the server says
                // the file is that long, else stale (start over).
                const bool whole = (t.rangeTotal >= 0 && static_cast<uint64_t>(t.rangeTotal) == have) ||
                                   (spec.size >= 0 && static_cast<uint64_t>(spec.size) == have);
                if (!whole) {
                    fs::remove(partPath, ec);
                    lastErr = "HTTP 416 for " + url;
                    continue;
                }
                total.store(have);
            } else if (t.status != 200 && t.status != 206) {
                const std::string msg = "HTTP " + std::to_string(t.status) + " for " + url;
                if (transient(t.status)) { lastErr = msg; continue; }
                finish(State::Failed, msg, "http");
                return;
            }
        }

        // The whole file? A short body resumes on the next attempt. A file
        // the server sent nothing of (an empty one) has no part file yet.
        if (!fs::exists(partPath, ec)) { std::ofstream touch(partPath, std::ios::binary); }
        const uint64_t got = fs::exists(partPath, ec) ? fs::file_size(partPath, ec) : 0;
        const uint64_t want = total.load();
        if (want > 0 && got < want) {
            lastErr = "the connection closed after " + std::to_string(got) + " of " + std::to_string(want) + " bytes";
            continue;
        }
        std::vector<uint8_t> d;
        hashes.sha256->finish(d);
        const std::string hex = hexOf(d);
        if (spec.size >= 0 && got != static_cast<uint64_t>(spec.size)) {
            fs::remove(partPath, ec);
            finish(State::Failed, spec.url + " is " + std::to_string(got) + " bytes, not the " +
                                      std::to_string(spec.size) + " expected", "integrity");
            return;
        }
        if (!spec.sha256.empty() && hex != spec.sha256) {
            fs::remove(partPath, ec);
            finish(State::Failed, spec.url + " does not match sha256 " + spec.sha256 + " (its bytes hash to " + hex + ")",
                   "integrity");
            return;
        }
        if (hashes.blob) {
            std::vector<uint8_t> b;
            hashes.blob->finish(b);
            if (hexOf(b) != spec.gitSha1) {
                fs::remove(partPath, ec);
                finish(State::Failed, spec.url + " does not match git blob sha1 " + spec.gitSha1, "integrity");
                return;
            }
        }
        fs::rename(partPath, dest, ec);
        if (ec) {
            std::error_code rmEc;
            fs::remove(dest, rmEc);
            ec.clear();
            fs::rename(partPath, dest, ec);
        }
        if (ec) { finish(State::Failed, "cannot move " + part + " to " + spec.dest + ": " + ec.message(), "io"); return; }
        std::lock_guard<std::mutex> lk(mu);
        digest = hex;
        bytes = got;
        state = State::Done;
        cv.notify_all();
        return;
    }
    if (cancel.load()) { finish(State::Cancelled, "cancelled", "ABORT_ERR"); return; }
    finish(State::Failed, lastErr, "network");
}

FileDownload::FileDownload(DownloadSpec spec) : impl_(std::make_unique<Impl>())
{
    impl_->spec = std::move(spec);
    impl_->spec.sha256 = lower(impl_->spec.sha256);
    impl_->spec.gitSha1 = lower(impl_->spec.gitSha1);
    impl_->part = impl_->spec.dest + ".part";
    Impl* raw = impl_.get();
    impl_->th = std::thread([raw] { raw->run(); });
}

FileDownload::~FileDownload()
{
    cancel();
    if (impl_->th.joinable()) impl_->th.join();
}

const DownloadSpec& FileDownload::spec() const { return impl_->spec; }

void FileDownload::cancel()
{
    std::lock_guard<std::mutex> lk(impl_->mu);
    impl_->cancel.store(true);
    impl_->cv.notify_all();
}

FileDownload::Snapshot FileDownload::snapshot() const
{
    Snapshot s;
    s.done = impl_->done.load();
    s.total = impl_->total.load();
    std::lock_guard<std::mutex> lk(impl_->mu);
    s.state = impl_->state;
    if (s.state == State::Check && impl_->verdict == 0) s.checkUrl = impl_->checkUrl;
    s.status = impl_->status;
    s.finalUrl = impl_->finalUrl;
    s.digest = impl_->digest;
    s.bytes = impl_->bytes;
    s.error = impl_->error;
    s.code = impl_->code;
    return s;
}

void FileDownload::answerGate(const std::string& refusal, const std::string& code)
{
    std::lock_guard<std::mutex> lk(impl_->mu);
    if (impl_->state != State::Check || impl_->verdict != 0) return;
    impl_->refusal = refusal;
    impl_->refusalCode = code;
    impl_->verdict = refusal.empty() ? 1 : 2;
    impl_->cv.notify_all();
}

bool FileDownload::waitFor(int ms) const
{
    std::unique_lock<std::mutex> lk(impl_->mu);
    auto settled = [&] {
        return impl_->state == State::Done || impl_->state == State::Failed || impl_->state == State::Cancelled;
    };
    impl_->cv.wait_for(lk, std::chrono::milliseconds(ms), settled);
    return settled();
}

} // namespace brokit::api
