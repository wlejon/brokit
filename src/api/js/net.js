// Node's `net` — TCP sockets and servers over the native __brokit_net_*
// bindings (net.cpp). A Socket is a Duplex: writes wait for the kernel and
// reads stop when nobody takes them, so pipe() keeps its pace both ways. TLS
// sockets (node_tls.js) are these over a different way of connecting.
//
//   - server.listen() binds 127.0.0.1 unless a host is given: pass '0.0.0.0',
//     '::' (IPv6 and IPv4 both) or an interface address to expose a port.
//   - connect() resolves names before it returns (at once for addresses and
//     localhost), unless it is given a `lookup` of the program's own, and tries
//     each address a name has. What the host's access gate refuses is thrown,
//     by connect() and by listen(); every other failure is an 'error' event.
//   - No named pipes or Unix sockets.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var EventEmitter = node('events');
    var Duplex = node('stream').Duplex;
    var Buffer = globalThis.Buffer;
    var kDenied = 'ERR_ACCESS_DENIED';

    // ── Shared drain registry ────────────────────────────────────────────────
    // One native drain hook fans out to every JS wrapper (net Socket/Server,
    // dgram Socket) by handle id. dgram.js registers into this same registry.
    var _drains = Object.create(null);

    // An error event as an Error: a socket whose grant the host took back
    // carries name "PermissionRevoked" and the refusal's code.
    globalThis.__brokit_net_error = function(ev) {
        var e = new Error(ev.message);
        if (ev.name) e.name = ev.name;
        if (ev.code) e.code = ev.code;
        return e;
    };

    // The error of a name that is no host's, as dns.lookup gives it (dgram.js too).
    var unknownName = globalThis.__brokit_net_unknown_name = function(e, host) {
        e.message = 'getaddrinfo ENOTFOUND ' + host;
        e.errno = -3008;
        e.syscall = 'getaddrinfo';
        e.hostname = host;
        return e;
    };

    globalThis.__brokit_net_register = function(id, fn) {
        // (What a socket tells is told in the AsyncLocalStorage of its opener.)
        var bind = globalThis.__brokit_async_bind;
        _drains[id] = bind ? bind(fn) : fn;
    };
    globalThis.__brokit_net_unregister = function(id) { delete _drains[id]; };

    // The page these sockets and servers were opened for is gone (a reload;
    // resetPageState has closed them natively): forget their wrappers, whose
    // listeners are the old page's code, without delivering a 'close'.
    globalThis.__brokit_net_reset = function() { _drains = Object.create(null); };

    globalThis.__brokit_net_drain_all = function() {
        for (var pass = 0; pass < 2; pass++) {
            var keys = Object.keys(_drains);
            var drainedAny = false;
            for (var i = 0; i < keys.length; i++) {
                var key = keys[i];
                var id = +key;
                var ev;
                while (_drains[key] && (ev = globalThis.__brokit_net_poll(id)) !== null) {
                    drainedAny = true;
                    var fn = _drains[key];
                    if (!fn) break;
                    try { fn(ev); } catch (e) {
                        // A listener's own error is the program's, as any is.
                        if (typeof globalThis.reportError === 'function') globalThis.reportError(e);
                        else console.error(e);
                    }
                    if (ev.type === 'close') break; // native handle is gone
                }
            }
            if (!drainedAny) break;
        }
    };

    function family(address) { return address && address.indexOf(':') >= 0 ? 'IPv6' : 'IPv4'; }

    // ── Socket ───────────────────────────────────────────────────────────────

    function Socket(options) {
        if (!(this instanceof Socket)) return new Socket(options);
        options = options || {};
        Duplex.call(this, {
            allowHalfOpen: !!options.allowHalfOpen, emitClose: false, decodeStrings: true,
            readableHighWaterMark: options.readableHighWaterMark || options.highWaterMark,
            writableHighWaterMark: options.writableHighWaterMark || options.highWaterMark,
            signal: options.signal
        });
        this._id = -1;
        this._waiting = null;       // the write or final() the kernel has not taken yet
        this._idle = 0;
        this._idleTimer = null;
        this._active = 0;
        this.connecting = false;
        this.pending = true;
        this.server = null;
        this.remoteAddress = undefined;
        this.remotePort = undefined;
        this.remoteFamily = undefined;
        this.localAddress = undefined;
        this.localPort = undefined;
        this.localFamily = undefined;
        this.bytesRead = 0;
        this.bytesWritten = 0;
        this.timeout = undefined;
    }
    node.inherits(Socket, Duplex);

    Object.defineProperty(Socket.prototype, 'readyState', {
        get: function() {
            if (this.connecting) return 'opening';
            if (this.destroyed || this._id < 0) return 'closed';
            return this.readable && this.writable ? 'open' : this.readable ? 'readOnly' : this.writable ? 'writeOnly' : 'closed';
        }, configurable: true
    });
    Object.defineProperty(Socket.prototype, 'bufferSize', { get: function() { return this.writableLength; }, configurable: true });

    Socket.prototype._refreshInfo = function() {
        var info = this._id < 0 ? null : globalThis.__brokit_net_info(this._id);
        if (!info) return;
        this.localAddress = info.localAddress || undefined;
        this.localPort = info.localPort || undefined;
        this.localFamily = this.localAddress && family(this.localAddress);
        this.remoteAddress = info.remoteAddress || undefined;
        this.remotePort = info.remotePort || undefined;
        this.remoteFamily = this.remoteAddress && family(this.remoteAddress);
        if (info.attempted) this.autoSelectFamilyAttemptedAddresses = info.attempted;
    };

    // Why no address could be connected to: the one's error, or all of them.
    function unreached(failures) {
        var errors = failures.map(function(f) {
            var e = new Error('connect ' + (f.code || f.message) + ' ' + f.address + ':' + f.port);
            if (f.code) e.code = f.code;
            e.syscall = 'connect';
            e.address = f.address;
            e.port = f.port;
            return e;
        });
        if (errors.length === 1) return errors[0];
        var all = new AggregateError(errors);
        all.code = errors[0].code;
        return all;
    }

    // From here on the socket is the native handle `id`.
    Socket.prototype._attach = function(id, alreadyOpen) {
        var self = this;
        this._id = id;
        this.connecting = !alreadyOpen;
        this.pending = !alreadyOpen;
        this._active = Date.now();
        globalThis.__brokit_net_half_open(id);   // when to end is decided here
        if (this._unrefed) globalThis.__brokit_net_ref(id, false);
        if (alreadyOpen) this._refreshInfo();
        globalThis.__brokit_net_register(id, function(ev) { self._onwire(ev); });
        if (!this.isPaused()) this.read(0);
    };

    Socket.prototype._taken = function(err) {
        var cb = this._waiting;
        this._waiting = null;
        if (cb) cb(err);
    };

    Socket.prototype._onwire = function(ev) {
        this._active = Date.now();
        if (ev.type === 'data') {
            this.bytesRead += ev.data.length;
            if (!this.push(node.buffer(ev.data)) && this._id >= 0) globalThis.__brokit_net_pause(this._id, true);
        } else if (ev.type === 'drain') {
            this._taken();
        } else if (ev.type === 'connect') {
            this.connecting = false;
            this.pending = false;
            this._refreshInfo();
            this._connected(ev);
        } else if (ev.type === 'end') {
            this.push(null);
            this.read(0);      // ('end' comes though nobody reads, if nothing is left)
        } else if (ev.type === 'error') {
            var err = ev.failures ? unreached(ev.failures) : globalThis.__brokit_net_error(ev);
            if (ev.failures) {
                this._refreshInfo();
            } else if (this.connecting && ev.code === 'ENOTFOUND') {
                unknownName(err, this._host);
            } else if (this.connecting && ev.code && !ev.name) {
                err.syscall = 'connect';
                err.address = this._host;
                err.port = this._port;
                if (/^E[A-Z]+$/.test(ev.code)) err.message = 'connect ' + ev.code + ' ' + this._host + ':' + this._port;
            } else if (ev.code) {
                err.syscall = 'read';
            }
            this.connecting = false;
            this._error = err;
        } else if (ev.type === 'close') {
            globalThis.__brokit_net_unregister(this._id);
            this._id = -1;
            this.connecting = false;
            var failure = this._error || null;
            if (failure || ev.hadError) {
                this.destroy(failure || node.error(Error, 'ECONNRESET', 'read ECONNRESET'));
                this._taken(failure);
                return;
            }
            this._taken();
            // Both ways are done: the streams' own ends lead to 'close', once
            // what is buffered has been read.
            if (!this._readableState.ended) { this.push(null); this.read(0); }
        }
    };
    Socket.prototype._connected = function() {
        this.emit('connect');
        this.emit('ready');
    };

    Socket.prototype._read = function() {
        if (this._id >= 0) globalThis.__brokit_net_pause(this._id, false);
    };

    Socket.prototype._write = function(chunk, encoding, cb) {
        if (this._id < 0) {
            if (this.connecting) { this.once('connect', function() { this._write(chunk, encoding, cb); }); return; }
            var err = node.error(Error, 'EPIPE', this.pending ? 'write EPIPE: the socket is not connected' : 'write EPIPE');
            err.syscall = 'write';
            cb(err);
            return;
        }
        this._active = Date.now();
        this.bytesWritten += chunk.length;
        var state = globalThis.__brokit_net_write(this._id, chunk);
        if (state === 1) cb();
        else if (state === 2) this._waiting = cb;
        else { var gone = node.error(Error, 'EPIPE', 'write EPIPE'); gone.syscall = 'write'; cb(this._error || gone); }
    };
    Socket.prototype._writev = function(list, cb) {
        this._write(list.length === 1 ? list[0].chunk : Buffer.concat(list.map(function(e) { return e.chunk; })), 'buffer', cb);
    };
    Socket.prototype._final = function(cb) {
        if (this._id < 0) {
            if (this.connecting) this.once('connect', function() { this._final(cb); });
            else cb();
            return;
        }
        if (globalThis.__brokit_net_end(this._id) === true) cb();
        else this._waiting = cb;
    };

    Socket.prototype._destroy = function(err, cb) {
        var self = this, id = this._id;
        this.connecting = false;
        clearTimeout(this._idleTimer);
        this._idleTimer = null;
        if (id >= 0) {
            this._id = -1;
            globalThis.__brokit_net_unregister(id);
            globalThis.__brokit_net_close(id);
        }
        cb(err);
        // ('error', if there is one, has its turn first.)
        node.tick(function() {
            self.emit('close', !!err);
            if (self.server && self.server._gone) self.server._gone(self);
        });
    };
    Socket.prototype.destroySoon = function() {
        if (this.writable) this.end();
        if (this.writableFinished) this.destroy();
        else this.once('finish', this.destroy);
    };
    Socket.prototype.resetAndDestroy = function() { return this.destroy(); };

    // connect(port[, host][, cb]), connect(options[, cb])
    function connectArgs(args) {
        args = Array.prototype.slice.call(args);
        var cb = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
        var options = args[0] !== null && typeof args[0] === 'object' ? args[0]
            : isNaN(args[0]) ? { path: args[0] } : { port: args[0], host: args[1] };
        return { options: options, cb: cb };
    }

    Socket.prototype.connect = function() {
        var a = connectArgs(arguments), options = a.options, self = this;
        if (a.cb) this.once('connect', a.cb);
        if (options.path !== undefined && options.port === undefined) {
            throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'net: named pipes and Unix sockets are not supported');
        }
        var port = Number(options.port);
        if (!(port >= 0 && port < 65536)) {
            throw node.error(RangeError, 'ERR_SOCKET_BAD_PORT', 'Port should be >= 0 and < 65536. Received ' + String(options.port) + '.');
        }
        this._port = port;
        this._host = String(options.host || '127.0.0.1');
        if (options.localAddress !== undefined && options.localAddress !== null && !isIP(options.localAddress)) {
            throw node.error(TypeError, 'ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + options.localAddress);
        }
        if (options.timeout) this.setTimeout(options.timeout);
        this.connecting = true;
        if (typeof options.lookup === 'function' && !isIP(this._host)) lookUp(this, options);
        else begin(this, options);
        return this;
    };
    // `addresses`: what a lookup of the program's own gave.
    function begin(sock, options, addresses) {
        var id;
        try {
            id = sock._open(options, addresses);
        } catch (e) {
            sock.connecting = false;
            if (e.code === kDenied && !addresses) throw e;
            node.tick(function() { sock.destroy(e); });
            return;
        }
        sock._attach(id, false);
    }
    function lookUp(sock, options) {
        var only = options.family === 4 || options.family === 6 ? options.family : 0;
        var all = !only && apartOf(options) > 0;
        options.lookup(sock._host, { family: only, hints: options.hints || 0, all: all }, function(err, found, kind) {
            if (sock.destroyed || !sock.connecting) return;
            var list = err ? [] : Array.isArray(found) ? found : [{ address: found, family: kind }];
            if (err) sock.emit('lookup', err, undefined, undefined, sock._host);
            list.forEach(function(a) { sock.emit('lookup', null, a.address, a.family, sock._host); });
            var wrong = list.filter(function(a) { return !isIP(a.address); })[0];
            if (!err && wrong) err = node.error(TypeError, 'ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + wrong.address);
            if (!err && !list.length) {
                err = unknownName(node.error(Error, 'ENOTFOUND', ''), sock._host);
            }
            if (sock.destroyed) return;
            if (err) node.tick(function() { sock.destroy(err); });
            else begin(sock, options, list.map(function(a) { return a.address; }));
        });
    }

    // How long each address of a name is given before the next is tried too;
    // 0 when only the first is to be.
    var autoSelect = true, autoSelectTimeout = 250;
    function apartOf(options) {
        var on = options.autoSelectFamily === undefined ? autoSelect : options.autoSelectFamily;
        var ms = options.autoSelectFamilyAttemptTimeout;
        return !on || options.localAddress ? 0 : ms === undefined ? autoSelectTimeout : Math.max(10, ms | 0);
    }
    Socket.prototype._open = function(options, addresses) {
        var only = isIP(options.localAddress) || options.family;
        try {
            return globalThis.__brokit_net_tcp_connect(this._host, this._port, only === 4 || only === 6 ? only : 0, apartOf(options),
                options.localAddress || undefined, options.localPort || 0, addresses && addresses.join(','));
        } catch (e) {
            if (e.code === 'ENOTFOUND') unknownName(e, this._host);
            throw e;
        }
    };

    Socket.prototype.address = function() {
        this._refreshInfo();
        if (this.localAddress === undefined) return {};
        return { address: this.localAddress, port: this.localPort, family: family(this.localAddress) };
    };

    // 'timeout' after this long with nothing sent or received.
    Socket.prototype.setTimeout = function(ms, cb) {
        var self = this;
        this.timeout = ms;
        clearTimeout(this._idleTimer);
        this._idleTimer = null;
        if (typeof cb === 'function') {
            if (ms > 0) this.once('timeout', cb);
            else this.removeListener('timeout', cb);
        }
        if (!(ms > 0)) return this;
        this._active = Date.now();
        (function wait(left) {
            self._idleTimer = setTimeout(function() {
                var rest = ms - (Date.now() - self._active);
                if (rest > 0) { wait(rest); return; }
                self._active = Date.now();
                wait(ms);
                self.emit('timeout');
            }, left);
        })(ms);
        return this;
    };

    // (Small writes go at once and idle connections are the system's to keep.)
    Socket.prototype.setNoDelay = function() { return this; };
    Socket.prototype.setKeepAlive = function() { return this; };

    // Whether it keeps the program going by being open.
    function setRef(on) {
        return function() {
            this._unrefed = !on;
            if (this._id >= 0) globalThis.__brokit_net_ref(this._id, on);
            return this;
        };
    }
    Socket.prototype.ref = setRef(true);
    Socket.prototype.unref = setRef(false);

    // ── Server ───────────────────────────────────────────────────────────────

    function Server(options, connectionListener) {
        if (!(this instanceof Server)) return new Server(options, connectionListener);
        EventEmitter.call(this);
        if (typeof options === 'function') {
            connectionListener = options;
            options = {};
        }
        if (typeof connectionListener === 'function') this.on('connection', connectionListener);
        this._id = -1;
        this._open = new Set();
        this._closing = false;
        this.allowHalfOpen = !!(options && options.allowHalfOpen);
        this.listening = false;
        this.maxConnections = undefined;
        this._address = null;
    }
    node.inherits(Server, EventEmitter);

    var kWhyNot = { EADDRINUSE: 'address already in use', EADDRNOTAVAIL: 'address not available', EACCES: 'permission denied' };

    // What listen() failed with, as Node says it.
    function notListening(e, host, port) {
        host = host || '127.0.0.1';
        if (e.code === 'ENOTFOUND') return unknownName(e, host);
        e.message = 'listen ' + (e.code ? e.code + ': ' : '') + (kWhyNot[e.code] || e.message) + ' ' + host + ':' + port;
        e.syscall = 'listen';
        e.address = host;
        e.port = port;
        return e;
    }

    // listen(port[, host][, backlog][, cb]), listen(options[, cb])
    Server.prototype.listen = function() {
        var args = Array.prototype.slice.call(arguments), self = this;
        var cb = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
        var port = args[0], host = typeof args[1] === 'string' ? args[1] : undefined, signal, only6 = false;
        if (port !== null && typeof port === 'object') { host = port.host; signal = port.signal; only6 = !!port.ipv6Only; port =port.path !== undefined && port.port === undefined ? port.path : port.port; }
        if (typeof port === 'string' && isNaN(port)) {
            throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'net: named pipes and Unix sockets are not supported');
        }
        port = port === undefined || port === null ? 0 : Number(port);
        if (!(port >= 0 && port < 65536)) {
            throw node.error(RangeError, 'ERR_SOCKET_BAD_PORT', 'options.port should be >= 0 and < 65536. Received ' + String(args[0]) + '.');
        }
        if (this.listening) {
            throw node.error(Error, 'ERR_SERVER_ALREADY_LISTEN', 'Listen method has been called more than once without closing.');
        }
        if (cb) this.once('listening', cb);

        try {
            this._id = globalThis.__brokit_net_tcp_listen(port, host === undefined || host === null ? undefined : String(host), only6);
        } catch (e) {
            if (e.code === kDenied) throw e;
            notListening(e, host, port);
            node.tick(function() { self.emit('error', e); });
            return this;
        }
        this.listening = true;
        this._closing = false;
        var info = globalThis.__brokit_net_info(this._id);
        this._address = info ? { address: info.localAddress, family: family(info.localAddress), port: info.localPort } : null;
        globalThis.__brokit_net_register(this._id, function(ev) { self._onwire(ev); });
        if (this._unrefed) globalThis.__brokit_net_ref(this._id, false);
        if (signal) {
            if (signal.aborted) node.tick(function() { self.close(); });
            else signal.addEventListener('abort', function() { self.close(); }, { once: true });
        }
        node.tick(function() { if (self.listening) self.emit('listening'); });
        return this;
    };

    Server.prototype._accepted = function() { return new Socket({ allowHalfOpen: this.allowHalfOpen }); };

    Server.prototype._onwire = function(ev) {
        if (ev.type === 'accept') {
            if (this.maxConnections !== undefined && this._open.size >= this.maxConnections) {
                globalThis.__brokit_net_close(ev.connId);
                this.emit('drop', { remoteAddress: ev.address, remotePort: ev.port });
                return;
            }
            var sock = this._accepted();
            sock.server = this;
            this._open.add(sock);
            sock._attach(ev.connId, true);
            this.emit('connection', sock);
        } else if (ev.type === 'error') {
            this.emit('error', globalThis.__brokit_net_error(ev));
        } else if (ev.type === 'close') {
            globalThis.__brokit_net_unregister(this._id);
            this._id = -1;
            this.listening = false;
            this._address = null;
            this._closing = true;
            this._gone(null);
        }
    };
    // 'close' is when the port is given up and the last connection is gone.
    Server.prototype._gone = function(sock) {
        if (sock) this._open.delete(sock);
        if (!this._closing || this._id >= 0 || this._open.size) return;
        this._closing = false;
        this.emit('close');
    };

    Server.prototype.close = function(cb) {
        var self = this;
        if (this._id < 0) {
            if (typeof cb === 'function') {
                if (this._closing) this.once('close', cb);
                else node.tick(function() { cb.call(self, node.error(Error, 'ERR_SERVER_NOT_RUNNING', 'Server is not running.')); });
            }
            return this;
        }
        if (typeof cb === 'function') this.once('close', cb);
        this.listening = false;
        globalThis.__brokit_net_close(this._id);
        return this;
    };
    if (Symbol.asyncDispose) {
        Server.prototype[Symbol.asyncDispose] = function() {
            var self = this;
            return new Promise(function(resolve) { self.close(function() { resolve(); }); });
        };
    }

    Server.prototype.address = function() { return this._address; };
    Server.prototype.getConnections = function(cb) {
        var n = this._open.size;
        node.tick(function() { cb(null, n); });
        return this;
    };
    Server.prototype.ref = setRef(true);
    Server.prototype.unref = setRef(false);

    // ── Module surface ───────────────────────────────────────────────────────

    function connect() {
        var a = connectArgs(arguments), sock = new Socket(a.options);
        return a.cb ? sock.connect(a.options, a.cb) : sock.connect(a.options);
    }

    function isIPv4(s) {
        return typeof s === 'string' && /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?!$)|$)){4}$/.test(s);
    }

    function isIPv6(s) {
        if (typeof s !== 'string' || s.indexOf(':') < 0) return false;
        s = s.replace(/%[0-9a-zA-Z._~-]+$/, '');
        var tail = /^(.*:)([^:]*\..*)$/.exec(s);
        if (tail) {
            if (!isIPv4(tail[2])) return false;
            s = tail[1] + '0:0';
        }
        var halves = s.split('::');
        if (halves.length > 2) return false;
        var groups = halves.join(':').split(':').filter(function(g, i, all) { return g !== '' || (halves.length === 1); });
        if (!groups.every(function(g) { return /^[0-9a-fA-F]{1,4}$/.test(g); })) return false;
        return halves.length === 2 ? groups.length < 8 && !/^:[^:]|[^:]:$/.test(s) : groups.length === 8;
    }

    function isIP(s) { return isIPv4(s) ? 4 : (isIPv6(s) ? 6 : 0); }

    globalThis.__brokit_modules['net'] = {
        Socket: Socket,
        Stream: Socket,
        Server: Server,
        createServer: function(options, connectionListener) { return new Server(options, connectionListener); },
        createConnection: connect,
        connect: connect,
        isIP: isIP,
        isIPv4: isIPv4,
        isIPv6: isIPv6,
        getDefaultAutoSelectFamily: function() { return autoSelect; },
        setDefaultAutoSelectFamily: function(on) {
            if (typeof on !== 'boolean') throw node.badArg('value', 'boolean', on);
            autoSelect = on;
        },
        getDefaultAutoSelectFamilyAttemptTimeout: function() { return autoSelectTimeout; },
        setDefaultAutoSelectFamilyAttemptTimeout: function(ms) {
            if (!(ms >= 1)) throw node.outOfRange('value', '>= 1', ms);
            autoSelectTimeout = Math.max(10, Math.floor(ms));
        }
    };
    node.defer(globalThis.__brokit_modules['net'], 'BlockList SocketAddress', 'node_net_addresses');
    Object.defineProperty(globalThis.__brokit_modules['net'], '__connectArgs', { value: connectArgs });
    Object.defineProperty(globalThis.__brokit_modules['net'], '__notListening', { value: notListening });

    // In a worker of a cluster, listen() is the primary's to do: reading the
    // module sees to that. (It may be what is reading this one.)
    if (globalThis.process && globalThis.process.env.NODE_UNIQUE_ID !== undefined && globalThis.process.send) {
        void globalThis.__brokit_modules['cluster'];
    }
})();
