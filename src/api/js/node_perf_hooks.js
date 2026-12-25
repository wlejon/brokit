// Node's `perf_hooks`, over the page's own performance object.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var performance = globalThis.performance;
    var observers = [];

    function entryList(entries) {
        return {
            getEntries: function() { return entries.slice(); },
            getEntriesByName: function(name, type) {
                return entries.filter(function(e) { return e.name === name && (!type || e.entryType === type); });
            },
            getEntriesByType: function(type) { return entries.filter(function(e) { return e.entryType === type; }); }
        };
    }

    // Marks and measures are told to observers from here on: the first time
    // one observes, performance's two makers are wrapped.
    var watching = false;
    function watch() {
        if (watching) return;
        watching = true;
        ['mark', 'measure'].forEach(function(name) {
            var make = performance[name];
            if (typeof make !== 'function') return;
            performance[name] = function() {
                var entry = make.apply(performance, arguments);
                tell(entry || { name: String(arguments[0]), entryType: name, startTime: performance.now(), duration: 0 });
                return entry;
            };
        });
    }
    function tell(entry) {
        observers.forEach(function(o) {
            if (o._types.indexOf(entry.entryType) < 0) return;
            o._queue.push(entry);
            if (o._queue.length === 1) node.tick(function() {
                var list = o.takeRecords();
                if (list.length) o._callback(entryList(list), o);
            });
        });
    }

    var types = ['function', 'mark', 'measure'];
    var Observer = globalThis.PerformanceObserver || class PerformanceObserver {
        constructor(callback) {
            node.needFunction('callback', callback);
            this._callback = callback;
            this._types = [];
            this._queue = [];
        }
        static get supportedEntryTypes() { return types.slice(); }
        observe(options) {
            if (!options || (!options.entryTypes && !options.type)) {
                throw node.error(TypeError, 'ERR_MISSING_ARGS', 'The "options.entryTypes" or "options.type" argument must be specified');
            }
            this._types = options.entryTypes ? options.entryTypes.slice() : this._types.concat([options.type]);
            watch();
            if (observers.indexOf(this) < 0) observers.push(this);
            if (options.buffered && options.type && performance.getEntriesByType) {
                performance.getEntriesByType(options.type).forEach(tell);
            }
        }
        disconnect() {
            var at = observers.indexOf(this);
            if (at >= 0) observers.splice(at, 1);
            this._queue = [];
        }
        takeRecords() {
            var list = this._queue;
            this._queue = [];
            return list;
        }
    };

    function timerify(fn, options) {
        node.needFunction('fn', fn);
        var histogram = options && options.histogram;
        return function timerified() {
            var start = performance.now(), args = arguments;
            function done() {
                var ms = performance.now() - start;
                if (histogram) histogram.record(Math.max(1, Math.round(ms * 1e6)));
                tell({ name: fn.name, entryType: 'function', startTime: start, duration: ms, detail: Array.from(args) });
            }
            var result = new.target ? Reflect.construct(fn, args, fn) : fn.apply(this, args);
            if (result && typeof result.finally === 'function') return result.finally(done);
            done();
            return result;
        };
    }

    // Every value recorded is kept in a count by value, so the percentiles
    // are exact.
    class RecordableHistogram {
        #counts = new Map(); #sum = 0; #squares = 0;
        count = 0;
        min = 9223372036854776000;
        max = 0;
        exceeds = 0;
        #highest; #last = 0;
        constructor(options) {
            var o = options || {};
            if (typeof o !== 'object') throw node.badArg('options', 'of type object', options);
            ['lowest', 'highest'].forEach(function(name) {
                if (o[name] !== undefined && typeof o[name] !== 'number' && typeof o[name] !== 'bigint') throw node.badArg('options.' + name, 'an integer or a bigint', o[name]);
            });
            // (`figures` is how exact Node's buckets are; these are exact.)
            this.#highest = o.highest === undefined ? Infinity : Number(o.highest);
        }
        record(value) {
            value = Number(value);
            if (!(value >= 1)) throw node.outOfRange('val', '>= 1 && <= 9007199254740991', value);
            if (value > this.#highest) this.exceeds++;
            else this.#count(value, 1);
        }
        #count(value, times) {
            this.#counts.set(value, (this.#counts.get(value) || 0) + times);
            this.count += times;
            this.#sum += value * times;
            this.#squares += value * value * times;
            if (value < this.min) this.min = value;
            if (value > this.max) this.max = value;
        }
        // The nanoseconds since the call before.
        recordDelta() {
            var now = performance.now();
            if (this.#last) this.record(Math.max(1, Math.round((now - this.#last) * 1e6)));
            this.#last = now;
        }
        add(other) {
            if (!(other instanceof RecordableHistogram)) throw node.badArg('other', 'an instance of RecordableHistogram', other);
            var self = this;
            Array.from(other.#counts).forEach(function(pair) { self.#count(pair[0], pair[1]); });
            this.exceeds += other.exceeds;
        }
        get countBigInt() { return BigInt(this.count); }
        get exceedsBigInt() { return BigInt(this.exceeds); }
        get minBigInt() { return this.count ? BigInt(this.min) : 9223372036854775807n; }
        get maxBigInt() { return BigInt(this.max); }
        percentileBigInt(p) { return BigInt(this.percentile(p)); }
        get percentilesBigInt() {
            var map = new Map();
            this.percentiles.forEach(function(value, p) { map.set(p, BigInt(value)); });
            return map;
        }
        toJSON() {
            return {
                count: this.count, min: this.min, max: this.max, mean: this.mean, exceeds: this.exceeds, stddev: this.stddev,
                percentiles: Object.fromEntries(this.percentiles)
            };
        }
        get mean() { return this.count ? this.#sum / this.count : NaN; }
        get stddev() {
            if (!this.count) return NaN;
            return Math.sqrt(Math.max(0, this.#squares / this.count - this.mean * this.mean));
        }
        percentile(p) {
            if (!(p > 0 && p <= 100)) throw node.outOfRange('percentile', '> 0 && <= 100', p);
            var left = Math.ceil(this.count * p / 100), keys = Array.from(this.#counts.keys()).sort(function(a, b) { return a - b; });
            for (var i = 0; i < keys.length; i++) {
                left -= this.#counts.get(keys[i]);
                if (left <= 0) return keys[i];
            }
            return 0;
        }
        get percentiles() {
            var self = this, map = new Map();
            [50, 75, 90, 95, 99, 99.9, 100].forEach(function(p) { map.set(p, self.percentile(p)); });
            return map;
        }
        reset() {
            this.#counts.clear();
            this.#sum = this.#squares = this.count = this.max = this.exceeds = 0;
            this.min = 9223372036854776000;
        }
    }

    // How late a repeating timer comes, in nanoseconds.
    class Delay extends RecordableHistogram {
        #timer = null; #resolution;
        constructor(options) { super(); this.#resolution = (options && options.resolution) || 10; }
        enable() {
            if (this.#timer !== null) return false;
            var self = this, last = performance.now();
            this.#timer = setInterval(function() {
                var now = performance.now();
                self.record(Math.max(1, Math.round((now - last) * 1e6)));
                last = now;
            }, this.#resolution);
            return true;
        }
        disable() {
            if (this.#timer === null) return false;
            clearInterval(this.#timer);
            this.#timer = null;
            return true;
        }
    }

    if (performance.timeOrigin === undefined) performance.timeOrigin = Date.now() - performance.now();
    if (!performance.timerify) performance.timerify = timerify;
    if (!performance.toJSON) performance.toJSON = function() { return { timeOrigin: performance.timeOrigin }; };
    // A fetch that is not the host's tells of itself so (undici); nothing here
    // lists them.
    if (!performance.markResourceTiming) performance.markResourceTiming = function() {};
    // (Of a program that was there before this file ran: when it began is known.)
    if (!performance.nodeTiming) {
        var timing = {
            name: 'node', entryType: 'node', startTime: 0, nodeStart: 0, v8Start: 0, environment: 0, bootstrapComplete: 0,
            loopStart: 0, loopExit: -1, idleTime: 0
        };
        Object.defineProperty(timing, 'duration', { get: function() { return performance.now(); }, enumerable: true });
        Object.defineProperty(timing, 'toJSON', { value: function() { return Object.assign({}, timing); } });
        performance.nodeTiming = timing;
    }
    // The loop is the host's, which does not say how long it slept.
    if (!performance.eventLoopUtilization) {
        performance.eventLoopUtilization = function() { return { idle: 0, active: 0, utilization: 0 }; };
    }

    globalThis.__brokit_modules['perf_hooks'] = {
        performance: performance,
        PerformanceObserver: Observer,
        PerformanceEntry: globalThis.PerformanceEntry || class PerformanceEntry {},
        createHistogram: function(options) { return new RecordableHistogram(options); },
        monitorEventLoopDelay: function(options) { return new Delay(options); },
        constants: {
            NODE_PERFORMANCE_GC_MAJOR: 4, NODE_PERFORMANCE_GC_MINOR: 1,
            NODE_PERFORMANCE_GC_INCREMENTAL: 8, NODE_PERFORMANCE_GC_WEAKCB: 16
        }
    };
})();
