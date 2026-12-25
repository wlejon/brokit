// events.on (an emitter's events as an async iterator), addAbortListener and
// EventEmitterAsyncResource.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var EventEmitter = node('events');

    function listen(emitter, name, fn) {
        if (typeof emitter.on === 'function') emitter.on(name, fn);
        else emitter.addEventListener(name, fn);
    }
    function unlisten(emitter, name, fn) {
        if (typeof emitter.removeListener === 'function') emitter.removeListener(name, fn);
        else emitter.removeEventListener(name, fn);
    }

    EventEmitter.on = function(emitter, name, options) {
        options = options || {};
        var signal = options.signal, closers = options.close || [];
        if (signal && signal.aborted) throw node.abortError(signal);
        var high = options.highWaterMark || options.highWatermark || Infinity;
        var low = options.lowWaterMark || options.lowWatermark || 1;
        var events = [], waiting = [], failure = null, over = false, paused = false;

        function handler() {
            var args = Array.prototype.slice.call(arguments);
            if (waiting.length) { waiting.shift().resolve({ value: args, done: false }); return; }
            events.push(args);
            if (!paused && events.length > high && typeof emitter.pause === 'function') {
                paused = true;
                emitter.pause();
            }
        }
        function onerror(err) {
            if (waiting.length) waiting.shift().reject(err);
            else failure = err;
            close();
        }
        function onabort() { onerror(node.abortError(signal)); }
        function close() {
            if (over) return;
            over = true;
            unlisten(emitter, name, handler);
            if (name !== 'error' && typeof emitter.on === 'function') unlisten(emitter, 'error', onerror);
            closers.forEach(function(c) { unlisten(emitter, c, close); });
            if (signal) signal.removeEventListener('abort', onabort);
            waiting.splice(0).forEach(function(w) { w.resolve({ value: undefined, done: true }); });
        }

        listen(emitter, name, handler);
        if (name !== 'error' && typeof emitter.on === 'function') listen(emitter, 'error', onerror);
        closers.forEach(function(c) { listen(emitter, c, close); });
        if (signal) signal.addEventListener('abort', onabort);

        var iterator = {
            next: function() {
                if (events.length) {
                    var value = events.shift();
                    if (paused && events.length < low) { paused = false; emitter.resume(); }
                    return Promise.resolve({ value: value, done: false });
                }
                if (failure) {
                    var err = failure;
                    failure = null;
                    return Promise.reject(err);
                }
                if (over) return Promise.resolve({ value: undefined, done: true });
                return new Promise(function(resolve, reject) { waiting.push({ resolve: resolve, reject: reject }); });
            },
            return: function() { events = []; close(); return Promise.resolve({ value: undefined, done: true }); },
            throw: function(err) { onerror(err); return Promise.resolve({ value: undefined, done: true }); }
        };
        iterator[Symbol.asyncIterator] = function() { return this; };
        return iterator;
    };

    EventEmitter.addAbortListener = function(signal, listener) {
        node.needFunction('listener', listener);
        if (signal.aborted) node.tick(listener);
        else signal.addEventListener('abort', listener, { once: true });
        var out = {};
        if (Symbol.dispose) out[Symbol.dispose] = function() { signal.removeEventListener('abort', listener); };
        return out;
    };

    class EventEmitterAsyncResource extends EventEmitter {
        constructor(options) {
            super(options);
            var AsyncResource = node('async_hooks').AsyncResource;
            var name = typeof options === 'string' ? options : options && options.name;
            this.asyncResource = new AsyncResource(name || new.target.name, options);
        }
        emit() {
            var args = Array.prototype.slice.call(arguments);
            return this.asyncResource.runInAsyncScope(EventEmitter.prototype.emit, this, ...args);
        }
        emitDestroy() { this.asyncResource.emitDestroy(); }
        get asyncId() { return this.asyncResource.asyncId(); }
        get triggerAsyncId() { return this.asyncResource.triggerAsyncId(); }
    }
    EventEmitter.EventEmitterAsyncResource = EventEmitterAsyncResource;
})();
