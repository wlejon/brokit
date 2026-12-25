// crypto_asym.h over OpenSSL's libcrypto (1.1.1 and 3.x). Keys go in and out
// as the DER crypto_asym_der.cpp writes and reads, which both versions take
// without the interfaces 3.0 deprecated.

#ifndef _WIN32

#include "api/crypto_asym.h"

#include <openssl/bn.h>
#include <openssl/ec.h>
#include <openssl/ecdsa.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/obj_mac.h>
#include <openssl/opensslv.h>
#include <openssl/rsa.h>
#include <openssl/x509.h>

#include <cstring>
#include <memory>
#include <string>

namespace brokit::api::asym {

namespace {

template <typename T, void (*Free)(T*)>
struct Freer {
    void operator()(T* p) const { Free(p); }
};
using Pkey = std::unique_ptr<EVP_PKEY, Freer<EVP_PKEY, EVP_PKEY_free>>;
using PkeyCtx = std::unique_ptr<EVP_PKEY_CTX, Freer<EVP_PKEY_CTX, EVP_PKEY_CTX_free>>;
using MdCtx = std::unique_ptr<EVP_MD_CTX, Freer<EVP_MD_CTX, EVP_MD_CTX_free>>;
using Pkcs8 = std::unique_ptr<PKCS8_PRIV_KEY_INFO, Freer<PKCS8_PRIV_KEY_INFO, PKCS8_PRIV_KEY_INFO_free>>;
using Num = std::unique_ptr<BIGNUM, Freer<BIGNUM, BN_clear_free>>;
using NumCtx = std::unique_ptr<BN_CTX, Freer<BN_CTX, BN_CTX_free>>;
using Group = std::unique_ptr<EC_GROUP, Freer<EC_GROUP, EC_GROUP_free>>;
using Point = std::unique_ptr<EC_POINT, Freer<EC_POINT, EC_POINT_free>>;
using EcSig = std::unique_ptr<ECDSA_SIG, Freer<ECDSA_SIG, ECDSA_SIG_free>>;

// Each failure leaves entries on the thread's error queue, which other users
// of the library on this thread (curl) would take for their own.
struct ErrorScope {
    ErrorScope() { ERR_set_mark(); }
    ~ErrorScope() { ERR_pop_to_mark(); }
};

const EVP_MD* mdFor(const std::string& hash)
{
    if (hash == "SHA-1") return EVP_sha1();
    if (hash == "SHA-256") return EVP_sha256();
    if (hash == "SHA-384") return EVP_sha384();
    if (hash == "SHA-512") return EVP_sha512();
    return nullptr;
}

int nidOf(Curve c)
{
    switch (c) {
    case Curve::P256: return NID_X9_62_prime256v1;
    case Curve::P384: return NID_secp384r1;
    case Curve::P521: return NID_secp521r1;
    case Curve::None: break;
    }
    return NID_undef;
}

Pkey publicPkey(const Key& k)
{
    const Bytes der = encodeSpki(k);
    const unsigned char* p = der.data();
    return Pkey(d2i_PUBKEY(nullptr, &p, static_cast<long>(der.size())));
}

Pkey privatePkey(const Key& k)
{
    if (!k.priv) return {};
    Bytes der = encodePkcs8(k);
    const unsigned char* p = der.data();
    const Pkcs8 info(d2i_PKCS8_PRIV_KEY_INFO(nullptr, &p, static_cast<long>(der.size())));
    Pkey key(info ? EVP_PKCS82PKEY(info.get()) : nullptr);
    OPENSSL_cleanse(der.data(), der.size());
    return key;
}

bool readPublic(EVP_PKEY* pkey, Key& out)
{
    unsigned char* der = nullptr;
    const int size = i2d_PUBKEY(pkey, &der);
    if (size <= 0) return false;
    const Bytes bytes(der, der + size);
    OPENSSL_free(der);
    return decodeSpki(bytes, out);
}

// A generated key, both halves.
bool readPrivate(EVP_PKEY* pkey, Key& out)
{
    const Pkcs8 info(EVP_PKEY2PKCS8(pkey));
    unsigned char* der = nullptr;
    const int size = info ? i2d_PKCS8_PRIV_KEY_INFO(info.get(), &der) : 0;
    if (size <= 0) return false;
    Bytes bytes(der, der + size);
    OPENSSL_clear_free(der, static_cast<size_t>(size));
    const bool ok = decodePkcs8(bytes, out);
    OPENSSL_cleanse(bytes.data(), bytes.size());
    if (!ok) return false;
    Key pub;
    if (!readPublic(pkey, pub)) return false;
    out.x = pub.x;
    out.y = pub.y;
    return true;
}

Num number(const Bytes& b)
{
    return Num(BN_bin2bn(b.data(), static_cast<int>(b.size()), nullptr));
}

// The context for one RSA signature or one encryption, set up as asked.
PkeyCtx signContext(EVP_PKEY* pkey, bool verify, RsaPadding pad, const EVP_MD* md, size_t salt)
{
    PkeyCtx ctx(EVP_PKEY_CTX_new(pkey, nullptr));
    if (!ctx) return {};
    const bool pss = pad == RsaPadding::Pss;
    if ((verify ? EVP_PKEY_verify_init(ctx.get()) : EVP_PKEY_sign_init(ctx.get())) != 1 ||
        EVP_PKEY_CTX_set_rsa_padding(ctx.get(), pss ? RSA_PKCS1_PSS_PADDING : RSA_PKCS1_PADDING) != 1 ||
        EVP_PKEY_CTX_set_signature_md(ctx.get(), md) != 1)
        return {};
    if (pss && (EVP_PKEY_CTX_set_rsa_mgf1_md(ctx.get(), md) != 1 ||
                EVP_PKEY_CTX_set_rsa_pss_saltlen(ctx.get(), static_cast<int>(salt)) != 1))
        return {};
    return ctx;
}

PkeyCtx oaepContext(EVP_PKEY* pkey, bool decrypt, const EVP_MD* md, const Bytes& label)
{
    PkeyCtx ctx(EVP_PKEY_CTX_new(pkey, nullptr));
    if (!ctx) return {};
    if ((decrypt ? EVP_PKEY_decrypt_init(ctx.get()) : EVP_PKEY_encrypt_init(ctx.get())) != 1 ||
        EVP_PKEY_CTX_set_rsa_padding(ctx.get(), RSA_PKCS1_OAEP_PADDING) != 1 ||
        EVP_PKEY_CTX_set_rsa_oaep_md(ctx.get(), md) != 1 || EVP_PKEY_CTX_set_rsa_mgf1_md(ctx.get(), md) != 1)
        return {};
    if (!label.empty()) {
        // The context owns the label's copy once it has taken it.
        auto* copy = static_cast<unsigned char*>(OPENSSL_malloc(label.size()));
        if (!copy) return {};
        std::memcpy(copy, label.data(), label.size());
        if (EVP_PKEY_CTX_set0_rsa_oaep_label(ctx.get(), copy, static_cast<int>(label.size())) != 1) {
            OPENSSL_free(copy);
            return {};
        }
    }
    return ctx;
}

bool samePrivate(const Num& got, const Num& want)
{
    return got && want && BN_cmp(got.get(), want.get()) == 0;
}

} // namespace

bool supported(Kind)
{
    return true;
}

// ---- making keys ---------------------------------------------------------------------------

bool generateRsa(uint32_t bits, const Bytes& e, Key& out)
{
    const ErrorScope errors;
    if (e.empty() || !(e.back() & 1) || e == Bytes{1} || bits < 512 || bits > 16384) return false;
    PkeyCtx ctx(EVP_PKEY_CTX_new_id(EVP_PKEY_RSA, nullptr));
    Num exponent = number(e);
    if (!ctx || !exponent || EVP_PKEY_keygen_init(ctx.get()) != 1 ||
        EVP_PKEY_CTX_set_rsa_keygen_bits(ctx.get(), static_cast<int>(bits)) != 1)
        return false;
#if OPENSSL_VERSION_NUMBER >= 0x30000000L
    if (EVP_PKEY_CTX_set1_rsa_keygen_pubexp(ctx.get(), exponent.get()) != 1) return false;
#else
    if (EVP_PKEY_CTX_set_rsa_keygen_pubexp(ctx.get(), exponent.get()) != 1) return false;
    exponent.release();  // the context's now
#endif
    EVP_PKEY* made = nullptr;
    if (EVP_PKEY_keygen(ctx.get(), &made) != 1) return false;
    const Pkey pkey(made);
    return readPrivate(pkey.get(), out);
}

bool generateEc(Curve c, Key& out)
{
    const ErrorScope errors;
    PkeyCtx ctx(EVP_PKEY_CTX_new_id(EVP_PKEY_EC, nullptr));
    EVP_PKEY* made = nullptr;
    if (!ctx || EVP_PKEY_keygen_init(ctx.get()) != 1 ||
        EVP_PKEY_CTX_set_ec_paramgen_curve_nid(ctx.get(), nidOf(c)) != 1 || EVP_PKEY_keygen(ctx.get(), &made) != 1)
        return false;
    const Pkey pkey(made);
    return readPrivate(pkey.get(), out);
}

bool generateOkp(Kind kind, Key& out)
{
    const ErrorScope errors;
    if (kind != Kind::Ed25519 && kind != Kind::X25519) return false;
    PkeyCtx ctx(EVP_PKEY_CTX_new_id(kind == Kind::X25519 ? EVP_PKEY_X25519 : EVP_PKEY_ED25519, nullptr));
    EVP_PKEY* made = nullptr;
    if (!ctx || EVP_PKEY_keygen_init(ctx.get()) != 1 || EVP_PKEY_keygen(ctx.get(), &made) != 1) return false;
    const Pkey pkey(made);
    return readPrivate(pkey.get(), out);
}

bool decompress(Curve c, const Bytes& x, bool odd, Bytes& y)
{
    const ErrorScope errors;
    const size_t w = fieldBytes(c);
    if (w == 0 || x.size() != w) return false;
    const Group group(EC_GROUP_new_by_curve_name(nidOf(c)));
    const Point point(group ? EC_POINT_new(group.get()) : nullptr);
    if (!point) return false;
    Bytes packed{static_cast<uint8_t>(odd ? 3 : 2)};
    packed.insert(packed.end(), x.begin(), x.end());
    Bytes full(1 + 2 * w);
    if (EC_POINT_oct2point(group.get(), point.get(), packed.data(), packed.size(), nullptr) != 1 ||
        EC_POINT_point2oct(group.get(), point.get(), POINT_CONVERSION_UNCOMPRESSED, full.data(), full.size(),
                           nullptr) != full.size())
        return false;
    y.assign(full.begin() + static_cast<std::ptrdiff_t>(1 + w), full.end());
    return true;
}

namespace backend {

bool derivePublic(Key& k)
{
    const ErrorScope errors;
    k.x.clear();
    k.y.clear();
    const Pkey pkey = privatePkey(k);
    Key pub;
    if (!pkey || !readPublic(pkey.get(), pub)) return false;
    k.x = pub.x;
    k.y = pub.y;
    return true;
}

bool validPoint(const Key& k)
{
    const ErrorScope errors;
    return publicPkey(k) != nullptr;
}

bool rsaConsistent(const Key& k)
{
    const ErrorScope errors;
    const NumCtx ctx(BN_CTX_new());
    const Num n = number(k.n), e = number(k.e), d = number(k.d), p = number(k.p), q = number(k.q);
    const Num dp = number(k.dp), dq = number(k.dq), qi = number(k.qi);
    const Num p1(BN_new()), q1(BN_new()), got(BN_new()), product(BN_new());
    if (!ctx || !n || !e || !d || !p || !q || !dp || !dq || !qi || !p1 || !q1 || !got || !product) return false;
    if (BN_cmp(p.get(), BN_value_one()) <= 0 || BN_cmp(q.get(), BN_value_one()) <= 0) return false;
    if (BN_mul(got.get(), p.get(), q.get(), ctx.get()) != 1 || !samePrivate(got, n)) return false;
    if (BN_sub(p1.get(), p.get(), BN_value_one()) != 1 || BN_sub(q1.get(), q.get(), BN_value_one()) != 1) return false;
    if (BN_mod(got.get(), d.get(), p1.get(), ctx.get()) != 1 || !samePrivate(got, dp)) return false;
    if (BN_mod(got.get(), d.get(), q1.get(), ctx.get()) != 1 || !samePrivate(got, dq)) return false;
    if (BN_cmp(qi.get(), p.get()) >= 0) return false;
    // qi * q is 1 modulo p, e * d is 1 modulo p - 1 and q - 1.
    return BN_mod_mul(got.get(), qi.get(), q.get(), p.get(), ctx.get()) == 1 && BN_is_one(got.get()) &&
           BN_mul(product.get(), e.get(), d.get(), ctx.get()) == 1 &&
           BN_mod(got.get(), product.get(), p1.get(), ctx.get()) == 1 && BN_is_one(got.get()) &&
           BN_mod(got.get(), product.get(), q1.get(), ctx.get()) == 1 && BN_is_one(got.get());
}

} // namespace backend

// ---- using keys ---------------------------------------------------------------------------

bool rsaSign(const Key& k, RsaPadding pad, const std::string& hash, size_t salt, const Bytes& digest, Bytes& sig)
{
    const ErrorScope errors;
    const EVP_MD* md = mdFor(hash);
    if (!md || salt > k.n.size()) return false;
    const Pkey pkey = privatePkey(k);
    const PkeyCtx ctx = pkey ? signContext(pkey.get(), false, pad, md, salt) : PkeyCtx{};
    size_t size = k.n.size();
    sig.resize(size);
    if (!ctx || EVP_PKEY_sign(ctx.get(), sig.data(), &size, digest.data(), digest.size()) != 1) return false;
    sig.resize(size);
    return true;
}

bool rsaVerify(const Key& k, RsaPadding pad, const std::string& hash, size_t salt, const Bytes& digest,
               const Bytes& sig)
{
    const ErrorScope errors;
    const EVP_MD* md = mdFor(hash);
    if (!md || salt > k.n.size() || sig.size() != k.n.size()) return false;
    const Pkey pkey = publicPkey(k);
    const PkeyCtx ctx = pkey ? signContext(pkey.get(), true, pad, md, salt) : PkeyCtx{};
    return ctx && EVP_PKEY_verify(ctx.get(), sig.data(), sig.size(), digest.data(), digest.size()) == 1;
}

bool rsaEncryptOaep(const Key& k, const std::string& hash, const Bytes& label, const Bytes& in, Bytes& out)
{
    const ErrorScope errors;
    const EVP_MD* md = mdFor(hash);
    const Pkey pkey = md ? publicPkey(k) : Pkey{};
    const PkeyCtx ctx = pkey ? oaepContext(pkey.get(), false, md, label) : PkeyCtx{};
    const unsigned char none = 0;
    size_t size = k.n.size();
    out.resize(size);
    if (!ctx || EVP_PKEY_encrypt(ctx.get(), out.data(), &size, in.empty() ? &none : in.data(), in.size()) != 1)
        return false;
    out.resize(size);
    return true;
}

bool rsaDecryptOaep(const Key& k, const std::string& hash, const Bytes& label, const Bytes& in, Bytes& out)
{
    const ErrorScope errors;
    const EVP_MD* md = mdFor(hash);
    if (!md || in.size() != k.n.size()) return false;
    const Pkey pkey = privatePkey(k);
    const PkeyCtx ctx = pkey ? oaepContext(pkey.get(), true, md, label) : PkeyCtx{};
    size_t size = k.n.size();
    out.resize(size);
    if (!ctx || EVP_PKEY_decrypt(ctx.get(), out.data(), &size, in.data(), in.size()) != 1) return false;
    out.resize(size);
    return true;
}

bool ecdsaSign(const Key& k, const Bytes& digest, Bytes& sig)
{
    const ErrorScope errors;
    const Pkey pkey = privatePkey(k);
    const PkeyCtx ctx(pkey ? EVP_PKEY_CTX_new(pkey.get(), nullptr) : nullptr);
    size_t size = 0;
    if (!ctx || EVP_PKEY_sign_init(ctx.get()) != 1 ||
        EVP_PKEY_sign(ctx.get(), nullptr, &size, digest.data(), digest.size()) != 1)
        return false;
    Bytes der(size);
    if (EVP_PKEY_sign(ctx.get(), der.data(), &size, digest.data(), digest.size()) != 1) return false;
    const unsigned char* p = der.data();
    const EcSig parts(d2i_ECDSA_SIG(nullptr, &p, static_cast<long>(size)));
    if (!parts) return false;
    const BIGNUM* r = nullptr;
    const BIGNUM* s = nullptr;
    ECDSA_SIG_get0(parts.get(), &r, &s);
    const int w = static_cast<int>(fieldBytes(k.curve));
    sig.assign(static_cast<size_t>(2 * w), 0);
    return BN_bn2binpad(r, sig.data(), w) == w && BN_bn2binpad(s, sig.data() + w, w) == w;
}

bool ecdsaVerify(const Key& k, const Bytes& digest, const Bytes& sig)
{
    const ErrorScope errors;
    const size_t w = fieldBytes(k.curve);
    if (w == 0 || sig.size() != 2 * w) return false;
    const EcSig parts(ECDSA_SIG_new());
    Num r(BN_bin2bn(sig.data(), static_cast<int>(w), nullptr));
    Num s(BN_bin2bn(sig.data() + w, static_cast<int>(w), nullptr));
    if (!parts || !r || !s || ECDSA_SIG_set0(parts.get(), r.get(), s.get()) != 1) return false;
    r.release();  // the signature's now
    s.release();
    unsigned char* der = nullptr;
    const int size = i2d_ECDSA_SIG(parts.get(), &der);
    if (size <= 0) return false;
    const Bytes encoded(der, der + size);
    OPENSSL_free(der);
    const Pkey pkey = publicPkey(k);
    const PkeyCtx ctx(pkey ? EVP_PKEY_CTX_new(pkey.get(), nullptr) : nullptr);
    return ctx && EVP_PKEY_verify_init(ctx.get()) == 1 &&
           EVP_PKEY_verify(ctx.get(), encoded.data(), encoded.size(), digest.data(), digest.size()) == 1;
}

bool ed25519Sign(const Key& k, const Bytes& message, Bytes& sig)
{
    const ErrorScope errors;
    const Pkey pkey = privatePkey(k);
    const MdCtx ctx(EVP_MD_CTX_new());
    size_t size = 64;
    sig.resize(size);
    return pkey && ctx && EVP_DigestSignInit(ctx.get(), nullptr, nullptr, nullptr, pkey.get()) == 1 &&
           EVP_DigestSign(ctx.get(), sig.data(), &size, message.data(), message.size()) == 1 && size == 64;
}

bool ed25519Verify(const Key& k, const Bytes& message, const Bytes& sig)
{
    const ErrorScope errors;
    if (sig.size() != 64) return false;
    const Pkey pkey = publicPkey(k);
    const MdCtx ctx(EVP_MD_CTX_new());
    return pkey && ctx && EVP_DigestVerifyInit(ctx.get(), nullptr, nullptr, nullptr, pkey.get()) == 1 &&
           EVP_DigestVerify(ctx.get(), sig.data(), sig.size(), message.data(), message.size()) == 1;
}

bool agree(const Key& mine, const Key& peer, Bytes& secret)
{
    const ErrorScope errors;
    if (!mine.priv || mine.kind != peer.kind || mine.curve != peer.curve) return false;
    if (mine.kind != Kind::Ec && mine.kind != Kind::X25519) return false;
    const Pkey a = privatePkey(mine);
    const Pkey b = publicPkey(peer);
    const PkeyCtx ctx(a && b ? EVP_PKEY_CTX_new(a.get(), nullptr) : nullptr);
    size_t size = 0;
    if (!ctx || EVP_PKEY_derive_init(ctx.get()) != 1 || EVP_PKEY_derive_set_peer(ctx.get(), b.get()) != 1 ||
        EVP_PKEY_derive(ctx.get(), nullptr, &size) != 1)
        return false;
    secret.assign(size, 0);
    if (EVP_PKEY_derive(ctx.get(), secret.data(), &size) != 1) return false;
    secret.resize(size);
    return true;
}

} // namespace brokit::api::asym

#endif // _WIN32
