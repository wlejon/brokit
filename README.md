# brokit

[![CI](https://github.com/wlejon/brokit/actions/workflows/ci.yml/badge.svg)](https://github.com/wlejon/brokit/actions/workflows/ci.yml)
[![CodeQL](https://github.com/wlejon/brokit/actions/workflows/codeql.yml/badge.svg)](https://github.com/wlejon/brokit/actions/workflows/codeql.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)

A standalone C++20 JavaScript runtime library built on [bronze](https://github.com/wlejon/bronze) and [brass](https://github.com/wlejon/brass). Provides WinterCG-aligned web APIs and Node.js-style system APIs without owning a DOM or rendering engine.

`brokit` is part of the [bro ecosystem](https://github.com/wlejon/bro/blob/main/docs/ecosystem.md): [bro](https://github.com/wlejon/bro) links it in every build profile, and it builds on [broimage](https://github.com/wlejon/broimage) (and [bromath](https://github.com/wlejon/bromath)) for `bro.image`.

**Platforms:** Windows (MSVC), Linux (GCC/Clang), and macOS (arm64) on x86-64 and AArch64. Statically linked `libcurl` (fetched via CMake) uses Windows Schannel on Windows and OpenSSL on Linux and macOS (with Apple SecTrust on macOS; optional mbedTLS via `BROKIT_USE_MBEDTLS` when vendored at `third_party/mbedtls`), so `https://`, `wss://`, `http://`, `ws://`, `file:`, `data:`, and `blob:` work across all supported platforms.

## Quick Start

Add `brokit` via CMake:

```cmake
add_subdirectory(path/to/brokit)
target_link_libraries(my_target PUBLIC brokit)
```

Then install all APIs (or pick individual installers):

```cpp
#include "runtime/runtime.h"
#include "api/api.h"

brokit::Runtime rt;
brokit::api::installAll();  // or installConsole(), installFetch(), installFS(), ...
rt.eval("fetch('https://example.com').then(r => r.text()).then(console.log)", "<main>");
rt.executePendingJobs();
```

## Highlights

- **Web Platform**: `fetch`, `ReadableStream`/`WritableStream`/`TransformStream`, `WebSocket`, `EventSource`, `crypto.subtle` (AES, HMAC, RSA, ECDSA/ECDH, Ed25519/X25519, PBKDF2/HKDF), `TextEncoder`/`TextDecoder` (UTF-8, UTF-16LE/BE, Windows-1252/Latin-1), `URL`/`URLSearchParams`, `IndexedDB` (SQLite, with indexes/cursors/key ranges), `localStorage`/`sessionStorage`, `CompressionStream`, `EventTarget`, `MessageChannel`, `structuredClone`, `Blob`/`File`/`FileReader`, `FormData`, `XMLHttpRequest`.
- **System (Node.js-style)**: `fs` (sync/async, fd & `FileHandle`), native `fs.watch` (`ReadDirectoryChangesW`/`inotify`/`FSEvents`), `child_process` (sync + async `spawn`), `http` (`node:http` over vendored `llhttp`), `http-serve` (static files, ranges, compression, server-sent events), `zlib` (gzip, zlib, DEFLATE, Brotli and Zstandard, and xz, bzip2 and lz4), `archive` (tar, 7z, rar 5), `sqlite` (`node:sqlite`), `crypto` (`node:crypto` incremental hashing/HMAC), `download` (resumable native HTTP/HTTPS file downloads with SHA-256 verification), `net`/`dgram`, `WebSocketServer`, `path`, `os`, `process`, `events`/`util`/`Buffer`, and `require` (`node:` prefix plus `.js`/`.ts`/`.json` files).
- **Procedural images (`bro.image`)**: typed-array image kernels (`reduce`, `map`, `combine`, `lookup`, `stencil`, `resample`, `gradient`, `alloc`) backed by `broimage` (gated by `BROKIT_ENABLE_IMAGE`, default `ON`).
- **AOT-compiled & modular**: every API is independently installable; JS polyfills (`src/api/js/`) compile ahead of time into native object files via `bronze_compile_js`. Standalone Windows builds use the static CRT.

## Building & Testing

Requires CMake 3.24+, a C++20 compiler, and OpenSSL on Linux/macOS (Homebrew OpenSSL is auto-detected on macOS). Dependencies resolve from existing targets, sibling checkouts (`../bronze`, `../broimage`, `../bromath`), or are fetched at configure time (`-DFETCHCONTENT_SOURCE_DIR_<NAME>=<path>` overrides any path).

```bash
git clone https://github.com/wlejon/brokit.git
cmake -S brokit -B brokit/build
cmake --build brokit/build --config Release    # or Debug
```

Run tests (each JS test runs normally and under GC stress; pass `-LE gcstress` to skip stress runs):

```bash
ctest --test-dir brokit/build -C Release --output-on-failure
./brokit/build/tests/Release/brokit_test.exe brokit/tests/js/test_url.js   # single file (Windows)
```

## Repository Layout

| Path | Contents |
|---|---|
| `src/runtime/` | `Runtime`: Bronze module compiler, `dlopen` loader, microtask pump |
| `src/api/` | Modular C++ API installers (`HostClass` / `HostProxy` / `ObjectBuilder`) |
| `src/compress/` | `brokit_compress`: streaming Brotli, Zstandard, DEFLATE, xz, bzip2 and lz4 codecs and readers of tar, 7z and rar 5, usable without the rest |
| `src/api/js/` | JS polyfills compiled AOT with Bronze (`bronze_compile_js`) |
| `tests/` & `tests/js/` | C++ harness (`brokit_test`) and per-API JavaScript test files |
| `third_party/` | Vendored SQLite, miniz, and llhttp (libcurl, broimage, bromath, bronze resolved via CMake) |

## Documentation

| Document | Contents |
|---|---|
| [API Reference](docs/apis.md) | Complete Web, `bro.image`, and Node.js API tables, dependencies, testing, and design notes |

## License

[MIT](LICENSE)
