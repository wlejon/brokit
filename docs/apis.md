# brokit API Reference

Complete catalog of Web Platform, Procedural Generation, and System (Node.js-style) APIs provided by `brokit`, along with dependency, testing, and architecture notes.

## Web Platform APIs

| API | Implementation |
|---|---|
| **console** | `log`/`warn`/`error`/`debug`/`info`/`assert`/`time`/`timeEnd`/`timeLog` |
| **timers** | `setTimeout`, `setInterval`, `clearTimeout`, `clearInterval`, `queueMicrotask`, `performance.now` |
| **URL / URLSearchParams** | Full WHATWG URL parsing, resolution, path normalization; `URLSearchParams` with iterators |
| **URL.createObjectURL** | Blob URL registry with `createObjectURL`/`revokeObjectURL` |
| **crypto** | `randomUUID` (v4), `getRandomValues` (`BCryptGenRandom` / `/dev/urandom`) |
| **crypto.subtle** | `SubtleCrypto`: `digest` (SHA-1/256/384/512), `sign`/`verify` (HMAC), `encrypt`/`decrypt` (AES-GCM, AES-CBC), `generateKey`, `importKey`, `exportKey`; `CryptoKey` class with usage masks |
| **TextEncoder / TextDecoder** | Native C++ UTF-8 encode/decode |
| **TreeWalker / NodeFilter** | Full DOM traversal with `SHOW_*` flags and custom filter functions |
| **AbortController / AbortSignal** | `abort()`, `throwIfAborted()`, static `abort`/`timeout`/`any` factories, `DOMException` |
| **structuredClone** | Deep clone with circular reference support |
| **Blob / File** | Native C++ opaque storage; `slice()`, `text()`, `arrayBuffer()`; `File` adds `name`/`lastModified` |
| **FormData** | `append`/`set`/`get`/`getAll`/`has`/`delete`/`forEach`, iterators, Blob-to-File wrapping, `multipart/form-data` serialization for `fetch` |
| **Headers** | Case-insensitive, `append`/`set`/`get`/`has`/`delete`/`forEach`, iterators |
| **Request** | Constructor from URL or Request, method/headers/body, `clone()` |
| **Response** | Constructor, `text`/`json`/`arrayBuffer`/`blob`/`clone`, static `error`/`redirect`/`json` factories |
| **fetch** | Real HTTP via libcurl; streaming `response.body` (`ReadableStream`); GET/POST/PUT/PATCH; `Headers`/`Request`/`Response`, `FormData`/`Blob`/`ArrayBuffer`/`URLSearchParams` bodies; `file:`, `data:`, and `blob:` URLs; TLS via Schannel on Windows only |
| **XMLHttpRequest** | JS implementation over `fetch`, firing `Event`s |
| **FileReader** | `readAsText`/`readAsArrayBuffer`/`readAsDataURL` over `Blob`/`File` |
| **CompressionStream / DecompressionStream** | `gzip`, `deflate`, and `deflate-raw` via miniz |
| **ReadableStream** | Full spec: underlying source, reader, controller, `tee()`, `pipeThrough()`, `pipeTo()`, async iteration, `ReadableStream.from()`, `TextDecoderStream` |
| **WritableStream** | Full spec: underlying sink, writer, queue-based write processing |
| **TransformStream** | Custom `transform`/`flush`/`start`, identity default, `TextEncoderStream` |
| **EventSource (SSE)** | Full wire protocol with auto-reconnect and `Last-Event-ID` |
| **WebSocket** | Native curl WebSocket, text + binary frames, auto-pong |
| **localStorage / sessionStorage** | `localStorage` with JSON file persistence, `sessionStorage` in-memory |
| **IndexedDB** | SQLite-backed: `open`/`deleteDatabase`, transactions, object stores with `put`/`add`/`get`/`delete`/`clear`/`getAll`/`count`, version upgrades |
| **atob / btoa** | Base64 encode/decode with full Latin1 support |
| **Event / CustomEvent** | `Event` constructor with `bubbles`/`cancelable`/`composed`, `CustomEvent` with `detail` |
| **EventTarget** | `addEventListener`/`removeEventListener`/`dispatchEvent`, `once` option, `handleEvent` interface |
| **MessageChannel / MessagePort** | Paired ports with `postMessage`, `start`/`close`, message queuing, `MessageEvent` |
| **navigator** | `userAgent`, `language`, `languages`, `onLine`, `platform`, `hardwareConcurrency` |

## Procedural Generation

| API | Implementation |
|---|---|
| **bro.image** | Composable typed-array kernels backed by `broimage`. Six verbs — `reduce` (`sum`/`mean`/`minmax`/`histogram`), `map` (`affine`/`pow`/`sqrt`/`log`/`exp`/`abs`), `combine` (`add`/`sub`/`mul`/`min`/`max`/`lerp`/`wsum`), `lookup`, `stencil`, `resample` — plus `gradient` and `alloc` builders. Caller-supplied `dst` buffers; op behavior is a struct, never a JS callback. Mounted as `bro.image.*`. Gated by `BROKIT_ENABLE_IMAGE` (`ON` by default). |

## System APIs (Node.js-Style)

| API | Implementation |
|---|---|
| **fs** | `readFileSync`/`writeFileSync`/`appendFileSync`, `stat`/`lstat`, `readdirSync` (`withFileTypes`), `existsSync`, `mkdirSync` (`recursive`), `rmSync` (`recursive`+`force`), `renameSync`, `copyFileSync`, `chmodSync`, `realpathSync`; async wrappers + `fs.promises` |
| **fs.watch** | Cross-platform native filesystem watcher (`FSWatcher`). One OS thread per watcher with a lock-free event ring; backends are `ReadDirectoryChangesW` (Windows), `inotify` (Linux), `FSEvents` (macOS). `'rename'`/`'change'` events, `recursive` option, overflow surfaced as an error event |
| **child_process** | `execSync`, `exec`, `execFileSync`, `execFile`, `spawnSync`. Cross-platform (`CreateProcess` / `fork`+`exec`), stdout/stderr capture, stdin, cwd, timeout |
| **path** | `join`, `resolve`, `dirname`, `basename`, `extname`, `parse`, `format`, `isAbsolute`, `normalize`, `sep`, `delimiter` |
| **os** | `platform()`, `type()`, `arch()`, `homedir()`, `tmpdir()`, `hostname()`, `EOL` |
| **process** | `process.env` (read/write/delete), `process.cwd()`, `process.exit()`, `process.platform` |
| **net / dgram** | Node-compatible TCP and UDP sockets over nonblocking OS sockets, pumped by the host on the JS thread. Listeners bind `127.0.0.1` unless given a host |
| **WebSocketServer** | RFC 6455 server over `net` |
| **events / util / Buffer** | Node's `EventEmitter`, `util` (`promisify`, `callbackify`, inspect hooks, …), and `Buffer` |
| **require** | Synchronous resolver for built-in modules `fs`, `path`, `os`, `child_process`, `crypto`, `events`, `util`, `buffer`, `url`, `net`, `dgram`, and `websocket-server` (with or without a `node:` prefix), plus relative and absolute file paths. Installed last by `installAll()`, after the modules it maps to |

## Dependencies & CMake Options

Non-vendored dependencies are declared with `bro_dependency()` (`cmake/bro_deps.cmake`). Resolution checks: an existing CMake target (e.g. from `bro`), then a sibling working tree (`../bronze`, `../broimage`, …; not used for third-party libcurl), then fetching the head of `main` (or pinned commit for libcurl) at configure time. Override any path with `-DFETCHCONTENT_SOURCE_DIR_<NAME>=<path>`.

- **bronze** — JavaScript compiler & runtime; compiled inside `brokit`'s build tree so bindings match the host's bronze ABI.
- **brass** — bronze's code generator, brought in by bronze.
- **libcurl** — HTTP/WebSocket (pinned, static, Schannel TLS on Windows).
- **SQLite** — IndexedDB persistence (bundled amalgamation in `third_party/`).
- **miniz** — `CompressionStream` codecs (bundled in `third_party/`).
- **broimage** and **bromath** — typed-array image kernels backing `bro.image` (gated by `BROKIT_ENABLE_IMAGE`, default `ON`, which compiles `image.cpp`, links `broimage`, and defines `BROKIT_HAS_IMAGE`). `BROIMAGE_WITH_TENSOR` stays off by default since `brokit` uses only host-pointer kernels.

## Testing & Architecture

- **Test suite**: One JS test file per API under `tests/js/`. `brokit_test` (`tests/main.cpp`) compiles and runs a file, pumps async subsystems (timers, fetch, sockets), and tallies pass/fail.
- **GC stress**: `ctest` registers every test twice — once normally and once under GC stress (collecting at every allocation with freed space poisoned) to catch bindings holding raw values across allocating calls. Pass `-LE gcstress` to skip stress runs. The two network fetch suites are not registered so `ctest` stays offline.
- **CI**: Builds and tests a plain clone on Linux (GCC and Clang), Windows (MSVC), and macOS/arm64, reporting coverage of `src/`.

**Design principles:**
- No DOM, no rendering, no windowing — purely JS runtime + platform APIs.
- Each API is independently installable (`installAll()` or selective installers).
- JS polyfills (`src/api/js/`) are compiled ahead of time by bronze (`bronze_compile_js`) into native object files.
- JS polyfills handle high-level protocol logic; native C++ handles performance-critical operations.
- Static CRT on Windows (runs in Windows Sandbox without `vcruntime` DLLs).
