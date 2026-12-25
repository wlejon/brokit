// Node's `timers` and `timers/promises`. The global functions answer numbers,
// as a page expects; these answer Timeout objects, which either clear takes.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var M = globalThis.__brokit_modules;
    var custom = Symbol.for('nodejs.util.promisify.custom');

    class Timeout {
        #start; #id = null; #held = true;
        constructor(start) {
            this.#start = start;
            this.#id = start(this);
        }
        // (A timer never keeps the process alive by itself here.)
        ref() { this.#held = true; return this; }
        unref() { this.#held = false; return this; }
        hasRef() { return this.#held; }
        refresh() {
            if (this.#id === null) return this;
            globalThis.clearTimeout(this.#id);
            this.#id = this.#start(this);
            return this;
        }
        close() {
            if (this.#id !== null) globalThis.clearTimeout(this.#id);
            this.#id = null;
            return this;
        }
        [Symbol.toPrimitive]() { return this.#id === null ? 0 : this.#id; }
    }
    if (Symbol.dispose) Timeout.prototype[Symbol.dispose] = function() { this.close(); };

    function later(global) {
        return function(callback, ms) {
            node.needFunction('callback', callback);
            var args = Array.prototype.slice.call(arguments, 2);
            ms = Number(ms);
            if (!(ms >= 1 && ms <= 2147483647)) ms = 1;
            return new Timeout(function(self) {
                return globalThis[global](function() { callback.apply(self, args); }, ms);
            });
        };
    }
    function clear(timer) {
        if (timer instanceof Timeout) timer.close();
        else if (timer !== undefined && timer !== null) globalThis.clearTimeout(timer);
    }

    var timers = {
        setTimeout: later('setTimeout'),
        setInterval: later('setInterval'),
        setImmediate: function(callback) {
            node.needFunction('callback', callback);
            var args = Array.prototype.slice.call(arguments, 1);
            return new Timeout(function() { return globalThis.setTimeout(function() { callback.apply(null, args); }, 0); });
        },
        clearTimeout: clear, clearInterval: clear, clearImmediate: clear
    };

    // ── timers/promises ──────────────────────────────────────────────────────

    function after(start, value, options) {
        var signal = options && options.signal;
        if (signal !== undefined && (signal === null || typeof signal !== 'object' || !('aborted' in signal))) {
            return Promise.reject(node.badArg('options.signal', 'an instance of AbortSignal', signal));
        }
        if (signal && signal.aborted) return Promise.reject(node.abortError(signal));
        return new Promise(function(resolve, reject) {
            function onabort() { clear(timer); reject(node.abortError(signal)); }
            var timer = start(function() {
                if (signal) signal.removeEventListener('abort', onabort);
                resolve(value);
            });
            if (signal) signal.addEventListener('abort', onabort, { once: true });
        });
    }

    var promises = {
        setTimeout: function(ms, value, options) {
            return after(function(done) { return timers.setTimeout(done, ms); }, value, options);
        },
        setImmediate: function(value, options) {
            return after(function(done) { return timers.setImmediate(done); }, value, options);
        },
        setInterval: async function*(ms, value, options) {
            var signal = options && options.signal;
            if (signal && signal.aborted) throw node.abortError(signal);
            var due = 0, wake = null;
            var timer = timers.setInterval(function() { due++; if (wake) wake(); }, ms);
            function onabort() { clear(timer); if (wake) wake(); }
            if (signal) signal.addEventListener('abort', onabort, { once: true });
            try {
                for (;;) {
                    if (signal && signal.aborted) throw node.abortError(signal);
                    if (due > 0) { due--; yield value; continue; }
                    await new Promise(function(resolve) { wake = resolve; });
                    wake = null;
                }
            } finally {
                clear(timer);
                if (signal) signal.removeEventListener('abort', onabort);
            }
        }
    };
    promises.scheduler = {
        wait: function(ms, options) { return promises.setTimeout(ms, undefined, options); },
        yield: function() { return promises.setImmediate(); }
    };

    timers.setTimeout[custom] = promises.setTimeout;
    timers.setImmediate[custom] = promises.setImmediate;
    timers.promises = promises;
    M['timers'] = timers;
    M['timers/promises'] = promises;
})();
