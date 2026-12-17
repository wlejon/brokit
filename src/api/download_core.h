#pragma once
// One file from an http(s) URL to disk on a thread of its own: what
// require('download') runs (download.cpp) and what a host's own downloaders
// (bro's model fetch) run, with no JavaScript involved. A download:
//   * writes `<dest>.part`, and with `resume` picks up the bytes a former
//     attempt left there with a Range request (a server that ignores the
//     range starts the file over);
//   * retries a dropped connection, a stall (under 1 byte/s for 60 s), a
//     timeout, 408, 429 and 5xx, `retries` times with a growing pause;
//   * follows redirects itself (up to 10), so that request headers naming a
//     credential (Authorization, Cookie, Proxy-Authorization) go to the URL's
//     own host only, never to the host a redirect hands it to; with `gate`,
//     each new URL waits in State::Check for answerGate() before it is asked;
//   * hashes the bytes as they arrive (SHA-256, and the git blob id when one
//     is expected) and on the last byte checks the expected size and hashes;
//     a mismatch deletes the part file. A match, or no expectation, renames
//     it over `dest`.

#include <cstdint>
#include <memory>
#include <string>
#include <utility>
#include <vector>

namespace brokit::api {

struct DownloadSpec {
    std::string url;   // http: or https:
    std::string dest;  // absolute; the bytes go to dest + ".part" first
    std::vector<std::pair<std::string, std::string>> headers;
    std::string sha256;   // expected, lower-case hex; empty: none
    std::string gitSha1;  // expected git blob id (sha1 of "blob <size>\0" + bytes); needs `size`
    int64_t size = -1;    // expected; -1: none
    bool resume = true;
    int retries = 4;
    bool gate = false;    // each redirect target waits for answerGate()
    std::string userAgent = "brokit/0.5";
};

class FileDownload {
public:
    enum class State { Running, Check, Done, Failed, Cancelled };

    struct Snapshot {
        State state = State::Running;
        std::string checkUrl;  // State::Check: the redirect waiting for answerGate()
        uint64_t done = 0;     // bytes of the file on disk (falls when a restart discards some)
        uint64_t total = 0;    // the file's size, once known
        long status = 0;       // the last response's HTTP status
        std::string finalUrl;  // the URL the bytes came from
        std::string digest;    // Done: SHA-256 of the file, hex
        uint64_t bytes = 0;    // Done: the file's size
        std::string error;     // Failed / Cancelled
        std::string code;      // "http" | "network" | "integrity" | "io" | the gate's code | "ABORT_ERR"
    };

    /// Starts the download's thread.
    explicit FileDownload(DownloadSpec spec);
    ~FileDownload();  // cancels and joins

    FileDownload(const FileDownload&) = delete;
    FileDownload& operator=(const FileDownload&) = delete;

    const DownloadSpec& spec() const;
    void cancel();
    Snapshot snapshot() const;
    /// The answer about a State::Check redirect: empty `refusal` allows it;
    /// else the download fails with `refusal` and `code`.
    void answerGate(const std::string& refusal, const std::string& code);
    /// Blocks up to `ms` for the download to settle; true once it has.
    bool waitFor(int ms) const;

    struct Impl;

private:
    std::unique_ptr<Impl> impl_;
};

/// scheme://host[:port], lower-cased: what "the same host" compares.
std::string downloadOriginOf(const std::string& url);

} // namespace brokit::api
