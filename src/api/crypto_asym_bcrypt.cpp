// crypto_asym.h over Windows' BCrypt. Each call imports the key it is given;
// the algorithm providers, which are the costly part, are opened once.

#ifdef _WIN32

#include "api/crypto_asym.h"

#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <bcrypt.h>
#pragma comment(lib, "bcrypt.lib")

#include <algorithm>
#include <cstring>
#include <cwchar>
#include <map>
#include <mutex>
#include <string>
#include <utility>

namespace brokit::api::asym {

namespace {

// ---- handles -------------------------------------------------------------------

struct KeyHandle {
    BCRYPT_KEY_HANDLE h = nullptr;
    KeyHandle() = default;
    KeyHandle(const KeyHandle&) = delete;
    KeyHandle& operator=(const KeyHandle&) = delete;
    ~KeyHandle()
    {
        if (h) BCryptDestroyKey(h);
    }
};

struct SecretHandle {
    BCRYPT_SECRET_HANDLE h = nullptr;
    SecretHandle() = default;
    SecretHandle(const SecretHandle&) = delete;
    SecretHandle& operator=(const SecretHandle&) = delete;
    ~SecretHandle()
    {
        if (h) BCryptDestroySecret(h);
    }
};

// The provider for an algorithm, opened on its first use and kept: a provider
// handle may be shared between threads. `namedCurve` sets the curve of the
// generic ECDH provider.
BCRYPT_ALG_HANDLE provider(LPCWSTR id, LPCWSTR namedCurve = nullptr)
{
    static std::mutex& mutex = *new std::mutex();
    static auto& open = *new std::map<std::wstring, BCRYPT_ALG_HANDLE>();
    const std::wstring name = namedCurve ? std::wstring(id) + L"/" + namedCurve : std::wstring(id);
    std::lock_guard lock(mutex);
    if (const auto it = open.find(name); it != open.end()) return it->second;
    BCRYPT_ALG_HANDLE alg = nullptr;
    if (!BCRYPT_SUCCESS(BCryptOpenAlgorithmProvider(&alg, id, nullptr, 0))) alg = nullptr;
    if (alg && namedCurve) {
        const ULONG bytes = static_cast<ULONG>((std::wcslen(namedCurve) + 1) * sizeof(wchar_t));
        if (!BCRYPT_SUCCESS(BCryptSetProperty(alg, BCRYPT_ECC_CURVE_NAME,
                                              reinterpret_cast<PUCHAR>(const_cast<wchar_t*>(namedCurve)), bytes, 0))) {
            BCryptCloseAlgorithmProvider(alg, 0);
            alg = nullptr;
        }
    }
    open.emplace(name, alg);
    return alg;
}

PUCHAR bytesOf(const Bytes& b)
{
    static UCHAR none = 0;
    return b.empty() ? &none : const_cast<PUCHAR>(b.data());
}

ULONG sizeOf(const Bytes& b)
{
    return static_cast<ULONG>(b.size());
}

void append(Bytes& out, const void* p, size_t n)
{
    const auto* b = static_cast<const uint8_t*>(p);
    out.insert(out.end(), b, b + n);
}

bool importKey(BCRYPT_ALG_HANDLE alg, LPCWSTR kind, const Bytes& blob, ULONG flags, KeyHandle& key)
{
    return alg && BCRYPT_SUCCESS(BCryptImportKeyPair(alg, nullptr, kind, &key.h, bytesOf(blob), sizeOf(blob), flags));
}

bool exportKey(const KeyHandle& key, LPCWSTR kind, Bytes& blob)
{
    ULONG size = 0;
    if (!BCRYPT_SUCCESS(BCryptExportKey(key.h, nullptr, kind, nullptr, 0, &size, 0))) return false;
    blob.resize(size);
    if (!BCRYPT_SUCCESS(BCryptExportKey(key.h, nullptr, kind, blob.data(), size, &size, 0))) return false;
    blob.resize(size);
    return true;
}

LPCWSTR hashId(const std::string& hash)
{
    if (hash == "SHA-1") return BCRYPT_SHA1_ALGORITHM;
    if (hash == "SHA-256") return BCRYPT_SHA256_ALGORITHM;
    if (hash == "SHA-384") return BCRYPT_SHA384_ALGORITHM;
    if (hash == "SHA-512") return BCRYPT_SHA512_ALGORITHM;
    return nullptr;
}

// ---- RSA --------------------------------------------------------------------------

bool importRsa(const Key& k, bool priv, KeyHandle& key)
{
    BCRYPT_RSAKEY_BLOB head = {};
    head.Magic = priv ? BCRYPT_RSAPRIVATE_MAGIC : BCRYPT_RSAPUBLIC_MAGIC;
    head.BitLength = static_cast<ULONG>(modulusBits(k));
    head.cbPublicExp = sizeOf(k.e);
    head.cbModulus = sizeOf(k.n);
    if (priv) {
        head.cbPrime1 = sizeOf(k.p);
        head.cbPrime2 = sizeOf(k.q);
    }
    Bytes blob;
    append(blob, &head, sizeof(head));
    append(blob, k.e.data(), k.e.size());
    append(blob, k.n.data(), k.n.size());
    if (priv) {
        append(blob, k.p.data(), k.p.size());
        append(blob, k.q.data(), k.q.size());
    }
    return importKey(provider(BCRYPT_RSA_ALGORITHM), priv ? BCRYPT_RSAPRIVATE_BLOB : BCRYPT_RSAPUBLIC_BLOB, blob, 0, key);
}

bool readFullRsa(const KeyHandle& key, Key& out)
{
    Bytes blob;
    if (!exportKey(key, BCRYPT_RSAFULLPRIVATE_BLOB, blob) || blob.size() < sizeof(BCRYPT_RSAKEY_BLOB)) return false;
    BCRYPT_RSAKEY_BLOB head;
    std::memcpy(&head, blob.data(), sizeof(head));
    size_t at = sizeof(head);
    const auto take = [&](Bytes& part, ULONG size) {
        if (blob.size() - at < size) return false;
        auto first = blob.begin() + static_cast<std::ptrdiff_t>(at);
        const auto last = first + static_cast<std::ptrdiff_t>(size);
        while (first != last && *first == 0) ++first;
        part.assign(first, last);
        at += size;
        return true;
    };
    out = Key{};
    out.kind = Kind::Rsa;
    out.priv = true;
    const bool ok = take(out.e, head.cbPublicExp) && take(out.n, head.cbModulus) && take(out.p, head.cbPrime1) &&
                    take(out.q, head.cbPrime2) && take(out.dp, head.cbPrime1) && take(out.dq, head.cbPrime2) &&
                    take(out.qi, head.cbPrime1) && take(out.d, head.cbModulus);
    SecureZeroMemory(blob.data(), blob.size());
    return ok;
}

// What BCrypt's signing calls take for each padding.
struct SignPadding {
    BCRYPT_PKCS1_PADDING_INFO pkcs1 = {};
    BCRYPT_PSS_PADDING_INFO pss = {};
    void* info = nullptr;
    ULONG flags = 0;

    SignPadding(RsaPadding pad, LPCWSTR hash, size_t salt)
    {
        if (pad == RsaPadding::Pkcs1) {
            pkcs1.pszAlgId = hash;
            info = &pkcs1;
            flags = BCRYPT_PAD_PKCS1;
        } else {
            pss.pszAlgId = hash;
            pss.cbSalt = static_cast<ULONG>(salt);
            info = &pss;
            flags = BCRYPT_PAD_PSS;
        }
    }
    SignPadding(const SignPadding&) = delete;
    SignPadding& operator=(const SignPadding&) = delete;
};

// ---- EC ------------------------------------------------------------------------------

LPCWSTR ecAlgorithm(Curve c, bool ecdh)
{
    switch (c) {
    case Curve::P256: return ecdh ? BCRYPT_ECDH_P256_ALGORITHM : BCRYPT_ECDSA_P256_ALGORITHM;
    case Curve::P384: return ecdh ? BCRYPT_ECDH_P384_ALGORITHM : BCRYPT_ECDSA_P384_ALGORITHM;
    case Curve::P521: return ecdh ? BCRYPT_ECDH_P521_ALGORITHM : BCRYPT_ECDSA_P521_ALGORITHM;
    case Curve::None: break;
    }
    return nullptr;
}

ULONG ecMagic(Curve c, bool ecdh, bool priv)
{
    switch (c) {
    case Curve::P256:
        return ecdh ? (priv ? BCRYPT_ECDH_PRIVATE_P256_MAGIC : BCRYPT_ECDH_PUBLIC_P256_MAGIC)
                    : (priv ? BCRYPT_ECDSA_PRIVATE_P256_MAGIC : BCRYPT_ECDSA_PUBLIC_P256_MAGIC);
    case Curve::P384:
        return ecdh ? (priv ? BCRYPT_ECDH_PRIVATE_P384_MAGIC : BCRYPT_ECDH_PUBLIC_P384_MAGIC)
                    : (priv ? BCRYPT_ECDSA_PRIVATE_P384_MAGIC : BCRYPT_ECDSA_PUBLIC_P384_MAGIC);
    case Curve::P521:
        return ecdh ? (priv ? BCRYPT_ECDH_PRIVATE_P521_MAGIC : BCRYPT_ECDH_PUBLIC_P521_MAGIC)
                    : (priv ? BCRYPT_ECDSA_PRIVATE_P521_MAGIC : BCRYPT_ECDSA_PUBLIC_P521_MAGIC);
    case Curve::None: break;
    }
    return 0;
}

Bytes eccBlob(ULONG magic, const Bytes& x, const Bytes& y, const Bytes& s)
{
    BCRYPT_ECCKEY_BLOB head = {};
    head.dwMagic = magic;
    head.cbKey = sizeOf(x);
    Bytes blob;
    append(blob, &head, sizeof(head));
    append(blob, x.data(), x.size());
    append(blob, y.data(), y.size());
    append(blob, s.data(), s.size());
    return blob;
}

bool importEc(const Key& k, bool ecdh, bool priv, KeyHandle& key, ULONG flags = 0)
{
    const LPCWSTR id = ecAlgorithm(k.curve, ecdh);
    if (!id) return false;
    return importKey(provider(id), priv ? BCRYPT_ECCPRIVATE_BLOB : BCRYPT_ECCPUBLIC_BLOB,
                     eccBlob(ecMagic(k.curve, ecdh, priv), k.x, k.y, priv ? k.s : Bytes{}), flags, key);
}

bool readEcc(const KeyHandle& key, bool priv, size_t w, Bytes& x, Bytes& y, Bytes& s)
{
    Bytes blob;
    if (!exportKey(key, priv ? BCRYPT_ECCPRIVATE_BLOB : BCRYPT_ECCPUBLIC_BLOB, blob)) return false;
    if (blob.size() != sizeof(BCRYPT_ECCKEY_BLOB) + w * (priv ? 3 : 2)) return false;
    const uint8_t* p = blob.data() + sizeof(BCRYPT_ECCKEY_BLOB);
    x.assign(p, p + w);
    y.assign(p + w, p + 2 * w);
    if (priv) s.assign(p + 2 * w, p + 3 * w);
    SecureZeroMemory(blob.data(), blob.size());
    return true;
}

// The leftmost bits of the digest that ECDSA uses (FIPS 186-5 6.4.1). The
// three curves' orders are as long as their fields, and only P-521's is not a
// whole number of bytes, which no digest here reaches.
Bytes leftmost(const Bytes& digest, Curve c)
{
    const size_t w = std::min(digest.size(), fieldBytes(c));
    return Bytes(digest.begin(), digest.begin() + static_cast<std::ptrdiff_t>(w));
}

// The raw secret, which BCrypt hands out little-endian.
bool rawSecret(const KeyHandle& mine, const KeyHandle& peer, size_t w, Bytes& out)
{
    SecretHandle secret;
    if (!BCRYPT_SUCCESS(BCryptSecretAgreement(mine.h, peer.h, &secret.h, 0))) return false;
    ULONG got = 0;
    if (!BCRYPT_SUCCESS(BCryptDeriveKey(secret.h, BCRYPT_KDF_RAW_SECRET, nullptr, nullptr, 0, &got, 0))) return false;
    if (got == 0 || got > w) return false;
    out.assign(got, 0);
    if (!BCRYPT_SUCCESS(BCryptDeriveKey(secret.h, BCRYPT_KDF_RAW_SECRET, nullptr, out.data(), got, &got, 0))) return false;
    out.resize(w, 0);  // the high bytes of a short one
    return true;
}

// ---- X25519 -----------------------------------------------------------------------------
//
// BCrypt has the curve, behind the generic ECDH provider. Its documentation
// does not say in which byte order its blobs hold the scalar and the
// coordinate, nor what it wants in place of a private key's unknown public
// half. So the first use tries the ways there are on a known answer and keeps
// the one that gives it; if none does, X25519 is not supported here.

struct X25519Way {
    bool found = false;
    bool reverseKeys = false;
    bool reverseSecret = false;
    ULONG flags = 0;
    uint8_t filler = 0;
};

bool x25519With(const X25519Way& way, Bytes scalar, Bytes u, Bytes& out)
{
    const BCRYPT_ALG_HANDLE alg = provider(BCRYPT_ECDH_ALGORITHM, BCRYPT_ECC_CURVE_25519);
    if (!alg || scalar.size() != 32 || u.size() != 32) return false;
    scalar[0] &= 0xF8;
    scalar[31] = static_cast<uint8_t>((scalar[31] & 0x7F) | 0x40);
    u[31] &= 0x7F;
    Bytes filler(32, 0);
    filler[0] = way.filler;
    if (way.reverseKeys) {
        std::reverse(scalar.begin(), scalar.end());
        std::reverse(u.begin(), u.end());
        std::reverse(filler.begin(), filler.end());
    }
    const Bytes none(32, 0);
    KeyHandle mine, peer;
    const bool ok =
        importKey(alg, BCRYPT_ECCPRIVATE_BLOB, eccBlob(BCRYPT_ECDH_PRIVATE_GENERIC_MAGIC, filler, none, scalar),
                  way.flags, mine) &&
        importKey(alg, BCRYPT_ECCPUBLIC_BLOB, eccBlob(BCRYPT_ECDH_PUBLIC_GENERIC_MAGIC, u, none, {}), way.flags, peer) &&
        rawSecret(mine, peer, 32, out);
    if (ok && way.reverseSecret) std::reverse(out.begin(), out.end());
    return ok;
}

X25519Way findX25519Way()
{
    // web-platform-tests' WebCryptoAPI/derive_bits_keys vector.
    const Bytes scalar{200, 131, 142, 118, 208, 87, 223, 183, 216, 201, 90,  105, 225, 56,  22, 10,
                       221, 99,  115, 253, 113, 164, 210, 118, 187, 86, 227, 168, 27,  100, 255, 97};
    const Bytes u{28, 242, 177, 230, 2,   46,  197, 55, 55,  30,  215, 245, 62, 84,  250, 17,
                  84, 216, 62,  152, 235, 100, 234, 81, 250, 229, 179, 48,  124, 254, 151, 6};
    const Bytes want{39, 104, 64,  157, 250, 185, 158, 194, 59,  140, 137, 185, 63,  245, 136, 2,
                     149, 247, 97, 118, 8,   143, 137, 228, 61,  254, 190, 126, 161, 149, 0,   8};
    for (const ULONG flags : {ULONG(BCRYPT_NO_KEY_VALIDATION), ULONG(0)}) {
        for (const uint8_t filler : {uint8_t(0), uint8_t(9)}) {
            for (const bool reverse : {false, true}) {
                X25519Way way;
                way.flags = flags;
                way.filler = filler;
                way.reverseKeys = reverse;
                Bytes got;
                if (!x25519With(way, scalar, u, got)) continue;
                way.found = got == want;
                if (!way.found) {
                    std::reverse(got.begin(), got.end());
                    way.found = way.reverseSecret = got == want;
                }
                if (way.found) return way;
            }
        }
    }
    return {};
}

const X25519Way& x25519Way()
{
    static const X25519Way way = findX25519Way();
    return way;
}

bool x25519(const Bytes& scalar, const Bytes& u, Bytes& out)
{
    return x25519Way().found && x25519With(x25519Way(), scalar, u, out) &&
           std::any_of(out.begin(), out.end(), [](uint8_t b) { return b != 0; });
}

} // namespace

bool supported(Kind kind)
{
    switch (kind) {
    case Kind::Rsa:
    case Kind::Ec: return true;
    case Kind::Ed25519: return false;
    case Kind::X25519: return x25519Way().found;
    }
    return false;
}

// ---- making keys ---------------------------------------------------------------------------

bool generateRsa(uint32_t bits, const Bytes& e, Key& out)
{
    if (e != Bytes{1, 0, 1}) return false;
    KeyHandle key;
    const BCRYPT_ALG_HANDLE alg = provider(BCRYPT_RSA_ALGORITHM);
    return alg && BCRYPT_SUCCESS(BCryptGenerateKeyPair(alg, &key.h, bits, 0)) &&
           BCRYPT_SUCCESS(BCryptFinalizeKeyPair(key.h, 0)) && readFullRsa(key, out);
}

bool generateEc(Curve c, Key& out)
{
    const LPCWSTR id = ecAlgorithm(c, true);
    const BCRYPT_ALG_HANDLE alg = id ? provider(id) : nullptr;
    const ULONG bits = c == Curve::P521 ? 521 : static_cast<ULONG>(fieldBytes(c) * 8);
    KeyHandle key;
    out = Key{};
    out.kind = Kind::Ec;
    out.curve = c;
    out.priv = true;
    return alg && BCRYPT_SUCCESS(BCryptGenerateKeyPair(alg, &key.h, bits, 0)) &&
           BCRYPT_SUCCESS(BCryptFinalizeKeyPair(key.h, 0)) && readEcc(key, true, fieldBytes(c), out.x, out.y, out.s);
}

bool generateOkp(Kind kind, Key& out)
{
    if (kind != Kind::X25519) return false;
    out = Key{};
    out.kind = kind;
    out.priv = true;
    out.s.resize(32);
    return BCRYPT_SUCCESS(BCryptGenRandom(nullptr, out.s.data(), 32, BCRYPT_USE_SYSTEM_PREFERRED_RNG)) &&
           backend::derivePublic(out);
}

bool decompress(Curve, const Bytes&, bool, Bytes&)
{
    return false;
}

namespace backend {

bool derivePublic(Key& k)
{
    if (k.kind == Kind::X25519) {
        Bytes base(32, 0);
        base[0] = 9;
        k.y.clear();
        return x25519(k.s, base, k.x);
    }
    if (k.kind != Kind::Ec) return false;
    // A private key imported with (0, 0) for its point has the point worked
    // out by BCrypt.
    const size_t w = fieldBytes(k.curve);
    Key bare = k;
    bare.x.assign(w, 0);
    bare.y.assign(w, 0);
    KeyHandle key;
    Bytes unused;
    return importEc(bare, true, true, key) && readEcc(key, false, w, k.x, k.y, unused) && k.x != bare.x &&
           validPoint(k);
}

bool validPoint(const Key& k)
{
    KeyHandle key;
    return importEc(k, true, false, key);
}

bool rsaConsistent(const Key& k)
{
    KeyHandle key;
    Key full;
    return importRsa(k, true, key) && readFullRsa(key, full) && full.n == k.n && full.e == k.e && full.dp == k.dp &&
           full.dq == k.dq && full.qi == k.qi;
}

} // namespace backend

// ---- using keys ---------------------------------------------------------------------------

bool rsaSign(const Key& k, RsaPadding pad, const std::string& hash, size_t salt, const Bytes& digest, Bytes& sig)
{
    KeyHandle key;
    if (!hashId(hash) || !k.priv || salt > k.n.size() || !importRsa(k, true, key)) return false;
    SignPadding padding(pad, hashId(hash), salt);
    ULONG got = 0;
    sig.resize(k.n.size());
    if (!BCRYPT_SUCCESS(BCryptSignHash(key.h, padding.info, bytesOf(digest), sizeOf(digest), sig.data(), sizeOf(sig),
                                       &got, padding.flags)))
        return false;
    sig.resize(got);
    return true;
}

bool rsaVerify(const Key& k, RsaPadding pad, const std::string& hash, size_t salt, const Bytes& digest,
               const Bytes& sig)
{
    KeyHandle key;
    if (!hashId(hash) || salt > k.n.size() || sig.size() != k.n.size() || !importRsa(k, false, key)) return false;
    SignPadding padding(pad, hashId(hash), salt);
    return BCRYPT_SUCCESS(BCryptVerifySignature(key.h, padding.info, bytesOf(digest), sizeOf(digest), bytesOf(sig),
                                                sizeOf(sig), padding.flags));
}

bool rsaEncryptOaep(const Key& k, const std::string& hash, const Bytes& label, const Bytes& in, Bytes& out)
{
    KeyHandle key;
    if (!hashId(hash) || !importRsa(k, false, key)) return false;
    BCRYPT_OAEP_PADDING_INFO info = {};
    info.pszAlgId = hashId(hash);
    info.pbLabel = label.empty() ? nullptr : bytesOf(label);
    info.cbLabel = sizeOf(label);
    ULONG got = 0;
    out.resize(k.n.size());
    if (!BCRYPT_SUCCESS(BCryptEncrypt(key.h, bytesOf(in), sizeOf(in), &info, nullptr, 0, out.data(), sizeOf(out), &got,
                                      BCRYPT_PAD_OAEP)))
        return false;
    out.resize(got);
    return true;
}

bool rsaDecryptOaep(const Key& k, const std::string& hash, const Bytes& label, const Bytes& in, Bytes& out)
{
    KeyHandle key;
    if (!hashId(hash) || !k.priv || in.size() != k.n.size() || !importRsa(k, true, key)) return false;
    BCRYPT_OAEP_PADDING_INFO info = {};
    info.pszAlgId = hashId(hash);
    info.pbLabel = label.empty() ? nullptr : bytesOf(label);
    info.cbLabel = sizeOf(label);
    ULONG got = 0;
    out.resize(k.n.size());
    if (!BCRYPT_SUCCESS(BCryptDecrypt(key.h, bytesOf(in), sizeOf(in), &info, nullptr, 0, out.data(), sizeOf(out), &got,
                                      BCRYPT_PAD_OAEP)))
        return false;
    out.resize(got);
    return true;
}

bool ecdsaSign(const Key& k, const Bytes& digest, Bytes& sig)
{
    KeyHandle key;
    if (!k.priv || !importEc(k, false, true, key)) return false;
    const Bytes hash = leftmost(digest, k.curve);
    ULONG got = 0;
    sig.resize(2 * fieldBytes(k.curve));
    return BCRYPT_SUCCESS(
               BCryptSignHash(key.h, nullptr, bytesOf(hash), sizeOf(hash), sig.data(), sizeOf(sig), &got, 0)) &&
           got == sig.size();
}

bool ecdsaVerify(const Key& k, const Bytes& digest, const Bytes& sig)
{
    KeyHandle key;
    if (sig.size() != 2 * fieldBytes(k.curve) || !importEc(k, false, false, key)) return false;
    const Bytes hash = leftmost(digest, k.curve);
    return BCRYPT_SUCCESS(
        BCryptVerifySignature(key.h, nullptr, bytesOf(hash), sizeOf(hash), bytesOf(sig), sizeOf(sig), 0));
}

bool ed25519Sign(const Key&, const Bytes&, Bytes&)
{
    return false;
}

bool ed25519Verify(const Key&, const Bytes&, const Bytes&)
{
    return false;
}

bool agree(const Key& mine, const Key& peer, Bytes& secret)
{
    if (!mine.priv || mine.kind != peer.kind || mine.curve != peer.curve) return false;
    if (mine.kind == Kind::X25519) return x25519(mine.s, peer.x, secret);
    if (mine.kind != Kind::Ec) return false;
    KeyHandle a, b;
    if (!importEc(mine, true, true, a) || !importEc(peer, true, false, b) ||
        !rawSecret(a, b, fieldBytes(mine.curve), secret))
        return false;
    std::reverse(secret.begin(), secret.end());
    return true;
}

} // namespace brokit::api::asym

#endif // _WIN32
