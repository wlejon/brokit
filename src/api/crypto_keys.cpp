// The native half of require('crypto')'s keys, ciphers and key derivation:
// __brokit_keys, over crypto_asym.h, crypto_cipher.h and what crypto.subtle
// runs. js/node_crypto_keys.js and js/node_crypto_cipher.js make Node's
// objects of it, and check what they are given.
//
// Bytes come in as any BufferSource and go out as a Uint8Array. A call that
// fails answers null, and one this platform's library cannot do answers false.

#include "api/api.h"
#include "api/arg_reader.h"
#include "api/crypto_asym.h"
#include "api/crypto_cipher.h"
#include "api/crypto_subtle_internal.h"
#include "api/crypto_subtle_key.h"
#include "api/fs_async.h"
#include "api/host_class.h"
#include "api/node_natives.h"
#include "api/object_builder.h"

#include <algorithm>
#include <functional>
#include <memory>
#include <string>
#include <utility>

#ifndef _WIN32
#include <openssl/evp.h>
#endif

namespace brokit::api {

namespace {

using asym::Bytes;
using asym::Key;
using asym::Kind;
using Args = std::span<const Value>;

HostClass g_keyClass;
HostClass g_cipherClass;

Bytes bytesAt(Args a, size_t i)
{
    const uint8_t* data = nullptr;
    size_t size = 0;
    if (i < a.size() && bufferBytes(a[i], &data, &size) && size) return Bytes(data, data + size);
    return {};
}

Value bytesValue(const Bytes& b)
{
    const Value v = ev::createTypedArray(elements::Uint8, static_cast<uint32_t>(b.size()));
    ev::fillTypedArray(v, std::span<const uint8_t>(b));
    return v;
}

Value bytesOrNull(bool ok, const Bytes& b)
{
    return ok ? bytesValue(b) : ev::null();
}

Value wrap(Key k)
{
    return g_keyClass.make(new Key(std::move(k)), [](void* p) { delete static_cast<Key*>(p); });
}

Key& needKey(Args a, size_t i)
{
    Key* k = i < a.size() ? static_cast<Key*>(g_keyClass.unwrap(a[i])) : nullptr;
    if (!k) ev::throwTypeError("__brokit_keys: not a key");
    return *k;
}

const char* kindName(Kind k)
{
    switch (k) {
    case Kind::Rsa: return "rsa";
    case Kind::Ec: return "ec";
    case Kind::Ed25519: return "ed25519";
    case Kind::X25519: return "x25519";
    }
    return "";
}

bool kindNamed(const std::string& name, Kind& out)
{
    for (Kind k : {Kind::Rsa, Kind::Ec, Kind::Ed25519, Kind::X25519}) {
        if (name != kindName(k)) continue;
        out = k;
        return true;
    }
    return false;
}

void dropZeros(Bytes& b)
{
    b.erase(b.begin(), std::find_if(b.begin(), b.end(), [](uint8_t v) { return v != 0; }));
}

// A key read from outside: the handle, null for a bad one, false for a kind
// there is no doing here.
Value finished(bool read, Key k)
{
    if (!read) return ev::null();
    if (!asym::supported(k.kind)) return ev::fromBool(false);
    return asym::complete(k) ? wrap(std::move(k)) : ev::null();
}

// ---- keys -----------------------------------------------------------------------

Value supported(Value, Args a)
{
    Kind kind{};
    return ev::fromBool(kindNamed(strAt(a, 0), kind) && asym::supported(kind));
}

// fromDer(format, bytes): "spki", "pkcs8", "pkcs1-public", "pkcs1-private" or "sec1"
Value fromDer(Value, Args a)
{
    const std::string format = strAt(a, 0);
    const Bytes der = bytesAt(a, 1);
    Key k;
    const bool read = format == "spki"            ? asym::decodeSpki(der, k)
                      : format == "pkcs8"         ? asym::decodePkcs8(der, k)
                      : format == "pkcs1-public"  ? asym::decodeRsaPublic(der, k)
                      : format == "pkcs1-private" ? asym::decodeRsaPrivate(der, k)
                      : format == "sec1"          ? asym::decodeEcPrivate(der, asym::Curve::None, k)
                                                  : false;
    return finished(read, std::move(k));
}

// toDer(key, format), in the same formats
Value toDer(Value, Args a)
{
    const Key& k = needKey(a, 0);
    const std::string format = strAt(a, 1);
    const bool rsa = k.kind == Kind::Rsa;
    if (format == "spki") return bytesValue(asym::encodeSpki(k));
    if (format == "pkcs1-public" && rsa) return bytesValue(asym::encodeRsaPublic(k));
    if (!k.priv) return ev::null();
    if (format == "pkcs8") return bytesValue(asym::encodePkcs8(k));
    if (format == "pkcs1-private" && rsa) return bytesValue(asym::encodeRsaPrivate(k));
    if (format == "sec1" && k.kind == Kind::Ec) return bytesValue(asym::encodeEcPrivate(k, true));
    return ev::null();
}

// fromParts(kind, curve, private, { n, e, d, p, q, dp, dq, qi, x, y }): a JWK's
// members as bytes. `d` is an elliptic key's scalar too.
Value fromParts(Value, Args a)
{
    Key k;
    if (!kindNamed(strAt(a, 0), k.kind)) return ev::null();
    k.curve = asym::curveNamed(strAt(a, 1));
    k.priv = boolAt(a, 2);
    if (k.kind == Kind::Ec && k.curve == asym::Curve::None) return ev::fromBool(false);
    if (a.size() < 4 || !ev::isObject(a[3])) return ev::null();
    const ev::Persistent parts{a[3]};
    auto part = [&parts](const char* name) {
        const Value v = ev::getProperty(parts.get(), name);
        return bytesAt(Args(&v, 1), 0);
    };
    if (k.kind == Kind::Rsa) {
        k.n = part("n");
        k.e = part("e");
        if (k.priv) {
            k.d = part("d");
            k.p = part("p");
            k.q = part("q");
            k.dp = part("dp");
            k.dq = part("dq");
            k.qi = part("qi");
        }
        for (Bytes* b : {&k.n, &k.e, &k.d, &k.p, &k.q, &k.dp, &k.dq, &k.qi}) dropZeros(*b);
    } else {
        k.x = part("x");
        k.y = part("y");
        if (k.priv) k.s = part("d");
    }
    return finished(true, std::move(k));
}

Value toParts(Value, Args a)
{
    const Key k = needKey(a, 0);  // (a copy: every property allocates)
    ObjectBuilder out;
    auto put = [&out](const char* name, const Bytes& b) {
        if (b.empty()) return;
        const ev::Persistent v{bytesValue(b)};
        out.set(name, v.get());
    };
    put("n", k.n);
    put("e", k.e);
    put("d", k.kind == Kind::Rsa ? k.d : k.s);
    put("p", k.p);
    put("q", k.q);
    put("dp", k.dp);
    put("dq", k.dq);
    put("qi", k.qi);
    put("x", k.x);
    put("y", k.y);
    return out.get();
}

Value info(Value, Args a)
{
    const Key& k = needKey(a, 0);
    const Kind kind = k.kind;
    const bool priv = k.priv;
    const std::string curve = asym::curveName(k.curve);
    const double bits = static_cast<double>(asym::modulusBits(k));
    ObjectBuilder out;
    out.set("kind", kindName(kind));
    out.set("curve", curve);
    out.set("priv", priv);
    out.set("bits", bits);
    return out.get();
}

Value publicOf(Value, Args a)
{
    const Key& k = needKey(a, 0);
    Key pub;
    pub.kind = k.kind;
    pub.curve = k.curve;
    pub.n = k.n;
    pub.e = k.e;
    pub.x = k.x;
    pub.y = k.y;
    return wrap(std::move(pub));
}

// fromPoint(curve, bytes): an EC public key from SEC1's form of its point
Value fromPoint(Value, Args a)
{
    const asym::Curve curve = asym::curveNamed(strAt(a, 0));
    const Bytes point = bytesAt(a, 1);
    Key k;
    const bool read = asym::decodePoint(curve, point.data(), point.size(), k);
    return finished(read, std::move(k));
}

// ---- work for another thread ---------------------------------------------------------

// Run `work` where the calling thread is not held up, and settle a promise
// with what `result` makes of it back on this thread. In place where nothing
// pumps the pool.
Value inBackground(std::function<bool()> work, std::function<Value(bool)> result)
{
    if (!ev::isFunction(ev::getGlobal("__brokit_fs_async_tick"))) {
        const bool ok = work();
        const ev::Persistent promise{ev::createPromise()};
        const ev::Persistent v{result(ok)};
        ev::resolvePromise(promise.get(), v.get());
        return promise.get();
    }
    return runOnPool([work = std::move(work), result = std::move(result)]() -> PoolSettle {
        const bool ok = work();
        return [ok, result](ev::Persistent& promise) {
            const ev::Persistent v{result(ok)};
            ev::resolvePromise(promise.get(), v.get());
        };
    });
}

Value bytesWork(bool background, std::function<bool(Bytes&)> work)
{
    auto out = std::make_shared<Bytes>();
    if (background)
        return inBackground([out, work = std::move(work)] { return work(*out); },
                            [out](bool ok) { return bytesOrNull(ok, *out); });
    const bool ok = work(*out);
    return bytesOrNull(ok, *out);
}

// generate(kind, curve or modulus bits, public exponent, background)
Value generate(Value, Args a)
{
    Kind kind{};
    if (!kindNamed(strAt(a, 0), kind)) return ev::null();
    if (!asym::supported(kind)) return ev::fromBool(false);
    const uint32_t bits = kind == Kind::Rsa ? u32At(a, 1) : 0;
    const asym::Curve curve = kind == Kind::Ec ? asym::curveNamed(strAt(a, 1)) : asym::Curve::None;
    Bytes e = bytesAt(a, 2);
    dropZeros(e);
    auto key = std::make_shared<Key>();
    auto work = [=]() -> bool {
        if (kind == Kind::Rsa) return asym::generateRsa(bits, e, *key);
        if (kind == Kind::Ec) return asym::generateEc(curve, *key);
        return asym::generateOkp(kind, *key);
    };
    auto result = [key](bool ok) -> Value { return ok ? wrap(std::move(*key)) : ev::null(); };
    if (boolAt(a, 3)) return inBackground(work, result);
    const bool ok = work();
    return result(ok);
}

// ---- using keys ------------------------------------------------------------------------

// The PSS salt of a signature that does not say: the digest's length, the
// longest there is room for, or any other.
bool verifyAnySalt(const Key& k, const std::string& hash, const Bytes& digest, const Bytes& sig)
{
    const size_t em = (asym::modulusBits(k) + 6) / 8;  // (one bit less than the modulus, rounded up to bytes)
    if (em < digest.size() + 2) return false;
    const size_t most = em - digest.size() - 2;
    auto good = [&](size_t salt) { return asym::rsaVerify(k, asym::RsaPadding::Pss, hash, salt, digest, sig); };
    if (digest.size() <= most && good(digest.size())) return true;
    if (good(most)) return true;
    for (size_t salt = 0; salt < most; ++salt)
        if (salt != digest.size() && good(salt)) return true;
    return false;
}

// sign(key, hash, salt, data): `data` is the digest by `hash`, or for Ed25519
// the message; a salt of -1 is PKCS#1 v1.5. An ECDSA signature is r then s.
Value sign(Value, Args a)
{
    const Key& k = needKey(a, 0);
    const std::string hash = strAt(a, 1);
    const double salt = numAt(a, 2);
    const Bytes data = bytesAt(a, 3);
    if (!k.priv) return ev::null();
    Bytes sig;
    bool ok = false;
    switch (k.kind) {
    case Kind::Rsa:
        ok = asym::rsaSign(k, salt < 0 ? asym::RsaPadding::Pkcs1 : asym::RsaPadding::Pss, hash, saturateU32(salt), data,
                           sig);
        break;
    case Kind::Ec: ok = asym::ecdsaSign(k, data, sig); break;
    case Kind::Ed25519: ok = asym::ed25519Sign(k, data, sig); break;
    case Kind::X25519: break;
    }
    return bytesOrNull(ok, sig);
}

// verify(key, hash, salt, data, signature); a salt of -2 is any
Value verify(Value, Args a)
{
    const Key& k = needKey(a, 0);
    const std::string hash = strAt(a, 1);
    const double salt = numAt(a, 2);
    const Bytes data = bytesAt(a, 3);
    const Bytes sig = bytesAt(a, 4);
    bool ok = false;
    switch (k.kind) {
    case Kind::Rsa:
        ok = salt == -2 ? verifyAnySalt(k, hash, data, sig)
                        : asym::rsaVerify(k, salt < 0 ? asym::RsaPadding::Pkcs1 : asym::RsaPadding::Pss, hash,
                                          saturateU32(salt), data, sig);
        break;
    case Kind::Ec: ok = asym::ecdsaVerify(k, data, sig); break;
    case Kind::Ed25519: ok = asym::ed25519Verify(k, data, sig); break;
    case Kind::X25519: break;
    }
    return ev::fromBool(ok);
}

// oaep(key, encrypt, hash, label, data)
Value oaep(Value, Args a)
{
    const Key& k = needKey(a, 0);
    const bool encrypt = boolAt(a, 1);
    const std::string hash = strAt(a, 2);
    const Bytes label = bytesAt(a, 3);
    const Bytes data = bytesAt(a, 4);
    if (k.kind != Kind::Rsa || (!encrypt && !k.priv)) return ev::null();
    Bytes out;
    const bool ok = encrypt ? asym::rsaEncryptOaep(k, hash, label, data, out)
                            : asym::rsaDecryptOaep(k, hash, label, data, out);
    return bytesOrNull(ok, out);
}

Value agree(Value, Args a)
{
    const Key& mine = needKey(a, 0);
    const Key& peer = needKey(a, 1);
    Bytes secret;
    const bool ok = mine.priv && asym::agree(mine, peer, secret);
    return bytesOrNull(ok, secret);
}

// ---- CryptoKey ----------------------------------------------------------------------------

// fromCryptoKey(key): { type, key } or { type, raw }, or null for no CryptoKey
Value fromCryptoKey(Value, Args a)
{
    const subtle_detail::CryptoKeyData* data = subtle_detail::keyOf(argAt(a, 0));
    if (!data) return ev::null();
    const subtle_detail::KeyType type = data->type;
    const bool secret = type == subtle_detail::KeyType::Secret;
    const ev::Persistent held{secret ? bytesValue(Bytes(data->raw)) : wrap(data->pair)};
    ObjectBuilder out;
    out.set("type", secret ? "secret" : type == subtle_detail::KeyType::Public ? "public" : "private");
    out.set(secret ? "raw" : "key", held.get());
    return out.get();
}

// toCryptoKey(format, bytes, algorithm, extractable, usages)
Value toCryptoKey(Value, Args a)
{
    const std::string format = strAt(a, 0);
    const Bytes bytes = bytesAt(a, 1);
    try {
        const subtle_detail::Algorithm algo = subtle_detail::readAlgorithm(argAt(a, 2), subtle_detail::Op::Import);
        const uint32_t usages = subtle_detail::readUsages(argAt(a, 4));
        return subtle_detail::makeCryptoKey(
            subtle_detail::importBytes(format, bytes, algo, argAt(a, 2), boolAt(a, 3), usages));
    } catch (const subtle_detail::Failure& f) {
        ev::throwValue(subtle_detail::makeErrorValue(f));
    }
}

// ---- key derivation --------------------------------------------------------------------------

// pbkdf2(hash, password, salt, iterations, size, background)
Value pbkdf2(Value, Args a)
{
    const std::string hash = strAt(a, 0);
    const Bytes password = bytesAt(a, 1);
    const Bytes salt = bytesAt(a, 2);
    const uint32_t iterations = saturateU32(numAt(a, 3));
    const uint32_t size = saturateU32(numAt(a, 4));
    return bytesWork(boolAt(a, 5), [=](Bytes& out) {
        return size == 0 || subtle_detail::pbkdf2(hash, password, salt, iterations, size, out);
    });
}

// hkdf(hash, key, salt, info, size, background)
Value hkdf(Value, Args a)
{
    const std::string hash = strAt(a, 0);
    const Bytes key = bytesAt(a, 1);
    const Bytes salt = bytesAt(a, 2);
    const Bytes about = bytesAt(a, 3);
    const uint32_t size = saturateU32(numAt(a, 4));
    return bytesWork(boolAt(a, 5), [=](Bytes& out) {
        return size == 0 || subtle_detail::hkdf(hash, key, salt, about, size, out);
    });
}

// scrypt(password, salt, N, r, p, most memory, size, background). BCrypt has none.
Value scrypt(Value, Args a)
{
#ifdef _WIN32
    (void)a;
    return ev::fromBool(false);
#else
    const Bytes password = bytesAt(a, 0);
    const Bytes salt = bytesAt(a, 1);
    const uint64_t n = saturateU32(numAt(a, 2));
    const uint64_t r = saturateU32(numAt(a, 3));
    const uint64_t p = saturateU32(numAt(a, 4));
    const uint64_t most = static_cast<uint64_t>(std::max<int64_t>(0, i64At(a, 5)));
    const uint32_t size = saturateU32(numAt(a, 6));
    return bytesWork(boolAt(a, 7), [=](Bytes& out) {
        out.resize(size);
        const uint8_t none = 0;
        return EVP_PBE_scrypt(reinterpret_cast<const char*>(password.empty() ? &none : password.data()), password.size(),
                              salt.empty() ? &none : salt.data(), salt.size(), n, r, p, most,
                              size ? out.data() : nullptr, size) == 1;
    });
#endif
}

// ---- ciphers -----------------------------------------------------------------------------------

StreamCipher& cipherOf(Value v)
{
    auto* c = static_cast<StreamCipher*>(g_cipherClass.unwrap(v));
    if (!c) ev::throwTypeError("__brokit_keys: not a cipher");
    return *c;
}

// cipher("cbc" | "ecb" | "ctr" | "gcm", encrypt, key, iv)
Value cipher(Value, Args a)
{
    const std::string name = strAt(a, 0);
    const auto mode = name == "cbc"   ? StreamCipher::Mode::Cbc
                      : name == "ecb" ? StreamCipher::Mode::Ecb
                      : name == "ctr" ? StreamCipher::Mode::Ctr
                                      : StreamCipher::Mode::Gcm;
    auto c = StreamCipher::create(mode, boolAt(a, 1), bytesAt(a, 2), bytesAt(a, 3));
    if (!c) return ev::null();
    return g_cipherClass.make(c.release(), [](void* p) { delete static_cast<StreamCipher*>(p); });
}

Value cipherUpdate(Value self, Args a)
{
    StreamCipher& c = cipherOf(self);
    const uint8_t* data = nullptr;
    size_t size = 0;
    if (a.empty() || !bufferBytes(a[0], &data, &size)) ev::throwTypeError("update: data must be bytes");
    Bytes out;
    const bool ok = c.update(data, size, out);
    return bytesOrNull(ok, out);
}

Value cipherFinish(Value self, Args)
{
    Bytes out;
    const bool ok = cipherOf(self).finish(out);
    return bytesOrNull(ok, out);
}

Value cipherAad(Value self, Args a)
{
    StreamCipher& c = cipherOf(self);
    const Bytes data = bytesAt(a, 0);
    return ev::fromBool(c.aad(data.data(), data.size()));
}

} // namespace

void installCryptoKeyNatives()
{
    g_keyClass.install("__BrokitKey", 0, nullptr, [](ObjectBuilder&) {}, false);
    g_cipherClass.install("__BrokitCipher", 0, nullptr, [](ObjectBuilder& proto) {
        proto.def("update", 1, cipherUpdate);
        proto.def("finish", 0, cipherFinish);
        proto.def("aad", 1, cipherAad);
        proto.def("setPadding", 1, [](Value self, Args a) -> Value {
            cipherOf(self).setPadding(boolAt(a, 0));
            return ev::undefined();
        });
        proto.def("getTag", 0, [](Value self, Args) -> Value { return bytesValue(cipherOf(self).tag()); });
        proto.def("setTag", 1, [](Value self, Args a) -> Value {
            cipherOf(self).setTag(bytesAt(a, 0));
            return ev::undefined();
        });
    }, false);

    ObjectBuilder ns;
    ns.def("supported", 1, supported);
    ns.def("fromDer", 2, fromDer);
    ns.def("toDer", 2, toDer);
    ns.def("fromParts", 4, fromParts);
    ns.def("toParts", 1, toParts);
    ns.def("fromPoint", 2, fromPoint);
    ns.def("info", 1, info);
    ns.def("publicOf", 1, publicOf);
    ns.def("generate", 4, generate);
    ns.def("sign", 4, sign);
    ns.def("verify", 5, verify);
    ns.def("oaep", 5, oaep);
    ns.def("agree", 2, agree);
    ns.def("fromCryptoKey", 1, fromCryptoKey);
    ns.def("toCryptoKey", 5, toCryptoKey);
    ns.def("pbkdf2", 6, pbkdf2);
    ns.def("hkdf", 6, hkdf);
    ns.def("scrypt", 8, scrypt);
    ns.def("cipher", 4, cipher);
    ev::setGlobalValue("__brokit_keys", ns.get());
}

} // namespace brokit::api
