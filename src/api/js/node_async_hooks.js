// Node's `async_hooks`: AsyncLocalStorage and AsyncResource.
//
// A frame is the stores in force: a Map that is never changed, only replaced.
// Native code (async_context.cpp) keeps which one is current and brings it
// back in promise reactions; the functions that take a callback for later are
// wrapped here, once, when this module is first loaded.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var keep = globalThis.__brokit_async_keep, swap = globalThis.__brokit_async_swap, current = globalThis.__brokit_async_frame;

    // Make `frame` current (undefined: none); answers what `restore` takes.
    function enter(frame) {
        if (frame === undefined) return swap(0);
        var was = swap(frame.id);
        if (was < 0) {   // forgotten, but still held here
            frame.id = keep(frame);
            was = swap(frame.id);
        }
        return was;
    }
    function restore(was) { if (swap(was) < 0) swap(0); }

    function runIn(frame, fn, self, args) {
        var was = enter(frame);
        try {
            return fn.apply(self, args);
        } finally {
            restore(was);
        }
    }

    // fn, to be called later in the frame current now.
    function bind(fn) {
        var frame = current();
        if (frame === undefined || typeof fn !== 'function') return fn;
        return function() { return runIn(frame, fn, this, arguments); };
    }
    globalThis.__brokit_async_bind = bind;

    function wrap(target, name) {
        var native = target && target[name];
        if (typeof native !== 'function' || native.__asyncBound) return;
        function bound(fn) {
            var args = Array.prototype.slice.call(arguments);
            args[0] = bind(fn);
            return native.apply(this, args);
        }
        Object.defineProperty(bound, '__asyncBound', { value: true });
        Object.defineProperty(bound, 'name', { value: name, configurable: true });
        try { target[name] = bound; } catch (e) { /* the host will not have it replaced */ }
    }
    ['setTimeout', 'setInterval', 'setImmediate', 'queueMicrotask', 'requestIdleCallback', 'requestAnimationFrame']
        .forEach(function(name) { wrap(globalThis, name); });
    wrap(globalThis.process, 'nextTick');

    // ── AsyncLocalStorage ────────────────────────────────────────────────────

    class AsyncLocalStorage {
        #default; #name;
        constructor(options) {
            this.#default = options ? options.defaultValue : undefined;
            this.#name = options && options.name !== undefined ? String(options.name) : '';
        }
        get name() { return this.#name; }
        static bind(fn) {
            node.needFunction('fn', fn);
            return AsyncResource.bind(fn);
        }
        static snapshot() {
            var frame = current();
            return function(fn) {
                return runIn(frame, fn, this, Array.prototype.slice.call(arguments, 1));
            };
        }
        #with(store) {
            var frame = current(), stores = new Map(frame ? frame.stores : undefined);
            stores.set(this, store);
            var made = { stores: stores, id: 0 };
            made.id = keep(made);
            return made;
        }
        #without() {
            var frame = current();
            if (!frame || !frame.stores.has(this)) return frame;
            var stores = new Map(frame.stores);
            stores.delete(this);
            if (stores.size === 0) return undefined;
            var made = { stores: stores, id: 0 };
            made.id = keep(made);
            return made;
        }
        run(store, fn) {
            node.needFunction('callback', fn);
            var args = Array.prototype.slice.call(arguments, 2);
            if (Object.is(this.getStore(), store)) return fn.apply(null, args);
            return runIn(this.#with(store), fn, null, args);
        }
        exit(fn) {
            node.needFunction('callback', fn);
            return runIn(this.#without(), fn, null, Array.prototype.slice.call(arguments, 1));
        }
        enterWith(store) { enter(this.#with(store)); }
        disable() { enter(this.#without()); }
        getStore() {
            var frame = current();
            return frame && frame.stores.has(this) ? frame.stores.get(this) : this.#default;
        }
    }

    // ── AsyncResource ────────────────────────────────────────────────────────

    var ids = 1, executing = 1, triggered = 0, resourceNow = {};

    class AsyncResource {
        #frame; #id; #trigger; #type;
        constructor(type, options) {
            if (typeof type !== 'string') throw node.badArg('type', 'of type string', type);
            this.#type = type;
            this.#frame = current();
            this.#id = ++ids;
            this.#trigger = typeof options === 'number' ? options
                : options && options.triggerAsyncId !== undefined ? options.triggerAsyncId : executing;
        }
        runInAsyncScope(fn, self) {
            var args = Array.prototype.slice.call(arguments, 2);
            var was = [executing, triggered, resourceNow];
            executing = this.#id;
            triggered = this.#trigger;
            resourceNow = this;
            try {
                return runIn(this.#frame, fn, self, args);
            } finally {
                executing = was[0];
                triggered = was[1];
                resourceNow = was[2];
            }
        }
        bind(fn, self) {
            node.needFunction('fn', fn);
            var resource = this;
            var fixed = arguments.length > 1;
            var bound = function() {
                return resource.runInAsyncScope.apply(resource, [fn, fixed ? self : this].concat(Array.prototype.slice.call(arguments)));
            };
            Object.defineProperty(bound, 'length', { value: fn.length, configurable: true });
            return bound;
        }
        static bind(fn, type, self) {
            node.needFunction('fn', fn);
            var resource = new AsyncResource(type || fn.name || 'bound-anonymous-fn');
            return arguments.length > 2 ? resource.bind(fn, self) : resource.bind(fn);
        }
        emitDestroy() { return this; }
        asyncId() { return this.#id; }
        triggerAsyncId() { return this.#trigger; }
        get type() { return this.#type; }
    }

    globalThis.__brokit_modules['async_hooks'] = {
        AsyncLocalStorage: AsyncLocalStorage,
        AsyncResource: AsyncResource,
        executionAsyncId: function() { return executing; },
        triggerAsyncId: function() { return triggered; },
        executionAsyncResource: function() { return resourceNow; },
        // The runtime reports no async operations, so no hook is ever called.
        createHook: function() {
            return { enable: function() { return this; }, disable: function() { return this; } };
        },
        asyncWrapProviders: Object.freeze({ NONE: 0 })
    };
})();
