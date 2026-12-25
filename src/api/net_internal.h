#pragma once

#include "api/api.h"
#include "api/access_policy.h"
#include "api/arg_reader.h"
#include "api/object_builder.h"

#include <atomic>
#include <chrono>
#include <cstdint>
#include <cstring>
#include <deque>
#include <functional>
#include <mutex>
#include <span>
#include <string>
#include <unordered_map>
#include <vector>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#include <winsock2.h>
#include <ws2tcpip.h>
typedef SOCKET socket_t;
#define BROKIT_INVALID_SOCKET INVALID_SOCKET
#define brokit_closesocket closesocket
#else
#include <arpa/inet.h>
#include <errno.h>
#include <fcntl.h>
#include <netdb.h>
#include <netinet/in.h>
#include <netinet/tcp.h>
#include <sys/select.h>
#include <sys/socket.h>
#include <sys/types.h>
#include <unistd.h>
typedef int socket_t;
#define BROKIT_INVALID_SOCKET (-1)
#define brokit_closesocket ::close
#endif

namespace brokit::api {

// An address that could not be connected to.
struct NetFailure {
    std::string address;
    int port = 0;
    std::string code;            // as Node names it; "" for one it has no name for
    std::string message;
};

struct NetEvent {
    // Drain: the kernel has taken everything written, or the end after it.
    enum class Type { Accept, Connect, Data, End, Message, Drain, Close, Error };
    Type type;
    std::vector<uint8_t> data;   // Data / Message payload
    std::string address;         // Accept peer / Message source
    int port = 0;
    std::string family;          // Message: "IPv4" | "IPv6"
    int connId = 0;              // Accept: id of the new connection handle
    std::string message;         // Error text
    bool hadError = false;       // Close
    std::string errorName;       // Error: "PermissionRevoked" when the grant was taken back
    std::string errorCode;       // Error: the refusal's code
    std::vector<NetFailure> failures; // Error: a connection's, one for each address tried
};

struct TlsConn;
struct NetDial;

struct NetHandle {
    enum class Kind { TcpListener, TcpConn, Udp };
    Kind kind = Kind::TcpConn;
    int id = 0;
    socket_t fd = BROKIT_INVALID_SOCKET;

    // TCP connection lifecycle
    bool connecting = false;   // nonblocking connect() in flight
    bool peerEof = false;      // FIN received
    bool endRequested = false; // end(): send FIN once outBuf drains
    bool wroteShutdown = false;
    bool closed = false;       // fd closed; handle lives until Close drained
    bool errored = false;
    bool halfOpen = false;     // the peer's FIN does not end our side by itself
    bool paused = false;       // nobody takes what is read: it stays in the kernel
    bool tellDrained = false;  // a write or end() is waiting to be told
    bool unrefed = false;      // it does not keep the program going

    std::vector<uint8_t> outBuf; // writes the kernel has not taken yet
    std::deque<NetEvent> events;

    // Cached endpoint info
    std::string localAddress;
    int localPort = 0;
    std::string remoteAddress;
    int remotePort = 0;

    bool ipv6 = false; // UDP family

    int closedSweeps = 0;

    // Held open under the access gate (access_policy.h): the URL it was
    // allowed for, which a listener's accepted connections are held under too.
    std::string accessSubject;
    uint64_t held = 0;

    // A TLS client connection (node_tls.cpp): the socket is curl's then.
    TlsConn* tls = nullptr;

    // While it connects (net_connect.cpp): the sockets on their way. fd is
    // none until one is there.
    NetDial* dial = nullptr;
    std::vector<std::string> attempted; // "address:port" of each tried, when there were several
};

// TLS client connections, as TcpConn handles whose bytes go through curl.
// These are what net.cpp asks of one.
enum class TlsState { Connecting, Open, Failed };
TlsState tlsConnect(NetHandle* h, std::string& message, std::string& code);
int tlsSend(NetHandle* h, const uint8_t* data, size_t size); // sent; 0: not now; -1: error
int tlsRecv(NetHandle* h, char* data, size_t size);          // got; 0: end; -1: error; -2: not now
void tlsFree(NetHandle* h);                                  // closes the socket too
void tlsClose();                                             // what this thread's handles shared, after the last of them

// A handle for one, not connected yet, under the next id.
NetHandle* newTcpHandle();
void holdNet(NetHandle* h, std::string subject);
NetHandle* findHandle(int id);

void ensureSocketsInit();
bool setNonBlocking(socket_t fd);
std::unordered_map<int, NetHandle*>& netHandles();

// What net.cpp and net_connect.cpp share.
int lastSockError();
bool errInProgress(int e);
std::string sockErrorString(int e);
const char* sockErrorCode(int e);   // as Node names it, or ""
Value throwSockError(const std::string& message, const char* code);
void describeAddr(const sockaddr* sa, socklen_t size, std::string& address, int& port);
// host:port's addresses, to be freed; null, and why in `err`, when it has none.
addrinfo* resolveAddresses(const std::string& host, int port, int family, int socktype, bool passive, std::string& err);
void cacheLocalInfo(NetHandle* h);
void cacheRemoteInfo(NetHandle* h);
void failHandle(NetHandle* h, const std::string& message, const std::string& code = {}, std::vector<NetFailure> failures = {});
void flushOutBuf(NetHandle* h);
void sendAtOnce(socket_t fd);       // small writes do not wait to be put together

// net_connect.cpp: a handle's `dial`. dialWait() adds the sockets on their
// way and tells in how many ms the next address is due.
void dialTick(NetHandle* h);
double dialWait(const NetHandle* h, const std::function<void(socket_t)>& add);
void dialFree(NetHandle* h);
void installNetConnect();
void installNetUdp();   // net_udp.cpp

// The sockets of this thread's WebSocket clients (websocket.cpp): add(fd,
// whether it has something to write) for each that is open. True when a tick
// has something to do without waiting on one.
bool addWebSocketFds(const std::function<void(socket_t, bool)>& add);

} // namespace brokit::api
