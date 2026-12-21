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
| **crypto.subtle** | `SubtleCrypto`: `digest` (SHA-1/256/384/512), `sign`/`verify` (HMAC), `encrypt`/`decrypt` (AES-GCM, AES-CBC), `deriveBits`/`deriveKey` (`PBKDF2`, `HKDF`), `generateKey`, `importKey`, `exportKey`; `CryptoKey` class with usage masks |
| **TextEncoder / TextDecoder** | Native C++ UTF-8 encode/decode plus WHATWG `TextDecoder` support for `utf-16le`, `utf-16be`, and `windows-1252` (`latin1` / `iso-8859-1` / `ascii`) with `fatal`, `ignoreBOM`, and streaming modes |
| **TreeWalker / NodeFilter** | Full DOM traversal with `SHOW_*` flags and custom filter functions |
| **AbortController / AbortSignal** | `abort()`, `throwIfAborted()`, static `abort`/`timeout`/`any` factories, `DOMException` |
| **structuredClone** | Deep clone with circular reference support |
| **Blob / File** | Native C++ opaque storage; `slice()`, `text()`, `arrayBuffer()`, `bytes()`; `File` adds `name`/`lastModified`/`webkitRelativePath` and supports lazy disk-backed reads (`makeFileOnDisk`) |
| **FormData** | `append`/`set`/`get`/`getAll`/`has`/`delete`/`forEach`, iterators, Blob-to-File wrapping, `multipart/form-data` serialization for `fetch` |
| **Headers** | Case-insensitive, `append`/`set`/`get`/`has`/`delete`/`forEach`, iterators |
| **Request** | Constructor from URL or Request, method/headers/body, `clone()` |
| **Response** | Constructor, `text`/`json`/`arrayBuffer`/`blob`/`clone`, static `error`/`redirect`/`json` factories |
| **fetch** | Real HTTP/HTTPS via libcurl; streaming `response.body` (`ReadableStream`); GET/POST/PUT/PATCH; `Headers`/`Request`/`Response`, `FormData`/`Blob`/`ArrayBuffer`/`URLSearchParams` bodies; `file:`, `data:`, and `blob:` URLs; TLS via Schannel on Windows and OpenSSL on Linux/macOS (with Apple SecTrust on macOS; optional mbedTLS) |
| **XMLHttpRequest** | JS implementation over `fetch`, firing `Event`s |
| **FileReader** | `readAsText`/`readAsArrayBuffer`/`readAsDataURL` over `Blob`/`File` |
| **CompressionStream / DecompressionStream** | `gzip`, `deflate`, and `deflate-raw` via miniz |
| **ReadableStream** | Full spec: underlying source, reader, controller, `tee()`, `pipeThrough()`, `pipeTo()`, async iteration, `ReadableStream.from()`, `TextDecoderStream` |
| **WritableStream** | Full spec: underlying sink, writer, queue-based write processing |
| **TransformStream** | Custom `transform`/`flush`/`start`, identity default, `TextEncoderStream` |
| **EventSource (SSE)** | Full wire protocol with auto-reconnect and `Last-Event-ID` |
| **WebSocket** | Native curl WebSocket, text + binary frames, auto-pong |
| **localStorage / sessionStorage** | `localStorage` with JSON file persistence, `sessionStorage` in-memory |
| **IndexedDB** | SQLite-backed: `open`/`deleteDatabase`, transactions, object stores (`put`/`add`/`get`/`delete`/`clear`/`getAll`/`getAllKeys`/`count`), indexes (`IDBIndex`), cursors (`IDBCursor`/`IDBCursorWithValue`), `IDBKeyRange`, version upgrades |
| **atob / btoa** | Base64 encode/decode with full Latin1 support |
| **Event / CustomEvent** | `Event` constructor with `bubbles`/`cancelable`/`composed`, `CustomEvent` with `detail` |
| **EventTarget** | `addEventListener`/`removeEventListener`/`dispatchEvent`, `once` option, `handleEvent` interface |
| **MessageChannel / MessagePort** | Paired ports with `postMessage`, `start`/`close`, message queuing, `MessageEvent` |
| **navigator** | `userAgent`, `language`, `languages`, `onLine`, `platform`, `hardwareConcurrency` |

## Procedural Generation

| API | Implementation |
|---|---|
| **bro.image** | Composable typed-array kernels backed by `broimage`. Six verbs (`reduce`: `sum`/`mean`/`minmax`/`histogram`; `map`: `affine`/`pow`/`sqrt`/`log`/`exp`/`abs`; `combine`: `add`/`sub`/`mul`/`min`/`max`/`lerp`/`wsum`; `lookup`; `stencil`; `resample`) plus `gradient` and `alloc` builders. Caller-supplied `dst` buffers; op behavior is a struct, never a JS callback. Mounted as `bro.image.*`. Gated by `BROKIT_ENABLE_IMAGE` (`ON` by default). |

## System APIs (Node.js-Style)

| API | Implementation |
|---|---|
| **fs** | `readFileSync`/`writeFileSync`/`appendFileSync`, `stat`/`lstat`, `readdirSync` (`withFileTypes`), `existsSync`, `mkdirSync` (`recursive`), `rmSync` (`recursive`+`force`), `renameSync`, `copyFileSync`, `chmodSync`, `realpathSync`, file-descriptor APIs (`openSync`/`readSync`/`writeSync`/`fstatSync`/`ftruncateSync`/`closeSync`), async wrappers, and `fs.promises` (including `fs.promises.open` returning `FileHandle`) |
| **fs.watch** | Cross-platform native filesystem watcher (`FSWatcher`). One OS thread per watcher with a lock-free event ring; backends are `ReadDirectoryChangesW` (Windows), `inotify` (Linux), `FSEvents` (macOS). `'rename'`/`'change'` events, `recursive` option, overflow surfaced as an error event |
| **child_process** | `execSync`, `exec`, `execFileSync`, `execFile`, `spawnSync`, and async `spawn` (piped stdio streams, `kill()`, exit/close events). Cross-platform (`CreateProcess` / `fork`+`exec`), stdout/stderr capture, stdin, cwd, timeout |
| **http (`node:http`)** | HTTP/1.1 server and client (`createServer`, `request`, `get`, `IncomingMessage`, `ServerResponse`, `STATUS_CODES`) built on vendored `llhttp` and `net` sockets. Listeners bind `127.0.0.1` by default |
| **sqlite (`node:sqlite`)** | Synchronous SQLite API (`DatabaseSync`, `StatementSync` with `run`/`get`/`all`, transactions, parameter binding) over vendored SQLite |
| **crypto (`node:crypto`)** | Native incremental hashing (`createHash`/`createHmac` for `md5`, `sha1`, `sha256`, `sha384`, `sha512`), one-shot `hash()`, `getHashes()`, `randomBytes()`, `randomUUID()`, `getRandomValues()`, `timingSafeEqual()`, `webcrypto`, `subtle` |
| **download** | `require('download')`: native background HTTP/HTTPS file download to disk with `Range` resume (`.part` files), retries, `sha256`/`size` integrity verification, `AbortSignal`, and `onProgress` callbacks |
| **path** | `join`, `resolve`, `dirname`, `basename`, `extname`, `parse`, `format`, `isAbsolute`, `normalize`, `sep`, `delimiter` |
| **os** | `platform()`, `type()`, `arch()`, `homedir()`, `tmpdir()`, `hostname()`, `EOL` |
| **process** | `process.env` (read/write/delete), `process.cwd()`, `process.exit()`, `process.kill()`, `process.platform`, `process.pid`, `process.execPath`, `process.versions`, `process.nextTick()`, `process.hrtime()`/`bigint()`, `stdout`/`stderr`, EventEmitter methods |
| **net / dgram** | Node-compatible TCP and UDP sockets over nonblocking OS sockets, pumped by the host on the JS thread. Listeners bind `127.0.0.1` unless given a host |
| **WebSocketServer** | RFC 6455 server over `net` |
| **events / util / Buffer** | Node's `EventEmitter`, `util` (`promisify`, `callbackify`, `format`, `inspect`, ...), and `Buffer` |
| **require** | Synchronous resolver for built-in modules `fs`, `path`, `os`, `child_process`, `crypto`, `events`, `util`, `buffer`, `url`, `net`, `dgram`, `http`, `sqlite`, `download`, and `websocket-server` (with or without a `node:` prefix), plus relative and absolute `.js`, `.ts`, and `.json` files (including `index.js`/`index.ts`). Installed last by `installAll()`, after the modules it maps to |

## Dependencies & CMake Options

Non-vendored dependencies are declared with `bro_dependency()` (`cmake/bro_deps.cmake`). Resolution checks an existing CMake target (e.g. from `bro`), then a sibling working tree (`../bronze`, `../broimage`, `../bromath`; not used for third-party `libcurl`), then fetching the head of `main` (or pinned commit for `libcurl`) at configure time. Override any path with `-DFETCHCONTENT_SOURCE_DIR_<NAME>=<path>`.

| Dependency | Source | Role |
|---|---|---|
| **bronze** | `bro_dependency()` | JavaScript compiler & runtime; compiled inside `brokit`'s build tree so bindings match the host's bronze ABI |
| **brass** | via `bronze` | `bronze`'s code generator |
| **libcurl** | `bro_dependency()` (pinned commit, static) | HTTP/HTTPS/WebSocket; uses Schannel on Windows, OpenSSL on Linux/macOS (with Apple SecTrust on macOS), or optional mbedTLS via `BROKIT_USE_MBEDTLS` |
| **SQLite** | Vendored (`third_party/sqlite/`) | `IndexedDB` and `node:sqlite` persistence |
| **miniz** | Vendored (`third_party/miniz/`) | `CompressionStream` / `DecompressionStream` codecs |
| **llhttp** | Vendored (`third_party/llhttp/`) | HTTP/1.1 parser backing `node:http` |
| **broimage** & **bromath** | `bro_dependency()` | Typed-array image kernels backing `bro.image` (gated by `BROKIT_ENABLE_IMAGE`, default `ON`, defining `BROKIT_HAS_IMAGE`; `BROIMAGE_WITH_TENSOR` defaults to `OFF`) |

## Testing & Architecture

- **Test suite**: One JS test file per API under `tests/js/`. `brokit_test` (`tests/main.cpp`) compiles and runs a file, pumps async subsystems (timers, fetch, sockets), and tallies pass/fail.
- **GC stress**: `ctest` registers every offline test twice: once normally and once under GC stress (collecting at every allocation with freed space poisoned) to catch bindings holding raw values across allocating calls. Pass `-LE gcstress` to skip stress runs. `test_fetch.js` and `test_fetch_abort.js` are excluded from `ctest` so the suite stays offline.
- **CI**: Builds and tests a plain clone on Linux (GCC and Clang), Windows (MSVC), and macOS/arm64, reporting `gcovr` coverage of `src/`.

**Design principles:**
- No DOM, no rendering, no windowing: JS runtime and platform APIs only.
- Each API is independently installable (`installAll()` or selective installers).
- JS polyfills (`src/api/js/`) compile ahead of time with `bronze` (`bronze_compile_js`) into native object files.
- JS polyfills handle high-level protocol logic; native C++ handles performance-critical operations.
- Standalone Windows builds use the static CRT (runs in Windows Sandbox without `vcruntime` DLLs).
