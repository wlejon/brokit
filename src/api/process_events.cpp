// What a program hears of through process.on(): the system's signals, and, on a
// host with no event of its own for them, promises rejected with nobody to
// catch it. js/node_process_events.js has the other half, and watches a signal
// only while something listens for it, so that an unwatched one does what it
// always did. Also the numbers node_process_more.js asks for.

#include "api/access_policy.h"
#include "api/api.h"
#include "api/arg_reader.h"
#include "api/node_natives.h"
#include "api/object_builder.h"
#include "api/signals.h"

#include <atomic>
#include <chrono>
#include <csignal>
#include <cstdio>
#include <mutex>
#include <string>
#include <utility>
#include <vector>

#ifdef _WIN32
#define WIN32_LEAN_AND_MEAN
#ifndef NOMINMAX
#define NOMINMAX
#endif
#include <windows.h>
#else
#include <cerrno>
#include <sys/resource.h>
#include <sys/time.h>
#ifdef __APPLE__
#include <mach/mach.h>
#endif
#ifdef __GLIBC__
#include <gnu/libc-version.h>
#endif
#endif

namespace brokit::api {

namespace {

constexpr int kMostSignals = 65;

// How often each has come, and how many threads want to hear of it. (Plain
// atomics: a signal handler writes the first.)
std::atomic<uint32_t> g_came[kMostSignals];
std::atomic<int> g_wanted[kMostSignals];
std::mutex g_wantedMu;

#ifdef _WIN32

constexpr int kHangUp = 1, kInterrupt = 2, kBreak = 21, kWindowSize = 28;

BOOL WINAPI onConsole(DWORD type) {
    const int sig = type == CTRL_C_EVENT ? kInterrupt : type == CTRL_BREAK_EVENT ? kBreak
                  : type == CTRL_CLOSE_EVENT ? kHangUp : 0;
    if (sig == 0 || g_wanted[sig].load() == 0) return FALSE;
    g_came[sig].fetch_add(1);
    wakeNetWait();
    // The process ends when this returns; until then the program has the few
    // seconds the system gives it.
    if (sig == kHangUp) Sleep(INFINITE);
    return TRUE;
}

bool canCatch(int sig) { return sig == kHangUp || sig == kInterrupt || sig == kBreak || sig == kWindowSize; }

void startCatching(int) {
    static bool installed = false;
    if (!installed) installed = SetConsoleCtrlHandler(onConsole, TRUE) != 0;
}
void stopCatching(int) {}

// Windows has no signal for it: the size is looked at now and then.
void lookAtWindow() {
    static thread_local std::chrono::steady_clock::time_point next;
    static thread_local int was = -1;
    const auto now = std::chrono::steady_clock::now();
    if (now < next) return;
    next = now + std::chrono::milliseconds(200);
    CONSOLE_SCREEN_BUFFER_INFO info;
    if (!GetConsoleScreenBufferInfo(GetStdHandle(STD_OUTPUT_HANDLE), &info)) return;
    const int size = (info.srWindow.Right - info.srWindow.Left + 1) * 65536 + (info.srWindow.Bottom - info.srWindow.Top + 1);
    if (was != -1 && was != size) g_came[kWindowSize].fetch_add(1);
    was = size;
}

#else

struct sigaction g_before[kMostSignals];

void onSignal(int sig) {
    const int kept = errno;
    if (sig > 0 && sig < kMostSignals) g_came[sig].fetch_add(1);
    wakeNetWait();
    errno = kept;
}

// (A fault's handler cannot return, and the profiler has SIGPROF.)
bool canCatch(int sig) {
    return sig != SIGKILL && sig != SIGSTOP && sig != SIGSEGV && sig != SIGBUS && sig != SIGFPE && sig != SIGILL && sig != SIGPROF;
}

void startCatching(int sig) {
    struct sigaction act = {};
    act.sa_handler = onSignal;
    sigfillset(&act.sa_mask);
    act.sa_flags = SA_RESTART;
    ::sigaction(sig, &act, &g_before[sig]);
}
void stopCatching(int sig) { ::sigaction(sig, &g_before[sig], nullptr); }

#endif

void want(int sig, bool on) {
    std::lock_guard lock(g_wantedMu);
    if (on) {
        if (g_wanted[sig].fetch_add(1) == 0) startCatching(sig);
    } else if (g_wanted[sig].fetch_sub(1) == 1) {
        stopCatching(sig);
    }
}

// What this thread listens for. A thread that ends stops.
struct Listening {
    bool on[kMostSignals] = {};
    uint32_t seen[kMostSignals] = {};
    int count = 0;
    ~Listening() {
        for (int sig = 0; sig < kMostSignals; ++sig)
            if (on[sig]) want(sig, false);
    }
};
Listening& listening() {
    thread_local Listening l;
    return l;
}

// __brokit_signal_watch(number, on) -> whether it is heard now
Value js_signalWatch(Value, std::span<const Value> a) {
    const int sig = i32At(a, 0);
    const bool on = boolAt(a, 1);
    if (sig <= 0 || sig >= kMostSignals || !canCatch(sig)) return ev::fromBool(false);
    Listening& l = listening();
    if (l.on[sig] == on) return ev::fromBool(on);
    if (on && accessPolicyActive()) {
        // To hear a signal is also to keep it from ending the process, which
        // is asked for as process.kill is. Nobody is prompted for it.
        const char* name = signalName(sig);
        const std::string subject = std::string("signal ") + (name ? name : std::to_string(sig));
        if (!ev::checkAccessWithoutAsking(ev::AccessKind::Spawn, subject).empty()) return ev::fromBool(false);
    }
    l.on[sig] = on;
    l.seen[sig] = g_came[sig].load();
    l.count += on ? 1 : -1;
    want(sig, on);
    return ev::fromBool(on);
}

// ---- Rejected promises ----------------------------------------------------------

// Promises that were told of and have been caught since, to be told of when
// the program's own code is not running. (On the heap and let go by hand: at a
// thread's end the runtime may be gone before its thread_locals are.)
thread_local std::vector<ev::Persistent>* t_caughtLate = nullptr;

void onRejection(ev::PromiseRejectionOperation op, Value promise, Value reason) {
    if (op == ev::PromiseRejectionOperation::Handled) {
        if (!t_caughtLate) t_caughtLate = new std::vector<ev::Persistent>;
        t_caughtLate->emplace_back(promise);
        return;
    }
    ev::Persistent p{promise};
    ev::Persistent r{reason};
    ev::Persistent tell{ev::getGlobal("__brokit_process_rejected")};
    std::string text = "?";
    if (ev::isFunction(tell.get())) {
        const Value args[2] = {p.get(), r.get()};
        const ev::CallResult said = ev::call(tell.get(), ev::undefined(), std::span<const Value>(args, 2));
        if (!said.thrown && !ev::isString(said.value)) return;   // the program took it
        if (!said.thrown) text = ev::toUtf8(said.value);
    }
    std::fflush(stdout);
    std::fprintf(stderr, "Unhandled promise rejection: %s\n", text.c_str());
    std::fflush(stderr);
}

// __brokit_rejections_watch(on)
Value js_rejectionsWatch(Value, std::span<const Value> a) {
    ev::setPromiseRejectionHook(boolAt(a, 0) ? &onRejection : nullptr);
    if (!boolAt(a, 0)) {
        delete t_caughtLate;
        t_caughtLate = nullptr;
    }
    return ev::undefined();
}

// ---- Numbers ----------------------------------------------------------------------

// __brokit_thread_usage() -> [user, system], microseconds of this thread
Value js_threadUsage(Value, std::span<const Value>) {
    double times[2] = {0, 0};
#ifdef _WIN32
    FILETIME made, ended, kernel, user;
    if (GetThreadTimes(GetCurrentThread(), &made, &ended, &kernel, &user)) {
        const auto micros = [](const FILETIME& t) {
            return double((uint64_t(t.dwHighDateTime) << 32) | t.dwLowDateTime) / 10.0;
        };
        times[0] = micros(user);
        times[1] = micros(kernel);
    }
#elif defined(__APPLE__)
    thread_basic_info_data_t info;
    mach_msg_type_number_t count = THREAD_BASIC_INFO_COUNT;
    const mach_port_t self = mach_thread_self();
    if (thread_info(self, THREAD_BASIC_INFO, reinterpret_cast<thread_info_t>(&info), &count) == KERN_SUCCESS) {
        times[0] = double(info.user_time.seconds) * 1e6 + info.user_time.microseconds;
        times[1] = double(info.system_time.seconds) * 1e6 + info.system_time.microseconds;
    }
    mach_port_deallocate(mach_task_self(), self);
#else
    rusage used;
    if (::getrusage(RUSAGE_THREAD, &used) == 0) {
        times[0] = double(used.ru_utime.tv_sec) * 1e6 + double(used.ru_utime.tv_usec);
        times[1] = double(used.ru_stime.tv_sec) * 1e6 + double(used.ru_stime.tv_usec);
    }
#endif
    return hostArrayOf(2, [&times](size_t i) { return ev::fromDouble(times[i]); });
}

// __brokit_glibc_version() -> "2.39", or "" where the C library is another
Value js_glibcVersion(Value, std::span<const Value>) {
#ifdef __GLIBC__
    return ev::fromUtf8(gnu_get_libc_version());
#else
    return ev::fromUtf8("");
#endif
}

} // namespace

void deliverProcessEvents() {
    if (t_caughtLate && !t_caughtLate->empty()) {
        std::vector<ev::Persistent> batch;
        batch.swap(*t_caughtLate);
        for (ev::Persistent& promise : batch) {
            ev::Persistent tell{ev::getGlobal("__brokit_process_caught_late")};
            if (!ev::isFunction(tell.get())) break;
            const Value arg = promise.get();
            ev::call(tell.get(), ev::undefined(), std::span<const Value>(&arg, 1));
        }
    }
    Listening& l = listening();
    if (l.count == 0) return;
#ifdef _WIN32
    if (l.on[kWindowSize]) lookAtWindow();
#endif
    for (int sig = 1; sig < kMostSignals; ++sig) {
        if (!l.on[sig]) continue;
        const uint32_t came = g_came[sig].load();
        while (l.on[sig] && l.seen[sig] != came) {
            ++l.seen[sig];
            const char* name = signalName(sig);
            ev::Persistent tell{ev::getGlobal("__brokit_process_signal")};
            if (!name || !ev::isFunction(tell.get())) continue;
            ev::Persistent text{ev::fromUtf8(name)};
            const Value args[2] = {text.get(), ev::fromDouble(sig)};
            ev::call(tell.get(), ev::undefined(), std::span<const Value>(args, 2));
        }
    }
}

void installProcessEventNatives() {
    ev::registerFunction("__brokit_signal_watch", js_signalWatch, 2);
    ev::registerFunction("__brokit_rejections_watch", js_rejectionsWatch, 1);
    ev::registerFunction("__brokit_thread_usage", js_threadUsage, 0);
    ev::registerFunction("__brokit_glibc_version", js_glibcVersion, 0);
}

} // namespace brokit::api
