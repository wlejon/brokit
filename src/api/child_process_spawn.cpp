#include "api/child_process_internal.h"

#include <algorithm>
#include <chrono>
#include <cmath>
#include <cstring>
#include <filesystem>

#ifndef _WIN32
extern "C" char** environ;
#endif

namespace brokit::api {

static std::mutex g_childMutex;
static std::unordered_map<int, std::shared_ptr<ChildHandle>> g_children;
static std::atomic<int> g_nextChildId{1};

// ---------------------------------------------------------------------------
// Pipe reader thread (stdio: 'pipe')
//
// Poll-then-read rather than a blocking read: teardown must not depend on the
// child — or on a grandchild holding an inherited write end — ever closing the
// pipe, so every pass re-checks `closing`. That is the same hazard runCommand
// works around after a timeout kill with CancelSynchronousIo; polling sidesteps
// it entirely. Costs one 2 ms wakeup while a piped child is alive.
// ---------------------------------------------------------------------------
// Idle poll interval, and the most one read pass will take at once. The cap
// bounds the reader's scratch buffer; it must stay well above a video frame's
// worth of bytes or high-rate streams pay an extra wakeup per frame.
static constexpr int      kIdleSleepMs  = 1;
static constexpr uint32_t kMaxReadBytes = 4u * 1024u * 1024u;

// Kernel buffer for the child's stdout/stderr pipes. The CreatePipe default is
// a few KB, which forces a read pass (and, when the pipe drains, an idle sleep)
// every few KB. A megabyte lets a burst land in one pass and keeps the child
// from blocking in write() between our wakeups.
static constexpr uint32_t kPipeBufferBytes = 1u * 1024u * 1024u;

#ifdef _WIN32
static void pipeReader(HANDLE h, PipeBuf* buf, std::atomic<bool>* closing)
{
    std::vector<uint8_t> chunk;
    for (;;) {
        if (closing->load(std::memory_order_acquire)) break;

        DWORD avail = 0;
        // FALSE here is a broken pipe: every write end is closed == EOF.
        if (!PeekNamedPipe(h, nullptr, 0, nullptr, &avail, nullptr)) break;
        if (avail == 0) {
            // Only idle-wait when the pipe is genuinely empty. Sleeping after a
            // successful read is what caps throughput: a 2 ms pause per read
            // pass puts a hard ~30 MB/s ceiling on the stream, far below the
            // ~237 MB/s a 1080p30 rawvideo feed needs.
            std::this_thread::sleep_for(std::chrono::milliseconds(kIdleSleepMs));
            continue;
        }

        // Wait for room BEFORE reading, so unread bytes stay in the kernel
        // pipe buffer and the child blocks in write() — real backpressure
        // rather than an unbounded parent-side queue.
        size_t room = 0;
        {
            std::unique_lock<std::mutex> lock(buf->m);
            buf->cv.wait(lock, [&] {
                return buf->data.size() < buf->highWater ||
                       closing->load(std::memory_order_acquire);
            });
            if (closing->load(std::memory_order_acquire)) break;
            room = buf->highWater - buf->data.size();
        }

        // Take everything the pipe has, bounded by the headroom under
        // highWaterMark (so one big read can't blow past the caller's cap) and
        // by kMaxReadBytes (so one burst can't balloon the scratch buffer).
        // Capping at 64 KB here throttled the stream to one small read per
        // wakeup, which is what held rawvideo to a fraction of its needed rate.
        if (avail > kMaxReadBytes) avail = kMaxReadBytes;
        if (static_cast<size_t>(avail) > room) avail = static_cast<DWORD>(room);
        chunk.resize(avail);
        DWORD got = 0;
        if (!ReadFile(h, chunk.data(), avail, &got, nullptr) || got == 0) break;

        {
            std::lock_guard<std::mutex> lock(buf->m);
            buf->data.insert(buf->data.end(), chunk.begin(), chunk.begin() + got);
        }
        // Loop straight back to Peek — no sleep — so a saturated pipe is
        // drained at memory speed rather than one chunk per timer tick.
    }
    std::lock_guard<std::mutex> lock(buf->m);
    buf->eof = true;
}
#else
static void pipeReader(int fd, PipeBuf* buf, std::atomic<bool>* closing)
{
    // Heap, not stack: this is deliberately far larger than a page so a
    // saturated pipe drains in few syscalls. poll() returns as soon as POLLIN
    // is set, so unlike the Windows path there is no per-read idle cost — the
    // timeout below only bounds how often `closing` is re-checked.
    std::vector<uint8_t> chunkBuf(256u * 1024u);
    uint8_t* chunk = chunkBuf.data();
    const size_t chunkSize = chunkBuf.size();
    for (;;) {
        if (closing->load(std::memory_order_acquire)) break;

        struct pollfd pfd;
        pfd.fd = fd;
        pfd.events = POLLIN;
        pfd.revents = 0;
        int pr = ::poll(&pfd, 1, kIdleSleepMs);
        if (pr < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (pr == 0) continue;

        size_t room = 0;
        {
            std::unique_lock<std::mutex> lock(buf->m);
            buf->cv.wait(lock, [&] {
                return buf->data.size() < buf->highWater ||
                       closing->load(std::memory_order_acquire);
            });
            if (closing->load(std::memory_order_acquire)) break;
            room = buf->highWater - buf->data.size();
        }

        // Bound the read by the headroom under highWaterMark so a single read
        // can't overshoot the caller's cap.
        ssize_t got = ::read(fd, chunk, std::min(chunkSize, room));
        if (got < 0) {
            if (errno == EINTR || errno == EAGAIN) continue;
            break;
        }
        if (got == 0) break;   // EOF: all write ends closed

        std::lock_guard<std::mutex> lock(buf->m);
        buf->data.insert(buf->data.end(), chunk, chunk + got);
    }
    std::lock_guard<std::mutex> lock(buf->m);
    buf->eof = true;
}
#endif

// __brokit_cp_spawnAsync(file, args, options)
static void revokeChild(int id, const std::string& refusal);

bronze::Value js_spawnAsync(bronze::Value, std::span<const bronze::Value> a)
{
    if (a.empty()) return ev::throwTypeError("spawnAsync: file required");

    std::string file = ev::toUtf8(a[0]);

    std::vector<std::string> args;
    if (a.size() >= 2 && ev::isObject(a[1])) {
        bronze::Value lenVal = ev::getProperty(a[1], "length");
        if (ev::isDouble(lenVal)) {
            uint32_t len = saturateU32(ev::toDouble(lenVal));
            for (uint32_t i = 0; i < len; i++) {
                bronze::Value elem = ev::getElement(a[1], i);
                if (ev::isString(elem)) {
                    args.push_back(ev::toUtf8(elem));
                }
            }
        }
    }

    size_t optIdx = (a.size() >= 2 && ev::isObject(a[1]) && ev::isDouble(ev::getProperty(a[1], "length"))) ? 2 : 1;
    auto opts = parseOptions(a, optIdx);

    // A shell command is the line the shell parses; otherwise the argv.
    std::string line;
    if (opts.shell) {
        line = file;
        for (const auto& arg : args) { line += ' '; line += arg; }
    } else {
        line = commandLineFor(file, args);
    }
    if (auto r = checkSpawnAccess(line); !r.empty()) return throwAccessError(r, kSpawnDeniedCode);
    auto resolveAgainstCwd = [&](const std::string& p) -> std::string {
        namespace fs = std::filesystem;
        fs::path fp(std::u8string(p.begin(), p.end()));
        if (!opts.cwd.empty() && !fp.is_absolute()) {
            fs::path cp(std::u8string(opts.cwd.begin(), opts.cwd.end()));
            fp = cp / fp;
        }
        std::error_code ec;
        fs::path abs = fs::absolute(fp, ec);
        if (!ec) fp = abs;
        std::u8string u = fp.lexically_normal().u8string();
        return std::string(u.begin(), u.end());
    };
    if (!opts.stdoutFile.empty()) {
        opts.stdoutFile = resolveAgainstCwd(opts.stdoutFile);
        if (auto r = fsRefusal(opts.stdoutFile, FsAccess::Write); !r.empty())
            return throwFsDenied(r, opts.stdoutFile);
    }
    if (!opts.stderrFile.empty()) {
        opts.stderrFile = resolveAgainstCwd(opts.stderrFile);
        if (auto r = fsRefusal(opts.stderrFile, FsAccess::Write); !r.empty())
            return throwFsDenied(r, opts.stderrFile);
    }

    auto handle = std::make_shared<ChildHandle>();
    handle->owner = std::this_thread::get_id();
    handle->detached = opts.detached;

#ifdef _WIN32
    std::string cmdLine;
    if (opts.shell) {
        cmdLine = "cmd /c " + file;
        for (auto& arg : args) { cmdLine += " "; cmdLine += arg; }
    } else {
        cmdLine = quoteArg(file);
        for (auto& arg : args) { cmdLine += " "; cmdLine += quoteArg(arg); }
    }

    std::wstring envBlock;
    if (opts.hasEnv) envBlock = buildEnvBlock(opts.env);

    STARTUPINFOEXW six = {};
    six.StartupInfo.cb = sizeof(six);
    PROCESS_INFORMATION pi = {};

    HANDLE hOut = nullptr, hErr = nullptr, hIn = nullptr;
    BOOL inheritHandles = FALSE;
    std::vector<uint8_t> attrBuf;
    bool haveAttrList = false;
    if (opts.pipeStdio) {
        SECURITY_ATTRIBUTES sa = { sizeof(sa), nullptr, TRUE };
        DWORD pipeBufSize = static_cast<DWORD>(kPipeBufferBytes);
        if (!CreatePipe(&handle->outRead, &hOut, &sa, pipeBufSize) ||
            !CreatePipe(&handle->errRead, &hErr, &sa, pipeBufSize) ||
            !CreatePipe(&hIn, &handle->inWrite, &sa, pipeBufSize)) {
            if (hOut) CloseHandle(hOut);
            if (hErr) CloseHandle(hErr);
            if (hIn) CloseHandle(hIn);
            return ev::throwTypeError("spawn: cannot create stdio pipes");
        }
        SetHandleInformation(handle->outRead, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(handle->errRead, HANDLE_FLAG_INHERIT, 0);
        SetHandleInformation(handle->inWrite, HANDLE_FLAG_INHERIT, 0);

        six.StartupInfo.hStdOutput = hOut;
        six.StartupInfo.hStdError = hErr;
        six.StartupInfo.hStdInput = hIn;
        six.StartupInfo.dwFlags |= STARTF_USESTDHANDLES;
        inheritHandles = TRUE;

        HANDLE handlesToInherit[3] = { hOut, hErr, hIn };
        SIZE_T attrSize = 0;
        InitializeProcThreadAttributeList(nullptr, 1, 0, &attrSize);
        attrBuf.resize(attrSize);
        six.lpAttributeList = reinterpret_cast<LPPROC_THREAD_ATTRIBUTE_LIST>(attrBuf.data());
        if (InitializeProcThreadAttributeList(six.lpAttributeList, 1, 0, &attrSize) &&
            UpdateProcThreadAttribute(six.lpAttributeList, 0,
                                      PROC_THREAD_ATTRIBUTE_HANDLE_LIST,
                                      handlesToInherit, sizeof(handlesToInherit),
                                      nullptr, nullptr)) {
            haveAttrList = true;
        }
    }

    DWORD creationFlags = CREATE_NO_WINDOW | CREATE_SUSPENDED;
    if (opts.detached) creationFlags |= CREATE_NEW_PROCESS_GROUP;
    if (opts.hasEnv) creationFlags |= CREATE_UNICODE_ENVIRONMENT;
    if (haveAttrList) creationFlags |= EXTENDED_STARTUPINFO_PRESENT;

    std::wstring cmdBuf = widen(cmdLine);
    cmdBuf.push_back(L'\0');
    const std::wstring wCwd = widen(opts.cwd);

    auto create = [&](DWORD flags) {
        return CreateProcessW(
            nullptr, cmdBuf.data(),
            nullptr, nullptr, inheritHandles,
            flags,
            opts.hasEnv ? const_cast<wchar_t*>(envBlock.data()) : nullptr,
            wCwd.empty() ? nullptr : wCwd.c_str(),
            haveAttrList ? reinterpret_cast<STARTUPINFOW*>(&six) : &six.StartupInfo,
            &pi);
    };
    // A detached child also leaves any job this process runs in (a parent
    // bro's, a terminal's), when that job allows it; otherwise it stays there.
    BOOL ok = opts.detached ? create(creationFlags | CREATE_BREAKAWAY_FROM_JOB) : FALSE;
    if (!ok) ok = create(creationFlags);

    DWORD createErr = ok ? 0 : GetLastError();
    if (haveAttrList) DeleteProcThreadAttributeList(six.lpAttributeList);
    if (hOut && hOut != INVALID_HANDLE_VALUE) CloseHandle(hOut);
    if (hErr && hErr != INVALID_HANDLE_VALUE) CloseHandle(hErr);
    if (hIn && hIn != INVALID_HANDLE_VALUE) CloseHandle(hIn);

    if (!ok) {
        char errBuf[256];
        snprintf(errBuf, sizeof(errBuf), "spawn failed: CreateProcess error %lu", createErr);
        return ev::throwTypeError(errBuf);
    }
    startChild(pi, opts.detached);
    CloseHandle(pi.hThread);
    handle->process = pi.hProcess;
    handle->pid = pi.dwProcessId;
#else
    int outPipe[2] = {-1, -1}, errPipe[2] = {-1, -1}, inPipe[2] = {-1, -1};
    if (opts.pipeStdio) {
        if (makeCloexecPipe(outPipe) != 0 ||
            makeCloexecPipe(errPipe) != 0 ||
            makeCloexecPipe(inPipe) != 0) {
            for (int fd : { outPipe[0], outPipe[1], errPipe[0], errPipe[1],
                            inPipe[0], inPipe[1] })
                if (fd >= 0) ::close(fd);
            return ev::throwTypeError("spawn: cannot create stdio pipes");
        }
        handle->outRead = outPipe[0];
        handle->errRead = errPipe[0];
        handle->inWrite = inPipe[1];
#ifdef __linux__
        fcntl(outPipe[0], F_SETPIPE_SZ, static_cast<int>(kPipeBufferBytes));
        fcntl(errPipe[0], F_SETPIPE_SZ, static_cast<int>(kPipeBufferBytes));
        fcntl(inPipe[1],  F_SETPIPE_SZ, static_cast<int>(kPipeBufferBytes));
#endif
    }
    auto closeChildEnds = [&]() {
        if (!opts.pipeStdio) return;
        if (outPipe[1] >= 0) { ::close(outPipe[1]); outPipe[1] = -1; }
        if (errPipe[1] >= 0) { ::close(errPipe[1]); errPipe[1] = -1; }
        if (inPipe[0]  >= 0) { ::close(inPipe[0]);  inPipe[0]  = -1; }
    };

    int execPipe[2] = {-1, -1};
    if (makeCloexecPipe(execPipe) != 0) {
        closeChildEnds();
        return ev::throwTypeError("spawn failed: pipe");
    }

    // Prepare argv and envp BEFORE fork() so the child performs no heap allocation.
    std::string shellLine;
    std::vector<char*> cArgv;
    if (opts.shell) {
        shellLine = file;
        for (const auto& aItem : args) { shellLine += " "; shellLine += aItem; }
        cArgv.push_back(const_cast<char*>("sh"));
        cArgv.push_back(const_cast<char*>("-c"));
        cArgv.push_back(const_cast<char*>(shellLine.c_str()));
    } else {
        cArgv.push_back(const_cast<char*>(file.c_str()));
        for (const auto& aItem : args) cArgv.push_back(const_cast<char*>(aItem.c_str()));
    }
    cArgv.push_back(nullptr);
    std::vector<std::string> envStrs;
    std::vector<char*> envp;
    if (opts.hasEnv) {
        envStrs = buildEnvStrings(opts.env);
        for (auto& s : envStrs) envp.push_back(const_cast<char*>(s.c_str()));
        envp.push_back(nullptr);
    }

    const pid_t parent = getpid();
    pid_t pid = fork();
    if (pid < 0) {
        close(execPipe[0]);
        close(execPipe[1]);
        closeChildEnds();
        return ev::throwTypeError("spawn failed: fork");
    }
    if (pid == 0) {
        close(execPipe[0]);
        if (opts.detached) {
            setsid();
            if (!opts.pipeStdio) {
                int devnull = open("/dev/null", O_RDWR);
                if (devnull >= 0) {
                    dup2(devnull, STDIN_FILENO);
                    if (opts.stdoutFile.empty()) dup2(devnull, STDOUT_FILENO);
                    if (opts.stderrFile.empty()) dup2(devnull, STDERR_FILENO);
                    if (devnull > 2) close(devnull);
                }
            }
        } else {
            dieWithParent(parent);
        }
        if (opts.pipeStdio) {
            ::close(outPipe[0]);
            ::close(errPipe[0]);
            ::close(inPipe[1]);
            dup2(outPipe[1], STDOUT_FILENO);
            dup2(errPipe[1], STDERR_FILENO);
            dup2(inPipe[0],  STDIN_FILENO);
            ::close(outPipe[1]);
            ::close(errPipe[1]);
            ::close(inPipe[0]);
        }
        if (!opts.cwd.empty()) {
            if (chdir(opts.cwd.c_str()) != 0) {
                const int why = errno;
                [[maybe_unused]] const ssize_t told = write(execPipe[1], &why, sizeof(why));
                _exit(127);
            }
        }
        if (!opts.stdoutFile.empty()) {
            int fd = open(opts.stdoutFile.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644);
            if (fd < 0) _exit(127);
            dup2(fd, STDOUT_FILENO);
            if (opts.stderrFile == opts.stdoutFile) dup2(fd, STDERR_FILENO);
            close(fd);
        }
        if (!opts.stderrFile.empty() && opts.stderrFile != opts.stdoutFile) {
            int fd = open(opts.stderrFile.c_str(), O_WRONLY | O_CREAT | O_TRUNC, 0644);
            if (fd < 0) _exit(127);
            dup2(fd, STDERR_FILENO);
            close(fd);
        }
        if (opts.hasEnv) {
            environ = envp.data();
        }
        execvp(opts.shell ? "/bin/sh" : file.c_str(), cArgv.data());
        int execErrno = errno;
        const char* p = reinterpret_cast<const char*>(&execErrno);
        size_t left = sizeof(execErrno);
        while (left > 0) {
            ssize_t n = write(execPipe[1], p, left);
            if (n <= 0) break;
            p += n;
            left -= static_cast<size_t>(n);
        }
        _exit(127);
    }
    handle->pid = pid;

    closeChildEnds();

    close(execPipe[1]);
    int childErrno = 0;
    ssize_t got = read(execPipe[0], &childErrno, sizeof(childErrno));
    close(execPipe[0]);
    if (got == static_cast<ssize_t>(sizeof(childErrno)) && childErrno != 0) {
        int status = 0;
        waitpid(pid, &status, 0);
        return ev::throwTypeError(("spawn failed: " + file + ": " + strerror(childErrno)).c_str());
    }
#endif

    if (opts.pipeStdio) {
        handle->piped = true;
        handle->out.highWater = static_cast<size_t>(opts.highWaterMark);
        handle->err.highWater = static_cast<size_t>(opts.highWaterMark);
        ChildHandle* hp = handle.get();
        hp->outThread = std::thread(pipeReader, hp->outRead, &hp->out, &hp->closing);
        hp->errThread = std::thread(pipeReader, hp->errRead, &hp->err, &hp->closing);
    }

    int id = g_nextChildId.fetch_add(1);
    int pidVal = (int)handle->pid;
    bool piped = handle->piped;
    handle->held = holdGatedAccess(ev::AccessKind::Spawn, line,
                                   [id](const std::string& refusal) { revokeChild(id, refusal); });
    {
        std::lock_guard<std::mutex> lock(g_childMutex);
        g_children[id] = std::move(handle);
    }

    ObjectBuilder obj;
    obj.set("id", ev::fromDouble(id));
    obj.set("pid", ev::fromDouble(pidVal));
    obj.set("piped", ev::fromBool(piped));
    return obj.get();
}

// The grant the child was started under was taken back: it is killed, and
// its exit carries the refusal (ChildProcess emits it as 'error').
static void revokeChild(int id, const std::string& refusal)
{
    std::lock_guard<std::mutex> lock(g_childMutex);
    auto it = g_children.find(id);
    if (it == g_children.end()) return;
    ChildHandle* h = it->second.get();
    h->held = 0;
    if (h->exitReported) return;
    h->revokedBy = refusal;
#ifdef _WIN32
    if (h->process) TerminateProcess(h->process, 1);
#else
    if (h->pid > 0) ::kill(h->pid, SIGKILL);
#endif
}

// __brokit_cp_childPoll(id)
bronze::Value js_childPoll(bronze::Value, std::span<const bronze::Value> a)
{
    if (a.empty()) return ev::throwTypeError("childPoll: id required");
    int id = i32At(a, 0);

    std::shared_ptr<ChildHandle> h;
    std::string revokedCopy;
    bool alreadyReported = false;
    int prevExitCode = 0;
    std::string prevSig;
    {
        std::lock_guard<std::mutex> lock(g_childMutex);
        auto it = g_children.find(id);
        if (it == g_children.end()) {
            return ev::throwRangeError(("childPoll: unknown child id " + std::to_string(id)).c_str());
        }
        h = it->second;
        alreadyReported = h->exitReported;
        prevExitCode = h->exitCode;
        prevSig = h->signal;
        revokedCopy = h->revokedBy;
    }

    auto exitInfo = [&](int code, const std::string& sig, const std::string& revoked) {
        ObjectBuilder obj;
        obj.set("exitCode", ev::fromDouble(code));
        if (sig.empty()) obj.set("signal", ev::null());
        else             obj.set("signal", ev::fromUtf8(sig));
        if (!revoked.empty()) obj.set("revoked", newAccessError(revoked, kSpawnDeniedCode));
        return obj.get();
    };

    if (alreadyReported) return exitInfo(prevExitCode, prevSig, revokedCopy);

#ifdef _WIN32
    DWORD status = WaitForSingleObject(h->process, 0);
    if (status == WAIT_TIMEOUT) {
        return ev::null();
    }
    DWORD code = 0;
    GetExitCodeProcess(h->process, &code);
    CloseHandle(h->process);
    h->process = nullptr;
    int exitCode = (int)code;
    std::string sig;
#else
    int status = 0;
    pid_t r = waitpid(h->pid, &status, WNOHANG);
    if (r == 0) return ev::null();
    int exitCode = -1;
    std::string sig;
    if (r > 0) {
        if (WIFEXITED(status)) exitCode = WEXITSTATUS(status);
        else if (WIFSIGNALED(status)) {
            exitCode = 128 + WTERMSIG(status);
            const char* name = signalName(WTERMSIG(status));
            sig = name ? name : "SIG" + std::to_string(WTERMSIG(status));
        }
    }
#endif

    uint64_t heldToRelease = 0;
    {
        std::lock_guard<std::mutex> lock(g_childMutex);
        h->exitCode = exitCode;
        h->signal = sig;
        h->exitReported = true;
        revokedCopy = h->revokedBy;
        heldToRelease = h->held;
        h->held = 0;
        if (!h->piped) {
            g_children.erase(id);
        }
    }
    releaseHeldAccess(heldToRelease);

    return exitInfo(exitCode, sig, revokedCopy);
}

// __brokit_cp_childRead(id, which?): what stdout (1) and stderr (2) have; both
// unless `which` says. One not asked for keeps its bytes, and the child waits
// when they are many.
bronze::Value js_childRead(bronze::Value, std::span<const bronze::Value> a)
{
    if (a.empty()) return ev::throwTypeError("childRead: id required");
    int id = i32At(a, 0);
    const int which = a.size() > 1 && ev::isNumber(a[1]) ? i32At(a, 1) : 3;

    std::shared_ptr<ChildHandle> h;
    {
        std::lock_guard<std::mutex> lock(g_childMutex);
        auto it = g_children.find(id);
        if (it == g_children.end())
            return ev::throwRangeError(("childRead: unknown child id " + std::to_string(id)).c_str());
        h = it->second;
    }
    if (!h->piped)
        return ev::throwTypeError(("childRead: child " + std::to_string(id) + " was not spawned with stdio:'pipe'").c_str());

    // Each chunk is stored on the rooted result the moment it is made: a raw
    // Value held while the next one allocates would go stale.
    ObjectBuilder obj;
    auto take = [&](PipeBuf& buf, std::string_view key, bool& eofOut, bool wanted) {
        if (!wanted) {
            obj.set(key, ev::null());
            return;
        }
        std::vector<uint8_t> drained;
        {
            std::lock_guard<std::mutex> lock(buf.m);
            drained.swap(buf.data);
            eofOut = buf.eof;
        }
        if (!drained.empty()) buf.cv.notify_all();
        obj.set(key, drained.empty()
            ? ev::null()
            : stringToOutput(std::string(reinterpret_cast<const char*>(drained.data()), drained.size()), "buffer"));
    };

    bool outEof = false, errEof = false;
    take(h->out, "stdout", outEof, (which & 1) != 0);
    take(h->err, "stderr", errEof, (which & 2) != 0);

    obj.set("stdoutEof", ev::fromBool(outEof));
    obj.set("stderrEof", ev::fromBool(errEof));
    return obj.get();
}

// __brokit_cp_childWrite(id, data)
bronze::Value js_childWrite(bronze::Value, std::span<const bronze::Value> a)
{
    if (a.size() < 2) return ev::throwTypeError("childWrite: id and data required");
    int id = i32At(a, 0);

    // Extract JS payload BEFORE looking up the handle so a getter cannot invalidate it.
    std::vector<uint8_t> payload;
    if (auto info = ev::typedArrayInfo(a[1])) {
        if (info.data && info.byteLength) payload.assign(info.data, info.data + info.byteLength);
    } else if (auto infoAb = ev::arrayBufferInfo(a[1])) {
        if (infoAb.data && infoAb.byteLength) payload.assign(infoAb.data, infoAb.data + infoAb.byteLength);
    } else {
        std::string tmp = ev::toUtf8(a[1]);
        payload.assign(tmp.begin(), tmp.end());
    }

    std::shared_ptr<ChildHandle> h;
    {
        std::lock_guard<std::mutex> lock(g_childMutex);
        auto it = g_children.find(id);
        if (it == g_children.end())
            return ev::throwRangeError(("childWrite: unknown child id " + std::to_string(id)).c_str());
        h = it->second;
    }
    if (!h->piped)
        return ev::throwTypeError(("childWrite: child " + std::to_string(id) + " was not spawned with stdio:'pipe'").c_str());

    const uint8_t* bytes = payload.data();
    const size_t len = payload.size();
    if (len == 0) return ev::fromDouble(0);

    std::lock_guard<std::mutex> lock(h->stdinMutex);
    size_t written = 0;
#ifdef _WIN32
    if (!h->inWrite) return ev::fromDouble(-1);
    while (written < len) {
        DWORD n = 0;
        if (!WriteFile(h->inWrite, bytes + written,
                       static_cast<DWORD>(len - written), &n, nullptr) || n == 0)
            break;
        written += n;
    }
#else
    if (h->inWrite < 0) return ev::fromDouble(-1);
    while (written < len) {
        ssize_t n = ::write(h->inWrite, bytes + written, len - written);
        if (n < 0) {
            if (errno == EINTR) continue;
            break;
        }
        if (n == 0) break;
        written += static_cast<size_t>(n);
    }
#endif
    return ev::fromDouble(static_cast<double>(written));
}

// __brokit_cp_childCloseStdin(id)
bronze::Value js_childCloseStdin(bronze::Value, std::span<const bronze::Value> a)
{
    if (a.empty()) return ev::throwTypeError("childCloseStdin: id required");
    int id = i32At(a, 0);

    std::shared_ptr<ChildHandle> h;
    {
        std::lock_guard<std::mutex> lock(g_childMutex);
        auto it = g_children.find(id);
        if (it == g_children.end()) return ev::fromBool(false);
        h = it->second;
    }
    h->closeStdin();
    return ev::fromBool(true);
}

// __brokit_cp_childRelease(id)
bronze::Value js_childRelease(bronze::Value, std::span<const bronze::Value> a)
{
    if (a.empty()) return ev::throwTypeError("childRelease: id required");
    int id = i32At(a, 0);

    std::shared_ptr<ChildHandle> doomed;
    {
        std::lock_guard<std::mutex> lock(g_childMutex);
        auto it = g_children.find(id);
        if (it == g_children.end()) return ev::fromBool(false);
        doomed = std::move(it->second);
        g_children.erase(it);
    }
    return ev::fromBool(true);
}

// __brokit_cp_childKill(id, signal?)
bronze::Value js_childKill(bronze::Value, std::span<const bronze::Value> a)
{
    if (a.empty()) return ev::throwTypeError("childKill: id required");
    int id = i32At(a, 0);
#ifndef _WIN32
    int sig = SIGTERM;
    if (a.size() >= 2 && ev::isString(a[1])) {
        std::string s = ev::toUtf8(a[1]);
        const int n = signalNumber(s.c_str());
        if (n > 0) sig = n;
    } else if (a.size() >= 2 && ev::isNumber(a[1])) {
        const double d = ev::toDouble(a[1]);
        if (std::isfinite(d) && d > 0 && d <= 1024) sig = int(d);
    }
#endif

    std::lock_guard<std::mutex> lock(g_childMutex);
    auto it = g_children.find(id);
    if (it == g_children.end()) return ev::fromBool(false);
    ChildHandle* h = it->second.get();
    if (h->exitReported) return ev::fromBool(false);
#ifdef _WIN32
    if (h->process) TerminateProcess(h->process, 1);
#else
    if (h->pid > 0) ::kill(h->pid, sig);
#endif
    return ev::fromBool(true);
}

void resetChildProcesses()
{
    const std::thread::id self = std::this_thread::get_id();
    std::vector<std::shared_ptr<ChildHandle>> doomed;
    {
        std::lock_guard<std::mutex> lock(g_childMutex);
        for (auto it = g_children.begin(); it != g_children.end();) {
            if (it->second->owner != self) { ++it; continue; }
            doomed.push_back(std::move(it->second));
            it = g_children.erase(it);
        }
    }
    // Killed outside the lock, and the handles destroyed there too: a piped
    // child's destructor joins its reader threads.
    for (auto& h : doomed) {
        if (h->exitReported || h->detached) continue;
#ifdef _WIN32
        if (h->process) TerminateProcess(h->process, 1);
#else
        if (h->pid > 0 && ::kill(h->pid, SIGKILL) == 0) {
            // Reaped off this thread: SIGKILL ends it promptly, but a child
            // stuck in the kernel (a hung network mount) would hold a
            // blocking wait here, and the reload with it. The handle's own
            // non-blocking wait is skipped, so this thread is the only one
            // that waits for the pid and cannot reap a reused one.
            const pid_t pid = h->pid;
            h->exitReported = true;
            std::thread([pid] {
                int status = 0;
                while (waitpid(pid, &status, 0) < 0 && errno == EINTR) {}
            }).detach();
        }
#endif
    }
    doomed.clear();
}

} // namespace brokit::api
