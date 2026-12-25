// require(): which file a specifier names, and running it.
//
// A name is one of the registry's (__brokit_modules), or a file, or a package:
// bronze's resolver finds those (modules/node_resolve.h), as it does for what
// is compiled in, so that both name the same file. The halves in JavaScript are
// js/node_modules.js, which makes each module's `module` and `require`, and
// js/node_module.js, the `module` module, which takes loading over where a
// program has put a hook of its own in (__brokit_require_through).

#include "api/api.h"
#include "api/access_policy.h"
#include "api/arg_reader.h"
#include "api/node_natives.h"
#include "runtime/runtime.h"

#include "embed/embed_access.h"
#include "lex/lexer.h"
#include "modules/commonjs.h"
#include "modules/node_resolve.h"
#include "modules/resolve.h"
#include "parse/parser.h"
#include "parse/source_options.h"

#include <algorithm>
#include <filesystem>
#include <fstream>
#include <span>
#include <sstream>
#include <string>
#include <vector>

namespace brokit::api {

namespace fs = std::filesystem;
namespace modules = bronze::modules;

static thread_local std::vector<fs::path> g_requireDirStack;
// Where a relative require() resolves when no file is being run: a page's
// script, or a timer or event handler it left behind, has no file of its own
// on the stack. The host sets it to the app's directory; empty, the cwd.
static thread_local fs::path g_requireBase;
static thread_local RequireEvaluator g_requireEvaluator;
// ES modules being run by a require() now: one that requires itself has no
// namespace to give yet.
static thread_local std::vector<std::string> g_importing;

void setRequireBasePath(const fs::path& dir) { g_requireBase = dir; }

void setRequireEvaluator(RequireEvaluator evaluator) { g_requireEvaluator = std::move(evaluator); }

void pushRequireDir(const fs::path& dir) { g_requireDirStack.push_back(dir); }

void popRequireDir()
{
    if (!g_requireDirStack.empty()) g_requireDirStack.pop_back();
}

namespace {

fs::path callerDir()
{
    if (!g_requireDirStack.empty()) return g_requireDirStack.back();
    if (!g_requireBase.empty()) return g_requireBase;
    std::error_code ec;
    return fs::current_path(ec);
}

// Paths are UTF-8 on this side, as scripts have them, whatever the ANSI code
// page is that path::string() gives on Windows.
std::string utf8Of(const fs::path& p)
{
    const std::u8string u = p.u8string();
    return std::string(u.begin(), u.end());
}

fs::path pathOf(const std::string& s) { return fs::path(std::u8string(s.begin(), s.end())); }

bool isPathSpec(const std::string& s)
{
    if (s == "." || s == "..") return true;
    if (s.rfind("./", 0) == 0 || s.rfind("../", 0) == 0) return true;
    if (s.rfind(".\\", 0) == 0 || s.rfind("..\\", 0) == 0) return true;
    if (!s.empty() && (s[0] == '/' || s[0] == '\\')) return true;
    return s.size() > 2 && s[1] == ':' && (s[2] == '/' || s[2] == '\\');
}

// Whether the gate would let `path` be read, by what is decided already: for
// the package.json files on the way up, each of which would else be a question.
bool readableQuietly(const fs::path& path)
{
    if (!accessPolicyActive()) return true;
    return ev::checkAccessWithoutAsking(ev::AccessKind::Read, absoluteFsPath(utf8Of(path))).empty();
}

struct Located {
    fs::path file;
    bool emptyModule = false;   // a `browser` map's false
    // Why there is none: the gate's refusal for `denied`, or an error.
    std::string refusal, denied;
    std::string message, code;
};

Located notFound(const std::string& spec)
{
    Located out;
    out.message = "Cannot find module '" + spec + "'";
    out.code = "MODULE_NOT_FOUND";
    return out;
}

Located locateFile(const std::string& spec, const fs::path& base)
{
    std::error_code ec;
    fs::path p = pathOf(spec);
    if (!p.is_absolute()) p = base / p;
    p = p.lexically_normal();
    const std::string s = utf8Of(p);

    Located out;
    auto refused = [&out](const std::string& candidate) {
        out.refusal = fsRefusal(candidate, FsAccess::Read);
        if (!out.refusal.empty()) out.denied = candidate;
        return !out.refusal.empty();
    };
    std::vector<std::string> candidates = {s, s + ".js", s + ".ts", s + ".json", s + ".node"};
    const bool folder = !s.empty() && (s.back() == '/' || s.back() == '\\');
    if (folder) candidates.clear();
    for (const std::string& candidate : candidates) {
        if (refused(candidate)) return out;
        if (fs::is_regular_file(pathOf(candidate), ec)) { out.file = pathOf(candidate); return out; }
    }
    const std::string manifest = utf8Of(p / "package.json");
    if (refused(manifest)) return out;
    if (fs::is_regular_file(pathOf(manifest), ec)) {
        fs::path entry = p;
        if (modules::completePath(entry, {})) { out.file = entry; return out; }
    }
    for (const char* index : {"index.js", "index.ts", "index.json"}) {
        const std::string candidate = utf8Of(p / index);
        if (refused(candidate)) return out;
        if (fs::is_regular_file(pathOf(candidate), ec)) { out.file = pathOf(candidate); return out; }
    }
    if (s.size() > 3 && s.compare(s.size() - 3, 3, ".js") == 0) {
        const std::string source = s.substr(0, s.size() - 3) + ".ts";
        if (refused(source)) return out;
        if (fs::is_regular_file(pathOf(source), ec)) { out.file = pathOf(source); return out; }
    }
    return notFound(spec);
}

// A package the gate keeps from the program is one that is not there.
bool packageHidden(const std::string& spec, const fs::path& base)
{
    if (!accessPolicyActive()) return false;
    fs::path own;
    if (modules::packageScope(base / "x.js", own) && !readableQuietly(own)) return true;
    if (spec[0] == '#') return false;
    size_t cut = spec.find('/');
    if (spec[0] == '@' && cut != std::string::npos) cut = spec.find('/', cut + 1);
    const fs::path name = pathOf(spec.substr(0, cut));
    std::error_code ec;
    for (fs::path dir = base;; dir = dir.parent_path()) {
        const fs::path found = dir / "node_modules" / name;
        if (fs::is_directory(found, ec)) return !fsRefusal(utf8Of(found), FsAccess::Read).empty();
        if (dir.empty() || dir == dir.parent_path()) return false;
    }
}

Located locatePackage(const std::string& spec, const fs::path& base)
{
    modules::Request request;
    request.specifier = spec;
    // `require('buffer/')` says the package and not Node's module.
    if (request.specifier.size() > 1 && request.specifier.back() == '/') request.specifier.pop_back();
    request.importer = base / "x.js";
    request.kind = modules::RequestKind::Require;
    if (request.specifier.empty() || packageHidden(request.specifier, base)) return notFound(spec);

    modules::Request asked = request;
    modules::Resolution found;
    if (modules::replacePackageForBrowser(request, asked.specifier, found.path) != modules::BrowserPackage::File) {
        found = modules::resolvePackage(asked);
        if (found.ok()) modules::replaceFileForBrowser(found.path);
    }
    Located out;
    if (modules::isEmptyModule(found.path)) {
        out.emptyModule = true;
        return out;
    }
    if (!found.ok()) {
        if (found.code == "MODULE_NOT_FOUND" || found.code == "ERR_MODULE_NOT_FOUND") {
            // One that is there and lacks the file says which; one that is not is only not found.
            out = notFound(spec);
            if (found.error.rfind("no package named", 0) != 0) out.message += ": " + found.error;
            return out;
        }
        out.message = found.error;
        out.code = found.code;
        return out;
    }
    out.file = found.path;
    return out;
}

Located locate(const std::string& spec, const fs::path& base)
{
    Located out = isPathSpec(spec) ? locateFile(spec, base) : locatePackage(spec, base);
    if (out.file.empty()) return out;
    std::error_code ec;
    fs::path real = fs::weakly_canonical(out.file, ec);
    if (!ec) out.file = real;
    // Asked of the file itself, past any link, and before the cache too: a
    // module loaded while it was allowed is not handed out once it no longer is.
    const std::string file = utf8Of(out.file);
    out.refusal = fsRefusal(file, FsAccess::Read);
    if (!out.refusal.empty()) out.denied = file;
    return out;
}

// Node's rule: the extension, then the package's `type`, then what the text is.
bool isEsModule(const fs::path& file, const std::string& source)
{
    const std::string ext = file.extension().string();
    if (ext == ".mjs" || ext == ".mts") return true;
    if (ext == ".cjs" || ext == ".cts") return false;
    fs::path manifest;
    if (modules::packageScope(file, manifest) && readableQuietly(manifest) && modules::packageType(file) == "module") return true;
    if (source.find("import") == std::string::npos && source.find("export") == std::string::npos) return false;
    const std::string name = utf8Of(file);
    const bronze::SourceBuffer buffer(name, source);
    bronze::DiagnosticSink diags;
    bronze::Lexer lexer(buffer, diags);
    lexer.setJsx(bronze::isJsxPath(name), bronze::Parser::isTypeScriptPath(name));
    const std::vector<bronze::Token> tokens = lexer.lex();
    return !diags.hasErrors() && modules::hasModuleSyntax(tokens);
}

std::string quoted(const std::string& in)
{
    return modules::jsStringLiteral(in);
}

// The name a module is compiled under: its own, but for `.cjs`, whose envelope
// bronze would take for the CommonJS file itself and wrap a second time.
std::string compiledName(const std::string& file)
{
    if (file.ends_with(".cjs")) return file + ".js";
    if (file.ends_with(".cts")) return file + ".ts";
    return file;
}

// The module's text as the body of a function, all on the first line, so that
// the lines of a stack are the file's.
void runEnvelope(std::string source, const std::string& file, const std::string& dir)
{
    if (source.rfind("\xEF\xBB\xBF", 0) == 0) source.erase(0, 3);
    if (source.rfind("#!", 0) == 0) source.replace(0, 2, "//");
    const std::string wrapped =
        "(function(module) { var done = false; try { (function(exports, require, module, __filename, __dirname) { " +
        source +
        "\n}).call(module.exports, module.exports, globalThis.__brokit_module_require(module), module, " + quoted(file) +
        ", " + quoted(dir) + "); done = true; } finally { globalThis.__brokit_module_end(module, done); } })"
        "(globalThis.__brokit_module_begin(" + quoted(file) + ", " + quoted(dir) + "));\n";

    RequireDirGuard guard{pathOf(dir)};
    if (g_requireEvaluator) {
        const ev::CallResult res = g_requireEvaluator(wrapped, compiledName(file));
        if (res.thrown) {
            ev::Persistent thrown{res.value};
            ev::throwValue(thrown.get());
        }
        return;
    }
    Runtime rt;
    if (!rt.eval(wrapped, file)) ev::throwError("Failed to evaluate module '" + file + "'");
}

Value cached(const std::string& file)
{
    ev::Persistent cache{ev::getGlobal("__brokit_module_cache")};
    return ev::isObject(cache.get()) ? ev::getProperty(cache.get(), file) : ev::undefined();
}

Value remember(const std::string& file, Value exports)
{
    ev::Persistent value{exports};
    ev::Persistent cache{ev::getGlobal("__brokit_module_cache")};
    if (!ev::isObject(cache.get())) {
        cache.set(ev::createObject());
        ev::setGlobalValue("__brokit_module_cache", cache.get());
    }
    ev::setProperty(cache.get(), file, value.get());
    return value.get();
}

// An ES module's namespace: a unit beside the file imports it, so that it is
// bronze's module graph that loads it and what it imports.
Value importNow(const fs::path& path, const std::string& file)
{
    if (!g_requireEvaluator) {
        return throwAccessError("require() of the ES module '" + file + "' needs a host that compiles while it runs", "ERR_REQUIRE_ESM");
    }
    if (std::find(g_importing.begin(), g_importing.end(), file) != g_importing.end()) {
        return throwAccessError("Cannot require() ES Module " + file + " in a cycle.", "ERR_REQUIRE_CYCLE_MODULE");
    }
    ev::setGlobalValue("__brokit_module_namespace", ev::undefined());
    const std::string code = "import * as all from " + quoted("./" + utf8Of(path.filename())) +
                             ";\nglobalThis.__brokit_module_namespace = all;\n";
    g_importing.push_back(file);
    ev::CallResult res;
    {
        RequireDirGuard guard{path.parent_path()};
        res = g_requireEvaluator(code, utf8Of(path.parent_path() / (path.filename().u8string() + u8" (required).js")));
    }
    ev::Persistent result{res.value};
    g_importing.pop_back();
    if (res.thrown) return ev::throwValue(result.get());
    ev::Persistent space{ev::getGlobal("__brokit_module_namespace")};
    if (!ev::isObject(space.get())) {
        return throwAccessError("require() cannot be used on an ESM graph with top-level await. Use import() instead. (" + file + ")",
                                "ERR_REQUIRE_ASYNC_MODULE");
    }
    // The name a module may give what require() is to answer.
    ev::Persistent own{ev::getProperty(space.get(), "module.exports")};
    return remember(file, ev::isUndefined(own.get()) ? space.get() : own.get());
}

Value throwLocated(const Located& at)
{
    if (!at.refusal.empty()) return throwFsDenied(at.refusal, at.denied);
    return throwAccessError(at.message, at.code.c_str());
}

Value loadFileModule(const std::string& spec)
{
    const Located at = locate(spec, callerDir());
    if (at.emptyModule) return ev::createObject();
    if (at.file.empty() || !at.refusal.empty()) return throwLocated(at);

    const std::string file = utf8Of(at.file);
    {
        const Value hit = cached(file);
        if (!ev::isUndefined(hit)) return hit;
    }
    if (at.file.extension() == ".node") {
        return throwAccessError("'" + file + "' is a native addon built for Node, which cannot be loaded here", "ERR_DLOPEN_FAILED", file);
    }

    std::ifstream in(at.file, std::ios::binary);
    if (!in) return ev::throwError("Cannot read module '" + file + "'");
    std::ostringstream buf;
    buf << in.rdbuf();
    std::string source = buf.str();

    if (at.file.extension() == ".json") {
        if (source.rfind("\xEF\xBB\xBF", 0) == 0) source.erase(0, 3);
        const ev::CallResult res = ev::parseJson(source);
        if (!res.thrown) return remember(file, res.value);
        return ev::throwValue(newError("SyntaxError", file + ": failed to parse JSON module"));
    }
    if (isEsModule(at.file, source)) return importNow(at.file, file);
    runEnvelope(std::move(source), file, utf8Of(at.file.parent_path()));
    return cached(file);
}

// The registry's module of that name, or undefined.
Value registered(const std::string& name)
{
    ev::Persistent registry{ev::getGlobal("__brokit_modules")};
    if (ev::isObject(registry.get())) {
        const Value m = ev::getProperty(registry.get(), name);
        if (!ev::isUndefined(m)) return m;
    }
    // A host that installed these without a registry has them as globals.
    for (const char* old : {"fs", "path", "os", "child_process"}) {
        if (name == old) return ev::getGlobal("__brokit_" + name);
    }
    return name == "crypto" ? ev::getGlobal("crypto") : ev::undefined();
}

Value requireNow(const std::string& spec)
{
    if (isPathSpec(spec)) return loadFileModule(spec);
    const bool nodes = spec.rfind("node:", 0) == 0;
    const std::string name = nodes ? spec.substr(5) : spec;
    // (Names with two underscores are the modules' own among themselves.)
    if (name.rfind("__", 0) != 0) {
        const Value m = registered(name);
        if (!ev::isUndefined(m)) return m;
    }
    if (nodes) return throwAccessError("No such built-in module: " + spec, "ERR_UNKNOWN_BUILTIN_MODULE");
    return loadFileModule(spec);
}

// Where a program has hooks in the way, js/node_module.js does the loading.
Value requireSpec(const std::string& spec)
{
    ev::Persistent through{ev::getGlobal("__brokit_require_through")};
    if (!ev::isFunction(through.get())) return requireNow(spec);
    ev::Persistent dir{ev::fromUtf8(utf8Of(callerDir()))};
    ev::Persistent text{ev::fromUtf8(spec)};
    const Value args[2] = {dir.get(), text.get()};
    const ev::CallResult res = ev::call(through.get(), ev::undefined(), std::span<const Value>(args, 2));
    return res.thrown ? ev::throwValue(res.value) : res.value;
}

Value badSpec()
{
    return ev::throwValue(newError("TypeError", "The \"id\" argument of require() must be a non-empty string"));
}

Value js_require(Value, std::span<const Value> args)
{
    if (args.empty() || !ev::isString(args[0])) return badSpec();
    const std::string spec = ev::toUtf8(args[0]);
    return spec.empty() ? badSpec() : requireSpec(spec);
}

// (dir, spec): require(spec) as a file in `dir` calls it.
Value js_require_in(Value, std::span<const Value> args)
{
    if (args.size() < 2 || !ev::isString(args[0]) || !ev::isString(args[1])) return badSpec();
    const std::string spec = ev::toUtf8(args[1]);
    if (spec.empty()) return badSpec();
    RequireDirGuard guard{pathOf(ev::toUtf8(args[0]))};
    return requireSpec(spec);
}

// The same past any hook.
Value js_require_raw(Value, std::span<const Value> args)
{
    const std::string dir = strAt(args, 0), spec = strAt(args, 1);
    if (spec.empty()) return badSpec();
    RequireDirGuard guard{pathOf(dir)};
    return requireNow(spec);
}

// (dir, spec) -> the file it names, thrown as require() would where there is none.
Value js_resolve_in(Value, std::span<const Value> args)
{
    const std::string spec = strAt(args, 1);
    if (spec.empty()) return badSpec();
    const Located at = locate(spec, hasArg(args, 0) ? pathOf(strAt(args, 0)) : callerDir());
    if (at.emptyModule) return ev::fromUtf8(modules::kEmptyModulePath);
    if (at.file.empty() || !at.refusal.empty()) return throwLocated(at);
    return ev::fromUtf8(utf8Of(at.file));
}

Value js_require_dir(Value, std::span<const Value>) { return ev::fromUtf8(utf8Of(callerDir())); }

// (file): throws where the program may not read it.
Value js_module_check(Value, std::span<const Value> args)
{
    const std::string file = strAt(args, 0);
    const std::string refusal = fsRefusal(file, FsAccess::Read);
    return refusal.empty() ? ev::undefined() : throwFsDenied(refusal, file);
}

// (source, file, dir): runs the text as that module's.
Value js_module_compile(Value, std::span<const Value> args)
{
    runEnvelope(strAt(args, 0), strAt(args, 1), strAt(args, 2));
    return ev::undefined();
}

} // namespace

void installRequire()
{
    ev::registerFunction("require", js_require, 1);
    ev::registerFunction("__brokit_require_in", js_require_in, 2);
    ev::registerFunction("__brokit_require_raw", js_require_raw, 2);
    ev::registerFunction("__brokit_require_dir", js_require_dir, 0);
    ev::registerFunction("__brokit_resolve_in", js_resolve_in, 2);
    ev::registerFunction("__brokit_module_check", js_module_check, 1);
    ev::registerFunction("__brokit_module_compile", js_module_compile, 3);
    installNodeModules();
}

} // namespace brokit::api
