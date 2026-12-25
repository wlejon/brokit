// Functions a program gives to its SQL (sqlite_handles.h): plain ones,
// aggregates and window functions. What one throws ends the statement, whose
// caller is thrown it.

#include "api/sqlite_handles.h"

#include <memory>
#include <vector>

namespace brokit::api::sqlite {

namespace {

struct Function {
    Database* db;
    uint32_t flags;
    ev::Persistent call;        // or an aggregate's step
    ev::Persistent start, inverse, result;
    bool keeps = false;         // a step that returns nothing leaves the value
};

struct Result {
    sqlite3_context* c;
    void null() { sqlite3_result_null(c); }
    void integer(int64_t v) { sqlite3_result_int64(c, v); }
    void real(double v) { sqlite3_result_double(c, v); }
    void text(const std::string& v) { sqlite3_result_text64(c, v.data(), v.size(), SQLITE_TRANSIENT, SQLITE_UTF8); }
    void blob(const uint8_t* v, size_t size) {
        if (size) sqlite3_result_blob64(c, v, size, SQLITE_TRANSIENT);
        else sqlite3_result_zeroblob(c, 0);
    }
};

Function& functionOf(sqlite3_context* c) { return *static_cast<Function*>(sqlite3_user_data(c)); }

// Runs `body`, which may throw; false when it did.
bool guarded(sqlite3_context* c, const std::function<void()>& body) {
    Database& db = *functionOf(c).db;
    const ev::NoYieldScope whole;       // (SQLite is on the stack)
    const ev::CallResult r = ev::catchThrow([&]() -> Value {
        body();
        return ev::undefined();
    });
    if (!r.thrown) return true;
    if (!db.hasThrown) {
        db.thrown.set(r.value);
        db.hasThrown = true;
    }
    sqlite3_result_error(c, "a function of the program's threw", -1);
    return false;
}

Value invoke(Value fn, const std::vector<Value>& args) {
    const ev::CallResult r = ev::call(fn, ev::undefined(), args);
    return r.thrown ? ev::throwValue(r.value) : r.value;
}

void give(sqlite3_context* c, Value v) {
    if (toSql(v, Result{c})) return;
    refuse("ERR_INVALID_STATE", ev::isPromise(v) ? "Asynchronous user-defined functions are not supported"
                                                 : "Returned JavaScript value cannot be converted to a SQLite value");
}

// (The words are found on this stack or in the vector's roots.)
struct Arguments {
    std::vector<ev::Persistent> roots;
    std::vector<Value> now() const {
        std::vector<Value> out;
        for (const auto& r : roots) out.push_back(r.get());
        return out;
    }
    void add(int count, sqlite3_value** values, uint32_t flags) {
        for (int i = 0; i < count; ++i) roots.emplace_back(toJs(cellOf(values[i]), flags));
    }
};

void onCall(sqlite3_context* c, int count, sqlite3_value** values) {
    Function& f = functionOf(c);
    guarded(c, [&] {
        Arguments args;
        args.add(count, values, f.flags);
        const std::vector<Value> now = args.now();
        give(c, invoke(f.call.get(), now));
    });
}

// ── Aggregates ───────────────────────────────────────────────────────────────

// One group's value so far.
struct Group {
    ev::Persistent value;
};

Group* groupOf(sqlite3_context* c, bool make) {
    auto** at = static_cast<Group**>(sqlite3_aggregate_context(c, make ? sizeof(Group*) : 0));
    if (!at) return nullptr;
    if (!*at && make) {
        auto group = std::make_unique<Group>();
        const Value start = functionOf(c).start.get();
        group->value.set(ev::isFunction(start) ? invoke(start, {}) : start);
        *at = group.release();
    }
    return *at;
}

void change(sqlite3_context* c, int count, sqlite3_value** values, bool inverse) {
    Function& f = functionOf(c);
    if (f.db->hasThrown) return;
    guarded(c, [&] {
        Group* group = groupOf(c, true);
        if (!group) refuse("ERR_SQLITE_ERROR", "out of memory");
        Arguments args;
        args.roots.push_back(group->value);
        args.add(count, values, f.flags);
        const std::vector<Value> now = args.now();
        const Value next = invoke(inverse ? f.inverse.get() : f.call.get(), now);
        if (!f.keeps || !ev::isUndefined(next)) group->value.set(next);
    });
}
void onStep(sqlite3_context* c, int count, sqlite3_value** values) { change(c, count, values, false); }
void onInverse(sqlite3_context* c, int count, sqlite3_value** values) { change(c, count, values, true); }

void tell(sqlite3_context* c, bool last) {
    Function& f = functionOf(c);
    // (SQLite asks for the end of a group it gives up as well, to have it freed.)
    if (f.db->stepping && !f.db->hasThrown) {
        guarded(c, [&] {
            Group* group = groupOf(c, true);
            const Value so = group ? group->value.get() : ev::undefined();
            give(c, ev::isFunction(f.result.get()) ? invoke(f.result.get(), {so}) : so);
        });
    }
    if (!last) return;
    auto** at = static_cast<Group**>(sqlite3_aggregate_context(c, 0));
    if (!at) return;
    delete *at;
    *at = nullptr;
}
void onValue(sqlite3_context* c) { tell(c, false); }
void onFinal(sqlite3_context* c) { tell(c, true); }

void onDestroy(void* data) { delete static_cast<Function*>(data); }

// How it is told to SQLite: 1 deterministic, 2 not from a schema's triggers and views.
int kindOf(uint32_t bits) {
    return SQLITE_UTF8 | (bits & 1 ? SQLITE_DETERMINISTIC : 0) | (bits & 2 ? SQLITE_DIRECTONLY : 0);
}

// __brokit_sqlite_function(db, name, arguments, kind, flags, fn)
Value js_function(Value, std::span<const Value> a) {
    Database& db = databaseAt(a);
    const std::string name = strAt(a, 1);
    const Working working(db);
    auto* f = new Function{&db, u32At(a, 4), ev::Persistent(argAt(a, 5)), {}, {}, {}};
    // (It frees `f` when it fails, too.)
    const int rc = sqlite3_create_function_v2(db.h, name.c_str(), i32At(a, 2), kindOf(u32At(a, 3)), f, onCall, nullptr, nullptr, onDestroy);
    if (rc != SQLITE_OK) fail(db, rc);
    return ev::undefined();
}

// __brokit_sqlite_aggregate(db, name, arguments, kind, flags, start, step,
// inverse, result, keeps): with an inverse, it is a window function too
Value js_aggregate(Value, std::span<const Value> a) {
    Database& db = databaseAt(a);
    const std::string name = strAt(a, 1);
    const Working working(db);
    auto* f = new Function{&db, u32At(a, 4), ev::Persistent(argAt(a, 6)), ev::Persistent(argAt(a, 5)),
                           ev::Persistent(argAt(a, 7)), ev::Persistent(argAt(a, 8)), boolAt(a, 9)};
    const bool window = ev::isFunction(argAt(a, 7));
    const int rc = sqlite3_create_window_function(db.h, name.c_str(), i32At(a, 2), kindOf(u32At(a, 3)), f, onStep, onFinal,
                                                  window ? onValue : nullptr, window ? onInverse : nullptr, onDestroy);
    if (rc != SQLITE_OK) fail(db, rc);
    return ev::undefined();
}

} // namespace

void installFunctionNatives() {
    ev::registerFunction("__brokit_sqlite_function", js_function, 6);
    ev::registerFunction("__brokit_sqlite_aggregate", js_aggregate, 10);
}

} // namespace brokit::api::sqlite
