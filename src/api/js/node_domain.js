// Node's `domain`: errors of what a piece of the program started, in one
// place. A callback given to a timer or to nextTick inside a domain runs in it
// later, and so do the listeners of an emitter made there. A domain is left
// when its code returns, not when it throws: the one an uncaught error finds
// active is the one it belongs to.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var process = globalThis.process;
    var EventEmitter = node('events');
    var stack = [];

    function setActive() {
        process.domain = module.active = stack.length ? stack[stack.length - 1] : undefined;
    }

    // Tells the domain; whether something heard it.
    function tell(domain, err, thrown, emitter) {
        if (domain.listenerCount('error') === 0) return false;
        if (err !== null && typeof err === 'object') {
            Object.defineProperty(err, 'domain', { value: domain, writable: true, configurable: true, enumerable: false });
            err.domainThrown = thrown;
            if (emitter) err.domainEmitter = emitter;
        }
        // (An error of the handler itself belongs to the domain around it.)
        var at = stack.lastIndexOf(domain);
        if (at >= 0) stack.length = at;
        setActive();
        domain.emit('error', err);
        return true;
    }

    class Domain extends EventEmitter {
        constructor() {
            super();
            this.members = [];
        }
        enter() { stack.push(this); setActive(); }
        exit() {
            var at = stack.lastIndexOf(this);
            if (at < 0) return;
            stack.length = at;
            setActive();
        }
        run(fn) {
            node.needFunction('fn', fn);
            this.enter();
            var out = fn.apply(this, Array.prototype.slice.call(arguments, 1));
            this.exit();
            return out;
        }
        add(emitter) {
            if (emitter.domain === this) return;
            if (emitter.domain) emitter.domain.remove(emitter);
            Object.defineProperty(emitter, 'domain', { value: this, writable: true, configurable: true, enumerable: false });
            this.members.push(emitter);
        }
        remove(emitter) {
            emitter.domain = null;
            var at = this.members.indexOf(emitter);
            if (at >= 0) this.members.splice(at, 1);
        }
        bind(fn) {
            node.needFunction('fn', fn);
            var self = this;
            function bound() {
                self.enter();
                var out = fn.apply(this, arguments);
                self.exit();
                return out;
            }
            Object.defineProperty(bound, 'domain', { value: this, writable: true, configurable: true, enumerable: true });
            return bound;
        }
        // bind, for a callback whose first argument is an error or null.
        intercept(fn) {
            node.needFunction('fn', fn);
            var self = this;
            return this.bind(function(err) {
                if (err instanceof Error) {
                    err.domainBound = fn;
                    if (!tell(self, err, false)) throw err;
                    return undefined;
                }
                return fn.apply(this, Array.prototype.slice.call(arguments, 1));
            });
        }
    }

    // What takes a callback for later keeps the domain it was given in.
    function keeping(target, name) {
        var given = target[name];
        if (typeof given !== 'function') return;
        function later(fn) {
            var args = Array.prototype.slice.call(arguments), domain = stack[stack.length - 1];
            if (domain && typeof fn === 'function') args[0] = domain.bind(fn);
            return given.apply(this, args);
        }
        Object.defineProperty(later, 'name', { value: name, configurable: true });
        try { target[name] = later; } catch (e) { /* the host will not have it replaced */ }
    }
    ['setTimeout', 'setInterval', 'setImmediate'].forEach(function(name) { keeping(globalThis, name); });
    keeping(process, 'nextTick');

    EventEmitter.usingDomains = true;
    EventEmitter.__domains({
        born: function(emitter) {
            var domain = stack[stack.length - 1];
            if (domain && !(emitter instanceof Domain)) domain.add(emitter);
        },
        error: function(emitter, err) { return tell(emitter.domain, err, false, emitter); }
    });

    globalThis.__brokit_modules['__process_events'].first(function(err) {
        var domain = stack[stack.length - 1];
        stack.length = 0;
        setActive();
        return !!domain && tell(domain, err, true);
    });

    var module = { Domain: Domain, create: function() { return new Domain(); }, createDomain: function() { return new Domain(); }, active: undefined };
    setActive();
    globalThis.__brokit_modules['domain'] = module;
})();
