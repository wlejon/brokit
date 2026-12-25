// tls_session.h over Schannel.
//
// Schannel does its work in another process, which has to be able to open the
// private key: one that is only in this process's memory is refused. So a
// certificate's key is put in a container of the user's own (kept encrypted by the
// system) while its credentials are in use, under a name that says whose it is;
// one that a process left behind is deleted by the next that makes any.

#ifdef _WIN32

#include "api/tls_session.h"

#include "api/crypto_asym.h"

#define SECURITY_WIN32
#define SCHANNEL_USE_BLACKLISTS 1
#ifndef WIN32_LEAN_AND_MEAN
#define WIN32_LEAN_AND_MEAN
#endif
#include <winsock2.h>
#include <ws2tcpip.h>
#include <windows.h>
#include <winternl.h>
#include <bcrypt.h>
#include <ncrypt.h>
#include <wincrypt.h>
#include <security.h>
#include <schannel.h>

#include <cstdio>
#include <cstring>
#include <cwchar>
#include <iterator>
#include <mutex>

#pragma comment(lib, "secur32.lib")
#pragma comment(lib, "crypt32.lib")
#pragma comment(lib, "ncrypt.lib")

namespace brokit::api::tls {

namespace {

constexpr wchar_t kPrefix[] = L"brokit-tls-";

std::wstring widen(const std::string& s)
{
    const int n = MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), nullptr, 0);
    std::wstring out(static_cast<size_t>(n > 0 ? n : 0), L'\0');
    if (n > 0) MultiByteToWideChar(CP_UTF8, 0, s.data(), static_cast<int>(s.size()), out.data(), n);
    return out;
}
std::string narrow(const wchar_t* s)
{
    std::string out;
    for (; *s; ++s) out += static_cast<char>(*s < 128 ? *s : '?');
    return out;
}

std::string describe(const char* what, long status)
{
    char number[16];
    std::snprintf(number, sizeof(number), "0x%08lX", static_cast<unsigned long>(status));
    const char* why = nullptr;
    switch (status) {
    case SEC_E_ALGORITHM_MISMATCH: why = "no protocol version or cipher in common"; break;
    case SEC_E_ILLEGAL_MESSAGE: why = "the other side refused, or sent what is not TLS"; break;
    case SEC_E_INVALID_TOKEN: why = "what came is not TLS"; break;
    case SEC_E_MESSAGE_ALTERED: why = "a message was altered on its way"; break;
    case SEC_E_NO_CREDENTIALS: why = "the private key cannot be used"; break;
    case SEC_E_UNSUPPORTED_FUNCTION: why = "the protocol version is not supported"; break;
    default: break;
    }
    return std::string(what) + ": " + (why ? std::string(why) + " (" + number + ")" : std::string(number));
}

// ── The key's container ──────────────────────────────────────────────────────

struct Provider {
    NCRYPT_PROV_HANDLE handle = 0;
    Provider() { NCryptOpenStorageProvider(&handle, MS_KEY_STORAGE_PROVIDER, 0); }
    ~Provider()
    {
        if (handle) NCryptFreeObject(handle);
    }
};

void deleteKey(NCRYPT_PROV_HANDLE provider, const std::wstring& name)
{
    NCRYPT_KEY_HANDLE key = 0;
    // (Deleting frees the handle too.)
    if (NCryptOpenKey(provider, &key, name.c_str(), 0, NCRYPT_SILENT_FLAG) == ERROR_SUCCESS && NCryptDeleteKey(key, 0) != ERROR_SUCCESS)
        NCryptFreeObject(key);
}

bool running(DWORD pid)
{
    const HANDLE process = OpenProcess(SYNCHRONIZE, FALSE, pid);
    if (!process) return GetLastError() == ERROR_ACCESS_DENIED;
    const bool alive = WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
    CloseHandle(process);
    return alive;
}

void deleteLeftovers(NCRYPT_PROV_HANDLE provider)
{
    std::vector<std::wstring> gone;
    NCryptKeyName* found = nullptr;
    void* state = nullptr;
    const size_t length = std::size(kPrefix) - 1;
    while (NCryptEnumKeys(provider, nullptr, &found, &state, NCRYPT_SILENT_FLAG) == ERROR_SUCCESS) {
        if (std::wcsncmp(found->pszName, kPrefix, length) == 0 && !running(std::wcstoul(found->pszName + length, nullptr, 10)))
            gone.emplace_back(found->pszName);
        NCryptFreeBuffer(found);
        found = nullptr;
    }
    if (state) NCryptFreeBuffer(state);
    for (const std::wstring& name : gone) deleteKey(provider, name);
}

template <typename T>
void append(Bytes& out, const T& value)
{
    const auto* at = reinterpret_cast<const uint8_t*>(&value);
    out.insert(out.end(), at, at + sizeof(T));
}
void append(Bytes& out, const Bytes& more) { out.insert(out.end(), more.begin(), more.end()); }

// `pkcs8` under `name`; false with `error` set.
bool storeKey(NCRYPT_PROV_HANDLE provider, const std::wstring& name, const Bytes& pkcs8, std::string& error)
{
    asym::Key key;
    if (!asym::decodePkcs8(pkcs8, key) || !asym::complete(key) || (key.kind != asym::Kind::Rsa && key.kind != asym::Kind::Ec)) {
        error = "the private key cannot be read, or is of a kind Schannel does not serve with";
        return false;
    }
    const wchar_t* algorithm = BCRYPT_RSA_ALGORITHM;
    const wchar_t* form = BCRYPT_RSAPRIVATE_BLOB;
    Bytes blob;
    if (key.kind == asym::Kind::Rsa) {
        BCRYPT_RSAKEY_BLOB head{};
        head.Magic = BCRYPT_RSAPRIVATE_MAGIC;
        head.BitLength = static_cast<ULONG>(asym::modulusBits(key));
        head.cbPublicExp = static_cast<ULONG>(key.e.size());
        head.cbModulus = static_cast<ULONG>(key.n.size());
        head.cbPrime1 = static_cast<ULONG>(key.p.size());
        head.cbPrime2 = static_cast<ULONG>(key.q.size());
        append(blob, head);
        for (const Bytes* part : {&key.e, &key.n, &key.p, &key.q}) append(blob, *part);
    } else {
        BCRYPT_ECCKEY_BLOB head{};
        const bool p256 = key.curve == asym::Curve::P256, p384 = key.curve == asym::Curve::P384;
        algorithm = p256 ? BCRYPT_ECDSA_P256_ALGORITHM : p384 ? BCRYPT_ECDSA_P384_ALGORITHM : BCRYPT_ECDSA_P521_ALGORITHM;
        form = BCRYPT_ECCPRIVATE_BLOB;
        head.dwMagic = p256 ? BCRYPT_ECDSA_PRIVATE_P256_MAGIC : p384 ? BCRYPT_ECDSA_PRIVATE_P384_MAGIC : BCRYPT_ECDSA_PRIVATE_P521_MAGIC;
        head.cbKey = static_cast<ULONG>(asym::fieldBytes(key.curve));
        append(blob, head);
        for (const Bytes* part : {&key.x, &key.y, &key.s}) append(blob, *part);
    }
    NCRYPT_KEY_HANDLE made = 0;
    SECURITY_STATUS status = NCryptCreatePersistedKey(provider, &made, algorithm, name.c_str(), 0, NCRYPT_OVERWRITE_KEY_FLAG);
    if (status == ERROR_SUCCESS) status = NCryptSetProperty(made, form, blob.data(), static_cast<DWORD>(blob.size()), 0);
    if (status == ERROR_SUCCESS) status = NCryptFinalizeKey(made, NCRYPT_SILENT_FLAG);
    SecureZeroMemory(blob.data(), blob.size());
    if (made) NCryptFreeObject(made);
    if (status != ERROR_SUCCESS) error = describe("the private key cannot be stored for Schannel", status);
    return status == ERROR_SUCCESS;
}

struct SchannelCredentials : Credentials {
    Provider provider;
    std::wstring keyName;
    HCERTSTORE store = nullptr;
    PCCERT_CONTEXT cert = nullptr;
    CredHandle handle{};
    bool acquired = false;
    bool client = false;

    ~SchannelCredentials() override
    {
        if (acquired) FreeCredentialsHandle(&handle);
        if (cert) CertFreeCertificateContext(cert);
        if (store) CertCloseStore(store, 0);
        if (!keyName.empty() && provider.handle) deleteKey(provider.handle, keyName);
    }
};

// Those alive, so that releaseCredentials() can delete their keys at the end
// of a host that never lets go of them.
std::mutex g_aliveMu;
std::vector<std::weak_ptr<SchannelCredentials>>& alive()
{
    static auto* all = new std::vector<std::weak_ptr<SchannelCredentials>>();
    return *all;
}

bool loadChain(const std::vector<Bytes>& chain, HCERTSTORE& store, PCCERT_CONTEXT& own)
{
    store = CertOpenStore(CERT_STORE_PROV_MEMORY, 0, 0, 0, nullptr);
    if (!store) return false;
    for (size_t i = 0; i < chain.size(); ++i) {
        PCCERT_CONTEXT* out = i == 0 ? &own : nullptr;
        const BOOL added = CertAddEncodedCertificateToStore(store, X509_ASN_ENCODING, chain[i].data(), static_cast<DWORD>(chain[i].size()),
                                                            CERT_STORE_ADD_ALWAYS, out);
        if (!added && i == 0) return false;
    }
    return own != nullptr;
}

// ── A connection ─────────────────────────────────────────────────────────────

class SchannelSession : public Session {
public:
    std::shared_ptr<SchannelCredentials> credentials;
    SessionOptions options;

    ~SchannelSession() override
    {
        if (made_) DeleteSecurityContext(&context_);
    }

    bool feed(const uint8_t* data, size_t size, Bytes& wire, Bytes& plain, std::string& error) override
    {
        in_.insert(in_.end(), data, data + size);
        if (!open && !step(wire, error)) return false;
        while (open && !peerEnded && !in_.empty()) {
            SecBuffer buffers[4] = {{static_cast<ULONG>(in_.size()), SECBUFFER_DATA, in_.data()},
                                    {0, SECBUFFER_EMPTY, nullptr}, {0, SECBUFFER_EMPTY, nullptr}, {0, SECBUFFER_EMPTY, nullptr}};
            SecBufferDesc desc{SECBUFFER_VERSION, 4, buffers};
            const SECURITY_STATUS status = DecryptMessage(&context_, &desc, 0, nullptr);
            if (status == SEC_E_INCOMPLETE_MESSAGE) break;
            if (status == SEC_I_CONTEXT_EXPIRED) {
                peerEnded = true;
                in_.clear();
                break;
            }
            if (status != SEC_E_OK && status != SEC_I_RENEGOTIATE) {
                error = describe("TLS read failed", status);
                return false;
            }
            Bytes rest;
            for (const SecBuffer& b : buffers) {
                const auto* at = static_cast<const uint8_t*>(b.pvBuffer);
                if (b.BufferType == SECBUFFER_DATA && b.cbBuffer) plain.insert(plain.end(), at, at + b.cbBuffer);
                else if (b.BufferType == SECBUFFER_EXTRA && b.cbBuffer) rest.assign(in_.end() - b.cbBuffer, in_.end());
            }
            in_ = std::move(rest);
            // A message of the handshake's after it: a ticket, or new keys.
            if (status == SEC_I_RENEGOTIATE && !step(wire, error)) return false;
        }
        return true;
    }

    bool write(const uint8_t* data, size_t size, Bytes& wire, std::string& error) override
    {
        while (size > 0) {
            const size_t part = size < sizes_.cbMaximumMessage ? size : sizes_.cbMaximumMessage;
            Bytes record(sizes_.cbHeader + part + sizes_.cbTrailer);
            std::memcpy(record.data() + sizes_.cbHeader, data, part);
            SecBuffer buffers[4] = {{sizes_.cbHeader, SECBUFFER_STREAM_HEADER, record.data()},
                                    {static_cast<ULONG>(part), SECBUFFER_DATA, record.data() + sizes_.cbHeader},
                                    {sizes_.cbTrailer, SECBUFFER_STREAM_TRAILER, record.data() + sizes_.cbHeader + part},
                                    {0, SECBUFFER_EMPTY, nullptr}};
            SecBufferDesc desc{SECBUFFER_VERSION, 4, buffers};
            const SECURITY_STATUS status = EncryptMessage(&context_, 0, &desc, 0);
            if (status != SEC_E_OK) {
                error = describe("TLS write failed", status);
                return false;
            }
            const size_t whole = buffers[0].cbBuffer + buffers[1].cbBuffer + buffers[2].cbBuffer;
            wire.insert(wire.end(), record.begin(), record.begin() + static_cast<std::ptrdiff_t>(whole));
            data += part;
            size -= part;
        }
        return true;
    }

    void end(Bytes& wire) override
    {
        if (!made_ || !open) return;
        DWORD token = SCHANNEL_SHUTDOWN;
        SecBuffer in{sizeof(token), SECBUFFER_TOKEN, &token};
        SecBufferDesc desc{SECBUFFER_VERSION, 1, &in};
        if (ApplyControlToken(&context_, &desc) != SEC_E_OK) return;
        SecBuffer out{0, SECBUFFER_TOKEN, nullptr};
        SecBufferDesc outDesc{SECBUFFER_VERSION, 1, &out};
        negotiate(nullptr, &outDesc);
        take(out, wire);
    }

    std::string alpn() const override
    {
        SecPkgContext_ApplicationProtocol p{};
        if (!made_ || QueryContextAttributesW(ctx(), SECPKG_ATTR_APPLICATION_PROTOCOL, &p) != SEC_E_OK) return {};
        if (p.ProtoNegoStatus != SecApplicationProtocolNegotiationStatus_Success) return {};
        return std::string(reinterpret_cast<const char*>(p.ProtocolId), p.ProtocolIdSize);
    }
    std::string cipher() const override
    {
        SecPkgContext_CipherInfo info{};
        info.dwVersion = SECPKGCONTEXT_CIPHERINFO_V1;
        if (!made_ || QueryContextAttributesW(ctx(), SECPKG_ATTR_CIPHER_INFO, &info) != SEC_E_OK) return {};
        return narrow(info.szCipherSuite);
    }
    std::string version() const override
    {
        SecPkgContext_ConnectionInfo info{};
        if (!made_ || QueryContextAttributesW(ctx(), SECPKG_ATTR_CONNECTION_INFO, &info) != SEC_E_OK) return {};
        return info.dwProtocol & (SP_PROT_TLS1_3_SERVER | SP_PROT_TLS1_3_CLIENT) ? "TLSv1.3" : "TLSv1.2";
    }
    std::vector<Bytes> peerChain() const override
    {
        std::vector<Bytes> out;
        PCCERT_CONTEXT own = nullptr;
        if (!made_ || QueryContextAttributesW(ctx(), SECPKG_ATTR_REMOTE_CERT_CONTEXT, &own) != SEC_E_OK || !own) return out;
        out.emplace_back(own->pbCertEncoded, own->pbCertEncoded + own->cbCertEncoded);
        PCCERT_CONTEXT at = nullptr;
        while (own->hCertStore && (at = CertEnumCertificatesInStore(own->hCertStore, at)) != nullptr) {
            Bytes der(at->pbCertEncoded, at->pbCertEncoded + at->cbCertEncoded);
            if (der != out[0]) out.push_back(std::move(der));
        }
        CertFreeCertificateContext(own);
        return out;
    }

    void start()
    {
        size_t size = 0;
        for (const std::string& name : options.alpn) size += name.empty() || name.size() > 255 ? 0 : name.size() + 1;
        if (size > 0 && size < 0x8000) {
            // SEC_APPLICATION_PROTOCOLS: its size, one list's kind and size, the list.
            const auto list = static_cast<USHORT>(size);
            append(protocols_, static_cast<ULONG>(sizeof(ULONG) + sizeof(USHORT) + size));
            append(protocols_, static_cast<ULONG>(SecApplicationProtocolNegotiationExt_ALPN));
            append(protocols_, list);
            for (const std::string& name : options.alpn) {
                if (name.empty() || name.size() > 255) continue;
                protocols_.push_back(static_cast<uint8_t>(name.size()));
                protocols_.insert(protocols_.end(), name.begin(), name.end());
            }
        }
        if (credentials->client) target_ = widen(options.servername);
    }

private:
    CtxtHandle context_{};
    bool made_ = false;
    bool asked_ = false;        // the server wanted a certificate and was told there is none
    Bytes in_;                  // of the wire, not yet understood
    Bytes protocols_;
    std::wstring target_;
    SecPkgContext_StreamSizes sizes_{};

    PCtxtHandle ctx() const { return const_cast<PCtxtHandle>(&context_); }

    SECURITY_STATUS negotiate(SecBufferDesc* in, SecBufferDesc* out)
    {
        ULONG attributes = 0;
        PCtxtHandle had = made_ ? &context_ : nullptr;
        if (credentials->client) {
            const ULONG flags = ISC_REQ_SEQUENCE_DETECT | ISC_REQ_REPLAY_DETECT | ISC_REQ_CONFIDENTIALITY | ISC_REQ_EXTENDED_ERROR |
                                ISC_REQ_ALLOCATE_MEMORY | ISC_REQ_STREAM | ISC_REQ_MANUAL_CRED_VALIDATION | ISC_REQ_USE_SUPPLIED_CREDS;
            return InitializeSecurityContextW(&credentials->handle, had, target_.empty() ? nullptr : target_.data(), flags, 0, 0, in, 0,
                                              &context_, out, &attributes, nullptr);
        }
        const ULONG flags = ASC_REQ_SEQUENCE_DETECT | ASC_REQ_REPLAY_DETECT | ASC_REQ_CONFIDENTIALITY | ASC_REQ_EXTENDED_ERROR |
                            ASC_REQ_ALLOCATE_MEMORY | ASC_REQ_STREAM | (options.requestCert ? ASC_REQ_MUTUAL_AUTH : 0);
        return AcceptSecurityContext(&credentials->handle, had, in, flags, 0, &context_, out, &attributes, nullptr);
    }

    static void take(SecBuffer& out, Bytes& wire)
    {
        if (!out.pvBuffer) return;
        const auto* at = static_cast<const uint8_t*>(out.pvBuffer);
        wire.insert(wire.end(), at, at + out.cbBuffer);
        FreeContextBuffer(out.pvBuffer);
        out.pvBuffer = nullptr;
    }

    // As much of the handshake as what has come allows.
    bool step(Bytes& wire, std::string& error)
    {
        for (;;) {
            const bool first = !made_ && credentials->client;
            if (in_.empty() && !first) return true;
            SecBuffer in[3] = {};
            ULONG count = 0;
            if (!first) {
                in[count++] = {static_cast<ULONG>(in_.size()), SECBUFFER_TOKEN, in_.data()};
                in[count++] = {0, SECBUFFER_EMPTY, nullptr};
            }
            if (!made_ && !protocols_.empty())
                in[count++] = {static_cast<ULONG>(protocols_.size()), SECBUFFER_APPLICATION_PROTOCOLS, protocols_.data()};
            SecBuffer out[2] = {{0, SECBUFFER_TOKEN, nullptr}, {0, SECBUFFER_ALERT, nullptr}};
            SecBufferDesc inDesc{SECBUFFER_VERSION, count, in}, outDesc{SECBUFFER_VERSION, 2, out};
            const SECURITY_STATUS status = negotiate(count ? &inDesc : nullptr, &outDesc);
            take(out[0], wire);
            take(out[1], wire);
            if (status == SEC_E_INCOMPLETE_MESSAGE) return true;
            if (status == SEC_I_INCOMPLETE_CREDENTIALS && !asked_) {
                asked_ = made_ = true;
                continue;
            }
            if (status != SEC_E_OK && status != SEC_I_CONTINUE_NEEDED) {
                error = describe("TLS handshake failed", status);
                return false;
            }
            made_ = true;
            Bytes rest;
            if (!first && in[1].BufferType == SECBUFFER_EXTRA && in[1].cbBuffer) rest.assign(in_.end() - in[1].cbBuffer, in_.end());
            in_ = std::move(rest);
            if (status == SEC_E_OK) {
                if (QueryContextAttributesW(&context_, SECPKG_ATTR_STREAM_SIZES, &sizes_) != SEC_E_OK) {
                    error = "TLS handshake failed: no stream sizes";
                    return false;
                }
                open = true;
                return true;
            }
            if (first) return true;
        }
    }
};

bool acquire(SchannelCredentials& c, const Identity& identity, std::string& error)
{
    DWORD enabled = 0;
    if (identity.min == Version::Tls12) enabled |= c.client ? SP_PROT_TLS1_2_CLIENT : SP_PROT_TLS1_2_SERVER;
    const DWORD last = c.client ? SP_PROT_TLS1_3_CLIENT : SP_PROT_TLS1_3_SERVER;
    if (identity.max == Version::Tls13) enabled |= last;
    const DWORD flags = c.client ? SCH_CRED_MANUAL_CRED_VALIDATION | SCH_CRED_NO_DEFAULT_CREDS | SCH_USE_STRONG_CRYPTO
                                 : SCH_CRED_NO_SYSTEM_MAPPER | SCH_USE_STRONG_CRYPTO;
    const ULONG use = c.client ? SECPKG_CRED_OUTBOUND : SECPKG_CRED_INBOUND;
    wchar_t package[] = UNISP_NAME_W;

    TLS_PARAMETERS parameters{};
    parameters.grbitDisabledProtocols = ~enabled;
    SCH_CREDENTIALS now{};
    now.dwVersion = SCH_CREDENTIALS_VERSION;
    now.dwFlags = flags;
    now.cTlsParameters = 1;
    now.pTlsParameters = &parameters;
    if (c.cert) {
        now.cCreds = 1;
        now.paCred = &c.cert;
    }
    SECURITY_STATUS status = AcquireCredentialsHandleW(nullptr, package, use, nullptr, &now, nullptr, nullptr, &c.handle, nullptr);
    if (status != SEC_E_OK && (enabled & ~last)) {
        // A Windows that has no TLS 1.3 wants the older form.
        SCHANNEL_CRED old{};
        old.dwVersion = SCHANNEL_CRED_VERSION;
        old.dwFlags = flags;
        old.grbitEnabledProtocols = enabled & ~last;
        if (c.cert) {
            old.cCreds = 1;
            old.paCred = &c.cert;
        }
        status = AcquireCredentialsHandleW(nullptr, package, use, nullptr, &old, nullptr, nullptr, &c.handle, nullptr);
    }
    if (status != SEC_E_OK) {
        error = describe("the certificate cannot be used", status);
        return false;
    }
    c.acquired = true;
    return true;
}

} // namespace

std::shared_ptr<Credentials> makeCredentials(const Identity& identity, std::string& error)
{
    auto out = std::make_shared<SchannelCredentials>();
    out->client = identity.client;
    if (!identity.client || !identity.chain.empty()) {
        if (!out->provider.handle) {
            error = "no key storage";
            return nullptr;
        }
        if (!loadChain(identity.chain, out->store, out->cert)) {
            error = "the certificate cannot be read";
            return nullptr;
        }
        std::lock_guard lock(g_aliveMu);
        static unsigned made = 0;
        if (made == 0) deleteLeftovers(out->provider.handle);
        const std::wstring name = kPrefix + std::to_wstring(GetCurrentProcessId()) + L"-" + std::to_wstring(++made);
        if (!storeKey(out->provider.handle, name, identity.key, error)) return nullptr;
        out->keyName = name;
        CRYPT_KEY_PROV_INFO where{};
        where.pwszContainerName = out->keyName.data();
        where.pwszProvName = const_cast<wchar_t*>(MS_KEY_STORAGE_PROVIDER);
        if (!CertSetCertificateContextProperty(out->cert, CERT_KEY_PROV_INFO_PROP_ID, 0, &where)) {
            error = describe("the private key cannot be used with the certificate", static_cast<long>(GetLastError()));
            return nullptr;
        }
        std::erase_if(alive(), [](const auto& w) { return w.expired(); });
        alive().push_back(out);
    }
    if (!acquire(*out, identity, error)) return nullptr;
    return out;
}

std::unique_ptr<Session> openSession(const std::shared_ptr<Credentials>& credentials, const SessionOptions& options, std::string&)
{
    auto out = std::make_unique<SchannelSession>();
    out->credentials = std::static_pointer_cast<SchannelCredentials>(credentials);
    out->options = options;
    out->start();
    return out;
}

std::string verifyChain(const std::vector<Bytes>& chain, const std::vector<Bytes>& trusted, const std::string& host, bool ofClient)
{
    if (chain.empty()) return "UNABLE_TO_GET_ISSUER_CERT";
    HCERTSTORE store = nullptr, roots = nullptr;
    PCCERT_CONTEXT own = nullptr;
    HCERTCHAINENGINE engine = nullptr;
    PCCERT_CHAIN_CONTEXT built = nullptr;
    std::string why = "CERT_REJECTED";

    bool ready = loadChain(chain, store, own);
    if (ready && !trusted.empty()) {
        PCCERT_CONTEXT first = nullptr;
        ready = loadChain(trusted, roots, first);
        if (first) CertFreeCertificateContext(first);
        CERT_CHAIN_ENGINE_CONFIG config{};
        config.cbSize = sizeof(config);
        config.hExclusiveRoot = roots;
        config.dwExclusiveFlags = CERT_CHAIN_EXCLUSIVE_ENABLE_CA_FLAG;   // (a CA that is not itself a root counts)
        ready = ready && CertCreateCertificateChainEngine(&config, &engine);
    }
    if (ready) {
        char serverAuth[] = szOID_PKIX_KP_SERVER_AUTH, clientAuth[] = szOID_PKIX_KP_CLIENT_AUTH;
        LPSTR usage[] = {ofClient ? clientAuth : serverAuth};
        CERT_CHAIN_PARA para{};
        para.cbSize = sizeof(para);
        para.RequestedUsage.dwType = USAGE_MATCH_TYPE_AND;
        para.RequestedUsage.Usage.cUsageIdentifier = 1;
        para.RequestedUsage.Usage.rgpszUsageIdentifier = usage;
        if (CertGetCertificateChain(engine, own, nullptr, store, &para, 0, nullptr, &built)) {
            std::wstring name = widen(host);
            SSL_EXTRA_CERT_CHAIN_POLICY_PARA ssl{};
            ssl.cbSize = sizeof(ssl);
            ssl.dwAuthType = ofClient ? AUTHTYPE_CLIENT : AUTHTYPE_SERVER;
            ssl.pwszServerName = host.empty() ? nullptr : name.data();
            CERT_CHAIN_POLICY_PARA policy{};
            policy.cbSize = sizeof(policy);
            policy.pvExtraPolicyPara = &ssl;
            CERT_CHAIN_POLICY_STATUS status{};
            status.cbSize = sizeof(status);
            if (CertVerifyCertificateChainPolicy(CERT_CHAIN_POLICY_SSL, built, &policy, &status)) {
                const bool alone = built->cChain > 0 && built->rgpChain[0]->cElement == 1;
                switch (static_cast<HRESULT>(status.dwError)) {
                case S_OK: why.clear(); break;
                case CERT_E_UNTRUSTEDROOT: why = alone ? "DEPTH_ZERO_SELF_SIGNED_CERT" : "SELF_SIGNED_CERT_IN_CHAIN"; break;
                case CERT_E_CHAINING: why = alone ? "UNABLE_TO_VERIFY_LEAF_SIGNATURE" : "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"; break;
                case CERT_E_EXPIRED: why = "CERT_HAS_EXPIRED"; break;
                case CERT_E_CN_NO_MATCH: why = "ERR_TLS_CERT_ALTNAME_INVALID"; break;
                case CERT_E_WRONG_USAGE: why = "INVALID_PURPOSE"; break;
                default: break;
                }
            }
        }
    }
    if (built) CertFreeCertificateChain(built);
    if (engine) CertFreeCertificateChainEngine(engine);
    if (own) CertFreeCertificateContext(own);
    if (roots) CertCloseStore(roots, 0);
    if (store) CertCloseStore(store, 0);
    return why;
}

void releaseCredentials()
{
    std::lock_guard lock(g_aliveMu);
    for (const auto& w : alive()) {
        const auto c = w.lock();
        if (!c || c->keyName.empty()) continue;
        deleteKey(c->provider.handle, c->keyName);
        c->keyName.clear();
    }
    alive().clear();
}

} // namespace brokit::api::tls

#endif
