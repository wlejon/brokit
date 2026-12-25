// Node-compat `events` module: EventEmitter, which is the module itself.
// Classic script (no import/export): attaches via globalThis, matching the
// other brokit JS-layer modules. `on` (the async iterator) and
// EventEmitterAsyncResource are in node_events.js, loaded when used.

(function() {
    'use strict';

    var kErrorMonitor = Symbol('events.errorMonitor');
    var kRejection = Symbol.for('nodejs.rejection');
    var kCapture = Symbol('kCapture');

    // What node_domain.js gives, once a program uses domains.
    var domains = null;

    function EventEmitter(options) {
        if (domains) domains.born(this);
        if (this._events === undefined || this._events === Object.getPrototypeOf(this)._events) {
            this._events = Object.create(null);
            this._eventsCount = 0;
        }
        this._maxListeners = this._maxListeners || undefined;
        if (options && options.captureRejections !== undefined) {
            if (typeof options.captureRejections !== 'boolean') {
                throw badArg('The "options.captureRejections" property must be of type boolean.');
            }
            this[kCapture] = options.captureRejections;
        } else if (EventEmitter.captureRejections) {
            this[kCapture] = true;
        }
    }

    EventEmitter.prototype._events = undefined;
    EventEmitter.prototype._eventsCount = 0;
    EventEmitter.prototype._maxListeners = undefined;

    function badArg(message) {
        var e = new TypeError(message);
        e.code = 'ERR_INVALID_ARG_TYPE';
        return e;
    }

    function checkListener(listener) {
        if (typeof listener !== 'function') {
            throw badArg('The "listener" argument must be of type function. Received ' +
                (listener === null ? 'null' : typeof listener));
        }
    }

    function checkMax(n) {
        if (typeof n !== 'number' || !(n >= 0)) {
            var e = new RangeError('The value of "n" is out of range. It must be a non-negative number. Received ' + String(n));
            e.code = 'ERR_OUT_OF_RANGE';
            throw e;
        }
    }

    var defaultMax = 10;
    Object.defineProperty(EventEmitter, 'defaultMaxListeners', {
        enumerable: true, configurable: true,
        get: function() { return defaultMax; },
        set: function(n) { checkMax(n); defaultMax = n; }
    });

    EventEmitter.prototype.setMaxListeners = function(n) {
        checkMax(n);
        this._maxListeners = n;
        return this;
    };

    EventEmitter.prototype.getMaxListeners = function() {
        return this._maxListeners === undefined ? defaultMax : this._maxListeners;
    };

    function warnOfMany(emitter, type, count) {
        var process = globalThis.process;
        if (!process || typeof process.emitWarning !== 'function') return;
        var name = emitter.constructor && emitter.constructor.name || 'EventEmitter';
        var w = new Error('Possible EventEmitter memory leak detected. ' + count + ' ' + String(type) +
            ' listeners added to [' + name + ']. Use emitter.setMaxListeners() to increase limit');
        w.name = 'MaxListenersExceededWarning';
        w.emitter = emitter;
        w.type = type;
        w.count = count;
        process.emitWarning(w);
    }

    function _addListener(emitter, type, listener, prepend) {
        checkListener(listener);
        if (!emitter._events) {
            emitter._events = Object.create(null);
            emitter._eventsCount = 0;
        }
        if (emitter._events.newListener) {
            emitter.emit('newListener', type, listener.listener ? listener.listener : listener);
        }
        var existing = emitter._events[type];
        if (existing === undefined) {
            emitter._events[type] = [listener];
            emitter._eventsCount++;
        } else {
            if (prepend) existing.unshift(listener);
            else existing.push(listener);
            var most = emitter._maxListeners === undefined ? defaultMax : emitter._maxListeners;
            if (most > 0 && existing.length > most && !existing.warned) {
                existing.warned = true;
                warnOfMany(emitter, type, existing.length);
            }
        }
        return emitter;
    }

    EventEmitter.prototype.addListener = function(type, listener) {
        return _addListener(this, type, listener, false);
    };
    EventEmitter.prototype.on = EventEmitter.prototype.addListener;

    EventEmitter.prototype.prependListener = function(type, listener) {
        return _addListener(this, type, listener, true);
    };

    function _onceWrap(emitter, type, listener) {
        checkListener(listener);
        var fired = false;
        function wrapped() {
            if (fired) return undefined;
            fired = true;
            emitter.removeListener(type, wrapped);
            return listener.apply(emitter, arguments);
        }
        wrapped.listener = listener;
        return wrapped;
    }

    EventEmitter.prototype.once = function(type, listener) {
        this.on(type, _onceWrap(this, type, listener));
        return this;
    };

    EventEmitter.prototype.prependOnceListener = function(type, listener) {
        this.prependListener(type, _onceWrap(this, type, listener));
        return this;
    };

    EventEmitter.prototype.removeListener = function(type, listener) {
        checkListener(listener);
        var list = this._events && this._events[type];
        if (!list) return this;

        var position = -1;
        for (var i = list.length - 1; i >= 0; i--) {
            if (list[i] === listener || list[i].listener === listener) {
                position = i;
                break;
            }
        }
        if (position < 0) return this;

        var removed = list[position];
        if (list.length === 1) {
            delete this._events[type];
            this._eventsCount--;
        } else {
            list.splice(position, 1);
        }

        if (this._events.removeListener) {
            this.emit('removeListener', type, removed.listener ? removed.listener : removed);
        }
        return this;
    };
    EventEmitter.prototype.off = EventEmitter.prototype.removeListener;

    EventEmitter.prototype.removeAllListeners = function(type) {
        if (!this._events) return this;

        if (arguments.length === 0 || type === undefined) {
            if (this._events.removeListener) {
                var names = this.eventNames();
                for (var n = 0; n < names.length; n++) {
                    if (names[n] !== 'removeListener') this.removeAllListeners(names[n]);
                }
            }
            this._events = Object.create(null);
            this._eventsCount = 0;
            return this;
        }

        var list = this._events[type];
        if (list) {
            delete this._events[type];
            this._eventsCount--;

            if (this._events.removeListener) {
                // Emit removeListener for each, in reverse-add order, using a
                // snapshot since the array is already detached.
                for (var i = list.length - 1; i >= 0; i--) {
                    this.emit('removeListener', type, list[i].listener ? list[i].listener : list[i]);
                }
            }
        }
        return this;
    };

    // A listener's promise that failed is an 'error' of the emitter.
    function onRejected(emitter, err, type, args) {
        queueMicrotask(function() {
            if (typeof emitter[kRejection] === 'function') {
                emitter[kRejection].apply(emitter, [err, type].concat(args));
                return;
            }
            var capturing = emitter[kCapture];
            emitter[kCapture] = false;   // (or one that fails in 'error' goes round for ever)
            try {
                emitter.emit('error', err);
            } finally {
                emitter[kCapture] = capturing;
            }
        });
    }

    function unhandled(er) {
        if (er instanceof Error) return er;
        var M = globalThis.__brokit_modules;
        var text = er === undefined ? 'undefined' : String(er);
        try { text = M.util.inspect(er); } catch (e) { /* its own text will do */ }
        var wrapped = new Error('Unhandled error. (' + text + ')');
        wrapped.context = er;
        wrapped.code = 'ERR_UNHANDLED_ERROR';
        return wrapped;
    }

    EventEmitter.prototype.emit = function(type) {
        var events = this._events, list = events && events[type];
        var args = [];
        for (var a = 1; a < arguments.length; a++) args.push(arguments[a]);

        if (type === 'error') {
            if (events && events[kErrorMonitor]) this.emit.apply(this, [kErrorMonitor].concat(args));
            if (!list || !list.length) {
                if (domains && this.domain && domains.error(this, args[0])) return false;
                throw unhandled(args[0]);
            }
        }
        if (!list || !list.length) return false;

        // Snapshot so listeners added/removed during emit don't disturb this
        // iteration (Node semantics).
        var handlers = list.length === 1 ? [list[0]] : list.slice();
        // (Left only when they return: node_domain.js says why.)
        var domain = domains ? this.domain : null;
        if (domain) domain.enter();
        for (var i = 0; i < handlers.length; i++) {
            var result = handlers[i].apply(this, args);
            if (this[kCapture] && result && typeof result.then === 'function') {
                watchResult(this, result, type, args);
            }
        }
        if (domain) domain.exit();
        return true;
    };

    function watchResult(emitter, result, type, args) {
        result.then(undefined, function(err) { onRejected(emitter, err, type, args); });
    }

    EventEmitter.prototype.listeners = function(type) {
        if (!this._events || !this._events[type]) return [];
        return this._events[type].map(function(l) { return l.listener ? l.listener : l; });
    };

    EventEmitter.prototype.rawListeners = function(type) {
        if (!this._events || !this._events[type]) return [];
        return this._events[type].slice();
    };

    EventEmitter.prototype.listenerCount = function(type, listener) {
        var list = this._events && this._events[type];
        if (!list) return 0;
        if (!listener) return list.length;
        return list.filter(function(l) { return l === listener || l.listener === listener; }).length;
    };

    EventEmitter.prototype.eventNames = function() {
        if (!this._events) return [];
        return Object.keys(this._events).concat(Object.getOwnPropertySymbols(this._events));
    };

    // ── What the module has beside the class ─────────────────────────────────

    function abortError(signal) {
        var e = new Error('The operation was aborted');
        e.name = 'AbortError';
        e.code = 'ABORT_ERR';
        if (signal.reason !== undefined) e.cause = signal.reason;
        return e;
    }

    function once(emitter, name, options) {
        var signal = options && options.signal;
        return new Promise(function(resolve, reject) {
            if (signal && signal.aborted) { reject(abortError(signal)); return; }
            var target = typeof emitter.on !== 'function' && typeof emitter.addEventListener === 'function';
            function cleanup() {
                if (target) {
                    emitter.removeEventListener(name, ok);
                } else {
                    emitter.removeListener(name, ok);
                    if (name !== 'error') emitter.removeListener('error', failed);
                }
                if (signal) signal.removeEventListener('abort', aborted);
            }
            function ok() {
                cleanup();
                resolve(Array.prototype.slice.call(arguments));
            }
            function failed(err) { cleanup(); reject(err); }
            function aborted() { cleanup(); reject(abortError(signal)); }
            if (target) {
                emitter.addEventListener(name, ok);
            } else {
                emitter.on(name, ok);
                if (name !== 'error') emitter.on('error', failed);
            }
            if (signal) signal.addEventListener('abort', aborted);
        });
    }

    globalThis.EventEmitter = EventEmitter;

    globalThis.__brokit_modules = globalThis.__brokit_modules || {};
    EventEmitter.EventEmitter = EventEmitter;
    EventEmitter.default = EventEmitter;
    EventEmitter.once = once;
    EventEmitter.errorMonitor = kErrorMonitor;
    EventEmitter.captureRejectionSymbol = kRejection;
    EventEmitter.captureRejections = false;
    EventEmitter.usingDomains = false;
    Object.defineProperty(EventEmitter, '__domains', { value: function(d) { domains = d; } });
    EventEmitter.init = function(options) { EventEmitter.call(this, options); };
    EventEmitter.listenerCount = function(emitter, type) {
        return typeof emitter.listenerCount === 'function' ? emitter.listenerCount(type)
            : EventEmitter.prototype.listenerCount.call(emitter, type);
    };
    EventEmitter.getEventListeners = function(emitter, type) {
        return typeof emitter.listeners === 'function' ? emitter.listeners(type) : [];
    };
    EventEmitter.getMaxListeners = function(emitter) {
        return typeof emitter.getMaxListeners === 'function' ? emitter.getMaxListeners() : defaultMax;
    };
    EventEmitter.setMaxListeners = function(n) {
        checkMax(n);
        if (arguments.length < 2) { defaultMax = n; return; }
        for (var i = 1; i < arguments.length; i++) {
            if (arguments[i] && typeof arguments[i].setMaxListeners === 'function') arguments[i].setMaxListeners(n);
        }
    };
    globalThis.__brokit_modules['events'] = EventEmitter;
})();
