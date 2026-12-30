// IndexedDB's turns, events, keys and values, for its JavaScript half.

#include "api/indexeddb_turns.h"

#include "api/api.h"
#include "api/arg_reader.h"
#include "api/indexeddb_codec.h"

#include "embed/embed_events.h"

#include <chrono>
#include <cstdint>
#include <span>
#include <string>
#include <unordered_map>
#include <vector>

namespace brokit::api::idb {

namespace {

using Args = std::span<const Value>;

// Per-realm settle callback (one per IndexedDB realm install, never destroyed
// at thread exit for the same reason as indexeddb.cpp's t_local).
thread_local std::unordered_map<uint64_t, ev::Persistent>& t_settles =
    *new std::unordered_map<uint64_t, ev::Persistent>;

// pump(step, again): step() until it answers false, a microtask checkpoint
// after each, as each is a task of its own; again() when there is more after
// the time one turn may take.
Value pump(Value, Args a) {
    if (a.size() < 2) return ev::undefined();
    const ev::Persistent step(a[0]);
    const ev::Persistent again(a[1]);
    const auto start = std::chrono::steady_clock::now();
    for (;;) {
        const ev::CallResult r = ev::call(step.get(), ev::undefined(), {});
        if (r.thrown) return ev::throwValue(r.value);
        if (!ev::toBool(r.value)) return ev::undefined();
        ev::drainMicrotasks();
        if (std::chrono::steady_clock::now() - start > std::chrono::milliseconds(8)) break;
    }
    ev::call(again.get(), ev::undefined(), {});
    return ev::undefined();
}

void runSettle(void* data) {
    const uint64_t realm = static_cast<uint64_t>(reinterpret_cast<uintptr_t>(data));
    const auto it = t_settles.find(realm);
    if (it == t_settles.end() || !ev::isFunction(it->second.get())) return;
    ev::call(it->second.get(), ev::undefined(), {});
}

// event(prototype, type, bubbles, cancelable): a trusted event.
Value newEvent(Value, Args a) {
    uint32_t flags = ev::EventFlag::Trusted;
    if (boolAt(a, 2)) flags |= ev::EventFlag::Bubbles;
    if (boolAt(a, 3)) flags |= ev::EventFlag::Cancelable;
    return ev::makeEvent(argAt(a, 0), strAt(a, 1), flags);
}

Value isEvent(Value, Args a) { return ev::fromBool(ev::isEvent(argAt(a, 0))); }

Value eventFlags(Value, Args a) {
    return ev::fromDouble(ev::isEvent(argAt(a, 0)) ? ev::eventFlags(a[0]) : 0);
}

Value setEventFlags(Value, Args a) {
    if (ev::isEvent(argAt(a, 0))) ev::setEventFlags(a[0], u32At(a, 1), boolAt(a, 2));
    return ev::undefined();
}

Value setEventStep(Value, Args a) {
    if (ev::isEvent(argAt(a, 0))) ev::setEventStep(a[0], argAt(a, 1), argAt(a, 2), i32At(a, 3));
    return ev::undefined();
}

Value serializeValue(Value, Args a) {
    const std::string bytes = serialize(argAt(a, 0));
    return ev::createArrayBuffer(
        std::span<const uint8_t>(reinterpret_cast<const uint8_t*>(bytes.data()), bytes.size()));
}

Value deserializeValue(Value, Args a) {
    const auto info = ev::arrayBufferInfo(argAt(a, 0));
    const std::vector<uint8_t> bytes(info.data, info.data + info.byteLength);  // out of the moving heap
    return deserialize(bytes.data(), bytes.size());
}

// key(value): the key as bytes, or null when the value is no valid key.
Value keyBytes(Value, Args a) {
    std::string key;
    return keyFromValue(argAt(a, 0), key) ? bytesToString(key) : ev::null();
}

Value keyValue(Value, Args a) { return keyToValue(bytesOfString(argAt(a, 0))); }

}  // namespace

void addTurnFunctions(ObjectBuilder& n, uint64_t realm) {
    n.def("pump", 2, pump);
    n.def("onSettle", 1, [realm](Value, Args a) {
        t_settles[realm].set(argAt(a, 0));
        return ev::undefined();
    });
    n.def("atCheckpoint", 0, [realm](Value, Args) {
        ev::atCheckpoint(runSettle, reinterpret_cast<void*>(static_cast<uintptr_t>(realm)));
        return ev::undefined();
    });
    n.def("event", 4, newEvent);
    n.def("isEvent", 1, isEvent);
    n.def("eventFlags", 1, eventFlags);
    n.def("setEventFlags", 3, setEventFlags);
    n.def("setEventStep", 4, setEventStep);
    n.def("serialize", 1, serializeValue);
    n.def("deserialize", 1, deserializeValue);
    n.def("key", 1, keyBytes);
    n.def("keyValue", 1, keyValue);
}

void forgetSettle(uint64_t realm) { t_settles.erase(realm); }

void dropTurns() { t_settles.clear(); }

}  // namespace brokit::api::idb
