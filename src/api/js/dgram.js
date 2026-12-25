// Node's `dgram`: UDP sockets over the native __brokit_net_* bindings
// (net.cpp, net_udp.cpp), told of through the drain registry of net.js.
//
// bind() without a host takes 127.0.0.1 (::1 for udp6), the safe default:
// '0.0.0.0', or '::' for both families, receives from the network, multicast
// too. send() lets the kernel drop a datagram it has no room for, as UDP does.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var EventEmitter = node('events');
    var Buffer = globalThis.Buffer;

    function notRunning() { return node.error(Error, 'ERR_SOCKET_DGRAM_NOT_RUNNING', 'Not running'); }

    function portOf(port, name, zero) {
        var n = typeof port === 'string' && port.trim() !== '' ? Number(port) : port;
        if (typeof n !== 'number' || n !== n >>> 0 || n > 65535 || (n === 0 && !zero)) {
            throw node.error(RangeError, 'ERR_SOCKET_BAD_PORT', name + ' should be ' + (zero ? '>= 0' : '> 0') + ' and < 65536. Received ' + String(port) + '.');
        }
        return n;
    }

    // One datagram's bytes, or several pieces' together.
    function bytesOf(data, name) {
        if (typeof data === 'string') return Buffer.from(data);
        if (data && (ArrayBuffer.isView(data) || data instanceof ArrayBuffer)) return node.buffer(data);
        throw node.badArg(name, 'of type string or an instance of Buffer, TypedArray, or DataView', data);
    }

    function Socket(type, listener) {
        if (!(this instanceof Socket)) return new Socket(type, listener);
        EventEmitter.call(this);
        var options = type && typeof type === 'object' ? type : {};
        if (type && typeof type === 'object') type = options.type;
        if (type !== 'udp4' && type !== 'udp6') {
            throw node.error(TypeError, 'ERR_SOCKET_BAD_TYPE', 'Bad socket type specified. Valid types are: udp4, udp6');
        }
        this.type = type;
        this._id = globalThis.__brokit_net_udp_open(type === 'udp6');
        this._bound = false;
        this._closed = false;
        this._remote = null;        // what connect() named
        this._options = options;
        this._lookup = options.lookup || null;
        if (typeof listener === 'function') this.on('message', listener);

        var self = this;
        globalThis.__brokit_net_register(this._id, function(ev) { self._onwire(ev); });
        if (options.reuseAddr || options.reusePort) this._set('reuse', 1);
        if (options.recvBufferSize) this._set('recvBuffer', options.recvBufferSize);
        if (options.sendBufferSize) this._set('sendBuffer', options.sendBufferSize);
        if (options.signal) {
            var stop = function() { if (!self._closed) self.close(); };
            if (options.signal.aborted) node.tick(stop);
            else {
                options.signal.addEventListener('abort', stop, { once: true });
                this.once('close', function() { options.signal.removeEventListener('abort', stop); });
            }
        }
    }
    node.inherits(Socket, EventEmitter);

    Socket.prototype._onwire = function(ev) {
        if (ev.type === 'message') {
            var from = this._remote;
            // (A connected socket hears its peer alone.)
            if (from && (from.port !== ev.port || from.address !== ev.address)) return;
            var blocked = this._options.receiveBlockList;
            if (blocked && blocked.check(ev.address, ev.family.toLowerCase())) return;
            this.emit('message', node.buffer(ev.data), { address: ev.address, family: ev.family, port: ev.port, size: ev.data.length });
        } else if (ev.type === 'error') {
            this.emit('error', globalThis.__brokit_net_error(ev));
        } else if (ev.type === 'close') {
            globalThis.__brokit_net_unregister(this._id);
            this._id = -1;
            this._closed = true;
            this.emit('close');
        }
    };

    Socket.prototype._open = function() {
        if (this._closed || this._id < 0) throw notRunning();
    };
    Socket.prototype._set = function(name, a, b, c) {
        this._open();
        return globalThis.__brokit_net_udp_option(this._id, name, a, b, c);
    };

    Socket.prototype.bind = function(port, host, cb) {
        if (port && typeof port === 'object') {
            if (port.fd !== undefined) throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'bind() of a file descriptor is not supported');
            cb = host;
            host = port.address;
            port = port.port;
        }
        if (typeof port === 'function') { cb = port; port = 0; host = undefined; }
        if (typeof host === 'function') { cb = host; host = undefined; }
        this._open();
        if (this._bound) throw node.error(Error, 'ERR_SOCKET_ALREADY_BOUND', 'Socket is already bound');
        port = port === undefined || port === null ? 0 : portOf(port, 'Port', true);
        if (typeof cb === 'function') this.once('listening', cb);

        var self = this, failed = null;
        try {
            if (this.type === 'udp6' && host === '::') this._set('v6only', this._options.ipv6Only ? 1 : 0);
            // (Without a host the native side binds loopback.)
            if (!host) globalThis.__brokit_net_udp_bind(this._id, port);
            else globalThis.__brokit_net_udp_bind(this._id, port, String(host));
            this._bound = true;
        } catch (err) {
            // What the access gate refuses is thrown, as net's servers do.
            if (err && err.code === 'ERR_ACCESS_DENIED') throw err;
            failed = err;
        }
        if (failed) {
            failed.syscall = 'bind';
            failed.address = host || (this.type === 'udp6' ? '::1' : '127.0.0.1');
            failed.port = port;
        }
        node.tick(function() {
            if (self._closed) return;
            if (failed) self.emit('error', failed);
            else self.emit('listening');
        });
        return this;
    };

    // send(msg[, offset, length][, port][, address][, callback]); of a
    // connected socket without the port and the address.
    Socket.prototype.send = function(data, offset, length, port, address, cb) {
        var sliced;
        if (this._remote) {
            sliced = typeof length === 'number';
            cb = sliced ? port : offset;
            if (typeof cb !== 'function') cb = undefined;
            if ((sliced ? address : length) !== undefined && typeof (sliced ? address : length) !== 'function') {
                throw node.error(Error, 'ERR_SOCKET_DGRAM_IS_CONNECTED', 'Already connected');
            }
            port = this._remote.port;
            address = this._remote.address;
        } else {
            sliced = !!address || (!!port && typeof port !== 'function');
            if (!sliced) {
                cb = port;
                port = offset;
                address = length;
            }
        }
        if (typeof address === 'function') { cb = address; address = undefined; }
        if (typeof cb !== 'function') cb = undefined;
        this._open();

        var bytes;
        if (Array.isArray(data)) bytes = Buffer.concat(data.map(function(piece) { return bytesOf(piece, 'buffer list arguments'); }));
        else bytes = bytesOf(data, 'buffer');
        if (sliced) {
            if (offset > bytes.length) throw node.error(RangeError, 'ERR_BUFFER_OUT_OF_BOUNDS', '"offset" is outside of buffer bounds');
            if (offset + length > bytes.length) throw node.error(RangeError, 'ERR_BUFFER_OUT_OF_BOUNDS', '"length" is outside of buffer bounds');
            bytes = bytes.subarray(offset, offset + length);
        }
        port = portOf(port, 'Port', false);
        if (address !== undefined && address !== null && typeof address !== 'string') throw node.badArg('address', 'of type string', address);

        var ok = globalThis.__brokit_net_udp_send(this._id, bytes, port, address || (this.type === 'udp6' ? '::1' : '127.0.0.1'));
        if (ok === 'ENOTFOUND') {
            var self = this, unknown = globalThis.__brokit_net_unknown_name(node.error(Error, 'ENOTFOUND', ''), address);
            node.tick(function() {
                if (cb) cb(unknown);
                else self.emit('error', unknown);
            });
            return;
        }
        if (cb) node.tick(function() {
            if (ok) cb(null, bytes.length);
            else cb(node.error(Error, 'ENOBUFS', 'send ENOBUFS ' + address + ':' + port));
        });
    };
    Socket.prototype.sendto = function(data, offset, length, port, address, cb) { return this.send(data, offset, length, port, address, cb); };

    // Each datagram goes to the peer from here on, and only its are heard.
    Socket.prototype.connect = function(port, address, cb) {
        if (typeof address === 'function') { cb = address; address = undefined; }
        port = portOf(port, 'Port', false);
        this._open();
        if (this._remote || this._joining) throw node.error(Error, 'ERR_SOCKET_DGRAM_IS_CONNECTED', 'Already connected');
        if (typeof cb === 'function') this.once('connect', cb);
        var self = this, family = this.type === 'udp6' ? 6 : 4;
        address = address || (family === 6 ? '::1' : '127.0.0.1');
        this._joining = true;
        (this._lookup || node('dns').lookup)(address, { family: family }, function(err, found) {
            self._joining = false;
            if (self._closed) return;
            if (err) {
                if (typeof cb === 'function') { self.removeListener('connect', cb); cb(err); }
                else self.emit('error', err);
                return;
            }
            self._remote = { address: found, port: port };
            self.emit('connect');
        });
    };
    Socket.prototype.disconnect = function() {
        if (!this._remote) throw node.error(Error, 'ERR_SOCKET_DGRAM_NOT_CONNECTED', 'Not connected');
        this._remote = null;
    };
    Socket.prototype.remoteAddress = function() {
        this._open();
        if (!this._remote) throw node.error(Error, 'ERR_SOCKET_DGRAM_NOT_CONNECTED', 'Not connected');
        return { address: this._remote.address, port: this._remote.port, family: this.type === 'udp6' ? 'IPv6' : 'IPv4' };
    };

    Socket.prototype.close = function(cb) {
        if (typeof cb === 'function') this.once('close', cb);
        this._open();
        this._closed = true;
        globalThis.__brokit_net_close(this._id);
        return this;
    };
    if (Symbol.asyncDispose) {
        Socket.prototype[Symbol.asyncDispose] = function() {
            var self = this;
            return self._closed ? Promise.resolve() : new Promise(function(resolve) { self.close(resolve); });
        };
    }

    Socket.prototype.address = function() {
        this._open();
        var info = globalThis.__brokit_net_info(this._id);
        return { address: info.localAddress, port: info.localPort, family: this.type === 'udp6' ? 'IPv6' : 'IPv4' };
    };

    // ── Options ──────────────────────────────────────────────────────────────

    function hops(name, option, least) {
        return function(ttl) {
            if (typeof ttl !== 'number') throw node.badArg('ttl', 'of type number', ttl);
            if (!(ttl >= least && ttl <= 255)) throw node.error(Error, 'EINVAL', name + ' EINVAL');
            this._set(option, ttl);
            return ttl;
        };
    }
    Socket.prototype.setTTL = hops('setTTL', 'ttl', 1);
    Socket.prototype.setMulticastTTL = hops('setMulticastTTL', 'multicastTtl', 0);
    Socket.prototype.setMulticastLoopback = function(on) { this._set('multicastLoop', on ? 1 : 0); return on; };
    Socket.prototype.setMulticastInterface = function(address) {
        if (typeof address !== 'string') throw node.badArg('interfaceAddress', 'of type string', address);
        this._set('multicastInterface', address);
    };
    Socket.prototype.setBroadcast = function(on) {
        this._open();
        globalThis.__brokit_net_set_broadcast(this._id, !!on);
    };

    function membership(option, sourced) {
        return function(source, group, local) {
            if (!sourced) { local = group; group = source; source = undefined; }
            else if (!source) throw node.badArg('sourceAddress', 'of type string', source);
            if (!group) throw node.error(TypeError, 'ERR_MISSING_ARGS', 'The "multicastAddress" argument must be specified');
            // (A socket not bound yet is bound as bind() would: to loopback. One
            // that is to hear the network was bound to '0.0.0.0' or '::'.)
            if (!this._bound) this.bind(0);
            this._set(option, String(group), local, source);
        };
    }
    Socket.prototype.addMembership = membership('join', false);
    Socket.prototype.dropMembership = membership('leave', false);
    Socket.prototype.addSourceSpecificMembership = membership('join', true);
    Socket.prototype.dropSourceSpecificMembership = membership('leave', true);

    [['Recv', 'recvBuffer'], ['Send', 'sendBuffer']].forEach(function(pair) {
        Socket.prototype['get' + pair[0] + 'BufferSize'] = function() { return this._set(pair[1]); };
        Socket.prototype['set' + pair[0] + 'BufferSize'] = function(size) {
            if (typeof size !== 'number' || !(size > 0) || size !== size >>> 0) throw node.error(TypeError, 'ERR_SOCKET_BAD_BUFFER_SIZE', 'Buffer size must be a positive integer');
            this._set(pair[1], size);
        };
    });
    // (A datagram is handed to the kernel at once, or dropped.)
    Socket.prototype.getSendQueueSize = Socket.prototype.getSendQueueCount = function() { return 0; };

    Socket.prototype.ref = function() {
        if (this._id >= 0) globalThis.__brokit_net_ref(this._id, true);
        return this;
    };
    Socket.prototype.unref = function() {
        if (this._id >= 0) globalThis.__brokit_net_ref(this._id, false);
        return this;
    };

    globalThis.__brokit_modules['dgram'] = {
        createSocket: function(options, listener) { return new Socket(options, listener); },
        Socket: Socket
    };
})();
