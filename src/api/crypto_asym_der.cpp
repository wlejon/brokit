// crypto_asym.h's encodings (SPKI, PKCS#8, PKCS#1, SEC1) and the checks that
// are the same over every library.

#include "api/crypto_asym.h"

#include <algorithm>
#include <initializer_list>
#include <utility>

namespace brokit::api::asym {

size_t fieldBytes(Curve c)
{
    switch (c) {
    case Curve::P256: return 32;
    case Curve::P384: return 48;
    case Curve::P521: return 66;
    case Curve::None: break;
    }
    return 0;
}

const char* curveName(Curve c)
{
    switch (c) {
    case Curve::P256: return "P-256";
    case Curve::P384: return "P-384";
    case Curve::P521: return "P-521";
    case Curve::None: break;
    }
    return "";
}

Curve curveNamed(const std::string& name)
{
    if (name == "P-256") return Curve::P256;
    if (name == "P-384") return Curve::P384;
    if (name == "P-521") return Curve::P521;
    return Curve::None;
}

size_t modulusBits(const Key& k)
{
    if (k.n.empty()) return 0;
    size_t bits = (k.n.size() - 1) * 8;
    for (uint8_t top = k.n[0]; top; top = static_cast<uint8_t>(top >> 1)) ++bits;
    return bits;
}

namespace {

// ---- writing DER -------------------------------------------------------------

enum : uint8_t {
    kInteger = 0x02, kBitString = 0x03, kOctetString = 0x04, kNull = 0x05, kOid = 0x06,
    kSequence = 0x30, kContext0 = 0xA0, kContext1 = 0xA1, kContext1Primitive = 0x81,
};

Bytes tlv(uint8_t tag, const Bytes& body)
{
    Bytes out{tag};
    const size_t n = body.size();
    if (n < 0x80) {
        out.push_back(static_cast<uint8_t>(n));
    } else {
        int bytes = 0;
        for (size_t v = n; v; v >>= 8) ++bytes;
        out.push_back(static_cast<uint8_t>(0x80 | bytes));
        for (int i = bytes - 1; i >= 0; --i) out.push_back(static_cast<uint8_t>(n >> (8 * i)));
    }
    out.insert(out.end(), body.begin(), body.end());
    return out;
}

Bytes join(std::initializer_list<Bytes> parts)
{
    Bytes out;
    for (const Bytes& p : parts) out.insert(out.end(), p.begin(), p.end());
    return out;
}

Bytes integer(const Bytes& magnitude)
{
    Bytes body;
    if (magnitude.empty() || (magnitude[0] & 0x80)) body.push_back(0);
    body.insert(body.end(), magnitude.begin(), magnitude.end());
    return tlv(kInteger, body);
}

Bytes bitString(const Bytes& bits)
{
    Bytes body{0};  // no unused bits
    body.insert(body.end(), bits.begin(), bits.end());
    return tlv(kBitString, body);
}

const Bytes kOidRsa{0x2A, 0x86, 0x48, 0x86, 0xF7, 0x0D, 0x01, 0x01, 0x01};
const Bytes kOidEc{0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01};
const Bytes kOidP256{0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07};
const Bytes kOidP384{0x2B, 0x81, 0x04, 0x00, 0x22};
const Bytes kOidP521{0x2B, 0x81, 0x04, 0x00, 0x23};
const Bytes kOidX25519{0x2B, 0x65, 0x6E};
const Bytes kOidEd25519{0x2B, 0x65, 0x70};

const Bytes& curveOid(Curve c)
{
    return c == Curve::P256 ? kOidP256 : c == Curve::P384 ? kOidP384 : kOidP521;
}

Bytes algorithmId(const Key& k)
{
    switch (k.kind) {
    case Kind::Rsa: return tlv(kSequence, join({tlv(kOid, kOidRsa), tlv(kNull, {})}));
    case Kind::Ec: return tlv(kSequence, join({tlv(kOid, kOidEc), tlv(kOid, curveOid(k.curve))}));
    case Kind::Ed25519: return tlv(kSequence, tlv(kOid, kOidEd25519));
    case Kind::X25519: return tlv(kSequence, tlv(kOid, kOidX25519));
    }
    return {};
}

// ---- reading DER ---------------------------------------------------------------

struct Reader {
    const uint8_t* p = nullptr;
    const uint8_t* end = nullptr;

    bool done() const { return p == end; }
    bool at(uint8_t tag) const { return p < end && *p == tag; }

    // The body of the next element, which must have `tag`; past it afterwards.
    // Lengths are DER's: definite and as short as they can be.
    bool take(uint8_t tag, Reader& body)
    {
        if (!at(tag)) return false;
        const uint8_t* q = p + 1;
        if (q >= end) return false;
        size_t n = *q++;
        if (n & 0x80) {
            const size_t count = n & 0x7F;
            if (count == 0 || count > 4 || static_cast<size_t>(end - q) < count || q[0] == 0) return false;
            n = 0;
            for (size_t i = 0; i < count; ++i) n = (n << 8) | *q++;
            if (n < 0x80) return false;
        }
        if (static_cast<size_t>(end - q) < n) return false;
        body = Reader{q, q + n};
        p = q + n;
        return true;
    }
    Bytes rest() const { return Bytes(p, end); }
};

Reader readerOf(const Bytes& b)
{
    return Reader{b.data(), b.data() + b.size()};
}

// A positive INTEGER's magnitude, without leading zeros.
bool takeInteger(Reader& r, Bytes& out)
{
    Reader body;
    if (!r.take(kInteger, body) || body.done() || (*body.p & 0x80)) return false;
    if (*body.p == 0 && body.end - body.p > 1) {
        ++body.p;
        if (!(*body.p & 0x80)) return false;  // a padding DER does not allow
    }
    out = body.rest();
    return !(out.size() == 1 && out[0] == 0);
}

bool takeSmall(Reader& r, uint8_t& out)
{
    Reader body;
    if (!r.take(kInteger, body) || body.end - body.p != 1) return false;
    out = *body.p;
    return true;
}

bool takeBits(Reader& r, uint8_t tag, Bytes& out)
{
    Reader body;
    if (!r.take(tag, body) || body.done() || *body.p != 0) return false;
    ++body.p;
    out = body.rest();
    return true;
}

bool takeCurve(Reader& r, Curve& out)
{
    Reader body;
    if (!r.take(kOid, body)) return false;
    const Bytes oid = body.rest();
    out = oid == kOidP256 ? Curve::P256 : oid == kOidP384 ? Curve::P384 : oid == kOidP521 ? Curve::P521 : Curve::None;
    return out != Curve::None;
}

bool takeAlgorithm(Reader& r, Key& k)
{
    Reader seq, oidBody;
    if (!r.take(kSequence, seq) || !seq.take(kOid, oidBody)) return false;
    const Bytes oid = oidBody.rest();
    if (oid == kOidRsa) {
        k.kind = Kind::Rsa;
        if (seq.done()) return true;
        Reader null;
        return seq.take(kNull, null) && null.done() && seq.done();
    }
    if (oid == kOidEc) {
        k.kind = Kind::Ec;
        return takeCurve(seq, k.curve) && seq.done();
    }
    if (oid == kOidEd25519) k.kind = Kind::Ed25519;
    else if (oid == kOidX25519) k.kind = Kind::X25519;
    else return false;
    return seq.done();
}

bool readPublic(const Bytes& bits, Key& k)
{
    switch (k.kind) {
    case Kind::Rsa: return decodeRsaPublic(bits, k);
    case Kind::Ec: return decodePoint(k.curve, bits.data(), bits.size(), k);
    case Kind::Ed25519:
    case Kind::X25519:
        if (bits.size() != 32) return false;
        k.x = bits;
        return true;
    }
    return false;
}

} // namespace

// ---- points --------------------------------------------------------------------

Bytes encodePoint(const Key& k)
{
    return join({Bytes{0x04}, k.x, k.y});
}

bool decodePoint(Curve c, const uint8_t* data, size_t size, Key& out)
{
    const size_t w = fieldBytes(c);
    if (w == 0 || size == 0) return false;
    out.kind = Kind::Ec;
    out.curve = c;
    if (data[0] == 0x04 && size == 1 + 2 * w) {
        out.x.assign(data + 1, data + 1 + w);
        out.y.assign(data + 1 + w, data + size);
        return true;
    }
    if ((data[0] == 0x02 || data[0] == 0x03) && size == 1 + w) {
        out.x.assign(data + 1, data + size);
        return decompress(c, out.x, data[0] == 0x03, out.y);
    }
    return false;
}

// ---- PKCS#1 and SEC1 -------------------------------------------------------------

Bytes encodeRsaPublic(const Key& k)
{
    return tlv(kSequence, join({integer(k.n), integer(k.e)}));
}

Bytes encodeRsaPrivate(const Key& k)
{
    return tlv(kSequence, join({integer({}), integer(k.n), integer(k.e), integer(k.d), integer(k.p),
                                integer(k.q), integer(k.dp), integer(k.dq), integer(k.qi)}));
}

Bytes encodeEcPrivate(const Key& k, bool withCurve)
{
    Bytes body = join({integer({1}), tlv(kOctetString, k.s)});
    if (withCurve) body = join({body, tlv(kContext0, tlv(kOid, curveOid(k.curve)))});
    if (!k.x.empty()) body = join({body, tlv(kContext1, bitString(encodePoint(k)))});
    return tlv(kSequence, body);
}

bool decodeRsaPublic(const Bytes& der, Key& out)
{
    Reader r = readerOf(der), seq;
    if (!r.take(kSequence, seq) || !r.done()) return false;
    out.kind = Kind::Rsa;
    out.priv = false;
    return takeInteger(seq, out.n) && takeInteger(seq, out.e) && seq.done();
}

bool decodeRsaPrivate(const Bytes& der, Key& out)
{
    Reader r = readerOf(der), seq;
    if (!r.take(kSequence, seq) || !r.done()) return false;
    uint8_t version = 0;
    if (!takeSmall(seq, version) || version != 0) return false;  // 1 is a key of more than two primes
    out.kind = Kind::Rsa;
    out.priv = true;
    for (Bytes* part : {&out.n, &out.e, &out.d, &out.p, &out.q, &out.dp, &out.dq, &out.qi})
        if (!takeInteger(seq, *part)) return false;
    return seq.done();
}

bool decodeEcPrivate(const Bytes& der, Curve c, Key& out)
{
    Reader r = readerOf(der), seq, body;
    if (!r.take(kSequence, seq) || !r.done()) return false;
    uint8_t version = 0;
    if (!takeSmall(seq, version) || version != 1) return false;
    if (!seq.take(kOctetString, body)) return false;
    Bytes scalar = body.rest();
    if (seq.at(kContext0)) {
        Reader params;
        Curve named = Curve::None;
        if (!seq.take(kContext0, params) || !takeCurve(params, named) || !params.done()) return false;
        if (c != Curve::None && named != c) return false;
        c = named;
    }
    const size_t w = fieldBytes(c);
    if (w == 0 || scalar.empty() || scalar.size() > w) return false;
    scalar.insert(scalar.begin(), w - scalar.size(), uint8_t(0));
    out.kind = Kind::Ec;
    out.curve = c;
    out.priv = true;
    out.s = std::move(scalar);
    if (seq.at(kContext1)) {
        Reader pub;
        Bytes bits;
        if (!seq.take(kContext1, pub) || !takeBits(pub, kBitString, bits) || !pub.done()) return false;
        if (!decodePoint(c, bits.data(), bits.size(), out)) return false;
    }
    return seq.done();
}

// ---- SPKI and PKCS#8 ---------------------------------------------------------------

Bytes encodeSpki(const Key& k)
{
    const Bytes pub = k.kind == Kind::Rsa ? encodeRsaPublic(k) : k.kind == Kind::Ec ? encodePoint(k) : k.x;
    return tlv(kSequence, join({algorithmId(k), bitString(pub)}));
}

Bytes encodePkcs8(const Key& k)
{
    const Bytes inner = k.kind == Kind::Rsa  ? encodeRsaPrivate(k)
                        : k.kind == Kind::Ec ? encodeEcPrivate(k, false)
                                             : tlv(kOctetString, k.s);
    return tlv(kSequence, join({integer({}), algorithmId(k), tlv(kOctetString, inner)}));
}

bool decodeSpki(const Bytes& der, Key& out)
{
    out = Key{};
    Reader r = readerOf(der), seq;
    Bytes bits;
    return r.take(kSequence, seq) && r.done() && takeAlgorithm(seq, out) && takeBits(seq, kBitString, bits) &&
           seq.done() && readPublic(bits, out);
}

bool decodePkcs8(const Bytes& der, Key& out)
{
    out = Key{};
    Reader r = readerOf(der), seq, inner;
    uint8_t version = 0;
    if (!r.take(kSequence, seq) || !r.done() || !takeSmall(seq, version) || version > 1) return false;
    if (!takeAlgorithm(seq, out) || !seq.take(kOctetString, inner)) return false;
    const Bytes key = inner.rest();
    switch (out.kind) {
    case Kind::Rsa:
        if (!decodeRsaPrivate(key, out)) return false;
        break;
    case Kind::Ec:
        if (!decodeEcPrivate(key, out.curve, out)) return false;
        break;
    case Kind::Ed25519:
    case Kind::X25519: {
        Reader k = readerOf(key), body;
        if (!k.take(kOctetString, body) || !k.done() || body.end - body.p != 32) return false;
        out.s = body.rest();
        break;
    }
    }
    out.priv = true;
    if (seq.at(kContext0)) {  // attributes, which say nothing about the key
        Reader attributes;
        if (!seq.take(kContext0, attributes)) return false;
    }
    if (version == 1 && seq.at(kContext1Primitive)) {  // RFC 5958's public half
        Bytes bits;
        if (!takeBits(seq, kContext1Primitive, bits)) return false;
        Key pub;
        pub.kind = out.kind;
        pub.curve = out.curve;
        if (!readPublic(bits, pub)) return false;
        if (out.kind == Kind::Rsa) {
            if (pub.n != out.n || pub.e != out.e) return false;
        } else {
            if (!out.x.empty() && (out.x != pub.x || out.y != pub.y)) return false;
            out.x = pub.x;
            out.y = pub.y;
        }
    }
    return seq.done();
}

// ---- the checks ------------------------------------------------------------------

namespace {

bool allZero(const Bytes& b)
{
    return std::all_of(b.begin(), b.end(), [](uint8_t v) { return v == 0; });
}

// What the private half signs, the public half accepts.
bool signsForItself(const Key& k)
{
    const Bytes digest(32, 0x5A);
    Bytes sig;
    switch (k.kind) {
    case Kind::Rsa:
        return rsaSign(k, RsaPadding::Pkcs1, "SHA-256", 0, digest, sig) &&
               rsaVerify(k, RsaPadding::Pkcs1, "SHA-256", 0, digest, sig);
    case Kind::Ec: return ecdsaSign(k, digest, sig) && ecdsaVerify(k, digest, sig);
    case Kind::Ed25519: return ed25519Sign(k, digest, sig) && ed25519Verify(k, digest, sig);
    case Kind::X25519: break;
    }
    return false;
}

} // namespace

bool complete(Key& k)
{
    if (!supported(k.kind)) return false;
    if (k.kind == Kind::Rsa) {
        const size_t bits = modulusBits(k);
        if (bits < 512 || bits > 16384 || !(k.n.back() & 1)) return false;
        if (k.e.empty() || k.e.size() > k.n.size() || !(k.e.back() & 1) || k.e == Bytes{1}) return false;
        return !k.priv || (backend::rsaConsistent(k) && signsForItself(k));
    }
    const size_t w = k.kind == Kind::Ec ? fieldBytes(k.curve) : 32;
    if (w == 0) return false;
    const bool hasPublic = !k.x.empty();
    if (hasPublic && (k.x.size() != w || k.y.size() != (k.kind == Kind::Ec ? w : 0))) return false;
    if (!k.priv) return hasPublic && (k.kind != Kind::Ec || backend::validPoint(k));
    if (k.s.size() != w || (k.kind == Kind::Ec && allZero(k.s))) return false;
    if (!hasPublic) return backend::derivePublic(k);
    if (k.kind == Kind::X25519) {
        Key derived = k;
        return backend::derivePublic(derived) && derived.x == k.x;
    }
    return (k.kind != Kind::Ec || backend::validPoint(k)) && signsForItself(k);
}

} // namespace brokit::api::asym
