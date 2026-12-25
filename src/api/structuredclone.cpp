#include "api/api.h"
#include "api/crypto_subtle_key.h"
#include "embed/embed.h"
#include "embed/embed_clone.h"

extern "C" void bronze_structuredclone_main();

namespace brokit::api {

namespace {

// What bronze's own clone (a MessagePort's messages, a BroadcastChannel's)
// makes of a platform object: what structuredClone does, by the registry of
// the realm that clones. Undefined for the program's own objects, and in a
// realm without brokit's classes.
Value clonePlatformObject(Value v) {
    const ev::Persistent value(v);
    const ev::Persistent registry(ev::getGlobal("__brokitPlatformObjects"));
    if (!ev::isObject(registry.get())) return ev::undefined();
    const ev::Persistent clone(ev::getProperty(registry.get(), "clone"));
    if (!ev::isFunction(clone.get())) return ev::undefined();
    const Value arg = value.get();
    const ev::CallResult made = ev::call(clone.get(), ev::undefined(), std::span<const Value>(&arg, 1));
    if (made.thrown) return ev::throwValue(made.value);
    return ev::isObject(made.value) ? made.value : ev::undefined();
}

} // namespace

void installStructuredClone() {
    bronze::embed::runEntry(bronze_structuredclone_main);
    registerCryptoKeyClone();
    ev::clone::setHostClone(clonePlatformObject);
}

} // namespace brokit::api
