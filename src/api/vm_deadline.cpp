// runWithin (vm_deadline.h): a bronze compartment made for one job, and a
// thread that ends it.

#include "api/vm_deadline.h"

#include "embed/embed.h"

#include <chrono>
#include <condition_variable>
#include <mutex>
#include <thread>

namespace brokit::api {

namespace ev = bronze::embed;

Deadline runWithin(bronze::Realm* realm, double ms, const std::function<void()>& job)
{
    ev::CompartmentOptions options;
    options.sliceMs = 0;                 // (it does not take turns with anything)
    options.stackBytes = size_t{4} << 20;
    options.name = "vm";
    ev::Compartment* c = ev::createCompartment(realm, options);
    if (!c) return Deadline::NoStack;

    std::mutex mu;
    std::condition_variable cv;
    bool over = false;
    std::thread timer([&] {
        std::unique_lock lock(mu);
        if (cv.wait_for(lock, std::chrono::duration<double, std::milli>(ms), [&] { return over; })) return;
        // Asked again until it has ended: the runtime can write over what one
        // request set.
        do ev::requestCompartmentTerminate(c, "timeout");
        while (!cv.wait_for(lock, std::chrono::milliseconds(1), [&] { return over; }));
    });
    const ev::CompartmentStatus status = ev::runInCompartment(c, job);
    {
        std::lock_guard lock(mu);
        over = true;
    }
    cv.notify_one();
    timer.join();
    ev::destroyCompartment(c);
    return status.state == ev::CompartmentState::Terminated ? Deadline::Missed : Deadline::Kept;
}

} // namespace brokit::api
