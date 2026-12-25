// node:test's `mock`: functions that remember their calls, methods and
// properties replaced for a while, and a clock moved by hand.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;

    // ── Functions ────────────────────────────────────────────────────────────

    function FunctionContext(original, implementation, times, restore) {
        this.calls = [];
        this._original = original;
        this._implementation = implementation;
        this._times = times;
        this._once = new Map();
        this._restore = restore;
    }
    FunctionContext.prototype.callCount = function() { return this.calls.length; };
    FunctionContext.prototype.resetCalls = function() { this.calls = []; };
    FunctionContext.prototype.mockImplementation = function(fn) {
        node.needFunction('implementation', fn);
        this._implementation = fn;
        this._times = Infinity;
    };
    FunctionContext.prototype.mockImplementationOnce = function(fn, onCall) {
        node.needFunction('implementation', fn);
        var at = onCall === undefined ? this.calls.length : onCall;
        if (!(at >= this.calls.length)) throw node.outOfRange('onCall', '>= ' + this.calls.length, onCall);
        this._once.set(at, fn);
    };
    FunctionContext.prototype.restore = function() {
        if (this._restore) this._restore();
        this._implementation = this._original;
        this._once.clear();
    };
    FunctionContext.prototype._next = function() {
        var at = this.calls.length, once = this._once.get(at);
        if (once) { this._once.delete(at); return once; }
        return at < this._times ? this._implementation : this._original;
    };

    function makeFunction(original, implementation, times, restore) {
        var context = new FunctionContext(original, implementation, times, restore);
        function record(target, self, args, run) {
            var call = { arguments: args, error: undefined, result: undefined, stack: new Error(), target: target, this: self };
            try {
                call.result = run();
                return call.result;
            } catch (err) {
                call.error = err;
                throw err;
            } finally {
                context.calls.push(call);
            }
        }
        return new Proxy(original, {
            apply: function(target, self, args) {
                var fn = context._next();
                return record(undefined, self, args, function() { return Reflect.apply(fn, self, args); });
            },
            construct: function(target, args, newTarget) {
                var fn = context._next(), out;
                var call = record(target, undefined, args, function() {
                    out = Reflect.construct(fn, args, newTarget);
                    return out;
                });
                context.calls[context.calls.length - 1].this = out;
                return call;
            },
            get: function(target, name, receiver) { return name === 'mock' ? context : Reflect.get(target, name, receiver === undefined ? target : receiver); }
        });
    }

    // ── A clock moved by hand ────────────────────────────────────────────────

    var kinds = ['setTimeout', 'setInterval', 'setImmediate', 'Date', 'scheduler.wait'];

    function MockTimers() { this._on = false; }
    MockTimers.prototype.enable = function(options) {
        var self = this;
        if (this._on) throw node.error(Error, 'ERR_INVALID_STATE', 'Invalid state: MockTimers is already enabled!');
        options = options || {};
        var apis = options.apis || kinds, start = options.now === undefined ? 0 : options.now;
        apis.forEach(function(name) {
            if (kinds.indexOf(name) < 0) throw node.badValue('options.apis', 'option ' + name + ' is not supported', name);
        });
        this._now = start instanceof Date ? start.getTime() : Number(start);
        this._queue = [];
        this._ids = 0;
        this._saved = [];
        this._on = true;

        function replace(object, name, value) {
            self._saved.push([object, name, Object.getOwnPropertyDescriptor(object, name)]);
            Object.defineProperty(object, name, { value: value, writable: true, configurable: true, enumerable: false });
        }
        function timer(repeats) {
            return function(fn, ms) {
                node.needFunction('callback', fn);
                var args = Array.prototype.slice.call(arguments, 2);
                ms = ms >= 1 ? Number(ms) : 1;
                var entry = { id: ++self._ids, at: self._now + ms, every: repeats ? ms : 0, run: function() { fn.apply(null, args); } };
                self._queue.push(entry);
                return entry.id;
            };
        }
        function clear(id) { self._queue = self._queue.filter(function(e) { return e.id !== id; }); }
        var promises = apis.indexOf('setTimeout') >= 0 || apis.indexOf('setImmediate') >= 0 ? node('timers/promises') : null;
        var timers = node('timers');

        if (apis.indexOf('setTimeout') >= 0) {
            [globalThis, timers].forEach(function(object) {
                replace(object, 'setTimeout', timer(false));
                replace(object, 'clearTimeout', clear);
            });
            replace(promises, 'setTimeout', function(ms, value, opts) {
                return new Promise(function(resolve, reject) {
                    var id = timer(false)(function() { resolve(value); }, ms), signal = opts && opts.signal;
                    if (!signal) return;
                    function abort() { clear(id); reject(node.abortError(signal)); }
                    if (signal.aborted) abort();
                    else signal.addEventListener('abort', abort, { once: true });
                });
            });
        }
        if (apis.indexOf('setInterval') >= 0) {
            [globalThis, timers].forEach(function(object) {
                replace(object, 'setInterval', timer(true));
                replace(object, 'clearInterval', clear);
            });
        }
        if (apis.indexOf('setImmediate') >= 0) {
            [globalThis, timers].forEach(function(object) {
                replace(object, 'setImmediate', function(fn) {
                    node.needFunction('callback', fn);
                    var args = Array.prototype.slice.call(arguments, 1), entry = { id: ++self._ids, at: self._now, every: 0, run: function() { fn.apply(null, args); } };
                    self._queue.push(entry);
                    return entry.id;
                });
                replace(object, 'clearImmediate', clear);
            });
        }
        if (apis.indexOf('Date') >= 0) {
            var Real = globalThis.Date;
            var Fake = function Date() {
                if (!new.target) return new Real(self._now).toString();
                return Reflect.construct(Real, arguments.length ? arguments : [self._now], new.target === Fake ? Real : new.target);
            };
            Fake.prototype = Real.prototype;
            Fake.now = function() { return self._now; };
            Fake.parse = Real.parse;
            Fake.UTC = Real.UTC;
            replace(globalThis, 'Date', Fake);
        }
    };
    MockTimers.prototype._check = function() {
        if (!this._on) throw node.error(Error, 'ERR_INVALID_STATE', 'Invalid state: You should enable MockTimers first by calling the .enable function');
    };
    // The first due by `limit`, in time and then as they were made.
    MockTimers.prototype._due = function(limit) {
        var best = null;
        this._queue.forEach(function(e) { if (e.at <= limit && (!best || e.at < best.at)) best = e; });
        return best;
    };
    MockTimers.prototype.tick = function(ms) {
        this._check();
        ms = ms === undefined ? 1 : ms;
        if (!(ms >= 0)) throw node.badValue('time', 'must be positive integer', ms);
        var limit = this._now + ms, next;
        while (this._on && (next = this._due(limit))) {
            this._now = Math.max(this._now, next.at);
            if (next.every) next.at += next.every;
            else this._queue.splice(this._queue.indexOf(next), 1);
            next.run();
        }
        if (this._on) this._now = limit;
    };
    MockTimers.prototype.runAll = function() {
        this._check();
        var last = this._queue.reduce(function(most, e) { return Math.max(most, e.at); }, this._now);
        this.tick(last - this._now);
    };
    MockTimers.prototype.setTime = function(ms) { this._check(); this._now = Number(ms); };
    MockTimers.prototype.reset = function() {
        if (!this._on) return;
        this._on = false;
        this._saved.reverse().forEach(function(s) {
            if (s[2]) Object.defineProperty(s[0], s[1], s[2]);
            else delete s[0][s[1]];
        });
        this._queue = [];
    };
    if (Symbol.dispose) MockTimers.prototype[Symbol.dispose] = MockTimers.prototype.reset;

    // ── MockTracker ──────────────────────────────────────────────────────────

    function MockTracker() {
        this._mocks = [];
        this.timers = new MockTimers();
    }
    function timesOf(options) {
        var times = options && options.times;
        if (times === undefined) return Infinity;
        if (!Number.isInteger(times) || times < 1) throw node.outOfRange('options.times', '>= 1', times);
        return times;
    }
    MockTracker.prototype.fn = function(original, implementation, options) {
        if (original !== null && typeof original === 'object') { options = original; original = implementation = undefined; }
        else if (implementation !== null && typeof implementation === 'object') { options = implementation; implementation = undefined; }
        original = original || function() {};
        var made = makeFunction(original, implementation || original, timesOf(options));
        this._mocks.push(made.mock);
        return made;
    };
    MockTracker.prototype.method = function(object, name, implementation, options) {
        if (object === null || (typeof object !== 'object' && typeof object !== 'function')) throw node.badArg('object', 'of type object', object);
        if (implementation !== null && typeof implementation === 'object') { options = implementation; implementation = undefined; }
        options = options || {};
        var holder = object, found;
        while (holder && !(found = Object.getOwnPropertyDescriptor(holder, name))) holder = Object.getPrototypeOf(holder);
        var part = options.getter ? 'get' : options.setter ? 'set' : 'value', original = found && found[part];
        if (typeof original !== 'function') throw node.badValue('methodName', 'must be a method', original);
        var own = Object.getOwnPropertyDescriptor(object, name);
        var made = makeFunction(original, implementation || original, timesOf(options), function() {
            if (own) Object.defineProperty(object, name, own);
            else delete object[name];
        });
        var next = { configurable: true, enumerable: found.enumerable };
        if (part === 'value') { next.value = made; next.writable = found.writable; }
        else { next.get = part === 'get' ? made : found.get; next.set = part === 'set' ? made : found.set; }
        Object.defineProperty(object, name, next);
        this._mocks.push(made.mock);
        return made;
    };
    MockTracker.prototype.getter = function(object, name, implementation, options) {
        if (implementation !== null && typeof implementation === 'object') { options = implementation; implementation = undefined; }
        return this.method(object, name, implementation, Object.assign({}, options, { getter: true }));
    };
    MockTracker.prototype.setter = function(object, name, implementation, options) {
        if (implementation !== null && typeof implementation === 'object') { options = implementation; implementation = undefined; }
        return this.method(object, name, implementation, Object.assign({}, options, { setter: true }));
    };
    MockTracker.prototype.property = function(object, name, value) {
        var own = Object.getOwnPropertyDescriptor(object, name), original = object[name], current = arguments.length > 2 ? value : original;
        var context = {
            accesses: [],
            accessCount: function() { return context.accesses.length; },
            resetAccesses: function() { context.accesses = []; },
            mockImplementation: function(v) { current = v; },
            restore: function() {
                if (own) Object.defineProperty(object, name, own);
                else delete object[name];
            }
        };
        Object.defineProperty(object, name, {
            configurable: true, enumerable: !own || own.enumerable,
            get: function() { context.accesses.push({ type: 'get', value: current, stack: new Error() }); return current; },
            set: function(v) { context.accesses.push({ type: 'set', value: v, stack: new Error() }); current = v; }
        });
        this._mocks.push(context);
        return new Proxy(object, { get: function(target, key) { return key === 'mock' ? context : target[key]; } });
    };
    MockTracker.prototype.module = function() {
        throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'mock.module() is not supported');
    };
    MockTracker.prototype.restoreAll = function() {
        this._mocks.slice().reverse().forEach(function(context) { context.restore(); });
    };
    MockTracker.prototype.reset = function() {
        this.restoreAll();
        this.timers.reset();
        this._mocks = [];
    };

    node.MockTracker = MockTracker;
})();
