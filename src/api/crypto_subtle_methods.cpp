// crypto.subtle: the SubtleCrypto methods over the platform's crypto library
// (BCrypt on Windows, OpenSSL's libcrypto elsewhere).
//
//   digest       SHA-1, SHA-256, SHA-384, SHA-512
//   sign/verify  HMAC, RSASSA-PKCS1-v1_5, RSA-PSS, ECDSA, Ed25519
//   encrypt/decrypt, wrapKey/unwrapKey
//                AES-GCM, AES-CBC, AES-CTR, RSA-OAEP, AES-KW (wrap only)
//   deriveBits/deriveKey
//                PBKDF2, HKDF, ECDH, X25519
//   keys         raw, jwk, spki and pkcs8, as each algorithm has them
// Curves are P-256, P-384 and P-521. BCrypt has no Ed25519: there it is an
// algorithm not supported.
//
// GC: every Value this file holds across an allocating embed call lives in an
// ev::Persistent or in the rooted `args` span (embed.h's contract).

#include "api/api.h"
#include "api/arg_reader.h"
#include "api/crypto_subtle_key.h"
#include "api/fs_async.h"
#include "api/host_class.h"
#include "api/object_builder.h"

#include <algorithm>
#include <cstring>
#include <iterator>
#include <memory>
#include <optional>
#include <string>
#include <utility>

namespace brokit::api {

namespace {

using namespace subtle_detail;
using Args = std::span<const Value>;

HostClass g_subtleClass;

// ---- promises --------------------------------------------------------------------
//
// A SubtleCrypto method never throws: every failure rejects its promise.

Value rejected(const Failure& f)
{
    ev::Persistent p{ev::createPromise()};
    ev::Persistent err{makeErrorValue(f)};
    ev::rejectPromise(p.get(), err.get());
    return p.get();
}

// `v` must be fresh (nothing allocated since it was produced): it is rooted
// before the promise is.
Value resolved(Value v)
{
    ev::Persistent value{v};
    ev::Persistent p{ev::createPromise()};
    ev::resolvePromise(p.get(), value.get());
    return p.get();
}

Value bufferOf(const Bytes& bytes)
{
    return ev::createArrayBuffer(std::span<const uint8_t>(bytes));
}

// A method's body, which returns what the promise resolves with.
template <Value (*Body)(Args)>
Value method(Value, Args args)
{
    try {
        return resolved(Body(args));
    } catch (const Failure& f) {
        return rejected(f);
    }
}

void checkKey(const CryptoKeyData& key, const Algorithm& algo, Usage usage, const char* usageName)
{
    if (key.name != algo.name) fail("InvalidAccessError", "the algorithm is not the key's (" + key.name + ")");
    if (!(key.usages & usage)) fail("InvalidAccessError", std::string("the key does not have the '") + usageName + "' usage");
}

const CryptoKeyData& needKey(Value v, const char* what)
{
    const CryptoKeyData* key = keyOf(v);
    if (!key) failType(std::string(what) + " is not a CryptoKey");
    return *key;
}

// ---- encryption, shared with key wrapping --------------------------------------------

Bytes runGcm(Dir dir, Value params, const CryptoKeyData& key, const Bytes& data)
{
    const ev::Persistent p{params};
    const Bytes iv = needBytesMember(p.get(), "iv");
    const Bytes aad = hasMember(p.get(), "additionalData") ? needBytesMember(p.get(), "additionalData") : Bytes{};
    const uint32_t tagBits = uintMember(p.get(), "tagLength", 255).value_or(128);
    if (iv.empty()) fail("OperationError", "the AES-GCM iv must not be empty");
    static constexpr uint32_t kTagBits[] = {32, 64, 96, 104, 112, 120, 128};
    if (std::find(std::begin(kTagBits), std::end(kTagBits), tagBits) == std::end(kTagBits))
        fail("OperationError", "not an AES-GCM tagLength");
    const size_t tagLen = tagBits / 8;
    uint8_t tag[16] = {};
    Bytes out;
    if (dir == Dir::Encrypt) {
        if (!aesGcm(dir, key.raw, iv, data.data(), data.size(), aad, tag, 16, out))
            fail("OperationError", "AES-GCM encryption failed");
        out.insert(out.end(), tag, tag + tagLen);  // a truncated tag is the full one's leading bytes
        return out;
    }
    if (data.size() < tagLen) fail("OperationError", "the ciphertext is shorter than its tag");
    const size_t size = data.size() - tagLen;
    std::memcpy(tag, data.data() + size, tagLen);
    if (!aesGcm(dir, key.raw, iv, data.data(), size, aad, tag, tagLen, out))
        fail("OperationError", "AES-GCM decryption failed (wrong key, iv, or tampered data)");
    return out;
}

Bytes runCipher(Dir dir, Value params, const Algorithm& algo, const CryptoKeyData& key, const Bytes& data)
{
    if (algo.name == "AES-GCM") return runGcm(dir, params, key, data);
    const ev::Persistent p{params};
    Bytes out;
    if (algo.name == "AES-CBC") {
        const Bytes iv = needBytesMember(p.get(), "iv");
        if (iv.size() != 16) fail("OperationError", "the AES-CBC iv must be 16 bytes");
        if (dir == Dir::Decrypt && (data.empty() || data.size() % 16 != 0))
            fail("OperationError", "AES-CBC ciphertext must be a whole number of blocks");
        if (!aesCbc(dir, key.raw, iv, data.data(), data.size(), out)) fail("OperationError", "AES-CBC failed");
        return out;
    }
    if (algo.name == "AES-CTR") {
        const Bytes counter = needBytesMember(p.get(), "counter");
        const uint32_t length = needUintMember(p.get(), "length", 255);
        if (counter.size() != 16) fail("OperationError", "the AES-CTR counter must be 16 bytes");
        if (length < 1 || length > 128) fail("OperationError", "the AES-CTR length must be 1 to 128");
        if (!aesCtr(key.raw, counter, static_cast<int>(length), data.data(), data.size(), out))
            fail("OperationError", "AES-CTR failed (counter space exhausted?)");
        return out;
    }
    // RSA-OAEP. The key's usages already make it the half this needs.
    const Bytes label = hasMember(p.get(), "label") ? needBytesMember(p.get(), "label") : Bytes{};
    const bool ok = dir == Dir::Encrypt ? asym::rsaEncryptOaep(key.pair, key.hash, label, data, out)
                                        : asym::rsaDecryptOaep(key.pair, key.hash, label, data, out);
    if (!ok)
        fail("OperationError", dir == Dir::Encrypt ? "RSA-OAEP encryption failed (is the data too long for the key?)"
                                                   : "RSA-OAEP decryption failed");
    return out;
}

template <Dir D>
Value cipher(Args a)
{
    const Algorithm algo = readAlgorithm(argAt(a, 0), Op::Encrypt);
    const CryptoKeyData& key = needKey(argAt(a, 1), "key");
    const Bytes data = needBytes(argAt(a, 2), "data");
    if (D == Dir::Encrypt) checkKey(key, algo, kEncrypt, "encrypt");
    else checkKey(key, algo, kDecrypt, "decrypt");
    return bufferOf(runCipher(D, argAt(a, 0), algo, key, data));
}

// ---- digest, sign, verify ----------------------------------------------------------------

Bytes hashOf(const std::string& hash, const Bytes& data)
{
    Bytes out;
    if (!digest(hash, data.data(), data.size(), out)) fail("OperationError", "the digest failed");
    return out;
}

Value subtleDigest(Args a)
{
    const Algorithm algo = readAlgorithm(argAt(a, 0), Op::Digest);
    return bufferOf(hashOf(algo.name, needBytes(argAt(a, 1), "data")));
}

struct Signing {
    Algorithm algo;
    asym::RsaPadding padding = asym::RsaPadding::Pkcs1;
    size_t salt = 0;
};

Signing readSigning(Value v)
{
    const ev::Persistent params{v};
    Signing s;
    s.algo = readAlgorithm(params.get(), Op::Sign);
    if (s.algo.name == "RSA-PSS") {
        s.padding = asym::RsaPadding::Pss;
        s.salt = needUintMember(params.get(), "saltLength");
    }
    return s;
}

Bytes macOf(const CryptoKeyData& key, const Bytes& data)
{
    Bytes mac;
    if (!hmac(key.hash, key.raw, data.data(), data.size(), mac)) fail("OperationError", "HMAC failed");
    return mac;
}

Value subtleSign(Args a)
{
    const Signing s = readSigning(argAt(a, 0));
    const CryptoKeyData& key = needKey(argAt(a, 1), "key");
    const Bytes data = needBytes(argAt(a, 2), "data");
    checkKey(key, s.algo, kSign, "sign");
    if (key.name == "HMAC") return bufferOf(macOf(key, data));
    Bytes sig;
    bool ok = false;
    if (key.name == "Ed25519") ok = asym::ed25519Sign(key.pair, data, sig);
    else if (key.name == "ECDSA") ok = asym::ecdsaSign(key.pair, hashOf(s.algo.hash, data), sig);
    else ok = asym::rsaSign(key.pair, s.padding, key.hash, s.salt, hashOf(key.hash, data), sig);
    if (!ok) fail("OperationError", key.name + " signing failed");
    return bufferOf(sig);
}

Value subtleVerify(Args a)
{
    const Signing s = readSigning(argAt(a, 0));
    const CryptoKeyData& key = needKey(argAt(a, 1), "key");
    const Bytes sig = needBytes(argAt(a, 2), "signature");
    const Bytes data = needBytes(argAt(a, 3), "data");
    checkKey(key, s.algo, kVerify, "verify");
    bool good = false;
    if (key.name == "HMAC") {
        const Bytes mac = macOf(key, data);
        uint8_t diff = sig.size() == mac.size() ? 0 : 1;
        for (size_t i = 0; i < std::min(sig.size(), mac.size()); i++) diff |= static_cast<uint8_t>(sig[i] ^ mac[i]);
        good = diff == 0;
    } else if (key.name == "Ed25519") {
        good = asym::ed25519Verify(key.pair, data, sig);
    } else if (key.name == "ECDSA") {
        good = asym::ecdsaVerify(key.pair, hashOf(s.algo.hash, data), sig);
    } else {
        good = asym::rsaVerify(key.pair, s.padding, key.hash, s.salt, hashOf(key.hash, data), sig);
    }
    return ev::fromBool(good);
}

// ---- derivation ------------------------------------------------------------------------------

// The derive bits operation. No length is the whole shared secret, and an
// error for the two derivations that have no length of their own.
Bytes derive(Value params, const Algorithm& algo, const CryptoKeyData& base, std::optional<uint32_t> length)
{
    const ev::Persistent p{params};
    Bytes out;
    if (algo.name == "ECDH" || algo.name == "X25519") {
        if (!ev::isObject(p.get())) failType(algo.name + " needs 'public'");
        const ev::Persistent peerValue{ev::getProperty(p.get(), "public")};
        const CryptoKeyData& peer = needKey(peerValue.get(), "the algorithm's 'public'");
        if (peer.type != KeyType::Public) fail("InvalidAccessError", "the algorithm's 'public' is not a public key");
        if (peer.name != base.name || peer.pair.curve != base.pair.curve)
            fail("InvalidAccessError", "the two keys are not of one algorithm and curve");
        if (!asym::agree(base.pair, peer.pair, out)) fail("OperationError", "the keys have no shared secret");
        if (!length) return out;
        if (*length > out.size() * 8) fail("OperationError", "length is more than the shared secret has");
        out.resize((static_cast<size_t>(*length) + 7) / 8);
        if (*length % 8) out.back() &= static_cast<uint8_t>(0xFF << (8 - *length % 8));
        return out;
    }
    const Bytes salt = needBytesMember(p.get(), "salt");
    const uint32_t iterations = algo.name == "PBKDF2" ? needUintMember(p.get(), "iterations") : 0;
    const Bytes info = algo.name == "HKDF" ? needBytesMember(p.get(), "info") : Bytes{};
    if (!length) fail("OperationError", algo.name + " needs a length");
    if (*length % 8) fail("OperationError", "length must be a multiple of 8");
    if (static_cast<double>(*length) > kMaxKeyBits) fail("OperationError", "length is too large");
    const size_t size = *length / 8;
    if (algo.name == "PBKDF2") {
        if (iterations < 1 || iterations > 0x7FFFFFFFu) fail("OperationError", "PBKDF2 iterations out of range");
        if (size && !pbkdf2(algo.hash, base.raw, salt, iterations, size, out)) fail("OperationError", "PBKDF2 failed");
        return out;
    }
    if (size && !hkdf(algo.hash, base.raw, salt, info, size, out))
        fail("OperationError", "HKDF failed (length too long for the hash?)");
    return out;
}

Value subtleDeriveBits(Args a)
{
    std::optional<uint32_t> length;
    const Value lengthArg = argAt(a, 2);
    if (!ev::isUndefined(lengthArg) && !ev::isNull(lengthArg)) length = enforceRange(lengthArg, 0xFFFFFFFFu, "length");
    const Algorithm algo = readAlgorithm(argAt(a, 0), Op::Derive);
    const CryptoKeyData& base = needKey(argAt(a, 1), "baseKey");
    checkKey(base, algo, kDeriveBits, "deriveBits");
    return bufferOf(derive(argAt(a, 0), algo, base, length));
}

// The get key length operation; none for the derivations, whose keys may be of
// any length.
std::optional<uint32_t> keyLength(Value type, const Algorithm& algo)
{
    if (isAes(algo.name)) {
        const uint32_t bits = needUintMember(type, "length", 0xFFFF);
        if (bits != 128 && bits != 192 && bits != 256) fail("OperationError", "AES length must be 128, 192 or 256");
        return bits;
    }
    if (algo.name == "HMAC") {
        const std::optional<uint32_t> bits = uintMember(type, "length");
        if (!bits) return static_cast<uint32_t>(hashBlockBits(algo.hash));
        if (*bits == 0) failType("HMAC length must not be 0");
        return bits;
    }
    return std::nullopt;
}

Value subtleDeriveKey(Args a)
{
    const Algorithm algo = readAlgorithm(argAt(a, 0), Op::Derive);
    const Algorithm derived = readAlgorithm(argAt(a, 2), Op::Import);
    const Algorithm sized = readAlgorithm(argAt(a, 2), Op::KeyLength);
    const CryptoKeyData& base = needKey(argAt(a, 1), "baseKey");
    const bool extractable = ev::toBool(argAt(a, 3));
    const uint32_t usages = readUsages(argAt(a, 4));
    checkKey(base, algo, kDeriveKey, "deriveKey");
    const std::optional<uint32_t> length = keyLength(argAt(a, 2), sized);
    Bytes secret = derive(argAt(a, 0), algo, base, length);
    return makeCryptoKey(importBytes("raw", std::move(secret), derived, argAt(a, 2), extractable, usages));
}

// ---- importKey, exportKey, wrapKey, unwrapKey ----------------------------------------------------

Value subtleImportKey(Args a)
{
    const std::string format = readFormat(argAt(a, 0));
    const Algorithm algo = readAlgorithm(argAt(a, 2), Op::Import);
    const bool extractable = ev::toBool(argAt(a, 3));
    const uint32_t usages = readUsages(argAt(a, 4));
    return makeCryptoKey(importKey(format, argAt(a, 1), algo, argAt(a, 2), extractable, usages));
}

Value subtleExportKey(Args a)
{
    const std::string format = readFormat(argAt(a, 0));
    const CryptoKeyData& key = needKey(argAt(a, 1), "key");
    checkExportable(key);
    return format == "jwk" ? exportJwk(key) : bufferOf(exportBytes(format, key));
}

// wrapKey(format, key, wrappingKey, wrapAlgorithm)
Value subtleWrapKey(Args a)
{
    const std::string format = readFormat(argAt(a, 0));
    const Algorithm algo = readAlgorithm(argAt(a, 3), Op::Wrap);
    const CryptoKeyData& key = needKey(argAt(a, 1), "key");
    const CryptoKeyData& wrapping = needKey(argAt(a, 2), "wrappingKey");
    checkKey(wrapping, algo, kWrapKey, "wrapKey");
    checkExportable(key);
    const Bytes plain = exportBytes(format, key);
    if (algo.name != "AES-KW") return bufferOf(runCipher(Dir::Encrypt, argAt(a, 3), algo, wrapping, plain));
    Bytes out;
    if (!aesKwWrap(wrapping.raw, plain, out))
        fail("OperationError", "AES-KW needs key data that is a multiple of 8 bytes (16 or more)");
    return bufferOf(out);
}

// unwrapKey(format, wrappedKey, unwrappingKey, unwrapAlgorithm,
//           unwrappedKeyAlgorithm, extractable, keyUsages)
Value subtleUnwrapKey(Args a)
{
    const std::string format = readFormat(argAt(a, 0));
    const Bytes wrapped = needBytes(argAt(a, 1), "wrappedKey");
    const Algorithm algo = readAlgorithm(argAt(a, 3), Op::Wrap);
    const Algorithm keyAlgo = readAlgorithm(argAt(a, 4), Op::Import);
    const CryptoKeyData& unwrapping = needKey(argAt(a, 2), "unwrappingKey");
    const bool extractable = ev::toBool(argAt(a, 5));
    const uint32_t usages = readUsages(argAt(a, 6));
    checkKey(unwrapping, algo, kUnwrapKey, "unwrapKey");
    Bytes plain;
    if (algo.name != "AES-KW") plain = runCipher(Dir::Decrypt, argAt(a, 3), algo, unwrapping, wrapped);
    else if (!aesKwUnwrap(unwrapping.raw, wrapped, plain)) fail("OperationError", "the AES-KW integrity check failed");
    return makeCryptoKey(importBytes(format, std::move(plain), keyAlgo, argAt(a, 4), extractable, usages));
}

// ---- generateKey ---------------------------------------------------------------------------------

Value makePair(const Algorithm& algo, asym::Key pair, bool extractable, uint32_t usages)
{
    auto pub = std::make_unique<CryptoKeyData>();
    pub->type = KeyType::Public;
    pub->name = algo.name;
    pub->hash = algo.hash;
    pub->extractable = true;
    pub->usages = usages & allowedUsages(algo.name, KeyType::Public);
    pub->pair.kind = pair.kind;
    pub->pair.curve = pair.curve;
    pub->pair.n = pair.n;
    pub->pair.e = pair.e;
    pub->pair.x = pair.x;
    pub->pair.y = pair.y;
    auto priv = std::make_unique<CryptoKeyData>();
    priv->type = KeyType::Private;
    priv->name = algo.name;
    priv->hash = algo.hash;
    priv->extractable = extractable;
    priv->usages = usages & allowedUsages(algo.name, KeyType::Private);
    priv->pair = std::move(pair);
    ObjectBuilder out;
    out.set("publicKey", makeCryptoKey(std::move(pub)));
    out.set("privateKey", makeCryptoKey(std::move(priv)));
    return out.get();
}

Value generateSecret(const Algorithm& algo, Value params, bool extractable, uint32_t usages)
{
    auto key = std::make_unique<CryptoKeyData>();
    uint32_t bits = 0;
    if (algo.name == "HMAC") {
        bits = uintMember(params, "length").value_or(static_cast<uint32_t>(hashBlockBits(algo.hash)));
        if (bits == 0 || static_cast<double>(bits) > kMaxKeyBits) fail("OperationError", "HMAC length out of range");
        key->bits = bits;
    } else {
        bits = needUintMember(params, "length", 0xFFFF);
        if (bits != 128 && bits != 192 && bits != 256) fail("OperationError", "AES length must be 128, 192 or 256");
    }
    if (usages == 0) fail("SyntaxError", "a secret key needs at least one usage");
    key->raw.resize((static_cast<size_t>(bits) + 7) / 8);
    if (!fillRandom(key->raw.data(), key->raw.size())) fail("OperationError", "the system's random numbers failed");
    if (bits % 8) key->raw.back() &= static_cast<uint8_t>(0xFF << (8 - bits % 8));
    key->name = algo.name;
    key->hash = algo.hash;
    key->extractable = extractable;
    key->usages = usages;
    return makeCryptoKey(std::move(key));
}

// RSA's primes take from milliseconds to seconds to find, so they are looked
// for on the pool fs uses, and in place only where nothing pumps that.
Value generateRsa(const Algorithm& algo, uint32_t bits, Bytes e, bool extractable, uint32_t usages)
{
    static const Failure kFailed{"OperationError", "RSA key generation failed (modulusLength or publicExponent)"};
    if (!ev::isFunction(ev::getGlobal("__brokit_fs_async_tick"))) {
        asym::Key pair;
        if (!asym::generateRsa(bits, e, pair)) throw kFailed;
        return resolved(makePair(algo, std::move(pair), extractable, usages));
    }
    return runOnPool([=]() -> PoolSettle {
        auto pair = std::make_shared<asym::Key>();
        const bool ok = asym::generateRsa(bits, e, *pair);
        return [=](ev::Persistent& promise) {
            if (ok) {
                const ev::Persistent keys{makePair(algo, std::move(*pair), extractable, usages)};
                ev::resolvePromise(promise.get(), keys.get());
            } else {
                const ev::Persistent err{makeErrorValue(kFailed)};
                ev::rejectPromise(promise.get(), err.get());
            }
        };
    });
}

// Answers the promise itself, unlike the other methods' bodies.
Value generateKeyPromise(Args a)
{
    const Algorithm algo = readAlgorithm(argAt(a, 0), Op::Generate);
    const bool extractable = ev::toBool(argAt(a, 1));
    const uint32_t usages = readUsages(argAt(a, 2));
    const uint32_t privUsages = allowedUsages(algo.name, KeyType::Private);
    if (usages & ~(privUsages | allowedUsages(algo.name, KeyType::Public)))
        fail("SyntaxError", "the usages are not valid for " + algo.name);
    if (!isAsymmetric(algo.name)) return resolved(generateSecret(algo, argAt(a, 0), extractable, usages));

    uint32_t bits = 0;
    Bytes e;
    if (isRsa(algo.name)) {
        bits = needUintMember(argAt(a, 0), "modulusLength");
        e = needBytesMember(argAt(a, 0), "publicExponent");
        e.erase(e.begin(), std::find_if(e.begin(), e.end(), [](uint8_t b) { return b != 0; }));
        if (e.empty() || !(e.back() & 1) || e == Bytes{1}) fail("OperationError", "not an RSA publicExponent");
    }
    if (!(usages & privUsages)) fail("SyntaxError", "the private key needs at least one usage");
    if (isRsa(algo.name)) return generateRsa(algo, bits, std::move(e), extractable, usages);
    asym::Key pair;
    const bool ok = isEc(algo.name) ? asym::generateEc(algo.curve, pair)
                                    : asym::generateOkp(algo.name == "Ed25519" ? asym::Kind::Ed25519 : asym::Kind::X25519, pair);
    if (!ok) fail("OperationError", algo.name + " key generation failed");
    return resolved(makePair(algo, std::move(pair), extractable, usages));
}

Value subtleGenerateKey(Value, Args a)
{
    try {
        return generateKeyPromise(a);
    } catch (const Failure& f) {
        return rejected(f);
    }
}

} // namespace

// The registry's text form is not offered: it would show a program the
// material of a key that is not extractable.
void registerCryptoKeyClone()
{
    const ev::Persistent registry{ev::getGlobal("__brokitPlatformObjects")};
    if (!ev::isObject(registry.get())) return;
    const ev::Persistent add{ev::getProperty(registry.get(), "register")};
    if (!ev::isFunction(add.get())) return;
    ObjectBuilder kind;
    kind.set("name", "CryptoKey");
    kind.def("is", 1, [](Value, Args a) -> Value { return ev::fromBool(keyOf(argAt(a, 0)) != nullptr); });
    kind.def("write", 1, [](Value, Args a) -> Value { return argAt(a, 0); });
    kind.def("read", 1, [](Value, Args a) -> Value {
        const CryptoKeyData* key = keyOf(argAt(a, 0));
        if (!key) return throwDOMException("a CryptoKey cannot be made of text", "DataCloneError");
        return makeCryptoKey(std::make_unique<CryptoKeyData>(*key));
    });
    const Value arg = kind.get();
    ev::call(add.get(), registry.get(), std::span<const Value>(&arg, 1));
}

void installSubtleCrypto()
{
    // CryptoKey and SubtleCrypto are interface objects only: neither is
    // constructible from script, but both are globals (the manifest names
    // them) and instanceof works against them.
    installCryptoKeyClass();
    g_subtleClass.install("SubtleCrypto", 0, nullptr, [](ObjectBuilder& proto) {
        proto.def("digest", 2, method<subtleDigest>);
        proto.def("importKey", 5, method<subtleImportKey>);
        proto.def("exportKey", 2, method<subtleExportKey>);
        proto.def("generateKey", 3, subtleGenerateKey);
        proto.def("sign", 3, method<subtleSign>);
        proto.def("verify", 4, method<subtleVerify>);
        proto.def("encrypt", 3, method<cipher<Dir::Encrypt>>);
        proto.def("decrypt", 3, method<cipher<Dir::Decrypt>>);
        proto.def("deriveBits", 2, method<subtleDeriveBits>);
        proto.def("deriveKey", 5, method<subtleDeriveKey>);
        proto.def("wrapKey", 4, method<subtleWrapKey>);
        proto.def("unwrapKey", 7, method<subtleUnwrapKey>);
    });

    ev::Persistent subtle{g_subtleClass.make(nullptr, [](void*) {})};
    ev::Persistent crypto{ev::getGlobal("crypto")};
    if (!ev::isObject(crypto.get())) {
        crypto.set(ev::createObject());
        ev::setGlobalValue("crypto", crypto.get(), ev::GlobalKind::Readonly);
    }
    // An own property, not an assignment: a runtime whose builtin Crypto has
    // a `subtle` getter (bronze's) refuses the assignment, and its
    // SubtleCrypto (fewer algorithms) would answer where this one is
    // installed. Read-only, as the attribute is.
    crypto.set(ev::defineProperty(crypto.get(), "subtle", subtle.get(),
                                  ev::PropertyAttributes{false, true, true}));
}

} // namespace brokit::api
