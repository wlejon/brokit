// StreamCipher (crypto_cipher.h) on BCrypt or OpenSSL.

#include "api/crypto_cipher.h"
#include "api/crypto_subtle_internal.h"

#include <algorithm>
#include <utility>

#ifdef _WIN32
#include <windows.h>
#include <bcrypt.h>
#pragma comment(lib, "bcrypt.lib")
#else
#include <openssl/evp.h>
#endif

namespace brokit::api {

namespace {

constexpr size_t kBlock = 16;
constexpr size_t kMaxPiece = size_t(1) << 30;  // what fits both libraries' lengths

bool fits(StreamCipher::Mode mode, size_t key, size_t iv)
{
    if (key != 16 && key != 24 && key != 32) return false;
    switch (mode) {
    case StreamCipher::Mode::Cbc:
    case StreamCipher::Mode::Ctr: return iv == kBlock;
    case StreamCipher::Mode::Ecb: return iv == 0;
    case StreamCipher::Mode::Gcm: return iv != 0;
    }
    return false;
}

} // namespace

StreamCipher::StreamCipher() = default;
StreamCipher::~StreamCipher() = default;

#ifdef _WIN32

// CBC and ECB hold back what does not fill a block, and when decrypting a
// padded message the last block, which has the padding.
//
// BCrypt has no CTR: aesCtr() makes it from ECB, and `skip` is how much of the
// counter's block is used up.
//
// GCM's calls are chained, and every one but the last must be whole blocks.
// The bytes past the last whole block are answered at once from the keystream
// (which is CTR from the block after the first), and given to the chain when
// their block is full.
struct StreamCipher::Impl {
    BCRYPT_ALG_HANDLE alg = nullptr;
    BCRYPT_KEY_HANDLE key = nullptr;
    Bytes raw, iv, held, aad;
    bool padding = true;
    bool started = false;
    size_t skip = 0;
    uint64_t blocks = 0;  // through GCM's chain
    BCRYPT_AUTHENTICATED_CIPHER_MODE_INFO info;
    uint8_t chainIv[kBlock] = {};
    uint8_t mac[kBlock] = {};
    uint8_t tag[kBlock] = {};

    ~Impl()
    {
        if (key) BCryptDestroyKey(key);
        if (alg) BCryptCloseAlgorithmProvider(alg, 0);
        SecureZeroMemory(raw.data(), raw.size());
    }

    bool open(LPCWSTR chain, ULONG chainBytes)
    {
        return BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(&alg, BCRYPT_AES_ALGORITHM, nullptr, 0)) &&
               BCRYPT_SUCCESS(BCryptSetProperty(alg, BCRYPT_CHAINING_MODE,
                                                reinterpret_cast<PUCHAR>(const_cast<LPWSTR>(chain)), chainBytes, 0)) &&
               BCRYPT_SUCCESS(BCryptGenerateSymmetricKey(alg, &key, nullptr, 0, raw.data(),
                                                         static_cast<ULONG>(raw.size()), 0));
    }

    // One call of the library, its output put at the end of `out`.
    bool run(bool encrypt, const uint8_t* data, size_t size, void* mode, uint8_t* chain, ULONG flags, Bytes& out)
    {
        if (size > kMaxPiece) return false;
        const size_t at = out.size();
        out.resize(at + size + kBlock);
        uint8_t none = 0;
        PUCHAR in = size ? const_cast<PUCHAR>(data) : &none;
        ULONG got = 0;
        const auto call = encrypt ? BCryptEncrypt : BCryptDecrypt;
        const bool ok = BCRYPT_SUCCESS(call(key, in, static_cast<ULONG>(size), mode, chain,
                                            chain ? static_cast<ULONG>(kBlock) : 0, out.data() + at, static_cast<ULONG>(size + kBlock), &got, flags));
        out.resize(at + (ok ? got : 0));
        return ok;
    }

    bool gcm(bool encrypt, const uint8_t* data, size_t size, bool last, Bytes& out)
    {
        if (!started) {
            info.pbNonce = iv.data();
            info.cbNonce = static_cast<ULONG>(iv.size());
            info.pbAuthData = aad.empty() ? nullptr : aad.data();
            info.cbAuthData = static_cast<ULONG>(aad.size());
        } else {
            info.pbAuthData = nullptr;  // (the first call took it)
            info.cbAuthData = 0;
        }
        started = true;
        if (last) info.dwFlags &= ~static_cast<ULONG>(BCRYPT_AUTH_MODE_CHAIN_CALLS_FLAG);
        else info.dwFlags |= BCRYPT_AUTH_MODE_CHAIN_CALLS_FLAG;
        blocks += size / kBlock;
        return run(encrypt, data, size, &info, chainIv, 0, out);
    }

    // `data`, at the start of GCM's block number `blocks`, through its keystream.
    bool gcmTail(const Bytes& data, Bytes& out)
    {
        Bytes counter = iv;
        const uint32_t n = static_cast<uint32_t>(blocks + 2);
        for (int i = 3; i >= 0; --i) counter.push_back(static_cast<uint8_t>(n >> (8 * i)));
        return subtle_detail::aesCtr(raw, counter, 32, data.data(), data.size(), out);
    }
};

std::unique_ptr<StreamCipher> StreamCipher::create(Mode mode, bool encrypt, const Bytes& key, const Bytes& iv)
{
    if (!fits(mode, key.size(), iv.size())) return nullptr;
    std::unique_ptr<StreamCipher> c(new StreamCipher());
    c->impl_ = std::make_unique<Impl>();
    c->mode_ = mode;
    c->encrypt_ = encrypt;
    Impl& m = *c->impl_;
    m.raw = key;
    m.iv = iv;
    BCRYPT_INIT_AUTH_MODE_INFO(m.info);
    m.info.pbTag = m.tag;
    m.info.cbTag = kBlock;
    m.info.pbMacContext = m.mac;
    m.info.cbMacContext = kBlock;
    if (mode == Mode::Ctr) return c;
    const bool opened = mode == Mode::Cbc   ? m.open(BCRYPT_CHAIN_MODE_CBC, sizeof(BCRYPT_CHAIN_MODE_CBC))
                        : mode == Mode::Ecb ? m.open(BCRYPT_CHAIN_MODE_ECB, sizeof(BCRYPT_CHAIN_MODE_ECB))
                                            : m.open(BCRYPT_CHAIN_MODE_GCM, sizeof(BCRYPT_CHAIN_MODE_GCM));
    return opened ? std::move(c) : nullptr;
}

void StreamCipher::setPadding(bool on)
{
    impl_->padding = on;
}

bool StreamCipher::aad(const uint8_t* data, size_t size)
{
    if (mode_ != Mode::Gcm || finished_ || impl_->started || !impl_->held.empty()) return false;
    impl_->aad.insert(impl_->aad.end(), data, data + size);
    return true;
}

bool StreamCipher::update(const uint8_t* data, size_t size, Bytes& out)
{
    if (finished_) return false;
    if (size == 0) return true;
    Impl& m = *impl_;

    if (mode_ == Mode::Ctr) {
        Bytes in(m.skip, 0);
        in.insert(in.end(), data, data + size);
        Bytes made;
        if (!subtle_detail::aesCtr(m.raw, m.iv, 128, in.data(), in.size(), made) || made.size() != in.size())
            return false;
        out.insert(out.end(), made.begin() + static_cast<std::ptrdiff_t>(m.skip), made.end());
        uint64_t carry = in.size() / kBlock;
        for (size_t i = kBlock; i-- > 0 && carry;) {
            carry += m.iv[i];
            m.iv[i] = static_cast<uint8_t>(carry);
            carry >>= 8;
        }
        m.skip = in.size() % kBlock;
        return true;
    }

    const size_t answered = m.held.size();  // GCM's tail
    m.held.insert(m.held.end(), data, data + size);
    if (mode_ == Mode::Gcm) {
        if (m.iv.size() != 12) return true;
        const size_t whole = m.held.size() / kBlock * kBlock;
        Bytes made;
        if (whole && !m.gcm(encrypt_, m.held.data(), whole, false, made)) return false;
        m.held.erase(m.held.begin(), m.held.begin() + static_cast<std::ptrdiff_t>(whole));
        if (!m.held.empty()) {
            Bytes tail;
            if (!m.gcmTail(m.held, tail)) return false;
            made.insert(made.end(), tail.begin(), tail.end());
        }
        out.insert(out.end(), made.begin() + static_cast<std::ptrdiff_t>(answered), made.end());
        return true;
    }

    size_t whole = m.held.size() / kBlock * kBlock;
    if (!encrypt_ && m.padding && whole == m.held.size()) whole -= kBlock;
    if (!whole) return true;
    if (!m.run(encrypt_, m.held.data(), whole, nullptr, mode_ == Mode::Cbc ? m.iv.data() : nullptr, 0, out))
        return false;
    m.held.erase(m.held.begin(), m.held.begin() + static_cast<std::ptrdiff_t>(whole));
    return true;
}

bool StreamCipher::finish(Bytes& out)
{
    if (finished_) return false;
    finished_ = true;
    Impl& m = *impl_;

    if (mode_ == Mode::Ctr) return true;
    if (mode_ == Mode::Gcm) {
        Bytes made;
        if (!encrypt_) {
            if (tag_.size() < 12 || tag_.size() > kBlock) return false;
            std::copy(tag_.begin(), tag_.end(), m.tag);
        }
        const size_t tagSize = encrypt_ ? kBlock : tag_.size();
        if (m.iv.size() != 12) {  // the library takes no other; aesGcm() does, in one piece
            if (!subtle_detail::aesGcm(encrypt_ ? subtle_detail::Dir::Encrypt : subtle_detail::Dir::Decrypt, m.raw,
                                       m.iv, m.held.data(), m.held.size(), m.aad, m.tag, tagSize, made))
                return false;
            out.insert(out.end(), made.begin(), made.end());
        } else {
            m.info.cbTag = static_cast<ULONG>(tagSize);
            if (!m.gcm(encrypt_, m.held.data(), m.held.size(), true, made)) return false;
        }
        if (encrypt_) tag_.assign(m.tag, m.tag + kBlock);
        return true;
    }

    uint8_t* chain = mode_ == Mode::Cbc ? m.iv.data() : nullptr;
    if (!m.padding) return m.held.empty();
    if (!encrypt_ && m.held.size() != kBlock) return false;
    return m.run(encrypt_, m.held.data(), m.held.size(), nullptr, chain, BCRYPT_BLOCK_PADDING, out);
}

#else  // OpenSSL

struct StreamCipher::Impl {
    EVP_CIPHER_CTX* ctx = nullptr;
    ~Impl()
    {
        if (ctx) EVP_CIPHER_CTX_free(ctx);
    }
};

namespace {

const EVP_CIPHER* cipherOf(StreamCipher::Mode mode, size_t key)
{
    const int i = key == 16 ? 0 : key == 24 ? 1 : 2;
    switch (mode) {
    case StreamCipher::Mode::Cbc: return i == 0 ? EVP_aes_128_cbc() : i == 1 ? EVP_aes_192_cbc() : EVP_aes_256_cbc();
    case StreamCipher::Mode::Ecb: return i == 0 ? EVP_aes_128_ecb() : i == 1 ? EVP_aes_192_ecb() : EVP_aes_256_ecb();
    case StreamCipher::Mode::Ctr: return i == 0 ? EVP_aes_128_ctr() : i == 1 ? EVP_aes_192_ctr() : EVP_aes_256_ctr();
    case StreamCipher::Mode::Gcm: return i == 0 ? EVP_aes_128_gcm() : i == 1 ? EVP_aes_192_gcm() : EVP_aes_256_gcm();
    }
    return nullptr;
}

} // namespace

std::unique_ptr<StreamCipher> StreamCipher::create(Mode mode, bool encrypt, const Bytes& key, const Bytes& iv)
{
    if (!fits(mode, key.size(), iv.size())) return nullptr;
    std::unique_ptr<StreamCipher> c(new StreamCipher());
    c->impl_ = std::make_unique<Impl>();
    c->mode_ = mode;
    c->encrypt_ = encrypt;
    EVP_CIPHER_CTX* ctx = c->impl_->ctx = EVP_CIPHER_CTX_new();
    const int enc = encrypt ? 1 : 0;
    if (!ctx || EVP_CipherInit_ex(ctx, cipherOf(mode, key.size()), nullptr, nullptr, nullptr, enc) != 1) return nullptr;
    if (mode == Mode::Gcm &&
        EVP_CIPHER_CTX_ctrl(ctx, EVP_CTRL_GCM_SET_IVLEN, static_cast<int>(iv.size()), nullptr) != 1)
        return nullptr;
    if (EVP_CipherInit_ex(ctx, nullptr, nullptr, key.data(), iv.empty() ? nullptr : iv.data(), enc) != 1) return nullptr;
    return c;
}

void StreamCipher::setPadding(bool on)
{
    EVP_CIPHER_CTX_set_padding(impl_->ctx, on ? 1 : 0);
}

bool StreamCipher::aad(const uint8_t* data, size_t size)
{
    if (mode_ != Mode::Gcm || finished_ || size > kMaxPiece) return false;
    int got = 0;
    return size == 0 || EVP_CipherUpdate(impl_->ctx, nullptr, &got, data, static_cast<int>(size)) == 1;
}

bool StreamCipher::update(const uint8_t* data, size_t size, Bytes& out)
{
    if (finished_ || size > kMaxPiece) return false;
    if (size == 0) return true;
    const size_t at = out.size();
    out.resize(at + size + kBlock);
    int got = 0;
    const bool ok = EVP_CipherUpdate(impl_->ctx, out.data() + at, &got, data, static_cast<int>(size)) == 1;
    out.resize(at + (ok ? static_cast<size_t>(got) : 0));
    return ok;
}

bool StreamCipher::finish(Bytes& out)
{
    if (finished_) return false;
    finished_ = true;
    if (mode_ == Mode::Gcm && !encrypt_) {
        if (tag_.size() < 12 || tag_.size() > kBlock ||
            EVP_CIPHER_CTX_ctrl(impl_->ctx, EVP_CTRL_GCM_SET_TAG, static_cast<int>(tag_.size()), tag_.data()) != 1)
            return false;
    }
    const size_t at = out.size();
    out.resize(at + kBlock);
    int got = 0;
    const bool ok = EVP_CipherFinal_ex(impl_->ctx, out.data() + at, &got) == 1;
    out.resize(at + (ok ? static_cast<size_t>(got) : 0));
    if (!ok) return false;
    if (mode_ == Mode::Gcm && encrypt_) {
        tag_.resize(kBlock);
        return EVP_CIPHER_CTX_ctrl(impl_->ctx, EVP_CTRL_GCM_GET_TAG, static_cast<int>(kBlock), tag_.data()) == 1;
    }
    return true;
}

#endif

} // namespace brokit::api
