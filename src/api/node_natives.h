#pragma once

// The native halves of the modules js/node_modules.js defers, each installed
// just before its file is first run (node_modules.cpp).

namespace brokit::api {

/// Make the modules `names` (space-separated) the result of running `files`,
/// the first time one of them, or one of the `globals` they make, is asked for.
void deferNodeModule(const char* names, const char* files, const char* globals = nullptr);

void installAsyncContextNatives();   // async_context.cpp
void installNodeFsNatives();         // node_fs.cpp
void installNodeProcessNatives();    // node_process.cpp
void installProcessEventNatives();   // process_events.cpp
void installNodeVmNatives();         // node_vm.cpp
void installNodeTlsNatives();        // node_tls.cpp
void installNodeDnsNatives();        // node_dns.cpp
void installCryptoKeyNatives();      // crypto_keys.cpp
void installCalendarNatives();       // calendar_zone.cpp
void installArchiveNatives();        // archive_js.cpp
void installNodeIpcNatives();        // ipc_channel.cpp
void installTlsSessionNatives();     // tls_session_js.cpp

/// A dns question of this thread's is not answered yet: also part of what
/// __brokit_net_has_pending answers. resetDns() forgets them (resetPageState).
bool dnsHasPending();
void resetDns();

/// The program is reading process.stdin and it has not ended: part of what
/// __brokit_net_has_pending answers (node_process.cpp).
bool stdinHasPending();

/// Tells process of the signals that have come, and of the rejections caught
/// late, since it was last called. __brokit_net_tick calls it.
void deliverProcessEvents();

/// Every AsyncLocalStorage frame of this thread forgotten (resetPageState).
void resetAsyncContext();

/// The channels to this thread's forked children let go (resetPageState).
void resetIpc();

/// This thread's TLS sessions and server credentials freed (resetPageState).
void resetTlsSessions();

} // namespace brokit::api
