// What process and tty need of the system beyond process.cpp: the standard
// streams as streams (written as given, read on a thread of their own), the
// terminal behind them, and the numbers memoryUsage and its kind report.
// Installed when node_process.js or node_tty.js is first run.

#include "api/api.h"
#include "api/arg_reader.h"
#include "api/node_natives.h"
#include "api/object_builder.h"

#include <atomic>
#include <chrono>
#include <cstdio>
#include <cstdlib>
#include <cstring>
#include <deque>
#include <memory>
#include <mutex>
#include <string>
#include <thread>
#include <vector>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#include <psapi.h>
#include <tlhelp32.h>
#else
#include <cerrno>
#include <sys/ioctl.h>
#include <sys/resource.h>
#include <sys/stat.h>
#include <termios.h>
#include <unistd.h>
#ifdef __APPLE__
#include <mach/mach.h>
#endif
#endif

namespace brokit::api {

namespace {

#ifdef _WIN32

HANDLE stdHandle(int fd) {
    HANDLE h = GetStdHandle(fd == 0 ? STD_INPUT_HANDLE : fd == 1 ? STD_OUTPUT_HANDLE : STD_ERROR_HANDLE);
    return h == INVALID_HANDLE_VALUE ? nullptr : h;
}

bool isTerminal(int fd) {
    DWORD mode = 0;
    HANDLE h = stdHandle(fd);
    return h && GetConsoleMode(h, &mode) != 0;
}

bool isOpen(int fd) {
    HANDLE h = stdHandle(fd);
    return h && GetFileType(h) != FILE_TYPE_UNKNOWN;
}

bool writeAll(int fd, const std::string& bytes) {
    HANDLE h = stdHandle(fd);
    if (!h) return false;
    // What C's streams hold comes first.
    std::fflush(fd == 2 ? stderr : stdout);
    if (isTerminal(fd)) {
        int n = MultiByteToWideChar(CP_UTF8, 0, bytes.data(), static_cast<int>(bytes.size()), nullptr, 0);
        std::wstring wide(static_cast<size_t>(n > 0 ? n : 0), L'\0');
        if (n > 0) MultiByteToWideChar(CP_UTF8, 0, bytes.data(), static_cast<int>(bytes.size()), wide.data(), n);
        for (size_t at = 0; at < wide.size();) {
            DWORD wrote = 0;
            const DWORD part = static_cast<DWORD>(wide.size() - at > 8192 ? 8192 : wide.size() - at);
            if (!WriteConsoleW(h, wide.data() + at, part, &wrote, nullptr) || wrote == 0) return false;
            at += wrote;
        }
        return true;
    }
    for (size_t at = 0; at < bytes.size();) {
        DWORD wrote = 0;
        const DWORD part = static_cast<DWORD>(bytes.size() - at > (1u << 20) ? (1u << 20) : bytes.size() - at);
        if (!WriteFile(h, bytes.data() + at, part, &wrote, nullptr) || wrote == 0) return false;
        at += wrote;
    }
    return true;
}

// One read of stdin, as UTF-8 where it is a console. False at its end.
bool readSome(std::string& out) {
    HANDLE h = stdHandle(0);
    out.clear();
    if (!h) return false;
    if (isTerminal(0)) {
        static wchar_t half = 0;   // (a surrogate pair may come in two reads)
        wchar_t wide[4097];
        DWORD got = 0;
        size_t have = 0;
        if (half) { wide[have++] = half; half = 0; }
        if (!ReadConsoleW(h, wide + have, 4096, &got, nullptr)) return false;
        have += got;
        if (got == 0) return true;   // Ctrl+C ended the read, not the input
        if (wide[0] == 0x1A) return false;   // Ctrl+Z
        if (have > 0 && wide[have - 1] >= 0xD800 && wide[have - 1] <= 0xDBFF) half = wide[--have];
        const int n = WideCharToMultiByte(CP_UTF8, 0, wide, static_cast<int>(have), nullptr, 0, nullptr, nullptr);
        out.resize(static_cast<size_t>(n > 0 ? n : 0));
        if (n > 0) WideCharToMultiByte(CP_UTF8, 0, wide, static_cast<int>(have), out.data(), n, nullptr, nullptr);
        return true;
    }
    char buf[65536];
    DWORD got = 0;
    if (!ReadFile(h, buf, sizeof(buf), &got, nullptr) || got == 0) return false;
    out.assign(buf, got);
    return true;
}

DWORD g_cookedMode = 0;
bool g_raw = false;
void cooked() {
    if (g_raw && stdHandle(0)) SetConsoleMode(stdHandle(0), g_cookedMode);
    g_raw = false;
}
bool setRaw(bool raw) {
    HANDLE h = stdHandle(0);
    if (!isTerminal(0)) return false;
    if (!raw) { cooked(); return true; }
    if (g_raw) return true;
    if (!GetConsoleMode(h, &g_cookedMode)) return false;
    static const int registered = std::atexit(cooked);
    (void)registered;
    const DWORD mode = (g_cookedMode & ~DWORD(ENABLE_LINE_INPUT | ENABLE_ECHO_INPUT | ENABLE_PROCESSED_INPUT)) |
                       ENABLE_VIRTUAL_TERMINAL_INPUT;
    g_raw = SetConsoleMode(h, mode) != 0;
    return g_raw;
}

bool windowSize(int fd, int& columns, int& rows) {
    CONSOLE_SCREEN_BUFFER_INFO info{};
    HANDLE h = stdHandle(fd);
    if (!h || !GetConsoleScreenBufferInfo(h, &info)) return false;
    columns = info.srWindow.Right - info.srWindow.Left + 1;
    rows = info.srWindow.Bottom - info.srWindow.Top + 1;
    return true;
}

double residentBytes() {
    PROCESS_MEMORY_COUNTERS counters{};
    return GetProcessMemoryInfo(GetCurrentProcess(), &counters, sizeof(counters)) ? double(counters.WorkingSetSize) : 0;
}

double peakBytes() {
    PROCESS_MEMORY_COUNTERS counters{};
    return GetProcessMemoryInfo(GetCurrentProcess(), &counters, sizeof(counters)) ? double(counters.PeakWorkingSetSize) : 0;
}

void cpuMicros(double& user, double& system) {
    FILETIME made, ended, kernel, own;
    user = system = 0;
    if (!GetProcessTimes(GetCurrentProcess(), &made, &ended, &kernel, &own)) return;
    auto micros = [](const FILETIME& t) { return double((uint64_t(t.dwHighDateTime) << 32) | t.dwLowDateTime) / 10.0; };
    user = micros(own);
    system = micros(kernel);
}

int parentPid() {
    const DWORD self = GetCurrentProcessId();
    DWORD parent = 0;
    HANDLE all = CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0);
    if (all == INVALID_HANDLE_VALUE) return 0;
    PROCESSENTRY32W entry{};
    entry.dwSize = sizeof(entry);
    for (BOOL more = Process32FirstW(all, &entry); more; more = Process32NextW(all, &entry)) {
        if (entry.th32ProcessID == self) { parent = entry.th32ParentProcessID; break; }
    }
    CloseHandle(all);
    return static_cast<int>(parent);
}

bool changeDirectory(const std::string& path) {
    const int n = MultiByteToWideChar(CP_UTF8, 0, path.c_str(), -1, nullptr, 0);
    std::wstring wide(static_cast<size_t>(n > 0 ? n : 1), L'\0');
    if (n > 0) MultiByteToWideChar(CP_UTF8, 0, path.c_str(), -1, wide.data(), n);
    return SetCurrentDirectoryW(wide.c_str()) != 0;
}

int fileMask(int) { return 0; }   // Windows has no such thing

#else

bool isTerminal(int fd) { return ::isatty(fd) != 0; }

bool isOpen(int fd) {
    struct stat st{};
    return ::fstat(fd, &st) == 0;
}

bool writeAll(int fd, const std::string& bytes) {
    std::fflush(fd == 2 ? stderr : stdout);
    for (size_t at = 0; at < bytes.size();) {
        const ssize_t n = ::write(fd, bytes.data() + at, bytes.size() - at);
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) { ::usleep(1000); continue; }
        if (n <= 0) return false;
        at += static_cast<size_t>(n);
    }
    return true;
}

bool readSome(std::string& out) {
    char buf[65536];
    out.clear();
    for (;;) {
        const ssize_t n = ::read(0, buf, sizeof(buf));
        if (n < 0 && errno == EINTR) continue;
        if (n < 0 && (errno == EAGAIN || errno == EWOULDBLOCK)) { ::usleep(5000); continue; }
        if (n <= 0) return false;
        out.assign(buf, static_cast<size_t>(n));
        return true;
    }
}

termios g_cookedMode{};
bool g_raw = false;
void cooked() {
    if (g_raw) ::tcsetattr(0, TCSADRAIN, &g_cookedMode);
    g_raw = false;
}
bool setRaw(bool raw) {
    if (!isTerminal(0)) return false;
    if (!raw) { cooked(); return true; }
    if (g_raw) return true;
    if (::tcgetattr(0, &g_cookedMode) != 0) return false;
    static const int registered = std::atexit(cooked);
    (void)registered;
    termios mode = g_cookedMode;
    // (Output stays as it is: '\n' still begins a line.)
    mode.c_iflag &= ~tcflag_t(BRKINT | ICRNL | INPCK | ISTRIP | IXON);
    mode.c_cflag |= CS8;
    mode.c_lflag &= ~tcflag_t(ECHO | ICANON | IEXTEN | ISIG);
    mode.c_cc[VMIN] = 1;
    mode.c_cc[VTIME] = 0;
    g_raw = ::tcsetattr(0, TCSADRAIN, &mode) == 0;
    return g_raw;
}

bool windowSize(int fd, int& columns, int& rows) {
    winsize size{};
    if (::ioctl(fd, TIOCGWINSZ, &size) != 0 || size.ws_col == 0) return false;
    columns = size.ws_col;
    rows = size.ws_row;
    return true;
}

double peakBytes() {
    rusage usage{};
    if (::getrusage(RUSAGE_SELF, &usage) != 0) return 0;
#ifdef __APPLE__
    return double(usage.ru_maxrss);
#else
    return double(usage.ru_maxrss) * 1024.0;
#endif
}

double residentBytes() {
#ifdef __APPLE__
    mach_task_basic_info info{};
    mach_msg_type_number_t count = MACH_TASK_BASIC_INFO_COUNT;
    if (task_info(mach_task_self(), MACH_TASK_BASIC_INFO, reinterpret_cast<task_info_t>(&info), &count) != KERN_SUCCESS) return 0;
    return double(info.resident_size);
#else
    long pages = 0, resident = 0;
    if (FILE* f = std::fopen("/proc/self/statm", "r")) {
        if (std::fscanf(f, "%ld %ld", &pages, &resident) != 2) resident = 0;
        std::fclose(f);
    }
    return double(resident) * double(::sysconf(_SC_PAGESIZE));
#endif
}

void cpuMicros(double& user, double& system) {
    rusage usage{};
    ::getrusage(RUSAGE_SELF, &usage);
    user = double(usage.ru_utime.tv_sec) * 1e6 + double(usage.ru_utime.tv_usec);
    system = double(usage.ru_stime.tv_sec) * 1e6 + double(usage.ru_stime.tv_usec);
}

int parentPid() { return static_cast<int>(::getppid()); }

bool changeDirectory(const std::string& path) { return ::chdir(path.c_str()) == 0; }

int fileMask(int mask) {
    const mode_t was = ::umask(mask < 0 ? 0 : static_cast<mode_t>(mask));
    if (mask < 0) ::umask(was);
    return static_cast<int>(was);
}

#endif

// Stdin, read on a thread that waits for it: there is one stdin, so there is
// one of these a process, started by the first thread to ask. It is never
// joined (nothing ends a read of a terminal), so what it touches is kept.
struct Input {
    std::mutex mutex;
    std::deque<std::string> chunks;
    size_t bytes = 0;
    bool started = false;
    bool ended = false;
    std::atomic<bool> wanted{false};   // the program is reading: it is not idle
};
Input& input() {
    static Input* in = new Input;
    return *in;
}

void startInput() {
    Input& in = input();
    {
        std::lock_guard lock(in.mutex);
        if (in.started) return;
        in.started = true;
    }
    std::thread([&in] {
        std::string chunk;
        for (;;) {
            // Not far ahead of the program: a file of gigabytes stays there.
            for (;;) {
                {
                    std::lock_guard lock(in.mutex);
                    if (in.bytes < (size_t{1} << 20)) break;
                }
                std::this_thread::sleep_for(std::chrono::milliseconds(2));
            }
            const bool more = readSome(chunk);
            {
                std::lock_guard lock(in.mutex);
                if (!more) in.ended = true;
                else if (!chunk.empty()) {
                    in.bytes += chunk.size();
                    in.chunks.push_back(std::move(chunk));
                }
            }
            wakeNetWait();
            if (!more) return;
        }
    }).detach();
}

Value bytesValue(const std::string& s) {
    const Value out = ev::createTypedArray(ev::elements::Uint8, static_cast<uint32_t>(s.size()));
    ev::fillTypedArray(out, std::span<const uint8_t>(reinterpret_cast<const uint8_t*>(s.data()), s.size()));
    return out;
}

// __brokit_stdin_read() -> a Uint8Array, null for nothing yet, false at the end
Value js_stdinRead(Value, std::span<const Value>) {
    startInput();
    Input& in = input();
    std::string chunk;
    {
        std::lock_guard lock(in.mutex);
        if (in.chunks.empty()) return in.ended ? ev::fromBool(false) : ev::null();
        chunk = std::move(in.chunks.front());
        in.chunks.pop_front();
        in.bytes -= chunk.size();
    }
    return bytesValue(chunk);
}

// __brokit_stdin_read_all(): everything up to the end, waited for
Value js_stdinReadAll(Value, std::span<const Value>) {
    startInput();
    Input& in = input();
    std::string all;
    for (;;) {
        {
            std::lock_guard lock(in.mutex);
            for (std::string& chunk : in.chunks) all += chunk;
            in.chunks.clear();
            in.bytes = 0;
            if (in.ended) break;
        }
        std::this_thread::sleep_for(std::chrono::milliseconds(1));
    }
    return bytesValue(all);
}

Value js_stdinWanted(Value, std::span<const Value> a) {
    input().wanted = boolAt(a, 0);
    return ev::undefined();
}

// __brokit_stdio_write(fd, bytes or text) -> whether it went
Value js_stdioWrite(Value, std::span<const Value> a) {
    const int fd = i32At(a, 0) == 2 ? 2 : 1;
    const uint8_t* data = nullptr;
    size_t len = 0;
    std::string bytes;
    if (bufferBytes(argAt(a, 1), &data, &len)) bytes.assign(reinterpret_cast<const char*>(data), len);
    else bytes = strAt(a, 1);
    return ev::fromBool(writeAll(fd, bytes));
}

Value js_stdioInfo(Value, std::span<const Value> a) {
    const int fd = i32At(a, 0);
    if (fd < 0 || fd > 2) return ev::null();
    int columns = 0, rows = 0;
    const bool sized = isTerminal(fd) && windowSize(fd == 0 ? 1 : fd, columns, rows);
    ObjectBuilder out;
    out.set("open", ev::fromBool(isOpen(fd)));
    out.set("tty", ev::fromBool(isTerminal(fd)));
    out.set("columns", ev::fromDouble(sized ? columns : 80));
    out.set("rows", ev::fromDouble(sized ? rows : 24));
    return out.get();
}

Value js_rawMode(Value, std::span<const Value> a) { return ev::fromBool(setRaw(boolAt(a, 0))); }

Value js_usage(Value, std::span<const Value>) {
    double user = 0, system = 0;
    cpuMicros(user, system);
    const ev::RuntimeTelemetry heap = ev::getRuntimeTelemetry();
    ObjectBuilder out;
    out.set("heapUsed", ev::fromDouble(double(heap.heapUsedBytes)));
    out.set("heapTotal", ev::fromDouble(double(heap.heapCommittedBytes)));
    out.set("rss", ev::fromDouble(residentBytes()));
    out.set("peak", ev::fromDouble(peakBytes()));
    out.set("user", ev::fromDouble(user));
    out.set("system", ev::fromDouble(system));
    return out.get();
}

Value js_ppid(Value, std::span<const Value>) { return ev::fromDouble(parentPid()); }

Value js_umask(Value, std::span<const Value> a) {
    return ev::fromDouble(fileMask(hasArg(a, 0) ? i32At(a, 0) & 0777 : -1));
}

Value js_chdir(Value, std::span<const Value> a) {
    const std::string to = strAt(a, 0);
    return ev::fromBool(changeDirectory(to));
}

#ifndef _WIN32
Value js_ids(Value, std::span<const Value>) {
    const double ids[4] = {double(::getuid()), double(::geteuid()), double(::getgid()), double(::getegid())};
    return hostArrayOf(4, [&ids](size_t i) { return ev::fromDouble(ids[i]); });
}
#endif

} // namespace

bool stdinHasPending() { return input().wanted; }

void installNodeProcessNatives() {
    ev::registerFunction("__brokit_stdin_read", js_stdinRead, 0);
    ev::registerFunction("__brokit_stdin_read_all", js_stdinReadAll, 0);
    ev::registerFunction("__brokit_stdin_wanted", js_stdinWanted, 1);
    ev::registerFunction("__brokit_stdio_write", js_stdioWrite, 2);
    ev::registerFunction("__brokit_stdio_info", js_stdioInfo, 1);
    ev::registerFunction("__brokit_stdin_raw", js_rawMode, 1);
    ev::registerFunction("__brokit_process_usage", js_usage, 0);
    ev::registerFunction("__brokit_process_ppid", js_ppid, 0);
    ev::registerFunction("__brokit_process_umask", js_umask, 1);
    ev::registerFunction("__brokit_process_chdir", js_chdir, 1);
#ifndef _WIN32
    ev::registerFunction("__brokit_process_ids", js_ids, 0);
#endif
}

} // namespace brokit::api
