// The rest of Node's `tls`, run after node_tls.js: TLS spoken here, over any
// Duplex, with the sessions of tls_session.h. Servers are made of it, and the
// client connections node_tls.js's way cannot make: those that offer a
// protocol other than http/1.1, name the versions they take, or go over a
// stream that is not a net.Socket.
//
// A server reads the client's first message before its session is opened, to
// choose the certificate by the name in it (SNI) and the protocol by the list
// in it (ALPN). TLS 1.2 is the lowest version there is.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var net = node('net');
    var tls = globalThis.__brokit_modules['tls'];
    var TLSSocket = tls.TLSSocket, SecureContext = tls.SecureContext;
    var Buffer = globalThis.Buffer;
    var error = node.error;

    // ── Certificates and keys ────────────────────────────────────────────────

    // Every certificate in PEM text, as DER.
    function certificatesOf(text) {
        var out = [];
        String(text || '').replace(/-----BEGIN (?:X509 |TRUSTED )?CERTIFICATE-----([^-]+)-----END/g, function(all, body) {
            out.push(Buffer.from(body.replace(/\s+/g, ''), 'base64'));
            return all;
        });
        return out;
    }

    function versionOf(name, otherwise) {
        if (name === undefined || name === null) return otherwise;
        var known = { 'TLSv1': 2, 'TLSv1.1': 2, 'TLSv1.2': 2, 'TLSv1.3': 3 }[name];
        if (!known) throw error(TypeError, 'ERR_TLS_INVALID_PROTOCOL_VERSION', '"' + name + '" is not a valid TLS protocol version');
        return known;
    }

    var collected = typeof globalThis.FinalizationRegistry === 'function'
        ? new globalThis.FinalizationRegistry(function(id) { globalThis.__brokit_tls_forget(id); }) : null;

    // The library's form of a SecureContext, made once for each side.
    function credentialsOf(context, client) {
        var kept = client ? '_asClient' : '_asServer';
        if (context[kept] !== undefined) return context[kept];
        var chain = certificatesOf(context.cert), key;
        if (chain.length && context.key) {
            key = node('crypto').createPrivateKey({ key: context.key, passphrase: context.passphrase }).export({ type: 'pkcs8', format: 'der' });
        }
        if (!client && !key) throw error(Error, 'ERR_SSL_NO_SUITABLE_CERTIFICATE', 'tls: a server needs a `cert` and its `key`');
        var one = /^TLSv1_([23])_/.exec(context.secureProtocol || '');
        var min = one ? +one[1] : versionOf(context.minVersion || tls.DEFAULT_MIN_VERSION, 2);
        var max = one ? +one[1] : versionOf(context.maxVersion || tls.DEFAULT_MAX_VERSION, 3);
        if (min > max) throw error(TypeError, 'ERR_TLS_INVALID_PROTOCOL_VERSION', 'tls: minVersion is above maxVersion');
        var id = globalThis.__brokit_tls_credentials(key ? chain : [], key, min, max, client);
        Object.defineProperty(context, kept, { value: id, configurable: true });
        if (collected) collected.register(context, id);
        return id;
    }

    function contextOf(options) {
        var given = options.secureContext;
        if (given) return given.context || given;
        return new SecureContext(options);
    }

    var REASONS = {
        DEPTH_ZERO_SELF_SIGNED_CERT: 'self-signed certificate',
        SELF_SIGNED_CERT_IN_CHAIN: 'self-signed certificate in certificate chain',
        UNABLE_TO_GET_ISSUER_CERT: 'unable to get issuer certificate',
        UNABLE_TO_GET_ISSUER_CERT_LOCALLY: 'unable to get local issuer certificate',
        UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'unable to verify the first certificate',
        CERT_HAS_EXPIRED: 'certificate has expired',
        CERT_NOT_YET_VALID: 'certificate is not yet valid',
        INVALID_PURPOSE: 'unsupported certificate purpose',
        CERT_REJECTED: 'certificate rejected'
    };

    // ── Protocol names ───────────────────────────────────────────────────────

    // A list of names, or the bytes ALPN writes them in.
    function protocolsOf(value) {
        if (!value) return [];
        if (Array.isArray(value)) return value.map(function(p) { return typeof p === 'string' ? p : node.buffer(p).toString('latin1'); });
        var bytes = node.buffer(value), out = [];
        for (var at = 0; at < bytes.length; at += bytes[at] + 1) out.push(bytes.toString('latin1', at + 1, at + 1 + bytes[at]));
        return out;
    }

    // What a client's first message asks for: { servername, protocols }, null
    // while it has not all come, or {} for what is no such message (the
    // library then says what is wrong with it).
    function readHello(bytes) {
        var parts = [], have = 0, at = 0, need = 4, message;
        for (;;) {
            if (bytes.length > at && bytes[at] !== 22) return {};
            if (bytes.length < at + 5) return null;
            var size = bytes.readUInt16BE(at + 3);
            if (size === 0 || size > 16384 + 256) return {};
            if (bytes.length < at + 5 + size) return null;
            parts.push(bytes.subarray(at + 5, at + 5 + size));
            have += size;
            at += 5 + size;
            if (have < 4) continue;
            message = parts.length === 1 ? parts[0] : Buffer.concat(parts);
            if (message[0] !== 1) return {};
            need = 4 + message.readUIntBE(1, 3);
            if (need > 131072) return {};
            if (have >= need) break;
        }
        try {
            var p = 4 + 2 + 32;
            p += 1 + message[p];
            p += 2 + message.readUInt16BE(p);
            p += 1 + message[p];
            var out = { protocols: [] };
            if (p + 2 > need) return out;
            var end = Math.min(need, p + 2 + message.readUInt16BE(p));
            p += 2;
            while (p + 4 <= end) {
                var kind = message.readUInt16BE(p), body = message.subarray(p + 4, p + 4 + message.readUInt16BE(p + 2));
                p += 4 + body.length;
                if (kind === 0 && body.length > 5 && body[2] === 0) out.servername = body.toString('latin1', 5, 5 + body.readUInt16BE(3)).toLowerCase();
                else if (kind === 16) out.protocols = protocolsOf(body.subarray(2));
            }
            return out;
        } catch (e) {
            return {};
        }
    }

    // ── A socket with a session ──────────────────────────────────────────────

    // `server`, for one a tls.Server accepted, has the names' contexts.
    function SessionSocket(under, options, isServer, server) {
        TLSSocket.call(this, null, Object.assign({}, options, { isServer: false }));
        this._isServer = isServer;
        this._session = -1;
        this._secured = false;
        this._heard = null;         // of the client's first message
        this._choosing = false;
        this._peerDone = false;
        this._later = null;         // the write or end that waits for the handshake
        this._about = null;
        this._contexts = server || null;
        this.connecting = false;
        this.pending = false;
        if (under) this._ride(under);
    }
    node.inherits(SessionSocket, TLSSocket);

    Object.defineProperty(SessionSocket.prototype, 'readyState', {
        get: function() {
            if (this.connecting) return 'opening';
            return this.readable && this.writable ? 'open' : this.readable ? 'readOnly' : this.writable ? 'writeOnly' : 'closed';
        }, configurable: true
    });

    SessionSocket.prototype._ride = function(under) {
        var self = this;
        this._under = under;
        under._over = this;
        this._refreshInfo();
        under.on('data', function(chunk) { self._hear(chunk); });
        under.on('end', function() { self._silence(); });
        under.on('error', function(err) { self.destroy(err); });
        under.on('close', function() {
            self._silence();
            self._taken();
        });
        if (this._unrefed && under.unref) under.unref();
        if (under.isPaused && under.isPaused()) under.resume();
    };

    SessionSocket.prototype._refreshInfo = function() {
        var under = this._under, self = this;
        if (!under) return;
        if (under._refreshInfo) under._refreshInfo();
        ['localAddress', 'localPort', 'localFamily', 'remoteAddress', 'remotePort', 'remoteFamily'].forEach(function(name) {
            if (under[name] !== undefined) self[name] = under[name];
        });
    };

    // A connection that cannot go on; what is left to send (the alert that
    // says why) goes first.
    SessionSocket.prototype._fail = function(err) {
        this._linger = true;
        this.destroy(err);
    };

    SessionSocket.prototype._send = function(wire) {
        var under = this._under;
        return !wire || !under || under.destroyed || !under.writable || under.write(wire);
    };

    SessionSocket.prototype._hear = function(chunk) {
        if (this.destroyed) return;
        this._active = Date.now();
        if (this._session >= 0) {
            this._feed(chunk);
        } else if (this._isServer) {
            this._heard = this._heard ? Buffer.concat([this._heard, chunk]) : chunk;
            if (!this._choosing) this._readHello();
        }
    };

    SessionSocket.prototype._feed = function(chunk) {
        var got = globalThis.__brokit_tls_feed(this._session, chunk);
        this._send(got.wire);
        if (got.open && !this._secured) {
            this._secured = true;
            this._opened();
            if (this.destroyed) return;
        }
        if (got.data) {
            this.bytesRead += got.data.length;
            if (!this.push(node.buffer(got.data)) && this._under) this._under.pause();
            if (this.destroyed) return;
        }
        if (got.ended) this._silence();
        if (got.error) this._fail(error(Error, 'ERR_SSL_PROTOCOL_ERROR', got.error));
    };

    // Nothing more will come.
    SessionSocket.prototype._silence = function() {
        if (this._peerDone || this.destroyed) return;
        this._peerDone = true;
        if (!this._secured) {
            this.destroy(error(Error, 'ECONNRESET', this._isServer ? 'socket hang up'
                : 'Client network socket disconnected before secure TLS connection was established'));
            return;
        }
        this.push(null);
        this.read(0);
    };

    // The server's side: whom does the client want, and what does it speak?
    SessionSocket.prototype._readHello = function() {
        var hello = readHello(this._heard), self = this, options = this._tls;
        if (hello === null) return;
        this._choosing = true;
        this.servername = hello.servername || false;
        var asked = false;
        function chosen(err, context) {
            if (asked || self.destroyed) return;
            asked = true;
            if (err) { self._fail(err); return; }
            try {
                self._start(hello, context ? context.context || context : null);
            } catch (e) {
                self._fail(e);
            }
        }
        if (hello.servername && typeof options.SNICallback === 'function') {
            try { options.SNICallback(hello.servername, chosen); } catch (e) { chosen(e); }
        } else {
            chosen(null, hello.servername && this._contexts ? this._contexts._contextFor(hello.servername) : null);
        }
    };

    SessionSocket.prototype._start = function(hello, context) {
        var options = this._tls, theirs = hello.protocols || [], ours = protocolsOf(options.ALPNProtocols), one;
        if (theirs.length && (ours.length || typeof options.ALPNCallback === 'function')) {
            if (typeof options.ALPNCallback === 'function') {
                one = options.ALPNCallback.call(this, { servername: hello.servername || '', protocols: theirs.slice() });
                if (one !== undefined && theirs.indexOf(one) < 0) {
                    throw error(TypeError, 'ERR_TLS_ALPN_CALLBACK_INVALID_RESULT', 'ALPN callback returned a value (' + one +
                        ') that did not match any of the client\'s offered protocols (' + theirs.join(', ') + ')');
                }
            } else {
                one = ours.filter(function(p) { return theirs.indexOf(p) >= 0; })[0];
            }
            if (one === undefined) {
                this._send(Buffer.from([21, 3, 3, 0, 2, 2, 120]));      // the alert no_application_protocol
                throw error(Error, 'ERR_SSL_NO_APPLICATION_PROTOCOL', 'tls: no application protocol in common');
            }
        }
        this._context = context || contextOf(options);
        this._session = globalThis.__brokit_tls_open(credentialsOf(this._context, false), one === undefined ? [] : [one], !!options.requestCert, '');
        var heard = this._heard;
        this._heard = null;
        this._feed(heard);
    };

    // The client's side, once `under` is connected.
    SessionSocket.prototype._greet = function() {
        var options = this._tls;
        this._refreshInfo();
        try {
            this._context = contextOf(options);
            this._session = globalThis.__brokit_tls_open(credentialsOf(this._context, true), protocolsOf(options.ALPNProtocols), false,
                this.servername || '');
        } catch (e) {
            this.destroy(e);
            return;
        }
        this._feed();
    };

    function mustBeGood(options) {
        return options.rejectUnauthorized !== false && globalThis.process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0';
    }

    // What is wrong with the other side's certificate, or null.
    SessionSocket.prototype._judge = function() {
        var options = this._tls;
        var code = globalThis.__brokit_tls_verify(this._about.chain, certificatesOf(this._context.ca), '', this._isServer);
        if (code) return error(Error, code, REASONS[code] || code);
        if (this._isServer) return null;
        var check = options.checkServerIdentity || tls.checkServerIdentity;
        return check(this.servername || this._host, this.getPeerCertificate(true)) || null;
    };

    SessionSocket.prototype._opened = function() {
        var options = this._tls, wrong = null;
        this._about = globalThis.__brokit_tls_about(this._session);
        this.alpnProtocol = this._about.alpn || false;
        if (!this._isServer || options.requestCert) {
            wrong = this._judge();
            this.authorized = !wrong;
            if (wrong) this.authorizationError = this._isServer ? wrong.code : wrong.code || wrong.message;
            if (wrong && mustBeGood(options)) { this._fail(wrong); return; }
        }
        this.emit('secure');
        if (!this._isServer && !this.destroyed) this.emit('secureConnect');
        var later = this._later;
        this._later = null;
        if (later && !this.destroyed) later();
    };

    SessionSocket.prototype._read = function() {
        var under = this._under;
        if (under && !under.destroyed && under.isPaused()) under.resume();
    };

    SessionSocket.prototype._write = function(chunk, encoding, cb) {
        var self = this, under = this._under, wire;
        if (!this._secured) {
            this._later = function() { self._write(chunk, encoding, cb); };
            return;
        }
        if (!under || under.destroyed || !under.writable) {
            var gone = error(Error, 'EPIPE', 'write EPIPE');
            gone.syscall = 'write';
            cb(gone);
            return;
        }
        this._active = Date.now();
        this.bytesWritten += chunk.length;
        try {
            wire = globalThis.__brokit_tls_write(this._session, chunk);
        } catch (e) {
            cb(e);
            return;
        }
        if (this._send(wire)) { cb(); return; }
        this._waiting = cb;
        under.once('drain', function() { self._active = Date.now(); self._taken(); });
    };

    SessionSocket.prototype._final = function(cb) {
        var self = this, under = this._under;
        if (!this._secured && under && !under.destroyed) {
            this._later = function() { self._final(cb); };
            return;
        }
        if (!under || under.destroyed) { cb(); return; }
        this._send(globalThis.__brokit_tls_end(this._session));
        under.end(function() { cb(); });
    };

    SessionSocket.prototype._destroy = function(err, cb) {
        var under = this._under;
        this._under = null;
        clearTimeout(this._handshakeTimer);
        if (this._session >= 0) globalThis.__brokit_tls_free(this._session);
        this._session = -1;
        this._later = null;
        if (err) this._taken(err);
        if (under && !under.destroyed) {
            if (!this._linger || under.connecting) {
                under.destroy();
            } else if (typeof under.destroySoon === 'function') {
                under.destroySoon();
            } else {
                under.end(function() { under.destroy(); });
            }
        }
        net.Socket.prototype._destroy.call(this, err, cb);
    };

    ['ref', 'unref'].forEach(function(name) {
        SessionSocket.prototype[name] = function() {
            this._unrefed = name === 'unref';
            if (this._under && this._under[name]) this._under[name]();
            return this;
        };
    });

    // ── What was agreed on ───────────────────────────────────────────────────

    function legacy(der) { return new (node('crypto').X509Certificate)(der).toLegacyObject(); }

    SessionSocket.prototype.getPeerCertificate = function(detailed) {
        var list = this._about ? this._about.chain : [];
        if (!list.length) return this._about ? {} : null;
        if (!detailed) return legacy(list[0]);
        list = list.map(legacy);
        list.forEach(function(cert, i) { cert.issuerCertificate = list[i + 1] || cert; });
        return list[0];
    };
    SessionSocket.prototype.getPeerX509Certificate = function() {
        var list = this._about ? this._about.chain : [];
        return list.length ? new (node('crypto').X509Certificate)(list[0]) : undefined;
    };
    SessionSocket.prototype.getCertificate = function() {
        var own = this._context ? certificatesOf(this._context.cert) : [];
        return own.length ? legacy(own[0]) : {};
    };
    SessionSocket.prototype.getX509Certificate = function() {
        var own = this._context ? certificatesOf(this._context.cert) : [];
        return own.length ? new (node('crypto').X509Certificate)(own[0]) : undefined;
    };
    SessionSocket.prototype.getProtocol = function() { return this._about ? this._about.version : null; };
    // OpenSSL's names for TLS 1.2's ciphers are its own.
    SessionSocket.prototype.getCipher = function() {
        if (!this._about) return undefined;
        var standard = this._about.cipher, name = standard;
        if (standard.indexOf('_WITH_') > 0) {
            name = standard.replace(/^TLS_/, '').replace(/^RSA_WITH_/, '').replace('_WITH_', '_').replace(/AES_(\d+)/, 'AES$1')
                .replace('_CBC', '').replace(/POLY1305_SHA256$/, 'POLY1305').replace(/_/g, '-');
        }
        return { name: name, standardName: standard, version: name === standard ? 'TLSv1.3' : 'TLSv1.2' };
    };

    // ── Server ───────────────────────────────────────────────────────────────

    function Server(options, listener) {
        if (!(this instanceof Server)) return new Server(options, listener);
        if (typeof options === 'function') {
            listener = options;
            options = {};
        }
        // (The connection below is ended here, when TLS is.)
        net.Server.call(this, { allowHalfOpen: true });
        this._names = [];
        this._options = Object.assign({}, options);
        this.setSecureContext(this._options);
        if (typeof listener === 'function') this.on('secureConnection', listener);
        this.on('connection', secure);
    }
    node.inherits(Server, net.Server);

    // (A certificate or key that cannot be used is said here, not to the first
    // client that comes.)
    Server.prototype.setSecureContext = function(options) {
        var context = contextOf(options || {});
        if (context.cert && context.key) credentialsOf(context, false);
        this._options.secureContext = context;
    };

    Server.prototype.addContext = function(hostname, context) {
        if (!hostname) throw error(Error, 'ERR_TLS_REQUIRED_SERVER_NAME', '"servername" is required parameter for Server.addContext');
        var pattern = String(hostname).replace(/([.^$+?\-\\[\]{}])/g, '\\$1').replace(/\*/g, '[^.]*');
        this._names.push([new RegExp('^' + pattern + '$', 'i'), context instanceof SecureContext ? context : new SecureContext(context)]);
    };
    // The one added last counts.
    Server.prototype._contextFor = function(name) {
        for (var i = this._names.length - 1; i >= 0; i--) if (this._names[i][0].test(name)) return this._names[i][1];
        return null;
    };
    Server.prototype.getTicketKeys = Server.prototype.setTicketKeys = function() {
        throw error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'tls: the keys of session tickets are the TLS library\'s own');
    };

    // One connection, from its first byte to 'secureConnection'.
    function secure(raw) {
        var server = this, options = this._options;
        var socket = new SessionSocket(raw, options, true, server);
        socket.server = null;       // (the server counts the connection below)
        var patience = options.handshakeTimeout === undefined ? 120000 : options.handshakeTimeout;
        function onerror(err) { server.emit('tlsClientError', err, socket); }
        socket.on('error', onerror);
        if (patience > 0) {
            socket._handshakeTimer = setTimeout(function() {
                socket._fail(error(Error, 'ERR_TLS_HANDSHAKE_TIMEOUT', 'TLS handshake timeout'));
            }, patience);
            if (socket._handshakeTimer.unref) socket._handshakeTimer.unref();
        }
        socket.once('secure', function() {
            clearTimeout(socket._handshakeTimer);
            socket.removeListener('error', onerror);
            socket.server = server;
            server.emit('secureConnection', socket);
        });
    }

    // ── The client's connections that go this way ────────────────────────────

    // Whether tls.connect(options) is for a session here.
    function needsSession(options) {
        var under = options.socket;
        return protocolsOf(options.ALPNProtocols).some(function(p) { return p !== 'http/1.1'; }) ||
            !!options.minVersion || !!options.maxVersion || !!options.lookup || !!options.localAddress || !!options.family || !!(under && (!(under instanceof net.Socket) || under instanceof SessionSocket));
    }

    // tls.connect() with its arguments sorted out: options.host and .port are set.
    function connect(options) {
        var under = options.socket || null;
        var socket = new SessionSocket(null, options, false, null);
        socket._host = String(options.host);
        socket._port = Number(options.port);
        if (socket.servername === undefined && !net.isIP(socket._host)) socket.servername = socket._host;
        if (options.timeout) socket.setTimeout(options.timeout);
        function start() {
            socket.connecting = socket.pending = false;
            socket._refreshInfo();
            socket.emit('connect');
            if (!socket.destroyed) socket._greet();
        }
        if (!under) under = net.connect(Object.assign({}, options, { host: socket._host, port: socket._port, path: undefined, timeout: undefined, signal: undefined }));
        socket._ride(under);
        if (under.connecting) {
            socket.connecting = socket.pending = true;
            under.once('connect', start);
        } else {
            node.tick(function() { if (!socket.destroyed) start(); });
        }
        return socket;
    }

    var own = tls.__own;
    own.connect = connect;
    own.needsSession = needsSession;
    own.serverSide = function(socket, options) { return new SessionSocket(socket, options, true, null); };

    tls.Server = Server;
    tls.createServer = function(options, listener) { return new Server(options, listener); };
    tls.convertALPNProtocols = function(protocols, out) {
        out.ALPNProtocols = Buffer.concat(protocolsOf(protocols).map(function(p) {
            var name = Buffer.from(p, 'latin1');
            if (name.length > 255) throw node.outOfRange('protocols', '<= 255 bytes each', name.length);
            return Buffer.concat([Buffer.from([name.length]), name]);
        }));
    };
})();
