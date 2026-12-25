#pragma once

// Public-key cryptography over the platform's library: BCrypt on Windows
// (crypto_asym_bcrypt.cpp), OpenSSL's libcrypto elsewhere
// (crypto_asym_openssl.cpp). Plain C++, no JavaScript values and no state: a
// key is its numbers, every call may run on any thread.
//
// Hash names are WebCrypto's ("SHA-256"). Every function answers false for a
// failure and leaves its outputs unspecified then.

#include <cstddef>
#include <cstdint>
#include <string>
#include <vector>

namespace brokit::api::asym {

using Bytes = std::vector<uint8_t>;

enum class Kind : uint8_t { Rsa, Ec, Ed25519, X25519 };
enum class Curve : uint8_t { None, P256, P384, P521 };

/// A public key, or a private key with its public half.
struct Key {
    Kind kind = Kind::Rsa;
    Curve curve = Curve::None;  // Ec only
    bool priv = false;
    // RSA: big-endian, no leading zeros. d..qi are a private key's.
    Bytes n, e, d, p, q, dp, dq, qi;
    // EC: the point's coordinates, each fieldBytes(curve) long. Ed25519 and
    // X25519: the 32-byte public key in x, y empty.
    Bytes x, y;
    // EC: the private scalar, fieldBytes(curve) long. Ed25519: the seed.
    // X25519: the scalar as it was given (clamped only where it is used).
    Bytes s;
};

/// Whether this platform's library can do the kind at all (BCrypt has no
/// Ed25519).
bool supported(Kind kind);

size_t fieldBytes(Curve c);
/// "P-256" and the like; empty for None.
const char* curveName(Curve c);
Curve curveNamed(const std::string& name);
size_t modulusBits(const Key& k);

// ---- making keys -----------------------------------------------------------

/// `e` is the public exponent, big-endian. BCrypt generates with 65537 only.
/// Takes up to seconds for a large modulus.
bool generateRsa(uint32_t bits, const Bytes& e, Key& out);
bool generateEc(Curve c, Key& out);
/// Ed25519 or X25519.
bool generateOkp(Kind kind, Key& out);

/// Make a key read from outside usable, or refuse it: a private key without
/// its public half gets one, one that has both is refused when they do not
/// belong together, and a public point must lie on its curve.
bool complete(Key& k);

/// The point a compressed encoding names (`odd`: the low bit of y). False
/// where the library cannot (BCrypt).
bool decompress(Curve c, const Bytes& x, bool odd, Bytes& y);

// ---- encodings (crypto_asym_der.cpp) ----------------------------------------

/// SubjectPublicKeyInfo and PKCS#8 PrivateKeyInfo. Decoding checks the
/// structure and the sizes; complete() checks the numbers.
Bytes encodeSpki(const Key& k);
Bytes encodePkcs8(const Key& k);
bool decodeSpki(const Bytes& der, Key& out);
bool decodePkcs8(const Bytes& der, Key& out);

/// PKCS#1 RSAPublicKey / RSAPrivateKey, and SEC1 ECPrivateKey. `withCurve`
/// writes the curve into the ECPrivateKey, as it stands alone in a file; when
/// decoding, `c` names the curve of a key that does not (None: it must).
Bytes encodeRsaPublic(const Key& k);
Bytes encodeRsaPrivate(const Key& k);
Bytes encodeEcPrivate(const Key& k, bool withCurve);
bool decodeRsaPublic(const Bytes& der, Key& out);
bool decodeRsaPrivate(const Bytes& der, Key& out);
bool decodeEcPrivate(const Bytes& der, Curve c, Key& out);

/// An EC point as SEC1 writes it (04 x y, or 02/03 x where decompress can).
Bytes encodePoint(const Key& k);
bool decodePoint(Curve c, const uint8_t* data, size_t size, Key& out);

// ---- using keys --------------------------------------------------------------

enum class RsaPadding : uint8_t { Pkcs1, Pss };

/// `digest` is the message's hash by `hash`; `salt` is PSS's salt length.
bool rsaSign(const Key& k, RsaPadding pad, const std::string& hash, size_t salt, const Bytes& digest,
             Bytes& sig);
/// True when the signature is good; false for a bad one and for a failure.
bool rsaVerify(const Key& k, RsaPadding pad, const std::string& hash, size_t salt, const Bytes& digest,
               const Bytes& sig);
/// OAEP with MGF1, both over `hash`.
bool rsaEncryptOaep(const Key& k, const std::string& hash, const Bytes& label, const Bytes& in, Bytes& out);
bool rsaDecryptOaep(const Key& k, const std::string& hash, const Bytes& label, const Bytes& in, Bytes& out);

/// ECDSA over a digest of any size; a signature is r then s, each
/// fieldBytes(curve) long.
bool ecdsaSign(const Key& k, const Bytes& digest, Bytes& sig);
bool ecdsaVerify(const Key& k, const Bytes& digest, const Bytes& sig);

/// The message itself, not a digest.
bool ed25519Sign(const Key& k, const Bytes& message, Bytes& sig);
bool ed25519Verify(const Key& k, const Bytes& message, const Bytes& sig);

/// The shared secret of a private key and a peer's public key, both Ec on one
/// curve or both X25519. False for X25519's all-zero secret.
bool agree(const Key& mine, const Key& peer, Bytes& secret);

// ---- each library's half -----------------------------------------------------

namespace backend {
/// Fill x (and y) from s.
bool derivePublic(Key& k);
/// Whether an EC public point is on its curve.
bool validPoint(const Key& k);
/// Whether an RSA private key's numbers belong together. BCrypt works from
/// e, n, p and q and so checks dp, dq and qi, but has no way to check d.
bool rsaConsistent(const Key& k);
} // namespace backend

} // namespace brokit::api::asym
