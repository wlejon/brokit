#pragma once

// AES a piece at a time, over the platform's library (BCrypt on Windows,
// OpenSSL's libcrypto elsewhere): what createCipheriv and createDecipheriv
// run. One object is used by one thread at a time.

#include <cstddef>
#include <cstdint>
#include <memory>
#include <utility>
#include <vector>

namespace brokit::api {

class StreamCipher {
public:
    using Bytes = std::vector<uint8_t>;
    enum class Mode : uint8_t { Cbc, Ecb, Ctr, Gcm };

    /// Null for a key that is not 16, 24 or 32 bytes, an IV that does not fit
    /// the mode (16 bytes for CBC and CTR, none for ECB, any but an empty one
    /// for GCM), or a failure of the library.
    static std::unique_ptr<StreamCipher> create(Mode mode, bool encrypt, const Bytes& key, const Bytes& iv);

    ~StreamCipher();
    StreamCipher(const StreamCipher&) = delete;
    StreamCipher& operator=(const StreamCipher&) = delete;

    /// PKCS#7 padding, on unless turned off. CBC and ECB only.
    void setPadding(bool on);
    /// Data authenticated and not encrypted. GCM only, before any update().
    bool aad(const uint8_t* data, size_t size);
    /// What `data` comes to, put at the end of `out`. A stream mode answers as
    /// many bytes as it is given; on Windows GCM with an IV that is not 12
    /// bytes answers them all from finish().
    bool update(const uint8_t* data, size_t size, Bytes& out);
    /// The last bytes. False when the length or the padding is wrong, or the
    /// tag is not the data's.
    bool finish(Bytes& out);

    /// GCM: the 16-byte tag after finish() when encrypting; what the data must
    /// come to, 12 to 16 bytes set before finish(), when decrypting.
    const Bytes& tag() const { return tag_; }
    void setTag(Bytes tag) { tag_ = std::move(tag); }

private:
    struct Impl;
    StreamCipher();
    std::unique_ptr<Impl> impl_;
    Bytes tag_;
    Mode mode_ = Mode::Cbc;
    bool encrypt_ = true;
    bool finished_ = false;
};

} // namespace brokit::api
