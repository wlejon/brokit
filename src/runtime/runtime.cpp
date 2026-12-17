#include "runtime/runtime.h"

#include "cli/driver.h"
#include "embed/embed.h"
#include "api/api.h"

#include <optional>

#include <chrono>
#include <cstdarg>
#include <cstdio>
#include <cstring>
#include <filesystem>
#include <fstream>
#include <sstream>
#include <atomic>

#ifdef _WIN32
#include <windows.h>
#else
#include <cstdlib>
#include <dlfcn.h>
#include <errno.h>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace fs = std::filesystem;

namespace brokit {

namespace {

constexpr const char* kFingerprintSymbol = "bronze_object_abi_fingerprint";
constexpr const char* kEntrySymbol = "bronze_main";

using ModuleHandle = void*;

ModuleHandle openModule(const std::string& path, std::string& error) {
#ifdef _WIN32
    std::error_code ec;
    const fs::path abs = fs::absolute(path, ec);
    const std::wstring wide = (ec ? fs::path(path) : abs).wstring();
    HMODULE h = ::LoadLibraryExW(wide.c_str(), nullptr, LOAD_WITH_ALTERED_SEARCH_PATH);
    if (!h) {
        char buf[256];
        std::snprintf(buf, sizeof(buf), "Windows error %lu",
                      static_cast<unsigned long>(::GetLastError()));
        error = buf;
        return nullptr;
    }
    return reinterpret_cast<ModuleHandle>(h);
#else
    void* h = ::dlopen(path.c_str(), RTLD_NOW | RTLD_LOCAL);
    if (!h) {
        const char* msg = ::dlerror();
        error = msg ? msg : "dlopen failed";
        return nullptr;
    }
    return h;
#endif
}

void closeModule(ModuleHandle handle) {
    if (!handle) return;
#ifdef _WIN32
    ::FreeLibrary(reinterpret_cast<HMODULE>(handle));
#else
    ::dlclose(handle);
#endif
}

void* moduleSymbol(ModuleHandle handle, const char* name) {
#ifdef _WIN32
    return reinterpret_cast<void*>(
        ::GetProcAddress(reinterpret_cast<HMODULE>(handle), name));
#else
    return ::dlsym(handle, name);
#endif
}

static std::atomic<uint64_t> g_evalCounter{1};
static std::atomic<bool> g_scratchSwept{false};

// Scratch names carry the process id as well as the counter: every process
// counts from one, and the scratch directory is shared, so two bro processes
// running side by side used to write the same eval_1.js and then fail to
// overwrite eval_1_2.dll while the other still had it mapped.
std::string scratchTag(uint64_t id)
{
#ifdef _WIN32
    const unsigned long pid = ::GetCurrentProcessId();
#else
    const unsigned long pid = static_cast<unsigned long>(::getpid());
#endif
    return std::to_string(pid) + "_" + std::to_string(id);
}

// A compiled image stays mapped for the life of the process (see the note on
// closeModule), so on Windows the temporary .dll behind it cannot be deleted
// while this process runs. Instead each process sweeps what earlier ones left
// behind: anything in the scratch directory older than an hour is either an
// orphan or still mapped by a long-running sibling, and a mapped file simply
// refuses the remove. Files younger than that may belong to a sibling that is
// between writing its image and loading it, so they are left alone.
#ifndef _WIN32
fs::path privateScratchDir()
{
    static fs::path dir = []() -> fs::path {
        std::error_code ec;
        fs::path base = fs::temp_directory_path(ec);
        if (ec || base.empty()) base = "/tmp";
        std::string tmpl = (base / "brokit_build_XXXXXX").string();
        std::vector<char> buf(tmpl.begin(), tmpl.end());
        buf.push_back('\0');
        char* created = ::mkdtemp(buf.data());
        if (!created) return base / "brokit_build";
        ::chmod(created, 0700);
        // The directory is this process's alone, and every image in it is
        // unlinked as soon as it is mapped: it goes at exit, where each
        // process left one behind in the temp dir before.
        // Its own copy, never destroyed: the function runs after this
        // static's destructor (registered before the static finished).
        static const fs::path* atExitDir = new fs::path(created);
        std::atexit([] {
            std::error_code rmEc;
            fs::remove_all(*atExitDir, rmEc);
        });
        return fs::path(created);
    }();
    return dir;
}
#endif

void sweepStaleScratch()
{
    if (g_scratchSwept.exchange(true, std::memory_order_acq_rel)) return;
#ifdef _WIN32
    std::error_code ec;
    const fs::path scratchDir = fs::temp_directory_path(ec) / "brokit_build";
    if (ec || !fs::is_directory(scratchDir, ec)) return;
    const auto cutoff = fs::file_time_type::clock::now() - std::chrono::hours(1);
    for (const auto& entry : fs::directory_iterator(scratchDir, ec)) {
        if (ec) break;
        if (!entry.is_regular_file(ec)) continue;
        const auto stamp = entry.last_write_time(ec);
        if (ec || stamp > cutoff) continue;
        fs::remove(entry.path(), ec);
    }
#endif
}

} // namespace

Runtime::Runtime()
{
    sweepStaleScratch();

    // Try to find default brokit.globals
    for (const auto& candidate : {
        fs::current_path() / "src/api/brokit.globals",
        fs::current_path() / "brokit.globals",
        fs::current_path().parent_path() / "brokit/src/api/brokit.globals",
        fs::path(__FILE__).parent_path().parent_path() / "api/brokit.globals"
    }) {
        if (fs::exists(candidate)) {
            globalsPath_ = candidate.string();
            break;
        }
    }
}

// A Runtime is a compile-and-load handle, not the owner of what it loaded:
// require() builds one per module, evaluates the module through it and lets
// it go, while every function the module defined lives on in the JS heap
// pointing straight into the image. bronze's embed contract (embed.h, "THE
// HOST MUST NEVER FreeLibrary/dlclose THE IMAGE") exists for exactly that
// reason, and a destructor that unmapped the images turned the first call
// into any required module into a jump to unmapped memory.
Runtime::~Runtime() = default;

bool Runtime::loadModule(const std::string& modulePath)
{
    std::string error;
    ModuleHandle handle = openModule(modulePath, error);
    if (!handle) {
        log(LogLevel::Error, "Could not load module %s: %s", modulePath.c_str(), error.c_str());
        return false;
    }

    // A scratch image is unlinked as soon as it is mapped where the platform
    // allows it; Windows keeps the file pinned while mapped, and a later
    // process sweeps it (sweepStaleScratch).
#ifndef _WIN32
    {
        fs::path p(modulePath);
        std::error_code ec;
        fs::path scratchDir = privateScratchDir();
        if (fs::equivalent(p.parent_path(), scratchDir, ec)) fs::remove(p, ec);
    }
#endif

    // The three failure exits below unmap the image again: nothing has run
    // from it yet, so nothing can be left pointing into it. Once runEntry has
    // been called the image is permanent.
    const auto* moduleAbi = static_cast<const uint32_t*>(moduleSymbol(handle, kFingerprintSymbol));
    if (!moduleAbi) {
        log(LogLevel::Error, "%s exports no %s (not a bronze module)", modulePath.c_str(), kFingerprintSymbol);
        closeModule(handle);
        return false;
    }

    const uint32_t kRuntimeAbi = bronze::embed::abiFingerprint();
    if (*moduleAbi != kRuntimeAbi) {
        log(LogLevel::Error, "%s compiled against bronze ABI %08x, but runtime speaks %08x",
            modulePath.c_str(), *moduleAbi, kRuntimeAbi);
        closeModule(handle);
        return false;
    }

    auto entry = reinterpret_cast<void (*)()>(moduleSymbol(handle, kEntrySymbol));
    if (!entry) {
        log(LogLevel::Error, "%s carries bronze ABI stamp but exports no %s", modulePath.c_str(), kEntrySymbol);
        closeModule(handle);
        return false;
    }

    bronze::embed::runEntry(entry);
    return true;
}

bool Runtime::loadFile(const std::string& path)
{
    fs::path p(path);
    if (!fs::exists(p)) {
        log(LogLevel::Error, "loadFile: file not found: %s", path.c_str());
        return false;
    }

    std::string ext = p.extension().string();
    if (ext == ".so" || ext == ".dll" || ext == ".dylib") {
        return loadModule(path);
    }

    // Compile .js to a loadable shared library module
#ifdef _WIN32
    fs::path scratchDir = fs::temp_directory_path() / "brokit_build";
    fs::create_directories(scratchDir);
#else
    fs::path scratchDir = privateScratchDir();
#endif

    std::error_code ec;
    fs::path absPath = fs::absolute(p, ec);
    fs::path absScratch = fs::absolute(scratchDir, ec);

    std::optional<api::RequireDirGuard> guard;
    if (absPath.parent_path() != absScratch) {
        guard.emplace(absPath.parent_path());
    }

    const std::string tag = scratchTag(g_evalCounter.fetch_add(1, std::memory_order_relaxed));
#ifdef _WIN32
    fs::path outSo = scratchDir / (p.stem().string() + "_" + tag + ".dll");
#elif defined(__APPLE__)
    fs::path outSo = scratchDir / (p.stem().string() + "_" + tag + ".dylib");
#else
    fs::path outSo = scratchDir / (p.stem().string() + "_" + tag + ".so");
#endif

    std::string err;
    int status = bronze::cli::runBuild(
        path,
        outSo.string(),
        &err,
        /*timings=*/false,
        /*emitObj=*/false,
        /*hostGlobalsPath=*/globalsPath_,
        /*moduleRoots=*/{},
        /*entrySymbol=*/{},
        /*emitShared=*/true
    );

    if (status != 0) {
        log(LogLevel::Error, "Compilation failed for %s:\n%s", path.c_str(), err.c_str());
        return false;
    }

    return loadModule(outSo.string());
}

bool Runtime::eval(const std::string& code, const std::string& filename)
{
#ifdef _WIN32
    fs::path scratchDir = fs::temp_directory_path() / "brokit_build";
    fs::create_directories(scratchDir);
#else
    fs::path scratchDir = privateScratchDir();
#endif

    fs::path tempJs = scratchDir /
        ("eval_" + scratchTag(g_evalCounter.fetch_add(1, std::memory_order_relaxed)) + ".js");

#ifdef _WIN32
    std::ofstream out(tempJs, std::ios::out | std::ios::binary);
    if (!out) {
        log(LogLevel::Error, "eval: failed to create temporary script file: %s", tempJs.string().c_str());
        return false;
    }
    out << code;
    out.close();
#else
    int fd = ::open(tempJs.c_str(), O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0600);
    if (fd < 0) {
        log(LogLevel::Error, "eval: failed to create temporary script file: %s", tempJs.string().c_str());
        return false;
    }
    size_t written = 0;
    while (written < code.size()) {
        ssize_t n = ::write(fd, code.data() + written, code.size() - written);
        if (n < 0 && errno == EINTR) continue;
        if (n <= 0) {
            ::close(fd);
            ::unlink(tempJs.c_str());
            log(LogLevel::Error, "eval: failed to write temporary script file: %s", tempJs.string().c_str());
            return false;
        }
        written += static_cast<size_t>(n);
    }
    ::close(fd);
#endif

    bool ok = loadFile(tempJs.string());

    std::error_code ec;
    fs::remove(tempJs, ec);

    return ok;
}

bool Runtime::evalModule(const std::string& code, const std::string& filename)
{
    return eval(code, filename);
}

void Runtime::executePendingJobs()
{
    bronze::embed::drainMicrotasks();
}

void Runtime::collectGarbage()
{
    bronze::embed::collectGarbage();
}

void Runtime::setLogCallback(LogCallback cb)
{
    logCallback_ = std::move(cb);
}

void Runtime::log(LogLevel level, const char* fmt, ...)
{
    // Sized to the message: console.log of a large JSON blob must not be cut
    // off at a fixed buffer.
    char stackBuf[2048];
    std::string heapBuf;
    const char* buf = stackBuf;
    va_list args;
    va_start(args, fmt);
    va_list args2;
    va_copy(args2, args);
    int n = vsnprintf(stackBuf, sizeof(stackBuf), fmt, args);
    va_end(args);
    if (n >= static_cast<int>(sizeof(stackBuf))) {
        heapBuf.resize(static_cast<size_t>(n) + 1);
        vsnprintf(heapBuf.data(), heapBuf.size(), fmt, args2);
        heapBuf.resize(static_cast<size_t>(n));
        buf = heapBuf.c_str();
    }
    va_end(args2);

    if (logCallback_) {
        logCallback_(level, buf);
    } else {
        FILE* out = (level == LogLevel::Error || level == LogLevel::Warn) ? stderr : stdout;
        const char* prefix = "";
        switch (level) {
            case LogLevel::Debug: prefix = "[DEBUG] "; break;
            case LogLevel::Info:  prefix = "[INFO]  "; break;
            case LogLevel::Warn:  prefix = "[WARN]  "; break;
            case LogLevel::Error: prefix = "[ERROR] "; break;
        }
        fprintf(out, "%s%s\n", prefix, buf);
    }
}

} // namespace brokit
