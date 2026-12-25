// tls_session.h over OpenSSL (1.1.1 and 3.x), with a pair of memory BIOs for
// the wire.

#ifndef _WIN32

#include "api/tls_session.h"

#include <openssl/bio.h>
#include <openssl/err.h>
#include <openssl/evp.h>
#include <openssl/ssl.h>
#include <openssl/x509.h>
#include <openssl/x509v3.h>
#include <openssl/x509_vfy.h>

#include <arpa/inet.h>

namespace brokit::api::tls {

namespace {

struct Free {
    void operator()(SSL_CTX* p) const { SSL_CTX_free(p); }
    void operator()(SSL* p) const { SSL_free(p); }
    void operator()(X509* p) const { X509_free(p); }
    void operator()(EVP_PKEY* p) const { EVP_PKEY_free(p); }
    void operator()(X509_STORE* p) const { X509_STORE_free(p); }
    void operator()(X509_STORE_CTX* p) const { X509_STORE_CTX_free(p); }
    void operator()(STACK_OF(X509)* p) const { sk_X509_pop_free(p, X509_free); }
};
template <typename T>
using Own = std::unique_ptr<T, Free>;

std::string lastError(const char* what)
{
    const unsigned long code = ERR_get_error();
    ERR_clear_error();
    if (!code) return what;
    char text[256] = {};
    ERR_error_string_n(code, text, sizeof(text));
    return std::string(what) + ": " + text;
}

Own<X509> certificate(const Bytes& der)
{
    const unsigned char* at = der.data();
    return Own<X509>(d2i_X509(nullptr, &at, static_cast<long>(der.size())));
}

Bytes derOf(X509* cert)
{
    const int size = i2d_X509(cert, nullptr);
    Bytes out(static_cast<size_t>(size > 0 ? size : 0));
    unsigned char* at = out.data();
    if (size > 0) i2d_X509(cert, &at);
    return out;
}

int versionNumber(Version v) { return v == Version::Tls12 ? TLS1_2_VERSION : TLS1_3_VERSION; }

struct OpensslCredentials : Credentials {
    Own<SSL_CTX> ctx;
};

Bytes alpnWire(const std::vector<std::string>& names)
{
    Bytes out;
    for (const std::string& name : names) {
        if (name.empty() || name.size() > 255) continue;
        out.push_back(static_cast<uint8_t>(name.size()));
        out.insert(out.end(), name.begin(), name.end());
    }
    return out;
}

class OpensslSession : public Session {
public:
    std::shared_ptr<Credentials> credentials;
    Own<SSL> ssl;
    Bytes offered;   // the server's one choice, as ALPN writes it

    bool feed(const uint8_t* data, size_t size, Bytes& wire, Bytes& plain, std::string& error) override
    {
        ERR_clear_error();
        if (size > 0 && BIO_write(SSL_get_rbio(ssl.get()), data, static_cast<int>(size)) != static_cast<int>(size)) {
            error = "out of memory";
            return false;
        }
        bool good = true;
        if (!open) {
            const int rc = SSL_do_handshake(ssl.get());
            if (rc == 1) open = true;
            else good = waits(rc, "TLS handshake failed", error);
        }
        while (good && open && !peerEnded) {
            uint8_t buffer[16384];
            const int n = SSL_read(ssl.get(), buffer, sizeof(buffer));
            if (n > 0) {
                plain.insert(plain.end(), buffer, buffer + n);
                continue;
            }
            if (SSL_get_error(ssl.get(), n) == SSL_ERROR_ZERO_RETURN) peerEnded = true;
            else good = waits(n, "TLS read failed", error);
            break;
        }
        drain(wire);
        return good;
    }

    bool write(const uint8_t* data, size_t size, Bytes& wire, std::string& error) override
    {
        ERR_clear_error();
        while (size > 0) {
            const int part = static_cast<int>(size > (1u << 20) ? (1u << 20) : size);
            const int n = SSL_write(ssl.get(), data, part);
            if (n <= 0) {
                error = lastError("TLS write failed");
                return false;
            }
            data += n;
            size -= static_cast<size_t>(n);
        }
        drain(wire);
        return true;
    }

    void end(Bytes& wire) override
    {
        if (open) SSL_shutdown(ssl.get());
        ERR_clear_error();
        drain(wire);
    }

    std::string alpn() const override
    {
        const unsigned char* name = nullptr;
        unsigned size = 0;
        SSL_get0_alpn_selected(ssl.get(), &name, &size);
        return name ? std::string(reinterpret_cast<const char*>(name), size) : std::string();
    }
    std::string cipher() const override
    {
        const SSL_CIPHER* c = SSL_get_current_cipher(ssl.get());
        const char* name = c ? SSL_CIPHER_standard_name(c) : nullptr;
        return name ? name : "";
    }
    std::string version() const override { return SSL_get_version(ssl.get()); }

    std::vector<Bytes> peerChain() const override
    {
        std::vector<Bytes> out;
        Own<X509> own(SSL_get_peer_certificate(ssl.get()));
        if (!own) return out;
        out.push_back(derOf(own.get()));
        STACK_OF(X509)* rest = SSL_get_peer_cert_chain(ssl.get());
        for (int i = 0; rest && i < sk_X509_num(rest); ++i) {
            Bytes der = derOf(sk_X509_value(rest, i));
            if (der != out[0]) out.push_back(std::move(der));   // (a client's has the first one too)
        }
        return out;
    }

private:
    // Whether the answer `rc` only means that more has to come.
    bool waits(int rc, const char* what, std::string& error)
    {
        const int why = SSL_get_error(ssl.get(), rc);
        if (why == SSL_ERROR_WANT_READ || why == SSL_ERROR_WANT_WRITE) return true;
        error = lastError(what);
        return false;
    }
    void drain(Bytes& wire)
    {
        BIO* out = SSL_get_wbio(ssl.get());
        for (size_t left = BIO_ctrl_pending(out); left > 0; left = BIO_ctrl_pending(out)) {
            const size_t at = wire.size();
            wire.resize(at + left);
            const int n = BIO_read(out, wire.data() + at, static_cast<int>(left));
            wire.resize(at + static_cast<size_t>(n > 0 ? n : 0));
            if (n <= 0) break;
        }
    }
};

int chooseProtocol(SSL* ssl, const unsigned char** out, unsigned char* outSize, const unsigned char* in, unsigned size, void*)
{
    const auto* self = static_cast<const OpensslSession*>(SSL_get_app_data(ssl));
    if (!self || self->offered.empty()) return SSL_TLSEXT_ERR_NOACK;
    unsigned char* chosen = nullptr;
    if (SSL_select_next_proto(&chosen, outSize, self->offered.data(), static_cast<unsigned>(self->offered.size()), in, size) !=
        OPENSSL_NPN_NEGOTIATED)
        return SSL_TLSEXT_ERR_NOACK;
    *out = chosen;
    return SSL_TLSEXT_ERR_OK;
}

// The certificate is looked at once the handshake is done (verifyChain).
int takeAny(int, X509_STORE_CTX*) { return 1; }

} // namespace

std::shared_ptr<Credentials> makeCredentials(const Identity& identity, std::string& error)
{
    ERR_clear_error();
    auto out = std::make_shared<OpensslCredentials>();
    out->ctx.reset(SSL_CTX_new(identity.client ? TLS_client_method() : TLS_server_method()));
    SSL_CTX* ctx = out->ctx.get();
    if (!ctx) {
        error = lastError("SSL_CTX_new");
        return nullptr;
    }
    SSL_CTX_set_min_proto_version(ctx, versionNumber(identity.min));
    SSL_CTX_set_max_proto_version(ctx, versionNumber(identity.max));
    SSL_CTX_set_options(ctx, SSL_OP_NO_RENEGOTIATION | SSL_OP_NO_COMPRESSION);
    SSL_CTX_set_mode(ctx, SSL_MODE_RELEASE_BUFFERS);
    static const unsigned char kContext[] = "brokit";
    SSL_CTX_set_session_id_context(ctx, kContext, sizeof(kContext) - 1);
    if (identity.client && identity.chain.empty()) return out;

    if (!identity.client) SSL_CTX_set_alpn_select_cb(ctx, chooseProtocol, nullptr);
    for (size_t i = 0; i < identity.chain.size(); ++i) {
        Own<X509> cert = certificate(identity.chain[i]);
        const bool taken = cert && (i == 0 ? SSL_CTX_use_certificate(ctx, cert.get()) == 1 : SSL_CTX_add1_chain_cert(ctx, cert.get()) == 1);
        if (!taken) {
            error = lastError("the certificate cannot be used");
            return nullptr;
        }
    }
    const unsigned char* at = identity.key.data();
    Own<EVP_PKEY> key(d2i_AutoPrivateKey(nullptr, &at, static_cast<long>(identity.key.size())));
    if (!key || SSL_CTX_use_PrivateKey(ctx, key.get()) != 1 || SSL_CTX_check_private_key(ctx) != 1) {
        error = lastError("the private key cannot be used with the certificate");
        return nullptr;
    }
    return out;
}

std::unique_ptr<Session> openSession(const std::shared_ptr<Credentials>& credentials, const SessionOptions& options,
                                     std::string& error)
{
    auto* from = static_cast<OpensslCredentials*>(credentials.get());
    auto out = std::make_unique<OpensslSession>();
    out->credentials = credentials;
    out->ssl.reset(SSL_new(from->ctx.get()));
    BIO* in = BIO_new(BIO_s_mem());
    BIO* wire = BIO_new(BIO_s_mem());
    if (!out->ssl || !in || !wire) {
        BIO_free(in);
        BIO_free(wire);
        error = lastError("SSL_new");
        return nullptr;
    }
    BIO_set_mem_eof_return(in, -1);     // (empty is not the end)
    BIO_set_mem_eof_return(wire, -1);
    SSL* ssl = out->ssl.get();
    SSL_set_bio(ssl, in, wire);
    SSL_set_app_data(ssl, out.get());
    const Bytes protocols = alpnWire(options.alpn);
    if (SSL_is_server(ssl) || SSL_CTX_get_ssl_method(from->ctx.get()) == TLS_server_method()) {
        out->offered = protocols;
        if (options.requestCert) SSL_set_verify(ssl, SSL_VERIFY_PEER, takeAny);
        SSL_set_accept_state(ssl);
    } else {
        SSL_set_verify(ssl, SSL_VERIFY_NONE, nullptr);
        if (!protocols.empty()) SSL_set_alpn_protos(ssl, protocols.data(), static_cast<unsigned>(protocols.size()));
        in6_addr address;
        const char* name = options.servername.c_str();
        const bool isAddress = inet_pton(AF_INET, name, &address) == 1 || inet_pton(AF_INET6, name, &address) == 1;
        if (*name && !isAddress) SSL_set_tlsext_host_name(ssl, name);
        SSL_set_connect_state(ssl);
    }
    return out;
}

std::string verifyChain(const std::vector<Bytes>& chain, const std::vector<Bytes>& trusted, const std::string& host, bool ofClient)
{
    ERR_clear_error();
    if (chain.empty()) return "UNABLE_TO_GET_ISSUER_CERT";
    Own<X509> own = certificate(chain[0]);
    Own<X509_STORE> store(X509_STORE_new());
    Own<X509_STORE_CTX> ctx(X509_STORE_CTX_new());
    Own<STACK_OF(X509)> rest(sk_X509_new_null());
    if (!own || !store || !ctx || !rest) return "CERT_REJECTED";
    for (size_t i = 1; i < chain.size(); ++i) {
        if (Own<X509> cert = certificate(chain[i])) sk_X509_push(rest.get(), cert.release());
    }
    if (trusted.empty()) {
        X509_STORE_set_default_paths(store.get());
    } else {
        for (const Bytes& der : trusted) {
            if (Own<X509> cert = certificate(der)) X509_STORE_add_cert(store.get(), cert.get());
        }
        X509_STORE_set_flags(store.get(), X509_V_FLAG_PARTIAL_CHAIN);
    }
    if (X509_STORE_CTX_init(ctx.get(), store.get(), own.get(), rest.get()) != 1) return "CERT_REJECTED";
    X509_VERIFY_PARAM* param = X509_STORE_CTX_get0_param(ctx.get());
    X509_STORE_CTX_set_default(ctx.get(), ofClient ? "ssl_client" : "ssl_server");
    if (!host.empty() && X509_VERIFY_PARAM_set1_ip_asc(param, host.c_str()) != 1) {
        X509_VERIFY_PARAM_set_hostflags(param, X509_CHECK_FLAG_NO_PARTIAL_WILDCARDS);
        if (X509_VERIFY_PARAM_set1_host(param, host.c_str(), host.size()) != 1) return "CERT_REJECTED";
    }
    const bool good = X509_verify_cert(ctx.get()) == 1;
    const int why = X509_STORE_CTX_get_error(ctx.get());
    ERR_clear_error();
    if (good) return {};
    switch (why) {
    case X509_V_ERR_DEPTH_ZERO_SELF_SIGNED_CERT: return "DEPTH_ZERO_SELF_SIGNED_CERT";
    case X509_V_ERR_SELF_SIGNED_CERT_IN_CHAIN: return "SELF_SIGNED_CERT_IN_CHAIN";
    case X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT_LOCALLY: return "UNABLE_TO_GET_ISSUER_CERT_LOCALLY";
    case X509_V_ERR_UNABLE_TO_GET_ISSUER_CERT: return "UNABLE_TO_GET_ISSUER_CERT";
    case X509_V_ERR_UNABLE_TO_VERIFY_LEAF_SIGNATURE: return "UNABLE_TO_VERIFY_LEAF_SIGNATURE";
    case X509_V_ERR_CERT_HAS_EXPIRED: return "CERT_HAS_EXPIRED";
    case X509_V_ERR_CERT_NOT_YET_VALID: return "CERT_NOT_YET_VALID";
    case X509_V_ERR_INVALID_PURPOSE: return "INVALID_PURPOSE";
    case X509_V_ERR_HOSTNAME_MISMATCH:
    case X509_V_ERR_IP_ADDRESS_MISMATCH: return "ERR_TLS_CERT_ALTNAME_INVALID";
    default: return "CERT_REJECTED";
    }
}

void releaseCredentials() {}

} // namespace brokit::api::tls

#endif
