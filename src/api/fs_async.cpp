// fs.promises and the callback functions, asynchronous for real.
//
// A call resolves its path on the JS thread (mounts and base paths live in
// that thread's globals), copies what it writes, and queues the I/O on a
// small shared pool. The result, plain C++ data, waits in the calling
// thread's completion list until that thread's next __brokit_fs_async_tick
// turns it into JS values and settles the promise. So a page (or a Worker)
// that awaits a readdir of a slow disk keeps drawing frames meanwhile,
// where the old wrappers ran the synchronous call in place and only
// pretended, with an already-settled promise.

#include "api/fs_async.h"
#include "api/access_policy.h"
#include "api/api.h"
#include "api/arg_reader.h"
#include "api/fs_nofollow.h"
#include "api/object_builder.h"

#include <algorithm>
#include <cmath>
#include <condition_variable>
#include <cstring>
#include <deque>
#include <filesystem>
#include <fstream>
#include <functional>
#include <memory>
#include <mutex>
#include <optional>
#include <string>
#include <thread>
#include <unordered_map>
#include <variant>
#include <vector>

#ifdef _WIN32
#include <windows.h>
#include <winioctl.h>
#else
#include <cerrno>
#include <fcntl.h>
#include <sys/stat.h>
#include <unistd.h>
#endif

namespace fs = std::filesystem;

namespace brokit::api {

// Converted by the clock's own epoch, never by reading file_clock::now() and
// system_clock::now() a moment apart: that difference wanders, and a time
// near a millisecond boundary came back 1 ms off from one call to the next.
// libc++'s file_clock counts from the Unix epoch already; MSVC's (1601)
// converts with clock_cast, libstdc++'s (2174) with to_sys.
double fileTimeToUnixMs(fs::file_time_type t)
{
#if defined(_LIBCPP_VERSION)
    const auto sinceUnix = t.time_since_epoch();
#elif defined(_MSVC_STL_VERSION)
    const auto sinceUnix = std::chrono::clock_cast<std::chrono::system_clock>(t).time_since_epoch();
#else
    const auto sinceUnix = fs::file_time_type::clock::to_sys(t).time_since_epoch();
#endif
    return static_cast<double>(std::chrono::floor<std::chrono::milliseconds>(sinceUnix).count());
}

#ifdef _WIN32
// An NTFS junction (a mount-point reparse point) at `link` to the absolute
// folder `target`: an empty folder made at `link`, then the reparse data set
// on it. Unlike a symbolic link it needs no privilege. The reparse buffer's
// layout (REPARSE_DATA_BUFFER's MountPointReparseBuffer) is written by hand,
// the struct being a driver header's: tag, data length, reserved; then the
// substitute name's and print name's offset and length; then both names,
// each followed by a NUL.
static void makeJunction(const fs::path& target, const fs::path& link, std::error_code& ec)
{
    const std::wstring print = target.wstring();
    const std::wstring subst = L"\\??\\" + print;
    const USHORT substBytes = static_cast<USHORT>(subst.size() * sizeof(wchar_t));
    const USHORT printBytes = static_cast<USHORT>(print.size() * sizeof(wchar_t));
    const size_t pathBytes = size_t(substBytes) + sizeof(wchar_t) + printBytes + sizeof(wchar_t);
    std::vector<unsigned char> buf(16 + pathBytes, 0);
    auto put32 = [&](size_t at, DWORD v) { std::memcpy(buf.data() + at, &v, 4); };
    auto put16 = [&](size_t at, USHORT v) { std::memcpy(buf.data() + at, &v, 2); };
    put32(0, IO_REPARSE_TAG_MOUNT_POINT);
    put16(4, static_cast<USHORT>(8 + pathBytes));
    put16(8, 0);
    put16(10, substBytes);
    put16(12, static_cast<USHORT>(substBytes + sizeof(wchar_t)));
    put16(14, printBytes);
    std::memcpy(buf.data() + 16, subst.data(), substBytes);
    std::memcpy(buf.data() + 16 + substBytes + sizeof(wchar_t), print.data(), printBytes);

    if (!fs::create_directory(link, ec)) {
        if (!ec) ec = std::make_error_code(std::errc::file_exists);
        return;
    }
    HANDLE h = CreateFileW(link.c_str(), GENERIC_WRITE, 0, nullptr, OPEN_EXISTING,
                           FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT, nullptr);
    DWORD err = 0;
    if (h == INVALID_HANDLE_VALUE) {
        err = GetLastError();
    } else {
        DWORD returned = 0;
        if (!DeviceIoControl(h, FSCTL_SET_REPARSE_POINT, buf.data(), static_cast<DWORD>(buf.size()),
                             nullptr, 0, &returned, nullptr))
            err = GetLastError();
        CloseHandle(h);
    }
    if (err != 0) {
        ec.assign(static_cast<int>(err), std::system_category());
        std::error_code ignored;
        fs::remove(link, ignored);
    }
}
#endif

void makeFsLink(const std::string& target, const std::string& resolvedTarget,
                const std::string& linkPath, const std::string& type, std::error_code& ec)
{
    auto path = [](const std::string& s) { return fs::path(std::u8string(s.begin(), s.end())); };
#ifdef _WIN32
    if (type == "junction") {
        // Node makes a junction's target absolute (a junction cannot be relative).
        fs::path abs = fs::absolute(path(resolvedTarget), ec);
        if (ec) return;
        makeJunction(abs.lexically_normal(), path(linkPath), ec);
        return;
    }
#endif
    bool isDir = (type == "dir" || type == "junction");
    if (!isDir && type != "file") {
        std::error_code targetEc;
        isDir = fs::is_directory(path(resolvedTarget), targetEc);
    }
    if (isDir) fs::create_directory_symlink(path(target), path(linkPath), ec);
    else fs::create_symlink(path(target), path(linkPath), ec);
}

namespace {

fs::path u8p(const std::string& s) { return fs::path(std::u8string(s.begin(), s.end())); }
std::string u8s(const fs::path& p)
{
    std::u8string u = p.u8string();
    return std::string(u.begin(), u.end());
}

// ---- results: plain data, built on a pool thread ------------------------------

struct FsError {
    std::string code, syscall, path, message;
};
struct DirentOut {
    std::string name;
    bool isFile = false, isDir = false, isLink = false;
};
struct Bytes { std::vector<uint8_t> data; };
struct Text { std::string data; };
struct Names { std::vector<std::string> names; };
struct Dirents { std::vector<DirentOut> entries; };

// PoolSettle is runOnPool's: it settles the promise itself.
using Result = std::variant<std::monostate, FsError, Bytes, Text, StatFields, Names, Dirents, PoolSettle>;

const char* codeFor(const std::error_code& ec) { return fsErrorCode(ec); }

FsError errorFrom(const char* syscall, const std::string& path, const std::error_code& ec)
{
    const char* code = codeFor(ec);
    std::string msg = std::string(code) + ": " + ec.message() + ", " + syscall;
    if (!path.empty()) msg += " '" + path + "'";
    return {code, syscall, path, std::move(msg)};
}

FsError errorOf(const char* code, const char* syscall, const std::string& path, const std::string& what)
{
    std::string msg = std::string(code) + ": " + what + ", " + syscall;
    if (!path.empty()) msg += " '" + path + "'";
    return {code, syscall, path, std::move(msg)};
}

// stat (follow = true) or lstat, as the synchronous pair report them.
Result statPath(const std::string& path, bool follow, const char* syscall = nullptr)
{
    StatFields s;
    std::error_code ec;
    const char* sc = syscall ? syscall : (follow ? "stat" : "lstat");
    if (!statPathFields(path, follow, s, ec)) return errorFrom(sc, path, ec);
    return s;
}

Result readDir(const std::string& path, bool withFileTypes)
{
    std::error_code ec;
    fs::directory_iterator it(u8p(path), ec);
    if (ec) return errorFrom("scandir", path, ec);
    Names names;
    Dirents dirents;
    for (; it != fs::directory_iterator(); it.increment(ec)) {
        if (ec) return errorFrom("scandir", path, ec);
        const auto& entry = *it;
        std::string name = u8s(entry.path().filename());
        if (withFileTypes) {
            std::error_code e2;
            DirentOut d;
            d.name = std::move(name);
            d.isLink = entry.is_symlink(e2);
            d.isDir = !d.isLink && entry.is_directory(e2);
            d.isFile = !d.isLink && entry.is_regular_file(e2);
            dirents.entries.push_back(std::move(d));
        } else {
            names.names.push_back(std::move(name));
        }
    }
    // In the order of their names' bytes, as readdirSync has them.
    std::sort(names.names.begin(), names.names.end());
    std::sort(dirents.entries.begin(), dirents.entries.end(), [](const DirentOut& x, const DirentOut& y) { return x.name < y.name; });
    if (withFileTypes) return dirents;
    return names;
}

// `noFollow`: `path` is the absolute, symlink-free path the gate checked, and
// is opened refusing any link on the way (fs_nofollow.h), so a file swapped
// for a symlink after the check is not followed.
Result readFile(const std::string& path, bool asText,
                bool hasOffset, int64_t offset, bool hasLength, int64_t length, bool noFollow = false)
{
#if !defined(_WIN32)
    {
        const int fd = noFollow ? openNoFollow(path, O_RDONLY) : ::open(path.c_str(), O_RDONLY | O_CLOEXEC);
        if (fd < 0) return errorFrom("open", path, std::error_code(errno, std::generic_category()));
        FdRead r = readFdRange(fd, hasOffset, static_cast<uint64_t>(offset), hasLength, static_cast<uint64_t>(length));
        ::close(fd);
        if (r.isDir) return errorOf("EISDIR", "read", path, "illegal operation on a directory");
        if (r.tooLarge) return errorOf("ERR_FS_FILE_TOO_LARGE", "read", path, "file slice exceeds maximum size");
        if (r.err) return errorFrom("read", path, std::error_code(r.err, std::generic_category()));
        if (asText) return Text{std::move(r.data)};
        return Bytes{std::vector<uint8_t>(r.data.begin(), r.data.end())};
    }
#else
    (void)noFollow;
#endif
    std::error_code ec;
    if (fs::is_directory(u8p(path), ec)) return errorOf("EISDIR", "read", path, "illegal operation on a directory");
    std::ifstream f(u8p(path), std::ios::in | std::ios::binary);
    if (!f) return errorOf("ENOENT", "open", path, "no such file or directory");

    f.seekg(0, std::ios::end);
    const std::streamoff endPos = f.tellg();
    const uint64_t actualOffset = hasOffset ? static_cast<uint64_t>(offset) : 0;

    if (endPos > 0) {
        const uint64_t fileSize = static_cast<uint64_t>(endPos);
        if (actualOffset >= fileSize) {
            if (asText) return Text{};
            return Bytes{};
        }
        const uint64_t avail = fileSize - actualOffset;
        const uint64_t toRead = hasLength ? (std::min)(avail, static_cast<uint64_t>(length)) : avail;
        if (toRead == 0) {
            if (asText) return Text{};
            return Bytes{};
        }
        if (toRead > static_cast<uint64_t>(UINT32_MAX)) {
            return errorOf("ERR_FS_FILE_TOO_LARGE", "read", path, "file slice exceeds maximum size");
        }

        f.clear();
        f.seekg(static_cast<std::streamoff>(actualOffset), std::ios::beg);

        if (asText) {
            std::string out(static_cast<size_t>(toRead), '\0');
            size_t totalRead = 0;
            while (totalRead < out.size()) {
                const std::streamsize chunk = static_cast<std::streamsize>(
                    (std::min)(out.size() - totalRead, static_cast<size_t>(1u << 30)));
                f.read(out.data() + totalRead, chunk);
                const std::streamsize got = f.gcount();
                if (got <= 0) break;
                totalRead += static_cast<size_t>(got);
            }
            out.resize(totalRead);
            return Text{std::move(out)};
        }

        std::vector<uint8_t> out(static_cast<size_t>(toRead));
        size_t totalRead = 0;
        while (totalRead < out.size()) {
            const std::streamsize chunk = static_cast<std::streamsize>(
                (std::min)(out.size() - totalRead, static_cast<size_t>(1u << 30)));
            f.read(reinterpret_cast<char*>(out.data() + totalRead), chunk);
            const std::streamsize got = f.gcount();
            if (got <= 0) break;
            totalRead += static_cast<size_t>(got);
        }
        out.resize(totalRead);
        return Bytes{std::move(out)};
    }

    if (hasLength && length == 0) {
        if (asText) return Text{};
        return Bytes{};
    }
    f.clear();
    f.seekg(0, std::ios::beg);
    f.clear();

    char buf[16384];
    uint64_t remSkip = actualOffset;
    while (remSkip > 0) {
        const std::streamsize step = static_cast<std::streamsize>(
            (std::min)(remSkip, static_cast<uint64_t>(sizeof(buf))));
        f.read(buf, step);
        const std::streamsize got = f.gcount();
        if (got <= 0) break;
        remSkip -= static_cast<uint64_t>(got);
    }
    if (remSkip > 0) {
        if (asText) return Text{};
        return Bytes{};
    }

    uint64_t remRead = hasLength ? static_cast<uint64_t>(length) : UINT64_MAX;
    if (asText) {
        std::string out;
        while (remRead > 0) {
            const std::streamsize step = static_cast<std::streamsize>(
                (std::min)(remRead, static_cast<uint64_t>(sizeof(buf))));
            f.read(buf, step);
            const std::streamsize got = f.gcount();
            if (got <= 0) break;
            out.append(buf, static_cast<size_t>(got));
            remRead -= static_cast<uint64_t>(got);
        }
        return Text{std::move(out)};
    }

    std::vector<uint8_t> out;
    while (remRead > 0) {
        const std::streamsize step = static_cast<std::streamsize>(
            (std::min)(remRead, static_cast<uint64_t>(sizeof(buf))));
        f.read(buf, step);
        const std::streamsize got = f.gcount();
        if (got <= 0) break;
        out.insert(out.end(), reinterpret_cast<const uint8_t*>(buf),
                   reinterpret_cast<const uint8_t*>(buf) + got);
        remRead -= static_cast<uint64_t>(got);
    }
    return Bytes{std::move(out)};
}

Result writeFile(const std::string& path, const std::string& data, bool append, bool noFollow = false)
{
#if !defined(_WIN32)
    {
        const int flags = O_WRONLY | O_CREAT | (append ? O_APPEND : O_TRUNC);
        const int fd = noFollow ? openNoFollow(path, flags) : ::open(path.c_str(), flags | O_CLOEXEC, 0666);
        if (fd < 0) return errorFrom("open", path, std::error_code(errno, std::generic_category()));
        const int err = writeFdAll(fd, data);
        const int closeErr = ::close(fd) == 0 ? 0 : errno;
        if (err || closeErr) return errorFrom("write", path, std::error_code(err ? err : closeErr, std::generic_category()));
        return std::monostate{};
    }
#else
    (void)noFollow;
#endif
    std::ofstream f(u8p(path), std::ios::out | std::ios::binary | (append ? std::ios::app : std::ios::trunc));
    if (!f) return errorOf("ENOENT", "open", path, "no such file or directory");
    f.write(data.data(), static_cast<std::streamsize>(data.size()));
    if (!f) return errorOf("EIO", "write", path, "write failed");
    return std::monostate{};
}

// ---- the pool ---------------------------------------------------------------------

struct Job {
    std::thread::id owner;
    uint64_t id = 0;   // 0: nobody waits here for the answer (readOnPool)
    std::function<Result()> work;
};

struct Done {
    uint64_t id = 0;
    Result result;
};

class Pool {
public:
    void submit(Job job)
    {
        {
            std::lock_guard lock(mu_);
            if (!started_) start();
            queue_.push_back(std::move(job));
        }
        cv_.notify_one();
    }

    std::vector<Done> take(std::thread::id owner)
    {
        std::vector<Done> out;
        std::lock_guard lock(doneMu_);
        auto it = done_.find(owner);
        if (it == done_.end() || it->second.empty()) return out;
        out.assign(std::make_move_iterator(it->second.begin()), std::make_move_iterator(it->second.end()));
        it->second.clear();
        return out;
    }

private:
    void start()
    {
        started_ = true;
        // Enough to keep a slow disk busy with several requests in flight;
        // few enough that a burst of calls does not flood the machine.
        const unsigned hw = (std::max)(2u, std::thread::hardware_concurrency());
        const unsigned n = (std::clamp)(hw / 2, 2u, 4u);
        for (unsigned i = 0; i < n; ++i) std::thread([this] { loop(); }).detach();
    }

    void loop()
    {
        for (;;) {
            Job job;
            {
                std::unique_lock lock(mu_);
                cv_.wait(lock, [this] { return !queue_.empty(); });
                job = std::move(queue_.front());
                queue_.pop_front();
            }
            Result r;
            try {
                r = job.work();
            } catch (const std::exception& e) {
                r = FsError{"EIO", "", "", std::string("EIO: ") + e.what()};
            }
            if (job.id != 0) {
                std::lock_guard lock(doneMu_);
                done_[job.owner].push_back({job.id, std::move(r)});
            }
            wakeNetWait();
        }
    }

    std::mutex mu_;
    std::condition_variable cv_;
    std::deque<Job> queue_;
    bool started_ = false;

    std::mutex doneMu_;
    std::unordered_map<std::thread::id, std::deque<Done>> done_;
};

// Never freed: its threads run for the life of the process, and a pool torn
// down by static destruction would join threads blocked on a disk.
Pool& pool()
{
    static Pool* p = new Pool();
    return *p;
}

// This thread's unsettled promises, by job id. Heap-held and never destroyed:
// a thread_local destructor would run after the thread's runtime is gone.
struct Waiting {
    ev::Persistent* promise = nullptr;
    bronze::Realm* realm = nullptr;  // that asked, whose errors and arrays the answer is made of
};
struct Pending {
    uint64_t next = 1;
    std::unordered_map<uint64_t, Waiting> promises;
};
thread_local Pending* t_pending = nullptr;

// What a realm being destroyed still waits for is forgotten with it.
void forgetRealm(bronze::Realm* realm)
{
    if (!t_pending) return;
    std::erase_if(t_pending->promises, [realm](const auto& entry) {
        if (entry.second.realm != realm) return false;
        delete entry.second.promise;
        return true;
    });
}

Pending& pending()
{
    if (!t_pending) {
        t_pending = new Pending();
        ev::addRealmDestroyHook(forgetRealm);
    }
    return *t_pending;
}

// Queue `work` for this thread and answer its promise.
bronze::Value submitWork(std::function<Result()> work)
{
    Pending& pend = pending();
    const uint64_t id = pend.next++;
    auto* promise = new ev::Persistent(ev::createPromise());
    pend.promises.emplace(id, Waiting{promise, ev::currentRealm()});
    pool().submit(Job{std::this_thread::get_id(), id, std::move(work)});
    return promise->get();
}

// ---- results to JS (on the owning thread) -----------------------------------------

bronze::Value errorToJs(const FsError& e)
{
    ev::Persistent err{newError("Error", e.message)};
    if (ev::isObject(err.get())) {
        err.set(ev::setProperty(err.get(), "code", ev::fromUtf8(e.code)));
        if (!e.syscall.empty()) err.set(ev::setProperty(err.get(), "syscall", ev::fromUtf8(e.syscall)));
        if (!e.path.empty()) err.set(ev::setProperty(err.get(), "path", ev::fromUtf8(e.path)));
    }
    return err.get();
}

bronze::Value resultToJs(const Result& r)
{
    return std::visit([](const auto& v) -> bronze::Value {
        using T = std::decay_t<decltype(v)>;
        if constexpr (std::is_same_v<T, std::monostate>) {
            return ev::undefined();
        } else if constexpr (std::is_same_v<T, FsError>) {
            return errorToJs(v);
        } else if constexpr (std::is_same_v<T, Bytes>) {
            bronze::Value u8 = ev::createTypedArray(elements::Uint8, static_cast<uint32_t>(v.data.size()));
            ev::fillTypedArray(u8, std::span<const uint8_t>(v.data.data(), v.data.size()));
            return u8;
        } else if constexpr (std::is_same_v<T, Text>) {
            return ev::fromUtf8(v.data);
        } else if constexpr (std::is_same_v<T, StatFields>) {
            return statFieldsToJs(v);
        } else if constexpr (std::is_same_v<T, Names>) {
            ArrayBuilder arr;
            for (const auto& n : v.names) arr.push(ev::fromUtf8(n));
            return arr.get();
        } else if constexpr (std::is_same_v<T, PoolSettle>) {
            return ev::undefined();
        } else {
            ArrayBuilder arr;
            for (const auto& d : v.entries) {
                ObjectBuilder o;
                o.set("name", ev::fromUtf8(d.name));
                o.set("_isFile", ev::fromBool(d.isFile));
                o.set("_isDirectory", ev::fromBool(d.isDir));
                o.set("_isSymbolicLink", ev::fromBool(d.isLink));
                arr.push(o.get());
            }
            return arr.get();
        }
    }, r);
}

// ---- natives ------------------------------------------------------------------------

std::string argString(std::span<const bronze::Value> a, size_t i)
{
    return i < a.size() && !ev::isUndefined(a[i]) && !ev::isNull(a[i]) ? ev::toUtf8(a[i]) : std::string();
}

bool argBool(std::span<const bronze::Value> a, size_t i)
{
    return i < a.size() && ev::isBool(a[i]) && ev::toBool(a[i]);
}

std::string argBytes(std::span<const bronze::Value> a, size_t i)
{
    if (i >= a.size()) return {};
    bronze::Value v = a[i];
    if (ev::isString(v)) return ev::toUtf8(v);
    if (auto info = ev::typedArrayInfo(v)) return std::string(reinterpret_cast<const char*>(info.data), info.byteLength);
    if (auto ab = ev::arrayBufferInfo(v)) return std::string(reinterpret_cast<const char*>(ab.data), ab.byteLength);
    return ev::toUtf8(v);
}

// __brokit_fs_async(op, a, b, c) -> Promise. The arguments are read and the
// paths resolved here, on the JS thread; the work closure owns copies. The
// access policy is asked here too, before anything is queued: its hook may
// need this thread (to ask the user), and a refused call must never reach
// the pool. The first refusal wins and rejects the promise.
bronze::Value js_fs_async(bronze::Value, std::span<const bronze::Value> a)
{
    const std::string op = argString(a, 0);
    std::function<Result()> work;
    std::string refusal, refusedPath;
    bool refusedFollow = true;
    // followLeaf false: the op acts on the link itself (lstat, remove, rename,
    // a new symlink), so the link, not its target, is what is checked.
    // Answers the path the gate checked (empty when no gate is installed), for
    // a worker that opens it refusing links put in after the check.
    auto ask = [&](const std::string& path, FsAccess access, bool followLeaf = true) -> std::string {
        if (!refusal.empty()) return {};
        FsCheck c = fsCheck(path, access, followLeaf);
        refusal = std::move(c.refusal);
        if (!refusal.empty()) {
            refusedPath = path;
            refusedFollow = followLeaf;
        }
        return std::move(c.resolved);
    };

    if (op == "readFile") {
        const std::string p = resolveFsPathOnThread(argString(a, 1), false);
        const std::string checked = ask(p, FsAccess::Read);
        bool text = false;
        bool hasOffset = false;
        bool hasLength = false;
        int64_t offset = 0;
        int64_t length = 0;
        if (a.size() > 2 && !ev::isUndefined(a[2]) && !ev::isNull(a[2])) {
            if (ev::isString(a[2])) {
                text = !ev::toUtf8(a[2]).empty();
            } else if (ev::isObject(a[2])) {
                bronze::Value enc = ev::getProperty(a[2], "encoding");
                if (ev::isString(enc)) text = !ev::toUtf8(enc).empty();
                bronze::Value offVal = ev::getProperty(a[2], "offset");
                if (!ev::isUndefined(offVal) && !ev::isNull(offVal)) {
                    double d = ev::isObject(offVal) ? -1.0 : ev::toDouble(offVal);
                    if (std::isnan(d) || d < 0) return ev::throwRangeError("readFile: offset must be >= 0");
                    offset = saturateI64(d);
                    hasOffset = true;
                }
                bronze::Value lenVal = ev::getProperty(a[2], "length");
                if (!ev::isUndefined(lenVal) && !ev::isNull(lenVal)) {
                    double d = ev::isObject(lenVal) ? -1.0 : ev::toDouble(lenVal);
                    if (std::isnan(d) || d < 0) return ev::throwRangeError("readFile: length must be >= 0");
                    length = saturateI64(d);
                    hasLength = true;
                }
            }
        }
        work = [p, checked, text, hasOffset, offset, hasLength, length] {
            return checked.empty() ? readFile(p, text, hasOffset, offset, hasLength, length)
                                   : readFile(checked, text, hasOffset, offset, hasLength, length, true);
        };
    } else if (op == "writeFile" || op == "appendFile") {
        const std::string p = resolveFsPathOnThread(argString(a, 1), true);
        const std::string checked = ask(p, FsAccess::Write);
        std::string data = argBytes(a, 2);
        const bool append = op == "appendFile";
        work = [p, checked, data = std::move(data), append] {
            return checked.empty() ? writeFile(p, data, append) : writeFile(checked, data, append, true);
        };
    } else if (op == "stat" || op == "lstat") {
        const std::string p = resolveFsPathOnThread(argString(a, 1), false);
        const bool follow = op == "stat";
        ask(p, FsAccess::Read, follow);
        work = [p, follow] { return statPath(p, follow); };
    } else if (op == "fstat") {
        const int fd = a.size() > 1 ? i32At(a, 1) : -1;
        work = [fd]() -> Result {
            StatFields sf;
            std::string p;
            std::error_code ec;
            if (!statFd(fd, sf, p, ec)) {
                return errorOf("EBADF", "fstat", "", "bad file descriptor");
            }
            if (ec) return errorFrom("fstat", p, ec);
            return sf;
        };
    } else if (op == "readdir") {
        const std::string p = resolveFsPathOnThread(argString(a, 1), false);
        ask(p, FsAccess::Read);
        const bool types = argBool(a, 2);
        work = [p, types] { return readDir(p, types); };
    } else if (op == "mkdir") {
        const std::string p = resolveFsPathOnThread(argString(a, 1), true);
        ask(p, FsAccess::Write);
        const bool recursive = argBool(a, 2);
        work = [p, recursive]() -> Result {
            std::error_code ec;
            if (recursive) fs::create_directories(u8p(p), ec);
            else fs::create_directory(u8p(p), ec);
            if (ec) return errorFrom("mkdir", p, ec);
            return std::monostate{};
        };
    } else if (op == "rm" || op == "rmdir" || op == "unlink") {
        const std::string p = resolveFsPathOnThread(argString(a, 1), false);
        ask(p, FsAccess::Write, false);
        const bool recursive = op == "rm" && argBool(a, 2);
        const bool force = op == "rm" && argBool(a, 3);
        const std::string syscall = op;
        work = [p, recursive, force, syscall]() -> Result {
            std::error_code ec;
            if (!fs::exists(fs::symlink_status(u8p(p), ec))) {
                if (force) return std::monostate{};
                return errorOf("ENOENT", syscall.c_str(), p, "no such file or directory");
            }
            if (recursive) fs::remove_all(u8p(p), ec);
            else fs::remove(u8p(p), ec);
            if (ec && !force) return errorFrom(syscall.c_str(), p, ec);
            return std::monostate{};
        };
    } else if (op == "rename" || op == "copyFile") {
        const std::string from = resolveFsPathOnThread(argString(a, 1), false);
        const std::string to = resolveFsPathOnThread(argString(a, 2), true);
        const bool copy = op == "copyFile";
        // A rename writes both ends (the source goes away); a copy reads one.
        // A rename moves the links themselves; a copy reads through the source
        // and writes through the destination.
        const std::string fromChecked = ask(from, copy ? FsAccess::Read : FsAccess::Write, copy);
        const std::string toChecked = ask(to, FsAccess::Write, copy);
        const std::string src = copy && !fromChecked.empty() ? fromChecked : from;
        const std::string dst = copy && !toChecked.empty() ? toChecked : to;
        work = [src, dst, copy]() -> Result {
            std::error_code ec;
            if (copy) fs::copy_file(u8p(src), u8p(dst), fs::copy_options::overwrite_existing, ec);
            else renamePath(src, dst, ec);
            if (ec) return errorFrom(copy ? "copyfile" : "rename", src, ec);
            return std::monostate{};
        };
    } else if (op == "realpath") {
        const std::string p = resolveFsPathOnThread(argString(a, 1), false);
        ask(p, FsAccess::Read);
        work = [p]() -> Result {
            std::error_code ec;
            auto c = fs::canonical(u8p(p), ec);
            if (ec) return errorFrom("realpath", p, ec);
            return Text{u8s(c)};
        };
    } else if (op == "access") {
        const std::string p = resolveFsPathOnThread(argString(a, 1), false);
        ask(p, FsAccess::Read);
        work = [p]() -> Result {
            std::error_code ec;
            if (!fs::exists(u8p(p), ec)) return errorOf("ENOENT", "access", p, "no such file or directory");
            return std::monostate{};
        };
    } else if (op == "fsync" || op == "fdatasync") {
        const int fd = a.size() > 1 ? i32At(a, 1) : -1;
        const bool dataOnly = op == "fdatasync";
        const std::string syscall = op;
        work = [fd, dataOnly, syscall]() -> Result {
            std::error_code ec;
            if (!syncFd(fd, dataOnly, ec)) {
                return errorOf("EBADF", syscall.c_str(), "", "bad file descriptor");
            }
            if (ec) return errorFrom(syscall.c_str(), "", ec);
            return std::monostate{};
        };
    } else if (op == "utimes" || op == "lutimes") {
        const std::string p = resolveFsPathOnThread(argString(a, 1), false);
        const bool follow = (op == "utimes");
        ask(p, FsAccess::Write, follow);
        const double atimeSec = a.size() > 2 ? ev::toDouble(a[2]) : 0.0;
        const double mtimeSec = a.size() > 3 ? ev::toDouble(a[3]) : 0.0;
        const char* syscall = follow ? "utime" : "lutime";
        work = [p, atimeSec, mtimeSec, follow, syscall]() -> Result {
            std::error_code ec = utimesPath(p, atimeSec, mtimeSec, follow);
            if (ec) return errorFrom(syscall, p, ec);
            return std::monostate{};
        };
    } else if (op == "futimes") {
        const int fd = a.size() > 1 ? i32At(a, 1) : -1;
        const double atimeSec = a.size() > 2 ? ev::toDouble(a[2]) : 0.0;
        const double mtimeSec = a.size() > 3 ? ev::toDouble(a[3]) : 0.0;
        if (!std::isfinite(atimeSec) || !std::isfinite(mtimeSec)) {
            work = []() -> Result { return errorOf("EINVAL", "futime", "", "invalid timestamp"); };
        } else {
            work = [fd, atimeSec, mtimeSec]() -> Result {
                bool writable = true;
                std::error_code ec;
                if (!utimesFd(fd, atimeSec, mtimeSec, writable, ec)) {
                    return errorOf("EBADF", "futime", "", "bad file descriptor");
                }
                if (!writable) return errorOf("EACCES", "futime", "", "file descriptor is not writable");
                if (ec) return errorFrom("futime", "", ec);
                return std::monostate{};
            };
        }
    } else if (op == "truncate") {
        const std::string p = resolveFsPathOnThread(argString(a, 1), false);
        const std::string checked = ask(p, FsAccess::Write);
        const std::string target = checked.empty() ? p : checked;
        const int64_t len = (a.size() > 2 && !ev::isUndefined(a[2]) && !ev::isNull(a[2]))
                                ? saturateI64(ev::toDouble(a[2]))
                                : 0;
        work = [target, len]() -> Result {
            if (len < 0) return errorFrom("truncate", target, std::make_error_code(std::errc::invalid_argument));
            std::error_code ec;
            fs::resize_file(u8p(target), static_cast<uintmax_t>(len), ec);
            if (ec) return errorFrom("truncate", target, ec);
            return std::monostate{};
        };
    } else if (op == "ftruncate") {
        const int fd = a.size() > 1 ? i32At(a, 1) : -1;
        const int64_t len = (a.size() > 2 && !ev::isUndefined(a[2]) && !ev::isNull(a[2]))
                                ? saturateI64(ev::toDouble(a[2]))
                                : 0;
        work = [fd, len]() -> Result {
            std::string p;
            std::error_code ec;
            if (!truncateFd(fd, len, p, ec)) {
                return errorOf("EBADF", "ftruncate", "", "bad file descriptor");
            }
            if (ec) return errorFrom("ftruncate", p, ec);
            return std::monostate{};
        };
    } else if (op == "symlink") {
        const std::string target = argString(a, 1);
        const std::string resolvedTarget = resolveFsPathOnThread(target, false);
        const std::string linkPath = resolveFsPathOnThread(argString(a, 2), true);
        ask(linkPath, FsAccess::Write, false);
        const std::string type = argString(a, 3);
        work = [target, resolvedTarget, linkPath, type]() -> Result {
            std::error_code ec;
            makeFsLink(target, resolvedTarget, linkPath, type, ec);
            if (ec) return errorFrom("symlink", linkPath, ec);
            return std::monostate{};
        };
    } else if (op == "mkdtemp") {
        const std::string prefix = argString(a, 1);
        const std::string p = resolveFsPathOnThread(prefix, true);
        ask(p + "XXXXXX", FsAccess::Write);
        work = [prefix, p]() -> Result {
            std::error_code ec;
            std::string suffix = makeTempDir(p, ec);
            if (ec) return errorFrom("mkdtemp", prefix + "XXXXXX", ec);
            return Text{prefix + suffix};
        };
    } else {
        return ev::throwTypeError(("fs: no asynchronous '" + op + "'").c_str());
    }

    if (!refusal.empty()) return rejectedAccessPromise(refusal, kFsDeniedCode, absoluteFsPath(refusedPath, refusedFollow));

    return submitWork(std::move(work));
}

// Settle this thread's finished operations. Returns how many.
bronze::Value js_fs_async_tick(bronze::Value, std::span<const bronze::Value>)
{
    if (!t_pending || t_pending->promises.empty()) return ev::fromDouble(0);
    std::vector<Done> done = pool().take(std::this_thread::get_id());
    for (Done& d : done) {
        auto it = t_pending->promises.find(d.id);
        if (it == t_pending->promises.end()) continue;
        const Waiting waiting = it->second;
        t_pending->promises.erase(it);
        const std::unique_ptr<ev::Persistent> promise(waiting.promise);
        std::optional<ev::RealmScope> scope;
        if (waiting.realm && waiting.realm != ev::currentRealm()) scope.emplace(waiting.realm);
        if (const auto* settle = std::get_if<PoolSettle>(&d.result)) {
            (*settle)(*promise);
            continue;
        }
        ev::Persistent value{resultToJs(d.result)};
        if (std::holds_alternative<FsError>(d.result)) ev::rejectPromise(promise->get(), value.get());
        else ev::resolvePromise(promise->get(), value.get());
    }
    return ev::fromDouble(static_cast<double>(done.size()));
}

bronze::Value js_fs_async_has_pending(bronze::Value, std::span<const bronze::Value>)
{
    return ev::fromBool(t_pending && !t_pending->promises.empty());
}

}  // namespace

void resetFSAsync()
{
    // The operations still run on the pool (a write already started is not
    // undone); what they return finds no promise at the next tick and is
    // dropped there, and the ids keep counting, so a later call cannot be
    // handed an old result.
    if (!t_pending) return;
    for (auto& [id, waiting] : t_pending->promises) delete waiting.promise;
    t_pending->promises.clear();
}

bronze::Value runOnPool(std::function<PoolSettle()> work)
{
    return submitWork([work = std::move(work)]() -> Result { return work(); });
}

namespace {
// Told of each read as it ends (waitPoolRead).
std::mutex g_readMu;
std::condition_variable g_readCv;
}  // namespace

bool waitPoolRead(double ms, const std::function<bool()>& ready)
{
    std::unique_lock lock(g_readMu);
    return g_readCv.wait_for(lock, std::chrono::duration<double, std::milli>(ms), ready);
}

void readOnPool(std::string path, std::shared_ptr<PoolRead> into)
{
    pool().submit({{}, 0, [path = std::move(path), into = std::move(into)]() -> Result {
        std::ifstream f(u8p(path), std::ios::in | std::ios::binary | std::ios::ate);
        const std::streamoff size = f ? static_cast<std::streamoff>(f.tellg()) : -1;
        if (size >= 0 && size <= into->most) {
            try {
                into->bytes.resize(static_cast<size_t>(size));
                f.seekg(0, std::ios::beg);
                if (size > 0) f.read(reinterpret_cast<char*>(into->bytes.data()), size);
                into->bytes.resize(static_cast<size_t>(f.gcount()));
                into->found = true;
            } catch (const std::bad_alloc&) {
                into->bytes.clear();
            }
        }
        {
            std::lock_guard lock(g_readMu);
            into->done.store(true, std::memory_order_release);
        }
        g_readCv.notify_all();
        return std::monostate{};
    }});
}

void installFSAsync()
{
    ev::setGlobalFunction("__brokit_fs_async", 4, js_fs_async);
    ev::setGlobalFunction("__brokit_fs_async_tick", 0, js_fs_async_tick);
    ev::setGlobalFunction("__brokit_fs_async_has_pending", 0, js_fs_async_has_pending);
}

}  // namespace brokit::api
