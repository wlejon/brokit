// The store under IndexedDB: one SQLite file a database, and what js/indexeddb.js
// and js/indexeddb_store.js, which are the API, call.
//
// A file has the database's schema as JSON (version, stores, indexes: written
// by the JavaScript half), each store's key generator, its records and its
// indexes' records, keys as bytes that sort as IndexedDB keys do
// (indexeddb_codec.h). A transaction is an SQLite transaction on a connection
// of its own: a reader sees the database as it was at its first read, a writer
// holds SQLite's one write lock, and what is not committed is rolled back,
// also by a crash.
//
// Realms on several threads share databases. The table below, under one lock,
// has every open connection of the process: who must hear of a version change,
// and which realm is opening or deleting a database, which only one does at a
// time.

#include "api/api.h"
#include "api/access_policy.h"
#include "api/arg_reader.h"
#include "api/indexeddb_codec.h"
#include "api/indexeddb_turns.h"
#include "api/object_builder.h"

#include "sqlite3.h"

#include <algorithm>
#include <filesystem>
#include <functional>
#include <map>
#include <memory>
#include <mutex>
#include <span>
#include <string>
#include <unordered_map>
#include <utility>
#include <vector>

namespace brokit::api {

namespace {

namespace fs = std::filesystem;
using Args = std::span<const Value>;
using Waker = std::function<void(std::function<void()>)>;

constexpr const char* kPrefix = "idb-";
constexpr const char* kSuffix = ".indexeddb";

// ---- SQLite ------------------------------------------------------------------

struct Conn {
    sqlite3* h = nullptr;
    std::unordered_map<std::string, sqlite3_stmt*> statements;

    Conn() = default;
    Conn(const Conn&) = delete;
    Conn& operator=(const Conn&) = delete;
    ~Conn() {
        for (auto& [_, s] : statements) sqlite3_finalize(s);
        if (h) sqlite3_close(h);
    }
};

[[noreturn]] void fail(sqlite3* h, int rc) {
    const char* name = rc == SQLITE_FULL ? "QuotaExceededError" : "UnknownError";
    const std::string why = std::string("IndexedDB: ") + (h ? sqlite3_errmsg(h) : sqlite3_errstr(rc));
    throwDOMException(why, name);
    ev::throwError(why);
}

void run(Conn& c, const char* sql) {
    const int rc = sqlite3_exec(c.h, sql, nullptr, nullptr, nullptr);
    if (rc != SQLITE_OK) fail(c.h, rc);
}

// A cached statement, reset when it goes out of scope. What is bound outlives
// it: a key's std::string, a value's buffer no JavaScript runs under.
class Query {
public:
    Query(Conn& c, const std::string& sql) : c_(c) {
        const auto it = c.statements.find(sql);
        if (it != c.statements.end()) {
            s_ = it->second;
            return;
        }
        const int rc = sqlite3_prepare_v2(c.h, sql.c_str(), -1, &s_, nullptr);
        if (rc != SQLITE_OK) fail(c.h, rc);
        c.statements.emplace(sql, s_);
    }
    ~Query() {
        sqlite3_reset(s_);
        sqlite3_clear_bindings(s_);
    }
    Query(const Query&) = delete;
    Query& operator=(const Query&) = delete;

    Query& integer(int64_t v) {
        sqlite3_bind_int64(s_, ++at_, v);
        return *this;
    }
    Query& bytes(const void* p, size_t n) {
        const int rc = n == 0 ? sqlite3_bind_zeroblob(s_, ++at_, 0)
                              : sqlite3_bind_blob64(s_, ++at_, p, n, SQLITE_STATIC);
        if (rc != SQLITE_OK) fail(c_.h, rc);
        return *this;
    }
    Query& bytes(const std::string& s) { return bytes(s.data(), s.size()); }
    Query& text(const std::string& s) {
        sqlite3_bind_text(s_, ++at_, s.data(), static_cast<int>(s.size()), SQLITE_STATIC);
        return *this;
    }
    bool row() {
        const int rc = sqlite3_step(s_);
        if (rc == SQLITE_ROW) return true;
        if (rc != SQLITE_DONE) fail(c_.h, rc);
        return false;
    }
    void done() {
        while (row()) {}
    }
    int64_t integerAt(int i) { return sqlite3_column_int64(s_, i); }
    std::string_view bytesAt(int i) {
        const void* p = sqlite3_column_blob(s_, i);
        return {static_cast<const char*>(p), p ? static_cast<size_t>(sqlite3_column_bytes(s_, i)) : 0};
    }

private:
    Conn& c_;
    sqlite3_stmt* s_ = nullptr;
    int at_ = 0;
};

const char* const kSchema =
    "CREATE TABLE IF NOT EXISTS meta(name TEXT PRIMARY KEY, value TEXT);"
    "CREATE TABLE IF NOT EXISTS gen(store INTEGER PRIMARY KEY, next INTEGER);"
    "CREATE TABLE IF NOT EXISTS rec(id INTEGER PRIMARY KEY, store INTEGER, key BLOB, value BLOB,"
    " UNIQUE(store, key));"
    "CREATE TABLE IF NOT EXISTS idx(ix INTEGER, key BLOB, pk BLOB, store INTEGER,"
    " PRIMARY KEY(ix, key, pk)) WITHOUT ROWID;"
    "CREATE INDEX IF NOT EXISTS idx_pk ON idx(store, pk);";

fs::path toPath(const std::string& utf8) { return fs::path(std::u8string(utf8.begin(), utf8.end())); }

std::unique_ptr<Conn> connect(const std::string& path, bool create) {
    if (create) {
        std::error_code ec;
        const fs::path parent = toPath(path).parent_path();
        if (!parent.empty()) fs::create_directories(parent, ec);
    }
    auto c = std::make_unique<Conn>();
    const int flags = SQLITE_OPEN_READWRITE | (create ? SQLITE_OPEN_CREATE : 0);
    const int rc = sqlite3_open_v2(path.c_str(), &c->h, flags, nullptr);
    if (rc != SQLITE_OK) fail(c->h, rc);
    sqlite3_busy_timeout(c->h, 5000);
    if (create) {
        run(*c, "PRAGMA journal_mode=WAL");
        run(*c, kSchema);
    }
    run(*c, "PRAGMA synchronous=NORMAL");
    return c;
}

std::string metaValue(Conn& c, const std::string& name) {
    Query q(c, "SELECT CAST(value AS BLOB) FROM meta WHERE name=?");
    q.text(name);
    return q.row() ? std::string(q.bytesAt(0)) : std::string();
}

void setMeta(Conn& c, const std::string& name, const std::string& value) {
    Query q(c, "INSERT OR REPLACE INTO meta(name, value) VALUES(?, ?)");
    q.text(name).text(value).done();
}

// ---- where databases are -----------------------------------------------------

thread_local std::string t_folder;
thread_local bool t_folderSet = false;
thread_local IndexedDBPathResolver t_folderResolver;

std::string resolvedHostFolder() {
    if (t_folderResolver) {
        if (std::string f = t_folderResolver(); !f.empty()) return f;
    }
    return t_folderSet ? t_folder : std::string();
}
std::string folderPath() {
    const std::string f = resolvedHostFolder();
    return f.empty() ? std::string(".") : f;
}

// A name is any string: percent-encoded, so that nothing in it is a separator
// or a device, and with its capitals encoded too, since a file system may not
// tell them apart. A long one is cut, and told from others by its hash.
std::string fileOf(const std::string& name) {
    static const char* const kHex = "0123456789ABCDEF";
    std::string enc;
    uint64_t hash = 1469598103934665603ull;
    for (const char ch : name) {
        const auto c = static_cast<unsigned char>(ch);
        hash = (hash ^ c) * 1099511628211ull;
        if ((c >= 'a' && c <= 'z') || (c >= '0' && c <= '9') || c == '-' || c == '_' || c == '.') {
            enc += ch;
        } else {
            enc += '%';
            enc += kHex[c >> 4];
            enc += kHex[c & 15];
        }
    }
    if (enc.size() > 120) {
        enc.resize(100);
        enc += '~';
        for (int shift = 60; shift >= 0; shift -= 4) enc += kHex[(hash >> shift) & 15];
    }
    std::string base = folderPath();
    if (base.back() != '/' && base.back() != '\\') base += '/';
    return base + kPrefix + enc + kSuffix;
}

bool fileExists(const std::string& path) {
    std::error_code ec;
    return fs::exists(toPath(path), ec);
}

// The databases of the folder the host set are the app's own storage, as its
// localStorage is; in the working directory they are files like any other.
void askAccess(const std::string& path) {
    if (!resolvedHostFolder().empty()) return;
    if (const std::string r = fsRefusal(path, FsAccess::Write); !r.empty()) throwFsDenied(r, path);
}

// ---- the process's open connections --------------------------------------------

struct Opened {
    int id = 0;
    uint64_t realm = 0;
    bool told = true;      // it has heard of the last version change
    double oldVersion = 0;
    double newVersion = 0;  // -1: the database is to be deleted
};

struct Shared {
    uint64_t opener = 0;  // the realm opening or deleting it now
    std::vector<Opened> open;
};

std::mutex g_mu;
std::unordered_map<std::string, Shared> g_shared;
std::unordered_map<uint64_t, Waker> g_wakers;
uint64_t g_nextRealm = 1;
int g_nextId = 1;

struct Db {
    std::string name;
    std::string path;
    uint64_t realm = 0;
    std::vector<std::unique_ptr<Conn>> idle;
};

struct Txn {
    int db = 0;
    std::unique_ptr<Conn> conn;
};

struct Local {
    std::unordered_map<int, Db> dbs;
    std::unordered_map<int, Txn> txns;
    std::map<uint64_t, ev::Persistent> kicks;  // by realm: its pump's way in
    std::map<uint64_t, ev::Realm*> realms;     // the JavaScript realm of each number
    Waker nextWaker;
};
// Never destroyed: a thread's end does not say whether its heap, which the
// functions kept here are roots of, is gone before this would be.
thread_local Local& t_local = *new Local;

void pumpRealm(uint64_t realm) {
    const auto it = t_local.kicks.find(realm);
    if (it == t_local.kicks.end() || !ev::isFunction(it->second.get())) return;
    ev::call(it->second.get(), ev::undefined(), {});
}

// Has every other realm look again.
void wakeOthers(uint64_t realm) {
    std::vector<std::pair<uint64_t, Waker>> wakers;
    {
        const std::lock_guard lock(g_mu);
        for (const auto& [id, w] : g_wakers) {
            if (id != realm && w) wakers.emplace_back(id, w);
        }
    }
    for (const auto& [id, w] : wakers) w([id = id] { pumpRealm(id); });
}

Db& dbAt(int id) {
    const auto it = t_local.dbs.find(id);
    if (it == t_local.dbs.end()) {
        throwDOMException("the database connection is closed", "InvalidStateError");
        ev::throwError("the database connection is closed");
    }
    return it->second;
}

Conn& connAt(Value txn) {
    const auto it = t_local.txns.find(saturateI32(ev::toDouble(txn)));
    if (it == t_local.txns.end()) {
        throwDOMException("the transaction has ended", "TransactionInactiveError");
        ev::throwError("the transaction has ended");
    }
    return *it->second.conn;
}

void forget(const std::string& path, int id) {
    const std::lock_guard lock(g_mu);
    const auto it = g_shared.find(path);
    if (it == g_shared.end()) return;
    std::erase_if(it->second.open, [id](const Opened& o) { return o.id == id; });
    if (it->second.open.empty() && it->second.opener == 0) g_shared.erase(it);
}

void closeDb(int id) {
    const auto it = t_local.dbs.find(id);
    if (it == t_local.dbs.end()) return;
    std::erase_if(t_local.txns, [id](const auto& t) { return t.second.db == id; });
    const std::string path = it->second.path;
    const uint64_t realm = it->second.realm;
    t_local.dbs.erase(it);
    forget(path, id);
    wakeOthers(realm);
}

void releaseOpener(uint64_t realm, const std::string* path) {
    {
        const std::lock_guard lock(g_mu);
        for (auto it = g_shared.begin(); it != g_shared.end();) {
            if (it->second.opener == realm && (!path || it->first == *path)) it->second.opener = 0;
            it = it->second.opener == 0 && it->second.open.empty() ? g_shared.erase(it) : std::next(it);
        }
    }
    wakeOthers(realm);
}

void closeRealm(uint64_t realm) {
    std::vector<int> ids;
    for (const auto& [id, db] : t_local.dbs) {
        if (db.realm == realm) ids.push_back(id);
    }
    for (const int id : ids) closeDb(id);
    releaseOpener(realm, nullptr);
}

// A realm is being destroyed: its connections close and it is not woken again.
void forgetRealm(ev::Realm* realm) {
    std::vector<uint64_t> gone;
    for (const auto& [id, r] : t_local.realms) {
        if (r == realm) gone.push_back(id);
    }
    for (const uint64_t id : gone) {
        closeRealm(id);
        t_local.realms.erase(id);
        t_local.kicks.erase(id);
        idb::forgetSettle(id);
        const std::lock_guard lock(g_mu);
        g_wakers.erase(id);
    }
}

// ---- ranges --------------------------------------------------------------------
//
// A place between two records, in the order (key, primary key). Every
// constraint on what a request reads is one: records after a cut, records
// before a cut; of several, the tightest is the only one asked of SQLite.

struct Cut {
    enum At { BeforeKey, BeforeRecord, AfterRecord, AfterKey };
    bool set = false;
    At at = BeforeKey;
    std::string key;
    std::string pk;

    static int compare(const Cut& a, const Cut& b) {
        if (const int k = a.key.compare(b.key); k != 0) return k;
        const auto side = [](const Cut& c) { return c.at == BeforeKey ? 0 : c.at == AfterKey ? 2 : 1; };
        if (side(a) != side(b)) return side(a) - side(b);
        if (side(a) != 1) return 0;
        if (const int p = a.pk.compare(b.pk); p != 0) return p;
        return static_cast<int>(a.at) - static_cast<int>(b.at);
    }
};

struct Range {
    Cut lower, upper;

    void after(Cut c) {
        c.set = true;
        if (!lower.set || Cut::compare(c, lower) > 0) lower = std::move(c);
    }
    void before(Cut c) {
        c.set = true;
        if (!upper.set || Cut::compare(c, upper) < 0) upper = std::move(c);
    }
    // `args` from `i`: lower, upper (undefined for none), lowerOpen, upperOpen.
    void bounds(Args args, size_t i) {
        if (ev::isString(argAt(args, i))) {
            after({true, boolAt(args, i + 2) ? Cut::AfterKey : Cut::BeforeKey, idb::bytesOfString(args[i]), {}});
        }
        if (ev::isString(argAt(args, i + 1))) {
            before({true, boolAt(args, i + 3) ? Cut::BeforeKey : Cut::AfterKey, idb::bytesOfString(args[i + 1]), {}});
        }
    }
    std::string where() const {
        std::string sql;
        if (lower.set) {
            sql += lower.at == Cut::BeforeKey      ? " AND key>=?"
                   : lower.at == Cut::BeforeRecord ? " AND (key,pk)>=(?,?)"
                   : lower.at == Cut::AfterRecord  ? " AND (key,pk)>(?,?)"
                                                   : " AND key>?";
        }
        if (upper.set) {
            sql += upper.at == Cut::BeforeKey      ? " AND key<?"
                   : upper.at == Cut::BeforeRecord ? " AND (key,pk)<(?,?)"
                   : upper.at == Cut::AfterRecord  ? " AND (key,pk)<=(?,?)"
                                                   : " AND key<=?";
        }
        return sql;
    }
    void bind(Query& q) const {
        for (const Cut* c : {&lower, &upper}) {
            if (!c->set) continue;
            q.bytes(c->key);
            if (c->at == Cut::BeforeRecord || c->at == Cut::AfterRecord) q.bytes(c->pk);
        }
    }
};

enum Direction { Next = 0, NextUnique = 1, Prev = 2, PrevUnique = 3 };

// key, primary key and value of a range's records in a direction, at most
// `limit` of them (0: all).
struct Selection {
    int64_t store = 0;
    int64_t index = 0;  // 0: the store itself
    Range range;
    int direction = Next;
    int64_t limit = 0;
    bool value = true;

    std::string sql() const {
        const std::string order = direction >= Prev ? " DESC" : "";
        if (index == 0) {
            return std::string("SELECT key, key, ") + (value ? "value" : "NULL") + " FROM rec WHERE store=?" +
                   range.where() + " ORDER BY key" + order + " LIMIT ?";
        }
        const bool unique = direction == NextUnique || direction == PrevUnique;
        const std::string inner =
            unique ? "SELECT key, MIN(pk) AS pk FROM idx WHERE ix=?" + range.where() + " GROUP BY key ORDER BY key" +
                         order + " LIMIT ?"
                   : "SELECT key, pk FROM idx WHERE ix=?" + range.where() + " ORDER BY key" + order + ", pk" + order +
                         " LIMIT ?";
        if (!value) return inner;
        return "SELECT i.key, i.pk, r.value FROM (" + inner + ") i CROSS JOIN rec r ON r.store=? AND r.key=i.pk" +
               " ORDER BY i.key" + order + ", i.pk" + order;
    }
    void bind(Query& q) const {
        q.integer(index == 0 ? store : index);
        range.bind(q);
        q.integer(limit > 0 ? limit : -1);
        if (index != 0 && value) q.integer(store);
    }
};

Value readValue(std::string_view bytes) {
    return idb::deserialize(reinterpret_cast<const uint8_t*>(bytes.data()), bytes.size());
}

enum Want { WantKey = 1, WantPrimary = 2, WantValue = 4, WantRawPrimary = 8 };

// scan(txn, store, index, lower, upper, lowerOpen, upperOpen, direction, limit, want)
// The wanted parts of each record, one after another.
Value scan(Value, Args a) {
    Conn& c = connAt(argAt(a, 0));
    Selection s;
    s.store = i64At(a, 1);
    s.index = i64At(a, 2);
    s.range.bounds(a, 3);
    s.direction = i32At(a, 7);
    s.limit = i64At(a, 8);
    const int want = i32At(a, 9);
    s.value = (want & WantValue) != 0;
    ArrayBuilder out;
    Query q(c, s.sql());
    s.bind(q);
    while (q.row()) {
        if (want & WantKey) out.push(idb::keyToValue(q.bytesAt(0)));
        if (want & WantPrimary) out.push(idb::keyToValue(q.bytesAt(1)));
        if (want & WantRawPrimary) out.push(idb::bytesToString(q.bytesAt(1)));
        if (want & WantValue) out.push(readValue(q.bytesAt(2)));
    }
    return out.get();
}

// seek(txn, store, index, lower, upper, lowerOpen, upperOpen, direction, key,
//      primaryKey, targetKey, targetPrimaryKey, count, value)
// Where a cursor at (key, primaryKey) goes: [key, primaryKey, value], or null.
Value seek(Value, Args a) {
    Conn& c = connAt(argAt(a, 0));
    Selection s;
    s.store = i64At(a, 1);
    s.index = i64At(a, 2);
    s.direction = i32At(a, 7);
    s.limit = 1;
    s.value = false;
    Range range;
    range.bounds(a, 3);
    const bool back = s.direction >= Prev;
    const bool unique = s.direction == NextUnique || s.direction == PrevUnique;
    if (ev::isString(argAt(a, 10))) {
        const std::string key = idb::bytesOfString(a[10]);
        const bool exact = ev::isString(argAt(a, 11)) && s.index != 0;
        const std::string pk = exact ? idb::bytesOfString(a[11]) : std::string();
        if (back) range.before({true, exact ? Cut::AfterRecord : Cut::AfterKey, key, pk});
        else range.after({true, exact ? Cut::BeforeRecord : Cut::BeforeKey, key, pk});
    }
    bool placed = ev::isString(argAt(a, 8));
    std::string key = placed ? idb::bytesOfString(a[8]) : std::string();
    std::string pk = placed ? idb::bytesOfString(argAt(a, 9)) : std::string();
    for (int64_t left = std::max<int64_t>(1, i64At(a, 12)); left > 0; --left) {
        s.range = range;
        if (placed) {
            const bool byRecord = s.index != 0 && !unique;
            if (back) s.range.before({true, byRecord ? Cut::BeforeRecord : Cut::BeforeKey, key, pk});
            else s.range.after({true, byRecord ? Cut::AfterRecord : Cut::AfterKey, key, pk});
        }
        Query q(c, s.sql());
        s.bind(q);
        if (!q.row()) return ev::null();
        key = std::string(q.bytesAt(0));
        pk = std::string(q.bytesAt(1));
        placed = true;
    }
    ArrayBuilder out;
    out.push(idb::bytesToString(key));
    out.push(idb::bytesToString(pk));
    if (boolAt(a, 13)) {
        Query q(c, "SELECT value FROM rec WHERE store=? AND key=?");
        q.integer(s.store).bytes(pk);
        out.push(q.row() ? readValue(q.bytesAt(0)) : ev::undefined());
    }
    return out.get();
}

// count(txn, store, index, lower, upper, lowerOpen, upperOpen)
Value countRecords(Value, Args a) {
    Conn& c = connAt(argAt(a, 0));
    const int64_t index = i64At(a, 2);
    Range r;
    r.bounds(a, 3);
    Query q(c, (index == 0 ? "SELECT COUNT(*) FROM rec WHERE store=?" : "SELECT COUNT(*) FROM idx WHERE ix=?") +
                   r.where());
    q.integer(index == 0 ? i64At(a, 1) : index);
    r.bind(q);
    q.row();
    return ev::fromDouble(static_cast<double>(q.integerAt(0)));
}

// ---- writes ----------------------------------------------------------------------

struct IndexEntry {
    int64_t index = 0;
    bool unique = false;
    std::string key;
};

// `list`: index, unique, key, over and over.
std::vector<IndexEntry> indexEntries(Value list) {
    std::vector<IndexEntry> out;
    if (!ev::isObject(list)) return out;
    const ev::Persistent root(list);
    const uint32_t n = saturateU32(ev::toDouble(ev::getProperty(root.get(), "length")));
    for (uint32_t i = 0; i + 2 < n; i += 3) {
        IndexEntry e;
        e.index = saturateI64(ev::toDouble(ev::getElement(root.get(), i)));
        e.unique = ev::toBool(ev::getElement(root.get(), i + 1));
        e.key = idb::bytesOfString(ev::getElement(root.get(), i + 2));
        out.push_back(std::move(e));
    }
    return out;
}

// The first entry of a unique index another record already has, or 0.
int64_t violated(Conn& c, const std::vector<IndexEntry>& entries, const std::string& pk) {
    for (const IndexEntry& e : entries) {
        if (!e.unique) continue;
        Query q(c, "SELECT 1 FROM idx WHERE ix=? AND key=? AND pk<>? LIMIT 1");
        if (q.integer(e.index).bytes(e.key).bytes(pk).row()) return e.index;
    }
    return 0;
}

void addEntries(Conn& c, int64_t store, const std::vector<IndexEntry>& entries, const std::string& pk) {
    for (const IndexEntry& e : entries) {
        Query q(c, "INSERT OR REPLACE INTO idx(ix, key, pk, store) VALUES(?, ?, ?, ?)");
        q.integer(e.index).bytes(e.key).bytes(pk).integer(store).done();
    }
}

// put(txn, store, key, value, noOverwrite, entries): 0; -1 when the key is
// taken; the index whose uniqueness it would break. Nothing is written then.
Value put(Value, Args a) {
    Conn& c = connAt(argAt(a, 0));
    const int64_t store = i64At(a, 1);
    const std::string key = idb::bytesOfString(argAt(a, 2));
    const std::vector<IndexEntry> entries = indexEntries(argAt(a, 5));
    if (boolAt(a, 4)) {
        Query q(c, "SELECT 1 FROM rec WHERE store=? AND key=?");
        if (q.integer(store).bytes(key).row()) return ev::fromDouble(-1);
    }
    if (const int64_t ix = violated(c, entries, key); ix != 0) return ev::fromDouble(static_cast<double>(ix));
    Query(c, "DELETE FROM idx WHERE store=? AND pk=?").integer(store).bytes(key).done();
    {
        const auto value = ev::arrayBufferInfo(argAt(a, 3));  // nothing allocates until it is written
        Query q(c, "INSERT INTO rec(store, key, value) VALUES(?, ?, ?)"
                   " ON CONFLICT(store, key) DO UPDATE SET value=excluded.value");
        q.integer(store).bytes(key).bytes(value.data, value.byteLength).done();
    }
    addEntries(c, store, entries, key);
    return ev::fromDouble(0);
}

// index(txn, store, primaryKey, entries): false when one breaks uniqueness.
Value addIndexEntries(Value, Args a) {
    Conn& c = connAt(argAt(a, 0));
    const std::string pk = idb::bytesOfString(argAt(a, 2));
    const std::vector<IndexEntry> entries = indexEntries(argAt(a, 3));
    if (violated(c, entries, pk) != 0) return ev::fromBool(false);
    addEntries(c, i64At(a, 1), entries, pk);
    return ev::fromBool(true);
}

// remove(txn, store, lower, upper, lowerOpen, upperOpen)
Value removeRecords(Value, Args a) {
    Conn& c = connAt(argAt(a, 0));
    const int64_t store = i64At(a, 1);
    Range r;
    r.bounds(a, 2);
    {
        Query q(c, "DELETE FROM idx WHERE store=?1 AND pk IN (SELECT key FROM rec WHERE store=?1" + r.where() + ")");
        q.integer(store);
        r.bind(q);
        q.done();
    }
    Query q(c, "DELETE FROM rec WHERE store=?" + r.where());
    q.integer(store);
    r.bind(q);
    q.done();
    return ev::undefined();
}

// dropStore(txn, store), dropIndex(txn, index)
Value dropStore(Value, Args a) {
    Conn& c = connAt(argAt(a, 0));
    for (const char* sql : {"DELETE FROM idx WHERE store=?", "DELETE FROM rec WHERE store=?",
                            "DELETE FROM gen WHERE store=?"}) {
        Query(c, sql).integer(i64At(a, 1)).done();
    }
    return ev::undefined();
}

Value dropIndex(Value, Args a) {
    Query(connAt(argAt(a, 0)), "DELETE FROM idx WHERE ix=?").integer(i64At(a, 1)).done();
    return ev::undefined();
}

// generator(txn, store): the next key it makes. setGenerator(txn, store, next)
Value generator(Value, Args a) {
    Query q(connAt(argAt(a, 0)), "SELECT next FROM gen WHERE store=?");
    q.integer(i64At(a, 1));
    return ev::fromDouble(q.row() ? static_cast<double>(q.integerAt(0)) : 1);
}

Value setGenerator(Value, Args a) {
    Query q(connAt(argAt(a, 0)), "INSERT OR REPLACE INTO gen(store, next) VALUES(?, ?)");
    q.integer(i64At(a, 1)).integer(i64At(a, 2)).done();
    return ev::undefined();
}

Value setSchema(Value, Args a) {
    setMeta(connAt(argAt(a, 0)), "schema", strAt(a, 1));
    return ev::undefined();
}

// ---- transactions ------------------------------------------------------------------

// begin(db, write, strict): the transaction, or 0 while another connection of
// the machine is writing.
Value begin(Value, Args a) {
    const int id = i32At(a, 0);
    Db& db = dbAt(id);
    const bool write = boolAt(a, 1);
    std::unique_ptr<Conn> c;
    if (db.idle.empty()) {
        c = connect(db.path, false);
    } else {
        c = std::move(db.idle.back());
        db.idle.pop_back();
    }
    if (write) {
        run(*c, boolAt(a, 2) ? "PRAGMA synchronous=FULL" : "PRAGMA synchronous=NORMAL");
        sqlite3_busy_timeout(c->h, 0);
        const int rc = sqlite3_exec(c->h, "BEGIN IMMEDIATE", nullptr, nullptr, nullptr);
        sqlite3_busy_timeout(c->h, 5000);
        if ((rc & 0xFF) == SQLITE_BUSY) {
            db.idle.push_back(std::move(c));
            return ev::fromDouble(0);
        }
        if (rc != SQLITE_OK) fail(c->h, rc);
    } else {
        run(*c, "BEGIN");
        // The snapshot is taken by the first read, so it is made here.
        Query(*c, "SELECT 1 FROM meta LIMIT 1").done();
    }
    int txn;
    {
        const std::lock_guard lock(g_mu);
        txn = g_nextId++;
    }
    t_local.txns.emplace(txn, Txn{id, std::move(c)});
    return ev::fromDouble(txn);
}

void endTxn(int txn, bool commit) {
    const auto it = t_local.txns.find(txn);
    if (it == t_local.txns.end()) return;
    Txn t = std::move(it->second);
    t_local.txns.erase(it);
    int rc = SQLITE_OK;
    std::string why;
    if (commit) {
        rc = sqlite3_exec(t.conn->h, "COMMIT", nullptr, nullptr, nullptr);
        if (rc != SQLITE_OK) why = sqlite3_errmsg(t.conn->h);
    }
    if (!commit || rc != SQLITE_OK) sqlite3_exec(t.conn->h, "ROLLBACK", nullptr, nullptr, nullptr);
    const auto db = t_local.dbs.find(t.db);
    if (db != t_local.dbs.end()) db->second.idle.push_back(std::move(t.conn));
    if (rc != SQLITE_OK) throwDOMException("IndexedDB: " + why, rc == SQLITE_FULL ? "QuotaExceededError" : "UnknownError");
}

// ---- databases -----------------------------------------------------------------------

// open(name) -> [connection, schema]. The caller is the database's opener.
Value openDb(uint64_t realm, Args a) {
    const std::string name = strAt(a, 0);
    const std::string path = fileOf(name);
    askAccess(path);
    std::error_code ec;
    fs::create_directories(toPath(folderPath()), ec);
    std::unique_ptr<Conn> c = connect(path, true);
    if (metaValue(*c, "name") != name) setMeta(*c, "name", name);
    const std::string schema = metaValue(*c, "schema");

    int id;
    {
        const std::lock_guard lock(g_mu);
        id = g_nextId++;
        g_shared[path].open.push_back({id, realm, true, 0, 0});
    }
    Db db;
    db.name = name;
    db.path = path;
    db.realm = realm;
    db.idle.push_back(std::move(c));
    t_local.dbs.emplace(id, std::move(db));

    ArrayBuilder out;
    out.push(static_cast<double>(id));
    out.push(schema);
    return out.get();
}

// announce(connection, oldVersion, newVersion | null): how many other
// connections of the process there are. Each is told by its own realm.
Value announce(Value, Args a) {
    const int id = i32At(a, 0);
    const Db& db = dbAt(id);
    size_t others = 0;
    {
        const std::lock_guard lock(g_mu);
        for (Opened& o : g_shared[db.path].open) {
            if (o.id == id) continue;
            ++others;
            o.told = false;
            o.oldVersion = numAt(a, 1);
            o.newVersion = ev::isNumber(argAt(a, 2)) ? numAt(a, 2) : -1;
        }
    }
    if (others) wakeOthers(db.realm);
    return ev::fromDouble(static_cast<double>(others));
}

// others(connection, untold): the other open connections, or those of them
// not told yet.
Value others(Value, Args a) {
    const int id = i32At(a, 0);
    const Db& db = dbAt(id);
    const bool untold = boolAt(a, 1);
    const std::lock_guard lock(g_mu);
    const auto& open = g_shared[db.path].open;
    return ev::fromDouble(static_cast<double>(std::count_if(open.begin(), open.end(), [&](const Opened& o) {
        return o.id != id && (!untold || !o.told);
    })));
}

// changes() -> connection, oldVersion, newVersion | null, ... of this realm's
// connections that have a version change to hear of, which counts as heard
// once told(connection) is called.
Value changes(uint64_t realm) {
    std::vector<Opened> pending;
    {
        const std::lock_guard lock(g_mu);
        for (const auto& [_, s] : g_shared) {
            for (const Opened& o : s.open) {
                if (o.realm == realm && !o.told) pending.push_back(o);
            }
        }
    }
    if (pending.empty()) return ev::null();
    ArrayBuilder out;
    for (const Opened& o : pending) {
        out.push(static_cast<double>(o.id));
        out.push(o.oldVersion);
        out.push(o.newVersion < 0 ? ev::null() : ev::fromDouble(o.newVersion));
    }
    return out.get();
}

Value told(uint64_t realm, Args a) {
    const int id = i32At(a, 0);
    {
        const std::lock_guard lock(g_mu);
        for (auto& [_, s] : g_shared) {
            for (Opened& o : s.open) {
                if (o.id == id) o.told = true;
            }
        }
    }
    wakeOthers(realm);
    return ev::undefined();
}

// become(name): this realm is the database's opener, unless another is.
Value becomeOpener(uint64_t realm, Args a) {
    const std::string path = fileOf(strAt(a, 0));
    const std::lock_guard lock(g_mu);
    Shared& s = g_shared[path];
    if (s.opener != 0 && s.opener != realm) return ev::fromBool(false);
    s.opener = realm;
    return ev::fromBool(true);
}

Value removeDb(Value, Args a) {
    const std::string path = fileOf(strAt(a, 0));
    askAccess(path);
    std::error_code ec;
    fs::remove(toPath(path + "-wal"), ec);
    fs::remove(toPath(path + "-shm"), ec);
    fs::remove(toPath(path), ec);
    if (fileExists(path)) return throwDOMException("the database's file could not be removed: " + ec.message(), "UnknownError");
    return ev::undefined();
}

// list() -> name, schema, name, schema, ...
Value listDbs(Value, Args) {
    std::vector<std::pair<std::string, std::string>> found;
    std::error_code ec;
    for (fs::directory_iterator it(toPath(folderPath()), ec), end; !ec && it != end; it.increment(ec)) {
        const std::u8string u = it->path().generic_u8string();
        const std::string path(u.begin(), u.end());
        const std::string file = path.substr(path.rfind('/') + 1);
        if (!file.starts_with(kPrefix) || !file.ends_with(kSuffix)) continue;
        if (resolvedHostFolder().empty() && !fsRefusal(path, FsAccess::Read).empty()) continue;
        std::string name, schema;
        // One being made, or not a database, is not listed.
        const ev::CallResult r = ev::catchThrow([&]() -> Value {
            const std::unique_ptr<Conn> c = connect(path, false);
            name = metaValue(*c, "name");
            schema = metaValue(*c, "schema");
            return ev::undefined();
        });
        if (!r.thrown && !schema.empty()) found.emplace_back(std::move(name), std::move(schema));
    }
    std::sort(found.begin(), found.end());
    ArrayBuilder out;
    for (const auto& [name, schema] : found) {
        out.push(name);
        out.push(schema);
    }
    return out.get();
}

}  // namespace

void setIndexedDBWaker(Waker waker) { t_local.nextWaker = std::move(waker); }

void installIndexedDB() {
    // Installed again in the same realm: what the last one had open ends.
    if (const ev::Persistent was(ev::getGlobal("__brokit_idb_reset")); ev::isFunction(was.get())) {
        ev::call(was.get(), ev::undefined(), {});
    }

    uint64_t realm;
    const bool wakes = static_cast<bool>(t_local.nextWaker);
    {
        const std::lock_guard lock(g_mu);
        realm = g_nextRealm++;
        g_wakers[realm] = std::move(t_local.nextWaker);
    }
    t_local.nextWaker = nullptr;
    t_local.realms[realm] = ev::currentRealm();
    ev::addRealmDestroyHook(forgetRealm);

    ObjectBuilder n;
    n.set("wakes", wakes);
    n.def("onWake", 1, [realm](Value, Args a) {
        t_local.kicks[realm].set(argAt(a, 0));
        return ev::undefined();
    });
    n.def("reset", 0, [realm](Value, Args) {
        closeRealm(realm);
        return ev::undefined();
    });
    n.def("become", 1, [realm](Value, Args a) { return becomeOpener(realm, a); });
    n.def("release", 1, [realm](Value, Args a) {
        const std::string path = fileOf(strAt(a, 0));
        releaseOpener(realm, &path);
        return ev::undefined();
    });
    n.def("open", 1, [realm](Value, Args a) { return openDb(realm, a); });
    n.def("close", 1, [](Value, Args a) {
        closeDb(i32At(a, 0));
        return ev::undefined();
    });
    n.def("exists", 1, [](Value, Args a) { return ev::fromBool(fileExists(fileOf(strAt(a, 0)))); });
    n.def("removeDatabase", 1, removeDb);
    n.def("list", 0, listDbs);
    n.def("announce", 3, announce);
    n.def("others", 2, others);
    n.def("changes", 0, [realm](Value, Args) { return changes(realm); });
    n.def("told", 1, [realm](Value, Args a) { return told(realm, a); });

    n.def("begin", 3, begin);
    n.def("commit", 1, [](Value, Args a) {
        endTxn(i32At(a, 0), true);
        return ev::undefined();
    });
    n.def("rollback", 1, [](Value, Args a) {
        endTxn(i32At(a, 0), false);
        return ev::undefined();
    });
    n.def("setSchema", 2, setSchema);
    n.def("scan", 10, scan);
    n.def("seek", 14, seek);
    n.def("count", 7, countRecords);
    n.def("put", 6, put);
    n.def("index", 4, addIndexEntries);
    n.def("remove", 6, removeRecords);
    n.def("dropStore", 2, dropStore);
    n.def("dropIndex", 2, dropIndex);
    n.def("generator", 2, generator);
    n.def("setGenerator", 3, setGenerator);

    idb::addTurnFunctions(n, realm);

    const ev::Persistent native(n.get());
    ev::setProperty(ev::globalValue("globalThis").value, "__brokit_idb", native.get());
}

void setIndexedDBPath(const std::string& path) {
    t_folder = path;
    t_folderSet = !path.empty();
}

void setIndexedDBPathResolver(IndexedDBPathResolver resolver) {
    t_folderResolver = std::move(resolver);
}

void cleanupIndexedDB() {
    std::vector<uint64_t> realms;
    for (const auto& [id, _] : t_local.kicks) realms.push_back(id);
    for (const auto& [id, _] : t_local.realms)
        if (std::find(realms.begin(), realms.end(), id) == realms.end()) realms.push_back(id);
    for (const uint64_t id : realms) closeRealm(id);
    { const std::lock_guard lock(g_mu); for (const uint64_t id : realms) g_wakers.erase(id); }
    t_local.kicks.clear();
    t_local.realms.clear();
    t_folderResolver = nullptr;
    t_folder.clear();
    t_folderSet = false;
    idb::dropTurns();
}

}  // namespace brokit::api
