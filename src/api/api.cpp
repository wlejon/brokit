#include "api/api.h"
#include "api/child_process_internal.h"
#include "api/fs_async.h"
#include "api/node_natives.h"

namespace brokit::api {

void installModuleRegistry()
{
    bronze::Value existing = ev::getGlobal("__brokit_modules");
    if (!ev::isObject(existing)) {
        ev::setGlobalValue("__brokit_modules", ev::createObject());
    }
}

void installAll()
{
    installModuleRegistry();
    installConsole();
    installTimers();
    installURL();
    installCrypto();
    installSubtleCrypto();
    installEncoding();
    installTreeWalker();
    installAbortController();
    installStructuredClone();
    installBlob();
    installURLObject();
    installProcess();
    installOS();
    installPath();
    installStorage();
    installIndexedDB();
    installIndexedDBJS();
    installReadableStream();
    installFetch();
    installWritableStream();
    installFS();
    installFSWatch();
    installChildProcess();
    installWebSocket();
    installWebSocketJS();
    installEventTarget();
    installEventSource();
    installFormData();
    installFetchClasses();
    installXMLHttpRequest();
    installCompression();
    installBase64();
    installNavigator();
    installMessageChannel();
#ifdef BROKIT_HAS_IMAGE
    installImage();
#endif

    // Node-compat modules. installBuffer must run after installEncoding and
    // installBase64 (buffer.js uses TextEncoder + atob/btoa at eval time),
    // which is satisfied by placing these at the end, before installRequire.
    installEvents();
    installUtil();
    installBuffer();
    installZlib();

    // Raw sockets + WebSocket server. net.js/dgram.js extend EventEmitter and
    // prefer Buffer for delivered chunks, so these follow the Node-compat
    // block; websocket_server.js requires the net module in turn.
    installNet();
    installNetJS();
    installWebSocketServerJS();
    installHttp();
    installHttpJS();
    installSqlite();
    installSqliteJS();
    installCryptoHash();
    installDownload();

    // require() must come last — after all modules are installed
    installRequire();
    enableAsyncContext();
}

// ---------------------------------------------------------------------------
// resetPageState — a page reload ends the page's asynchronous work
// ---------------------------------------------------------------------------

void resetPageState()
{
    // Native first: every resource the page opened on this thread is closed
    // and every promise it is owed forgotten, without settling it or calling
    // back. Settling would queue reactions in the old page's code, and its
    // host is about to unload that code; an abort error would be no better.
    uninstallFetch();          // requests, streaming bodies' readers, local responses
    uninstallWebSocket();
    uninstallNet();            // sockets, servers, UDP: net, dgram, http, WebSocketServer
    uninstallFSWatch();
    resetFSAsync();
    resetChildProcesses();
    cleanupHttp();
    cleanupSqlite();           // databases opened by the page, closed so their locks go
    resetDownloads();          // transfers cancelled; their .part files stay for a resume
    resetAsyncContext();       // AsyncLocalStorage stores
    resetDns();
    resetIpc();
    resetTlsSessions();

    // Then the JS facades, which outlive the page with the realm: each lets
    // go of the old page's wrappers (and with them its listeners), so neither
    // a later tick nor the new page's own calls reach them. None runs page code.
    static const char* const kResets[] = {
        "__brokit_fs_watch_reset", "__brokit_ws_reset", "__brokit_net_reset",
        "__brokit_cp_reset", "__brokit_process_reset", "__brokit_idb_reset", "__brokit_http_reset",
        "__brokit_module_reset",
    };
    for (const char* name : kResets) {
        ev::Persistent fn{ev::getGlobal(name)};
        if (!ev::isFunction(fn.get())) continue;
        ev::call(fn.get(), ev::undefined(), {});
    }
}

} // namespace brokit::api
