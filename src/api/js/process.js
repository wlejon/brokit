(function() {
    var process = globalThis.process;
    if (!process) return;

    // process.nextTick(fn, ...args) — schedule via the microtask queue
    process.nextTick = function(fn) {
        if (typeof fn !== 'function') {
            var err = new TypeError('The "callback" argument must be of type function. Received ' + (fn === null ? 'null' : typeof fn));
            err.code = 'ERR_INVALID_ARG_TYPE';
            throw err;
        }
        var args = Array.prototype.slice.call(arguments, 1);
        queueMicrotask(function() {
            try {
                fn.apply(null, args);
            } catch (e) {
                if (typeof globalThis.reportError !== 'function') throw e;
                globalThis.reportError(e);
            }
        });
    };

    // process.hrtime([prev]) — [seconds, nanoseconds], relative to performance.now()
    function hrtime(prev) {
        var ms = performance.now();
        var sec = Math.floor(ms / 1000);
        var nsec = Math.round((ms - sec * 1000) * 1e6);
        if (prev && prev.length === 2) {
            sec -= prev[0];
            nsec -= prev[1];
            if (nsec < 0) {
                sec -= 1;
                nsec += 1e9;
            }
        }
        return [sec, nsec];
    }
    hrtime.bigint = function() {
        return BigInt(Math.round(performance.now() * 1e6));
    };
    process.hrtime = hrtime;

    // (stdin, stdout, stderr, emitWarning, memoryUsage and the rest are in
    // node_process.js, loaded when one of them is first read.)

    // process.exit(code): 'exit' is told first, once, and may change the code
    // through process.exitCode.
    var endProcess = process.exit;
    var exiting = false;
    process.exitCode = undefined;
    process.exit = function(code) {
        if (code !== undefined) process.exitCode = code;
        if (!exiting) {
            exiting = true;
            process.emit('exit', Number(process.exitCode) || 0);
        }
        endProcess(Number(process.exitCode) || 0);
    };
    process.reallyExit = endProcess;

    // For a host whose program has nothing left to do: 'beforeExit' (whose
    // listeners may start something: the host looks again), then with `last`
    // 'exit'. Answers the process's exit code.
    globalThis.__brokit_process_end = function(last) {
        if (!last) {
            process.emit('beforeExit', Number(process.exitCode) || 0);
        } else if (!exiting) {
            exiting = true;
            process.emit('exit', Number(process.exitCode) || 0);
        }
        return Number(process.exitCode) || 0;
    };

    // Event emitter semantics for process
    var _events = Object.create(null);
    var _maxListeners = 10;
    process._events = _events;

    function keyOf(event) { return typeof event === 'symbol' ? event : String(event); }

    // Signals, uncaught errors and rejected promises come from outside the
    // program, and are only looked for while something listens for them
    // (node_process_events.js).
    var outside = /^(?:SIG[A-Z0-9]+|uncaughtException(?:Monitor)?|unhandledRejection|rejectionHandled)$/;
    var system = null;
    function listening(key, on) {
        if (typeof key !== 'string' || !outside.test(key)) return;
        if (!system && on) system = (globalThis.__brokit_modules || {}).__process_events || null;
        if (system) system(key, on);
    }

    process.addListener = function(event, listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('The "listener" argument must be of type Function');
        }
        var key = keyOf(event);
        if (!_events[key]) {
            listening(key, true);
            _events[key] = [];
        }
        _events[key].push(listener);
        return process;
    };
    process.on = process.addListener;

    process.prependListener = function(event, listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('The "listener" argument must be of type Function');
        }
        var key = keyOf(event);
        if (!_events[key]) {
            listening(key, true);
            _events[key] = [];
        }
        _events[key].unshift(listener);
        return process;
    };

    process.once = function(event, listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('The "listener" argument must be of type Function');
        }
        var g = function() {
            process.removeListener(event, g);
            listener.apply(process, arguments);
        };
        g.listener = listener;
        return process.addListener(event, g);
    };

    process.prependOnceListener = function(event, listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('The "listener" argument must be of type Function');
        }
        var g = function() {
            process.removeListener(event, g);
            listener.apply(process, arguments);
        };
        g.listener = listener;
        return process.prependListener(event, g);
    };

    process.removeListener = function(event, listener) {
        if (typeof listener !== 'function') {
            throw new TypeError('The "listener" argument must be of type Function');
        }
        var key = keyOf(event);
        var list = _events[key];
        if (!list) return process;
        for (var i = list.length - 1; i >= 0; i--) {
            if (list[i] === listener || list[i].listener === listener) {
                list.splice(i, 1);
                break;
            }
        }
        if (list.length === 0) {
            delete _events[key];
            listening(key, false);
        }
        return process;
    };
    process.off = process.removeListener;

    process.removeAllListeners = function(event) {
        if (event === undefined) {
            var names = Object.keys(_events);
            _events = Object.create(null);
            process._events = _events;
            names.forEach(function(key) { listening(key, false); });
        } else {
            var key = keyOf(event);
            var had = _events[key];
            delete _events[key];
            if (had) listening(key, false);
        }
        return process;
    };

    process.emit = function(event) {
        var key = keyOf(event);
        var list = _events[key];
        var args = Array.prototype.slice.call(arguments, 1);
        if (!list || list.length === 0) {
            if (key === 'error') {
                var err = args[0];
                if (err instanceof Error) throw err;
                throw new Error(err !== undefined ? String(err) : 'Unhandled error.');
            }
            return false;
        }
        var copy = list.slice();
        for (var i = 0; i < copy.length; i++) {
            copy[i].apply(process, args);
        }
        return true;
    };

    process.listeners = function(event) {
        var list = _events[keyOf(event)];
        if (!list) return [];
        return list.map(function(fn) { return fn.listener || fn; });
    };

    process.rawListeners = function(event) {
        var list = _events[keyOf(event)];
        if (!list) return [];
        return list.slice();
    };

    process.listenerCount = function(event) {
        var list = _events[keyOf(event)];
        return list ? list.length : 0;
    };

    process.eventNames = function() {
        return Object.keys(_events).concat(Object.getOwnPropertySymbols(_events));
    };

    process.setMaxListeners = function(n) {
        _maxListeners = n;
        return process;
    };

    // A reload's new page does not inherit the old one's listeners: one left
    // here would be the old page's code, run by the new page's emit.
    // process.env and the rest of process stay, as the process does.
    globalThis.__brokit_process_reset = function() {
        _events = Object.create(null);
        process._events = _events;
        if (system) system.reset();
    };

    process.getMaxListeners = function() {
        return _maxListeners;
    };
})();
