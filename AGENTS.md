# AGENTS.md: brokit

## Role & Boundaries

`brokit` is a standalone C++20 library providing a JavaScript runtime with WinterCG web-standard APIs and Node.js-style system APIs over `bronze` and `brass`. It is linked into `bro` in every build profile.

- **No DOM, rendering, or windowing**: DOM-touching APIs (e.g. `TreeWalker`) operate on JS objects via standard properties; consumers supply any DOM or renderer.
- **Modular installation**: every API has an independent installer (`installConsole()`, `installFetch()`, `installFS()`, …) aggregated by `brokit::api::installAll()`.
- **Namespaces**: `brokit` (`Runtime`) and `brokit::api` (installers, `HostClass`, `HostProxy`, `ObjectBuilder`, access policy helpers).

## Build & Test

Requires CMake 3.24+ and a C++20 compiler. OpenSSL is required on Linux and macOS (Homebrew OpenSSL is auto-detected on macOS).

```bash
# Linux / macOS (Ninja)
cmake -B build -G Ninja -DCMAKE_BUILD_TYPE=Release
cmake --build build --parallel 4
ctest --test-dir build --output-on-failure

# Windows (MSVC)
cmake -B build
cmake --build build --config Release --parallel 4
ctest --test-dir build -C Release --output-on-failure

# Skip GC-stress twins for a fast local pass
ctest --test-dir build -C Release --output-on-failure -LE gcstress

# Run a single JS test directly (also how live-network test_fetch.js / test_fetch_abort.js run)
./build/tests/brokit_test tests/js/test_url.js
.\build\tests\Release\brokit_test.exe tests/js/test_url.js
```

## CMake Options & Targets

| Option / Target | Default / Type | Purpose |
|---|---|---|
| `BROKIT_ENABLE_IMAGE` | `ON` | Compiles `image.cpp`, links `broimage`/`bromath` (`BROIMAGE_WITH_TENSOR=OFF`), defines `BROKIT_HAS_IMAGE` |
| `BROKIT_BUILD_TESTS` | `PROJECT_IS_TOP_LEVEL` | Builds `brokit_test` and registers CTest suites + `_gcstress` twins |
| `BROKIT_USE_MBEDTLS` | `OFF` | Uses `third_party/mbedtls/` instead of platform TLS for `libcurl` |
| `brokit` | `INTERFACE` | Aggregates `brokit_runtime` + `brokit_api` |
| `brokit_runtime` | Static lib | `Runtime`: Bronze AOT compiler wrapper, module loader, microtask pump |
| `brokit_api` | Static lib | C++ native bindings + AOT JS polyfills compiled via `bronze_compile_js` |
| `brokit_test` | Executable | Runs the `test_*.js` of `tests/js/`, `tests/js/pim/` and `tests/node/` (each offline one registered twice in CTest) |

## Repository Layout

```
src/runtime/       Runtime class (Bronze AOT compilation, module loading, job pump)
src/api/           C++ API implementations, host binding helpers, access_policy.{h,cpp}, brokit.globals
src/api/js/        JS polyfills compiled AOT into object files via bronze_compile_js
tests/             C++ harness (main.cpp) and the JS test suites: tests/js/, tests/node/ (Node's modules)
third_party/       Vendored sqlite, miniz, llhttp; libcurl fetched via bro_dependency() (pinned commit)
docs/              apis.md (complete Web, bro.image, and Node.js API catalog); node.md (where Node's modules differ from Node)
```

## Load-Bearing Invariants

- **GC safety (`ev::Persistent`)**: never hold raw `bronze::Value` locals across any call that can allocate on the Bronze heap; root them in `ev::Persistent` and copy typed-array bytes before allocating. Every CTest suite runs a `_gcstress` twin (`BRONZE_GC_STRESS=1;BRONZE_GC_POISON=1`) to enforce this.
- **Access policy gate (`src/api/access_policy.h`)**: every native entry point that touches the filesystem, spawns a process, or opens a network socket must consult the access gate on the calling JS thread before performing I/O and register long-lived handles with `holdGatedAccess()`.
- **TLS backends**: `libcurl` builds with Schannel on Windows and OpenSSL on Linux and macOS (plus `USE_APPLE_SECTRUST` on macOS), or mbedTLS when `BROKIT_USE_MBEDTLS` is enabled.
- **Install ordering**: `installRequire()` must run last in `installAll()` after all built-in modules are registered; `installBuffer()` depends on `installEncoding()` and `installBase64()`; `installCryptoHash()` depends on `installBuffer()` and `installSubtleCrypto()`; `installDownload()` depends on `installTimers()`.
- **File size limit**: keep every source file strictly under 1,000 lines; decompose growing modules.
- **Ecosystem workflow**: edit sibling repos (`bronze`, `brass`, `broimage`, `bromath`) in `../<name>`, never under `_deps/<name>-src/`. Sibling dependencies resolve via `cmake/bro_deps.cmake` tracking `main` (third-party `libcurl` stays pinned).
