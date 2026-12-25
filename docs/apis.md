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
| **crypto.subtle** | `SubtleCrypto` over BCrypt on Windows and OpenSSL's libcrypto elsewhere: `digest` (SHA-1/256/384/512), `sign`/`verify` (HMAC, RSASSA-PKCS1-v1_5, RSA-PSS, ECDSA, Ed25519), `encrypt`/`decrypt` (AES-GCM, AES-CBC, AES-CTR, RSA-OAEP), `wrapKey`/`unwrapKey` (those and AES-KW), `deriveBits`/`deriveKey` (PBKDF2, HKDF, ECDH, X25519), `generateKey`, and `importKey`/`exportKey` in `raw`, `pkcs8`, `spki` and `jwk`. Curves are P-256, P-384 and P-521. BCrypt has no Ed25519, reads no compressed points and makes RSA keys only with the exponent 65537: on Windows the first is a `NotSupportedError`. RSA keys are made on another thread. A `CryptoKey` can be cloned and stored in IndexedDB, one that is not extractable too |
| **TextEncoder / TextDecoder** | Native C++ UTF-8 encode/decode plus WHATWG `TextDecoder` support for `utf-16le`, `utf-16be`, and `windows-1252` (`latin1` / `iso-8859-1` / `ascii`) with `fatal`, `ignoreBOM`, and streaming modes |
| **TreeWalker / NodeFilter** | Full DOM traversal with `SHOW_*` flags and custom filter functions |
| **AbortController / AbortSignal** | `abort()`, `throwIfAborted()`, static `abort`/`timeout`/`any` factories, `DOMException` |
| **structuredClone** | Deep clone with circular reference support |
| **Blob / File** | Native C++ opaque storage; `slice()`, `text()`, `arrayBuffer()`, `bytes()`; `File` adds `name`/`lastModified`/`webkitRelativePath` and supports lazy disk-backed reads (`makeFileOnDisk`) |
| **FormData** | `append`/`set`/`get`/`getAll`/`has`/`delete`/`forEach`, iterators, the entries of a host's form (with its submitter, and its `formdata` event where the host has `FormDataEvent`), Blob-to-File wrapping, `multipart/form-data` serialization for `fetch` |
| **Headers** | Case-insensitive, `append`/`set`/`get`/`has`/`delete`/`forEach`, iterators |
| **Request** | Constructor from URL or Request, method/headers/body, `clone()` |
| **Response** | Constructor, `text`/`json`/`arrayBuffer`/`blob`/`clone`, static `error`/`redirect`/`json` factories |
| **fetch** | Real HTTP/HTTPS via libcurl; streaming `response.body` (`ReadableStream`); `gzip`, `deflate`, `br` and `zstd` content encodings, decoded as the body streams (at most 1 GiB); GET/POST/PUT/PATCH; `Headers`/`Request`/`Response`, `FormData`/`Blob`/`ArrayBuffer`/`URLSearchParams` bodies; `file:`, `data:`, and `blob:` URLs; TLS via Schannel on Windows and OpenSSL on Linux/macOS (with Apple SecTrust on macOS; optional mbedTLS) |
| **XMLHttpRequest** | JS implementation over `fetch`, firing `Event`s; synchronous (`open(method, url, false)`) for files, `data:` and `blob:` URLs, not for `http` |
| **FileReader** | `readAsText`/`readAsArrayBuffer`/`readAsDataURL` over `Blob`/`File` |
| **CompressionStream / DecompressionStream** | `gzip`, `deflate`, `deflate-raw`, `brotli`, and `zstd` over `src/compress` |
| **ReadableStream** | Full spec: underlying source, reader, controller, `tee()`, `pipeThrough()`, `pipeTo()`, async iteration, `ReadableStream.from()`, `TextDecoderStream` |
| **WritableStream** | Full spec: underlying sink, writer, queue-based write processing |
| **TransformStream** | Custom `transform`/`flush`/`start`, identity default, `TextEncoderStream` |
| **EventSource (SSE)** | Full wire protocol with auto-reconnect and `Last-Event-ID` |
| **WebSocket** | Handshake and TLS by curl, framing by `websocket_frames.cpp`: text and binary messages, auto-pong, and `permessage-deflate` (RFC 7692) with the servers that take it. `protocol` and `extensions` are what the server agreed to |
| **localStorage / sessionStorage** | `localStorage` with JSON file persistence, `sessionStorage` in-memory |
| **IndexedDB** | The whole API of IndexedDB 3.0, one SQLite file (`idb-<name>.indexeddb`) a database: transactions that commit by themselves and roll back, all key types, key generators, unique and `multiEntry` indexes, cursors in every direction, `getAllRecords`, `databases()`, `versionchange`/`blocked` between connections, and values as structured clones (`Map`, `Date`, typed arrays, `File`, cycles). One read-write transaction runs at a time in a database, also when two have no store in common |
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
| **child_process** | `execSync`, `exec`, `execFileSync`, `execFile`, `spawnSync`, `fork` with messages both ways, and async `spawn`, whose `ChildProcess` is an `EventEmitter` with Node streams for `stdin`, `stdout` and `stderr`. Cross-platform (`CreateProcess` / `fork`+`exec`); `input`, `cwd`, `env`, `timeout`, `signal`, `detached`, and `stdio` by stream (`'pipe'` by default, as in Node; `'ignore'` when `stdoutFile` or `stderrFile` takes the output) |
| **http (`node:http`)** | HTTP/1.1 server and client (`createServer`, `request`, `get`, `IncomingMessage`, `ServerResponse`, `STATUS_CODES`) built on vendored `llhttp` and `net` sockets. Listeners bind `127.0.0.1` by default. As in Node a response's `Content-Encoding` is left on, unless the request has `decompress: true` (brokit's own option), which asks for the encodings and takes them off |
| **http-serve** | `require('http-serve')`, brokit's own, on top of `http.createServer`. `serveStatic(root, options)` is a request listener for files: types, `ETag` and `Last-Modified`, conditional requests, one range or several, `Cache-Control` (`maxAge`, `immutable`), compression or compressed files beside them (`precompressed`), `index`, `extensions`, `fallback`; nothing outside of the root, by `..` or by a link. `serveFile` answers with one file, `send` with a body that is at hand, `compress(req, res)` compresses whatever is written (br, zstd, gzip or deflate, as `Accept-Encoding` likes them), and `eventStream(req, res)` sends server-sent events. There is no HTTP/2, since there is no serving over TLS |
| **zlib (`node:zlib`)** | gzip, zlib, raw DEFLATE, Brotli and Zstandard: `*Sync`, callback and stream (`createGzip`, `createBrotliDecompress`, ...) forms, `constants`, `crc32`. The callback and stream forms work on the calling thread. DEFLATE takes `dictionary`, `windowBits`, `memLevel`, `strategy` and also `level: 10`, which is smaller and many times slower than 9; there is no `params()`. Beyond Node: the same forms of `xzCompress`/`xzDecompress` (`level` 0 to 9), `bzip2Compress`/`bzip2Decompress` (1 to 9) and `lz4Compress`/`lz4Decompress` (1 to 12, in lz4's frames), and `zstdTrainDictionary(samples, { size, id })` |
| **archive** | `require('archive')`, brokit's own. Reads tar (v7, ustar, GNU, pax, sparse files; plain or in gzip, bzip2, xz, zstd or lz4), 7z and rar 5, from a path or from bytes: `open` gives the entries one at a time with their content in pieces, `list` all of them, `extract(source, directory, options)` writes them below the directory and nowhere else. `tar(entries)` makes a tar file. Not read: encrypted archives, 7z's PPMd and Deflate64, rar in volumes or older than 5 |
| **sqlite (`node:sqlite`)** | Node's synchronous SQLite API over vendored SQLite: `DatabaseSync` and `StatementSync` with `run`/`get`/`all`/`iterate`, named and positional parameters, BigInts, functions, aggregates and window functions in JavaScript, an authorizer, `backup`, `serialize`. FTS5, R-Tree and the math functions are built in. `require('better-sqlite3')` gives that package's API over the same database |
| **crypto (`node:crypto`)** | Native incremental hashing (`createHash`/`createHmac` for `md5`, `sha1`, `sha256`, `sha384`, `sha512`), one-shot `hash()`, `getHashes()`, `randomBytes()`, `randomUUID()`, `getRandomValues()`, `timingSafeEqual()`, `webcrypto`, `subtle`. `KeyObject`s (`createSecretKey`, `createPrivateKey`, `createPublicKey`, `generateKeyPair`, `generateKey`) of RSA, EC (P-256, P-384, P-521), Ed25519 and X25519, read and written as PEM, DER and JWK, encrypted PKCS#8 (PBES2) included; `sign`/`verify`, `createSign`/`createVerify`, `publicEncrypt`/`privateDecrypt` (OAEP only), `diffieHellman`, `createECDH`; `createCipheriv`/`createDecipheriv` for AES in CBC, ECB, CTR and GCM; `pbkdf2`, `hkdf`, `scrypt`, `randomInt`, `randomFill`; `X509Certificate`. Windows has no Ed25519 and no scrypt, and those throw there |
| **download** | `require('download')`: native background HTTP/HTTPS file download to disk with `Range` resume (`.part` files), retries, `sha256`/`size` integrity verification, `AbortSignal`, and `onProgress` callbacks |
| **path** | `join`, `resolve`, `dirname`, `basename`, `extname`, `parse`, `format`, `isAbsolute`, `normalize`, `sep`, `delimiter` |
| **os** | `platform()`, `type()`, `arch()`, `homedir()`, `tmpdir()`, `hostname()`, `cpus()`, `networkInterfaces()`, `getPriority()`/`setPriority()` of this process, `constants` (`signals`, `errno`, `priority`), `EOL` and the rest |
| **process** | `process.env` (read/write/delete), `process.cwd()`, `process.exit()`, `process.kill()`, `process.platform`, `process.pid`, `process.execPath`, `process.versions`, `process.nextTick()`, `process.hrtime()`/`bigint()`, `stdout`/`stderr`, EventEmitter methods |
| **net / dgram** | Node-compatible TCP and UDP sockets over nonblocking OS sockets, pumped by the host on the JS thread. Listeners bind `127.0.0.1` unless given a host: `'0.0.0.0'`, or for TCP `'::'`, which takes IPv4 too, opens one to the network |
| **WebSocketServer** | RFC 6455 server over `net`, on `127.0.0.1` unless given a `host`, with `permessage-deflate` for the clients that offer it (`perMessageDeflate: false`, or `{ level, threshold, serverNoContextTakeover, clientNoContextTakeover, serverMaxWindowBits }`) |
| **mail** | `require('mail')`, also `brokit.mail`. Messages: `parse` (MIME, attachments, inline pictures, encoded words, format=flowed; signed and encrypted parts are named, not checked), `build`, `reply`, `forward`, `threads`, `htmlToText`, `splitReply`. Servers: `ImapClient` (IDLE, CONDSTORE/QRESYNC, MOVE; `fetch` and `stream` read no further than `buffer` bytes, 1 MiB, ahead of the loop that takes them), `SmtpClient` and `send`, `Pop3Client`, `JmapClient`; TLS or STARTTLS through `tls`; sign-in with SCRAM-SHA-256 and SCRAM-SHA-1 (no channel binding), PLAIN, LOGIN, or an access token (`oauth2` refreshes one). A password goes unencrypted to this machine only, unless `allowInsecure`. Files: `readMbox`, `appendMbox`, `Maildir`. Only `send` sends |
| **calendar** | `require('calendar')`, also `brokit.calendar`. iCalendar: `parse`, `build`, `event`, and an event's `occurrences` in any time zone; `busy` and `free`; `invite`, `cancel`, `reply` (options for `mail.build`: none is sent), `fromMail`, `applyReply`. vCard: `parseCards`, `card`. Servers: `CalDavClient`, `CardDavClient`, with changes by sync token or ETag; nothing is written over a version not seen |
| **events / util / Buffer** | Node's `EventEmitter`, `util` (`promisify`, `callbackify`, `format`, `inspect`, ...), and `Buffer` |
| **Node's other modules** | `assert`, `async_hooks`, `cluster`, `console`, `constants`, `diagnostics_channel`, `dns`, `fs/promises`, `http2`, `https`, `module`, `path/posix`, `path/win32`, `perf_hooks`, `process`, `punycode`, `querystring`, `readline`, `stream`, `string_decoder`, `test`, `timers`, `tls`, `tty`, `util/types`, `v8`, `vm`, `worker_threads`, each loaded when first required. [node.md](node.md) says where they differ from Node |
| **require** | Synchronous resolver for built-in modules `fs`, `path`, `os`, `child_process`, `crypto`, `events`, `util`, `buffer`, `url`, `net`, `dgram`, `http`, `zlib`, `sqlite`, `download`, `archive`, `http-serve`, `mail`, `calendar`, and `websocket-server` (with or without a `node:` prefix), plus relative and absolute `.js`, `.ts`, and `.json` files (including `index.js`/`index.ts`). Installed last by `installAll()`, after the modules it maps to |

## Dependencies & CMake Options

Non-vendored dependencies are declared with `bro_dependency()` (`cmake/bro_deps.cmake`). Resolution checks an existing CMake target (e.g. from `bro`), then a sibling working tree (`../bronze`, `../broimage`, `../bromath`; not used for third-party `libcurl`), then fetching the head of `main` (or pinned commit for `libcurl`) at configure time. Override any path with `-DFETCHCONTENT_SOURCE_DIR_<NAME>=<path>`.

| Dependency | Source | Role |
|---|---|---|
| **bronze** | `bro_dependency()` | JavaScript compiler & runtime; compiled inside `brokit`'s build tree so bindings match the host's bronze ABI |
| **brass** | via `bronze` | `bronze`'s code generator |
| **libcurl** | `bro_dependency()` (pinned commit, static) | HTTP/HTTPS/WebSocket; uses Schannel on Windows, OpenSSL on Linux/macOS (with Apple SecTrust on macOS), or optional mbedTLS via `BROKIT_USE_MBEDTLS` |
| **SQLite** | Vendored (`third_party/sqlite/`) | `IndexedDB` and `node:sqlite` persistence |
| **miniz** | Vendored (`third_party/miniz/`) | Not used by brokit, only built for a host that links it (bro does). The codecs of `src/compress` (`brokit_compress`, which a host may link alone) are brokit's own; Brotli's static dictionary (`brotli_dictionary.inc`, MIT, from google/brotli) is written by `scripts/gen-brotli-dictionary.js` |
| **llhttp** | Vendored (`third_party/llhttp/`) | HTTP/1.1 parser backing `node:http` |
| **broimage** & **bromath** | `bro_dependency()` | Typed-array image kernels backing `bro.image` (gated by `BROKIT_ENABLE_IMAGE`, default `ON`, defining `BROKIT_HAS_IMAGE`; `BROIMAGE_WITH_TENSOR` defaults to `OFF`) |

## Testing & Architecture

- **Test suite**: One JS test file per API under `tests/js/`, those of `mail` and `calendar` in `tests/js/pim/`, those of Node's modules together in `tests/node/`. `brokit_test` (`tests/main.cpp`) compiles and runs a file, pumps async subsystems (timers, fetch, sockets), and tallies pass/fail.
- **GC stress**: `ctest` registers every offline test twice: once normally and once under GC stress (collecting at every allocation with freed space poisoned) to catch bindings holding raw values across allocating calls. Pass `-LE gcstress` to skip stress runs. `test_fetch.js` and `test_fetch_abort.js` are excluded from `ctest` so the suite stays offline.
- **CI**: Builds and tests a plain clone on Linux (GCC and Clang), Windows (MSVC), and macOS/arm64, reporting `gcovr` coverage of `src/`.

**Design principles:**
- No DOM, no rendering, no windowing: JS runtime and platform APIs only.
- Each API is independently installable (`installAll()` or selective installers).
- JS polyfills (`src/api/js/`) compile ahead of time with `bronze` (`bronze_compile_js`) into native object files.
- JS polyfills handle high-level protocol logic; native C++ handles performance-critical operations.
- Standalone Windows builds use the static CRT (runs in Windows Sandbox without `vcruntime` DLLs).
