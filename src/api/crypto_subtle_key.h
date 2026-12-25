#pragma once

// What crypto.subtle's files share: the failures its methods reject with, the
// reading of their arguments (crypto_subtle_args.cpp), and CryptoKey with its
// import and export (crypto_subtle_key.cpp). The methods are in
// crypto_subtle_methods.cpp.

#include "api/api.h"
#include "api/crypto_asym.h"
#include "api/crypto_subtle_internal.h"

#include <cstdint>
#include <memory>
#include <optional>
#include <string>

namespace brokit::api::subtle_detail {

// ---- failures ------------------------------------------------------------------

// What a method rejects its promise with: a DOMException called `name`, or a
// TypeError when that is null. Thrown as a C++ exception between the method's
// parts and turned into the rejection at its outer edge.
struct Failure {
    const char* name = nullptr;
    std::string message;
};

[[noreturn]] inline void fail(const char* name, std::string message)
{
    throw Failure{name, std::move(message)};
}
[[noreturn]] inline void failType(std::string message)
{
    throw Failure{nullptr, std::move(message)};
}

Value makeErrorValue(const Failure& f);

// ---- usages, in KeyUsage's order, which is the order key.usages has ---------------

enum Usage : uint32_t {
    kEncrypt = 1u << 0,
    kDecrypt = 1u << 1,
    kSign = 1u << 2,
    kVerify = 1u << 3,
    kDeriveKey = 1u << 4,
    kDeriveBits = 1u << 5,
    kWrapKey = 1u << 6,
    kUnwrapKey = 1u << 7,
};

uint32_t readUsages(Value v);
Value makeUsagesArray(uint32_t usages);

// ---- arguments ---------------------------------------------------------------------

// The operations an algorithm is registered for (the specification's
// "supported algorithms" table).
enum class Op { Digest, Encrypt, Sign, Derive, Wrap, Generate, Import, KeyLength };

struct Algorithm {
    std::string name;
    std::string hash;                         // where the operation's parameters have one
    asym::Curve curve = asym::Curve::None;    // ECDSA and ECDH keys
};

// An AlgorithmIdentifier normalized for `op`. A name not registered for it, or
// a hash or curve not known, is a NotSupportedError; a missing member a
// TypeError.
Algorithm readAlgorithm(Value v, Op op);

// A copy of a BufferSource; false for anything else.
bool getBytes(Value v, Bytes& out);
Bytes needBytes(Value v, const char* what);
// A member of `dict`. A missing one is a TypeError where it is needed.
bool hasMember(Value dict, const char* key);
Bytes needBytesMember(Value dict, const char* key);
std::string stringMember(Value dict, const char* key);  // "" when missing

// WebIDL's [EnforceRange]: a TypeError for a number that is not finite or is
// past `max` once its fraction is dropped.
uint32_t enforceRange(Value v, uint32_t max, const char* what);
std::optional<uint32_t> uintMember(Value dict, const char* key, uint32_t max = 0xFFFFFFFFu);
uint32_t needUintMember(Value dict, const char* key, uint32_t max = 0xFFFFFFFFu);

// ---- keys ----------------------------------------------------------------------------

enum class KeyType : uint8_t { Secret, Public, Private };

struct CryptoKeyData {
    KeyType type = KeyType::Secret;
    Bytes raw;            // a secret key's bytes
    asym::Key pair;       // a public or private key
    std::string name;     // normalized algorithm name
    std::string hash;     // HMAC and RSA
    uint32_t bits = 0;    // HMAC's length, which need not be whole bytes
    bool extractable = false;
    uint32_t usages = 0;
};
using KeyPtr = std::unique_ptr<CryptoKeyData>;

inline bool isRsa(const std::string& n)
{
    return n == "RSASSA-PKCS1-v1_5" || n == "RSA-PSS" || n == "RSA-OAEP";
}
inline bool isEc(const std::string& n) { return n == "ECDSA" || n == "ECDH"; }
inline bool isOkp(const std::string& n) { return n == "Ed25519" || n == "X25519"; }
inline bool isAsymmetric(const std::string& n) { return isRsa(n) || isEc(n) || isOkp(n); }

// The usages a key of this algorithm and type may have.
uint32_t allowedUsages(const std::string& name, KeyType type);

void installCryptoKeyClass();
// The key behind a CryptoKey, or null for any other value.
CryptoKeyData* keyOf(Value v);
Value makeCryptoKey(KeyPtr key);

// The import key operation. `data` is a BufferSource or, for "jwk", an object;
// `params` the algorithm argument, for the members Algorithm does not carry.
KeyPtr importKey(const std::string& format, Value data, const Algorithm& algo, Value params, bool extractable,
                 uint32_t usages);
KeyPtr importBytes(const std::string& format, Bytes data, const Algorithm& algo, Value params, bool extractable,
                   uint32_t usages);
// The checks before an export: the algorithm can, and the key may.
void checkExportable(const CryptoKeyData& key);
Bytes exportBytes(const std::string& format, const CryptoKeyData& key);
Value exportJwk(const CryptoKeyData& key);

std::string readFormat(Value v);

} // namespace brokit::api::subtle_detail

namespace brokit::api {

/// A CryptoKey as the bytes it is stored and posted as, and the key again.
/// They hold the key material, of a key that is not extractable too: they are
/// for native code that stores or posts, never for the program to see. False
/// for a value that is no key; undefined for bytes that are none.
bool cryptoKeyToBytes(Value v, std::string& out);
Value cryptoKeyFromBytes(std::span<const uint8_t> data);

/// Make CryptoKey a kind structuredClone copies. installStructuredClone's: the
/// registry it goes in is made there, after crypto.subtle is.
void registerCryptoKeyClone();

} // namespace brokit::api
