// CryptoKey: the class, and the import and export of keys in every format.

#include "api/crypto_subtle_key.h"

#include "api/arg_reader.h"
#include "api/host_class.h"
#include "api/object_builder.h"

#include <algorithm>
#include <cstring>
#include <initializer_list>
#include <utility>
#include <vector>

namespace brokit::api::subtle_detail {

namespace {

HostClass g_cryptoKeyClass;

const char* typeName(KeyType t)
{
    return t == KeyType::Secret ? "secret" : t == KeyType::Public ? "public" : "private";
}

asym::Kind kindOf(const std::string& name)
{
    if (isRsa(name)) return asym::Kind::Rsa;
    if (isEc(name)) return asym::Kind::Ec;
    return name == "Ed25519" ? asym::Kind::Ed25519 : asym::Kind::X25519;
}

} // namespace

uint32_t allowedUsages(const std::string& name, KeyType type)
{
    const bool pub = type == KeyType::Public;
    if (name == "HMAC") return kSign | kVerify;
    if (name == "AES-KW") return kWrapKey | kUnwrapKey;
    if (isAes(name)) return kEncrypt | kDecrypt | kWrapKey | kUnwrapKey;
    if (name == "PBKDF2" || name == "HKDF") return kDeriveKey | kDeriveBits;
    if (name == "RSA-OAEP") return pub ? kEncrypt | kWrapKey : kDecrypt | kUnwrapKey;
    if (name == "ECDH" || name == "X25519") return pub ? 0u : kDeriveKey | kDeriveBits;
    return pub ? kVerify : kSign;
}

// ---- the class -----------------------------------------------------------------

// handleData answers for ANY host handle, so a Blob passed where a key is
// expected would otherwise be reinterpreted as a CryptoKeyData; the class
// brand (host_class.cpp) answers only for a key.
CryptoKeyData* keyOf(Value v)
{
    return static_cast<CryptoKeyData*>(g_cryptoKeyClass.unwrap(v));
}

namespace {

Value makeAlgorithmObject(const CryptoKeyData& k)
{
    ObjectBuilder algo;
    algo.set("name", k.name);
    if (isRsa(k.name)) {
        algo.set("modulusLength", static_cast<double>(asym::modulusBits(k.pair)));
        ev::Persistent e{ev::createTypedArray(elements::Uint8, static_cast<uint32_t>(k.pair.e.size()))};
        ev::fillTypedArray(e.get(), std::span<const uint8_t>(k.pair.e));
        algo.set("publicExponent", e.get());
    }
    if (!k.hash.empty()) {
        ObjectBuilder hash;
        hash.set("name", k.hash);
        algo.set("hash", hash.get());
    }
    if (isEc(k.name)) algo.set("namedCurve", asym::curveName(k.pair.curve));
    if (k.name == "HMAC") algo.set("length", k.bits);
    else if (isAes(k.name)) algo.set("length", static_cast<double>(k.raw.size() * 8));
    return algo.get();
}

// The algorithm and usages objects, which a key answers with the same one of
// each time, are kept on the key itself, where no enumeration shows them.
constexpr const char* kAlgorithmSlot = "__brokitAlgorithm";
constexpr const char* kUsagesSlot = "__brokitUsages";
constexpr ev::PropertyAttributes kHidden{false, false, false};

CryptoKeyData& self(Value v)
{
    CryptoKeyData* key = keyOf(v);
    if (!key) ev::throwTypeError("not a CryptoKey");
    return *key;
}

} // namespace

void installCryptoKeyClass()
{
    g_cryptoKeyClass.install("CryptoKey", 0, nullptr, [](ObjectBuilder& proto) {
        proto.accessor("type", [](Value v, std::span<const Value>) -> Value {
            return ev::fromUtf8(typeName(self(v).type));
        });
        proto.accessor("extractable", [](Value v, std::span<const Value>) -> Value {
            return ev::fromBool(self(v).extractable);
        });
        proto.accessor("algorithm", [](Value v, std::span<const Value>) -> Value {
            self(v);
            return ev::getProperty(v, kAlgorithmSlot);
        });
        proto.accessor("usages", [](Value v, std::span<const Value>) -> Value {
            self(v);
            return ev::getProperty(v, kUsagesSlot);
        });
    });
}

Value makeCryptoKey(KeyPtr key)
{
    const CryptoKeyData& k = *key;  // the handle's from here on, and alive while it is rooted
    ObjectBuilder obj(g_cryptoKeyClass.make(key.release(), [](void* p) { delete static_cast<CryptoKeyData*>(p); }));
    obj.define(kAlgorithmSlot, makeAlgorithmObject(k), kHidden);
    obj.define(kUsagesSlot, makeUsagesArray(k.usages), kHidden);
    return obj.get();
}

// ---- import ----------------------------------------------------------------------

namespace {

void checkUsages(const Algorithm& algo, KeyType type, uint32_t usages)
{
    if (usages & ~allowedUsages(algo.name, type))
        fail("SyntaxError", std::string("the usages are not valid for a ") + typeName(type) + " " + algo.name + " key");
}

// The check the specification leaves for last.
KeyPtr finish(KeyPtr key, const Algorithm& algo, bool extractable, uint32_t usages)
{
    if (usages == 0 && key->type != KeyType::Public)
        fail("SyntaxError", std::string("a ") + typeName(key->type) + " key needs at least one usage");
    key->name = algo.name;
    key->hash = algo.hash;
    key->extractable = extractable;
    key->usages = usages;
    return key;
}

KeyPtr secretKey(Bytes raw, const Algorithm& algo, Value params, bool extractable, uint32_t usages)
{
    auto key = std::make_unique<CryptoKeyData>();
    if (algo.name == "HMAC") {
        if (raw.empty()) fail("DataError", "HMAC key data is empty");
        if (static_cast<double>(raw.size()) * 8 > kMaxKeyBits) fail("DataError", "HMAC key data is too long");
        const auto have = static_cast<uint32_t>(raw.size() * 8);
        const uint32_t bits = uintMember(params, "length").value_or(have);
        // The length may drop bits of the last byte, and nothing else.
        if (bits > have || bits <= have - 8) fail("DataError", "HMAC length does not fit the key data");
        if (bits % 8) raw.back() &= static_cast<uint8_t>(0xFF << (8 - bits % 8));
        key->bits = bits;
    } else if (isAes(algo.name)) {
        if (raw.size() != 16 && raw.size() != 24 && raw.size() != 32)
            fail("DataError", "AES key data must be 128, 192 or 256 bits");
    } else if (extractable) {
        fail("SyntaxError", algo.name + " keys cannot be extractable");
    }
    key->raw = std::move(raw);
    return finish(std::move(key), algo, extractable, usages);
}

// A public or private key as it was read, checked and made whole.
KeyPtr pairKey(asym::Key pair, const Algorithm& algo, bool extractable, uint32_t usages)
{
    if (pair.kind != kindOf(algo.name) || pair.curve != algo.curve)
        fail("DataError", "the key is not a key for " + algo.name);
    if (!asym::complete(pair)) fail("DataError", "the key is not valid");
    auto key = std::make_unique<CryptoKeyData>();
    key->type = pair.priv ? KeyType::Private : KeyType::Public;
    key->pair = std::move(pair);
    return finish(std::move(key), algo, extractable, usages);
}

// ---- JWK ----

std::string jwkAlg(const std::string& name, const std::string& hash, size_t rawBytes)
{
    const std::string bits = hash == "SHA-1" ? "1" : hash.empty() ? "" : hash.substr(4);
    if (name == "HMAC") return "HS" + bits;
    if (name == "RSASSA-PKCS1-v1_5") return "RS" + bits;
    if (name == "RSA-PSS") return "PS" + bits;
    if (name == "RSA-OAEP") return hash == "SHA-1" ? "RSA-OAEP" : "RSA-OAEP-" + bits;
    if (name == "Ed25519") return name;
    if (isAes(name)) return "A" + std::to_string(rawBytes * 8) + name.substr(4);
    return {};
}

// A base64url member. RFC 7515's encoding has no padding.
Bytes jwkBytes(Value jwk, const char* key)
{
    const std::string s = stringMember(jwk, key);
    Bytes out;
    if (s.empty() || s.find('=') != std::string::npos || !base64urlDecode(s, out))
        fail("DataError", std::string("JWK '") + key + "' is missing or not base64url");
    return out;
}

// The same for a number, big-endian: no leading zeros.
Bytes jwkNumber(Value jwk, const char* key)
{
    Bytes out = jwkBytes(jwk, key);
    out.erase(out.begin(), std::find_if(out.begin(), out.end(), [](uint8_t b) { return b != 0; }));
    if (out.empty()) fail("DataError", std::string("JWK '") + key + "' is zero");
    return out;
}

void checkKeyOps(Value jwk, uint32_t usages)
{
    const ev::Persistent ops{ev::getProperty(jwk, "key_ops")};
    if (ev::isUndefined(ops.get())) return;
    if (!ev::isObject(ops.get())) failType("JWK 'key_ops' must be a sequence of strings");
    const Value length = ev::getProperty(ops.get(), "length");
    if (!ev::isNumber(length)) failType("JWK 'key_ops' must be a sequence of strings");
    const uint32_t n = std::min(saturateU32(ev::toDouble(length)), kMaxScriptList);
    std::vector<std::string> seen;
    for (uint32_t i = 0; i < n; ++i) {
        const Value item = ev::getElement(ops.get(), i);
        if (ev::isObject(item) || ev::isSymbol(item)) failType("JWK 'key_ops' must be a sequence of strings");
        seen.push_back(ev::toUtf8(item));
    }
    std::sort(seen.begin(), seen.end());
    if (std::adjacent_find(seen.begin(), seen.end()) != seen.end())
        fail("DataError", "JWK 'key_ops' names an operation twice");
    static const char* const kNames[] = {"encrypt",   "decrypt",    "sign",    "verify",
                                         "deriveKey", "deriveBits", "wrapKey", "unwrapKey"};
    for (uint32_t b = 0; b < 8; ++b) {
        if ((usages & (1u << b)) && !std::binary_search(seen.begin(), seen.end(), std::string(kNames[b])))
            fail("DataError", std::string("JWK 'key_ops' does not allow '") + kNames[b] + "'");
    }
}

// What every kind of JWK is checked for, after its usages.
void checkJwk(Value jwkIn, const char* kty, const Algorithm& algo, bool extractable, uint32_t usages)
{
    const ev::Persistent jwk{jwkIn};
    if (stringMember(jwk.get(), "kty") != kty)
        fail("DataError", std::string("JWK 'kty' must be '") + kty + "' for " + algo.name);
    const bool signs = algo.name == "HMAC" || algo.name == "ECDSA" || algo.name == "Ed25519" ||
                       algo.name == "RSASSA-PKCS1-v1_5" || algo.name == "RSA-PSS";
    if (usages && hasMember(jwk.get(), "use") && stringMember(jwk.get(), "use") != (signs ? "sig" : "enc"))
        fail("DataError", "JWK 'use' does not match the algorithm");
    checkKeyOps(jwk.get(), usages);
    if (extractable && hasMember(jwk.get(), "ext") && !ev::toBool(ev::getProperty(jwk.get(), "ext")))
        fail("DataError", "JWK 'ext' is false but an extractable key was asked for");
}

void checkJwkAlg(Value jwkIn, std::initializer_list<std::string> allowed)
{
    const ev::Persistent jwk{jwkIn};
    if (!hasMember(jwk.get(), "alg")) return;
    const std::string alg = stringMember(jwk.get(), "alg");
    if (std::find(allowed.begin(), allowed.end(), alg) == allowed.end())
        fail("DataError", "JWK 'alg' (" + alg + ") does not match the key");
}

asym::Key rsaFromJwk(Value jwkIn, bool priv)
{
    const ev::Persistent jwk{jwkIn};
    asym::Key k;
    k.kind = asym::Kind::Rsa;
    k.priv = priv;
    k.n = jwkNumber(jwk.get(), "n");
    k.e = jwkNumber(jwk.get(), "e");
    if (!priv) return k;
    if (hasMember(jwk.get(), "oth")) fail("NotSupportedError", "RSA keys of more than two primes are not supported");
    k.d = jwkNumber(jwk.get(), "d");
    k.p = jwkNumber(jwk.get(), "p");
    k.q = jwkNumber(jwk.get(), "q");
    k.dp = jwkNumber(jwk.get(), "dp");
    k.dq = jwkNumber(jwk.get(), "dq");
    k.qi = jwkNumber(jwk.get(), "qi");
    return k;
}

asym::Key curveFromJwk(Value jwkIn, const Algorithm& algo, bool priv)
{
    const ev::Persistent jwk{jwkIn};
    asym::Key k;
    k.kind = kindOf(algo.name);
    k.curve = algo.curve;
    k.priv = priv;
    const std::string crv = isEc(algo.name) ? asym::curveName(algo.curve) : algo.name;
    if (stringMember(jwk.get(), "crv") != crv) fail("DataError", "JWK 'crv' must be '" + crv + "'");
    const size_t w = isEc(algo.name) ? asym::fieldBytes(algo.curve) : 32;
    const auto coordinate = [&](const char* name) {
        Bytes b = jwkBytes(jwk.get(), name);
        if (b.size() != w) fail("DataError", std::string("JWK '") + name + "' is not of the curve's size");
        return b;
    };
    k.x = coordinate("x");
    if (isEc(algo.name)) k.y = coordinate("y");
    if (priv) k.s = coordinate("d");
    return k;
}

KeyPtr importJwk(Value jwkIn, const Algorithm& algo, Value paramsIn, bool extractable, uint32_t usages)
{
    if (!ev::isObject(jwkIn)) failType("JWK keyData must be an object");
    if (algo.name == "HKDF" || algo.name == "PBKDF2") fail("NotSupportedError", algo.name + " keys have no JWK form");
    const ev::Persistent jwk{jwkIn};
    const ev::Persistent params{paramsIn};
    if (!isAsymmetric(algo.name)) {
        checkUsages(algo, KeyType::Secret, usages);
        checkJwk(jwk.get(), "oct", algo, extractable, usages);
        Bytes raw = jwkBytes(jwk.get(), "k");
        checkJwkAlg(jwk.get(), {jwkAlg(algo.name, algo.hash, raw.size())});
        return secretKey(std::move(raw), algo, params.get(), extractable, usages);
    }
    const bool priv = hasMember(jwk.get(), "d");
    checkUsages(algo, priv ? KeyType::Private : KeyType::Public, usages);
    checkJwk(jwk.get(), isRsa(algo.name) ? "RSA" : isEc(algo.name) ? "EC" : "OKP", algo, extractable, usages);
    if (isRsa(algo.name)) {
        checkJwkAlg(jwk.get(), {jwkAlg(algo.name, algo.hash, 0)});
        return pairKey(rsaFromJwk(jwk.get(), priv), algo, extractable, usages);
    }
    if (algo.name == "Ed25519") checkJwkAlg(jwk.get(), {"Ed25519", "EdDSA"});
    if (algo.name == "ECDSA")
        checkJwkAlg(jwk.get(), {algo.curve == asym::Curve::P256   ? "ES256"
                                : algo.curve == asym::Curve::P384 ? "ES384"
                                                                  : "ES512"});
    return pairKey(curveFromJwk(jwk.get(), algo, priv), algo, extractable, usages);
}

} // namespace

KeyPtr importBytes(const std::string& format, Bytes data, const Algorithm& algo, Value params, bool extractable,
                   uint32_t usages)
{
    if (format == "jwk") {
        const ev::Persistent rootedParams{params};
        const ev::Persistent json{ev::getGlobal("JSON")};
        const ev::Persistent parse{ev::isObject(json.get()) ? ev::getProperty(json.get(), "parse") : ev::undefined()};
        if (!ev::isFunction(parse.get())) fail("OperationError", "JSON is unavailable");
        const Value text =
            ev::fromUtf8(std::string_view(reinterpret_cast<const char*>(data.data()), data.size()));
        const ev::CallResult r = ev::call(parse.get(), json.get(), std::span<const Value>(&text, 1));
        if (r.thrown || !ev::isObject(r.value)) fail("DataError", "the data is not a JWK");
        return importJwk(r.value, algo, rootedParams.get(), extractable, usages);
    }
    if (!isAsymmetric(algo.name)) {
        if (format != "raw") fail("NotSupportedError", algo.name + " keys have no " + format + " form");
        checkUsages(algo, KeyType::Secret, usages);
        return secretKey(std::move(data), algo, params, extractable, usages);
    }
    if (format == "raw" && isRsa(algo.name)) fail("NotSupportedError", "RSA keys have no raw form");
    checkUsages(algo, format == "pkcs8" ? KeyType::Private : KeyType::Public, usages);
    asym::Key pair;
    bool read = false;
    if (format == "spki") {
        read = asym::decodeSpki(data, pair);
    } else if (format == "pkcs8") {
        read = asym::decodePkcs8(data, pair);
    } else if (isEc(algo.name)) {
        read = asym::decodePoint(algo.curve, data.data(), data.size(), pair);
    } else {
        pair.kind = kindOf(algo.name);
        pair.x = std::move(data);
        read = pair.x.size() == 32;
    }
    if (!read) fail("DataError", "the " + format + " data is not a key this can read");
    return pairKey(std::move(pair), algo, extractable, usages);
}

KeyPtr importKey(const std::string& format, Value data, const Algorithm& algo, Value params, bool extractable,
                 uint32_t usages)
{
    if (format == "jwk") return importJwk(data, algo, params, extractable, usages);
    const ev::Persistent rootedParams{params};
    Bytes bytes = needBytes(data, "keyData");
    return importBytes(format, std::move(bytes), algo, rootedParams.get(), extractable, usages);
}

// ---- export ------------------------------------------------------------------------

void checkExportable(const CryptoKeyData& key)
{
    if (key.name == "HKDF" || key.name == "PBKDF2") fail("NotSupportedError", key.name + " keys cannot be exported");
    if (!key.extractable) fail("InvalidAccessError", "the key is not extractable");
}

Value exportJwk(const CryptoKeyData& k)
{
    ObjectBuilder jwk;
    const auto number = [&](const char* name, const Bytes& b) { jwk.set(name, base64urlEncode(b)); };
    const std::string alg = jwkAlg(k.name, k.hash, k.raw.size());
    const bool priv = k.type == KeyType::Private;
    if (k.type == KeyType::Secret) {
        jwk.set("kty", "oct");
        number("k", k.raw);
    } else if (isRsa(k.name)) {
        jwk.set("kty", "RSA");
        number("n", k.pair.n);
        number("e", k.pair.e);
        if (priv) {
            number("d", k.pair.d);
            number("p", k.pair.p);
            number("q", k.pair.q);
            number("dp", k.pair.dp);
            number("dq", k.pair.dq);
            number("qi", k.pair.qi);
        }
    } else {
        jwk.set("kty", isEc(k.name) ? "EC" : "OKP");
        jwk.set("crv", isEc(k.name) ? std::string(asym::curveName(k.pair.curve)) : k.name);
        number("x", k.pair.x);
        if (isEc(k.name)) number("y", k.pair.y);
        if (priv) number("d", k.pair.s);
    }
    if (!alg.empty()) jwk.set("alg", alg);
    jwk.set("ext", k.extractable);
    jwk.set("key_ops", makeUsagesArray(k.usages));
    return jwk.get();
}

// The key in `format`; a JWK as its JSON text, the form wrapKey encrypts.
Bytes exportBytes(const std::string& format, const CryptoKeyData& key)
{
    if (format == "jwk") {
        const ev::Persistent obj{exportJwk(key)};
        const ev::Persistent json{ev::getGlobal("JSON")};
        const ev::Persistent stringify{ev::isObject(json.get()) ? ev::getProperty(json.get(), "stringify")
                                                                : ev::undefined()};
        if (!ev::isFunction(stringify.get())) fail("OperationError", "JSON is unavailable");
        const Value arg = obj.get();
        const ev::CallResult r = ev::call(stringify.get(), json.get(), std::span<const Value>(&arg, 1));
        if (r.thrown || !ev::isString(r.value)) fail("OperationError", "the JWK could not be written");
        const std::string s = ev::toUtf8(r.value);
        return Bytes(s.begin(), s.end());
    }
    if (key.type == KeyType::Secret) {
        if (format != "raw") fail("NotSupportedError", key.name + " keys have no " + format + " form");
        return key.raw;
    }
    if (format == "raw" && isRsa(key.name)) fail("NotSupportedError", "RSA keys have no raw form");
    if ((format == "pkcs8") != (key.type == KeyType::Private))
        fail("InvalidAccessError", std::string("a ") + typeName(key.type) + " key cannot be exported as " + format);
    if (format == "pkcs8") return asym::encodePkcs8(key.pair);
    if (format == "spki") return asym::encodeSpki(key.pair);
    return isEc(key.name) ? asym::encodePoint(key.pair) : key.pair.x;
}

// ---- storing and posting ---------------------------------------------------------------

namespace {

constexpr uint8_t kStoredFormat = 1;

struct Stored {
    const uint8_t* p;
    size_t left;
    bool ok = true;

    const uint8_t* take(size_t n)
    {
        if (n > left) {
            ok = false;
            return nullptr;
        }
        const uint8_t* at = p;
        p += n;
        left -= n;
        return at;
    }
    uint32_t u32()
    {
        uint32_t v = 0;
        if (const uint8_t* at = take(4)) std::memcpy(&v, at, 4);
        return v;
    }
    Bytes bytes()
    {
        const uint32_t n = u32();
        const uint8_t* at = take(n);
        return at ? Bytes(at, at + n) : Bytes{};
    }
    std::string text()
    {
        const Bytes b = bytes();
        return std::string(b.begin(), b.end());
    }
};

} // namespace

} // namespace brokit::api::subtle_detail

namespace brokit::api {

bool cryptoKeyToBytes(Value v, std::string& out)
{
    using namespace subtle_detail;
    const CryptoKeyData* key = keyOf(v);
    if (!key) return false;
    out.clear();
    const auto u32 = [&](uint32_t n) { out.append(reinterpret_cast<const char*>(&n), 4); };
    const auto bytes = [&](const auto& b) {
        u32(static_cast<uint32_t>(b.size()));
        out.append(b.begin(), b.end());
    };
    u32(kStoredFormat);
    u32(static_cast<uint32_t>(key->type));
    u32(key->extractable ? 1 : 0);
    u32(key->usages);
    u32(key->bits);
    bytes(key->name);
    bytes(key->hash);
    bytes(key->type == KeyType::Secret    ? key->raw
          : key->type == KeyType::Private ? asym::encodePkcs8(key->pair)
                                          : asym::encodeSpki(key->pair));
    return true;
}

Value cryptoKeyFromBytes(std::span<const uint8_t> data)
{
    using namespace subtle_detail;
    Stored in{data.data(), data.size()};
    if (in.u32() != kStoredFormat) return ev::undefined();
    auto key = std::make_unique<CryptoKeyData>();
    const uint32_t type = in.u32();
    if (type > static_cast<uint32_t>(KeyType::Private)) return ev::undefined();
    key->type = static_cast<KeyType>(type);
    key->extractable = in.u32() != 0;
    key->usages = in.u32();
    key->bits = in.u32();
    key->name = in.text();
    key->hash = in.text();
    Bytes body = in.bytes();
    if (!in.ok || in.left != 0) return ev::undefined();
    if (key->type == KeyType::Secret) {
        key->raw = std::move(body);
    } else {
        if (!isAsymmetric(key->name)) return ev::undefined();
        const bool read = key->type == KeyType::Private ? asym::decodePkcs8(body, key->pair)
                                                        : asym::decodeSpki(body, key->pair);
        if (!read || key->pair.kind != kindOf(key->name)) return ev::undefined();
        // PKCS#8 holds no public half for the 25519 keys.
        if (isOkp(key->name) && key->pair.x.empty() && !asym::complete(key->pair)) return ev::undefined();
    }
    return makeCryptoKey(std::move(key));
}

} // namespace brokit::api
