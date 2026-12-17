// require('download'), the native half: a FileDownload (download_core.h) per
// call, so the bytes never pass through JavaScript.
//
//   __brokit_download.start(url, dest, opts) -> id   (throws a refusal)
//   __brokit_download.poll(id)   -> { state, done, total, status, url, sha256, bytes, error, code }
//   __brokit_download.cancel(id)
//
// js/download.js polls on a timer and settles the promise. With an access
// policy installed, each redirect target is asked about here, on the JS thread
// (poll() answers the download's State::Check).
//
// Downloads belong to the JS thread that started them (a thread_local table):
// a page reset cancels them (resetDownloads), and so must a thread that ends
// before it exits: on Windows a thread_local's destructor runs under the
// loader lock, which each download's own thread needs in order to end, so a
// join there never returns.

#include "api/api.h"
#include "api/access_policy.h"
#include "api/arg_reader.h"
#include "api/download_core.h"
#include "api/fs_async.h"
#include "api/object_builder.h"

#include <algorithm>
#include <cctype>
#include <filesystem>
#include <map>
#include <memory>
#include <string>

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

struct Table {
    int next = 1;
    std::map<int, std::unique_ptr<FileDownload>> jobs;
};

Table& table()
{
    thread_local Table t;  // emptied by resetDownloads before its thread ends
    return t;
}

FileDownload* jobOf(std::span<const Value> args)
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

// start(url, dest, opts): the download's id.
Value dlStart(Value, std::span<const Value> args)
{
    if (args.size() < 2 || !ev::isString(args[0]) || !ev::isString(args[1]))
        return ev::throwTypeError("download(url, dest): url and dest must be strings");
    DownloadSpec spec;
    spec.url = ev::toUtf8(args[0]);
    const std::string scheme = lower(spec.url.substr(0, spec.url.find("://")));
    if (spec.url.find("://") == std::string::npos || (scheme != "http" && scheme != "https"))
        return ev::throwTypeError("download: url must be http: or https:, not " + spec.url);
    if (auto r = checkNetAccess(spec.url); !r.empty()) return throwAccessError(r, kNetDeniedCode);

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
        spec.dest.assign(abs.begin(), abs.end());
    } else {
        spec.dest = dc.resolved;
    }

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
                spec.headers.emplace_back(name, value);
            }
        }
        spec.sha256 = lower(stringProp(opts.get(), "sha256"));
        Value sz = ev::getProperty(opts.get(), "size");
        if (ev::isNumber(sz) && ev::toDouble(sz) >= 0) spec.size = static_cast<int64_t>(ev::toDouble(sz));
        Value rs = ev::getProperty(opts.get(), "resume");
        if (!ev::isUndefined(rs)) spec.resume = ev::toBool(rs);
        Value rt = ev::getProperty(opts.get(), "retries");
        if (ev::isNumber(rt)) spec.retries = std::clamp(static_cast<int>(ev::toDouble(rt)), 0, 20);
    }
    if (!spec.sha256.empty() &&
        (spec.sha256.size() != 64 || spec.sha256.find_first_not_of("0123456789abcdef") != std::string::npos))
        return ev::throwTypeError("download: sha256 must be 64 hex digits");
    spec.gate = accessPolicyActive();
    const int id = table().next++;
    table().jobs[id] = std::make_unique<FileDownload>(std::move(spec));
    return ev::fromDouble(id);
}

const char* stateName(FileDownload::State s)
{
    switch (s) {
    case FileDownload::State::Running:
    case FileDownload::State::Check: return "running";
    case FileDownload::State::Done: return "done";
    case FileDownload::State::Failed: return "failed";
    case FileDownload::State::Cancelled: return "cancelled";
    }
    return "failed";
}

// poll(id): where the download is; a settled one is forgotten by the poll that reports it.
Value dlPoll(Value, std::span<const Value> args)
{
    FileDownload* job = jobOf(args);
    if (!job) return ev::null();
    FileDownload::Snapshot s = job->snapshot();
    // A redirect waiting for the gate is asked about here, on the JS thread.
    if (s.state == FileDownload::State::Check && !s.checkUrl.empty()) {
        job->answerGate(checkNetAccess(s.checkUrl), kNetDeniedCode);
        s = job->snapshot();
    }
    ObjectBuilder o;
    o.set("state", ev::fromUtf8(stateName(s.state)));
    o.set("status", ev::fromDouble(static_cast<double>(s.status)));
    o.set("url", ev::fromUtf8(s.finalUrl));
    o.set("sha256", ev::fromUtf8(s.digest));
    o.set("bytes", ev::fromDouble(static_cast<double>(s.bytes)));
    o.set("error", ev::fromUtf8(s.error));
    o.set("code", ev::fromUtf8(s.code));
    o.set("path", ev::fromUtf8(job->spec().dest));
    o.set("done", ev::fromDouble(static_cast<double>(s.done)));
    o.set("total", ev::fromDouble(static_cast<double>(s.total)));
    ev::Persistent result(o.get());
    if (s.state == FileDownload::State::Done || s.state == FileDownload::State::Failed ||
        s.state == FileDownload::State::Cancelled)
        table().jobs.erase(static_cast<int>(ev::toDouble(args[0])));  // joins: the thread has returned
    return result.get();
}

Value dlCancel(Value, std::span<const Value> args)
{
    if (FileDownload* job = jobOf(args)) job->cancel();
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
