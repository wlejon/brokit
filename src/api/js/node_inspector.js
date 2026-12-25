// Node's `inspector` and `trace_events`, as they are where there is neither:
// nothing to connect a debugger to, and no trace log. A Session answers the
// few questions the runtime can.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var M = globalThis.__brokit_modules;
    var EventEmitter = node('events');

    function unavailable(what) {
        return node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', what + ' is unavailable: this runtime has no inspector');
    }

    // A value as the protocol has it.
    function remote(value, whole) {
        var type = value === null ? 'object' : typeof value, out = { type: type };
        if (value === undefined) return out;
        if (type === 'number' && (!isFinite(value) || Object.is(value, -0))) {
            out.unserializableValue = out.description = Object.is(value, -0) ? '-0' : String(value);
        } else if (type === 'bigint') {
            out.unserializableValue = out.description = value + 'n';
        } else if (value === null) {
            out.subtype = 'null';
            out.value = null;
        } else if (type === 'object' || type === 'function') {
            out.className = value.constructor && value.constructor.name || 'Object';
            if (Array.isArray(value)) out.subtype = 'array';
            else if (value instanceof Error) out.subtype = 'error';
            out.description = value instanceof Error ? String(value.stack) : type === 'function' ? String(value) : out.className;
            if (whole) out.value = JSON.parse(JSON.stringify(value));
        } else {
            out.value = type === 'symbol' ? undefined : value;
            if (type !== 'string') out.description = String(value);
        }
        return out;
    }

    var commands = {
        'Schema.getDomains': function() {
            return { domains: ['Runtime', 'Schema'].map(function(name) { return { name: name, version: '1.3' }; }) };
        },
        'Runtime.enable': function() { return {}; },
        'Runtime.disable': function() { return {}; },
        'Runtime.getHeapUsage': function() {
            var u = globalThis.process.memoryUsage();
            return { usedSize: u.heapUsed, totalSize: u.heapTotal };
        },
        'Runtime.evaluate': function(params) {
            if (!params || typeof params.expression !== 'string') {
                throw node.error(Error, 'ERR_INSPECTOR_COMMAND', 'Inspector error -32602: Invalid parameters');
            }
            try {
                return { result: remote(globalThis.eval(params.expression), params.returnByValue) };
            } catch (err) {
                return {
                    result: remote(err),
                    exceptionDetails: { exceptionId: 1, text: 'Uncaught', lineNumber: 0, columnNumber: 0, exception: remote(err) }
                };
            }
        }
    };

    class Session extends EventEmitter {
        #connected = false;
        connect() {
            if (this.#connected) throw node.error(Error, 'ERR_INSPECTOR_ALREADY_CONNECTED', 'The inspector session is already connected');
            this.#connected = true;
        }
        connectToMainThread() {
            if (node('worker_threads').isMainThread) {
                throw node.error(Error, 'ERR_INSPECTOR_NOT_WORKER', 'Current thread is not a worker');
            }
            throw unavailable('connectToMainThread()');
        }
        disconnect() { this.#connected = false; }
        post(method, params, cb) {
            if (typeof method !== 'string') throw node.badArg('method', 'of type string', method);
            if (typeof params === 'function') { cb = params; params = undefined; }
            if (params !== undefined && params !== null && typeof params !== 'object') throw node.badArg('params', 'of type object', params);
            if (cb !== undefined) node.needFunction('callback', cb);
            if (!this.#connected) throw node.error(Error, 'ERR_INSPECTOR_NOT_CONNECTED', 'Session is not connected');
            var err = null, out;
            try {
                if (!Object.prototype.hasOwnProperty.call(commands, method)) {
                    throw node.error(Error, 'ERR_INSPECTOR_COMMAND', "Inspector error -32601: '" + method + "' wasn't found");
                }
                out = commands[method](params);
            } catch (e) {
                err = e;
            }
            if (cb) node.tick(cb, err, out);
        }
    }

    class PromisesSession extends Session {
        post(method, params) {
            var self = this;
            return new Promise(function(resolve, reject) {
                Session.prototype.post.call(self, method, params, function(err, out) { if (err) reject(err); else resolve(out); });
            });
        }
    }

    var inspector = {
        Session: Session,
        open: function() { throw unavailable('inspector.open()'); },
        close: function() {},
        url: function() { return undefined; },
        waitForDebugger: function() { throw node.error(Error, 'ERR_INSPECTOR_NOT_ACTIVE', 'Inspector is not active'); },
        console: globalThis.console
    };
    M['inspector'] = inspector;
    M['inspector/promises'] = Object.assign({}, inspector, { Session: PromisesSession });

    // ── trace_events ─────────────────────────────────────────────────────────

    class Tracing {
        #categories;
        constructor(categories) { this.#categories = categories; }
        get enabled() { return false; }
        get categories() { return this.#categories.join(','); }
        enable() { throw node.error(Error, 'ERR_TRACE_EVENTS_UNAVAILABLE', 'Trace events are unavailable'); }
        disable() {}
    }
    M['trace_events'] = {
        createTracing: function(options) {
            if (options === null || typeof options !== 'object') throw node.badArg('options', 'of type object', options);
            var list = options.categories;
            if (!Array.isArray(list)) throw node.badArg('options.categories', 'an instance of string[]', list);
            if (list.length === 0) throw node.error(TypeError, 'ERR_TRACE_EVENTS_CATEGORY_REQUIRED', 'At least one category is required');
            return new Tracing(list.map(String));
        },
        getEnabledCategories: function() { return undefined; }
    };
})();
