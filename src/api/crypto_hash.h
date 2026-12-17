#pragma once
// An incremental hash or HMAC over the platform's crypto (BCrypt on Windows,
// OpenSSL's libcrypto elsewhere): what require('crypto').createHash and
// createHmac run, and what the download module verifies a file with as its
// bytes arrive. Usable on any thread; one object is not shared between
// threads at once.

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace brokit::api {

class IncrementalHash {
public:
    /// "md5", "sha1", "sha256", "sha384" or "sha512" for `alg` (any case, a
    /// dash allowed: "SHA-256"), the canonical lower-case name; "" for any
    /// other.
    static std::string canonicalName(const std::string& alg);

    /// A hash of `alg`, or with `hmac` an HMAC keyed by `key`. Null for an
    /// unknown algorithm or a platform failure.
    static std::unique_ptr<IncrementalHash> create(const std::string& alg, bool hmac = false,
                                                   const uint8_t* key = nullptr, size_t keyLen = 0);

    ~IncrementalHash();
    IncrementalHash(const IncrementalHash&) = delete;
    IncrementalHash& operator=(const IncrementalHash&) = delete;

    /// Feed `len` bytes. False after finish() or on a platform failure.
    bool update(const uint8_t* data, size_t len);

    /// The digest, once: false (and `out` empty) when already finished.
    bool finish(std::vector<uint8_t>& out);

    /// An independent copy of the state so far (Node's hash.copy()); null
    /// after finish().
    std::unique_ptr<IncrementalHash> clone() const;

    bool finished() const { return finished_; }
    const std::string& name() const { return name_; }

private:
    struct Impl;
    IncrementalHash();
    std::unique_ptr<Impl> impl_;
    std::string name_;
    bool finished_ = false;
};

/// Lower-case hex of `bytes`.
std::string hexOf(const std::vector<uint8_t>& bytes);

} // namespace brokit::api
