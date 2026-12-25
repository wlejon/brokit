// Node's `cluster`: copies of a program that serve the same ports, over
// child_process.fork() (node_ipc.js). The primary has the port and hands each
// connection to the workers in turn, on every system: SCHED_NONE is taken and
// makes no difference. What a worker listens on with `exclusive: true`, and
// dgram sockets, are its own.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var process = globalThis.process;
    var net = node('net');
    var EventEmitter = node('events');

    var cluster = new EventEmitter();
    var ownId = process.env.NODE_UNIQUE_ID;
    var isWorker = ownId !== undefined && typeof process.send === 'function';

    // Messages of this file's between the two sides; those with a `seq` are
    // answered by one with the same number as `ack`.
    function Talk(owner, handle) {
        this._owner = owner;        // a ChildProcess, or process in a worker
        this._next = 0;
        this._asked = new Map();
        var self = this;
        owner.on('internalMessage', function(message, id) {
            if (message.cmd !== 'NODE_CLUSTER') return;
            if (message.ack !== undefined) {
                var cb = self._asked.get(message.ack);
                self._asked.delete(message.ack);
                if (cb) cb(message);
                return;
            }
            handle(message, id);
        });
    }
    Talk.prototype.say = function(message, cb, id) {
        var channel = this._owner.channel;
        if (!channel) return false;
        message.cmd = 'NODE_CLUSTER';
        if (cb) {
            message.seq = ++this._next;
            this._asked.set(message.seq, cb);
        }
        if (channel._begin) channel._begin();
        if (this._owner.channel) channel.tell(message, id);
        return true;
    };
    Talk.prototype.answer = function(message, reply) { this.say(Object.assign({ ack: message.seq }, reply)); };

    // ── Worker ───────────────────────────────────────────────────────────────

    function Worker(options) {
        if (!(this instanceof Worker)) return new Worker(options);
        EventEmitter.call(this);
        options = options || {};
        this.exitedAfterDisconnect = undefined;
        this.state = options.state || 'none';
        this.id = options.id | 0;
        this.process = options.process;
        var self = this;
        if (this.process && this.process !== process) {
            this.process.on('error', function(err) { self.emit('error', err); });
        }
        if (this.process) this.process.on('message', function(message, handle) { self.emit('message', message, handle); });
    }
    node.inherits(Worker, EventEmitter);
    Worker.prototype.send = function() { return this.process.send.apply(this.process, arguments); };
    Worker.prototype.isDead = function() { return this.process.exitCode !== null && this.process.exitCode !== undefined || !!this.process.signalCode; };
    Worker.prototype.isConnected = function() { return !!this.process.connected; };
    Worker.prototype.kill = function() { return this.destroy.apply(this, arguments); };

    cluster.isWorker = isWorker;
    cluster.isPrimary = cluster.isMaster = !isWorker;
    cluster.Worker = Worker;
    cluster.SCHED_NONE = 1;
    cluster.SCHED_RR = 2;
    cluster.schedulingPolicy = 2;
    cluster.settings = {};

    if (isWorker) asWorker();
    else asPrimary();
    globalThis.__brokit_modules['cluster'] = cluster;

    // ── The primary ──────────────────────────────────────────────────────────

    function asPrimary() {
        var lastId = 0, ready = false;
        var ports = new Map();          // key -> Port
        cluster.workers = Object.create(null);

        cluster.setupPrimary = cluster.setupMaster = function(options) {
            cluster.settings = Object.assign({
                args: process.argv.slice(2), exec: process.argv[1], execArgv: process.execArgv, silent: false
            }, cluster.settings, options);
            ready = true;
            node.tick(function() { cluster.emit('setup', cluster.settings); });
        };

        // A port the workers serve together.
        function Port(key, port, host) {
            var self = this;
            this.key = key;
            this.workers = [];
            this.turn = 0;
            this.id = host === undefined || host === null ? globalThis.__brokit_net_tcp_listen(port)
                : globalThis.__brokit_net_tcp_listen(port, String(host));
            globalThis.__brokit_net_pause(this.id, true);   // (its connections are the workers' to read)
            var info = globalThis.__brokit_net_info(this.id);
            this.address = { address: info.localAddress, family: info.localAddress.indexOf(':') >= 0 ? 'IPv6' : 'IPv4', port: info.localPort };
            globalThis.__brokit_net_register(this.id, function(ev) {
                if (ev.type === 'accept') self.pass(ev, 0);
            });
        }
        // `ev`'s connection to whose turn it is; `tried` have refused it.
        Port.prototype.pass = function(ev, tried) {
            var self = this;
            if (!this.workers.length || tried > this.workers.length) {
                globalThis.__brokit_net_close(ev.connId);
                return;
            }
            var worker = this.workers[this.turn++ % this.workers.length];
            var message = { act: 'newconn', key: this.key, address: ev.address, port: ev.port };
            var sent = worker._talk.say(message, function(reply) {
                worker._passed.delete(ev.connId);
                if (reply.accepted) globalThis.__brokit_net_close(ev.connId);
                else self.pass(ev, tried + 1);
            }, ev.connId);
            if (sent) worker._passed.add(ev.connId);
            else { this.leave(worker); this.pass(ev, tried + 1); }
        };
        Port.prototype.leave = function(worker) {
            var at = this.workers.indexOf(worker);
            if (at < 0) return;
            this.workers.splice(at, 1);
            if (this.workers.length) return;
            ports.delete(this.key);
            globalThis.__brokit_net_unregister(this.id);
            globalThis.__brokit_net_close(this.id);
        };
        function leaveAll(worker) { Array.from(ports.values()).forEach(function(port) { port.leave(worker); }); }

        function listen(worker, message) {
            var port = ports.get(message.key);
            if (!port) {
                try {
                    port = new Port(message.key, message.port, message.host);
                } catch (err) {
                    worker._talk.answer(message, { error: { code: err.code, message: err.message } });
                    return;
                }
                ports.set(message.key, port);
            }
            if (port.workers.indexOf(worker) < 0) port.workers.push(worker);
            worker._talk.answer(message, { address: port.address });
        }

        cluster.fork = function(env) {
            if (!ready) cluster.setupPrimary();
            var id = ++lastId, s = cluster.settings;
            var options = Object.assign({}, s, { env: Object.assign({}, process.env, env, { NODE_UNIQUE_ID: String(id) }) });
            ['exec', 'args'].forEach(function(name) { delete options[name]; });
            var child = node('child_process').fork(s.exec, s.args, options);
            var worker = new Worker({ id: id, process: child });
            worker._passed = new Set();
            worker._talk = new Talk(child, function(message) {
                if (message.act === 'online') {
                    worker.state = 'online';
                    worker.emit('online');
                    cluster.emit('online', worker);
                } else if (message.act === 'listen') {
                    listen(worker, message);
                } else if (message.act === 'listening') {
                    worker.state = 'listening';
                    worker.emit('listening', message.address);
                    cluster.emit('listening', worker, message.address);
                } else if (message.act === 'close') {
                    var port = ports.get(message.key);
                    if (port) port.leave(worker);
                } else if (message.act === 'exitedAfterDisconnect') {
                    worker.exitedAfterDisconnect = true;
                    leaveAll(worker);
                    worker._talk.answer(message, {});
                }
            });
            child.on('message', function(message, handle) { cluster.emit('message', worker, message, handle); });
            child.once('disconnect', function() {
                leaveAll(worker);
                worker._passed.forEach(function(conn) { globalThis.__brokit_net_close(conn); });
                worker._passed.clear();
                worker.exitedAfterDisconnect = !!worker.exitedAfterDisconnect;
                if (worker.state !== 'dead') worker.state = 'disconnected';
                worker._left = true;
                if (worker._exited) forget(worker);
                worker.emit('disconnect');
                cluster.emit('disconnect', worker);
            });
            child.once('exit', function(code, signal) {
                worker._exited = true;
                if (worker._left) forget(worker);
                worker.exitedAfterDisconnect = !!worker.exitedAfterDisconnect;
                worker.state = 'dead';
                worker.emit('exit', code, signal);
                cluster.emit('exit', worker, code, signal);
            });
            if (child.pid === undefined) child.once('error', function() { forget(worker); });
            cluster.workers[id] = worker;
            node.tick(function() { cluster.emit('fork', worker); });
            return worker;
        };

        var emptied = [];
        function forget(worker) {
            delete cluster.workers[worker.id];
            if (Object.keys(cluster.workers).length) return;
            emptied.splice(0).forEach(function(cb) { node.tick(cb); });
        }

        cluster.disconnect = function(cb) {
            var ids = Object.keys(cluster.workers);
            if (typeof cb === 'function') {
                if (ids.length) emptied.push(cb);
                else node.tick(cb);
            }
            ids.forEach(function(id) { if (cluster.workers[id].isConnected()) cluster.workers[id].disconnect(); });
        };

        Worker.prototype.disconnect = function() {
            this.exitedAfterDisconnect = true;
            leaveAll(this);
            this._talk.say({ act: 'disconnect' });
            return this;
        };
        Worker.prototype.destroy = function(signal) {
            var child = this.process;
            signal = signal || 'SIGTERM';
            if (!this.isConnected()) { child.kill(signal); return; }
            this.once('disconnect', function() { child.kill(signal); });
            this.disconnect();
        };
        process.once('exit', function() {
            Object.keys(cluster.workers).forEach(function(id) { cluster.workers[id].process.kill(); });
        });
    }

    // ── A worker ─────────────────────────────────────────────────────────────

    function asWorker() {
        delete process.env.NODE_UNIQUE_ID;
        var worker = cluster.worker = new Worker({ id: Number(ownId), process: process, state: 'online' });
        var servers = new Map();        // key -> the server that listens on it
        var counts = Object.create(null);
        cluster.workers = undefined;

        var talk = new Talk(process, function(message, id) {
            if (message.act === 'newconn') {
                var server = servers.get(message.key);
                talk.answer(message, { accepted: !!server && id !== undefined });
                if (id === undefined) return;
                if (server) server._onwire({ type: 'accept', connId: id, address: message.address, port: message.port });
                else globalThis.__brokit_net_close(id);
            } else if (message.act === 'disconnect') {
                leave(true);
            }
        });
        process.once('disconnect', function() {
            worker.emit('disconnect');
            // The primary went, or let go of it without a word.
            if (!worker.exitedAfterDisconnect) process.exit(0);
        });

        var plainListen = net.Server.prototype.listen, plainClose = net.Server.prototype.close;

        net.Server.prototype.listen = function() {
            var args = Array.prototype.slice.call(arguments), self = this;
            var cb = typeof args[args.length - 1] === 'function' ? args[args.length - 1] : undefined;
            var first = args[0], options = first !== null && typeof first === 'object' ? first : { port: first, host: typeof args[1] === 'string' ? args[1] : undefined };
            var port = options.port === undefined || options.port === null ? 0 : Number(options.port);
            if (options.exclusive || (options.path !== undefined && options.port === undefined) || !(port >= 0 && port < 65536) || this.listening ||
                !process.connected) {
                return plainListen.apply(this, arguments);
            }
            if (cb) this.once('listening', cb);
            // (Port 0 is one port for all the workers, for each time it is asked for.)
            var name = [options.host || '', port].join(':'), index = counts[name] = (counts[name] || 0) + 1, key = name + ':' + index;
            this.listening = true;
            this._closing = false;
            this._shared = key;
            servers.set(key, this);
            talk.say({ act: 'listen', key: key, port: port, host: options.host }, function(reply) {
                if (self._shared !== key) return;       // (closed meanwhile)
                if (reply.error) {
                    servers.delete(key);
                    self._shared = undefined;
                    self.listening = false;
                    var err = node.error(Error, reply.error.code, reply.error.message);
                    err.syscall = 'listen';
                    err.address = options.host || '127.0.0.1';
                    err.port = port;
                    self.emit('error', err);
                    return;
                }
                self._address = reply.address;
                self.emit('listening');
                talk.say({
                    act: 'listening', address: { addressType: reply.address.family === 'IPv6' ? 6 : 4, address: reply.address.address, port: reply.address.port, fd: undefined }
                });
            });
            if (options.signal) {
                if (options.signal.aborted) node.tick(function() { self.close(); });
                else options.signal.addEventListener('abort', function() { self.close(); }, { once: true });
            }
            return this;
        };
        net.Server.prototype.close = function(cb) {
            if (this._shared === undefined) return plainClose.apply(this, arguments);
            var self = this;
            talk.say({ act: 'close', key: this._shared });
            servers.delete(this._shared);
            this._shared = undefined;
            this.listening = false;
            this._address = null;
            this._closing = true;
            if (typeof cb === 'function') this.once('close', cb);
            node.tick(function() { self._gone(null); });
            return this;
        };

        // No more connections; those there are go on, and the program ends
        // with them.
        function leave(asked) {
            if (!asked) worker.exitedAfterDisconnect = true;
            Array.from(servers.values()).forEach(function(server) { server.close(); });
            function go() { if (process.connected) process.disconnect(); }
            if (asked) { worker.exitedAfterDisconnect = true; go(); }
            else if (!talk.say({ act: 'exitedAfterDisconnect' }, go)) go();
        }
        Worker.prototype.disconnect = function() {
            if (process.connected) leave(false);
            return this;
        };
        Worker.prototype.destroy = function() {
            worker.exitedAfterDisconnect = true;
            if (!process.connected) process.exit(0);
            process.once('disconnect', function() { process.exit(0); });
            leave(false);
        };
        // (It goes on until it is disconnected, whether it serves or not: the
        // Worker above listens for messages.)
        talk.say({ act: 'online' });
    }
})();
