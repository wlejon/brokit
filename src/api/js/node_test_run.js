// The rest of node:test, run after node_test.js: run(), which runs test files
// each in a process of its own and tells of them on one stream, and
// mock.module().
//
// The processes are forked (node_ipc.js) with NODE_TEST_CONTEXT set; the
// runner in them then sends its events here in place of writing a report.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var process = globalThis.process;
    var test = globalThis.__brokit_modules['test'];
    var stream = node('stream'), path = node('path');
    var setTimeout = globalThis.setTimeout, clearTimeout = globalThis.clearTimeout;

    // ── Between the processes ────────────────────────────────────────────────

    function pack(err, depth) {
        if (err === null || typeof err !== 'object') return { text: String(err) };
        var cause = err.cause;
        return {
            name: err.name, message: String(err.message), stack: err.stack && String(err.stack), code: err.code, failureType: err.failureType,
            cause: cause === undefined || depth > 4 ? undefined : pack(cause, depth + 1)
        };
    }
    function unpack(from) {
        if (from.text !== undefined) return from.text;
        var err = new Error(from.message);
        if (from.name && from.name !== 'Error') Object.defineProperty(err, 'name', { value: from.name, configurable: true, writable: true });
        if (from.stack) Object.defineProperty(err, 'stack', { value: from.stack, configurable: true, writable: true });
        ['code', 'failureType'].forEach(function(name) { if (from[name] !== undefined) err[name] = from[name]; });
        if (from.cause) err.cause = unpack(from.cause);
        return err;
    }

    if (process.env.NODE_TEST_CONTEXT === 'child' && process.send) {
        node.testTell = function(event) {
            var data = Object.assign({}, event.data);
            if (data.details) data.details = Object.assign({}, data.details, { error: data.details.error === undefined ? undefined : pack(data.details.error, 0) });
            delete data.failures;       // (each has been told of)
            process.send({ cmd: 'test', type: event.type, data: data });
            if (event.type === 'test:summary' && process.connected) {
                var onDisc = function() { clearTimeout(guard); };
                var guard = setTimeout(function() {
                    process.removeListener('disconnect', onDisc);
                }, 2000);
                process.once('disconnect', onDisc);
            }
        };
        var asked = JSON.parse(process.env.BROKIT_TEST_FILTER || 'null');
        if (asked) node.testFilter = filterOf(asked.only, asked.names.map(toPattern), asked.skips.map(toPattern));
    }

    // Patterns: a RegExp, its text between slashes, or plain text to find.
    function toPattern(p) {
        if (p instanceof RegExp) return p;
        var m = /^\/(.*)\/([a-z]*)$/.exec(p);
        return m ? new RegExp(m[1], m[2]) : new RegExp(String(p).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
    }
    // Whether a test is to run, by its full name and whether it, or a suite it
    // is in, asked to be the only one.
    function filterOf(only, names, skips) {
        return function(fullName, isOnly) {
            if (only && !isOnly) return false;
            if (names.length && !names.some(function(p) { return p.test(fullName); })) return false;
            return !skips.some(function(p) { return p.test(fullName); });
        };
    }

    // ── The files ────────────────────────────────────────────────────────────

    // As `node --test` finds them.
    function isTestFile(name, inTestDir) {
        if (!/\.(?:c|m)?[jt]s$/.test(name) || /\.d\.[cm]?ts$/.test(name)) return false;
        return inTestDir || /^test\.|^test-|[._-]test\.[cm]?[jt]s$/.test(name);
    }
    function find(dir, inTestDir, out) {
        node('fs').readdirSync(dir, { withFileTypes: true }).forEach(function(entry) {
            if (entry.isDirectory()) {
                if (entry.name !== 'node_modules' && entry.name[0] !== '.') find(path.join(dir, entry.name), inTestDir || entry.name === 'test', out);
            } else if (isTestFile(entry.name, inTestDir)) {
                out.push(path.join(dir, entry.name));
            }
        });
        return out;
    }
    function matching(patterns, cwd) {
        var all = [], fs = node('fs');
        (function walk(dir) {
            fs.readdirSync(dir, { withFileTypes: true }).forEach(function(entry) {
                var full = path.join(dir, entry.name);
                if (!entry.isDirectory()) all.push(full);
                else if (entry.name !== 'node_modules' && entry.name !== '.git') walk(full);
            });
        })(cwd);
        return all.filter(function(file) {
            var name = path.relative(cwd, file).replace(/\\/g, '/');
            return patterns.some(function(p) {
                p = path.isAbsolute(p) ? path.relative(cwd, p) : p;
                return path.posix.matchesGlob(name, p.replace(/\\/g, '/').replace(/^\.\//, ''));
            });
        });
    }

    // ── run() ────────────────────────────────────────────────────────────────

    class TestsStream extends stream.Readable {
        constructor() { super({ objectMode: true, highWaterMark: Infinity }); }
        _read() {}
        _tell(event) {
            this.push(event);
            this.emit(event.type, event.data);
        }
        // With a reporter of node:test/reporters, or any async generator over the events.
        compose(reporter, options) {
            if (typeof reporter === 'function') return stream.Readable.from(reporter(this), options);
            return this.pipe(reporter, options);
        }
    }

    function unavailable(what) {
        return node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'node:test run(): `' + what + '` is not supported');
    }

    function run(options) {
        options = options || {};
        if (options.watch) throw unavailable('watch');
        if (options.coverage) throw unavailable('coverage');
        if (options.files !== undefined && !Array.isArray(options.files)) throw node.badArg('options.files', 'an instance of Array', options.files);
        if (options.isolation !== undefined && options.isolation !== 'process' && options.isolation !== 'none') {
            throw node.badValue('options.isolation', "must be one of: 'process', 'none'", options.isolation);
        }
        var out = new TestsStream(), cwd = path.resolve(options.cwd || process.cwd());
        var names = [].concat(options.testNamePatterns || []), skips = [].concat(options.testSkipPatterns || []);
        var counts = { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 }, began = performance.now(), good = true, top = 0;

        // One file after another as they are told of, however many run.
        var turns = [], turn = 0;
        function tellFrom(i, event) {
            if (i === turn) out._tell(event);
            else turns[i].push(event);
        }
        function ended(i) {
            turns[i].over = true;
            while (turn < turns.length) {
                turns[turn].splice(0).forEach(function(event) { out._tell(event); });
                if (!turns[turn].over) return;
                turn++;
            }
        }
        function add(summary) {
            Object.keys(counts).forEach(function(k) { counts[k] += summary.counts[k] || 0; });
            if (!summary.success) good = false;
        }

        function finish() {
            var took = performance.now() - began;
            out._tell({ type: 'test:plan', data: { nesting: 0, count: top } });
            Object.keys(counts).forEach(function(k) { out._tell({ type: 'test:diagnostic', data: { nesting: 0, message: k + ' ' + counts[k] } }); });
            out._tell({ type: 'test:diagnostic', data: { nesting: 0, message: 'duration_ms ' + took } });
            out._tell({ type: 'test:summary', data: { counts: Object.assign({}, counts, { duration_ms: took }), success: good, failures: [] } });
            out.push(null);
        }

        function runFile(file, i, next) {
            var start = performance.now(), told = false, timer = null, why = null, child;
            function whole(err) {       // the file as one test, when it told of none or did not end well
                top++;
                counts.tests++;
                counts[why ? 'cancelled' : err ? 'fail' : 'pass']++;
                if (err) good = false;
                tellFrom(i, { type: err ? 'test:fail' : 'test:pass', data: {
                    name: path.relative(cwd, file) || file, nesting: 0, testNumber: top, file: file, line: 1, column: 1,
                    details: { duration_ms: performance.now() - start, type: 'test', error: err || undefined }
                } });
            }
            function failure(message, type) {
                var err = node.error(Error, 'ERR_TEST_FAILURE', message);
                err.failureType = type;
                return err;
            }
            function done(code, signal) {
                if (!next) return;
                var go = next;
                next = null;
                clearTimeout(timer);
                if (options.signal) options.signal.removeEventListener('abort', abort);
                if (why) whole(why);
                else if (!told) whole(code === 0 ? null : failure(signal ? 'test failed: ended by ' + signal : 'test failed: exit code ' + code, 'testCodeFailure'));
                ended(i);
                go();
            }
            function abort() { why = failure('test was aborted', 'cancelledByParent'); child.kill(); }
            tellFrom(i, { type: 'test:enqueue', data: { name: path.relative(cwd, file) || file, nesting: 0, file: file } });
            try {
                child = node('child_process').fork(file, options.argv || [], {
                    cwd: cwd, silent: true, execArgv: options.execArgv,
                    env: Object.assign({}, options.env || process.env, {
                        NODE_TEST_CONTEXT: 'child',
                        BROKIT_TEST_FILTER: JSON.stringify({ only: !!options.only, names: names.map(String), skips: skips.map(String) })
                    })
                });
            } catch (e) {
                node.tick(function() { why = e; done(null, null); });
                return;
            }
            child.on('message', function(m) {
                if (!next || !m || m.cmd !== 'test') return;
                var data = m.data;
                if (m.type === 'test:summary') {
                    if (child.connected) child.disconnect();
                    told = data.counts.tests + data.counts.suites > 0;
                    if (!told) return;
                    add(data);
                    data.file = file;
                } else {
                    if (data.details && data.details.error) data.details.error = unpack(data.details.error);
                    if (data.nesting === 0 && m.type === 'test:plan') { top += data.count; return; }
                    if (!data.file) data.file = file;
                }
                tellFrom(i, { type: m.type, data: data });
            });
            ['stdout', 'stderr'].forEach(function(name) {
                child[name].setEncoding('utf8');
                child[name].on('data', function(text) { if (next) tellFrom(i, { type: 'test:' + name, data: { file: file, message: text } }); });
            });
            child.on('error', function(err) { why = err; done(null, null); });
            var closed = false, closeCode = null, closeSignal = null;
            function maybeDone() {
                if (closed && !child.connected) done(closeCode, closeSignal);
            }
            child.on('disconnect', maybeDone);
            child.on('close', function(code, signal) {
                closed = true;
                closeCode = code;
                closeSignal = signal;
                maybeDone();
            });
            if (options.timeout > 0 && options.timeout !== Infinity) {
                timer = setTimeout(function() { why = failure('test timed out after ' + options.timeout + 'ms', 'testTimeoutFailure'); child.kill(); }, options.timeout);
            }
            if (options.signal) {
                if (options.signal.aborted) abort();
                else options.signal.addEventListener('abort', abort, { once: true });
            }
        }

        // Every file in this process, their tests with each other's.
        async function runHere(files) {
            if (node.testTell) throw node.error(Error, 'ERR_INVALID_STATE', 'Invalid state: tests are being run already');
            var over;
            node.testTell = function(event) {
                if (event.type === 'test:summary') { add(event.data); over(); return; }
                if (event.type === 'test:plan' && event.data.nesting === 0) { top += event.data.count; return; }
                out._tell(event);
            };
            node.testFilter = options.only || names.length || skips.length ? filterOf(!!options.only, names.map(toPattern), skips.map(toPattern)) : undefined;
            try {
                var ends = new Promise(function(resolve) { over = resolve; });
                for (var i = 0; i < files.length; i++) node('module').createRequire(files[i])(files[i]);
                if (test.__pending()) await ends;
            } finally {
                node.testTell = node.testFilter = undefined;
            }
        }

        async function start() {
            if (typeof options.setup === 'function') await options.setup(out);
            var files = options.files ? options.files.map(function(f) { return path.resolve(cwd, f); })
                : options.globPatterns && options.globPatterns.length ? matching(options.globPatterns, cwd) : find(cwd, path.basename(cwd) === 'test', []);
            files.sort();
            if (options.shard) {
                var shard = options.shard;
                if (!(shard.total >= 1)) throw node.outOfRange('options.shard.total', '>= 1', shard.total);
                if (!(shard.index >= 1 && shard.index <= shard.total)) throw node.outOfRange('options.shard.index', '>= 1 && <= ' + shard.total, shard.index);
                files = files.filter(function(f, i) { return i % shard.total === shard.index - 1; });
            }
            if (options.isolation === 'none') {
                await runHere(files);
            } else {
                var many = options.concurrency === true ? Math.max(1, node('os').availableParallelism() - 1) : options.concurrency >= 1 ? options.concurrency : 1;
                turns = files.map(function() { return []; });
                var at = 0;
                var lane = function() {
                    return new Promise(function(resolve) {
                        (function go() {
                            if (at >= files.length) { resolve(); return; }
                            var i = at++;
                            runFile(files[i], i, go);
                        })();
                    });
                };
                await Promise.all(Array.from({ length: Math.min(many, files.length) }, lane));
            }
            finish();
        }
        // (The caller listens first.)
        node.tick(function() { start().catch(function(err) { out.destroy(err); }); });
        return out;
    }

    // ── mock.module() ────────────────────────────────────────────────────────

    // A built-in module, or a file that is required while the program runs, as
    // require() gives it from now on. What has been imported is what it was: a
    // compiled import is not asked for again.
    node.MockTracker.prototype.module = function(name, options) {
        if (name && typeof name === 'object' && typeof name.href === 'string') name = name.href;
        if (typeof name !== 'string') throw node.badArg('specifier', 'of type string or an instance of URL', name);
        options = options || {};
        var named = options.namedExports || {}, has = Object.prototype.hasOwnProperty.call(options, 'defaultExport');
        var exports = has ? options.defaultExport : {};
        if (exports !== null && (typeof exports === 'object' || typeof exports === 'function')) {
            Object.keys(named).forEach(function(key) {
                Object.defineProperty(exports, key, { value: named[key], writable: true, enumerable: true, configurable: true });
            });
        } else if (Object.keys(named).length) {
            throw node.error(Error, 'ERR_INVALID_STATE', 'Invalid state: named exports cannot be put on a default export that is no object');
        }

        var holder = globalThis.__brokit_modules, key = name.replace(/^node:/, '');
        if (!node('module').isBuiltin(name)) {
            if (!/^(?:file:|\.{0,2}[\\/]|[A-Za-z]:[\\/])/.test(name)) {
                throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', "mock.module(): '" + name + "' is compiled into what imports it; only built-in modules and files can be mocked");
            }
            holder = globalThis.__brokit_module_cache || (globalThis.__brokit_module_cache = {});
            key = /^file:/.test(name) ? node('url').fileURLToPath(name) : path.resolve(name);
        }
        var had = Object.getOwnPropertyDescriptor(holder, key), context = {
            restore: function() {
                if (had) Object.defineProperty(holder, key, had);
                else delete holder[key];
            }
        };
        Object.defineProperty(holder, key, { value: exports, writable: true, enumerable: true, configurable: true });
        this._mocks.push(context);
        return context;
    };

    test.run = run;
})();
