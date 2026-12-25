// crypto.subtle's arguments: buffers, numbers, usages and algorithm
// identifiers, read as WebIDL converts them and checked before any work.

#include "api/crypto_subtle_key.h"

#include "api/arg_reader.h"
#include "api/object_builder.h"

#include <cmath>
#include <iterator>

namespace brokit::api::subtle_detail {

Value makeErrorValue(const Failure& f)
{
    ev::Persistent msg{ev::fromUtf8(f.message)};
    if (f.name) {
        ev::GlobalValue de = ev::globalValue("DOMException");
        if (de.found && ev::isFunction(de.value)) {
            ev::Persistent ctor{de.value};
            ev::Persistent name{ev::fromUtf8(f.name)};
            const Value args[2] = {msg.get(), name.get()};
            ev::CallResult r = ev::construct(ctor.get(), std::span<const Value>(args, 2));
            if (!r.thrown) return r.value;
        }
    }
    ev::Persistent err{newError(f.name ? "Error" : "TypeError", f.message)};
    if (f.name && ev::isObject(err.get())) {
        ev::Persistent name{ev::fromUtf8(f.name)};
        err.set(ev::setProperty(err.get(), "name", name.get()));
    }
    return err.get();
}

// ---- usages ----------------------------------------------------------------------

namespace {

const char* const kUsageNames[] = {
    "encrypt", "decrypt", "sign", "verify", "deriveKey", "deriveBits", "wrapKey", "unwrapKey",
};

} // namespace

uint32_t readUsages(Value v)
{
    if (!ev::isObject(v)) failType("keyUsages must be a sequence of strings");
    ev::Persistent root{v};
    const Value lenVal = ev::getProperty(root.get(), "length");
    if (!ev::isNumber(lenVal)) failType("keyUsages must be a sequence of strings");
    const uint32_t len = saturateU32(ev::toDouble(lenVal));
    if (len > kMaxScriptList) failType("keyUsages is too long");
    uint32_t mask = 0;
    for (uint32_t i = 0; i < len; i++) {
        const Value item = ev::getElement(root.get(), i);
        const std::string s = ev::isString(item) ? ev::toUtf8(item) : std::string();
        uint32_t bit = 0;
        for (uint32_t b = 0; b < std::size(kUsageNames); b++)
            if (s == kUsageNames[b]) bit = 1u << b;
        if (!bit) failType("'" + s + "' is not a valid KeyUsage");
        mask |= bit;
    }
    return mask;
}

Value makeUsagesArray(uint32_t usages)
{
    ArrayBuilder arr;
    for (uint32_t b = 0; b < std::size(kUsageNames); b++)
        if (usages & (1u << b)) arr.push(ev::fromUtf8(kUsageNames[b]));
    return arr.get();
}

// ---- buffers -----------------------------------------------------------------------

bool getBytes(Value val, Bytes& out)
{
    if (auto info = ev::typedArrayInfo(val)) {
        out.assign(info.data, info.data + info.byteLength);
        return true;
    }
    if (auto info = ev::arrayBufferInfo(val)) {
        out.assign(info.data, info.data + info.byteLength);
        return true;
    }
    if (!ev::isObject(val)) return false;
    ev::Persistent root{val};
    // DataView: a window (byteOffset, byteLength) onto `buffer`.
    Value offV = ev::getProperty(root.get(), "byteOffset");
    if (!ev::isNumber(offV)) return false;
    const double offD = ev::toDouble(offV);
    Value lenV = ev::getProperty(root.get(), "byteLength");
    if (!ev::isNumber(lenV)) return false;
    const double lenD = ev::toDouble(lenV);
    // The window is the script's (any object with these three properties
    // gets here): check it as doubles, so a huge offset cannot wrap
    // `off + len` back inside the buffer.
    if (!(offD >= 0.0) || !(lenD >= 0.0)) return false;
    Value buf = ev::getProperty(root.get(), "buffer");
    auto info = ev::arrayBufferInfo(buf);
    if (!info || offD > static_cast<double>(info.byteLength) ||
        lenD > static_cast<double>(info.byteLength) - offD)
        return false;
    const size_t off = static_cast<size_t>(offD);
    const size_t len = static_cast<size_t>(lenD);
    out.assign(info.data + off, info.data + off + len);
    return true;
}

Bytes needBytes(Value v, const char* what)
{
    Bytes out;
    if (!getBytes(v, out)) failType(std::string(what) + " must be a BufferSource");
    return out;
}

// ---- members --------------------------------------------------------------------------

bool hasMember(Value dict, const char* key)
{
    return ev::isObject(dict) && !ev::isUndefined(ev::getProperty(dict, key));
}

Bytes needBytesMember(Value dict, const char* key)
{
    if (!ev::isObject(dict)) failType(std::string("the algorithm needs '") + key + "'");
    return needBytes(ev::getProperty(dict, key), key);
}

std::string stringMember(Value dict, const char* key)
{
    if (!ev::isObject(dict)) return {};
    const Value v = ev::getProperty(dict, key);
    if (ev::isUndefined(v) || ev::isObject(v) || ev::isSymbol(v)) return {};
    return ev::toUtf8(v);
}

uint32_t enforceRange(Value v, uint32_t max, const char* what)
{
    double d = std::nan("");
    if (!ev::isObject(v) && !ev::isSymbol(v) && !ev::isBigInt(v)) d = ev::toDouble(v);
    if (std::isfinite(d)) d = std::trunc(d);
    if (!std::isfinite(d) || d < 0 || d > static_cast<double>(max))
        failType(std::string(what) + " is not a number in range");
    return static_cast<uint32_t>(d);
}

std::optional<uint32_t> uintMember(Value dict, const char* key, uint32_t max)
{
    if (!ev::isObject(dict)) return std::nullopt;
    const Value v = ev::getProperty(dict, key);
    if (ev::isUndefined(v)) return std::nullopt;
    return enforceRange(v, max, key);
}

uint32_t needUintMember(Value dict, const char* key, uint32_t max)
{
    const std::optional<uint32_t> v = uintMember(dict, key, max);
    if (!v) failType(std::string("the algorithm needs '") + key + "'");
    return *v;
}

std::string readFormat(Value v)
{
    const std::string s = ev::isString(v) ? ev::toUtf8(v) : std::string();
    if (s != "raw" && s != "spki" && s != "pkcs8" && s != "jwk") failType("'" + s + "' is not a key format");
    return s;
}

// ---- algorithms --------------------------------------------------------------------------

namespace {

bool registered(const std::string& n, Op op)
{
    if (n == "Ed25519" && !asym::supported(asym::Kind::Ed25519)) return false;
    if (n == "X25519" && !asym::supported(asym::Kind::X25519)) return false;
    const bool kdf = n == "HKDF" || n == "PBKDF2";
    switch (op) {
    case Op::Digest: return isSha(n);
    case Op::Encrypt: return n == "RSA-OAEP" || (isAes(n) && n != "AES-KW");
    case Op::Wrap: return n == "RSA-OAEP" || isAes(n);
    case Op::Sign:
        return n == "HMAC" || n == "RSASSA-PKCS1-v1_5" || n == "RSA-PSS" || n == "ECDSA" || n == "Ed25519";
    case Op::Derive: return kdf || n == "ECDH" || n == "X25519";
    case Op::Generate: return n == "HMAC" || isAes(n) || isAsymmetric(n);
    case Op::Import: return n == "HMAC" || isAes(n) || isAsymmetric(n) || kdf;
    case Op::KeyLength: return n == "HMAC" || isAes(n) || kdf;
    }
    return false;
}

bool needsHash(const std::string& n, Op op)
{
    switch (op) {
    case Op::Sign: return n == "ECDSA";
    case Op::Derive: return n == "HKDF" || n == "PBKDF2";
    case Op::Generate:
    case Op::Import: return n == "HMAC" || isRsa(n);
    case Op::KeyLength: return n == "HMAC";
    default: return false;
    }
}

// normalizeName, and the public-key algorithms' names, which are not all in
// capitals.
std::string registeredName(const std::string& in)
{
    static const char* const kNames[] = {
        "RSASSA-PKCS1-v1_5", "RSA-PSS", "RSA-OAEP", "ECDSA", "ECDH", "Ed25519", "X25519",
    };
    const std::string u = upper(in);
    for (const char* n : kNames)
        if (u == upper(n)) return n;
    return normalizeName(in);
}

// A name given as a string or as a dictionary's `name`.
std::string identifierName(Value v, const char* what)
{
    if (ev::isString(v)) return ev::toUtf8(v);
    const Value name = ev::isObject(v) ? ev::getProperty(v, "name") : ev::undefined();
    if (ev::isUndefined(name) || ev::isObject(name) || ev::isSymbol(name)) failType(std::string(what) + " has no name");
    return ev::toUtf8(name);
}

} // namespace

Algorithm readAlgorithm(Value v, Op op)
{
    ev::Persistent root{v};
    Algorithm out;
    const std::string asked = identifierName(root.get(), "the algorithm");
    out.name = registeredName(asked);
    if (!registered(out.name, op)) fail("NotSupportedError", "'" + asked + "' does not support this operation");
    if (needsHash(out.name, op)) {
        if (!hasMember(root.get(), "hash")) failType(out.name + " needs a hash");
        ev::Persistent hash{ev::getProperty(root.get(), "hash")};
        const std::string name = identifierName(hash.get(), "the hash");
        out.hash = normalizeName(name);
        if (!isSha(out.hash)) fail("NotSupportedError", "'" + name + "' is not a supported hash");
    }
    if (isEc(out.name) && (op == Op::Generate || op == Op::Import)) {
        if (!hasMember(root.get(), "namedCurve")) failType(out.name + " needs a namedCurve");
        const std::string curve = stringMember(root.get(), "namedCurve");
        out.curve = asym::curveNamed(curve);
        if (out.curve == asym::Curve::None) fail("NotSupportedError", "'" + curve + "' is not a supported curve");
    }
    return out;
}

} // namespace brokit::api::subtle_detail
