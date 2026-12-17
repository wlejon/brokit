// IncrementalHash (crypto_hash.h) on BCrypt or OpenSSL, and the native half
// of require('crypto')'s createHash / createHmac: __brokit_hash.create(alg,
// hmac, key) makes a __BrokitHash handle with update(bytes), digest() and
// copy(); js/crypto_node.js builds Node's Hash and Hmac objects over it.

#include "api/crypto_hash.h"
#include "api/api.h"
#include "api/arg_reader.h"
#include "api/host_class.h"
#include "api/object_builder.h"

#include <algorithm>
#include <cctype>
#include <mutex>

#ifdef _WIN32
#include <windows.h>
#include <bcrypt.h>
#pragma comment(lib, "bcrypt.lib")
#else
#include <openssl/evp.h>
#endif

extern "C" void bronze_crypto_node_main();

namespace brokit::api {

std::string IncrementalHash::canonicalName(const std::string& alg)
{
    std::string s;
    for (char c : alg) {
        if (c == '-' || c == '_') continue;
        s += static_cast<char>(std::tolower(static_cast<unsigned char>(c)));
    }
    if (s == "md5" || s == "sha1" || s == "sha256" || s == "sha384" || s == "sha512") return s;
    return {};
}

std::string hexOf(const std::vector<uint8_t>& bytes)
{
    static const char* digits = "0123456789abcdef";
    std::string out;
    out.reserve(bytes.size() * 2);
    for (uint8_t b : bytes) {
        out += digits[b >> 4];
        out += digits[b & 15];
    }
    return out;
}

IncrementalHash::IncrementalHash() = default;

#ifdef _WIN32

namespace {

// One provider per (algorithm, HMAC or not), opened on first use and kept for
// the process: opening one costs far more than a hash, and a provider handle
// may make hashes on any thread.
BCRYPT_ALG_HANDLE provider(const std::string& name, bool hmac)
{
    static std::mutex mu;
    static BCRYPT_ALG_HANDLE handles[5][2] = {};
    static const char* const names[5] = {"md5", "sha1", "sha256", "sha384", "sha512"};
    static const LPCWSTR ids[5] = {BCRYPT_MD5_ALGORITHM, BCRYPT_SHA1_ALGORITHM, BCRYPT_SHA256_ALGORITHM,
                                   BCRYPT_SHA384_ALGORITHM, BCRYPT_SHA512_ALGORITHM};
    int i = 0;
    while (i < 5 && name != names[i]) ++i;
    if (i == 5) return nullptr;
    std::lock_guard<std::mutex> lk(mu);
    BCRYPT_ALG_HANDLE& h = handles[i][hmac ? 1 : 0];
    if (!h && !BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(&h, ids[i], nullptr,
                                                          hmac ? BCRYPT_ALG_HANDLE_HMAC_FLAG : 0)))
        h = nullptr;
    return h;
}

} // namespace

struct IncrementalHash::Impl {
    BCRYPT_HASH_HANDLE hash = nullptr;
    ULONG length = 0;
    ~Impl() { if (hash) BCryptDestroyHash(hash); }
};

std::unique_ptr<IncrementalHash> IncrementalHash::create(const std::string& alg, bool hmac,
                                                         const uint8_t* key, size_t keyLen)
{
    const std::string name = canonicalName(alg);
    BCRYPT_ALG_HANDLE prov = name.empty() ? nullptr : provider(name, hmac);
    if (!prov) return nullptr;
    std::unique_ptr<IncrementalHash> h(new IncrementalHash());
    h->impl_ = std::make_unique<Impl>();
    h->name_ = name;
    DWORD got = 0;
    if (!BCRYPT_SUCCESS(BCryptGetProperty(prov, BCRYPT_HASH_LENGTH, reinterpret_cast<PUCHAR>(&h->impl_->length),
                                          sizeof(ULONG), &got, 0)))
        return nullptr;
    // BCrypt refuses a null secret for an HMAC: an empty key is one byte, length 0.
    uint8_t emptyKey = 0;
    PUCHAR secret = hmac ? const_cast<PUCHAR>(keyLen ? key : &emptyKey) : nullptr;
    if (!BCRYPT_SUCCESS(BCryptCreateHash(prov, &h->impl_->hash, nullptr, 0, secret,
                                         hmac ? static_cast<ULONG>(keyLen) : 0, 0))) {
        h->impl_->hash = nullptr;
        return nullptr;
    }
    return h;
}

bool IncrementalHash::update(const uint8_t* data, size_t len)
{
    if (finished_) return false;
    while (len > 0) {
        const ULONG take = static_cast<ULONG>(std::min<size_t>(len, 1u << 30));
        if (!BCRYPT_SUCCESS(BCryptHashData(impl_->hash, const_cast<PUCHAR>(data), take, 0))) return false;
        data += take;
        len -= take;
    }
    return true;
}

bool IncrementalHash::finish(std::vector<uint8_t>& out)
{
    out.clear();
    if (finished_) return false;
    finished_ = true;
    out.resize(impl_->length);
    if (!BCRYPT_SUCCESS(BCryptFinishHash(impl_->hash, out.data(), impl_->length, 0))) {
        out.clear();
        return false;
    }
    return true;
}

std::unique_ptr<IncrementalHash> IncrementalHash::clone() const
{
    if (finished_) return nullptr;
    std::unique_ptr<IncrementalHash> h(new IncrementalHash());
    h->impl_ = std::make_unique<Impl>();
    h->name_ = name_;
    h->impl_->length = impl_->length;
    if (!BCRYPT_SUCCESS(BCryptDuplicateHash(impl_->hash, &h->impl_->hash, nullptr, 0, 0))) {
        h->impl_->hash = nullptr;
        return nullptr;
    }
    return h;
}

#else  // OpenSSL

namespace {

const EVP_MD* mdOf(const std::string& name)
{
    if (name == "md5") return EVP_md5();
    if (name == "sha1") return EVP_sha1();
    if (name == "sha256") return EVP_sha256();
    if (name == "sha384") return EVP_sha384();
    if (name == "sha512") return EVP_sha512();
    return nullptr;
}

} // namespace

// A plain hash is an EVP digest context; an HMAC is a DigestSign context over
// an HMAC key, as crypto.subtle's sign() makes it.
struct IncrementalHash::Impl {
    EVP_MD_CTX* ctx = nullptr;
    EVP_PKEY* key = nullptr;
    ~Impl()
    {
        if (ctx) EVP_MD_CTX_free(ctx);
        if (key) EVP_PKEY_free(key);
    }
};

std::unique_ptr<IncrementalHash> IncrementalHash::create(const std::string& alg, bool hmac,
                                                         const uint8_t* key, size_t keyLen)
{
    const std::string name = canonicalName(alg);
    const EVP_MD* md = name.empty() ? nullptr : mdOf(name);
    if (!md) return nullptr;
    std::unique_ptr<IncrementalHash> h(new IncrementalHash());
    h->impl_ = std::make_unique<Impl>();
    h->name_ = name;
    h->impl_->ctx = EVP_MD_CTX_new();
    if (!h->impl_->ctx) return nullptr;
    if (!hmac) {
        if (EVP_DigestInit_ex(h->impl_->ctx, md, nullptr) != 1) return nullptr;
        return h;
    }
    uint8_t emptyKey = 0;
    h->impl_->key = EVP_PKEY_new_raw_private_key(EVP_PKEY_HMAC, nullptr, keyLen ? key : &emptyKey, keyLen);
    if (!h->impl_->key) return nullptr;
    if (EVP_DigestSignInit(h->impl_->ctx, nullptr, md, nullptr, h->impl_->key) != 1) return nullptr;
    return h;
}

bool IncrementalHash::update(const uint8_t* data, size_t len)
{
    if (finished_) return false;
    if (len == 0) return true;
    return impl_->key ? EVP_DigestSignUpdate(impl_->ctx, data, len) == 1
                      : EVP_DigestUpdate(impl_->ctx, data, len) == 1;
}

bool IncrementalHash::finish(std::vector<uint8_t>& out)
{
    out.clear();
    if (finished_) return false;
    finished_ = true;
    if (impl_->key) {
        size_t len = 0;
        if (EVP_DigestSignFinal(impl_->ctx, nullptr, &len) != 1) return false;
        out.resize(len);
        if (EVP_DigestSignFinal(impl_->ctx, out.data(), &len) != 1) { out.clear(); return false; }
        out.resize(len);
        return true;
    }
    unsigned int len = 0;
    out.resize(EVP_MAX_MD_SIZE);
    if (EVP_DigestFinal_ex(impl_->ctx, out.data(), &len) != 1) { out.clear(); return false; }
    out.resize(len);
    return true;
}

std::unique_ptr<IncrementalHash> IncrementalHash::clone() const
{
    if (finished_) return nullptr;
    std::unique_ptr<IncrementalHash> h(new IncrementalHash());
    h->impl_ = std::make_unique<Impl>();
    h->name_ = name_;
    h->impl_->ctx = EVP_MD_CTX_new();
    if (!h->impl_->ctx || EVP_MD_CTX_copy_ex(h->impl_->ctx, impl_->ctx) != 1) return nullptr;
    if (impl_->key) {
        if (EVP_PKEY_up_ref(impl_->key) != 1) return nullptr;
        h->impl_->key = impl_->key;
    }
    return h;
}

#endif

IncrementalHash::~IncrementalHash() = default;

// ---------------------------------------------------------------------------
// __brokit_hash: the handles js/crypto_node.js wraps
// ---------------------------------------------------------------------------

namespace {

HostClass g_hashClass;

void hashDtor(void* p)
{
    delete static_cast<IncrementalHash*>(p);
}

Value wrap(std::unique_ptr<IncrementalHash> h)
{
    if (!h) return ev::null();
    return g_hashClass.make(h.release(), hashDtor);
}

// create(alg, hmac, key): a handle, or null for an algorithm there is none of.
Value hashCreate(Value, std::span<const Value> args)
{
    const std::string alg = args.size() > 0 && ev::isString(args[0]) ? ev::toUtf8(args[0]) : std::string();
    const bool hmac = args.size() > 1 && ev::toBool(args[1]);
    const uint8_t* key = nullptr;
    size_t keyLen = 0;
    if (hmac && (args.size() < 3 || !bufferBytes(args[2], &key, &keyLen)))
        return ev::throwTypeError("__brokit_hash.create: an HMAC key must be bytes");
    return wrap(IncrementalHash::create(alg, hmac, key, keyLen));
}

// update(bytes): false once finished.
Value hashUpdate(Value thisVal, std::span<const Value> args)
{
    auto* h = static_cast<IncrementalHash*>(g_hashClass.unwrap(thisVal));
    if (!h) return ev::throwTypeError("update: not a hash");
    const uint8_t* data = nullptr;
    size_t len = 0;
    if (args.empty() || !bufferBytes(args[0], &data, &len)) return ev::throwTypeError("update: data must be bytes");
    return ev::fromBool(h->update(data, len));
}

// digest(): a Uint8Array, or null once finished.
Value hashDigest(Value thisVal, std::span<const Value>)
{
    auto* h = static_cast<IncrementalHash*>(g_hashClass.unwrap(thisVal));
    if (!h) return ev::throwTypeError("digest: not a hash");
    std::vector<uint8_t> out;
    if (!h->finish(out)) return ev::null();
    Value v = ev::createTypedArray(elements::Uint8, static_cast<uint32_t>(out.size()));
    ev::fillTypedArray(v, out);
    return v;
}

Value hashCopy(Value thisVal, std::span<const Value>)
{
    auto* h = static_cast<IncrementalHash*>(g_hashClass.unwrap(thisVal));
    if (!h) return ev::throwTypeError("copy: not a hash");
    return wrap(h->clone());
}

} // namespace

void installCryptoHash()
{
    g_hashClass.install("__BrokitHash", 0, nullptr, [](ObjectBuilder& proto) {
        proto.def("update", 1, hashUpdate);
        proto.def("digest", 0, hashDigest);
        proto.def("copy", 0, hashCopy);
    }, false);

    ObjectBuilder ns;
    ns.def("create", 3, hashCreate);
    ev::setGlobalValue("__brokit_hash", ns.get());

    bronze::embed::runEntry(bronze_crypto_node_main);
}

} // namespace brokit::api
