// vm's natives: a context is a bronze realm whose global object is the
// program's own sandbox object, and code runs as a classic script, so its
// top-level `var`s and functions are properties of that object. It is a
// separate global, not a wall: Node says the same of its own.

#include "api/access_policy.h"
#include "api/api.h"
#include "api/arg_reader.h"
#include "api/node_natives.h"
#include "api/vm_deadline.h"

#include "embed/embed_access.h"
#include "eval/eval.h"

#include <algorithm>
#include <optional>
#include <string>
#include <vector>

namespace brokit::api {

namespace {

// This thread's contexts, by number from 1. They live until it ends: nothing
// says when the last function made in one is gone.
std::vector<bronze::Realm*>& contexts() {
    thread_local std::vector<bronze::Realm*> list;
    return list;
}

// __brokit_vm_context(sandbox) -> its number
Value js_context(Value, std::span<const Value> a) {
    if (a.empty() || !ev::isObject(a[0])) return ev::throwTypeError("The \"contextObject\" argument must be an object");
    bronze::Realm* realm = ev::createRealm(a[0]);
    ev::joinRealmGroup(realm, ev::currentRealm());
    contexts().push_back(realm);
    return ev::fromDouble(static_cast<double>(contexts().size()));
}

// __brokit_vm_run(context, code, filename, timeout) -> the script's value;
// context 0 is the program's own global, and a timeout of 0 is none
Value js_run(Value, std::span<const Value> a) {
    const uint32_t which = u32At(a, 0);
    if (which > contexts().size()) return ev::throwError("vm: no such context");
    const std::string code = strAt(a, 1);
    bronze::eval::EvalOptions options;
    options.filename = hasArg(a, 2) ? strAt(a, 2) : "evalmachine.<anonymous>";
    options.classicScript = true;
    // An import() in the code reads what this program may read.
    options.moduleAccessCheck = [](const std::filesystem::path& p) {
        const std::u8string s = p.u8string();
        return checkFsAccess(std::string(s.begin(), s.end()), FsAccess::Read);
    };
    const double timeout = std::min(numAt(a, 3), 2147483647.0);
    if (timeout > 0) {
        ev::Persistent value;
        bool thrown = false;
        const Deadline kept = runWithin(which ? contexts()[which - 1] : ev::currentRealm(), timeout, [&] {
            const ev::CallResult r = bronze::eval::evalScript(code, options);
            value.set(r.value);
            thrown = r.thrown;
        });
        if (kept == Deadline::NoStack) return ev::throwError("vm: no memory for a stack to run the script on");
        if (kept == Deadline::Missed)
            return throwAccessError("Script execution timed out after " + std::to_string(static_cast<long long>(timeout)) + "ms",
                                    "ERR_SCRIPT_EXECUTION_TIMEOUT");
        return thrown ? ev::throwValue(value.get()) : value.get();
    }
    ev::CallResult result;
    {
        std::optional<ev::RealmScope> scope;
        if (which) scope.emplace(contexts()[which - 1]);
        result = bronze::eval::evalScript(code, options);
    }
    return result.thrown ? ev::throwValue(result.value) : result.value;
}

} // namespace

void installNodeVmNatives() {
    ev::registerFunction("__brokit_vm_context", js_context, 1);
    ev::registerFunction("__brokit_vm_run", js_run, 4);
}

} // namespace brokit::api
