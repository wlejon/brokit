// The members of process that build tools and libraries look for beyond what
// node_process.js has: binding, report, allowedNodeEnvironmentFlags,
// finalization and the like.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var process = globalThis.process;

    function member(name, value) {
        Object.defineProperty(process, name, { value: value, writable: true, configurable: true, enumerable: true });
    }

    // ── binding: what is left of it that programs still read ─────────────────

    var bindings = {
        util: function() {
            var types = node('util').types;
            return Object.assign({ getOwnNonIndexProperties: function(o) {
                return Object.getOwnPropertyNames(o).filter(function(k) { return !/^(0|[1-9]\d*)$/.test(k); });
            } }, types);
        },
        constants: function() {
            var os = node('os').constants;
            return { os: os, fs: node('fs').constants, crypto: {}, zlib: {}, trace: {} };
        },
        tty_wrap: function() {
            return {
                isTTY: node('tty').isatty,
                guessHandleType: function(fd) { return node('tty').isatty(fd) ? 'TTY' : 'FILE'; }
            };
        },
        uv: function() {
            var util = node('util'), out = { errname: util.getSystemErrorName, getErrorMap: util.getSystemErrorMap };
            util.getSystemErrorMap().forEach(function(entry, number) { out['UV_' + entry[0]] = number; });
            return out;
        },
        config: function() { return { hasIntl: true, hasInspector: false, hasOpenSSL: true, noBrowserGlobals: false }; },
        natives: function() {
            var out = {};
            node('module').builtinModules.forEach(function(name) { out[name.replace(/^node:/, '')] = ''; });
            return out;
        }
    };
    member('binding', function(name) {
        name = String(name);
        if (!Object.prototype.hasOwnProperty.call(bindings, name)) {
            throw node.error(Error, 'ERR_INVALID_MODULE', 'No such module: ' + name);
        }
        return bindings[name]();
    });

    // ── Flags ────────────────────────────────────────────────────────────────

    var flags = ('--abort-on-uncaught-exception --conditions --diagnostic-dir --disable-proto --disable-warning --dns-result-order ' +
        '--enable-source-maps --experimental-default-type --experimental-import-meta-resolve --experimental-loader ' +
        '--experimental-require-module --experimental-sqlite --experimental-strip-types --experimental-transform-types ' +
        '--experimental-vm-modules --experimental-wasm-modules --force-context-aware --icu-data-dir --import ' +
        '--input-type --insecure-http-parser --inspect --inspect-brk --inspect-port --max-http-header-size ' +
        '--max-old-space-size --max-semi-space-size --napi-modules --network-family-autoselection ' +
        '--no-addons --no-deprecation --no-experimental-fetch --no-experimental-global-navigator ' +
        '--no-experimental-require-module --no-experimental-strip-types --no-warnings --node-snapshot --pending-deprecation ' +
        '--perf-basic-prof --preserve-symlinks --preserve-symlinks-main --redirect-warnings --report-dir ' +
        '--report-filename --report-on-fatalerror --report-on-signal --report-signal --report-uncaught-exception ' +
        '--require --stack-trace-limit --test-only --test-reporter --test-reporter-destination --throw-deprecation ' +
        '--title --tls-cipher-list --tls-keylog --tls-max-v1.2 --tls-max-v1.3 --tls-min-v1.0 --tls-min-v1.1 ' +
        '--tls-min-v1.2 --tls-min-v1.3 --trace-deprecation --trace-exit --trace-sigint --trace-uncaught ' +
        '--trace-warnings --track-heap-objects --unhandled-rejections --use-bundled-ca --use-openssl-ca --use-system-ca ' +
        '--v8-pool-size --watch-path --zero-fill-buffers -C -r').split(' ');

    // Asked with underscores, without the dashes or with a value, the answer
    // is the same; adding and deleting do nothing.
    class Flags extends Set {
        #sealed = false;
        constructor(names) {
            super();
            var self = this;
            names.forEach(function(n) { Set.prototype.add.call(self, n); });
            this.#sealed = true;
        }
        add(flag) { if (!this.#sealed) super.add(flag); return this; }
        delete() { return false; }
        clear() {}
        has(flag) {
            if (typeof flag !== 'string') return false;
            flag = flag.replace(/=.*$/, '');
            if (!/^-/.test(flag)) flag = (flag.length === 1 ? '-' : '--') + flag;
            return super.has(flag.charAt(1) === '-' ? '--' + flag.slice(2).replace(/_/g, '-') : flag);
        }
    }
    var allowed = null;
    Object.defineProperty(process, 'allowedNodeEnvironmentFlags', {
        get: function() { return allowed || (allowed = Object.freeze(new Flags(flags))); }, configurable: true, enumerable: true
    });

    // A stack names the files the program was written in whatever this says:
    // they are what was compiled. A source map beside a file is not read.
    var mapping = false;
    member('setSourceMapsEnabled', function(on) {
        if (typeof on !== 'boolean') throw node.badArg('val', 'of type boolean', on);
        mapping = on;
    });
    Object.defineProperty(process, 'sourceMapsEnabled', { get: function() { return mapping; }, configurable: true, enumerable: true });

    // ── Numbers ──────────────────────────────────────────────────────────────

    member('constrainedMemory', function() { return 0; });   // (no limit is known of)
    member('availableMemory', function() { return node('os').freemem(); });
    member('threadCpuUsage', function(before) {
        var now = globalThis.__brokit_thread_usage();
        if (before !== undefined) {
            if (before === null || typeof before !== 'object') throw node.badArg('prevValue', 'of type object', before);
            if (!(before.user >= 0)) throw node.outOfRange('prevValue.user', '>= 0', before.user);
            if (!(before.system >= 0)) throw node.outOfRange('prevValue.system', '>= 0', before.system);
        }
        return { user: Math.round(now[0]) - (before ? before.user : 0), system: Math.round(now[1]) - (before ? before.system : 0) };
    });

    member('ref', function(thing) {
        var fn = thing && (thing[Symbol.for('nodejs.ref')] || thing[Symbol.for('node:ref')] || thing.ref);
        if (typeof fn === 'function') fn.call(thing);
    });
    member('unref', function(thing) {
        var fn = thing && (thing[Symbol.for('nodejs.unref')] || thing[Symbol.for('node:unref')] || thing.unref);
        if (typeof fn === 'function') fn.call(thing);
    });

    member('argv0', process.argv[0]);
    member('debugPort', 9229);

    // ── report ───────────────────────────────────────────────────────────────

    // What the process is, as an object or a file: the header, the caller's
    // stack, the heap, the resources and the environment.
    function getReport(err) {
        var os = node('os'), use = process.resourceUsage(), memory = process.memoryUsage(), glibc = globalThis.__brokit_glibc_version();
        var stack = String((err || new Error('JavaScript Callstack')).stack || '').split('\n');
        var env = {};
        Object.keys(process.env).forEach(function(k) { env[k] = process.env[k]; });
        var header = {
            reportVersion: 3, event: 'JavaScript API', trigger: err ? 'Exception' : 'GetReport', filename: null,
            dumpEventTime: new Date().toISOString().replace(/\.\d+/, ''), dumpEventTimeStamp: String(Date.now()),
            processId: process.pid, threadId: 0, cwd: process.cwd(), commandLine: process.argv.slice(),
            nodejsVersion: process.version, wordSize: 64, arch: process.arch, platform: process.platform,
            componentVersions: Object.assign({}, process.versions), release: Object.assign({}, process.release),
            osName: os.type(), osRelease: os.release(), osVersion: os.version ? os.version() : '',
            osMachine: os.machine ? os.machine() : process.arch,
            cpus: os.cpus(), networkInterfaces: [], host: os.hostname()
        };
        if (glibc) {
            header.glibcVersionRuntime = glibc;
            header.glibcVersionCompiler = glibc;
        }
        return {
            header: header,
            javascriptStack: { message: stack[0], stack: stack.slice(1).map(function(s) { return s.trim(); }), errorProperties: {} },
            javascriptHeap: { totalMemory: memory.heapTotal, usedMemory: memory.heapUsed, heapSpaces: {} },
            nativeStack: [], libuv: [], workers: [],
            resourceUsage: {
                userCpuSeconds: use.userCPUTime / 1e6, kernelCpuSeconds: use.systemCPUTime / 1e6,
                rss: String(memory.rss), maxRss: String(use.maxRSS * 1024)
            },
            environmentVariables: env, userLimits: {}, sharedObjects: []
        };
    }
    var report = {
        directory: '', filename: '', compact: false, excludeNetwork: false, signal: 'SIGUSR2',
        reportOnFatalError: false, reportOnSignal: false, reportOnUncaughtException: false,
        getReport: function(err) {
            if (err !== undefined && (err === null || typeof err !== 'object')) throw node.badArg('err', 'of type object', err);
            return getReport(err);
        },
        writeReport: function(file, err) {
            if (file !== null && typeof file === 'object') { err = file; file = undefined; }
            var now = new Date(), two = function(n) { return String(n).padStart(2, '0'); };
            file = file || report.filename || 'report.' + now.getFullYear() + two(now.getMonth() + 1) + two(now.getDate()) + '.' +
                two(now.getHours()) + two(now.getMinutes()) + two(now.getSeconds()) + '.' + process.pid + '.0.001.json';
            var made = getReport(err);
            made.header.filename = file;
            node('fs').writeFileSync(node('path').resolve(report.directory || '.', file),
                JSON.stringify(made, null, report.compact ? undefined : 2) + '\n');
            return file;
        }
    };
    member('report', report);

    // ── finalization ─────────────────────────────────────────────────────────

    // Called for what is still there when the program ends.
    var kept = [];
    function register(event) {
        return function(ref, fn) {
            if (ref === null || (typeof ref !== 'object' && typeof ref !== 'function')) throw node.badArg('obj', 'of type object', ref);
            node.needFunction('fn', fn);
            if (!kept[event]) {
                kept[event] = true;
                process.on(event, function() {
                    kept.filter(function(k) { return k.event === event; }).forEach(function(k) {
                        kept.splice(kept.indexOf(k), 1);
                        var there = k.ref.deref();
                        if (there !== undefined) k.fn(there, event);
                    });
                });
            }
            kept.push({ ref: new WeakRef(ref), fn: fn, event: event });
        };
    }
    member('finalization', {
        register: register('exit'),
        registerBeforeExit: register('beforeExit'),
        unregister: function(ref) {
            for (var i = kept.length - 1; i >= 0; i--) if (kept[i].ref.deref() === ref) kept.splice(i, 1);
        }
    });
})();
