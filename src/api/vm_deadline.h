#pragma once

// Script that may only take so long: vm's `timeout`.

#include <functional>

namespace bronze {
class Realm;
}

namespace brokit::api {

enum class Deadline { Kept, Missed, NoStack };

/// Runs `job` in `realm` on a stack of its own, and the microtasks it queued.
/// Missed: it was still running script after `ms` and was ended there, where
/// nothing in it could catch that. A native function it is in is not cut
/// short; the script that called it is ended when it returns. NoStack: it did
/// not run.
Deadline runWithin(bronze::Realm* realm, double ms, const std::function<void()>& job);

} // namespace brokit::api
