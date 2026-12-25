// Node's `tls`: a client's TLSSocket is a net.Socket whose bytes go through the
// TLS fetch uses (node_tls.cpp), over a connection of its own or one already
// open (`socket`, as STARTTLS protocols need). Certificates are checked against
// the system's, or `ca`. What that library does not tell (the protocol and
// cipher agreed on, the session) reads as null.
//
// node_tls_server.js has the servers, and the clients that need more than this.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var net = node('net');
    var Buffer = globalThis.Buffer;

    // PEM text out of a string, a Buffer or a list of them.
    function pem(value) {
        if (value === undefined || value === null) return undefined;
        if (Array.isArray(value)) return value.map(function(v) { return pem(v && v.pem !== undefined ? v.pem : v); }).join('\n');
        return typeof value === 'string' ? value : node.buffer(value).toString('latin1');
    }

    function SecureContext(options) {
        options = options || {};
        if (options.pfx) throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'tls: `pfx` is not supported; use `cert` and `key`');
        this.context = this;
        this.ca = pem(options.ca);
        this.cert = pem(options.cert);
        this.key = pem(options.key);
        this.passphrase = options.passphrase;
        // (A key of a list may have its own.)
        if (Array.isArray(options.key) && options.key[0] && options.key[0].passphrase !== undefined) this.passphrase = options.key[0].passphrase;
        this.minVersion = options.minVersion;
        this.maxVersion = options.maxVersion;
        this.secureProtocol = options.secureProtocol;
    }

    // What node_tls_server.js adds: connect, needsSession, serverSide.
    var own = {};
    function createSecureContext(options) { return new SecureContext(options); }

    function TLSSocket(socket, options) {
        if (!(this instanceof TLSSocket)) return new TLSSocket(socket, options);
        options = Object.assign({}, options);
        if (options.isServer) return own.serverSide(socket, options);
        net.Socket.call(this, options);
        this._tls = options;
        this.encrypted = true;
        this.authorized = false;
        this.authorizationError = null;
        this.alpnProtocol = null;
        this.servername = options.servername;
        this._under = socket || null;
    }
    node.inherits(TLSSocket, net.Socket);

    TLSSocket.prototype._open = function(options) {
        var context = this._tls.secureContext || new SecureContext(this._tls);
        var under = this._under;
        var name = this._tls.servername || (net.isIP(this._host) ? '' : this._host);
        var id = globalThis.__brokit_tls_connect({
            id: under ? under._id : undefined,
            host: this._host, port: this._port, servername: name || this._host,
            verify: this._tls.rejectUnauthorized !== false && globalThis.process.env.NODE_TLS_REJECT_UNAUTHORIZED !== '0',
            http: [].concat(this._tls.ALPNProtocols || []).some(function(p) { return String(p) === 'http/1.1'; }),
            ca: context.ca, cert: context.cert, key: context.key, passphrase: context.passphrase
        });
        if (under) {
            // The connection is this socket's now; the plain one has none.
            globalThis.__brokit_net_unregister(id);
            under._id = -1;
        }
        return id;
    };

    TLSSocket.prototype._connected = function() {
        this.authorized = this._tls.rejectUnauthorized !== false;
        if (this.servername === undefined && !net.isIP(this._host)) this.servername = this._host;
        this.alpnProtocol = false;
        var check = this._tls.checkServerIdentity;
        if (typeof check === 'function' && this.authorized) {
            var err = check(this.servername || this._host, this.getPeerCertificate());
            if (err) { this.authorized = false; this.destroy(err); return; }
        }
        this.emit('connect');
        this.emit('secureConnect');
        this.emit('ready');
    };

    // What carried the bytes before closes with this.
    TLSSocket.prototype._destroy = function(err, cb) {
        var under = this._under;
        this._under = null;
        net.Socket.prototype._destroy.call(this, err, cb);
        if (under) under.destroy();
    };

    function nameOf(text) {
        var out = {};
        String(text).split(/,\s*(?=[A-Za-z]+\s*=)|\n/).forEach(function(part) {
            var at = part.indexOf('=');
            if (at > 0) out[part.slice(0, at).trim()] = part.slice(at + 1).trim();
        });
        return out;
    }

    function certificate(fields) {
        var by = {};
        fields.forEach(function(line) {
            var at = line.indexOf(':');
            by[line.slice(0, at)] = line.slice(at + 1);
        });
        var out = {
            subject: nameOf(by['Subject'] || ''), issuer: nameOf(by['Issuer'] || ''),
            subjectaltname: by['X509v3 Subject Alternative Name'],
            valid_from: by['Start date'], valid_to: by['Expire date'],
            serialNumber: (by['Serial Number'] || '').replace(/:/g, '').toUpperCase()
        };
        var text = by['Cert'];
        if (text) {
            out.raw = Buffer.from(text.replace(/-----[^-]+-----|\s+/g, ''), 'base64');
            ['sha1', 'sha256', 'sha512'].forEach(function(name, i) {
                out[['fingerprint', 'fingerprint256', 'fingerprint512'][i]] =
                    node('crypto').createHash(name).update(out.raw).digest('hex').toUpperCase().match(/../g).join(':');
            });
        }
        return out;
    }

    TLSSocket.prototype.getPeerCertificate = function(detailed) {
        var list = this._id < 0 ? [] : globalThis.__brokit_tls_certificates(this._id).map(certificate);
        if (!list.length) return {};
        if (detailed) list.forEach(function(cert, i) { cert.issuerCertificate = list[i + 1] || cert; });
        return list[0];
    };
    ['getProtocol', 'getCipher', 'getSession', 'getEphemeralKeyInfo', 'getTLSTicket', 'getFinished', 'getPeerFinished']
        .forEach(function(name) { TLSSocket.prototype[name] = function() { return null; }; });
    TLSSocket.prototype.isSessionReused = function() { return false; };
    TLSSocket.prototype.setMaxSendFragment = function() { return false; };
    TLSSocket.prototype.disableRenegotiation = function() {};
    TLSSocket.prototype.enableTrace = function() {};

    // connect(options[, cb]), connect(port[, host][, options][, cb])
    function connect() {
        var args = Array.prototype.slice.call(arguments);
        var cb = typeof args[args.length - 1] === 'function' ? args.pop() : undefined;
        var options = {};
        args.forEach(function(arg, i) {
            if (arg !== null && typeof arg === 'object') Object.assign(options, arg);
            else if (typeof arg === 'string' && i > 0) options.host = arg;
            else if (i === 0) options.port = arg;
        });
        var under = options.socket || null;
        options.host = options.host || (under && under._host) || options.servername || '127.0.0.1';
        options.port = options.port || (under && under.remotePort) || 443;
        var here = own.needsSession(options), socket = here ? own.connect(options) : new TLSSocket(under, options);
        if (cb) socket.once('secureConnect', cb);
        if (here) return socket;
        function start() { net.Socket.prototype.connect.call(socket, { host: options.host, port: options.port, timeout: options.timeout }); }
        if (under && under.connecting) {
            under.once('connect', start);
            under.once('error', function(err) { socket.destroy(err); });
            socket.connecting = true;
        } else {
            start();
        }
        return socket;
    }

    function matches(host, pattern) {
        host = host.toLowerCase().replace(/\.$/, '');
        pattern = pattern.toLowerCase().replace(/\.$/, '');
        if (pattern.indexOf('*.') !== 0) return host === pattern;
        var dot = host.indexOf('.');
        return dot > 0 && pattern.indexOf('.', 2) > 0 && host.slice(dot) === pattern.slice(1);
    }

    // undefined when the certificate is `host`'s, else the error.
    function checkServerIdentity(host, cert) {
        var names = String(cert.subjectaltname || '').split(/,\s*/).filter(Boolean), ok;
        if (net.isIP(host)) {
            ok = names.some(function(n) { return n.replace(/^IP Address:/, '') === host; });
        } else {
            var dns = names.filter(function(n) { return n.indexOf('DNS:') === 0; }).map(function(n) { return n.slice(4); });
            if (!dns.length && cert.subject && cert.subject.CN) dns = [].concat(cert.subject.CN);
            ok = dns.some(function(n) { return matches(host, n); });
        }
        if (ok) return undefined;
        var why = "Host: " + host + ". is not in the cert's altnames: " + (cert.subjectaltname || '');
        var err = node.error(Error, 'ERR_TLS_CERT_ALTNAME_INVALID', "Hostname/IP does not match certificate's altnames: " + why);
        err.reason = why;
        err.host = host;
        err.cert = cert;
        return err;
    }

    globalThis.__brokit_modules['tls'] = {
        connect: connect, TLSSocket: TLSSocket, SecureContext: SecureContext, createSecureContext: createSecureContext,
        checkServerIdentity: checkServerIdentity,
        rootCertificates: Object.freeze([]), getCiphers: function() { return []; },
        DEFAULT_MIN_VERSION: 'TLSv1.2', DEFAULT_MAX_VERSION: 'TLSv1.3', DEFAULT_ECDH_CURVE: 'auto'
    };
    Object.defineProperty(globalThis.__brokit_modules['tls'], '__own', { value: own });
})();
