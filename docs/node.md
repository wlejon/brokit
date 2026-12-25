# Node's modules in brokit

`require('stream')` and `require('node:stream')` give the same module. Most of Node's modules are deferred: `installRequire()` puts a name in the registry (`__brokit_modules`) and the module's code runs when the name is first read, so a program pays only for what it uses. `src/api/js/node_modules.js` has the table of names and files, and `src/api/node_modules.cpp` runs a file, with the natives it needs installed first.

A host that installs brokit's groups itself calls `installNetJS()`, `installHttpJS()` and so on as before; these name the files, they do not run them. A host with job hooks of its own passes them to `enableAsyncContext()` instead of `setJobContextHooks()`, so that `AsyncLocalStorage` follows promises.

## Where they differ from Node

| Module | Difference |
|---|---|
| **stream** | None known. `fs`, `net`, `http` and `tls` streams are built on it |
| **net** | Servers bind `127.0.0.1` unless given a host, where Node takes every address of the machine: give `'0.0.0.0'`, or `'::'` for IPv6 and IPv4 both, to open one to the network. No named pipes or Unix sockets. `connect()` resolves the name before it returns, unless given a `lookup`. Where a name has several addresses, one that is slow goes on being tried beside the next, and the first to answer wins. Small writes always go at once: `setNoDelay()` and `setKeepAlive()` change nothing. A listener or connection the host's access gate refuses is thrown, with `ERR_ACCESS_DENIED`; every other failure is an `'error'` event |
| **http** | HTTP/1.1. `request()` takes `decompress: true`, which asks for encodings and takes them off. An agent's `timeout` drops an idle connection when the next request would take it |
| **https**, **tls** | Clients and servers, over the platform's TLS (Schannel on Windows, OpenSSL on Linux and macOS), with `SNICallback`, `addContext` and ALPN. `pfx` is not taken, and a session cannot be read out to be resumed by hand |
| **http2** | Clients and servers, with the compatibility API and `allowHTTP1`. Priorities are read and not acted on |
| **vm** | A context is a global object of its own, not a security boundary, as in Node. It is kept until its thread ends. `timeout` ends a script wherever it is, but a native function it is in runs to its end first |
| **async_hooks** | `AsyncLocalStorage` and `AsyncResource`. `createHook()` calls nothing |
| **process** | `stdin`, `stdout` and `stderr` are streams, and `stdout` writes at once. `umask()` is 0 on Windows |
| **readline** | `Interface`, `promises`, `emitKeypressEvents`, and line editing where the input is a terminal |
| **module** | `createRequire`, `builtinModules`, `isBuiltin`. No loader hooks |
| **child_process** | Piped output that nobody reads is dropped once its stream is full, and does not hold the child up. `stdin.write()` answers with the bytes written, or -1. Output past `maxBuffer` is dropped without an error. The `*Sync` calls give text unless `encoding` is `'buffer'` or `null`. A child ends with this process unless `detached`. `fork()` and `'ipc'` work between programs that run on brokit, not with a child that is Node; sockets and servers can be sent, `dgram` ones not |
| **cluster** | Workers share TCP ports, and the primary gives connections to them in turn on every system: `SCHED_NONE` is taken and means the same. Not `dgram` |
| **fs** | No `statfs`. `glob` does not give the directory it starts from for `**` |
| **buffer** | `Buffer.from()` of a typed array that is not a `Uint8Array` copies its bytes, not its elements |
| **os** | `getPriority` and `setPriority` are for this process only |
| **dns** | `lookup` and `lookupService` ask the system; the `resolve*` calls ask its DNS servers, or over UDP and TCP those given to `setServers()`, of the module or of a `Resolver`. A `Resolver`'s `timeout` and `tries` are for servers given to it |
| **sqlite** | `true` and `false` bind as 1 and 0, `undefined` as `NULL`, and named parameters a statement has not got are ignored unless `allowUnknownNamedParameters` is `false`. `db.transaction(fn)` is brokit's own. No sessions and no extensions |
| **better-sqlite3** | Not a module of Node's: the npm package's API over the same SQLite, since its addon cannot be loaded. No `table()` and no `loadExtension()` |
| **worker_threads** | Over the host's `Worker`; where it has none, `Worker` throws. No `resourceLimits`. `receiveMessageOnPort` throws `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` for the runtime's own ports |
| **test** | `test`, `describe`, hooks, `mock` (functions, methods, timers and modules), a report on the console, and `run()`, without `watch` and `coverage`. `mock.module()` is for built-in modules and for files `require()` loads, not for what is compiled in by `import` |
| **util** | `getCallSites()` has no script ids. `Error.prepareStackTrace` is called when the stack is taken, not when `stack` is first read |
| **console**, **constants**, **punycode** | None known |
| **v8** | `serialize`, `deserialize` and the heap's figures. No heap snapshots |

What cannot be done throws an error with a code rather than doing nothing.
