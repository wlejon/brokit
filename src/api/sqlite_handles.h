#pragma once

// What the sqlite natives share: this thread's databases, statements and
// backups, by number, and values between the two languages. sqlite.cpp has
// the databases, sqlite_statement.cpp the statements, sqlite_function.cpp the
// functions a program gives SQL. js/sqlite.js (node:sqlite) and
// js/better_sqlite3.js are what programs see.

#include "api/api.h"
#include "api/arg_reader.h"

#include "sqlite3.h"

#include <cstdint>
#include <span>
#include <string>

namespace brokit::api::sqlite {

/// How a call reads and binds: the `flags` of the natives.
enum Flags : uint32_t {
    kArrays = 1,      // rows as arrays
    kBigInts = 2,     // integers as BigInts
    kPluck = 4,       // a row is its first column
    kExpand = 8,      // a row is an object of objects, by table
    kExact = 16,      // an integer no number holds is an error, not rounded
    kBuffers = 32,    // blobs as Buffers, not Uint8Arrays
    kStrict = 64,     // every parameter has to be given, and no more
    kNoBare = 128     // named parameters are given with their prefix
};

struct Database {
    int id = 0;
    sqlite3* h = nullptr;
    int busy = 0;               // natives at work on it
    int stepping = 0;           // of those, the ones SQLite runs in
    ev::Persistent authorizer;  // a function, or undefined
    ev::Persistent thrown;      // what a function of the program's threw in SQL
    bool hasThrown = false;
    std::string refusal;        // what the host's access gate said of an ATTACH
};

struct Statement {
    int id = 0;
    Database* db = nullptr;
    sqlite3_stmt* h = nullptr;
    bool busy = false;
    uint32_t serial = 0;        // of its last run: an iterator of another is over
};

/// The database numbered args[0]; throws when it is not open.
Database& databaseAt(std::span<const Value> args);

/// Marks a database as at work: it cannot be closed.
class Working {
public:
    explicit Working(Database& db);
    ~Working() { --db_.busy; }
    Working(const Working&) = delete;
    Working& operator=(const Working&) = delete;

private:
    Database& db_;
};

/// Around each call that runs SQL.
class Stepping {
public:
    explicit Stepping(Database& db) : db_(db) { ++db_.stepping; }
    ~Stepping() { --db_.stepping; }
    Stepping(const Stepping&) = delete;
    Stepping& operator=(const Stepping&) = delete;

private:
    Database& db_;
};

/// The error of what just failed: what a function in it threw, the access
/// gate's refusal, or SQLite's own (code ERR_SQLITE_ERROR, errcode, errstr).
[[noreturn]] void fail(Database& db, int rc);
[[noreturn]] void failWith(sqlite3* h, int rc);
[[noreturn]] void refuse(const char* code, const std::string& message);

/// A value of SQL's, from a row or an argument.
struct Cell {
    int type = SQLITE_NULL;
    int64_t integer = 0;
    double real = 0;
    const void* bytes = nullptr;
    size_t size = 0;
};
Cell cellOf(sqlite3_stmt* s, int column);
Cell cellOf(sqlite3_value* v);
Value toJs(const Cell& cell, uint32_t flags);
Value bigInt(int64_t v);

/// `v` as SQL's: calls one of the sink's null(), integer(int64_t),
/// real(double), text(const std::string&), blob(const uint8_t*, size_t).
/// False for what is none of them. Throws for a BigInt over 64 bits.
bool integerOf(Value v, int64_t& out);
template <typename Sink>
bool toSql(Value v, Sink&& sink) {
    int64_t whole = 0;
    const uint8_t* bytes = nullptr;
    size_t size = 0;
    if (ev::isUndefined(v) || ev::isNull(v)) sink.null();
    else if (ev::isBool(v)) sink.integer(ev::toBool(v) ? 1 : 0);
    else if (integerOf(v, whole)) sink.integer(whole);
    else if (ev::isNumber(v)) sink.real(ev::toDouble(v));
    else if (ev::isString(v)) sink.text(ev::toUtf8(v));
    else if (bufferBytes(v, &bytes, &size)) sink.blob(bytes, size);
    else return false;
    return true;
}

void installStatementNatives();     // sqlite_statement.cpp
void finalizeStatements(Database& db);
void installFunctionNatives();      // sqlite_function.cpp
void installBackupNatives();        // sqlite_backup.cpp
void finishBackups(Database& db);

} // namespace brokit::api::sqlite
