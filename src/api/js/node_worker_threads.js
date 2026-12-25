// Node's `worker_threads`, over the host's own Worker (the web's), where it
// has one; without it `new Worker` throws. A Worker made here runs a small
// script that waits for its first message, which brings workerData and says
// what to run (`run` below, in the new thread). Every message is wrapped, so
// that the thread's own ('online', 'error', 'exit') are told from the
// program's.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var EventEmitter = node('events');
    var path = node('path');
    var Buffer = globalThis.Buffer;
    var SHARE_ENV = Symbol.for('nodejs.worker_threads.SHARE_ENV');

    var started = globalThis.__brokit_worker;       // the first message, in a thread made here
    var inWorker = !!started || (typeof globalThis.importScripts === 'function' && typeof globalThis.document === 'undefined');
    var environment = new Map(started ? started.environment : []);
    var lastId = started ? started.threadId * 1000 : 0;

    // ── MessagePort, as Node has it: also an emitter ─────────────────────────

    var wrappers = new WeakMap();    // listener -> what was added for it

    function extendPort(proto) {
        if (!proto || proto.on) return;
        function define(name, value) { Object.defineProperty(proto, name, { value: value, writable: true, configurable: true }); }
        function add(once) {
            return function(type, listener) {
                node.needFunction('listener', listener);
                var port = this;
                function wrapped(event) {
                    if (once) port.off(type, listener);
                    listener.call(port, type === 'message' || type === 'messageerror' ? event.data : event);
                }
                var list = wrappers.get(listener) || [];
                list.push({ port: port, type: type, wrapped: wrapped });
                wrappers.set(listener, list);
                port.addEventListener(type, wrapped);
                if (type === 'message') port.start();
                return port;
            };
        }
        define('on', add(false));
        define('addListener', proto.on);
        define('once', add(true));
        define('off', function(type, listener) {
            var port = this, list = wrappers.get(listener) || [];
            for (var i = 0; i < list.length; i++) {
                if (list[i].port !== port || list[i].type !== type) continue;
                port.removeEventListener(type, list[i].wrapped);
                list.splice(i, 1);
                break;
            }
            return port;
        });
        define('removeListener', proto.off);
        define('ref', function() {});
        define('unref', function() {});
    }
    extendPort(globalThis.MessagePort && globalThis.MessagePort.prototype);

    // The next message nobody has been given, at once.
    function receiveMessageOnPort(port) {
        if (!port || !Array.isArray(port._queue)) {
            if (port && typeof port.postMessage === 'function') {
                throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'receiveMessageOnPort() is not supported for this host\'s ports');
            }
            throw node.badArg('port', 'a MessagePort instance', port);
        }
        var next = port._queue.shift();
        return next ? { message: next.data } : undefined;
    }

    // ── In a worker: parentPort ──────────────────────────────────────────────

    function Parent() {
        EventEmitter.call(this);
        this.onmessage = null;
        this._refed = true;
    }
    node.inherits(Parent, EventEmitter);
    Parent.prototype.postMessage = function(value, transfer) {
        globalThis.postMessage(started ? { k: 'message', v: value } : value, transferOf(transfer));
    };
    Parent.prototype.start = function() {};
    Parent.prototype.close = function() { this.removeAllListeners('message'); this.onmessage = null; this._refed = false; };
    Parent.prototype.ref = function() { this._refed = true; };
    Parent.prototype.unref = function() { this._refed = false; };
    Parent.prototype.addEventListener = function(type, listener) {
        var self = this;
        function wrapped(value) { listener.call(self, { type: type, data: value, target: self }); }
        wrapped.listener = listener;
        this.on(type, wrapped);
    };
    Parent.prototype.removeEventListener = function(type, listener) { this.removeListener(type, listener); };
    Parent.prototype._waits = function() { return this._refed && (this.listenerCount('message') > 0 || !!this.onmessage); };

    function transferOf(transfer) { return transfer && !Array.isArray(transfer) ? transfer.transfer || [] : transfer || []; }

    var parentPort = null;
    if (inWorker) {
        parentPort = new Parent();
        globalThis.addEventListener('message', function(event) {
            var value = event.data;
            if (started) {
                if (!value || value.k !== 'message') return;
                value = value.v;
            }
            if (typeof parentPort.onmessage === 'function') parentPort.onmessage({ type: 'message', data: value, target: parentPort });
            parentPort.emit('message', value);
        });
    }

    // ── In a worker made here: running the program ───────────────────────────

    // `serialized` errors: what of one can be sent.
    function describe(err) {
        if (!(err instanceof Error)) return { thrown: true, value: err };
        return { name: err.name, message: err.message, stack: err.stack, code: err.code };
    }
    function restore(e) {
        if (e.thrown) return e.value;
        var Ctor = typeof globalThis[e.name] === 'function' && globalThis[e.name].prototype instanceof Error ? globalThis[e.name] : Error;
        var err = new Ctor(e.message);
        if (err.name !== e.name) err.name = e.name;
        if (e.stack) err.stack = e.stack;
        if (e.code !== undefined) err.code = e.code;
        return err;
    }

    function run(first) {
        var process = globalThis.process, told = false;
        function leave(code) {
            if (told) return;
            told = true;
            globalThis.postMessage({ k: 'exit', code: code });
        }
        function fail(err) {
            var sent = describe(err);
            try { globalThis.postMessage({ k: 'error', error: sent }); }
            catch (e) { globalThis.postMessage({ k: 'error', error: { name: 'Error', message: String(err) } }); }
            process.exitCode = 1;
            process.exit(1);
        }
        process.on('exit', leave);
        if (first.argv) process.argv = process.argv.slice(0, 1).concat(first.file || '[worker eval]', first.argv.map(String));
        if (first.env) {
            Object.keys(process.env).forEach(function(key) { if (!(key in first.env)) delete process.env[key]; });
            Object.keys(first.env).forEach(function(key) { process.env[key] = first.env[key]; });
        }
        globalThis.postMessage({ k: 'online' });

        // It ends when it has nothing left to wait for, as a program does:
        // looked at from a timer, which finds whether there is another.
        var pending = ['fetch', 'ws', 'fs_watch', 'net', 'cp', 'fs_async'].map(function(name) { return '__brokit_' + name + '_has_pending'; });
        function busy() {
            if (parentPort._waits()) return true;
            if (pending.some(function(name) { return typeof globalThis[name] === 'function' && globalThis[name](); })) return true;
            var next = globalThis.__brokit_next_timer;
            return typeof next !== 'function' || next(Date.now()) >= 0;
        }
        function watch() {
            setTimeout(function() {
                if (busy()) { watch(); return; }
                process.emit('beforeExit', process.exitCode || 0);
                if (busy()) { watch(); return; }
                process.exit();
            }, 20);
        }

        try {
            if (first.code !== undefined) {
                var dir = process.cwd();
                var require = node('module').createRequire(path.join(dir, '[worker eval]'));
                var module = { exports: {} };
                new Function('require', 'module', 'exports', '__filename', '__dirname', first.code)(require, module, module.exports, '[worker eval]', dir);
            } else {
                globalThis.__brokit_require_in(path.dirname(first.file), first.file);
            }
        } catch (err) {
            fail(err);
            return;
        }
        watch();
    }

    // ── Worker ───────────────────────────────────────────────────────────────

    var bootstrap = '(function() { function first(event) {' +
        ' if (!event.data || event.data.k !== "start") return;' +
        ' globalThis.removeEventListener("message", first);' +
        ' globalThis.__brokit_worker = event.data;' +
        ' globalThis.require("worker_threads").__run(event.data);' +
        ' } globalThis.addEventListener("message", first); })();';

    function Worker(file, options) {
        if (!(this instanceof Worker)) throw new TypeError("Class constructor Worker cannot be invoked without 'new'");
        EventEmitter.call(this);
        options = options || {};
        var self = this, HostWorker = globalThis.Worker, first = { k: 'start' };
        if (typeof HostWorker !== 'function') {
            throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'worker_threads: this program\'s host has no worker threads');
        }
        if (options.eval) {
            first.code = String(file);
        } else {
            var isUrl = file && typeof file === 'object' && typeof file.href === 'string';
            if (typeof file !== 'string' && !isUrl) {
                throw node.badArg('filename', 'of type string or an instance of URL', file);
            }
            if (isUrl) {
                file = file.href;
                if (/^data:text\/javascript[,;]/.test(file)) {
                    var comma = file.indexOf(',');
                    first.code = /;base64$/.test(file.slice(0, comma)) ? Buffer.from(file.slice(comma + 1), 'base64').toString()
                        : decodeURIComponent(file.slice(comma + 1));
                } else {
                    file = node('url').fileURLToPath(file);
                }
            } else if (!path.isAbsolute(file) && !/^\.\.?[\\/]/.test(file)) {
                throw node.error(TypeError, 'ERR_WORKER_PATH', 'The worker script or module filename must be an absolute path or a relative path ' +
                    "starting with './' or '../'. Received \"" + file + '"');
            }
            if (first.code === undefined) first.file = path.resolve(file);
        }
        first.threadId = this.threadId = ++lastId;
        first.threadName = this.threadName = options.name === undefined ? 'WorkerThread' : String(options.name);
        first.workerData = options.workerData;
        first.environment = Array.from(environment);
        if (options.argv) first.argv = Array.from(options.argv);
        if (options.env && options.env !== SHARE_ENV) first.env = Object.assign({}, options.env);
        this.resourceLimits = Object.assign({}, options.resourceLimits);
        this.stdin = this.stdout = this.stderr = null;    // (a thread writes to the program's own)
        this._ended = false;
        this._waiting = [];

        var url = URL.createObjectURL(new Blob([bootstrap], { type: 'text/javascript' }));
        this._worker = new HostWorker(url);
        this._worker.onmessage = function(event) { self._take(event.data); };
        this._worker.onerror = function(event) {
            if (event && event.preventDefault) event.preventDefault();
            self._fail((event && event.error) || new Error((event && event.message) || 'the worker failed'));
        };
        this._worker.postMessage(first, options.transferList || []);
        setTimeout(function() { URL.revokeObjectURL(url); }, 0);
    }
    node.inherits(Worker, EventEmitter);

    Worker.prototype._take = function(message) {
        if (this._ended || !message) return;
        if (message.k === 'message') this.emit('message', message.v);
        else if (message.k === 'online') this.emit('online');
        else if (message.k === 'error') this._fail(restore(message.error));
        else if (message.k === 'exit') this._end(message.code);
    };
    Worker.prototype._fail = function(err) {
        if (this._ended) return;
        try {
            this.emit('error', err);
        } finally {
            this._end(1);
        }
    };
    Worker.prototype._end = function(code) {
        if (this._ended) return;
        this._ended = true;
        this.threadId = -1;
        this._worker.terminate();
        this._waiting.splice(0).forEach(function(resolve) { resolve(code); });
        this.emit('exit', code);
    };
    Worker.prototype.postMessage = function(value, transfer) {
        if (!this._ended) this._worker.postMessage({ k: 'message', v: value }, transferOf(transfer));
    };
    Worker.prototype.terminate = function() {
        var self = this;
        if (this._ended) return Promise.resolve(undefined);
        return new Promise(function(resolve) {
            self._waiting.push(resolve);
            node.tick(function() { self._end(1); });
        });
    };
    Worker.prototype.ref = function() {};
    Worker.prototype.unref = function() {};
    if (Symbol.asyncDispose) Worker.prototype[Symbol.asyncDispose] = function() { return this.terminate().then(function() {}); };

    // ── The module ───────────────────────────────────────────────────────────

    var untransferable = new WeakSet();
    var threads = {
        isMainThread: !inWorker,
        isInternalThread: false,
        parentPort: parentPort,
        workerData: started ? started.workerData : null,
        threadId: started ? started.threadId : 0,
        threadName: started ? started.threadName : '',
        resourceLimits: {},
        SHARE_ENV: SHARE_ENV,
        Worker: Worker,
        MessageChannel: globalThis.MessageChannel,
        MessagePort: globalThis.MessagePort,
        BroadcastChannel: globalThis.BroadcastChannel,
        receiveMessageOnPort: receiveMessageOnPort,
        markAsUntransferable: function(value) { if (value !== null && typeof value === 'object') untransferable.add(value); },
        isMarkedAsUntransferable: function(value) { return value !== null && typeof value === 'object' && untransferable.has(value); },
        moveMessagePortToContext: function() {
            throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'moveMessagePortToContext() is not supported');
        },
        getEnvironmentData: function(key) { return environment.get(key); },
        setEnvironmentData: function(key, value) {
            if (value === undefined) environment.delete(key);
            else environment.set(key, value);
        }
    };
    Object.defineProperty(threads, '__run', { value: run });
    globalThis.__brokit_modules['worker_threads'] = threads;
})();
