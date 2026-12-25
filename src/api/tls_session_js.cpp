// The natives of js/node_tls_server.js: tls_session.h's credentials and
// sessions, by number. The bytes go through JavaScript, whose socket carries
// them.

#include "api/api.h"
#include "api/arg_reader.h"
#include "api/node_natives.h"
#include "api/object_builder.h"
#include "api/tls_session.h"

#include <map>
#include <memory>
#include <string>
#include <unordered_map>
#include <vector>

namespace brokit::api {

namespace {

struct State {
    std::unordered_map<int, std::shared_ptr<tls::Credentials>> credentials;
    std::unordered_map<int, std::unique_ptr<tls::Session>> sessions;
    int next = 1;
};

State& state()
{
    static thread_local State s;
    return s;
}

tls::Bytes bytesOf(Value v)
{
    const uint8_t* data = nullptr;
    size_t size = 0;
    return bufferBytes(v, &data, &size) ? tls::Bytes(data, data + size) : tls::Bytes();
}

// The items of an array: its bytes, or its text.
template <typename T, typename Read>
std::vector<T> listOf(Value v, Read read)
{
    std::vector<T> out;
    if (!ev::isObject(v)) return out;
    ev::Persistent list{v};
    const uint32_t n = saturateU32(ev::toDouble(ev::getProperty(list.get(), "length")));
    for (uint32_t i = 0; i < n && i < kMaxScriptList; ++i) out.push_back(read(ev::getElement(list.get(), i)));
    return out;
}
std::vector<tls::Bytes> chainOf(Value v) { return listOf<tls::Bytes>(v, bytesOf); }
std::vector<std::string> namesOf(Value v) { return listOf<std::string>(v, [](Value s) { return ev::toUtf8(s); }); }

// undefined for none.
Value viewOf(const tls::Bytes& bytes)
{
    if (bytes.empty()) return ev::undefined();
    ev::Persistent buffer{ev::createArrayBuffer(std::span<const uint8_t>(bytes.data(), bytes.size()))};
    return ev::createTypedArrayView(elements::Uint8, buffer.get(), 0, static_cast<uint32_t>(bytes.size()));
}

tls::Session* sessionAt(std::span<const Value> args)
{
    auto it = state().sessions.find(i32At(args, 0));
    return it == state().sessions.end() ? nullptr : it->second.get();
}

// __brokit_tls_credentials([certificates], key, lowest, highest, client) -> a
// number; lowest and highest are 2 or 3, for 1.2 and 1.3. A client's may have
// no certificates.
Value js_credentials(Value, std::span<const Value> args)
{
    tls::Identity identity;
    identity.chain = chainOf(argAt(args, 0));
    identity.key = bytesOf(argAt(args, 1));
    identity.min = i32At(args, 2) == 3 ? tls::Version::Tls13 : tls::Version::Tls12;
    identity.max = i32At(args, 3) == 2 ? tls::Version::Tls12 : tls::Version::Tls13;
    identity.client = boolAt(args, 4);
    std::string error;
    auto made = tls::makeCredentials(identity, error);
    if (!made) return ev::throwError(error);
    State& s = state();
    const int id = s.next++;
    s.credentials[id] = std::move(made);
    return ev::fromDouble(id);
}

// __brokit_tls_forget(credentials): connections that have them keep them.
Value js_forget(Value, std::span<const Value> args)
{
    state().credentials.erase(i32At(args, 0));
    return ev::undefined();
}

// __brokit_tls_open(credentials, [protocols], requestCert, servername) -> a
// session's number
Value js_open(Value, std::span<const Value> args)
{
    State& s = state();
    tls::SessionOptions options;
    options.alpn = namesOf(argAt(args, 1));
    options.requestCert = boolAt(args, 2);
    options.servername = strAt(args, 3);
    auto it = s.credentials.find(i32At(args, 0));
    if (it == s.credentials.end()) return ev::throwError("tls: no such credentials");
    std::string error;
    auto made = tls::openSession(it->second, options, error);
    if (!made) return ev::throwError(error);
    const int id = s.next++;
    s.sessions[id] = std::move(made);
    return ev::fromDouble(id);
}

// __brokit_tls_feed(session, bytes?) -> { wire, data, open, ended, error }:
// what is to be sent, what was said (undefined for none), whether the
// handshake is done, whether the other side has ended.
Value js_feed(Value, std::span<const Value> args)
{
    tls::Session* session = sessionAt(args);
    if (!session) return ev::throwError("tls: the session is over");
    const tls::Bytes in = bytesOf(argAt(args, 1));
    tls::Bytes wire, plain;
    std::string error;
    const bool good = session->feed(in.data(), in.size(), wire, plain, error);
    ObjectBuilder out;
    out.set("wire", viewOf(wire));
    out.set("data", viewOf(plain));
    out.set("open", session->open);
    out.set("ended", session->peerEnded);
    if (!good) out.set("error", error);
    return out.build();
}

// __brokit_tls_write(session, bytes) -> what is to be sent
Value js_write(Value, std::span<const Value> args)
{
    tls::Session* session = sessionAt(args);
    if (!session || !session->open) return ev::throwError("tls: the session is not open");
    const tls::Bytes in = bytesOf(argAt(args, 1));
    tls::Bytes wire;
    std::string error;
    if (!session->write(in.data(), in.size(), wire, error)) return ev::throwError(error);
    return viewOf(wire);
}

// __brokit_tls_end(session) -> what is to be sent, or undefined
Value js_end(Value, std::span<const Value> args)
{
    tls::Session* session = sessionAt(args);
    if (!session) return ev::undefined();
    tls::Bytes wire;
    session->end(wire);
    return viewOf(wire);
}

// __brokit_tls_about(session) -> { alpn, cipher, version, chain }
Value js_about(Value, std::span<const Value> args)
{
    tls::Session* session = sessionAt(args);
    if (!session) return ev::null();
    ArrayBuilder chain;
    for (const tls::Bytes& der : session->peerChain()) chain.push(viewOf(der));
    ev::Persistent list{chain.build()};
    ObjectBuilder out;
    out.set("alpn", session->alpn());
    out.set("cipher", session->cipher());
    out.set("version", session->version());
    out.set("chain", list.get());
    return out.build();
}

Value js_free(Value, std::span<const Value> args)
{
    state().sessions.erase(i32At(args, 0));
    return ev::undefined();
}

// __brokit_tls_verify([chain], [trusted], host, ofClient) -> '' or the code of
// what is wrong with it
Value js_verify(Value, std::span<const Value> args)
{
    const std::vector<tls::Bytes> chain = chainOf(argAt(args, 0)), trusted = chainOf(argAt(args, 1));
    return ev::fromUtf8(tls::verifyChain(chain, trusted, strAt(args, 2), boolAt(args, 3)));
}

} // namespace

void resetTlsSessions()
{
    state().sessions.clear();
    state().credentials.clear();
}

void installTlsSessionNatives()
{
    ev::registerFunction("__brokit_tls_credentials", js_credentials, 5);
    ev::registerFunction("__brokit_tls_forget", js_forget, 1);
    ev::registerFunction("__brokit_tls_open", js_open, 4);
    ev::registerFunction("__brokit_tls_feed", js_feed, 2);
    ev::registerFunction("__brokit_tls_write", js_write, 2);
    ev::registerFunction("__brokit_tls_end", js_end, 1);
    ev::registerFunction("__brokit_tls_about", js_about, 1);
    ev::registerFunction("__brokit_tls_free", js_free, 1);
    ev::registerFunction("__brokit_tls_verify", js_verify, 4);
}

} // namespace brokit::api
