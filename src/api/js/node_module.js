// Node's `module`: which modules are built in, and a require() for a file.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var M = globalThis.__brokit_modules;
    // The ones Node has only under `node:`.
    var prefixed = { 'test': true, 'test/reporters': true, 'sqlite': true };
    var older = ['fs', 'path', 'os', 'child_process', 'crypto'];    // (not in the registry on every host)

    function installed() {
        var names = Object.keys(M).filter(function(name) { return !/^__|^(websocket-server|http-serve|archive|mail|calendar|better-sqlite3)$|^bro/.test(name); });
        older.forEach(function(name) { if (names.indexOf(name) < 0) names.push(name); });
        return names.sort();
    }

    function isBuiltin(name) {
        name = String(name);
        if (name.indexOf('node:') === 0) return installed().indexOf(name.slice(5)) >= 0;
        return !prefixed[name] && installed().indexOf(name) >= 0;
    }

    function createRequire(from) {
        if (from && typeof from === 'object' && typeof from.href === 'string') from = from.href;
        if (typeof from !== 'string') throw node.badArg('filename', 'a file URL object, file URL string, or absolute path string', from);
        var path = node('path');
        var file = /^file:/i.test(from) ? node('url').fileURLToPath(from) : from;
        if (!path.isAbsolute(file)) {
            throw node.badValue('filename', 'must be a file URL object, file URL string, or absolute path string', from);
        }
        var dir = /[\\/]$/.test(file) ? file : path.dirname(file);
        return function require(spec) { return globalThis.__brokit_require_in(dir, spec); };
    }

    function Module(id) {
        this.id = id || '';
        this.path = id ? node('path').dirname(id) : '';
        this.exports = {};
        this.filename = null;
        this.loaded = false;
        this.children = [];
        this.paths = [];
    }
    Module.prototype.require = function(spec) { return createRequire(node('path').resolve(this.filename || this.id || 'x'))(spec); };
    Module.Module = Module;
    Object.defineProperty(Module, 'builtinModules', {
        get: function() { return installed().map(function(name) { return prefixed[name] ? 'node:' + name : name; }); },
        configurable: true, enumerable: true
    });
    Module.isBuiltin = isBuiltin;
    Module.createRequire = createRequire;
    Module.wrap = function(code) { return '(function (exports, require, module, __filename, __dirname) { ' + code + '\n});'; };
    Module.syncBuiltinESMExports = function() {};
    Module.findSourceMap = function() { return undefined; };

    M['module'] = Module;
})();
