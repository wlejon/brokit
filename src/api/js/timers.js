(function() {
    var _nextId = 1;
    var _timers = {};

    // Internal: current time in ms. Overridable for virtual time.
    if (typeof globalThis.__brokit_now === 'undefined') {
        globalThis.__brokit_now = function() { return Date.now(); };
    }

    // A delay as the web takes it: a 32-bit integer ("5" is 5), never negative.
    function _delay(value) {
        var ms = value | 0;
        return ms > 0 ? ms : 0;
    }

    globalThis.setTimeout = function(fn, delay) {
        if (typeof fn !== 'function') return 0;
        var id = _nextId++;
        var args = Array.prototype.slice.call(arguments, 2);
        _timers[id] = {
            fn: fn, args: args,
            fireAt: globalThis.__brokit_now() + _delay(delay),
            interval: -1
        };
        return id;
    };

    globalThis.setInterval = function(fn, delay) {
        if (typeof fn !== 'function') return 0;
        var id = _nextId++;
        var args = Array.prototype.slice.call(arguments, 2);
        var ms = _delay(delay);
        _timers[id] = {
            fn: fn, args: args,
            fireAt: globalThis.__brokit_now() + ms,
            interval: ms
        };
        return id;
    };

    globalThis.clearTimeout = function(id) { delete _timers[id]; };
    globalThis.clearInterval = function(id) { delete _timers[id]; };

    // Ms until the next timer is due (0 when one is due now), or -1 if none.
    function _nextDue(now) {
        var next = -1;
        for (var id in _timers) {
            var remaining = _timers[id].fireAt - now;
            if (remaining < 0) remaining = 0;
            if (next < 0 || remaining < next) next = remaining;
        }
        return next;
    }

    // Tick: fire the timers whose fireAt <= now, earliest first (ties in the
    // order they were set). `limit`, when given, fires at most that many, so
    // a host can run its microtask checkpoint between timers as HTML's event
    // loop does (each timer is its own task); call again while it returns 0.
    // Returns ms until the next timer fires (0: one is due now), or -1 if none.
    globalThis.__brokit_tick_timers = function(now, limit) {
        var fired = [];
        for (var id in _timers) {
            var t = _timers[id];
            if (t.fireAt <= now) fired.push(+id);
        }
        fired.sort(function(a, b) {
            return (_timers[a].fireAt - _timers[b].fireAt) || (a - b);
        });
        if (typeof limit === 'number' && limit > 0 && fired.length > limit) fired.length = limit;
        for (var i = 0; i < fired.length; i++) {
            var id = fired[i];
            var t = _timers[id];
            if (!t) continue;
            if (t.interval >= 0) {  // setInterval, a 0 ms one included
                t.fireAt = now + t.interval;
            } else {
                delete _timers[id];
            }
            try {
                t.fn.apply(null, t.args);
            } catch (e) {
                // The page's error event, where the host has one.
                if (typeof globalThis.reportError === 'function') globalThis.reportError(e);
                else console.error('Timer error:', e);
            }
        }
        return _nextDue(now);
    };

    // Ms until the next timer is due, without firing anything: what a host
    // reads right before it sleeps, after the turn's microtasks (which may
    // have set timers) have run. -1 if none.
    globalThis.__brokit_next_timer = function(now) {
        return _nextDue(now);
    };

    // queueMicrotask — via Promise
    if (typeof globalThis.queueMicrotask === 'undefined') {
        globalThis.queueMicrotask = function(cb) {
            if (typeof cb !== 'function') throw new TypeError('queueMicrotask: argument must be a function');
            Promise.resolve().then(cb).catch(function(e) {
                setTimeout(function() { throw e; }, 0);
            });
        };
    }

    // performance.now — monotonic time, plus the User Timing API:
    // mark(name), measure(name, startMark?, endMark?), getEntries*, clearMarks,
    // clearMeasures. Entries are PerformanceEntry-like plain objects.
    // The host runtime (e.g. bro) may pre-install a performance object with
    // just .now(); in that case we augment it in place rather than replace.
    var _perfHost = globalThis.performance;
    var _target;
    if (typeof _perfHost === 'undefined') {
        var _startTime = globalThis.__brokit_now();
        _target = { now: function() { return globalThis.__brokit_now() - _startTime; } };
        globalThis.performance = _target;
    } else {
        _target = _perfHost;
    }
    var _entries = [];
    var _marks = Object.create(null);

        _target.mark = function(name, options) {
            var startTime = (options && typeof options.startTime === 'number')
                ? options.startTime
                : _target.now();
            var entry = {
                name: String(name), entryType: 'mark',
                startTime: startTime, duration: 0,
                detail: options ? options.detail : null
            };
            _entries.push(entry);
            _marks[entry.name] = entry;
            return entry;
        };
        _target.measure = function(name, startOrOptions, endMark) {
            var startTime = 0, endTime = _target.now(), detail = null;
            if (typeof startOrOptions === 'object' && startOrOptions !== null) {
                if (typeof startOrOptions.start === 'string') {
                    var s = _marks[startOrOptions.start];
                    if (!s) throw new Error("Mark '" + startOrOptions.start + "' not found");
                    startTime = s.startTime;
                } else if (typeof startOrOptions.start === 'number') {
                    startTime = startOrOptions.start;
                }
                if (typeof startOrOptions.end === 'string') {
                    var e = _marks[startOrOptions.end];
                    if (!e) throw new Error("Mark '" + startOrOptions.end + "' not found");
                    endTime = e.startTime;
                } else if (typeof startOrOptions.end === 'number') {
                    endTime = startOrOptions.end;
                }
                if (typeof startOrOptions.duration === 'number') {
                    if (typeof startOrOptions.start !== 'undefined') {
                        endTime = startTime + startOrOptions.duration;
                    } else if (typeof startOrOptions.end !== 'undefined') {
                        startTime = endTime - startOrOptions.duration;
                    }
                }
                detail = startOrOptions.detail || null;
            } else {
                if (typeof startOrOptions === 'string') {
                    var sm = _marks[startOrOptions];
                    if (!sm) throw new Error("Mark '" + startOrOptions + "' not found");
                    startTime = sm.startTime;
                }
                if (typeof endMark === 'string') {
                    var em = _marks[endMark];
                    if (!em) throw new Error("Mark '" + endMark + "' not found");
                    endTime = em.startTime;
                }
            }
            var entry = {
                name: String(name), entryType: 'measure',
                startTime: startTime, duration: endTime - startTime,
                detail: detail
            };
            _entries.push(entry);
            return entry;
        };
        _target.getEntries = function() { return _entries.slice(); };
        _target.getEntriesByName = function(name, type) {
            return _entries.filter(function(e) {
                return e.name === name && (!type || e.entryType === type);
            });
        };
        _target.getEntriesByType = function(type) {
            return _entries.filter(function(e) { return e.entryType === type; });
        };
        _target.clearMarks = function(name) {
            _entries = _entries.filter(function(e) {
                if (e.entryType !== 'mark') return true;
                if (name && e.name !== name) return true;
                return false;
            });
            if (name) delete _marks[name];
            else _marks = Object.create(null);
        };
        _target.clearMeasures = function(name) {
            _entries = _entries.filter(function(e) {
                if (e.entryType !== 'measure') return true;
                if (name && e.name !== name) return true;
                return false;
            });
        };

    // requestIdleCallback / cancelIdleCallback — polyfill over setTimeout.
    // No real "idle" detection; each callback gets a nominal 50ms budget so
    // deadline.timeRemaining() shrinks as the callback runs, and didTimeout
    // flips true only if the caller-provided `timeout` deadline has passed.
    if (typeof globalThis.requestIdleCallback === 'undefined') {
        globalThis.requestIdleCallback = function(cb, options) {
            var timeout = (options && typeof options.timeout === 'number')
                ? options.timeout : 0;
            var scheduled = globalThis.__brokit_now();
            return setTimeout(function() {
                var start = globalThis.__brokit_now();
                var didTimeout = timeout > 0 && (start - scheduled) >= timeout;
                cb({
                    didTimeout: didTimeout,
                    timeRemaining: function() {
                        var remaining = 50 - (globalThis.__brokit_now() - start);
                        return remaining > 0 ? remaining : 0;
                    }
                });
            }, 1);
        };
        globalThis.cancelIdleCallback = function(id) { clearTimeout(id); };
    }
})();
