// Copies of a database made while it is in use (sqlite_handles.h), some pages
// at a time.

#include "api/sqlite_handles.h"

#include "api/access_policy.h"
#include "api/object_builder.h"

#include <memory>
#include <unordered_map>

namespace brokit::api::sqlite {

namespace {

struct Backup {
    Database* db = nullptr;
    sqlite3* to = nullptr;
    sqlite3_backup* h = nullptr;
    ~Backup() {
        if (h) sqlite3_backup_finish(h);
        if (to) sqlite3_close(to);
    }
};

std::unordered_map<int, std::unique_ptr<Backup>>& backups() {
    thread_local std::unordered_map<int, std::unique_ptr<Backup>> map;
    return map;
}

// __brokit_sqlite_backup(db, source, path, target) -> its number
Value js_backup(Value, std::span<const Value> a) {
    Database& db = databaseAt(a);
    const std::string source = strAt(a, 1), target = strAt(a, 3);
    std::string path = strAt(a, 2);
    if (accessPolicyActive() && path.rfind("file:", 0) == 0) refuse(kFsDeniedCode, "A URI database path is not allowed under an access policy");
    path = resolveAssetPath(path);
    if (auto r = fsRefusal(path, FsAccess::Write); !r.empty()) return throwFsDenied(r, path);
    auto b = std::make_unique<Backup>();
    b->db = &db;
    int rc = sqlite3_open_v2(path.c_str(), &b->to, SQLITE_OPEN_READWRITE | SQLITE_OPEN_CREATE, nullptr);
    if (rc != SQLITE_OK) failWith(b->to, rc);
    sqlite3_extended_result_codes(b->to, 1);
    b->h = sqlite3_backup_init(b->to, target.c_str(), db.h, source.c_str());
    if (!b->h) failWith(b->to, sqlite3_errcode(b->to));
    thread_local int next = 0;
    const int id = ++next;
    backups()[id] = std::move(b);
    return ev::fromDouble(id);
}

// __brokit_sqlite_backup_step(backup, pages) -> [done, pages in all, pages to
// go]; a negative number of pages is all of them. One that has to wait for
// another program is as far as it was.
Value js_step(Value, std::span<const Value> a) {
    const auto it = backups().find(i32At(a, 0));
    if (it == backups().end()) refuse("ERR_INVALID_STATE", "The database was closed before its backup was done");
    Backup& b = *it->second;
    const int rc = sqlite3_backup_step(b.h, i32At(a, 1));
    if (rc != SQLITE_OK && rc != SQLITE_DONE && (rc & 0xff) != SQLITE_BUSY && (rc & 0xff) != SQLITE_LOCKED) failWith(nullptr, rc);
    ArrayBuilder out;
    out.push(rc == SQLITE_DONE);
    out.push(sqlite3_backup_pagecount(b.h));
    out.push(sqlite3_backup_remaining(b.h));
    return out.get();
}

// __brokit_sqlite_backup_end(backup)
Value js_end(Value, std::span<const Value> a) {
    backups().erase(i32At(a, 0));
    return ev::undefined();
}

} // namespace

void finishBackups(Database& db) {
    std::erase_if(backups(), [&](const auto& b) { return b.second->db == &db; });
}

void installBackupNatives() {
    ev::registerFunction("__brokit_sqlite_backup", js_backup, 4);
    ev::registerFunction("__brokit_sqlite_backup_step", js_step, 2);
    ev::registerFunction("__brokit_sqlite_backup_end", js_end, 1);
}

} // namespace brokit::api::sqlite
