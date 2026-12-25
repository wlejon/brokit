// Node's test runner, `node:test`, and `node:test/reporters`.
//
// A file's tests run one after another once it has been read, and are
// reported to stdout as they end ('spec', or with --test-reporter=tap or =dot
// among the arguments, those); the summary follows when there are no more.
// A failure makes process.exitCode 1.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var M = globalThis.__brokit_modules;
    var process = globalThis.process;
    var util = node('util');
    // (Taken now: mock.timers replaces the global ones.)
    var setTimeout = globalThis.setTimeout, clearTimeout = globalThis.clearTimeout;
    var MockTracker = node.MockTracker;

    // ── Tests ────────────────────────────────────────────────────────────────

    function Test(parent, name, options, fn, kind) {
        this.parent = parent;
        this.kind = kind;                // 'root', 'suite' or 'test'
        this.name = name;
        this.fn = fn;
        this.options = options;
        this.depth = parent ? parent.depth + 1 : -1;
        this.hooks = { before: [], after: [], beforeEach: [], afterEach: [] };
        this.children = [];              // a suite's, in order
        this.tail = Promise.resolve();   // a test's own, each after the last
        this.count = 0;                  // of its children, reported
        this.begun = false;              // its `before` hooks have run
        this.headed = false;             // its name was reported before its children's
        this.failedChildren = 0;
        this.error = undefined;
        this.failed = false;
        this.skip = options.skip !== undefined && options.skip !== false ? options.skip : undefined;
        this.todo = options.todo !== undefined && options.todo !== false ? options.todo : undefined;
        this.diagnostics = [];
        this.plan = null;
        this.context = kind === 'suite' ? new SuiteContext(this) : new TestContext(this);
        this.settle = null;
        this.location = parent ? place() : null;
    }

    // Where the program called test().
    function place() {
        var lines = String(new Error().stack || '').split('\n');
        for (var i = 1; i < lines.length; i++) {
            var m = /\(?((?:[A-Za-z]:)?[^():]+):(\d+):(\d+)\)?\s*$/.exec(lines[i].replace(/^\s*at /, ''));
            if (m && !/node_test\.js$/.test(m[1])) return { file: m[1].replace(/^.*\(/, ''), line: Number(m[2]), column: Number(m[3]) };
        }
        return null;
    }

    function fullName(test) {
        return test.parent && test.parent.kind !== 'root' ? fullName(test.parent) + ' > ' + test.name : test.name;
    }

    function failure(message, cause, type) {
        var err = node.error(Error, 'ERR_TEST_FAILURE', message);
        err.failureType = type;
        if (cause !== undefined) err.cause = cause;
        return err;
    }

    function fail(test, err) {
        if (test.failed) return;
        test.failed = true;
        test.error = err;
    }

    // fn(context), or fn(context, done) that calls back; within the time it has.
    function call(fn, self, context, timeout, signal) {
        return new Promise(function(resolve, reject) {
            var timer = null;
            function abort() { reject(failure('test was aborted', signal.reason, 'cancelledByParent')); }
            if (timeout !== undefined && timeout !== Infinity) {
                timer = setTimeout(function() {
                    reject(failure('test timed out after ' + timeout + 'ms', undefined, 'testTimeoutFailure'));
                }, timeout);
            }
            if (signal) {
                if (signal.aborted) { abort(); return; }
                signal.addEventListener('abort', abort, { once: true });
            }
            function end(value) { clearTimeout(timer); resolve(value); }
            function bad(err) { clearTimeout(timer); reject(err); }
            try {
                var out;
                if (fn.length > 1) {
                    out = fn.call(self, context, function(err) { if (err) bad(err); else end(); });
                    if (out && typeof out.then === 'function') {
                        bad(failure('passed a callback but also returned a Promise', undefined, 'callbackAndPromisePresent'));
                    }
                    return;
                }
                out = fn.call(self, context);
                if (out && typeof out.then === 'function') out.then(end, bad);
                else end(out);
            } catch (err) {
                bad(err);
            }
        });
    }

    async function runHooks(list, test) {
        for (var i = 0; i < list.length; i++) {
            await call(list[i].fn, test.context, test.context, list[i].options.timeout, list[i].options.signal);
        }
    }
    // `before` runs once, before the first of what it is before.
    async function begin(test) {
        if (test.begun) return;
        test.begun = true;
        await runHooks(test.hooks.before, test);
    }
    function around(test, name) {
        var list = [];
        for (var t = test.parent; t; t = t.parent) {
            list = name === 'beforeEach' ? t.hooks[name].concat(list) : list.concat(t.hooks[name]);
        }
        return list;
    }

    async function run(test) {
        var began = performance.now();
        head(test.parent);
        if (test.kind === 'suite') await runSuite(test);
        else if (test.skip === undefined) await runTest(test);
        test.duration = performance.now() - began;
        if (test.failedChildren && !test.failed) {
            fail(test, failure(test.failedChildren + ' subtest' + (test.failedChildren > 1 ? 's' : '') + ' failed', undefined, 'subtestsFailed'));
        }
        done(test);
    }

    async function runTest(test) {
        try {
            await begin(test.parent);
            await runHooks(around(test, 'beforeEach'), test);
            if (test.skip === undefined && test.fn) {
                await call(test.fn, test.context, test.context, test.options.timeout, test.options.signal);
                // (Its own that it did not wait for.)
                var last;
                do { last = test.tail; await last; } while (last !== test.tail);
            }
            if (test.plan) await test.plan();
        } catch (err) {
            fail(test, err);
        }
        test.aborter.abort();
        try {
            await runHooks(around(test, 'afterEach'), test);
            await runHooks(test.hooks.after, test);
        } catch (err) {
            fail(test, failure('failed running after hook', err, 'hookFailed'));
        }
        test.mocks.reset();
    }

    async function runSuite(suite) {
        try {
            await suite.built;
        } catch (err) {
            fail(suite, err);
        }
        var children = suite.children;
        if (suite.skip !== undefined) children.forEach(function(c) { if (c.skip === undefined) c.skip = suite.skip; });
        else if (children.length && !suite.failed) {
            try {
                await begin(suite.parent);
                await begin(suite);
            } catch (err) {
                fail(suite, failure('failed running before hook', err, 'hookFailed'));
            }
        }
        for (var i = 0; i < children.length; i++) {
            if (suite.failed && children[i].skip === undefined) {
                children[i].cancelled = true;
                head(suite);
                fail(children[i], failure('test did not finish before its parent and was cancelled', undefined, 'cancelledByParent'));
                children[i].duration = 0;
                done(children[i]);
            } else {
                await run(children[i]);
            }
        }
        if (suite.skip !== undefined) return;
        try {
            await runHooks(suite.hooks.after, suite);
        } catch (err) {
            fail(suite, failure('failed running after hook', err, 'hookFailed'));
        }
    }

    // ── What a test is given ─────────────────────────────────────────────────

    function SuiteContext(test) { this._test = test; }
    Object.defineProperty(SuiteContext.prototype, 'name', { get: function() { return this._test.name; } });
    Object.defineProperty(SuiteContext.prototype, 'fullName', { get: function() { return fullName(this._test); } });
    Object.defineProperty(SuiteContext.prototype, 'signal', { get: function() { return (this._test.aborter || (this._test.aborter = new AbortController())).signal; } });

    function TestContext(test) {
        Object.defineProperty(this, '_test', { value: test });
        test.aborter = new AbortController();
        test.mocks = new MockTracker();
    }
    ['name', 'fullName', 'signal'].forEach(function(name) {
        Object.defineProperty(TestContext.prototype, name, Object.getOwnPropertyDescriptor(SuiteContext.prototype, name));
    });
    Object.defineProperty(TestContext.prototype, 'mock', { get: function() { return this._test.mocks; } });
    Object.defineProperty(TestContext.prototype, 'filePath', { get: function() { return this._test.location ? this._test.location.file : undefined; } });
    Object.defineProperty(TestContext.prototype, 'error', { get: function() { return this._test.error || null; } });
    Object.defineProperty(TestContext.prototype, 'passed', { get: function() { return !this._test.failed; } });
    // t.assert: assert's functions, counted for t.plan().
    Object.defineProperty(TestContext.prototype, 'assert', {
        get: function() {
            var test = this._test, assert = node('assert'), out = {};
            ['deepEqual', 'deepStrictEqual', 'doesNotMatch', 'doesNotReject', 'doesNotThrow', 'equal', 'fail', 'ifError', 'match',
                'notDeepEqual', 'notDeepStrictEqual', 'notEqual', 'notStrictEqual', 'ok', 'partialDeepStrictEqual', 'rejects',
                'strictEqual', 'throws'].forEach(function(name) {
                out[name] = function() { test.asserted = (test.asserted || 0) + 1; return assert[name].apply(assert, arguments); };
            });
            Object.defineProperty(this, 'assert', { value: out, configurable: true });
            return out;
        }, configurable: true
    });
    TestContext.prototype.diagnostic = function(message) { this._test.diagnostics.push(String(message)); };
    TestContext.prototype.skip = function(message) { this._test.skip = message === undefined ? true : message; };
    TestContext.prototype.todo = function(message) { this._test.todo = message === undefined ? true : message; };
    TestContext.prototype.runOnly = function() {};
    // So many assertions of t.assert and subtests, or it fails.
    TestContext.prototype.plan = function(count, options) {
        var test = this._test, wait = options && options.wait;
        if (test.plan) throw failure('cannot set plan more than once', undefined, 'testCodeFailure');
        function so() { return (test.asserted || 0) + test.count; }
        test.plan = async function() {
            var until = wait === true ? Infinity : typeof wait === 'number' ? Date.now() + wait : 0;
            while (so() < count && Date.now() < until) await new Promise(function(resolve) { setTimeout(resolve, 5); });
            if (so() !== count) throw failure('plan expected ' + count + ' assertions but received ' + so(), undefined, 'testCodeFailure');
        };
    };
    TestContext.prototype.waitFor = async function(condition, options) {
        var interval = (options && options.interval) || 50, until = Date.now() + ((options && options.timeout) || 1000), last;
        for (;;) {
            try { return await condition(); } catch (err) { last = err; }
            if (Date.now() >= until) {
                var err = new Error('waitFor() timed out');
                err.cause = last;
                throw err;
            }
            await new Promise(function(resolve) { setTimeout(resolve, interval); });
        }
    };
    TestContext.prototype.test = function() {
        var a = args(arguments), parent = this._test, test = new Test(parent, a.name, a.options, a.fn, 'test');
        parent.tail = parent.tail.then(function() { return run(test); });
        return parent.tail;
    };
    ['before', 'after', 'beforeEach', 'afterEach'].forEach(function(name) {
        TestContext.prototype[name] = function(fn, options) {
            this._test.hooks[name].push({ fn: fn || function() {}, options: options || {} });
        };
    });

    // ── Declaring them ───────────────────────────────────────────────────────

    function args(list, extra) {
        var name, options = {}, fn;
        Array.prototype.slice.call(list).forEach(function(a) {
            if (typeof a === 'string') name = a;
            else if (typeof a === 'function') fn = a;
            else if (a !== null && typeof a === 'object') options = a;
        });
        return { name: name || (fn && fn.name) || '<anonymous>', options: Object.assign({}, options, extra), fn: fn };
    }

    var root = new Test(null, '<root>', {}, null, 'root');
    root.begun = false;
    var building = root;     // the suite whose function is running

    function declare(list, extra, kind) {
        var a = args(list, extra), parent = building, test = new Test(parent, a.name, a.options, a.fn, kind);
        var promise = new Promise(function(resolve) { test.settle = resolve; });
        if (kind === 'suite') {
            building = test;
            try {
                // (A suite's function runs now; what it declares runs in its turn.)
                test.built = test.fn ? Promise.resolve(test.fn.call(test.context, test.context)) : Promise.resolve();
            } catch (err) {
                test.built = Promise.reject(err);
            }
            test.built.catch(function() {});
            building = parent;
        }
        parent.children.push(test);
        if (parent === root) schedule();
        return promise;
    }

    function declarer(kind) {
        function declared() { return declare(arguments, null, kind); }
        declared.skip = function() { return declare(arguments, { skip: true }, kind); };
        declared.todo = function() { return declare(arguments, { todo: true }, kind); };
        declared.only = function() { return declare(arguments, { only: true }, kind); };
        return declared;
    }
    function hook(name) {
        return function(fn, options) {
            node.needFunction('fn', fn);
            building.hooks[name].push({ fn: fn, options: options || {} });
        };
    }

    // ── Running the root's, and reporting ────────────────────────────────────

    var running = false, began = 0, totals = null, failures = [], listeners = [];

    // Whether run() (node_test_run.js) asked for this one, by the names of it
    // and what it is in; a suite is wanted for those in it that are.
    async function wanted(test) {
        if (!node.testFilter) return true;
        if (test.kind === 'suite') {
            try { await test.built; } catch (err) { return true; }
            var kept = [];
            for (var i = 0; i < test.children.length; i++) {
                if (await wanted(test.children[i])) kept.push(test.children[i]);
                else test.children[i].settle();
            }
            test.children = kept;
            return kept.length > 0;
        }
        var names = [], only = false;
        for (var t = test; t.kind !== 'root'; t = t.parent) {
            names.unshift(t.name);
            if (t.options.only) only = true;
        }
        return node.testFilter(names.join(' '), only);
    }

    function schedule() {
        if (running) return;
        running = true;
        if (!totals) {
            began = performance.now();
            totals = { tests: 0, suites: 0, pass: 0, fail: 0, cancelled: 0, skipped: 0, todo: 0 };
        }
        // After the file that declares them has been read to its end.
        setTimeout(runRoot, 0);
    }

    async function runRoot() {
        for (;;) {
            while (root.children.length) {
                var next = root.children.shift();
                if (await wanted(next)) await run(next);
                else next.settle();
            }
            // (More may be declared by what waited for the last of these.)
            await new Promise(function(resolve) { setTimeout(resolve, 0); });
            if (!root.children.length) break;
        }
        try {
            await runHooks(root.hooks.after, root);
        } catch (err) {
            process.exitCode = 1;
            tell('test:diagnostic', { nesting: 0, message: 'an after hook failed: ' + util.inspect(err) });
        }
        root.hooks.after = [];
        running = false;
        tell('test:plan', { nesting: 0, count: root.count });
        totals.duration_ms = performance.now() - began;
        tell('test:summary', { counts: totals, failures: failures, success: totals.fail === 0 && totals.cancelled === 0 });
    }

    function head(test) {
        if (!test || test.kind === 'root' || test.headed) return;
        head(test.parent);
        test.headed = true;
        tell('test:start', { name: test.name, nesting: test.depth });
    }

    function done(test) {
        var parent = test.parent, cancelled = test.cancelled || (test.error && test.error.failureType === 'testTimeoutFailure');
        parent.count++;
        if (test.kind === 'suite') totals.suites++;
        else {
            totals.tests++;
            if (test.skip !== undefined) totals.skipped++;
            else if (test.todo !== undefined) totals.todo++;
            else if (cancelled) totals.cancelled++;
            else if (test.failed) totals.fail++;
            else totals.pass++;
        }
        var bad = test.failed && test.todo === undefined && test.skip === undefined;
        if (bad) {
            parent.failedChildren++;
            process.exitCode = 1;
            if (!test.failedChildren || test.error.failureType !== 'subtestsFailed') failures.push(describe(test));
        }
        if (test.count) tell('test:plan', { nesting: test.depth + 1, count: test.count });
        tell(test.failed && test.skip === undefined ? 'test:fail' : 'test:pass', describe(test));
        test.diagnostics.forEach(function(message) { tell('test:diagnostic', { nesting: test.depth, message: message }); });
        if (test.settle) test.settle();
    }

    function describe(test) {
        return Object.assign({
            name: test.name, nesting: test.depth, testNumber: test.parent.count, skip: test.skip, todo: test.todo,
            details: { duration_ms: test.duration || 0, type: test.kind, error: test.error }, headed: test.headed
        }, test.location || {});
    }

    var write = null;
    function tell(type, data) {
        if (node.testTell) {        // (run() reports instead)
            node.testTell({ type: type, data: data });
            listeners.forEach(function(fn) { fn({ type: type, data: data }); });
            return;
        }
        if (!write) {
            var asked = (process.execArgv || []).concat(process.argv || []).map(function(a) { return /^--test-reporter=(.+)$/.exec(a); }).filter(Boolean)[0];
            write = (formats[asked && asked[1]] || formats.spec)();
        }
        var text = write({ type: type, data: data });
        if (text) process.stdout.write(text);
        listeners.forEach(function(fn) { fn({ type: type, data: data }); });
    }

    // ── Reporters: each makes text of one event after another ────────────────

    function indent(text, by) { return text.replace(/^(?=.)/gm, by); }
    function took(d) { return ' (' + Number(d.details.duration_ms.toFixed(3)) + 'ms)'; }
    // A failure as it is shown: its own error, without the runner's around it.
    function explain(err) {
        if (err && err.code === 'ERR_TEST_FAILURE' && err.cause !== undefined) return err.message + '\n' + explain(err.cause);
        if (err && err.code === 'ERR_TEST_FAILURE') return err.message;
        return util.inspect(err);
    }

    var formats = {
        spec: function() {
            var colored = !!process.stdout.isTTY && !process.env.NO_COLOR;
            function paint(color, text) { return colored ? util.styleText(color, text, { validateStream: false }) : text; }
            return function(event) {
                var d = event.data, pad = '  '.repeat(Math.max(0, d.nesting || 0));
                if (event.type === 'test:start') return pad + '\u25B6 ' + d.name + '\n';
                if (event.type === 'test:diagnostic') return pad + paint('blue', '\u2139 ' + d.message) + '\n';
                if (event.type === 'test:pass' || event.type === 'test:fail') {
                    var note = d.skip !== undefined ? ' # SKIP' + (typeof d.skip === 'string' ? ' ' + d.skip : '')
                        : d.todo !== undefined ? ' # TODO' + (typeof d.todo === 'string' ? ' ' + d.todo : '') : '';
                    if (d.skip !== undefined) return pad + paint('gray', '\uFE63 ' + d.name + took(d) + note) + '\n';
                    if (event.type === 'test:pass') return pad + paint('green', '\u2714 ' + d.name) + took(d) + note + '\n';
                    return pad + paint('red', '\u2716 ' + d.name) + took(d) + note + '\n';
                }
                if (event.type !== 'test:summary') return '';
                var out = Object.keys(d.counts).map(function(k) {
                    return paint('blue', '\u2139 ' + k + ' ' + (k === 'duration_ms' ? Number(d.counts[k].toFixed(3)) : d.counts[k])) + '\n';
                }).join('');
                if (!d.failures.length) return out;
                return out + '\n' + paint('red', '\u2716 failing tests:') + '\n' + d.failures.map(function(f) {
                    return '\n' + (f.file ? 'test at ' + f.file + ':' + f.line + ':' + f.column + '\n' : '') +
                        paint('red', '\u2716 ' + f.name) + took(f) + '\n' + indent(explain(f.details.error), '  ') + '\n';
                }).join('');
            };
        },
        tap: function() {
            var begun = false;
            function escape(text) { return String(text).replace(/\\/g, '\\\\').replace(/#/g, '\\#').replace(/\n/g, '\\n'); }
            return function(event) {
                var d = event.data, pad = '    '.repeat(Math.max(0, d.nesting || 0)), out = begun ? '' : 'TAP version 13\n';
                begun = true;
                if (event.type === 'test:start') return out + pad + '# Subtest: ' + escape(d.name) + '\n';
                if (event.type === 'test:diagnostic') return out + pad + '# ' + escape(d.message) + '\n';
                if (event.type === 'test:plan') return out + pad + '1..' + d.count + '\n';
                if (event.type === 'test:summary') {
                    return out + Object.keys(d.counts).map(function(k) { return '# ' + k + ' ' + d.counts[k] + '\n'; }).join('');
                }
                var bad = event.type === 'test:fail';
                out += pad + (bad ? 'not ok ' : 'ok ') + d.testNumber + ' - ' + escape(d.name) +
                    (d.skip !== undefined ? ' # SKIP' + (typeof d.skip === 'string' ? ' ' + escape(d.skip) : '')
                        : d.todo !== undefined ? ' # TODO' + (typeof d.todo === 'string' ? ' ' + escape(d.todo) : '') : '') + '\n';
                out += pad + '  ---\n' + pad + '  duration_ms: ' + d.details.duration_ms + '\n' + pad + "  type: '" + d.details.type + "'\n";
                if (bad) {
                    out += pad + '  failureType: \'' + ((d.details.error && d.details.error.failureType) || 'testCodeFailure') + '\'\n' +
                        pad + '  error: |-\n' + indent(explain(d.details.error), pad + '    ') + '\n';
                }
                return out + pad + '  ...\n';
            };
        },
        dot: function() {
            var column = 0;
            return function(event) {
                if (event.type === 'test:summary') {
                    return '\n' + (event.data.failures.length ? '\nFailed tests:\n' + event.data.failures.map(function(f) {
                        return '\n\u2716 ' + f.name + took(f) + '\n' + indent(explain(f.details.error), '  ') + '\n';
                    }).join('') : '');
                }
                if (event.type !== 'test:pass' && event.type !== 'test:fail') return '';
                return (event.type === 'test:pass' ? '.' : 'X') + (++column % 20 ? '' : '\n');
            };
        }
    };

    // As Node's module has them: async generators over a source of events.
    var reporters = {};
    Object.keys(formats).forEach(function(name) {
        reporters[name] = async function*(source) {
            var format = formats[name]();
            for await (var event of source) {
                var text = format(event);
                if (text) yield text;
            }
        };
    });

    // ── The module ───────────────────────────────────────────────────────────

    var test = declarer('test'), suite = declarer('suite');
    Object.assign(test, {
        test: test, it: test, suite: suite, describe: suite,
        before: hook('before'), after: hook('after'), beforeEach: hook('beforeEach'), afterEach: hook('afterEach'),
        mock: new MockTracker()
    });
    test.default = test;
    // For a program that wants what the reporters are told.
    Object.defineProperty(test, '__listen', { value: function(fn) { listeners.push(fn); } });
    // Whether there are tests yet to run.
    Object.defineProperty(test, '__pending', { value: function() { return running; } });

    M['test'] = test;
    M['test/reporters'] = reporters;
})();
