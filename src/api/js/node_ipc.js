// child_process.fork(), and the channel it gives both sides: send(), 'message',
// disconnect(), and in the child process.send() and its kin. The connection is
// ipc_channel.cpp's; the messages on it are as Node writes them, a line of JSON
// each, or with serialization 'advanced' a length and v8.serialize()'s bytes.
//
// Both ends have to be brokit's: a program that is not (`execPath`) runs, and
// its channel never opens. A net.Socket or a net.Server can go with a message;
// a dgram socket cannot.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var process = globalThis.process;
    var VARIABLE = 'BROKIT_CHANNEL', MODE = 'BROKIT_CHANNEL_SERIALIZATION';

    // ── The channel ──────────────────────────────────────────────────────────

    // One end. `owner` is what the program has of it: a ChildProcess, or its
    // own process. `peer` answers the other process's number.
    function Channel(owner, advanced, peer) {
        this._owner = owner;
        this._advanced = advanced;
        this._peer = peer;
        this._socket = null;        // null until the other side is there
        this._link = -1;
        this._listener = -1;
        this._waiting = [];         // sent before that
        this._given = new Map();    // number -> what was sent and is not yet acknowledged
        this._gifts = 0;
        this._parts = [];           // of a message that has not come whole
        this._size = 0;
        this._refed = true;
        this._ending = false;       // disconnect() was called before the other side was there
        this._over = false;
        owner.connected = true;
        Object.defineProperty(owner, 'channel', { value: this, writable: true, configurable: true, enumerable: true });
    }

    Channel.prototype.ref = function() { this._refed = true; if (this._socket) this._socket.ref(); };
    Channel.prototype.unref = function() { this._refed = false; if (this._socket) this._socket.unref(); };
    Channel.prototype.hasRef = function() { return this._refed; };

    // The connection is the native handle `id`.
    Channel.prototype._open = function(id, link) {
        var self = this, net = node('net'), socket = new net.Socket({ allowHalfOpen: true });
        this._socket = socket;
        this._link = link;
        socket.on('data', function(chunk) { if (!self._over) self._take(chunk); });
        socket.on('error', function() {});          // ('close' says all there is to say)
        socket.on('end', function() { self._shut(); });
        socket.on('close', function() { self._shut(); });
        if (!this._refed) socket.unref();
        socket._attach(id, true);
        this._waiting.splice(0).forEach(function(w) { self._put(w[0], w[1], w[2], w[3]); });
        if (this._ending) this._shut();
    };

    // ── Messages out ─────────────────────────────────────────────────────────

    Channel.prototype._encode = function(message) {
        var Buffer = globalThis.Buffer;
        if (!this._advanced) return Buffer.from(JSON.stringify(message) + '\n');
        var body = node('v8').serialize(message), head = Buffer.alloc(4);
        head.writeUInt32BE(body.length, 0);
        return Buffer.concat([head, body]);
    };

    // One of this file's own, or cluster's: `id` is a native socket to go
    // with it, which stays open here until the other side has it, and is then
    // closed if `close`.
    Channel.prototype.tell = function(message, id, close, cb) {
        return this._put(message, id === undefined ? null : { id: id, kind: 'native', done: close ? function() { globalThis.__brokit_net_close(id); } : null }, null, cb);
    };

    Channel.prototype._put = function(message, gift, options, cb) {
        if (!this._socket) {
            this._waiting.push([message, gift, options, cb]);
            return true;
        }
        if (gift) {
            var info;
            try {
                info = globalThis.__brokit_ipc_give(this._link, gift.id, this._peer());
            } catch (err) {
                if (cb) node.tick(cb, err);
                else this._complain(err);
                return false;
            }
            var seq = ++this._gifts;
            this._given.set(seq, gift);
            message = {
                cmd: 'NODE_HANDLE', type: gift.kind, seq: seq, msg: message,
                info: info ? node.buffer(info).toString('base64') : ''
            };
        }
        var onSend = this._onSend;
        if (onSend) onSend(1);
        try {
            return this._socket.write(this._encode(message), function(err) {
                if (onSend) onSend(-1);
                if (cb) cb(err || null);
            });
        } catch (err) {
            if (onSend) onSend(-1);
            throw err;
        }
    };

    Channel.prototype._complain = function(err) {
        var owner = this._owner;
        node.tick(function() { owner.emit('error', err); });
    };

    // ── Messages in ──────────────────────────────────────────────────────────

    Channel.prototype._take = function(chunk) {
        var Buffer = globalThis.Buffer, at;
        if (!this._advanced) {
            while ((at = chunk.indexOf(10)) >= 0) {
                this._parts.push(chunk.subarray(0, at));
                chunk = chunk.subarray(at + 1);
                var line = Buffer.concat(this._parts.splice(0)).toString();
                this._arrived(JSON.parse(line));
                if (this._over) return;
            }
            if (chunk.length) this._parts.push(chunk);
            return;
        }
        this._parts.push(chunk);
        this._size += chunk.length;
        while (this._size >= 4) {
            if (this._parts[0].length < 4) this._parts = [Buffer.concat(this._parts)];
            var need = 4 + this._parts[0].readUInt32BE(0);
            if (this._size < need) return;
            var all = this._parts.length === 1 ? this._parts[0] : Buffer.concat(this._parts);
            this._parts = all.length > need ? [all.subarray(need)] : [];
            this._size -= need;
            this._arrived(node('v8').deserialize(all.subarray(4, need)));
            if (this._over) return;
        }
    };

    Channel.prototype._arrived = function(message) {
        var cmd = message !== null && typeof message === 'object' ? message.cmd : undefined;
        if (cmd === 'NODE_HANDLE_ACK') {
            var gift = this._given.get(message.seq);
            this._given.delete(message.seq);
            if (gift && gift.done) gift.done();
        } else if (cmd === 'NODE_HANDLE') {
            var id;
            try {
                id = globalThis.__brokit_ipc_take(this._link, message.type === 'net.Server',
                    message.info ? globalThis.Buffer.from(message.info, 'base64') : undefined);
            } catch (err) {
                id = undefined;       // (the message still counts)
            }
            this._put({ cmd: 'NODE_HANDLE_ACK', seq: message.seq }, null, null);
            this._tell(message.msg, id === undefined ? undefined : message.type === 'native' ? id : received(message.type, id));
        } else {
            this._tell(message);
        }
    };
    Channel.prototype._tell = function(message, handle) {
        var inner = message !== null && typeof message === 'object' && typeof message.cmd === 'string' && message.cmd.indexOf('NODE_') === 0;
        this._owner.emit(inner ? 'internalMessage' : 'message', message, handle);
    };

    function received(type, id) {
        var net = node('net');
        if (type === 'net.Socket') {
            var socket = new net.Socket();
            socket._attach(id, true);
            return socket;
        }
        var server = new net.Server();
        server._id = id;
        server.listening = true;
        var info = globalThis.__brokit_net_info(id);
        if (info) server._address = { address: info.localAddress, family: info.localAddress.indexOf(':') >= 0 ? 'IPv6' : 'IPv4', port: info.localPort };
        globalThis.__brokit_net_register(id, function(ev) { server._onwire(ev); });
        return server;
    }

    // ── The end ──────────────────────────────────────────────────────────────

    // It is over, from either side: 'disconnect', once.
    Channel.prototype._shut = function() {
        if (this._over) return;
        this._over = true;
        var owner = this._owner, self = this, socket = this._socket;
        owner.connected = false;
        owner.channel = null;
        this._given.forEach(function(gift) { if (gift.done) gift.done(); });
        this._given.clear();
        if (this._listener >= 0) {
            globalThis.__brokit_net_unregister(this._listener);
            globalThis.__brokit_net_close(this._listener);
            this._listener = -1;
        }
        function leave() {
            if (self._link >= 0) globalThis.__brokit_ipc_drop(self._link);
            self._link = -1;
        }
        if (socket && !socket.destroyed) {
            // What was sent goes first. The rest of what comes is let go, and
            // the other side's end closes the connection.
            socket.unref();
            socket.on('close', leave);
            socket.on('end', function() { socket.destroySoon(); });
            if (socket.readableEnded) socket.destroySoon();
            else socket.end();
            socket.resume();
        } else {
            leave();
        }
        node.tick(function() { owner.emit('disconnect'); });
    };

    // ── What the program calls ───────────────────────────────────────────────

    function giftOf(handle, options) {
        if (handle === undefined || handle === null) return null;
        var net = node('net');
        if (handle instanceof net.Server) {
            if (handle._id < 0) throw node.error(Error, 'ERR_INVALID_HANDLE_TYPE', 'This server is not listening');
            return { id: handle._id, kind: 'net.Server', done: null };
        }
        if (handle instanceof net.Socket) {
            if (handle._id < 0) throw node.error(Error, 'ERR_INVALID_HANDLE_TYPE', 'This socket is not connected');
            globalThis.__brokit_net_pause(handle._id, true);     // (what comes now is the other's to read)
            return { id: handle._id, kind: 'net.Socket', done: options && options.keepOpen ? null : function() { handle.destroy(); } };
        }
        throw node.error(TypeError, 'ERR_INVALID_HANDLE_TYPE', 'This handle type cannot be sent');
    }

    // send(message[, handle[, options]][, callback])
    function send(message, handle, options, cb) {
        if (typeof handle === 'function') { cb = handle; handle = options = undefined; }
        else if (typeof options === 'function') { cb = options; options = undefined; }
        if (message === undefined) throw node.error(TypeError, 'ERR_MISSING_ARGS', 'The "message" argument must be specified');
        if (['string', 'object', 'number', 'boolean'].indexOf(typeof message) < 0) {
            throw node.badArg('message', 'one of type string, object, number, or boolean', message);
        }
        var channel = this.channel;
        if (!channel || channel._over || channel._ending) {
            var err = node.error(Error, 'ERR_IPC_CHANNEL_CLOSED', 'Channel closed');
            if (typeof cb === 'function') node.tick(cb, err);
            else { var self = this; node.tick(function() { self.emit('error', err); }); }
            return false;
        }
        return channel._put(message, giftOf(handle, options), options, typeof cb === 'function' ? cb : undefined);
    }

    function disconnect() {
        var channel = this.channel;
        if (!channel || channel._over || channel._ending) {
            this.emit('error', node.error(Error, 'ERR_IPC_DISCONNECTED', 'IPC channel is already disconnected'));
            return;
        }
        if (channel._socket || !channel._waiting.length) { channel._shut(); return; }
        channel._ending = true;
        this.connected = false;
    }

    // ── The parent's side ────────────────────────────────────────────────────

    // Starts a child with a channel: `start` is given the environment to run
    // it in, and answers the ChildProcess.
    function withChannel(options, start) {
        var mode = options.serialization === undefined ? 'json' : options.serialization;
        if (mode !== 'json' && mode !== 'advanced') {
            throw node.badValue('options.serialization', "must be one of: undefined, 'json', 'advanced'", mode);
        }
        node('net');        // (which reads what the native side has for a listener)
        var made = globalThis.__brokit_ipc_listen(), child, env = Object.assign({}, options.env || process.env);
        env[VARIABLE] = made.name;
        env[MODE] = mode;
        function give() {
            globalThis.__brokit_net_unregister(made.listener);
            globalThis.__brokit_net_close(made.listener);
        }
        try {
            child = start(env);
        } catch (err) {
            globalThis.__brokit_net_close(made.listener);
            globalThis.__brokit_ipc_drop(made.link);
            throw err;
        }
        if (child.pid === undefined) {      // (its 'error' is on the way)
            give();
            globalThis.__brokit_ipc_drop(made.link);
            return child;
        }
        var channel = new Channel(child, mode === 'advanced', function() { return child.pid; });
        channel._link = made.link;
        channel._listener = made.listener;
        child.send = send;
        child.disconnect = disconnect;
        globalThis.__brokit_net_ref(made.listener, false);      // (the child is what is waited for)
        globalThis.__brokit_net_register(made.listener, function(ev) {
            if (ev.type !== 'accept') return;
            channel._listener = -1;
            give();
            globalThis.__brokit_ipc_ready(made.link);
            channel._open(ev.connId, made.link);
        });
        var waitingClose = false;
        function scheduleShut() {
            if (waitingClose || channel._socket || channel._over) return;
            waitingClose = true;
            // Keep the listener ref'd during the grace window so has_pending
            // host loops don't exit before the disconnect timer runs.
            if (channel._listener >= 0) globalThis.__brokit_net_ref(channel._listener, true);
            setTimeout(function() { if (!channel._socket) channel._shut(); }, 100);
        }
        child.once('exit', scheduleShut);
        child.once('close', scheduleShut);
        return child;
    }

    // fork(modulePath[, args][, options])
    function fork(modulePath, args, options) {
        if (modulePath && typeof modulePath === 'object' && typeof modulePath.href === 'string') modulePath = node('url').fileURLToPath(modulePath);
        if (typeof modulePath !== 'string') throw node.badArg('modulePath', 'of type string or an instance of Buffer or URL', modulePath);
        if (args === undefined || args === null) args = [];
        else if (!Array.isArray(args)) {
            if (typeof args !== 'object') throw node.badArg('args', 'of type object', args);
            options = args;
            args = [];
        }
        options = Object.assign({}, options);
        var stdio = options.stdio;
        if (Array.isArray(stdio)) {
            if (stdio.indexOf('ipc') < 0) {
                throw node.error(Error, 'ERR_CHILD_PROCESS_IPC_REQUIRED', "Forked processes must have an IPC channel, missing value 'ipc' in options.stdio");
            }
            stdio = withoutIpc(stdio);
        } else if (stdio === undefined || stdio === null) {
            stdio = options.silent ? 'pipe' : 'inherit';
        }
        var execPath = options.execPath || process.execPath, execArgv = options.execArgv || process.execArgv || [];
        return withChannel(options, function(env) {
            return node('child_process').spawn(execPath, execArgv.concat([modulePath], args), Object.assign(options, { stdio: stdio, env: env, shell: false }));
        });
    }
    function withoutIpc(stdio) { return stdio.map(function(entry) { return entry === 'ipc' ? 'ignore' : entry; }); }

    // ── The child's side ─────────────────────────────────────────────────────

    // process has its channel from the first line of the program; it is opened
    // at the first use or listener, or once that program has been read. It keeps the
    // program going while 'message' or 'disconnect' is listened for.
    function become() {
        var advanced = process.env[MODE] === 'advanced', opened = false;
        delete process.env[MODE];
        var channel = new Channel(process, advanced, function() { return process.ppid; });

        function open() {
            if (opened) return;
            opened = true;
            var made = globalThis.__brokit_ipc_open();
            if (made) { channel._open(made.id, made.link); watch(); }
            else channel._shut();
        }
        var asked = false;      // for ref() or unref() by the program, which then decides
        var sending = 0;        // outbound writes not yet flushed to the kernel
        function watch() {
            if (asked || channel._over) return;
            var keep = sending > 0 || process.listenerCount('message') + process.listenerCount('disconnect') > 0;
            Channel.prototype[keep ? 'ref' : 'unref'].call(channel);
        }
        channel._onSend = function(delta) { sending += delta; watch(); };
        channel.ref = function() { asked = true; Channel.prototype.ref.call(channel); };
        channel.unref = function() { asked = true; Channel.prototype.unref.call(channel); };

        ['on', 'addListener', 'prependListener', 'off', 'removeListener', 'removeAllListeners'].forEach(function(name) {
            var plain = process[name];
            process[name] = function(type) {
                var out = plain.apply(process, arguments);
                if (type === undefined || type === 'message' || type === 'disconnect') {
                    // (Some hosts wait for sockets and not for timers.)
                    if (process.listenerCount(type) > 0) open();
                    watch();
                }
                return out;
            };
        });
        process.send = function() {
            open();
            return send.apply(process, arguments);
        };
        process.disconnect = function() {
            open();
            disconnect.call(process);
        };
        channel._refed = false;
        channel._begin = open;      // (cluster has something to say at once)
        setTimeout(open, 0);
    }

    globalThis.__brokit_modules['__ipc'] = {
        fork: fork,
        // spawn() with 'ipc' among its stdio.
        spawn: function(file, args, options) {
            return withChannel(options, function(env) {
                return node('child_process').spawn(file, args, Object.assign({}, options, { stdio: withoutIpc(options.stdio), env: env }));
            });
        }
    };
    if (process.env[VARIABLE] !== undefined && !process.channel) become();
})();
