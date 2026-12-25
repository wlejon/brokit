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

struct Frame {
    ev::Persistent value;
    std::list<uint64_t>::iterator place;
};

struct State {
    ev::JobContextCapture hostCapture = nullptr;
    ev::JobContextSwitch hostEnter = nullptr;
    ev::JobContextSwitch hostLeave = nullptr;
    bool allowed = false;
    bool on = false;
    uint64_t current = 0;    // 0: no frame
    uint64_t next = 1;
    std::unordered_map<uint64_t, std::unique_ptr<Frame>> frames;
    std::list<uint64_t> used;    // the oldest first
    std::vector<uint64_t> entered;
};

State& state() {
    // Leaked with its thread: the persistents in it must not be let go after
    // the runtime they are of.
    thread_local State* s = new State;
    return *s;
}

Frame* touch(State& s, uint64_t id) {
    auto it = s.frames.find(id);
    if (it == s.frames.end()) return nullptr;
    if (it->second->place != std::prev(s.used.end())) s.used.splice(s.used.end(), s.used, it->second->place);
    return it->second.get();
}

uint64_t capture() {
    State& s = state();
    const uint64_t host = s.hostCapture ? s.hostCapture() : 0;
    if (s.current == 0 || !touch(s, s.current)) return host > kHostMask ? (kHostAlone | host) : host;
    if (host > kHostMask) return kHostAlone | host;
    return (s.current << kHostBits) | host;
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
    s.entered.push_back(s.current);
    s.current = frame != 0 && touch(s, frame) ? frame : 0;
}

void leave(uint64_t context) {
    State& s = state();
    uint64_t frame = 0, host = 0;
    split(context, frame, host);
    if (!s.entered.empty()) {
        s.current = s.entered.back();
        s.entered.pop_back();
    }
    if (host != 0 && s.hostLeave) s.hostLeave(host);
}

void applyHooks(State& s) {
    if (s.on && s.allowed) ev::setJobContextHooks(&capture, &enter, &leave);
    else ev::setJobContextHooks(s.hostCapture, s.hostEnter, s.hostLeave);
}

// __brokit_async_keep(frame) -> its number
Value js_keep(Value, std::span<const Value> a) {
    State& s = state();
    const uint64_t id = s.next++;
    auto f = std::make_unique<Frame>();
    f->value.set(argAt(a, 0));
    f->place = s.used.insert(s.used.end(), id);
    s.frames.emplace(id, std::move(f));
    while (s.frames.size() > kMostFrames) {
        const uint64_t oldest = s.used.front();
        s.used.pop_front();
        s.frames.erase(oldest);
    }
    return ev::fromDouble(static_cast<double>(id));
}

// __brokit_async_swap(number) -> the one that was current; -1 when `number`
// was forgotten (nothing is changed then)
Value js_swap(Value, std::span<const Value> a) {
    State& s = state();
    const double n = numAt(a, 0);
    const uint64_t id = n > 0 ? static_cast<uint64_t>(n) : 0;
    if (id != 0 && !touch(s, id)) return ev::fromDouble(-1);
    const uint64_t was = s.current;
    s.current = id;
    return ev::fromDouble(static_cast<double>(was));
}

// __brokit_async_frame() -> the current frame, or undefined
Value js_frame(Value, std::span<const Value>) {
    State& s = state();
    if (s.current == 0) return ev::undefined();
    Frame* f = touch(s, s.current);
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
    s.current = 0;
    s.frames.clear();
    s.used.clear();
    for (uint64_t& id : s.entered) id = 0;
}

} // namespace brokit::api
