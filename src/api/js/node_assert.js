// Node's `assert`, with messages that show what differs.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var M = globalThis.__brokit_modules;
    var util = node('util');
    void util.types;   // (loads the comparison with it)
    var equal = globalThis.__brokit_deep_equal;

    function show(value) {
        return util.inspect(value, {
            compact: false, customInspect: false, depth: 1000, maxArrayLength: Infinity,
            showHidden: false, showProxy: false, sorted: true, getters: true, breakLength: Infinity, maxStringLength: Infinity
        });
    }

    // ── The difference, line by line ─────────────────────────────────────────

    // Myers' shortest edit script; past `most` edits the texts are simply
    // told apart from where they differ.
    function edits(a, b) {
        var out = [], from = 0, endA = a.length, endB = b.length;
        while (from < endA && from < endB && a[from] === b[from]) from++;
        while (endA > from && endB > from && a[endA - 1] === b[endB - 1]) { endA--; endB--; }
        var x = a.slice(from, endA), y = b.slice(from, endB), tail = a.slice(endA);
        a.slice(0, from).forEach(function(line) { out.push([' ', line]); });

        var most = Math.min(x.length + y.length, 400), v = { 1: 0 }, trace = [], d, k, i, j, done = false;
        for (d = 0; d <= most && !done; d++) {
            trace.push(Object.assign({}, v));
            for (k = -d; k <= d; k += 2) {
                i = k === -d || (k !== d && v[k - 1] < v[k + 1]) ? v[k + 1] : v[k - 1] + 1;
                j = i - k;
                while (i < x.length && j < y.length && x[i] === y[j]) { i++; j++; }
                v[k] = i;
                if (i >= x.length && j >= y.length) { done = true; break; }
            }
        }
        if (!done) {
            x.forEach(function(line) { out.push(['+', line]); });
            y.forEach(function(line) { out.push(['-', line]); });
        } else {
            var back = [];
            i = x.length;
            j = y.length;
            for (d = trace.length - 1; d >= 0; d--) {
                v = trace[d];
                k = i - j;
                var before = k === -d || (k !== d && v[k - 1] < v[k + 1]) ? k + 1 : k - 1;
                var pi = v[before], pj = pi - before;
                while (i > pi && j > pj && i > 0 && j > 0) { back.push([' ', x[--i]]); j--; }
                if (d > 0) {
                    if (i === pi) back.push(['-', y[--j]]);
                    else back.push(['+', x[--i]]);
                }
            }
            out = out.concat(back.reverse());
        }
        tail.forEach(function(line) { out.push([' ', line]); });
        return out;
    }

    function difference(actual, expected) {
        var list = edits(show(actual).split('\n'), show(expected).split('\n')), out = [], skipped = false;
        list.forEach(function(e, i) {
            // Lines near a difference, and "..." for the rest.
            var near = e[0] !== ' ';
            for (var n = Math.max(0, i - 2); n <= Math.min(list.length - 1, i + 2) && !near; n++) near = list[n][0] !== ' ';
            if (near || list.length <= 12) out.push(e[0] + ' ' + e[1]);
            else if (out[out.length - 1] !== '...') { out.push('...'); skipped = true; }
        });
        if (out.length > 60) { out.length = 60; out.push('...'); skipped = true; }
        return '+ actual - expected' + (skipped ? '\n... Skipped lines' : '') + '\n\n' + out.join('\n') + '\n';
    }

    var headings = {
        deepStrictEqual: 'Expected values to be strictly deep-equal:',
        partialDeepStrictEqual: 'Expected values to be partially and strictly deep-equal:',
        strictEqual: 'Expected values to be strictly equal:',
        deepEqual: 'Expected values to be loosely deep-equal:',
        notDeepStrictEqual: 'Expected "actual" not to be strictly deep-equal to:',
        notStrictEqual: 'Expected "actual" to be strictly unequal to:',
        notDeepEqual: 'Expected "actual" not to be loosely deep-equal to:'
    };

    function describe(o) {
        var a = o.actual, e = o.expected, heading = headings[o.operator];
        switch (o.operator) {
            case 'strictEqual':
                if (a !== null && e !== null && typeof a === 'object' && typeof e === 'object' && show(a) === show(e)) {
                    return 'Values have same structure but are not reference-equal:\n\n' + show(a) + '\n';
                }
                var one = show(a), two = show(e);
                if ((typeof a !== 'object' || a === null) && (typeof e !== 'object' || e === null) && !/\n/.test(one + two) &&
                    one.length + two.length < 72 && typeof a !== 'function' && typeof e !== 'function') {
                    var text = heading + '\n\n' + one + ' !== ' + two + '\n';
                    if (typeof a === 'string' && typeof e === 'string') {
                        var at = 0;
                        while (at < one.length && one.charAt(at) === two.charAt(at)) at++;
                        if (at > 2 && at < Math.min(one.length, two.length) - 1) {
                            text = heading + '\n+ actual - expected\n\n+ ' + one + '\n- ' + two + '\n' + ' '.repeat(at + 2) + '^\n';
                        }
                    }
                    return text;
                }
                return heading + '\n' + difference(a, e);
            case 'deepStrictEqual': case 'partialDeepStrictEqual':
                if (show(a) === show(e)) return 'Values have same structure but are not reference-equal:\n\n' + show(a) + '\n';
                return heading + '\n' + difference(a, e);
            case 'deepEqual':
                return heading + '\n\n' + show(a) + '\n\nshould loosely deep-equal\n\n' + show(e);
            case 'notStrictEqual': case 'notDeepStrictEqual':
                return heading + (show(e).indexOf('\n') < 0 ? ' ' + show(e) : '\n\n' + show(e) + '\n');
            case 'notDeepEqual':
                return heading + '\n\n' + show(a) + '\n\nshould not loosely deep-equal\n\n' + show(e);
        }
        return util.inspect(a) + ' ' + o.operator + ' ' + util.inspect(e);
    }

    class AssertionError extends Error {
        constructor(options) {
            if (options === null || typeof options !== 'object') throw node.badArg('options', 'of type object', options);
            super(options.message !== undefined ? String(options.message) : describe(options));
            this.generatedMessage = options.message === undefined;
            Object.defineProperty(this, 'name', { value: 'AssertionError', enumerable: false, writable: true, configurable: true });
            this.code = 'ERR_ASSERTION';
            this.actual = options.actual;
            this.expected = options.expected;
            this.operator = options.operator;
            if (Error.captureStackTrace) Error.captureStackTrace(this, options.stackStartFn || options.stackStartFunction);
        }
        toString() { return this.name + ' [' + this.code + ']: ' + this.message; }
    }

    function fail(o, message, from) {
        if (message instanceof Error) throw message;
        var err = new AssertionError({ actual: o.actual, expected: o.expected, operator: o.operator, message: o.text !== undefined && message === undefined ? o.text : message, stackStartFn: from });
        if (message === undefined) err.generatedMessage = true;
        throw err;
    }

    // ── The assertions ───────────────────────────────────────────────────────

    function truthy(args, from) {
        if (args[0]) return;
        fail({
            actual: args[0], expected: true, operator: '==',
            text: args.length === 0 ? 'No value argument passed to `assert.ok()`'
                : 'The expression evaluated to a falsy value:\n\n  ' + (from === ok ? 'assert.ok(' : 'assert(') + util.inspect(args[0]) + ')\n'
        }, args[1], from);
    }
    function assert() { truthy(arguments, assert); }
    function ok() { truthy(arguments, ok); }
    assert.ok = ok;

    function two(name, test, operator) {
        assert[name] = function(actual, expected, message) {
            if (arguments.length < 2) throw node.error(TypeError, 'ERR_MISSING_ARGS', 'The "actual" and "expected" arguments must be specified');
            if (!test(actual, expected)) fail({ actual: actual, expected: expected, operator: operator || name }, message, assert[name]);
        };
        Object.defineProperty(assert[name], 'name', { value: name, configurable: true });
    }
    function nan(a, b) { return a !== a && b !== b; }
    two('equal', function(a, b) { return a == b || nan(a, b); }, '==');         // eslint-disable-line eqeqeq
    two('notEqual', function(a, b) { return !(a == b || nan(a, b)); }, '!=');   // eslint-disable-line eqeqeq
    two('strictEqual', Object.is);
    two('notStrictEqual', function(a, b) { return !Object.is(a, b); });
    two('deepEqual', function(a, b) { return equal(a, b, 'loose'); });
    two('notDeepEqual', function(a, b) { return !equal(a, b, 'loose'); });
    two('deepStrictEqual', function(a, b) { return equal(a, b, 'strict'); });
    two('notDeepStrictEqual', function(a, b) { return !equal(a, b, 'strict'); });
    two('partialDeepStrictEqual', function(a, b) { return equal(a, b, 'partial'); });

    assert.fail = function fail_(message) {
        if (message instanceof Error) throw message;
        var err = new AssertionError({ message: message === undefined ? 'Failed' : message, operator: 'fail', stackStartFn: fail_ });
        err.generatedMessage = message === undefined;
        throw err;
    };

    function matching(name, wanted, says) {
        assert[name] = function(text, regexp, message) {
            if (!(regexp instanceof RegExp)) throw node.badArg('regexp', 'an instance of RegExp', regexp);
            if (typeof text === 'string' && (regexp.exec(text) !== null) === wanted) return;
            regexp.lastIndex = 0;
            fail({
                actual: text, expected: regexp, operator: name,
                text: typeof text !== 'string' ? 'The "string" argument must be of type string. Received type ' + typeof text + ' (' + util.inspect(text) + ')'
                    : says + ' ' + util.inspect(regexp) + '. Input:\n\n' + util.inspect(text) + '\n'
            }, message, assert[name]);
        };
    }
    matching('match', true, 'The input did not match the regular expression');
    matching('doesNotMatch', false, 'The input was expected to not match the regular expression');

    assert.ifError = function ifError(value) {
        if (value === null || value === undefined) return;
        var text = 'ifError got unwanted exception: ';
        if (typeof value === 'object' && typeof value.message === 'string') text += value.message || value.constructor.name;
        else text += util.inspect(value);
        var err = new AssertionError({ actual: value, expected: null, operator: 'ifError', message: text, stackStartFn: ifError });
        err.generatedMessage = true;
        throw err;
    };

    // Is `thrown` what `expected` (a class, a RegExp, an object of
    // properties, or a function that says) describes? Throws what it is not.
    function checkThrown(thrown, expected, message, fn) {
        if (typeof expected === 'function') {
            if (expected.prototype !== undefined && thrown instanceof expected) return;
            if (expected === Error || Object.prototype.isPrototypeOf.call(Error, expected)) {
                fail({
                    actual: thrown, expected: expected, operator: fn.name,
                    text: 'The error is expected to be an instance of "' + expected.name + '". Received ' +
                        (thrown instanceof Error ? '"' + thrown.name + '"' : '"' + util.inspect(thrown, { depth: -1 }) + '"') +
                        (thrown && thrown.message ? '\n\nError message:\n\n' + thrown.message : '')
                }, message, fn);
            }
            var said = expected.call({}, thrown);
            if (said !== true) {
                fail({
                    actual: thrown, expected: expected, operator: fn.name,
                    text: 'The ' + (expected.name ? '"' + expected.name + '" ' : '') + 'validation function is expected to return "true". Received ' +
                        util.inspect(said) + (thrown instanceof Error ? '\n\nCaught error:\n\n' + thrown : '')
                }, message, fn);
            }
            return;
        }
        if (expected instanceof RegExp) {
            if (expected.exec(String(thrown)) !== null) return;
            fail({
                actual: thrown, expected: expected, operator: fn.name,
                text: 'The input did not match the regular expression ' + util.inspect(expected) + '. Input:\n\n' + util.inspect(String(thrown)) + '\n'
            }, message, fn);
        }
        if (thrown === null || typeof thrown !== 'object') {
            fail({ actual: thrown, expected: expected, operator: 'deepStrictEqual' }, message, fn);
        }
        var keys = Object.keys(expected);
        if (expected instanceof Error) keys.push('name', 'message');
        else if (keys.length === 0) throw node.badValue('error', 'may not be an empty object', '{}');
        var differs = keys.some(function(key) {
            if (typeof thrown[key] === 'string' && expected[key] instanceof RegExp && expected[key].exec(thrown[key]) !== null) return false;
            return !(key in thrown) || !equal(thrown[key], expected[key], 'strict');
        });
        if (!differs) return;
        var a = {}, e = {};
        keys.forEach(function(key) { if (key in thrown) a[key] = thrown[key]; e[key] = expected[key]; });
        fail({ actual: thrown, expected: expected, operator: fn.name, text: headings.deepStrictEqual + '\n' + difference(a, e) }, message, fn);
    }

    function expectThrow(thrown, expected, message, fn) {
        if (typeof expected === 'string') {
            if (message !== undefined) throw node.badArg('error', 'of type function or an instance of Error, RegExp, or Object', expected);
            if (thrown && thrown.value && thrown.value.message === expected) {
                throw node.error(TypeError, 'ERR_AMBIGUOUS_ARGUMENT', 'The "error/message" argument is ambiguous. The error message "' + expected + '" is identical to the message.');
            }
            message = expected;
            expected = undefined;
        }
        if (!thrown) {
            var text = fn.name === 'rejects' ? 'Missing expected rejection' : 'Missing expected exception';
            if (expected && expected.name) text += ' (' + expected.name + ')';
            fail({ actual: undefined, expected: expected, operator: fn.name, text: text + (message && !(message instanceof Error) ? ': ' + message : '.') },
                message instanceof Error ? message : undefined, fn);
        }
        if (expected !== undefined && expected !== null) checkThrown(thrown.value, expected, message, fn);
    }

    function expectNone(thrown, expected, message, fn) {
        if (!thrown) return;
        if (typeof expected === 'string') { message = expected; expected = undefined; }
        if (expected) {
            var matches = expected instanceof RegExp ? expected.test(String(thrown.value)) : typeof expected === 'function' && thrown.value instanceof expected;
            if (!matches) throw thrown.value;
        }
        fail({
            actual: thrown.value, expected: expected, operator: fn.name,
            text: 'Got unwanted ' + (fn.name === 'doesNotReject' ? 'rejection' : 'exception') + (message ? ': ' + message : '.') +
                '\nActual message: "' + (thrown.value && thrown.value.message) + '"'
        }, undefined, fn);
    }

    function caught(fn) {
        node.needFunction('fn', fn);
        try { fn(); } catch (e) { return { value: e }; }
        return null;
    }
    async function caughtLater(what) {
        if (typeof what === 'function') {
            what = what();
            if (!what || typeof what.then !== 'function') {
                throw node.error(TypeError, 'ERR_INVALID_RETURN_VALUE', 'Expected instance of Promise to be returned from the "promiseFn" function but got ' + typeof what + '.');
            }
        } else if (!what || typeof what.then !== 'function') {
            throw node.badArg('promiseFn', 'of type function or an instance of Promise', what);
        }
        try { await what; } catch (e) { return { value: e }; }
        return null;
    }
    assert.throws = function throws(fn, expected, message) { expectThrow(caught(fn), expected, message, throws); };
    assert.doesNotThrow = function doesNotThrow(fn, expected, message) { expectNone(caught(fn), expected, message, doesNotThrow); };
    assert.rejects = async function rejects(p, expected, message) { expectThrow(await caughtLater(p), expected, message, rejects); };
    assert.doesNotReject = async function doesNotReject(p, expected, message) { expectNone(await caughtLater(p), expected, message, doesNotReject); };

    assert.AssertionError = AssertionError;

    // ── assert.strict ────────────────────────────────────────────────────────

    function strict() { truthy(arguments, strict); }
    Object.assign(strict, assert, {
        equal: assert.strictEqual, notEqual: assert.notStrictEqual,
        deepEqual: assert.deepStrictEqual, notDeepEqual: assert.notDeepStrictEqual
    });
    assert.strict = strict;
    strict.strict = strict;

    M['assert'] = assert;
    M['assert/strict'] = strict;
})();
