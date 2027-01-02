// What AsyncLocalStorage keeps across an `await` or a `then`: the frame that
// was current where the reaction was subscribed is current again while it
// runs. js/node_async_hooks.js makes the frames and carries them across timers
// and events itself; promises are bronze's, which names a context by a number
// (embed.h setJobContextHooks) and never says when a number is no longer
// needed. So frames are kept by number here, the most recently used of them.
//
// There is one set of hooks a thread, and a host may have its own (bro runs
// each job in the compartment that subscribed it). enableAsyncContext takes
// them, and a job's number then carries both.

#include "api/api.h"
#include "api/arg_reader.h"
#include "api/node_natives.h"

#include <cmath>
#include <list>
#include <memory>
#include <unordered_map>
#include <vector>

namespace brokit::api {

namespace {

// A frame is forgotten when this many others were made or used since it last
// was; what still waited under it then runs with no store.
constexpr size_t kMostFrames = 32768;

// A job's number: the frame's above, the host's in the low bits. A host
// context too large to share goes alone, marked.
constexpr uint64_t kHostBits = 20;
constexpr uint64_t kHostMask = (uint64_t{1} << kHostBits) - 1;
constexpr uint64_t kHostAlone = uint64_t{1} << 52;
constexpr uint64_t kMaxPackedFrame = (uint64_t{1} << (52 - kHostBits)) - 1;

struct Frame {
    ev::Persistent value;
    std::list<uint64_t>::iterator place;
};

struct HostBucket {
    uint64_t current = 0;    // 0: no frame
    uint64_t next = 1;       // per-host frame id counter
    std::unordered_map<uint64_t, std::unique_ptr<Frame>> frames;
    std::list<uint64_t> used;    // the oldest first, capped at kMostFrames
};

struct EnteredFrame {
    uint64_t host = 0;
    uint64_t prevCurrent = 0;
};

struct State {
    ev::JobContextCapture hostCapture = nullptr;
    ev::JobContextSwitch hostEnter = nullptr;
    ev::JobContextSwitch hostLeave = nullptr;
    bool allowed = false;
    bool on = false;
    std::unordered_map<uint64_t, HostBucket> hosts;
    std::vector<EnteredFrame> entered;
};

State& state() {
    // Leaked with its thread: the persistents in it must not be let go after
    // the runtime they are of.
    thread_local State* s = new State;
    return *s;
}

uint64_t currentHost(const State& s) {
    return s.hostCapture ? s.hostCapture() : 0;
}

uint64_t packHostAlone(uint64_t host) {
    return host > kHostMask ? (kHostAlone | (host & ~kHostAlone)) : host;
}

Frame* touch(HostBucket& bucket, uint64_t id) {
    auto it = bucket.frames.find(id);
    if (it == bucket.frames.end()) return nullptr;
    if (it->second->place != std::prev(bucket.used.end()))
        bucket.used.splice(bucket.used.end(), bucket.used, it->second->place);
    return it->second.get();
}

uint64_t capture() {
    State& s = state();
    const uint64_t host = currentHost(s);
    auto bit = s.hosts.find(host);
    const uint64_t cur = (bit != s.hosts.end()) ? bit->second.current : 0;
    if (cur == 0 || cur > kMaxPackedFrame || host > kHostMask || !touch(bit->second, cur))
        return packHostAlone(host);
    return (cur << kHostBits) | host;
}

void split(uint64_t context, uint64_t& frame, uint64_t& host) {
    if (context & kHostAlone) {
        frame = 0;
        host = context & ~kHostAlone;
    } else {
        frame = context >> kHostBits;
        host = context & kHostMask;
    }
}

void enter(uint64_t context) {
    State& s = state();
    uint64_t frame = 0, host = 0;
    split(context, frame, host);
    // The host's first: it may refuse by throwing, and then leave() is not
    // called and nothing here may have changed.
    if (host != 0 && s.hostEnter) s.hostEnter(host);
    struct LeaveGuard {
        State& s;
        uint64_t host;
        bool active = true;
        ~LeaveGuard() {
            if (active && host != 0 && s.hostLeave) s.hostLeave(host);
        }
    } guard{s, host};
    const uint64_t bucketHost = currentHost(s);
    auto bit = s.hosts.find(bucketHost);
    const uint64_t prev = (bit != s.hosts.end()) ? bit->second.current : 0;
    s.entered.push_back({bucketHost, prev});
    guard.active = false;
    if (bit != s.hosts.end()) {
        bit->second.current = (frame != 0 && touch(bit->second, frame)) ? frame : 0;
    }
}

void leave(uint64_t context) {
    State& s = state();
    uint64_t frame = 0, host = 0;
    split(context, frame, host);
    if (!s.entered.empty()) {
        const EnteredFrame e = s.entered.back();
        s.entered.pop_back();
        if (auto bit = s.hosts.find(e.host); bit != s.hosts.end()) {
            bit->second.current =
                (e.prevCurrent != 0 && bit->second.frames.find(e.prevCurrent) != bit->second.frames.end())
                    ? e.prevCurrent
                    : 0;
        }
    }
    if (host != 0 && s.hostLeave) s.hostLeave(host);
}

void applyHooks(State& s) {
    if (s.allowed && (s.on || s.hostCapture)) ev::setJobContextHooks(&capture, &enter, &leave);
    else ev::setJobContextHooks(s.hostCapture, s.hostEnter, s.hostLeave);
}

// __brokit_async_keep(frame) -> its number
Value js_keep(Value, std::span<const Value> a) {
    State& s = state();
    const uint64_t host = currentHost(s);
    HostBucket& bucket = s.hosts[host];
    const uint64_t id = bucket.next++;
    auto f = std::make_unique<Frame>();
    f->value.set(argAt(a, 0));
    f->place = bucket.used.insert(bucket.used.end(), id);
    bucket.frames.emplace(id, std::move(f));
    while (bucket.used.size() > kMostFrames) {
        const uint64_t oldest = bucket.used.front();
        bucket.used.pop_front();
        bucket.frames.erase(oldest);
        if (bucket.current == oldest) bucket.current = 0;
    }
    return ev::fromDouble(static_cast<double>(id));
}

// __brokit_async_swap(number) -> the one that was current; -1 when `number`
// is invalid, was forgotten, or belongs to another host context
Value js_swap(Value, std::span<const Value> a) {
    if (a.empty() || !ev::isNumber(a[0])) return ev::fromDouble(-1);
    const double n = ev::toDouble(a[0]);
    if (!std::isfinite(n) || n < 0.0 || n >= 9007199254740992.0 || std::trunc(n) != n)
        return ev::fromDouble(-1);
    State& s = state();
    const uint64_t host = currentHost(s);
    const uint64_t id = static_cast<uint64_t>(n);
    auto bit = s.hosts.find(host);
    if (id != 0 && (bit == s.hosts.end() || !touch(bit->second, id))) return ev::fromDouble(-1);
    if (bit == s.hosts.end()) return ev::fromDouble(0);
    const uint64_t was = bit->second.current;
    bit->second.current = id;
    return ev::fromDouble(static_cast<double>(was));
}

// __brokit_async_frame() -> the current frame, or undefined
Value js_frame(Value, std::span<const Value>) {
    State& s = state();
    const uint64_t host = currentHost(s);
    auto bit = s.hosts.find(host);
    if (bit == s.hosts.end() || bit->second.current == 0) return ev::undefined();
    Frame* f = touch(bit->second, bit->second.current);
    return f ? f->value.get() : ev::undefined();
}

} // namespace

void enableAsyncContext(ev::JobContextCapture hostCapture, ev::JobContextSwitch hostEnter, ev::JobContextSwitch hostLeave) {
    State& s = state();
    s.hostCapture = hostCapture;
    s.hostEnter = hostEnter;
    s.hostLeave = hostLeave;
    s.allowed = true;
    if (hostCapture || s.on) applyHooks(s);
}

void dropAsyncContextHost(uint64_t host) {
    State& s = state();
    s.hosts.erase(host);
    for (EnteredFrame& e : s.entered) {
        if (e.host == host) e.prevCurrent = 0;
    }
}

void installAsyncContextNatives() {
    State& s = state();
    ev::registerFunction("__brokit_async_keep", js_keep, 1);
    ev::registerFunction("__brokit_async_swap", js_swap, 1);
    ev::registerFunction("__brokit_async_frame", js_frame, 0);
    s.on = true;
    // Not where the host has not said it may: hooks of its own would be lost.
    if (s.allowed) applyHooks(s);
}

void resetAsyncContext() {
    State& s = state();
    s.hosts.clear();
    for (EnteredFrame& e : s.entered) e.prevCurrent = 0;
}

} // namespace brokit::api
