#pragma once

#include "embed/embed.h"

#include <utility>

namespace brokit::api {

// The C++ halves of the web classes written in JS (js/url.js, js/encoding.js,
// ...), all on one object, `__brokit_web`, where those files also leave what
// they share with each other (js/webidl.js, js/readable_stream.js).
template <typename F>
void defineWebNative(const char* name, F fn, uint32_t arity) {
    namespace ev = bronze::embed;
    const ev::Persistent native(ev::makeFunction(std::move(fn), arity, name));
    if (const ev::GlobalValue web = ev::globalValue("__brokit_web"); !web.found || !ev::isObject(web.value))
        ev::setGlobalValue("__brokit_web", ev::createObject());
    ev::setProperty(ev::globalValue("__brokit_web").value, name, native.get());
}

} // namespace brokit::api
