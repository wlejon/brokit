// Node-compat `util`: what nearly every program uses. The rest is loaded when
// it is first read: inspect and format (node_inspect.js), types and
// isDeepStrictEqual (node_compare.js), parseArgs, styleText and debuglog
// (node_util.js).

(function() {
    'use strict';

    var util = {};
    var kPromisifyCustom = Symbol.for('nodejs.util.promisify.custom');

    function badArg(message) {
        var e = new TypeError(message);
        e.code = 'ERR_INVALID_ARG_TYPE';
        return e;
    }

    function copyProperties(from, to) {
        Object.setPrototypeOf(to, Object.getPrototypeOf(from));
        Object.getOwnPropertyNames(from).forEach(function(name) {
            if (name === 'length' || name === 'name' || name === 'prototype' || name === 'arguments' || name === 'caller') return;
            Object.defineProperty(to, name, Object.getOwnPropertyDescriptor(from, name));
        });
        return to;
    }

    function promisify(fn) {
        if (typeof fn !== 'function') throw badArg('The "original" argument must be of type function');
        // Honor a custom promisified implementation if present.
        if (fn[kPromisifyCustom]) {
            var custom = fn[kPromisifyCustom];
            if (typeof custom !== 'function') {
                throw badArg('The "util.promisify.custom" property must be of type function');
            }
            return custom;
        }
        function promisified() {
            var args = Array.prototype.slice.call(arguments);
            var self = this;
            return new Promise(function(resolve, reject) {
                args.push(function(err, result) {
                    if (err) reject(err);
                    else resolve(result);
                });
                fn.apply(self, args);
            });
        }
        copyProperties(fn, promisified);
        Object.defineProperty(promisified, kPromisifyCustom, { value: promisified, configurable: true });
        return promisified;
    }
    promisify.custom = kPromisifyCustom;
    util.promisify = promisify;

    // callbackify(fn): an async fn in (...args, cb) form
    util.callbackify = function(fn) {
        if (typeof fn !== 'function') throw badArg('The "original" argument must be of type function');
        function callbackified() {
            var args = Array.prototype.slice.call(arguments);
            var cb = args.pop();
            if (typeof cb !== 'function') throw badArg('The last argument must be of type function');
            var self = this;
            var result;
            try {
                result = Promise.resolve(fn.apply(self, args));
            } catch (err) {
                result = Promise.reject(err);
            }
            // (What the callback throws is its own, not the promise's.)
            result.then(
                function(value) { queueMicrotask(function() { cb.call(self, null, value); }); },
                function(err) {
                    if (!err) {
                        var e = new Error('Promise was rejected with falsy value');
                        e.code = 'ERR_FALSY_VALUE_REJECTION';
                        e.reason = err;
                        err = e;
                    }
                    queueMicrotask(function() { cb.call(self, err); });
                }
            );
        }
        return copyProperties(fn, callbackified);
    };

    util.inherits = function(ctor, superCtor) {
        if (ctor === undefined || ctor === null) {
            throw badArg('The constructor to "inherits" must not be null or undefined');
        }
        if (superCtor === undefined || superCtor === null) {
            throw badArg('The super constructor to "inherits" must not be null or undefined');
        }
        if (superCtor.prototype === undefined) {
            throw badArg('The super constructor to "inherits" must have a prototype');
        }
        Object.defineProperty(ctor, 'super_', { value: superCtor, writable: true, configurable: true });
        Object.setPrototypeOf(ctor.prototype, superCtor.prototype);
    };

    // deprecate(fn, msg, code): warn once (once per code), then delegate
    var warnedCodes = Object.create(null);
    util.deprecate = function(fn, msg, code) {
        if (globalThis.process && globalThis.process.noDeprecation === true) return fn;
        var warned = false;
        function deprecated() {
            if (!warned) {
                warned = true;
                if (code === undefined || !warnedCodes[code]) {
                    if (code !== undefined) warnedCodes[code] = true;
                    globalThis.process.emitWarning(msg, 'DeprecationWarning', code);
                }
            }
            if (new.target) return Reflect.construct(fn, arguments, new.target);
            return fn.apply(this, arguments);
        }
        Object.setPrototypeOf(deprecated, fn);
        if (fn.prototype) deprecated.prototype = fn.prototype;
        return deprecated;
    };

    util.TextEncoder = globalThis.TextEncoder;
    util.TextDecoder = globalThis.TextDecoder;

    // Register in the module registry (do NOT attach to globalThis)
    globalThis.__brokit_modules = globalThis.__brokit_modules || {};
    globalThis.__brokit_modules['util'] = util;
})();
