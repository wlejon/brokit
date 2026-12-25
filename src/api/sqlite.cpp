// The sqlite natives' databases (sqlite_handles.h): opening and closing them,
// exec, what SQL may do, whole databases as bytes, and values between SQL and
// JavaScript. Over the bundled sqlite3 amalgamation.

#include "api/sqlite_handles.h"

#include "api/access_policy.h"
#include "api/object_builder.h"

#include <cerrno>
#include <cmath>
#include <cstdlib>
#include <cstring>
#include <memory>
#include <unordered_map>

namespace brokit::api {
namespace sqlite {

namespace {

using Databases = std::unordered_map<int, std::unique_ptr<Database>>;

Databases& databases() {
    // What cleanupSqlite was not called for is left: it has roots in a heap
    // that is gone before this thread's variables are.
    struct Held {
        Databases* map = new Databases;
        ~Held() { if (map->empty()) delete map; }
    };
    thread_local Held held;
    return *held.map;
}

bool inMemory(const std::string& path) { return path.empty() || path == ":memory:"; }

// SQL can open files of its own: ATTACH names one, and VACUUM INTO writes
// one through an ATTACH of its own. The authorizer sees each as
// SQLITE_ATTACH with the file name, so the access gate is asked there, and
// the refusal it gave is kept for the error thrown when the statement fails.
// A name that is not a literal (a bound parameter, an expression) cannot be
// checked, so under a gate it is refused.
bool attachRefused(Database& db, const char* name) {
    if (!accessPolicyActive()) return false;
    if (!name) {
        db.refusal = "ATTACH of a database named by an expression is not allowed under an access policy";
    } else if (inMemory(name)) {
        return false;
    } else if (std::strncmp(name, "file:", 5) == 0) {
        db.refusal = "ATTACH of a URI database path is not allowed under an access policy";
    } else {
        // SQLite resolves ATTACH paths directly against the process CWD, not
        // the app asset resolver, so gate the raw path SQLite will open.
        db.refusal = fsRefusal(name, FsAccess::Write);
    }
    return !db.refusal.empty();
}

int authorize(void* data, int action, const char* one, const char* two, const char* schema, const char* trigger) {
    Database& db = *static_cast<Database*>(data);
    if (action == SQLITE_ATTACH && attachRefused(db, one)) return SQLITE_DENY;
    if (!ev::isFunction(db.authorizer.get())) return SQLITE_OK;
    int answer = SQLITE_DENY;
    const ev::NoYieldScope whole;
    const ev::CallResult r = ev::catchThrow([&]() -> Value {
        const auto text = [](const char* s) { return s ? ev::fromUtf8(s) : ev::null(); };
        const Value args[] = {ev::fromDouble(action), text(one), text(two), text(schema), text(trigger)};
        const ev::CallResult said = ev::call(db.authorizer.get(), ev::undefined(), args);
        if (said.thrown) return ev::throwValue(said.value);
        const double d = ev::isNumber(said.value) ? ev::toDouble(said.value) : -1;
        if (d != SQLITE_OK && d != SQLITE_DENY && d != SQLITE_IGNORE)
            return ev::throwTypeError("The authorizer callback has to return SQLITE_OK, SQLITE_DENY or SQLITE_IGNORE");
        answer = static_cast<int>(d);
        return ev::undefined();
    });
    if (r.thrown && !db.hasThrown) {
        db.thrown.set(r.value);
        db.hasThrown = true;
    }
    return answer;
}

enum OpenFlags : uint32_t { kReadOnly = 1, kMustExist = 2, kForeignKeys = 4, kDoubleQuoted = 8, kDefensive = 16 };

// __brokit_sqlite_open(path, flags, timeout) -> its number
Value js_open(Value, std::span<const Value> a) {
    std::string path = strAt(a, 0);
    const uint32_t flags = u32At(a, 1);
    int how = flags & kReadOnly ? SQLITE_OPEN_READONLY : SQLITE_OPEN_READWRITE | (flags & kMustExist ? 0 : SQLITE_OPEN_CREATE);
    if (path.empty()) path = ":memory:";
    if (path.rfind("file:", 0) == 0) {
        if (accessPolicyActive()) refuse(kFsDeniedCode, "A URI database path is not allowed under an access policy");
        how |= SQLITE_OPEN_URI;
    } else if (!inMemory(path)) {
        path = resolveAssetPath(path);
        if (auto r = fsRefusal(path, flags & kReadOnly ? FsAccess::Read : FsAccess::Write); !r.empty()) return throwFsDenied(r, path);
    }
    auto db = std::make_unique<Database>();
    const int rc = sqlite3_open_v2(path.c_str(), &db->h, how, nullptr);
    if (rc != SQLITE_OK) {
        const std::unique_ptr<sqlite3, decltype(&sqlite3_close)> close(db->h, &sqlite3_close);
        failWith(db->h, rc);
    }
    sqlite3_extended_result_codes(db->h, 1);
    sqlite3_busy_timeout(db->h, saturateI32(numAt(a, 2)));
    sqlite3_db_config(db->h, SQLITE_DBCONFIG_ENABLE_FKEY, flags & kForeignKeys ? 1 : 0, nullptr);
    sqlite3_db_config(db->h, SQLITE_DBCONFIG_DQS_DML, flags & kDoubleQuoted ? 1 : 0, nullptr);
    sqlite3_db_config(db->h, SQLITE_DBCONFIG_DQS_DDL, flags & kDoubleQuoted ? 1 : 0, nullptr);
    sqlite3_db_config(db->h, SQLITE_DBCONFIG_DEFENSIVE, flags & kDefensive ? 1 : 0, nullptr);
    sqlite3_set_authorizer(db->h, authorize, db.get());

    thread_local int next = 0;
    db->id = ++next;
    const int id = db->id;
    databases()[id] = std::move(db);
    return ev::fromDouble(id);
}

void close(Database& db) {
    finishBackups(db);
    finalizeStatements(db);
    sqlite3_set_authorizer(db.h, nullptr, nullptr);
    sqlite3_close_v2(db.h);
}

// __brokit_sqlite_close(db)
Value js_close(Value, std::span<const Value> a) {
    const auto it = databases().find(i32At(a, 0));
    if (it == databases().end()) return ev::undefined();
    if (it->second->busy) refuse("ERR_INVALID_STATE", "The database is running a statement and cannot be closed");
    close(*it->second);
    databases().erase(it);
    return ev::undefined();
}

// __brokit_sqlite_exec(db, sql)
Value js_exec(Value, std::span<const Value> a) {
    Database& db = databaseAt(a);
    const std::string sql = strAt(a, 1);
    const Working working(db);
    int rc;
    {
        const Stepping stepping(db);
        rc = sqlite3_exec(db.h, sql.c_str(), nullptr, nullptr, nullptr);
    }
    if (rc != SQLITE_OK || db.hasThrown) fail(db, rc);
    return ev::undefined();
}

// __brokit_sqlite_authorizer(db, function or null)
Value js_authorizer(Value, std::span<const Value> a) {
    Database& db = databaseAt(a);
    db.authorizer.set(ev::isFunction(argAt(a, 1)) ? a[1] : ev::undefined());
    return ev::undefined();
}

// __brokit_sqlite_state(db) -> [in a transaction, read only]
Value js_state(Value, std::span<const Value> a) {
    Database& db = databaseAt(a);
    ArrayBuilder out;
    out.push(sqlite3_get_autocommit(db.h) == 0);
    out.push(sqlite3_db_readonly(db.h, "main") == 1);
    return out.get();
}

// __brokit_sqlite_location(db, name) -> the file's path, or null
Value js_location(Value, std::span<const Value> a) {
    Database& db = databaseAt(a);
    const char* file = sqlite3_db_filename(db.h, hasArg(a, 1) ? strAt(a, 1).c_str() : "main");
    return file && *file ? ev::fromUtf8(file) : ev::null();
}

// __brokit_sqlite_serialize(db, name) -> an ArrayBuffer
Value js_serialize(Value, std::span<const Value> a) {
    Database& db = databaseAt(a);
    const std::string name = hasArg(a, 1) ? strAt(a, 1) : "main";
    const Working working(db);
    sqlite3_int64 size = 0;
    const std::unique_ptr<unsigned char, decltype(&sqlite3_free)> bytes(sqlite3_serialize(db.h, name.c_str(), &size, 0), &sqlite3_free);
    if (!bytes && size > 0) fail(db, SQLITE_NOMEM);
    if (!bytes && size < 0) refuse("ERR_SQLITE_ERROR", "unknown database " + name);
    return ev::createArrayBuffer(std::span<const uint8_t>(bytes.get(), bytes ? static_cast<size_t>(size) : 0));
}

// __brokit_sqlite_deserialize(db, bytes, name, readOnly): the database is a
// copy of the bytes from now on
Value js_deserialize(Value, std::span<const Value> a) {
    Database& db = databaseAt(a);
    const uint8_t* bytes = nullptr;
    size_t size = 0;
    if (!bufferBytes(argAt(a, 1), &bytes, &size)) return ev::throwTypeError("The \"buffer\" argument must be a Uint8Array");
    const std::string name = hasArg(a, 2) ? strAt(a, 2) : "main";
    if (db.busy) refuse("ERR_INVALID_STATE", "The database is running a statement and cannot be replaced");
    const Working working(db);
    auto* copy = static_cast<unsigned char*>(sqlite3_malloc64(size ? size : 1));
    if (!copy) fail(db, SQLITE_NOMEM);
    if (size) std::memcpy(copy, bytes, size);
    const unsigned how = SQLITE_DESERIALIZE_FREEONCLOSE | (boolAt(a, 3) ? SQLITE_DESERIALIZE_READONLY : SQLITE_DESERIALIZE_RESIZEABLE);
    // (It ATTACHes a database of its own, no file. It frees the copy when it
    // fails, too.)
    sqlite3_set_authorizer(db.h, nullptr, nullptr);
    const int rc = sqlite3_deserialize(db.h, name.c_str(), copy, static_cast<sqlite3_int64>(size), static_cast<sqlite3_int64>(size), how);
    sqlite3_set_authorizer(db.h, authorize, &db);
    if (rc != SQLITE_OK) fail(db, rc);
    return ev::undefined();
}

} // namespace

Database& databaseAt(std::span<const Value> args) {
    const auto it = databases().find(i32At(args, 0));
    if (it == databases().end()) refuse("ERR_INVALID_STATE", "Database is not open");
    return *it->second;
}

Working::Working(Database& db) : db_(db) {
    if (!db.busy++) {
        db.hasThrown = false;
        db.thrown.set(ev::undefined());
        db.refusal.clear();
    }
}

void refuse(const char* code, const std::string& message) {
    ev::throwValue(newAccessError(message, code));
}

void failWith(sqlite3* h, int rc) {
    int code = h ? sqlite3_extended_errcode(h) : rc;
    if ((code & 0xff) != (rc & 0xff)) code = rc;
    const std::string message = h && code == sqlite3_extended_errcode(h) ? sqlite3_errmsg(h) : sqlite3_errstr(rc);
    ObjectBuilder error(newAccessError(message, "ERR_SQLITE_ERROR"));
    error.set("errcode", code);
    error.set("errstr", sqlite3_errstr(code));
    ev::throwValue(error.get());
}

void fail(Database& db, int rc) {
    if (db.hasThrown) {
        const Value thrown = db.thrown.get();
        db.hasThrown = false;
        db.thrown.set(ev::undefined());
        db.refusal.clear();
        ev::throwValue(thrown);
    }
    if (!db.refusal.empty()) {
        const std::string refusal = std::move(db.refusal);
        db.refusal.clear();
        refuse(kFsDeniedCode, refusal);
    }
    failWith(db.h, rc);
}

// ── Values ───────────────────────────────────────────────────────────────────

Cell cellOf(sqlite3_stmt* s, int column) {
    Cell c;
    c.type = sqlite3_column_type(s, column);
    if (c.type == SQLITE_INTEGER) c.integer = sqlite3_column_int64(s, column);
    else if (c.type == SQLITE_FLOAT) c.real = sqlite3_column_double(s, column);
    else if (c.type != SQLITE_NULL) {
        c.bytes = c.type == SQLITE_TEXT ? static_cast<const void*>(sqlite3_column_text(s, column)) : sqlite3_column_blob(s, column);
        c.size = c.bytes ? static_cast<size_t>(sqlite3_column_bytes(s, column)) : 0;
    }
    return c;
}

Cell cellOf(sqlite3_value* v) {
    Cell c;
    c.type = sqlite3_value_type(v);
    if (c.type == SQLITE_INTEGER) c.integer = sqlite3_value_int64(v);
    else if (c.type == SQLITE_FLOAT) c.real = sqlite3_value_double(v);
    else if (c.type != SQLITE_NULL) {
        c.bytes = c.type == SQLITE_TEXT ? static_cast<const void*>(sqlite3_value_text(v)) : sqlite3_value_blob(v);
        c.size = c.bytes ? static_cast<size_t>(sqlite3_value_bytes(v)) : 0;
    }
    return c;
}

Value bigInt(int64_t v) {
    const Value text = ev::fromUtf8(std::to_string(v));
    const ev::CallResult r = ev::call(ev::globalValue("BigInt").value, ev::undefined(), std::span<const Value>(&text, 1));
    return r.thrown ? ev::throwValue(r.value) : r.value;
}

Value toJs(const Cell& c, uint32_t flags) {
    constexpr int64_t kMostExact = 9007199254740991;
    switch (c.type) {
    case SQLITE_INTEGER:
        if (flags & kBigInts) return bigInt(c.integer);
        if ((flags & kExact) && (c.integer > kMostExact || c.integer < -kMostExact))
            refuse("ERR_OUT_OF_RANGE", "Value is too large to be represented as a JavaScript number: " + std::to_string(c.integer));
        return ev::fromDouble(static_cast<double>(c.integer));
    case SQLITE_FLOAT: return ev::fromDouble(c.real);
    case SQLITE_TEXT: return ev::fromUtf8(std::string_view(c.size ? static_cast<const char*>(c.bytes) : "", c.size));
    case SQLITE_BLOB: {
        const Value whole = ev::createArrayBuffer(std::span<const uint8_t>(static_cast<const uint8_t*>(c.bytes), c.size));
        if (flags & kBuffers) {
            const Value buffer = ev::globalValue("Buffer").value;
            if (ev::isFunction(buffer)) {
                const ev::CallResult r = ev::call(ev::getProperty(buffer, "from"), buffer, std::span<const Value>(&whole, 1));
                return r.thrown ? ev::throwValue(r.value) : r.value;
            }
        }
        return ev::createTypedArrayView(ev::elements::Uint8, whole, 0, static_cast<uint32_t>(c.size));
    }
    default: return ev::null();
    }
}

bool integerOf(Value v, int64_t& out) {
    if (ev::isNumber(v)) {
        const double d = ev::toDouble(v);
        if (!(std::fabs(d) <= 9007199254740991.0) || std::floor(d) != d) return false;
        out = static_cast<int64_t>(d);
        return true;
    }
    if (!ev::isBigInt(v)) return false;
    const std::string text = ev::toUtf8(v);
    errno = 0;
    out = std::strtoll(text.c_str(), nullptr, 10);
    if (errno == ERANGE) refuse("ERR_INVALID_ARG_VALUE", "BigInt value is too large for SQLite: it has 64 bits");
    return true;
}

} // namespace sqlite

void installSqlite() {
    using namespace sqlite;
    ev::registerFunction("__brokit_sqlite_open", js_open, 3);
    ev::registerFunction("__brokit_sqlite_close", js_close, 1);
    ev::registerFunction("__brokit_sqlite_exec", js_exec, 2);
    ev::registerFunction("__brokit_sqlite_authorizer", js_authorizer, 2);
    ev::registerFunction("__brokit_sqlite_state", js_state, 1);
    ev::registerFunction("__brokit_sqlite_location", js_location, 2);
    ev::registerFunction("__brokit_sqlite_serialize", js_serialize, 2);
    ev::registerFunction("__brokit_sqlite_deserialize", js_deserialize, 4);
    installStatementNatives();
    installFunctionNatives();
    installBackupNatives();
}

void cleanupSqlite() {
    for (auto& [_, db] : sqlite::databases()) sqlite::close(*db);
    sqlite::databases().clear();
}

} // namespace brokit::api
