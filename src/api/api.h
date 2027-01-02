#pragma once

#include <cstddef>
#include <cstdint>
#include <filesystem>
#include <functional>
#include <memory>
#include <optional>
#include <span>
#include <string>
#include <string_view>
#include <utility>
#include <vector>

#include "embed/embed.h"

namespace bronze::embed {
inline bool isDouble(Value v) { return isNumber(v); }
// The registration defines the realm's global object property too; writing
// it again afterwards would be a page's write, which makes bronze read the
// name from the global object from then on. `kind` is what a page's write
// does (GlobalKind::Readonly for a WebIDL readonly attribute such as
// `crypto`).
inline void setGlobalValue(std::string_view name, Value val, GlobalKind kind = GlobalKind::Replaceable) {
    registerGlobal(name, val, kind);
}
inline void setGlobalFunction(std::string_view name, uint32_t arity, NativeFn fn) {
    setGlobalValue(name, makeFunction(std::move(fn), arity, name));
}
inline void registerFunction(std::string_view name, NativeFn fn, uint32_t arity = 0) {
    setGlobalValue(name, makeFunction(std::move(fn), arity, name));
}
inline Value getGlobal(std::string_view name) {
    auto gv = globalValue(name);
    return gv.found ? gv.value : undefined();
}
} // namespace bronze::embed

namespace brokit::api {

namespace ev = bronze::embed;
namespace elements = bronze::embed::elements;
using Value = bronze::Value;

/// Helper wrapping ev::Persistent with valid()/reset() semantics
class PersistentSlot {
public:
    PersistentSlot() = default;
    explicit PersistentSlot(bronze::Value v) : p_(v) {}

    bool valid() const { return !bronze::embed::isUndefined(p_.get()); }
    void reset() { p_.set(bronze::embed::undefined()); }
    void set(bronze::Value v) { p_.set(v); }
    bronze::Value get() const { return p_.get(); }

private:
    bronze::embed::Persistent p_;
};

/// `new <ctorName>(message)` for a global error constructor (Error,
/// TypeError, ...), built GC-safely: the message is rooted before the
/// constructor is looked up and called. Falls back to the message string.
inline bronze::Value newError(std::string_view ctorName, std::string_view message) {
    namespace ev = bronze::embed;
    ev::Persistent msg{ev::fromUtf8(message)};
    auto g = ev::globalValue(ctorName);
    if (!g.found || !ev::isFunction(g.value)) return msg.get();
    ev::Persistent ctor{g.value};
    const bronze::Value args[1] = {msg.get()};
    ev::CallResult r = ev::construct(ctor.get(), std::span<const bronze::Value>(args, 1));
    return r.thrown ? msg.get() : r.value;
}

/// Throw `new DOMException(message, name)` into the running program (falls
/// back to an Error whose message carries the name). Returns what the
/// NativeFn should return.
inline bronze::Value throwDOMException(const std::string& message, const std::string& name) {
    namespace ev = bronze::embed;
    auto de = ev::globalValue("DOMException");
    if (de.found && ev::isFunction(de.value)) {
        ev::Persistent ctor{de.value};
        ev::Persistent msg{ev::fromUtf8(message)};
        ev::Persistent nm{ev::fromUtf8(name)};
        const bronze::Value args[2] = {msg.get(), nm.get()};
        ev::CallResult res = ev::construct(ctor.get(), std::span<const bronze::Value>(args, 2));
        if (!res.thrown) return ev::throwValue(res.value);
    }
    return ev::throwError(name + ": " + message);
}

void pushRequireDir(const std::filesystem::path& dir);
void popRequireDir();
/// Where a relative require() resolves when no file is being run (a page's
/// script, and the handlers it leaves): the host's app directory. Per thread,
/// like addFsBasePath; unset, the working directory.
void setRequireBasePath(const std::filesystem::path& dir);

/// How require() runs a .js module's CommonJS envelope (the module's text
/// wrapped in a function, `code`) for the file `file`. Unset, brokit builds
/// the envelope into a native shared library (Runtime::eval), which costs a
/// full ahead-of-time compile of every module on every launch. A host with an
/// in-process evaluator (and its code cache) sets this, per thread like
/// setRequireBasePath, so an unchanged module graph loads from the cache. What
/// the module threw comes back as the result's thrown value and is rethrown to
/// the require() caller as it was.
using RequireEvaluator = std::function<bronze::embed::CallResult(const std::string& code, const std::string& file)>;
void setRequireEvaluator(RequireEvaluator evaluator);

struct RequireDirGuard {
    explicit RequireDirGuard(const std::filesystem::path& dir) {
        pushRequireDir(dir);
    }
    ~RequireDirGuard() {
        popRequireDir();
    }
    RequireDirGuard(const RequireDirGuard&) = delete;
    RequireDirGuard& operator=(const RequireDirGuard&) = delete;
};

/// Install all brokit APIs into the current thread's Bronze runtime.
void installAll();

/// The page running on this thread is going away (a reload) while the realm
/// and brokit's installs stay: end everything asynchronous it started, so
/// none of its callbacks or promise reactions runs after its code is gone.
/// Fetches and WebSockets are dropped, raw sockets and servers closed, fs
/// watchers stopped, pending fs.promises / callback operations forgotten,
/// open sqlite databases closed, and the children it spawned killed (a
/// detached one is let go); no promise is settled and no 'close' or 'error'
/// is delivered for any of it. The JS facades forget the old wrappers and
/// process's listeners. Only this thread's state is touched: a worker's
/// brokit is its own. Timers and host tasks are the host's to clear.
void resetPageState();

// Individual API installers — consumers can pick and choose.
/// The `globalThis.__brokit_modules` registry that `require()` consults.
/// Idempotent; run it before any installer that registers a module.
void installModuleRegistry();
/// `require()` itself. Run it last, after every module it should find; it runs
/// installNodeModules for what was installed before it.
void installRequire();
/// The names of Node's modules (assert, stream, tls, node:test, ...), each of
/// whose code runs when it is first required (node_modules.cpp). Idempotent:
/// the installers that need it, and installRequire, run it themselves.
void installNodeModules();
/// Let AsyncLocalStorage's stores cross `await` and `then` on this thread,
/// which takes the thread's one set of job-context hooks (embed.h
/// setJobContextHooks) once async_hooks is first loaded. A host with hooks of
/// its own gives them here in place of setting them, and both run. A host that
/// never calls this keeps whatever hooks it set, and stores cross timers and
/// callbacks only. installAll calls it.
void enableAsyncContext(bronze::embed::JobContextCapture hostCapture = nullptr,
                        bronze::embed::JobContextSwitch hostEnter = nullptr,
                        bronze::embed::JobContextSwitch hostLeave = nullptr);
/// Forget every AsyncLocalStorage frame owned by `host` (a host context
/// returned by enableAsyncContext's hostCapture, which must be < 2^52) on this
/// thread when that compartment ends.
void dropAsyncContextHost(uint64_t host);
void installConsole();
void installTimers();
void installURL();
void installCrypto();
void installSubtleCrypto();
void installEncoding();
void installTreeWalker();
void installAbortController();
void installStructuredClone();
void installBlob();
void installURLObject();
void installProcess();
/// What process.exit(code) does on the calling thread, in place of ending the
/// process: a worker's thread ends its own realm. An empty function is the
/// default again. The hook runs on that thread, inside the call; a script it
/// does not stop goes on after it.
void setProcessExitHook(std::function<void(int)> hook);
void installOS();
void installPath();
void installReadableStream();
void installFetch();
/// Tear down per-context fetch state. Cancels in-flight requests and frees curl handles.
void uninstallFetch();
/// What a finished fetch took, in ms. The phases count from its start and are
/// 0 where there was none: a file has only a total, and a connection that was
/// open already no lookup.
struct FetchTiming {
    std::string url;
    double totalMs = 0;
    double lookupMs = 0, connectMs = 0, tlsMs = 0;   // the end of each
    double requestMs = 0, responseMs = 0;            // the request sent; the first byte
    double transferred = 0, decoded = 0;             // bytes: on the wire, and of the body
    int status = 0;
    std::string protocol;                            // "http/1.1", "h2", ...
};
/// Called as each fetch of any thread finishes, on that thread. Null: nobody.
void setFetchObserver(void (*observer)(const FetchTiming&));
/// Settle the data: and blob: fetches on this thread, and those of files whose
/// read on the pool is done, as the task that follows the current one. Runs no
/// JS of the page's (settling only queues reaction jobs); returns how many it
/// settled. A host calls it after a microtask checkpoint so what is at hand
/// resolves in the same turn rather than waiting for the next
/// __brokit_fetch_tick pump. With none at hand it waits up to `waitMs` for a
/// file's read to end.
int settleLocalFetches(double waitMs = 0);
void installFS();
void installFSWatch();
void uninstallFSWatch();
void installChildProcess();
void installStorage();
void setStoragePath(const std::string& path);
void cleanupStorage();
/// IndexedDB: the store (one SQLite file a database, under setIndexedDBPath)
/// and the JavaScript over it. Requires installBlob, installStructuredClone
/// and timers.
void installIndexedDB();
void installIndexedDBJS();
/// The folder this thread's databases are in.
void setIndexedDBPath(const std::string& path);
/// Dynamic per-realm/compartment folder resolver on this thread (overrides
/// setIndexedDBPath when it returns a non-empty path).
using IndexedDBPathResolver = std::function<std::string()>;
void setIndexedDBPathResolver(IndexedDBPathResolver resolver);
/// Set before installIndexedDB: how another thread, or another realm of this
/// one, has the realm being installed look at its databases again (another
/// realm wants a version change, or closed the connection it waited for).
/// Called on any thread; it runs `pump` in that realm. Without one the realm
/// asks now and then while it waits.
void setIndexedDBWaker(std::function<void(std::function<void()> pump)> waker);
/// Closes this thread's databases, rolling back what was not committed.
void cleanupIndexedDB();
void installWritableStream();
void installWebSocket();
void installWebSocketJS();
void uninstallWebSocket();
/// Raw TCP/UDP sockets: native __brokit_net_* bindings (nonblocking, pumped
/// by the host via __brokit_net_tick like fetch/websocket).
void installNet();
void uninstallNet();
/// Block the calling thread up to `timeoutMs` milliseconds until any socket on
/// this thread is ready for I/O, already has pending events, or wakeNetWait()
/// is called. Returns true if woken by socket readiness or wakeNetWait().
bool waitForNetEvents(double timeoutMs);
/// Wake a thread blocked in waitForNetEvents() from any thread or signal handler.
void wakeNetWait();
/// Node-compat `net` + `dgram` modules over installNet. Requires
/// installEvents (EventEmitter) to have run first.
void installNetJS();
/// RFC 6455 WebSocketServer over the `net` module. Requires installNetJS,
/// installEncoding, installBase64, and installTimers to have run first.
void installWebSocketServerJS();
/// Native HTTP/1.1 parser bindings over llhttp (__brokit_http_parser_*).
void installHttp();
void cleanupHttp();
/// Node-compat `http` module over installHttp + the `net` module.
void installHttpJS();
/// Native SQLite bindings over the bundled sqlite3 (__brokit_sqlite_*).
void installSqlite();
void cleanupSqlite();
/// require('crypto') as Node's module: createHash / createHmac over native
/// incremental hashing (crypto_hash.h), plus the web crypto global's
/// randomness and subtle. Requires installBuffer and installSubtleCrypto.
void installCryptoHash();
/// require('download'): an http(s) URL to a file on a native thread, resumed,
/// retried and verified (download.cpp). Requires installTimers.
void installDownload();
/// Cancel this thread's downloads and forget their promises (a page reset).
/// A JS thread that ends calls it before it exits (download.cpp says why).
void resetDownloads();
/// Node-compat `sqlite` (`node:sqlite`) module over installSqlite.
void installSqliteJS();
void installEventSource();
void installFormData();
void installFetchClasses();
/// `XMLHttpRequest` in JS over the wrapped `fetch`. Requires installFetch,
/// installFetchClasses and installAbortController to have run first; the
/// events it fires are `Event` instances, so installEventTarget (or a host
/// `Event`) must be present before the first request is sent.
void installXMLHttpRequest();
void installBase64();
void installNavigator();
void installEventTarget();
void installMessageChannel();
void installBuffer();
void installCompression();
/// require('zlib') as Node's module: gzip, zlib, DEFLATE, Brotli and Zstandard,
/// and also xz, bzip2 and lz4 (compress/stream.h). Requires installEvents and installBuffer; the http
/// module's `decompress` option needs it.
void installZlib();
void installEvents();
void installUtil();
#ifdef BROKIT_HAS_IMAGE
void installImage();
#endif

/// Add a base path for local file fetch resolution.
/// Paths are searched in overlay order (last added = checked first).
/// Call after installFetch() or installAll().
void addFetchBasePath(const std::string& path);

/// Add a base path for fs module relative path resolution.
/// Relative paths are resolved against base paths (last added = checked first).
/// Call after installFS() or installAll().
void addFsBasePath(const std::string& path);

/// Mount a virtual prefix for both fs and fetch resolution. Paths beginning
/// with "<prefix>/..." (or exactly "<prefix>") are rewritten to
/// "<absPath>/<remainder>" before any base-path lookup.
void addFsPrefixMount(const std::string& prefix, const std::string& absPath);
void addFetchPrefixMount(const std::string& prefix, const std::string& absPath);

/// Serve a URL origin (`bro://app`) from a directory for fetch: a fetch of
/// "<origin>/<path>[?query][#fragment]" reads "<absPath>/<path>", the path
/// percent-decoded and the query and fragment dropped, as a file: URL is.
/// What a page resolves against its own location (`new URL('a.png',
/// location.href)`) is fetchable that way. Per thread, like the other mounts.
void addFetchUrlMount(const std::string& origin, const std::string& absPath);

/// Clear all per-thread fs/fetch base paths, prefix mounts, and URL mounts.
void clearThreadMounts();

/// Resolve a path the same way fs.* does: /<prefix>/... mounts and absolute
/// paths are returned as-is; a relative path is checked against registered fs
/// base paths (most-recently-added first) and rewritten to the first existing
/// candidate, or returned unchanged if none exist (so it then resolves
/// against the process's OS working directory).
std::string resolveAssetPath(const std::string& path);

/// Bytes behind a Blob or File value, without copying.
/// Returns false if `val` is not a Blob or File.
bool blobBytes(bronze::Value val, const uint8_t** data,
               size_t* len, std::string* type = nullptr);

/// A File whose bytes stay on the disk until something reads them: `size`,
/// `name`, `type`, `lastModified` and `slice` answer without a read, and the
/// first `arrayBuffer` / `text` / `bytes` / FileReader / `blobBytes` reads its
/// range once. What a host builds for a dropped or picked file, which may be
/// gigabytes a page only wants the path of. `size` is the file's length.
bronze::Value makeFileOnDisk(const std::string& path, const std::string& name,
                             const std::string& type, double lastModified,
                             uint64_t size);

/// What a File has over a Blob. fileFacts answers false for anything else.
struct FileFacts {
    std::string name;
    double lastModified = 0;
    std::string webkitRelativePath;
};
bool fileFacts(bronze::Value val, FileFacts& out);

/// A Blob, and a File, of those bytes (copied).
bronze::Value makeBlob(std::span<const uint8_t> bytes, const std::string& type);
bronze::Value makeFile(std::span<const uint8_t> bytes, const std::string& type, const FileFacts& facts);

/// Set the `webkitRelativePath` of a File value — what a host fills in when it
/// builds the File for an entry of a dropped directory. Returns false if
/// `file` is not a File.
bool setFileWebkitRelativePath(bronze::Value file, std::string_view path);

/// What a Blob or a File holds, off the JS heap and for any thread. It shares
/// the bytes, and one still on the disk stays there.
struct BlobSnapshot;
/// Null for a value that is no Blob.
std::shared_ptr<const BlobSnapshot> blobSnapshot(bronze::Value val);
/// A new Blob, or File, of this realm that holds the same.
bronze::Value blobOfSnapshot(const BlobSnapshot& from);
/// A copy of its bytes, read from the disk if they are there, and its type.
void readBlobSnapshot(const BlobSnapshot& from, std::vector<uint8_t>& bytes, std::string& type);

/// What a `blob:` URL of `URL.createObjectURL` names, whichever realm or
/// thread made it; null for one never made, revoked, or of a realm that has
/// gone. From any thread.
std::shared_ptr<const BlobSnapshot> objectURLSnapshot(const std::string& url);

/// Ends the URLs made on this thread: what a host calls as a worker ends.
void dropThreadObjectURLs();

/// The Blob behind such a URL in this realm: the one it was made of, where it
/// was made here. Returns false where objectURLSnapshot is null. Call after
/// installURLObject().
bool blobByObjectURL(const std::string& url, bronze::Value* outBlob);

/// Host task poster hook for asynchronous deliveries (e.g. FileReader).
using HostTaskPoster = std::function<void(std::function<void()>)>;
void setHostTaskPoster(HostTaskPoster poster);

// ---- Access ------------------------------------------------------------------
//
// What the program may touch outside itself is the host's decision, not
// brokit's: the host knows which app is running and what it was granted.
// brokit asks bronze's access gate (embed/embed_access.h, which the host
// installs once for every library) at the point the power is exercised
// (opening the file, spawning the process, connecting the socket, reading an
// environment variable), never only at the JS surface, because a reference
// kept from before a check would get past a check made there. With no gate,
// everything is allowed.
//
//   Read / Write  every fs entry point, sqlite's open, a `file:` fetch. The
//                 path is absolute with brokit's mounts and base paths
//                 applied; the host canonicalizes it (symlinks, `..`).
//                 Removing, renaming away, truncating or changing the
//                 metadata of a file is Write.
//   Spawn         child_process in every form: the program and its
//                 arguments as one line.
//   Net           the request URL for fetch, XMLHttpRequest, EventSource and
//                 WebSocket (http, https, ws, wss), and `tcp://host:port`,
//                 `udp://host:port`, `tcp-listen://host:port`,
//                 `udp-bind://host:port` for raw sockets and servers (an IPv6
//                 host bracketed). A UDP send asks for each datagram; an http
//                 server or WebSocketServer listens through `tcp-listen`. A
//                 redirect is asked for too. localhost is network; `file:`,
//                 `data:` and `blob:` never are.
//   EnvRead       process.env: each variable read by name, "" to list them.
//                 A refused variable reads as unset (it is not thrown).
//   EnvWrite      process.env: each variable set or deleted. Refused, the
//                 change stays in this process's own view of the
//                 environment (what process.env shows the program, and what
//                 its child processes are given), never the real one.
//
// A refusal is an Error whose `message` is exactly the gate's sentence (named
// PermissionRevoked for a grant taken back while the program ran) and whose
// `code` is EACCES for fs (with `path` the absolute path asked about), EACCES
// for spawn, and ERR_ACCESS_DENIED for net. A synchronous call throws it;
// fs.promises, fetch and the callback forms reject or call back with it.
// fs.existsSync answers false instead.
//
// What stays open under an answer is held in bronze's access ledger: a socket,
// server, WebSocket, EventSource, child process or fs watcher. When the host's
// grants change and the gate refuses it, it is closed and the program told why:
// a socket's, server's or WebSocket's 'error' (then 'close'), a child killed
// with the reason as its 'error', a watcher's 'error'.

enum class FsAccess { Read, Write };

/// The checks, for a host's own natives that read files or open connections on
/// the program's behalf: "" when allowed, else the refusal.
std::string checkFsAccess(const std::string& path, FsAccess access);
std::string checkSpawnAccess(const std::string& command);
std::string checkNetAccess(const std::string& url);

} // namespace brokit::api
