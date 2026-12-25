// Node's `module`: which modules are built in, a require() for a file, and the
// loader a program can put itself into.
//
// require() is native (require.cpp) until a program changes how modules are
// loaded: by registerHooks(), or, as packages did before there was one, by
// putting a function of its own at Module._load, Module._resolveFilename or
// Module._extensions['.js']. From then on every require() comes through
// Module._load here. What is compiled in by `import` is not loaded by either.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var M = globalThis.__brokit_modules;
    var Module = node.Module;
    var path = node('path');
    var hasOwn = function(o, key) { return Object.prototype.hasOwnProperty.call(o, key); };
    // The ones Node has only under `node:`.
    var prefixed = { 'test': true, 'test/reporters': true, 'sqlite': true, 'sea': true };
    var older = ['fs', 'path', 'os', 'child_process', 'crypto'];    // (not in the registry on every host)

    function installed() {
        var names = Object.keys(M).filter(function(name) { return !/^__|^(websocket-server|http-serve|archive|download|mail|calendar|better-sqlite3)$|^bro/.test(name); });
        older.forEach(function(name) { if (names.indexOf(name) < 0) names.push(name); });
        return names.sort();
    }

    function isBuiltin(name) {
        name = String(name);
        if (name.indexOf('node:') === 0) return installed().indexOf(name.slice(5)) >= 0;
        return !prefixed[name] && installed().indexOf(name) >= 0;
    }

    // What require() finds in the registry: also brokit's own modules.
    function named(spec) {
        if (/^node:/.test(spec)) return true;
        return !/^__/.test(spec) && (hasOwn(M, spec) || older.indexOf(spec) >= 0);
    }

    // The path a file URL or a path names, or an error for anything else.
    function fileOf(from, name, expected) {
        if (from && typeof from === 'object' && typeof from.href === 'string') from = from.href;
        if (typeof from !== 'string') throw node.badArg(name, expected, from);
        var file = /^file:/i.test(from) ? node('url').fileURLToPath(from) : from;
        if (!path.isAbsolute(file)) throw node.badValue(name, 'must be ' + expected, from);
        return file;
    }

    function createRequire(from) {
        var file = fileOf(from, 'filename', 'a file URL object, file URL string, or absolute path string');
        var module = new Module(file);
        module.filename = file;
        if (/[\\/]$/.test(file)) module.path = file;
        module.paths = nodeModulePaths(module.path);
        return node.requireFor(module);
    }

    // ── Which file ───────────────────────────────────────────────────────────

    function nodeModulePaths(from) {
        var out = [];
        for (var dir = path.resolve(from); ; dir = path.dirname(dir)) {
            if (path.basename(dir) !== 'node_modules') out.push(path.join(dir, 'node_modules'));
            if (dir === path.dirname(dir)) return out;
        }
    }

    function isRelative(spec) { return /^\.\.?(?:[\\/]|$)/.test(spec); }

    function resolveFrom(dirs, spec) {
        var first;
        for (var i = 0; i < dirs.length; i++) {
            try { return globalThis.__brokit_resolve_in(dirs[i], spec); }
            catch (err) {
                if (!err || err.code !== 'MODULE_NOT_FOUND') throw err;
                first = first || err;
            }
        }
        throw first || node.error(Error, 'MODULE_NOT_FOUND', "Cannot find module '" + spec + "'");
    }

    function needSpec(spec) {
        if (typeof spec !== 'string') throw node.badArg('request', 'of type string', spec);
        if (spec === '') throw node.badValue('request', 'must be a non-empty string', spec);
    }

    function resolveFilename(request, parent, isMain, options) {
        needSpec(request);
        if (named(request)) {
            if (/^node:/.test(request) && !isBuiltin(request)) throw node.error(Error, 'ERR_UNKNOWN_BUILTIN_MODULE', 'No such built-in module: ' + request);
            return request;
        }
        if (options && options.paths !== undefined) {
            if (!Array.isArray(options.paths)) throw node.badValue('options.paths', 'is invalid', options.paths);
            return resolveFrom(options.paths.map(function(p) { return path.resolve(p); }), request);
        }
        return resolveFrom([parent && parent.path || globalThis.__brokit_require_dir()], request);
    }

    // require.resolve and require.resolve.paths; `module` undefined for the
    // global require, whose folder is that of the script it is called from.
    node.resolveFor = function(module, spec, options) {
        return Module._resolveFilename(spec, module, false, options);
    };
    node.pathsFor = function(module, spec) {
        needSpec(spec);
        if (isBuiltin(spec)) return null;
        var dir = module ? module.path : globalThis.__brokit_require_dir();
        return isRelative(spec) ? [dir] : nodeModulePaths(dir);
    };

    // ── require.cache ────────────────────────────────────────────────────────

    // __brokit_module_cache holds exports by file; Node's cache holds modules.
    function store() { return globalThis.__brokit_module_cache || (globalThis.__brokit_module_cache = {}); }
    function entry(file) {
        var cache = store();
        if (typeof file !== 'string' || !hasOwn(cache, file) || cache[file] === undefined) return undefined;
        var record = node.records[file];
        if (!record || record.exports !== cache[file]) {
            record = node.records[file] = new Module(file);
            record.filename = file;
            record.exports = cache[file];
            record.loaded = true;
        }
        return record;
    }
    var cacheView = new Proxy({}, {
        get: function(t, key) { var m = entry(key); return m === undefined ? t[key] : m; },
        has: function(t, key) { return entry(key) !== undefined || key in t; },
        set: function(t, key, module) { node.keep(key, module); return true; },
        deleteProperty: function(t, key) { delete store()[key]; delete node.records[key]; return true; },
        ownKeys: function() { var cache = store(); return Object.keys(cache).filter(function(key) { return cache[key] !== undefined; }); },
        getOwnPropertyDescriptor: function(t, key) {
            var m = entry(key);
            return m && { value: m, writable: true, enumerable: true, configurable: true };
        }
    });

    // ── Loading, where a program has a hand in it ────────────────────────────

    var hooks = [];         // the latest first
    var virtual = Object.create(null);      // url -> module, of those a hook made that are no file
    var plain = {
        '.js': function(module, filename) { module._compile(node('fs').readFileSync(filename, 'utf8'), filename); },
        '.json': function(module, filename) {
            var text = node('fs').readFileSync(filename, 'utf8');
            try { module.exports = JSON.parse(text.replace(/^\uFEFF/, '')); }
            catch (err) { err.message = filename + ': ' + err.message; throw err; }
        },
        '.node': function(module, filename) {
            throw node.error(Error, 'ERR_DLOPEN_FAILED', "'" + filename + "' is a native addon built for Node, which cannot be loaded here");
        }
    };

    function through() {
        globalThis.__brokit_require_through = function(dir, spec) {
            var parent = node.asking();
            if (!parent) {
                parent = new Module(path.join(dir, '[require]'));
                parent.path = dir;
            }
            return Module._load(spec, parent, false);
        };
    }

    // The native loader, for a file or a built-in module.
    function raw(spec, parent) {
        return node.askedBy(parent, function() { return globalThis.__brokit_require_raw(parent && parent.path || globalThis.__brokit_require_dir(), spec); });
    }

    function run(file, parent, body) {
        var module = node.newModule(file, path.dirname(file), parent), done = false;
        try {
            body(module);
            done = true;
        } finally {
            node.endModule(module, done);
        }
        return module.exports;
    }

    function loadFile(file, parent) {
        if (entry(file)) {
            globalThis.__brokit_module_check(file);
            return entry(file).exports;
        }
        var ext = path.extname(file);
        var handler = extensions[ext];
        // (A handler for `.js` has every extension nobody else has.)
        if (!handler && !/^\.(?:[cm]?tsx?|jsx|mjs)$/.test(ext)) handler = extensions['.js'];
        if (!handler || handler === plain[ext] || handler === plain['.js']) return raw(file, parent);
        globalThis.__brokit_module_check(file);
        return run(file, parent, function(module) { handler.call(extensions, module, file); });
    }

    function load(request, parent, isMain) {
        needSpec(request);
        if (hooks.length) return loadHooked(request, parent);
        if (/^node:/.test(request)) return raw(request, parent);
        var file = Module._resolveFilename(request, parent, isMain);
        return named(file) || !path.isAbsolute(file) ? raw(file, parent) : loadFile(file, parent);
    }

    // Each hook in turn, the latest first; what a hook calls as `next` is the
    // rest of them and in the end `last`.
    function chain(name, value, context, last) {
        var list = hooks.filter(function(h) { return typeof h[name] === 'function'; });
        function from(i, value, context) {
            if (i === list.length) return last(value, context);
            var went = false;
            var answer = list[i][name](value, context, function(next, more) {
                went = true;
                return from(i + 1, next === undefined ? value : next, Object.assign({}, context, more));
            });
            if (answer && typeof answer.then === 'function') {
                throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', "The '" + name + "' hook answered with a promise, which require() cannot wait for");
            }
            if (!answer || typeof answer !== 'object') {
                throw node.error(TypeError, 'ERR_INVALID_RETURN_VALUE', "Expected an object to be returned from the '" + name + "' hook");
            }
            if (!went && !answer.shortCircuit) {
                throw node.error(Error, 'ERR_LOADER_CHAIN_INCOMPLETE', "The '" + name + "' hook did not call the next hook in its chain and did not " +
                    'explicitly signal a short circuit. If this is intentional, include `shortCircuit: true` in the hook\'s return.');
            }
            return answer;
        }
        return from(0, value, context);
    }

    function formatOf(file) {
        var ext = path.extname(file);
        if (ext === '.json' || ext === '.wasm') return ext.slice(1);
        if (ext === '.node') return 'addon';
        if (/^\.m[jt]s$/.test(ext)) return 'module';
        if (/^\.c[jt]s$/.test(ext)) return 'commonjs';
        var manifest = findPackageJSON(file), type;
        try { type = manifest && JSON.parse(node('fs').readFileSync(manifest, 'utf8')).type; } catch (err) { /* (as if there were none) */ }
        return type === 'module' || type === 'commonjs' ? type : 'commonjs';
    }

    function loadHooked(request, parent) {
        var url = node('url'), conditions = ['require', 'node', 'module-sync', 'browser'];
        var context = { conditions: conditions, importAttributes: {}, parentURL: parent && parent.filename ? url.pathToFileURL(parent.filename).href : undefined };
        var at = chain('resolve', request, context, function(spec, context) {
            if (named(spec)) return { url: /^node:/.test(spec) ? spec : 'node:' + spec, format: 'builtin' };
            if (/^file:/.test(spec)) return { url: spec, format: formatOf(url.fileURLToPath(spec)) };
            var from = parent;
            if (context.parentURL && /^file:/.test(context.parentURL)) from = { path: path.dirname(url.fileURLToPath(context.parentURL)) };
            var file = Module._resolveFilename(spec, from, false);
            return { url: url.pathToFileURL(file).href, format: formatOf(file) };
        });
        if (typeof at.url !== 'string') throw node.error(TypeError, 'ERR_INVALID_RETURN_PROPERTY_VALUE', "Expected a URL string to be returned for the \"url\" from the 'resolve' hook");
        var file = /^file:/.test(at.url) ? url.fileURLToPath(at.url) : null, key = file || at.url;
        if (file ? entry(file) : virtual[key]) {
            if (!file) return virtual[key].exports;
            globalThis.__brokit_module_check(file);
            return entry(file).exports;
        }

        var read;
        var got = chain('load', at.url, { conditions: conditions, importAttributes: at.importAttributes || {}, format: at.format }, function(where, context) {
            if (/^node:/.test(where)) return { format: 'builtin', source: null };
            if (!/^file:/.test(where)) throw node.error(Error, 'ERR_UNSUPPORTED_ESM_URL_SCHEME', "Only URLs with a scheme in: file, data, and node are supported. Received '" + where + "'");
            read = node('fs').readFileSync(url.fileURLToPath(where));
            return { format: context.format, source: read };
        });
        if (got.format === 'builtin') return raw(at.url.replace(/^node:/, ''), parent);
        // Nothing changed: the file, as it would be without hooks.
        if (file && got.source === read && read !== undefined && got.format === at.format) return loadFile(file, parent);

        var source = got.source;
        if (source === null || source === undefined) {
            if (file) return loadFile(file, parent);
            throw node.error(TypeError, 'ERR_INVALID_RETURN_PROPERTY_VALUE', "Expected a string, an ArrayBuffer, or a TypedArray to be returned for the \"source\" from the 'load' hook");
        }
        if (typeof source !== 'string') source = node.buffer(source).toString('utf8');
        if (got.format === 'module' || got.format === 'module-typescript' || got.format === 'wasm') {
            throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', "The 'load' hook gave '" + at.url + "' as '" + got.format + "'; only 'commonjs' and 'json' text can be run");
        }
        function fill(module) {
            if (got.format === 'json') module.exports = JSON.parse(source);
            else module._compile(source, key);
        }
        if (file) {
            globalThis.__brokit_module_check(file);
            return run(file, parent, fill);
        }
        var module = virtual[key] = new Module(key, parent), done = false;
        module.filename = key;
        module.path = parent ? parent.path : globalThis.__brokit_require_dir();
        try { fill(module); done = module.loaded = true; }
        finally { if (!done) delete virtual[key]; }
        return module.exports;
    }

    function registerHooks(given) {
        if (!given || typeof given !== 'object') throw node.badArg('hooks', 'of type object', given);
        ['resolve', 'load'].forEach(function(name) {
            if (given[name] !== undefined) node.needFunction('hooks.' + name, given[name]);
        });
        var hook = { resolve: given.resolve, load: given.load };
        hooks.unshift(hook);
        through();
        return {
            deregister: function() {
                var i = hooks.indexOf(hook);
                if (i >= 0) hooks.splice(i, 1);
            }
        };
    }

    // The hooks of a file. Node runs them on a thread and waits; here they are
    // called where they are, so one that answers with a promise is an error.
    function register(specifier, parentURL, options) {
        if (parentURL && typeof parentURL === 'object' && typeof parentURL.href !== 'string') {
            options = parentURL;
            parentURL = options.parentURL;
        }
        var spec = specifier && typeof specifier === 'object' ? specifier.href : specifier;
        needSpec(spec);
        if (/^file:/.test(spec)) spec = node('url').fileURLToPath(spec);
        var from = parentURL && String(parentURL.href || parentURL);
        var given = (from && /^file:/.test(from) ? createRequire(from) : globalThis.require)(spec);
        if (typeof given.initialize === 'function') given.initialize(options && options.data);
        registerHooks({ resolve: given.resolve, load: given.load });
    }

    // ── The rest ─────────────────────────────────────────────────────────────

    // The package.json that governs a file, or a package's own.
    function findPackageJSON(specifier, base) {
        var fs = node('fs');
        var spec = specifier && typeof specifier === 'object' && typeof specifier.href === 'string' ? specifier.href : specifier;
        needSpec(spec);
        var from = base === undefined ? null : fileOf(base, 'base', 'a file URL object, file URL string, or absolute path string');
        var file = /^file:/.test(spec) ? node('url').fileURLToPath(spec) : spec;
        if (!path.isAbsolute(file)) {
            if (!from) throw node.badArg('base', 'a file URL object, file URL string, or absolute path string', base);
            if (!isRelative(file)) {
                var name = file.split('/').slice(0, file[0] === '@' ? 2 : 1).join('/');
                var found = nodeModulePaths(path.dirname(from)).map(function(dir) { return path.join(dir, name, 'package.json'); }).filter(function(f) { return fs.existsSync(f); });
                return found[0];
            }
            file = path.resolve(path.dirname(from), file);
        }
        for (var dir = file; ; dir = path.dirname(dir)) {
            if (path.basename(dir) === 'node_modules') return undefined;
            var manifest = path.join(dir, 'package.json');
            if (fs.existsSync(manifest)) return manifest;
            if (dir === path.dirname(dir)) return undefined;
        }
    }

    // A source map (version 3) and what a place in the generated text was.
    var DIGITS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    function SourceMap(payload) {
        if (!(this instanceof SourceMap)) throw new TypeError("Class constructor SourceMap cannot be invoked without 'new'");
        if (!payload || typeof payload !== 'object') throw node.badArg('payload', 'of type object', payload);
        this.payload = payload;
        this._entries = [];
        var self = this, source = 0, line = 0, column = 0, name = 0;
        (payload.mappings || '').split(';').forEach(function(text, generated) {
            var at = 0;
            text.split(',').forEach(function(segment) {
                if (!segment) return;
                var numbers = [], value = 0, shift = 0;
                for (var i = 0; i < segment.length; i++) {
                    var digit = DIGITS.indexOf(segment[i]);
                    value += (digit & 31) << shift;
                    if (digit & 32) { shift += 5; continue; }
                    numbers.push(value & 1 ? -(value >> 1) : value >> 1);
                    value = shift = 0;
                }
                at += numbers[0];
                var found = { generatedLine: generated, generatedColumn: at };
                if (numbers.length > 3) {
                    source += numbers[1]; line += numbers[2]; column += numbers[3];
                    found.originalSource = (payload.sourceRoot || '') + (payload.sources || [])[source];
                    found.originalLine = line;
                    found.originalColumn = column;
                    if (numbers.length > 4) found.name = (payload.names || [])[name += numbers[4]];
                }
                self._entries.push(found);
            });
        });
        Object.defineProperty(this, '_entries', { enumerable: false });
    }
    SourceMap.prototype.findEntry = function(line, column) {
        var list = this._entries, low = 0, high = list.length;
        while (low < high) {
            var mid = (low + high) >> 1, e = list[mid];
            if (e.generatedLine < line || (e.generatedLine === line && e.generatedColumn <= column)) low = mid + 1;
            else high = mid;
        }
        return low ? Object.assign({}, list[low - 1]) : {};
    };
    // (Lines and columns from 1, as a stack has them.)
    SourceMap.prototype.findOrigin = function(line, column) {
        var e = this.findEntry(line - 1, column - 1);
        if (e.originalSource === undefined) return {};
        return {
            name: e.name, fileName: e.originalSource, lineNumber: e.originalLine + line - e.generatedLine,
            columnNumber: e.originalColumn + column - e.generatedColumn
        };
    };

    Module.prototype._compile = function(content, filename) {
        filename = filename || this.filename || this.id;
        node.compile(this, String(content), filename, path.isAbsolute(filename) ? path.dirname(filename) : this.path);
    };
    Module.prototype.load = function(filename) {
        this.filename = filename;
        this.paths = nodeModulePaths(path.dirname(filename));
        (extensions[path.extname(filename)] || extensions['.js'])(this, filename);
        this.loaded = true;
    };

    // Members whose replacement puts the program into every require().
    function replaceable(name, value) {
        Object.defineProperty(Module, name, {
            get: function() { return value; }, set: function(v) { value = v; through(); }, configurable: true, enumerable: true
        });
    }
    replaceable('_load', load);
    replaceable('_resolveFilename', resolveFilename);
    // A page's hooks go with it (resetPageState).
    globalThis.__brokit_module_reset = function() {
        hooks = [];
        virtual = Object.create(null);
        Module._load = load;
        Module._resolveFilename = resolveFilename;
        Object.keys(extensions).forEach(function(ext) { if (!plain[ext]) delete extensions[ext]; });
        Object.assign(extensions, plain);
        globalThis.__brokit_require_through = undefined;
    };
    var extensions = new Proxy(Object.assign({}, plain), {
        set: function(t, key, value) { t[key] = value; through(); return true; },
        defineProperty: function(t, key, how) { Object.defineProperty(t, key, how); through(); return true; }
    });

    Module.Module = Module;
    Object.defineProperty(Module, 'builtinModules', {
        get: function() { return installed().map(function(name) { return prefixed[name] ? 'node:' + name : name; }); },
        configurable: true, enumerable: true
    });
    Object.assign(Module, {
        isBuiltin: isBuiltin, createRequire: createRequire, register: register, registerHooks: registerHooks,
        findPackageJSON: findPackageJSON, SourceMap: SourceMap,
        wrapper: ['(function (exports, require, module, __filename, __dirname) { ', '\n});'],
        wrap: function(code) { return Module.wrapper[0] + code + Module.wrapper[1]; },
        syncBuiltinESMExports: function() {},
        findSourceMap: function() { return undefined; },
        getSourceMapsSupport: function() { return { enabled: !!globalThis.process.sourceMapsEnabled, nodeModules: false, generatedCode: false }; },
        setSourceMapsSupport: function(enabled) { globalThis.process.setSourceMapsEnabled(enabled); },
        // (Whether compiled code is kept is the host's to say.)
        constants: { compileCacheStatus: { FAILED: 0, ENABLED: 1, ALREADY_ENABLED: 2, DISABLED: 3 } },
        enableCompileCache: function() { return { status: 3 }; },
        getCompileCacheDir: function() { return undefined; },
        flushCompileCache: function() {},
        _cache: cacheView, _extensions: extensions, _pathCache: {}, globalPaths: [],
        _nodeModulePaths: nodeModulePaths, _initPaths: function() {}, _preloadModules: function() {},
        _resolveLookupPaths: function(request, parent) { return node.pathsFor(parent || undefined, request); },
        _findPath: function(request, paths) {
            try { return resolveFrom(paths, path.isAbsolute(request) || isRelative(request) ? request : './' + request); }
            catch (err) { return false; }
        }
    });

    M['module'] = Module;
})();
