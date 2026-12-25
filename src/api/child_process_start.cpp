// Starting a program on POSIX: all that needs memory is made ready first, then a child that only makes system calls
// takes its streams, its folder and its place.
//
// On Linux the child borrows this process's memory until it runs the program (clone with CLONE_VM | CLONE_VFORK, as
// posix_spawn does). A fork() copies the tables of all memory first, during which the calling thread, a page's, stands
// still: 60 ms with 2 GB in use, where this takes well under one.

#include "api/child_process_internal.h"

#ifndef _WIN32

#include <algorithm>
#include <string_view>

#if defined(__SANITIZE_THREAD__) || defined(__SANITIZE_ADDRESS__)
#define BROKIT_SANITIZED 1
#elif defined(__has_feature)
#if __has_feature(thread_sanitizer) || __has_feature(address_sanitizer) || __has_feature(memory_sanitizer)
#define BROKIT_SANITIZED 1
#endif
#endif

// A child in the same memory would write into the sanitizers' own state of the thread that waits for it.
#if defined(__linux__) && !defined(BROKIT_SANITIZED)
#define BROKIT_BORROWS 1
#include <sched.h>
#include <sys/mman.h>
#endif

extern char** environ;

namespace brokit {
namespace api {

namespace {

struct Ready {
    const ChildStart* how;
    pid_t parent;
    std::vector<std::string> paths;  // where the program may be, in the order of PATH
    std::vector<char*> argv, script, envp;
    char** env;
    int fail = -1;                   // where the child writes why it could not start
    sigset_t mask;                   // of the calling thread, which the program gets
};

/// The places of `file`: itself when it has a slash, else in each folder of the child's own PATH.
std::vector<std::string> placesOf(const std::string& file, char** env) {
    if (file.find('/') != std::string::npos) return {file};
    if (file.empty()) return {};
    std::string path = "/bin:/usr/bin";
    for (char** e = env; e && *e; ++e)
        if (std::string_view(*e).substr(0, 5) == "PATH=") { path = *e + 5; break; }
    std::vector<std::string> out;
    for (size_t from = 0; from <= path.size();) {
        const size_t to = std::min(path.find(':', from), path.size());
        out.push_back(to == from ? file : path.substr(from, to - from) + "/" + file);
        from = to + 1;
    }
    return out;
}

[[noreturn]] void giveUp(int fail, int why) {
    [[maybe_unused]] const ssize_t told = write(fail, &why, sizeof(why));
    _exit(127);
}

void redirect(const char* file, int to, int fail) {
    const int fd = open(file, O_WRONLY | O_CREAT | O_TRUNC, 0644);
    if (fd < 0) giveUp(fail, errno);
    dup2(fd, to);
    if (fd != to) close(fd);
}

// In the child. It may be in the memory of its parent: no allocation, no locks, and nothing is changed that the parent reads.
[[noreturn]] void run(Ready& r) {
    const ChildStart& how = *r.how;
#ifdef BROKIT_BORROWS
    // The handlers of this program would run in its memory; they are not for the child.
    for (int s = 1; s < NSIG; ++s) {
        struct sigaction is;
        if (sigaction(s, nullptr, &is) == 0 && is.sa_handler != SIG_DFL && is.sa_handler != SIG_IGN) {
            struct sigaction plain {};
            plain.sa_handler = SIG_DFL;
            sigaction(s, &plain, nullptr);
        }
    }
#endif
    if (how.detached) {
        setsid();
        if (how.in < 0) {
            const int null = open("/dev/null", O_RDWR);
            if (null >= 0) {
                dup2(null, STDIN_FILENO);
                if (how.outFile.empty()) dup2(null, STDOUT_FILENO);
                if (how.errFile.empty()) dup2(null, STDERR_FILENO);
                if (null > 2) close(null);
            }
        }
    } else {
#ifdef __linux__
        // It fires when the thread that started the program ends; one that ended before is found by getppid().
        prctl(PR_SET_PDEATHSIG, SIGKILL);
        if (getppid() != r.parent) _exit(127);
#endif
    }
    // The ends of the pipes themselves are closed when the program begins.
    if (how.in >= 0) dup2(how.in, STDIN_FILENO);
    if (how.out >= 0) dup2(how.out, STDOUT_FILENO);
    if (how.err >= 0) dup2(how.err, STDERR_FILENO);
    if (!how.cwd.empty() && chdir(how.cwd.c_str()) != 0) giveUp(r.fail, errno);
    if (!how.outFile.empty()) redirect(how.outFile.c_str(), STDOUT_FILENO, r.fail);
    if (!how.errFile.empty()) {
        if (how.errFile == how.outFile) dup2(STDOUT_FILENO, STDERR_FILENO); else redirect(how.errFile.c_str(), STDERR_FILENO, r.fail);
    }
    pthread_sigmask(SIG_SETMASK, &r.mask, nullptr);

    int why = ENOENT;
    for (const std::string& path : r.paths) {
        execve(path.c_str(), r.argv.data(), r.env);
        if (errno == ENOEXEC) {  // a script that does not say what runs it
            r.script[1] = const_cast<char*>(path.c_str());
            execve("/bin/sh", r.script.data(), r.env);
        }
        // One that may not be run is told of only when no other is found.
        if (errno == EACCES) why = EACCES;
        else if (errno != ENOENT && errno != ENOTDIR) { why = errno; break; }
    }
    giveUp(r.fail, why);
}

#ifdef BROKIT_BORROWS
int begin(void* r) { run(*static_cast<Ready*>(r)); }
#endif

}  // namespace

ChildStarted startProgram(const ChildStart& how) {
    Ready r{&how, getpid(), {}, {}, {}, {}, environ, -1, {}};
    std::vector<std::string> own;
    if (how.env) {
        own = buildEnvStrings(*how.env);
        for (auto& s : own) r.envp.push_back(s.data());
        r.envp.push_back(nullptr);
        r.env = r.envp.data();
    }
    for (const auto& a : how.argv) r.argv.push_back(const_cast<char*>(a.c_str()));
    r.argv.push_back(nullptr);
    r.script = {const_cast<char*>("sh"), nullptr};
    r.script.insert(r.script.end(), r.argv.begin() + 1, r.argv.end());
    r.paths = placesOf(how.file, r.env);

    int fail[2] = {-1, -1};
    if (makeCloexecPipe(fail) != 0) return {-1, errno, true};
    r.fail = fail[1];

    pid_t pid;
#ifdef BROKIT_BORROWS
    constexpr size_t kStack = 256 * 1024;
    void* stack = mmap(nullptr, kStack, PROT_READ | PROT_WRITE, MAP_PRIVATE | MAP_ANONYMOUS | MAP_STACK, -1, 0);
    if (stack == MAP_FAILED) {
        const int why = errno;
        close(fail[0]);
        close(fail[1]);
        return {-1, why, true};
    }
    sigset_t all;
    sigfillset(&all);
    pthread_sigmask(SIG_SETMASK, &all, &r.mask);
    pid = clone(begin, static_cast<char*>(stack) + kStack, CLONE_VM | CLONE_VFORK | SIGCHLD, &r);
    const int trouble = errno;
    pthread_sigmask(SIG_SETMASK, &r.mask, nullptr);
    munmap(stack, kStack);
#else
    pthread_sigmask(SIG_SETMASK, nullptr, &r.mask);
    pid = fork();
    if (pid == 0) run(r);
    const int trouble = errno;
#endif
    close(fail[1]);
    if (pid < 0) {
        close(fail[0]);
        return {-1, trouble, true};
    }
    int why = 0;
    ssize_t heard;
    do heard = read(fail[0], &why, sizeof(why)); while (heard < 0 && errno == EINTR);
    close(fail[0]);
    if (heard == static_cast<ssize_t>(sizeof(why)) && why != 0) {
        int ended = 0;
        while (waitpid(pid, &ended, 0) < 0 && errno == EINTR) {}
        return {-1, why, false};
    }
    return {pid, 0, false};
}

}  // namespace api
}  // namespace brokit

#endif  // !_WIN32
