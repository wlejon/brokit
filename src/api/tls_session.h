#pragma once

// One end of a TLS connection as a transform: what came from the wire goes in,
// what is for the wire and what was said inside come out. Over Schannel on
// Windows (tls_session_schannel.cpp) and OpenSSL elsewhere
// (tls_session_openssl.cpp); plain C++ with no JavaScript values. Who carries
// the bytes is the caller's affair (tls_session_js.cpp, js/node_tls_server.js).
//
// tls.connect() goes through curl (node_tls.cpp) and not here, but for the
// connections curl cannot make: those that offer a protocol other than
// http/1.1, as HTTP/2 does.

#include <cstddef>
#include <cstdint>
#include <memory>
#include <string>
#include <vector>

namespace brokit::api::tls {

using Bytes = std::vector<uint8_t>;

enum class Version : uint8_t { Tls12 = 2, Tls13 = 3 };

struct Identity {
    std::vector<Bytes> chain;   // certificates as DER, one's own first; a client's may be none
    Bytes key;                  // its private key, PKCS#8
    Version min = Version::Tls12;
    Version max = Version::Tls13;
    bool client = false;
};

/// What the library makes of an Identity; many connections share one.
class Credentials {
public:
    virtual ~Credentials() = default;
};

/// Null, and `error` says why, for a certificate or key it does not take.
std::shared_ptr<Credentials> makeCredentials(const Identity& identity, std::string& error);

/// `trusted` empty is the system's roots. `host` is the name (or address) a
/// server's certificate has to be for. Empty when the chain is good, else
/// Node's code for what is wrong with it.
std::string verifyChain(const std::vector<Bytes>& chain, const std::vector<Bytes>& trusted, const std::string& host,
                        bool ofClient);

class Session {
public:
    virtual ~Session() = default;

    /// Takes `size` bytes of the wire. Appends to `wire` what is to be sent and
    /// to `plain` what was said. False for a connection that is over with an
    /// error (`wire` may have an alert to send first).
    virtual bool feed(const uint8_t* data, size_t size, Bytes& wire, Bytes& plain, std::string& error) = 0;
    /// Once open: `size` bytes to say.
    virtual bool write(const uint8_t* data, size_t size, Bytes& wire, std::string& error) = 0;
    /// Says that nothing more will be said.
    virtual void end(Bytes& wire) = 0;

    virtual std::string alpn() const = 0;         // the protocol agreed on, or nothing
    virtual std::string cipher() const = 0;       // its IANA name
    virtual std::string version() const = 0;      // "TLSv1.3"
    virtual std::vector<Bytes> peerChain() const = 0;   // the other side's certificates, its own first

    bool open = false;         // the handshake is done
    bool peerEnded = false;    // the other side has said the same as end()
};

struct SessionOptions {
    std::vector<std::string> alpn;   // a client's in order of preference; a server's one choice
    bool requestCert = false;        // a server's: ask the client for a certificate
    std::string servername;          // a client's: whom it asks for
};

/// A client's first message is what feed() of nothing gives.
std::unique_ptr<Session> openSession(const std::shared_ptr<Credentials>& credentials, const SessionOptions& options,
                                     std::string& error);

/// Forget what is kept outside the process for the credentials that are gone
/// (Schannel's key containers); nothing elsewhere.
void releaseCredentials();

} // namespace brokit::api::tls
