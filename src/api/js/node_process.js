// What process has beyond process.js: the standard streams, emitWarning, and
// what it says of itself and the system.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var process = globalThis.process;

    function member(name, value) {
        Object.defineProperty(process, name, { value: value, writable: true, configurable: true, enumerable: true });
    }
    // The streams bring in stream and tty: each is made when it is read.
    function lazy(name, make) {
        Object.defineProperty(process, name, {
            get: function() { var v = make(); member(name, v); return v; },
            set: function(v) { member(name, v); }, configurable: true, enumerable: true
        });
    }

    lazy('stdout', function() { return node('tty').__output(1); });
    lazy('stderr', function() { return node('tty').__output(2); });
    lazy('stdin', function() { return node('tty').__input(); });

    // ── Warnings ─────────────────────────────────────────────────────────────

    var told = Object.create(null);

    member('emitWarning', function(warning, type, code) {
        var detail;
        if (type && typeof type === 'object') {
            code = type.code;
            detail = type.detail;
            type = type.type;
        }
        if (typeof warning === 'string') {
            var text = warning;
            warning = new Error(text);
            warning.name = type || 'Warning';
            if (code !== undefined) warning.code = code;
            if (detail !== undefined) warning.detail = detail;
        } else if (!(warning instanceof Error)) {
            throw node.badArg('warning', 'of type string or an instance of Error', warning);
        }
        if (warning.name === 'DeprecationWarning') {
            if (process.noDeprecation) return;
            var key = warning.code || warning.message;
            if (told[key]) return;
            told[key] = true;
            if (process.throwDeprecation) throw warning;
        }
        node.tick(function() {
            if (!process.noWarnings) {
                console.error('(' + (process.release.name) + ':' + process.pid + ') ' + (warning.code ? '[' + warning.code + '] ' : '') +
                    warning.name + ': ' + warning.message + (warning.detail ? '\n' + warning.detail : ''));
            }
            process.emit('warning', warning);
        });
    });

    // ── Numbers ──────────────────────────────────────────────────────────────

    var usage = globalThis.__brokit_process_usage;

    function memoryUsage() {
        var u = usage();
        return { rss: u.rss, heapTotal: u.heapTotal, heapUsed: u.heapUsed, external: 0, arrayBuffers: 0 };
    }
    memoryUsage.rss = function() { return usage().rss; };
    member('memoryUsage', memoryUsage);
    member('cpuUsage', function(before) {
        var u = usage();
        return { user: Math.round(u.user) - (before ? before.user : 0), system: Math.round(u.system) - (before ? before.system : 0) };
    });
    member('resourceUsage', function() {
        var u = usage();
        return {
            userCPUTime: Math.round(u.user), systemCPUTime: Math.round(u.system), maxRSS: Math.round(u.peak / 1024),
            sharedMemorySize: 0, unsharedDataSize: 0, unsharedStackSize: 0, minorPageFault: 0, majorPageFault: 0,
            swappedOut: 0, fsRead: 0, fsWrite: 0, ipcSent: 0, ipcReceived: 0, signalsCount: 0,
            voluntaryContextSwitches: 0, involuntaryContextSwitches: 0
        };
    });
    member('uptime', function() { return performance.now() / 1000; });

    member('umask', function(mask) {
        if (mask === undefined) return globalThis.__brokit_process_umask();
        if (typeof mask === 'string') mask = parseInt(mask, 8);
        if (!(mask >= 0)) throw node.badValue('mask', 'must be a 32-bit unsigned integer or an octal string', mask);
        return globalThis.__brokit_process_umask(mask);
    });
    member('chdir', function(directory) {
        if (typeof directory !== 'string') throw node.badArg('directory', 'of type string', directory);
        if (globalThis.__brokit_process_chdir(directory)) return;
        var e = node.error(Error, 'ENOENT', "ENOENT: no such file or directory, chdir '" + process.cwd() + "' -> '" + directory + "'");
        e.syscall = 'chdir';
        e.path = process.cwd();
        e.dest = directory;
        throw e;
    });

    member('title', 'node');
    lazy('ppid', function() { return globalThis.__brokit_process_ppid(); });
    member('release', { name: 'node', lts: 'Jod' });
    member('config', { target_defaults: {}, variables: {} });
    member('features', {
        inspector: false, debug: false, uv: true, ipv6: true, tls_alpn: true, tls_sni: true, tls_ocsp: false, tls: true,
        cached_builtins: true, require_module: true, typescript: 'transform'
    });
    member('execArgv', []);

    if (globalThis.__brokit_process_ids) {
        ['getuid', 'geteuid', 'getgid', 'getegid'].forEach(function(name, i) {
            member(name, function() { return globalThis.__brokit_process_ids()[i]; });
        });
    } else {
        // (There are none on Windows, where Node has no such functions.)
        ['getuid', 'geteuid', 'getgid', 'getegid'].forEach(function(name) { delete process[name]; });
    }

    member('getBuiltinModule', function(name) {
        name = String(name).replace(/^node:/, '');
        return node('module').isBuiltin(name) ? globalThis.require(name) : undefined;
    });
    member('loadEnvFile', function(path) {
        var found = node('util').parseEnv(node('fs').readFileSync(path === undefined ? '.env' : path, 'utf8'));
        Object.keys(found).forEach(function(key) {
            if (process.env[key] === undefined) process.env[key] = found[key];
        });
    });
})();
