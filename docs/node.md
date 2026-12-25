# Node's modules in brokit

`require('stream')` and `require('node:stream')` give the same module. Most of Node's modules are deferred: `installRequire()` puts a name in the registry (`__brokit_modules`) and the module's code runs when the name is first read, so a program pays only for what it uses. `src/api/js/node_modules.js` has the table of names and files, and `src/api/node_modules.cpp` runs a file, with the natives it needs installed first.

A host that installs brokit's groups itself calls `installNetJS()`, `installHttpJS()` and so on as before; these name the files, they do not run them. A host with job hooks of its own passes them to `enableAsyncContext()` instead of `setJobContextHooks()`, so that `AsyncLocalStorage` follows promises.

## Where they differ from Node

| Module | Difference |
|---|---|
| **stream** | None known. `fs`, `net`, `http` and `tls` streams are built on it |
| **net** | Servers bind `127.0.0.1` unless given a host. No named pipes or Unix sockets. `connect()` resolves the name before it returns. A listener or connection the host's access gate refuses is thrown, with `ERR_ACCESS_DENIED`; every other failure is an `'error'` event |
| **http** | HTTP/1.1. `request()` takes `decompress: true`, which asks for encodings and takes them off. An agent's `timeout` drops an idle connection when the next request would take it |
| **https**, **tls** | Clients only, over the TLS curl was built with (Schannel on Windows, OpenSSL on Linux and macOS). Servers throw `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM`. The protocol, cipher and ALPN result are not known, and `pfx` is not taken |
| **vm** | A context is a global object of its own, not a security boundary, as in Node. `timeout` is not supported, and a context is kept until its thread ends |
| **async_hooks** | `AsyncLocalStorage` and `AsyncResource`. `createHook()` calls nothing |
| **process** | `stdin`, `stdout` and `stderr` are streams, and `stdout` writes at once. `umask()` is 0 on Windows |
| **readline** | `Interface`, `promises`, `emitKeypressEvents`, and line editing where the input is a terminal |
| **module** | `createRequire`, `builtinModules`, `isBuiltin`. No loader hooks |
| **child_process** | Piped output that nobody reads is dropped once its stream is full, and does not hold the child up. `stdin.write()` answers with the bytes written, or -1. Output past `maxBuffer` is dropped without an error. The `*Sync` calls give text unless `encoding` is `'buffer'` or `null`. A child ends with this process unless `detached`. No `fork()` and no `'ipc'` |
| **buffer** | `Buffer.from()` of a typed array that is not a `Uint8Array` copies its bytes, not its elements |
| **os** | `getPriority` and `setPriority` are for this process only |
| **dns** | `lookup` and `lookupService` ask the system; the `resolve*` calls ask its DNS servers. No `setServers()` |
| **worker_threads** | Over the host's `Worker`; where it has none, `Worker` throws. No `resourceLimits`. `receiveMessageOnPort` throws `ERR_FEATURE_UNAVAILABLE_ON_PLATFORM` for the runtime's own ports |
| **test** | `test`, `describe`, hooks, `mock` (functions, methods and timers), and a report on the console. No `run()` and no `mock.module()` |
| **console**, **constants**, **punycode** | None known |
| **v8** | `serialize`, `deserialize` and the heap's figures. No heap snapshots |

What cannot be done throws an error with a code rather than doing nothing.
