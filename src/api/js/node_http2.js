// Node's `http2`: the module, over node_http2_session.js and
// node_http2_stream.js. Servers with their requests as streams or, by
// 'request', as http's kind of request and response; connect(); the constants.
//
// Server push is there for clients that still take it. Priorities mean
// nothing, as in the current RFC.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var net = node('net');
    var http = node('http');
    var stream = node('stream');
    var h2 = node.http2;
    var error = node.error;

    // ── constants ────────────────────────────────────────────────────────────

    var constants = Object.create(null);
    h2.ERRORS.forEach(function(name, i) { constants['NGHTTP2_' + name] = i; });
    Object.assign(constants, {
        NGHTTP2_SESSION_SERVER: 0, NGHTTP2_SESSION_CLIENT: 1,
        NGHTTP2_STREAM_STATE_IDLE: 1, NGHTTP2_STREAM_STATE_OPEN: 2, NGHTTP2_STREAM_STATE_RESERVED_LOCAL: 3,
        NGHTTP2_STREAM_STATE_RESERVED_REMOTE: 4, NGHTTP2_STREAM_STATE_HALF_CLOSED_LOCAL: 5,
        NGHTTP2_STREAM_STATE_HALF_CLOSED_REMOTE: 6, NGHTTP2_STREAM_STATE_CLOSED: 7,
        NGHTTP2_FLAG_NONE: 0, NGHTTP2_FLAG_END_STREAM: 1, NGHTTP2_FLAG_ACK: 1, NGHTTP2_FLAG_END_HEADERS: 4,
        NGHTTP2_FLAG_PADDED: 8, NGHTTP2_FLAG_PRIORITY: 32, NGHTTP2_DEFAULT_WEIGHT: 16,
        NGHTTP2_SETTINGS_HEADER_TABLE_SIZE: 1, NGHTTP2_SETTINGS_ENABLE_PUSH: 2, NGHTTP2_SETTINGS_MAX_CONCURRENT_STREAMS: 3,
        NGHTTP2_SETTINGS_INITIAL_WINDOW_SIZE: 4, NGHTTP2_SETTINGS_MAX_FRAME_SIZE: 5, NGHTTP2_SETTINGS_MAX_HEADER_LIST_SIZE: 6,
        NGHTTP2_SETTINGS_ENABLE_CONNECT_PROTOCOL: 8,
        DEFAULT_SETTINGS_HEADER_TABLE_SIZE: 4096, DEFAULT_SETTINGS_ENABLE_PUSH: 1, DEFAULT_SETTINGS_MAX_CONCURRENT_STREAMS: 0xffffffff,
        DEFAULT_SETTINGS_INITIAL_WINDOW_SIZE: 65535, DEFAULT_SETTINGS_MAX_FRAME_SIZE: 16384, DEFAULT_SETTINGS_MAX_HEADER_LIST_SIZE: 65535,
        MAX_MAX_FRAME_SIZE: 16777215, MIN_MAX_FRAME_SIZE: 16384, MAX_INITIAL_WINDOW_SIZE: 2147483647,
        PADDING_STRATEGY_NONE: 0, PADDING_STRATEGY_ALIGNED: 1, PADDING_STRATEGY_MAX: 2, PADDING_STRATEGY_CALLBACK: 1
    });
    (':status :method :authority :scheme :path :protocol accept accept-charset accept-encoding accept-language accept-ranges ' +
        'access-control-allow-credentials access-control-allow-headers access-control-allow-methods access-control-allow-origin ' +
        'access-control-expose-headers access-control-max-age access-control-request-headers access-control-request-method age allow ' +
        'alt-svc authorization cache-control connection content-disposition content-encoding content-language content-length ' +
        'content-location content-md5 content-range content-security-policy content-type cookie date dnt early-data etag expect ' +
        'expect-ct expires forwarded from host http2-settings if-match if-modified-since if-none-match if-range if-unmodified-since ' +
        'keep-alive last-modified link location max-forwards origin prefer priority proxy-authenticate proxy-authorization ' +
        'proxy-connection purpose range referer refresh retry-after server set-cookie strict-transport-security te ' +
        'timing-allow-origin tk trailer transfer-encoding upgrade upgrade-insecure-requests user-agent vary via warning ' +
        'www-authenticate x-content-type-options x-forwarded-for x-forwarded-host x-forwarded-proto x-frame-options x-xss-protection')
        .split(' ').forEach(function(name) {
            constants['HTTP2_HEADER_' + name.replace(/^:/, '').replace(/-/g, '_').toUpperCase()] = name;
        });
    http.METHODS.forEach(function(name) { constants['HTTP2_METHOD_' + name.replace(/-/g, '_')] = name; });
    Object.keys(http.STATUS_CODES).forEach(function(code) {
        var name = +code === 418 ? 'TEAPOT' : http.STATUS_CODES[code].replace(/'/g, '').replace(/[ -]/g, '_').toUpperCase();
        constants['HTTP_STATUS_' + name] = +code;
    });

    // ── 'request': http's kind of messages ───────────────────────────────────

    function property(proto, name, get, set) { Object.defineProperty(proto, name, { get: get, set: set, configurable: true }); }

    function Http2ServerRequest(from, headers, options, rawHeaders) {
        stream.Readable.call(this, Object.assign({ autoDestroy: false }, options));
        var self = this;
        this.stream = from;
        this.headers = headers;
        this.rawHeaders = rawHeaders || [];
        this.trailers = {};
        this.rawTrailers = [];
        this.httpVersion = '2.0';
        this.httpVersionMajor = 2;
        this.httpVersionMinor = 0;
        this.complete = from._gotEnd;
        this.aborted = false;
        this._method = headers[':method'];
        this._url = headers[':path'];
        this._begun = false;
        from.on('trailers', function(trailers, flags, raw) { self.trailers = trailers; self.rawTrailers = raw; });
        from.on('aborted', function() { self.aborted = true; self.emit('aborted'); });
        from.on('error', function(err) { if (self.listenerCount('error')) self.emit('error', err); });
        from.on('timeout', function() { self.emit('timeout'); });
        from.on('close', function() {
            self.complete = true;
            if (!self._readableState.ended) self.push(null);
            self.destroy();
        });
    }
    node.inherits(Http2ServerRequest, stream.Readable);

    // (The stream is not touched until somebody wants the body: whether anyone
    // did is what tells it that the rest need not come.)
    Http2ServerRequest.prototype._read = function() {
        var self = this, from = this.stream;
        if (this._begun) { from.resume(); return; }
        this._begun = true;
        from.on('data', function(chunk) { if (!self.push(chunk)) from.pause(); });
        from.on('end', function() { self.complete = true; self.push(null); });
        if (from.destroyed) this.push(null);
    };
    Http2ServerRequest.prototype.setTimeout = function(ms, cb) { this.stream.setTimeout(ms, cb); return this; };
    property(Http2ServerRequest.prototype, 'method', function() { return this._method; }, function(v) {
        if (typeof v !== 'string' || !v.trim()) throw node.badArg('method', 'of type string', v);
        this._method = v;
    });
    property(Http2ServerRequest.prototype, 'url', function() { return this._url; }, function(v) { this._url = v; });
    property(Http2ServerRequest.prototype, 'scheme', function() { return this.headers[':scheme']; });
    property(Http2ServerRequest.prototype, 'authority', function() {
        return this.headers[':authority'] === undefined ? this.headers['host'] || '' : this.headers[':authority'];
    });

    function Http2ServerResponse(to, options) {
        stream.Stream.call(this, options);
        var self = this;
        this.stream = to;
        this.req = undefined;
        this.sendDate = true;
        this.writable = true;
        this._headers = Object.create(null);
        this._names = Object.create(null);
        this._trailers = Object.create(null);
        this._status = 200;
        this._ended = false;
        to.on('drain', function() { self.emit('drain'); });
        to.on('finish', function() { self.emit('finish'); });
        to.on('timeout', function() { self.emit('timeout'); });
        to.on('close', function() { self.writable = false; self.emit('close'); });
        to.on('wantTrailers', function() { to.sendTrailers(self._trailers); });
    }
    node.inherits(Http2ServerResponse, stream.Stream);

    var response = Http2ServerResponse.prototype;
    [Http2ServerRequest.prototype, response].forEach(function(proto) {
        property(proto, 'socket', function() { var s = this.stream._session; return s ? s.socket : undefined; });
        property(proto, 'connection', function() { return this.socket; });
    });
    property(response, 'statusCode', function() { return this._status; }, function(v) {
        v |= 0;
        if (v >= 100 && v < 200) throw error(RangeError, 'ERR_HTTP2_INFO_STATUS_NOT_ALLOWED', 'Informational status codes cannot be used');
        if (v < 100 || v > 599) throw error(RangeError, 'ERR_HTTP2_STATUS_INVALID', 'Invalid status code: ' + v);
        this._status = v;
    });
    property(response, 'statusMessage', function() { return ''; }, function() {});     // (there is none in HTTP/2)
    property(response, 'headersSent', function() { return this.stream.headersSent; });
    property(response, '_header', function() { return this.headersSent; });
    property(response, 'finished', function() { return this._ended; });
    property(response, 'writableEnded', function() { return this._ended; });
    property(response, 'writableFinished', function() { return this.stream.writableFinished; });
    property(response, 'writableCorked', function() { return this.stream.writableCorked; });
    property(response, 'writableHighWaterMark', function() { return this.stream.writableHighWaterMark; });
    property(response, 'writableLength', function() { return this.stream.writableLength; });
    property(response, 'writableNeedDrain', function() { return this.stream.writableNeedDrain; });
    property(response, 'destroyed', function() { return this.stream.destroyed; });

    function mayChange(res) {
        if (res.stream.headersSent) throw error(Error, 'ERR_HTTP2_HEADERS_SENT', 'Response has already been initiated.');
    }
    response.setHeader = function(name, value) {
        mayChange(this);
        http.validateHeaderName(name);
        http.validateHeaderValue(name, value);
        var key = String(name).trim().toLowerCase();
        if (h2.forbidden(key, value)) return;       // (what HTTP/1 programs say of the connection has no place here)
        this._headers[key] = value;
        this._names[key] = name;
    };
    response.appendHeader = function(name, value) {
        var had = this.getHeader(name);
        this.setHeader(name, had === undefined ? value : [].concat(had, value));
        return this;
    };
    response.setHeaders = http.OutgoingMessage.prototype.setHeaders;
    response.getHeader = function(name) { return this._headers[String(name).trim().toLowerCase()]; };
    response.getHeaders = function() { return Object.assign(Object.create(null), this._headers); };
    response.getHeaderNames = function() { return Object.keys(this._headers); };
    response.getRawHeaderNames = function() {
        var names = this._names;
        return Object.keys(this._headers).map(function(key) { return names[key]; });
    };
    response.hasHeader = function(name) { return String(name).trim().toLowerCase() in this._headers; };
    response.removeHeader = function(name) { mayChange(this); delete this._headers[String(name).trim().toLowerCase()]; };
    response.setTrailer = function(name, value) {
        http.validateHeaderName(name);
        http.validateHeaderValue(name, value);
        this._trailers[String(name).trim().toLowerCase()] = value;
    };
    response.addTrailers = function(headers) {
        var self = this;
        Object.keys(headers).forEach(function(name) { self.setTrailer(name, headers[name]); });
    };

    response._begin = function(ends) {
        if (this.stream.headersSent || this.stream.closed) return;
        var headers = Object.assign(Object.create(null), this._headers);
        headers[':status'] = this._status;
        this.stream.respond(headers, { endStream: ends, waitForTrailers: true, sendDate: this.sendDate });
    };
    response.writeHead = function(status, message, headers) {
        if (this._ended || this.stream.closed) return this;
        mayChange(this);
        if (message !== null && typeof message === 'object') headers = message;
        var self = this;
        if (Array.isArray(headers)) {
            if (Array.isArray(headers[0])) headers.forEach(function(pair) { self.setHeader(pair[0], pair[1]); });
            else for (var i = 0; i + 1 < headers.length; i += 2) this.setHeader(headers[i], headers[i + 1]);
        } else {
            Object.keys(headers || {}).forEach(function(name) { self.setHeader(name, headers[name]); });
        }
        this.statusCode = status;
        this._begin(false);
        return this;
    };
    response.flushHeaders = function() { this._begin(false); };

    response.write = function(chunk, encoding, cb) {
        if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
        var err = this._ended ? error(Error, 'ERR_STREAM_WRITE_AFTER_END', 'write after end')
            : this.stream.closed ? error(Error, 'ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed') : null;
        if (err) {
            if (typeof cb === 'function') node.tick(cb, err);
            else if (this._ended) this.destroy(err);
            return false;
        }
        this._begin(false);
        // (There is no body to answer HEAD with, or to go with some statuses.)
        if (this.stream.writableEnded) { if (typeof cb === 'function') node.tick(cb); return true; }
        return this.stream.write(chunk, encoding, cb);
    };
    response.end = function(chunk, encoding, cb) {
        if (typeof chunk === 'function') { cb = chunk; chunk = encoding = undefined; }
        else if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
        var to = this.stream;
        if (this._ended || to.closed) {
            if (typeof cb === 'function') { if (to.writableFinished || to.closed) node.tick(cb); else to.once('finish', cb); }
            this._ended = true;
            return this;
        }
        var empty = chunk === undefined || chunk === null || chunk.length === 0;
        if (typeof cb === 'function') to.once('finish', cb);
        this._begin(empty && !Object.keys(this._trailers).length);
        this._ended = true;
        if (!to.writableEnded) { if (empty) to.end(); else to.end(chunk, encoding); }
        return this;
    };
    response.cork = function() { this.stream.cork(); };
    response.uncork = function() { this.stream.uncork(); };
    response.destroy = function(err) { this.stream.destroy(err); return this; };
    response.setTimeout = function(ms, cb) { this.stream.setTimeout(ms, cb); return this; };
    response.assignSocket = response.detachSocket = function() {};
    response.writeContinue = function() {
        if (this.stream.headersSent || this.stream.closed) return false;
        this.stream.additionalHeaders({ ':status': 100 });
        return true;
    };
    response.writeEarlyHints = function(hints) {
        if (this.stream.headersSent || this.stream.closed) return false;
        this.stream.additionalHeaders(Object.assign({ ':status': 103 }, hints));
        return true;
    };
    response.createPushResponse = function(headers, cb) {
        var self = this;
        node.needFunction('callback', cb);
        if (this.stream.closed) { node.tick(cb, error(Error, 'ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed')); return; }
        this.stream.pushStream(headers, {}, function(err, pushed) { if (err) cb(err); else cb(null, new self.constructor(pushed)); });
    };

    // ── Servers ──────────────────────────────────────────────────────────────

    // What the two servers have in common: `server` gets the options and what
    // is said on its sessions.
    function setUp(server, options, listener) {
        server._h2 = options;
        server._sessions = new Set();
        server.timeout = 0;
        if (typeof listener === 'function') server.on('request', listener);
    }

    function ask(server, from, headers, flags, raw) {
        var options = server._h2;
        var Request = options.Http2ServerRequest || Http2ServerRequest, Response = options.Http2ServerResponse || Http2ServerResponse;
        var req = new Request(from, headers, undefined, raw), res = new Response(from);
        res.req = req;
        if (headers[':method'] === 'CONNECT' && !server.emit('connect', req, res)) {
            res.statusCode = 405;
            res.end();
            return;
        }
        if (headers['expect'] !== undefined) {
            if (headers['expect'] !== '100-continue') {
                if (server.listenerCount('checkExpectation')) { server.emit('checkExpectation', req, res); return; }
                res.statusCode = 417;
                res.end();
                return;
            }
            if (server.listenerCount('checkContinue')) { server.emit('checkContinue', req, res); return; }
            res.writeContinue();
        }
        server.emit('request', req, res);
    }

    function begin(server, options, socket) {
        var session = new h2.ServerSession(options, socket, server);
        if (server) {
            server._sessions.add(session);
            session.on('close', function() { server._sessions.delete(session); });
            session.on('error', function(err) { server.emit('sessionError', err, session); });
            session.on('timeout', function() { if (!server.emit('timeout', session)) session.close(); });
            session.on('stream', function(from, headers, flags, raw) {
                server.emit('stream', from, headers, flags, raw);
                if (server.listenerCount('request')) ask(server, from, headers, flags, raw);
            });
            if (server.timeout > 0) session.setTimeout(server.timeout);
        }
        session._begin();
        if (server) server.emit('session', session);
        return session;
    }

    function Http2Server(options, listener) {
        net.Server.call(this, { allowHalfOpen: true });
        setUp(this, options, listener);
        this.on('connection', function(socket) { begin(this, this._h2, socket); });
    }

    function Http2SecureServer(options, listener) {
        var tls = node('tls'), old = !!options.allowHTTP1;
        options = Object.assign({}, options, { allowHalfOpen: true });
        if (!options.ALPNProtocols && !options.ALPNCallback) options.ALPNProtocols = old ? ['h2', 'http/1.1'] : ['h2'];
        tls.Server.call(this, options);
        setUp(this, options, listener);
        if (old) {
            http.__shared.serving.setUp(this, Object.assign({}, options, options.Http1Options, {
                IncomingMessage: options.Http1IncomingMessage || options.IncomingMessage,
                ServerResponse: options.Http1ServerResponse || options.ServerResponse
            }));
        }
        this.on('secureConnection', function(socket) {
            if (socket.alpnProtocol === 'h2') { begin(this, this._h2, socket); return; }
            if (old) { http.__shared.serving.serve.call(this, socket); return; }
            if (this.emit('unknownProtocol', socket)) return;
            socket.on('error', function() {});
            socket.end('HTTP/1.0 403 Forbidden\r\nContent-Type: text/plain\r\n\r\nThis server speaks HTTP/2 only.\r\n');
        });
    }

    function derive(Server, Base) {
        node.inherits(Server, Base);
        Server.prototype.setTimeout = function(ms, cb) {
            this.timeout = ms;
            if (typeof cb === 'function') this.on('timeout', cb);
            return this;
        };
        Server.prototype.updateSettings = function(settings) {
            h2.packSettings(settings);
            this._h2 = Object.assign({}, this._h2, { settings: Object.assign({}, this._h2.settings, settings) });
        };
        Server.prototype.listen = function() {
            this._stopping = false;
            return Base.prototype.listen.apply(this, arguments);
        };
        // Its sessions are told, and end when their streams have.
        Server.prototype.close = function(cb) {
            this._stopping = true;
            Base.prototype.close.call(this, cb);
            this._sessions.forEach(function(session) { session.close(); });
            if (this._h2.allowHTTP1) node('https').Server.prototype.closeIdleConnections.call(this);
            return this;
        };
    }
    derive(Http2Server, net.Server);

    // tls is asked for when a secure server is.
    var secureReady = false;
    function createSecureServer(options, listener) {
        if (options === null || typeof options !== 'object') throw node.badArg('options', 'of type object', options);
        if (!secureReady) {
            derive(Http2SecureServer, node('tls').Server);
            secureReady = true;
        }
        return new Http2SecureServer(options, listener);
    }
    function createServer(options, listener) {
        if (typeof options === 'function') { listener = options; options = {}; }
        return new Http2Server(Object.assign({}, options), listener);
    }

    // ── connect() ────────────────────────────────────────────────────────────

    function connect(authority, options, listener) {
        if (typeof options === 'function') { listener = options; options = undefined; }
        options = Object.assign({}, options);
        if (typeof authority === 'string') authority = new URL(authority);
        if (authority === null || typeof authority !== 'object') throw node.badArg('authority', 'of type string or an instance of Object or URL', authority);
        var protocol = authority.protocol || options.protocol || 'https:', secure = protocol === 'https:';
        if (!secure && protocol !== 'http:') {
            throw error(Error, 'ERR_HTTP2_UNSUPPORTED_PROTOCOL', 'protocol "' + protocol + '" is unsupported.');
        }
        var host = String(authority.hostname || authority.host || 'localhost').replace(/^\[(.*)\]$/, '$1');
        var port = authority.port !== undefined && authority.port !== '' ? Number(authority.port) : secure ? 443 : 80, socket;
        if (typeof options.createConnection === 'function') {
            socket = options.createConnection(authority, options);
        } else if (secure) {
            socket = node('tls').connect(Object.assign({}, options, {
                host: host, port: port, ALPNProtocols: options.ALPNProtocols || ['h2'],
                servername: options.servername === undefined ? net.isIP(host) ? undefined : host : options.servername
            }));
        } else {
            socket = net.connect({ host: options.host || host, port: options.port || port });
        }

        var session = new h2.ClientSession(options, socket);
        session._scheme = protocol.slice(0, -1);
        session._authority = (net.isIPv6(host) ? '[' + host + ']' : host) + (port === (secure ? 443 : 80) ? '' : ':' + port);
        if (typeof listener === 'function') session.once('connect', listener);

        var waits = socket.encrypted ? !socket._secured && !socket.authorized && socket.alpnProtocol !== 'h2' : socket.connecting;
        function onerror(err) { session.destroy(err); }
        function onclose() {
            session.destroy(error(Error, 'ERR_SOCKET_CLOSED', 'Socket is closed'));
        }
        function start() {
            socket.removeListener('error', onerror);
            socket.removeListener('close', onclose);
            if (session.destroyed) return;
            if (socket.encrypted && socket.alpnProtocol !== 'h2') {
                socket.on('error', function() {});
                session.destroy(error(Error, 'ERR_HTTP2_ERROR', 'The server at ' + session._authority + ' does not speak HTTP/2'));
                return;
            }
            session._begin();
            session.emit('connect', session, socket);
        }
        socket.on('error', onerror);
        socket.on('close', onclose);
        if (waits) socket.once(socket.encrypted ? 'secureConnect' : 'connect', start);
        else node.tick(start);
        return session;
    }

    // ── The module ───────────────────────────────────────────────────────────

    globalThis.__brokit_modules['http2'] = {
        constants: constants, sensitiveHeaders: h2.sensitiveHeaders, connect: connect,
        createServer: createServer, createSecureServer: createSecureServer,
        performServerHandshake: function(socket, options) { return begin(null, options || {}, socket); },
        getDefaultSettings: h2.defaultSettings, getPackedSettings: h2.packSettings,
        getUnpackedSettings: function(bytes) {
            if (!ArrayBuffer.isView(bytes)) throw node.badArg('buf', 'an instance of Buffer or TypedArray', bytes);
            if (bytes.byteLength % 6) throw error(RangeError, 'ERR_HTTP2_INVALID_PACKED_SETTINGS_LENGTH', 'Packed settings length must be a multiple of six');
            return h2.unpackSettings(node.buffer(bytes), {});
        },
        Http2ServerRequest: Http2ServerRequest, Http2ServerResponse: Http2ServerResponse
    };
})();
