// The sqlite natives' prepared statements (sqlite_handles.h): binding what a
// program gives, and rows, all at once or one at a time.

#include "api/sqlite_handles.h"

#include "api/object_builder.h"

#include <memory>
#include <unordered_map>
#include <vector>

namespace brokit::api::sqlite {

namespace {

std::unordered_map<int, std::unique_ptr<Statement>>& statements() {
    thread_local std::unordered_map<int, std::unique_ptr<Statement>> map;
    return map;
}

Statement& statementAt(std::span<const Value> a) {
    const auto it = statements().find(i32At(a, 0));
    if (it == statements().end()) refuse("ERR_INVALID_STATE", "statement has been finalized: its database was closed");
    if (it->second->busy) refuse("ERR_INVALID_STATE", "The statement is already running");
    return *it->second;
}

// A statement at work, and its database.
struct Running {
    explicit Running(Statement& s) : s(s), working(*s.db) { s.busy = true; }
    ~Running() { s.busy = false; }
    Running(const Running&) = delete;
    Running& operator=(const Running&) = delete;
    Statement& s;
    Working working;
};

// Leaves a statement ready for its next run, whatever this one came to.
struct Reset {
    explicit Reset(Statement& s) : h(s.h) {}
    ~Reset() {
        if (!h) return;
        sqlite3_reset(h);
        sqlite3_clear_bindings(h);
    }
    Reset(const Reset&) = delete;
    Reset& operator=(const Reset&) = delete;
    sqlite3_stmt* h;    // (null: not this time)
};

int step(Statement& s) {
    int rc;
    {
        const Stepping stepping(*s.db);
        rc = sqlite3_step(s.h);
    }
    if ((rc != SQLITE_ROW && rc != SQLITE_DONE) || s.db->hasThrown) fail(*s.db, rc);
    return rc;
}

// ── Binding ──────────────────────────────────────────────────────────────────

struct Bind {
    sqlite3_stmt* h;
    int at;
    int rc = SQLITE_OK;
    void null() { rc = sqlite3_bind_null(h, at); }
    void integer(int64_t v) { rc = sqlite3_bind_int64(h, at, v); }
    void real(double v) { rc = sqlite3_bind_double(h, at, v); }
    void text(const std::string& v) { rc = sqlite3_bind_text64(h, at, v.data(), v.size(), SQLITE_TRANSIENT, SQLITE_UTF8); }
    void blob(const uint8_t* v, size_t size) {
        // (A null pointer would be NULL, not a blob of nothing.)
        rc = size ? sqlite3_bind_blob64(h, at, v, size, SQLITE_TRANSIENT) : sqlite3_bind_zeroblob(h, at, 0);
    }
};

void bindOne(Statement& s, int at, Value v) {
    Bind bind{s.h, at};
    if (!toSql(v, bind)) refuse("ERR_INVALID_ARG_TYPE", "Provided value cannot be bound to SQLite parameter " + std::to_string(at) + ".");
    if (bind.rc != SQLITE_OK) fail(*s.db, bind.rc);
}

bool isNames(Value v) {
    const uint8_t* bytes = nullptr;
    size_t size = 0;
    return ev::isObject(v) && !ev::isArray(v) && !ev::isFunction(v) && !bufferBytes(v, &bytes, &size);
}

// `params` is an array: of an object with the named parameters' values, when
// there is one, and the others' in order. Without one, values are given to
// every parameter in order, named or not.
void bindAll(Statement& s, Value params, uint32_t flags) {
    sqlite3_clear_bindings(s.h);
    const int count = sqlite3_bind_parameter_count(s.h);
    const uint32_t given = ev::isObject(params) ? saturateU32(ev::toDouble(ev::getProperty(params, "length"))) : 0;
    uint32_t next = 0;
    std::vector<bool> named(static_cast<size_t>(count) + 1, false);
    if (given && isNames(ev::getElement(params, 0))) {
        const Value names = ev::getElement(params, 0);
        next = 1;
        bool any = count == 0;
        for (int i = 1; i <= count; ++i) {
            const char* name = sqlite3_bind_parameter_name(s.h, i);
            if (!name || name[0] == '?') continue;
            named[static_cast<size_t>(i)] = any = true;
            Value v = ev::getProperty(names, name);
            if (ev::isUndefined(v) && !(flags & kNoBare)) v = ev::getProperty(names, name + 1);
            if (ev::isUndefined(v) && (flags & kStrict)) ev::throwRangeError("Missing named parameter \"" + std::string(name + 1) + "\"");
            bindOne(s, i, v);
        }
        if (!any) bindOne(s, 1, names);     // (an object where a value belongs)
    } else if (flags & kStrict) {
        for (int i = 1; i <= count; ++i) {
            const char* name = sqlite3_bind_parameter_name(s.h, i);
            if (name && name[0] != '?') ev::throwTypeError("Missing named parameters");
        }
    }
    int at = 1;
    for (; next < given; ++next, ++at) {
        while (at <= count && named[static_cast<size_t>(at)]) ++at;
        if (at > count) {
            if (flags & kStrict) ev::throwRangeError("Too many parameter values were provided");
            fail(*s.db, sqlite3_bind_null(s.h, at));    // (its own error for one there is not)
        }
        bindOne(s, at, ev::getElement(params, next));
    }
    while (at <= count && named[static_cast<size_t>(at)]) ++at;
    if (at <= count && (flags & kStrict)) ev::throwRangeError("Too few parameter values were provided");
}

// ── Rows ─────────────────────────────────────────────────────────────────────

const char* orNothing(const char* s) { return s ? s : ""; }

Value row(Statement& s, uint32_t flags) {
    if (flags & kPluck) return toJs(cellOf(s.h, 0), flags);
    const int count = sqlite3_column_count(s.h);
    if (flags & kArrays) {
        ArrayBuilder out;
        for (int i = 0; i < count; ++i) out.push(toJs(cellOf(s.h, i), flags));
        return out.get();
    }
    ObjectBuilder out;
    if (flags & kExpand) {
        // (An expression's columns are under '$'.)
        std::vector<std::pair<std::string, ObjectBuilder>> tables;
        for (int i = 0; i < count; ++i) {
            const char* from = sqlite3_column_table_name(s.h, i);
            const std::string table = from ? from : "$";
            size_t at = 0;
            while (at < tables.size() && tables[at].first != table) ++at;
            if (at == tables.size()) tables.emplace_back(table, ObjectBuilder());
            tables[at].second.set(orNothing(sqlite3_column_name(s.h, i)), toJs(cellOf(s.h, i), flags));
        }
        for (auto& [name, columns] : tables) out.set(name, columns.get());
        return out.get();
    }
    for (int i = 0; i < count; ++i) out.set(orNothing(sqlite3_column_name(s.h, i)), toJs(cellOf(s.h, i), flags));
    return out.get();
}

// ── The natives ──────────────────────────────────────────────────────────────

// Whether there is another statement in `tail`: more than space and comments.
bool another(sqlite3* h, const char* tail) {
    while (tail && *tail) {
        sqlite3_stmt* more = nullptr;
        const char* rest = nullptr;
        const int rc = sqlite3_prepare_v2(h, tail, -1, &more, &rest);
        sqlite3_finalize(more);
        if (rc != SQLITE_OK || more) return true;
        if (rest == tail) return false;
        tail = rest;
    }
    return false;
}

// __brokit_sqlite_prepare(db, sql, only) -> its number. `only`: more
// statements after the first are an error, not left out.
Value js_prepare(Value, std::span<const Value> a) {
    Database& db = databaseAt(a);
    const std::string sql = strAt(a, 1);
    const Working working(db);
    auto s = std::make_unique<Statement>();
    const char* tail = nullptr;
    int rc;
    {
        const Stepping stepping(db);
        rc = sqlite3_prepare_v3(db.h, sql.c_str(), static_cast<int>(sql.size()) + 1, SQLITE_PREPARE_PERSISTENT, &s->h, &tail);
    }
    std::unique_ptr<sqlite3_stmt, decltype(&sqlite3_finalize)> unless(s->h, &sqlite3_finalize);
    if (rc != SQLITE_OK || db.hasThrown) fail(db, rc);
    if (!s->h) return ev::throwRangeError("The supplied SQL string contains no statements");
    if (boolAt(a, 2) && another(db.h, tail)) return ev::throwRangeError("The supplied SQL string contains more than one statement");

    thread_local int next = 0;
    s->id = ++next;
    s->db = &db;
    const int id = s->id;
    statements()[id] = std::move(s);
    unless.release();
    return ev::fromDouble(id);
}

// __brokit_sqlite_finalize(statement): what is no longer there is no error
Value js_finalize(Value, std::span<const Value> a) {
    const auto it = statements().find(i32At(a, 0));
    if (it == statements().end() || it->second->busy) return ev::undefined();
    sqlite3_finalize(it->second->h);
    statements().erase(it);
    return ev::undefined();
}

// __brokit_sqlite_run(statement, params, flags) -> { changes, lastInsertRowid }
Value js_run(Value, std::span<const Value> a) {
    Statement& s = statementAt(a);
    const uint32_t flags = u32At(a, 2);
    const Running running(s);
    sqlite3_reset(s.h);
    ++s.serial;
    const Reset reset(s);
    bindAll(s, argAt(a, 1), flags);
    sqlite3* h = s.db->h;
    const sqlite3_int64 before = sqlite3_total_changes64(h);
    step(s);
    const auto number = [&](sqlite3_int64 v) { return flags & kBigInts ? bigInt(v) : ev::fromDouble(static_cast<double>(v)); };
    ObjectBuilder out;
    // (A statement that changes nothing leaves the last one's count.)
    out.set("changes", number(sqlite3_total_changes64(h) == before ? 0 : sqlite3_changes64(h)));
    out.set("lastInsertRowid", number(sqlite3_last_insert_rowid(h)));
    return out.get();
}

// __brokit_sqlite_get(statement, params, flags) -> the first row, or undefined
Value js_get(Value, std::span<const Value> a) {
    Statement& s = statementAt(a);
    const uint32_t flags = u32At(a, 2);
    const Running running(s);
    sqlite3_reset(s.h);
    ++s.serial;
    const Reset reset(s);
    bindAll(s, argAt(a, 1), flags);
    if (step(s) != SQLITE_ROW || !sqlite3_column_count(s.h)) return ev::undefined();
    return row(s, flags);
}

// __brokit_sqlite_all(statement, params, flags) -> every row
Value js_all(Value, std::span<const Value> a) {
    Statement& s = statementAt(a);
    const uint32_t flags = u32At(a, 2);
    const Running running(s);
    sqlite3_reset(s.h);
    ++s.serial;
    const Reset reset(s);
    bindAll(s, argAt(a, 1), flags);
    ArrayBuilder out;
    while (step(s) == SQLITE_ROW) out.push(row(s, flags));
    return out.get();
}

// __brokit_sqlite_start(statement, params, flags) -> the number of this run,
// for the two below
Value js_start(Value, std::span<const Value> a) {
    Statement& s = statementAt(a);
    const Running running(s);
    sqlite3_reset(s.h);
    ++s.serial;
    Reset unless(s);
    bindAll(s, argAt(a, 1), u32At(a, 2));
    unless.h = nullptr;
    return ev::fromDouble(s.serial);
}

// __brokit_sqlite_next(statement, run, flags) -> a row, or undefined after the last
Value js_next(Value, std::span<const Value> a) {
    Statement& s = statementAt(a);
    const uint32_t flags = u32At(a, 2);
    if (u32At(a, 1) != s.serial) refuse("ERR_INVALID_STATE", "iterator was invalidated: its statement was run again");
    const Running running(s);
    Reset unless(s);
    if (step(s) != SQLITE_ROW) {
        ++s.serial;
        return ev::undefined();
    }
    const Value out = row(s, flags);
    unless.h = nullptr;
    return out;
}

// __brokit_sqlite_stop(statement, run): an iterator is left before its end
Value js_stop(Value, std::span<const Value> a) {
    const auto it = statements().find(i32At(a, 0));
    if (it == statements().end() || it->second->busy || it->second->serial != u32At(a, 1)) return ev::undefined();
    ++it->second->serial;
    const Reset reset(*it->second);
    return ev::undefined();
}

// __brokit_sqlite_info(statement) -> { columns, parameters, readonly }
Value js_info(Value, std::span<const Value> a) {
    Statement& s = statementAt(a);
    ArrayBuilder columns, parameters;
    const auto text = [](const char* t) { return t ? ev::fromUtf8(t) : ev::null(); };
    for (int i = 0; i < sqlite3_column_count(s.h); ++i) {
        ObjectBuilder c;
        c.set("column", text(sqlite3_column_origin_name(s.h, i)));
        c.set("database", text(sqlite3_column_database_name(s.h, i)));
        c.set("name", text(sqlite3_column_name(s.h, i)));
        c.set("table", text(sqlite3_column_table_name(s.h, i)));
        c.set("type", text(sqlite3_column_decltype(s.h, i)));
        columns.push(c.get());
    }
    for (int i = 1; i <= sqlite3_bind_parameter_count(s.h); ++i) parameters.push(text(sqlite3_bind_parameter_name(s.h, i)));
    ObjectBuilder out;
    out.set("columns", columns.get());
    out.set("parameters", parameters.get());
    out.set("readonly", sqlite3_stmt_readonly(s.h) != 0);
    return out.get();
}

// __brokit_sqlite_expanded(statement, params, flags) -> its SQL with the
// values in it
Value js_expanded(Value, std::span<const Value> a) {
    Statement& s = statementAt(a);
    const Running running(s);
    sqlite3_reset(s.h);
    ++s.serial;
    const Reset reset(s);
    bindAll(s, argAt(a, 1), u32At(a, 2));
    const std::unique_ptr<char, decltype(&sqlite3_free)> sql(sqlite3_expanded_sql(s.h), &sqlite3_free);
    if (!sql) fail(*s.db, SQLITE_NOMEM);
    return ev::fromUtf8(sql.get());
}

} // namespace

void finalizeStatements(Database& db) {
    for (auto it = statements().begin(); it != statements().end();) {
        if (it->second->db != &db) { ++it; continue; }
        sqlite3_finalize(it->second->h);
        it = statements().erase(it);
    }
}

void installStatementNatives() {
    ev::registerFunction("__brokit_sqlite_prepare", js_prepare, 3);
    ev::registerFunction("__brokit_sqlite_finalize", js_finalize, 1);
    ev::registerFunction("__brokit_sqlite_run", js_run, 3);
    ev::registerFunction("__brokit_sqlite_get", js_get, 3);
    ev::registerFunction("__brokit_sqlite_all", js_all, 3);
    ev::registerFunction("__brokit_sqlite_start", js_start, 3);
    ev::registerFunction("__brokit_sqlite_next", js_next, 3);
    ev::registerFunction("__brokit_sqlite_stop", js_stop, 2);
    ev::registerFunction("__brokit_sqlite_info", js_info, 1);
    ev::registerFunction("__brokit_sqlite_expanded", js_expanded, 3);
}

} // namespace brokit::api::sqlite
