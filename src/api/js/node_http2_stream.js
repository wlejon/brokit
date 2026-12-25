// The streams of node_http2_session.js: a request and its response, each way a
// Duplex, and the headers they begin and end with. Run after it.
//
// A stream is destroyed once both sides have ended and what came was read. A
// server that has answered without looking at the request's body says so to the
// client, and takes no more of it.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var stream = node('stream');
    var http = node('http');
    var h2 = node.http2;
    var Session = h2.Session, E = h2.E, END_STREAM = h2.END_STREAM;
    var error = node.error;
    var kSensitive = Symbol('sensitiveHeaders');

    // ── Headers ──────────────────────────────────────────────────────────────

    // Those that are about one connection, which here is not a message's.
    var CONNECTION = ['connection', 'upgrade', 'http2-settings', 'keep-alive', 'proxy-connection', 'transfer-encoding'];
    // Those there is one of.
    var SINGLE = [':status', ':authority', ':method', ':path', ':scheme', ':protocol', 'access-control-allow-credentials',
        'access-control-max-age', 'access-control-request-method', 'age', 'authorization', 'content-encoding', 'content-language',
        'content-length', 'content-location', 'content-md5', 'content-range', 'content-type', 'date', 'dnt', 'etag', 'expires', 'from',
        'host', 'if-match', 'if-modified-since', 'if-none-match', 'if-range', 'if-unmodified-since', 'last-modified', 'location',
        'max-forwards', 'proxy-authorization', 'range', 'referer', 'retry-after', 'tk', 'upgrade-insecure-requests', 'user-agent',
        'x-content-type-options'];
    var PSEUDO = { request: [':method', ':scheme', ':authority', ':path', ':protocol'], response: [':status'], trailers: [] };

    function forbidden(name, value) {
        return CONNECTION.indexOf(name) >= 0 || (name === 'te' && value !== 'trailers');
    }

    // A program's headers, an object or a flat list, as names and values with
    // the pseudo-headers first.
    function listOf(headers, kind) {
        var first = [], rest = [], seen = Object.create(null);
        function add(name, value) {
            name = String(name).toLowerCase();
            if (value === undefined || value === null) return;
            var pseudo = name.charCodeAt(0) === 58;
            if (pseudo && PSEUDO[kind].indexOf(name) < 0) {
                throw error(TypeError, 'ERR_HTTP2_INVALID_PSEUDOHEADER', '"' + name + '" is an invalid pseudoheader or is used incorrectly');
            }
            if (SINGLE.indexOf(name) >= 0) {
                if (Array.isArray(value) && value.length === 1) value = value[0];
                if (Array.isArray(value) || seen[name]) {
                    throw error(TypeError, 'ERR_HTTP2_HEADER_SINGLE_VALUE', 'Header field "' + name + '" must only have a single value');
                }
                seen[name] = true;
            }
            if (!pseudo) http.validateHeaderName(name);
            (Array.isArray(value) ? value : [value]).forEach(function(v) {
                v = String(v);
                if (forbidden(name, v)) {
                    throw error(TypeError, 'ERR_HTTP2_INVALID_CONNECTION_HEADERS', 'HTTP/1 Connection specific headers are forbidden: "' + name + '"');
                }
                http.validateHeaderValue(name, v);
                (pseudo ? first : rest).push(name, v);
            });
        }
        if (Array.isArray(headers)) for (var i = 0; i + 1 < headers.length; i += 2) add(headers[i], headers[i + 1]);
        else Object.keys(headers || {}).forEach(function(name) { add(name, headers[name]); });
        var sensitive = headers && headers[kSensitive];
        return { list: first.concat(rest), sensitive: sensitive ? sensitive.map(function(n) { return String(n).toLowerCase(); }) : [] };
    }

    // What came as an object; null when it is not what a message may begin
    // (or end) with.
    function objectOf(got, kind) {
        var out = Object.create(null), list = got.headers, regular = false;
        for (var i = 0; i < list.length; i += 2) {
            var name = list[i], value = list[i + 1], had = out[name];
            if (name.charCodeAt(0) === 58) {
                if (regular || had !== undefined || PSEUDO[kind].indexOf(name) < 0) return null;
                out[name] = name === ':status' ? Number(value) : value;
                continue;
            }
            regular = true;
            if (!/^[!#$%&'*+\-.^_`|~0-9a-z]+$/.test(name) || /[\r\n\0]/.test(value) || forbidden(name, value)) return null;
            if (name === 'set-cookie') { if (had) had.push(value); else out[name] = [value]; }
            else if (had === undefined) out[name] = value;
            else if (name === 'content-length' && had !== value) return null;
            else if (SINGLE.indexOf(name) < 0) out[name] = had + (name === 'cookie' ? '; ' : ', ') + value;
        }
        if (kind === 'response' && !(out[':status'] >= 100 && out[':status'] < 1000)) return null;
        if (kind === 'request') {
            if (!out[':method']) return null;
            var plain = out[':method'] === 'CONNECT' && out[':protocol'] === undefined;
            if (plain ? !out[':authority'] || out[':path'] !== undefined || out[':scheme'] !== undefined : !out[':path'] || !out[':scheme']) return null;
        }
        if (out['content-length'] !== undefined && !/^\d+$/.test(out['content-length'])) return null;
        Object.defineProperty(out, kSensitive, { value: got.sensitive, enumerable: false, configurable: true, writable: true });
        return out;
    }

    // ── A stream ─────────────────────────────────────────────────────────────

    function Http2Stream(session) {
        stream.Duplex.call(this, { allowHalfOpen: true });
        this.session = session;
        this._session = session;
        this.id = undefined;
        this.aborted = false;
        this.rstCode = undefined;
        this.sentHeaders = undefined;
        this.sentTrailers = undefined;
        this.sentInfoHeaders = [];
        this.endAfterHeaders = false;
        this._closing = false;
        this._out = null;               // the write that goes out: { chunk, at, cb }
        this._later = null;             // what waits for the stream to have an id
        this._onTrailers = null;        // _final's callback, while trailers are waited for
        this._waitTrailers = false;
        this._sendWindow = 0;
        this._window = 0;
        this._heardOf = 0;
        this._expects = null;           // of the body the other side announced
        this._gotEnd = false;
        this._sentEnd = false;
        this._muted = false;            // the other side wants no more of what we send
        this._rst = false;              // one side has said that it is over
        this._counts = null;
        this._active = Date.now();
        this._idleTimer = null;
    }
    node.inherits(Http2Stream, stream.Duplex);

    function getter(proto, name, get) { Object.defineProperty(proto, name, { get: get, configurable: true }); }
    getter(Http2Stream.prototype, 'closed', function() { return this._closing || this.destroyed; });
    getter(Http2Stream.prototype, 'pending', function() { return this.id === undefined; });
    getter(Http2Stream.prototype, 'bufferSize', function() { return this.writableLength; });
    getter(Http2Stream.prototype, 'state', function() {
        return { localWindowSize: this._window - this._heardOf, state: this._sentEnd ? this._gotEnd ? 7 : 5 : this._gotEnd ? 6 : 2,
            localClose: this._sentEnd ? 1 : 0, remoteClose: this._gotEnd ? 1 : 0, sumDependencyWeight: 0, weight: 16 };
    });
    Http2Stream.prototype.priority = function() {};
    Http2Stream.prototype.setTimeout = function(ms, cb) { return h2.setIdle(this, ms, cb); };

    // The session counts it from here on, by the side that made it.
    Http2Stream.prototype._admit = function(id, counts) {
        var session = this._session;
        this.id = id;
        this._counts = counts;
        session[counts]++;
        session._streams.set(id, this);
        this._sendWindow = session.remoteSettings.initialWindowSize;
        this._window = session.localSettings.initialWindowSize;
    };
    Http2Stream.prototype._leave = function() {
        if (!this._counts) return;
        this._session[this._counts]--;
        this._counts = null;
        this._session._open();
    };
    Http2Stream.prototype._half = function() { if (this._gotEnd && this._sentEnd) this._leave(); };

    // ── What comes ───────────────────────────────────────────────────────────

    Http2Stream.prototype._read = function() { this._grant(); };
    // As much more may come as was read.
    Http2Stream.prototype._grant = function() {
        if (this._gotEnd || this._rst || this.destroyed || !this._heardOf || this._heardOf < this._window / 2) return;
        this._session._put(h2.WINDOW, 0, this.id, h2.word(this._heardOf));
        this._heardOf = 0;
    };

    Http2Stream.prototype._onData = function(body, size, ended) {
        this._active = Date.now();
        this._heardOf += size;
        if (this._heardOf > this._window + 65535) { this._refuse(E.FLOW_CONTROL_ERROR); return; }
        if (this._expects !== null) {
            this._expects -= body.length;
            if (this._expects < 0 || (ended && this._expects)) { this._refuse(E.PROTOCOL_ERROR); return; }
        }
        if (!body.length || this.push(body)) this._grant();
        if (ended && !this.destroyed) this._gotAll();
    };
    Http2Stream.prototype._gotAll = function() {
        this._gotEnd = true;
        this.push(null);
        // A server that has not looked yet may still want to hear the end; one
        // that has answered without looking does not.
        if (!this._isServer || this.readableFlowing !== null) this.read(0);
        else if (this.writableFinished) this.resume();
        this._half();
    };

    // Headers after the first ones: a client's response, or trailers.
    Http2Stream.prototype._onHeaders = function(got, ended) {
        this._active = Date.now();
        var last = this._isServer || this._responded, flags = ended ? END_STREAM | 4 : 4;
        var headers = got.tooLarge ? null : objectOf(got, last ? 'trailers' : 'response');
        if (!headers || (last && !ended)) { this._refuse(got.tooLarge ? E.ENHANCE_YOUR_CALM : E.PROTOCOL_ERROR); return; }
        if (last) {
            this.emit('trailers', headers, flags, got.headers);
        } else if (headers[':status'] < 200) {
            if (ended) { this._refuse(E.PROTOCOL_ERROR); return; }
            if (headers[':status'] === 100) this.emit('continue');
            this.emit('headers', headers, flags, got.headers);
            return;
        } else {
            this._responded = true;
            var bodiless = this._method === 'HEAD' || headers[':status'] === 204 || headers[':status'] === 304;
            if (headers['content-length'] !== undefined && !bodiless) this._expects = Number(headers['content-length']);
            this.emit(this._pushed ? 'push' : 'response', headers, flags, got.headers);
        }
        if (!ended || this.destroyed) return;
        if (this._expects) this._refuse(E.PROTOCOL_ERROR);
        else this._gotAll();
    };

    Http2Stream.prototype._onReset = function(code) {
        this._rst = true;
        this.rstCode = code;
        if (code === E.NO_ERROR && this._gotEnd) {
            // It has said all it has to, and wants to hear no more.
            this._muted = true;
            var out = this._out;
            this._out = null;
            if (out) out.cb();
            if (!this.writableEnded) this.end();
            return;
        }
        this.destroy();
    };
    // What came is not what a stream may bring.
    Http2Stream.prototype._refuse = function(code) {
        this._session._reset(this.id, code);
        this._rst = true;
        this.rstCode = code;
        this.destroy();
    };

    // ── What goes ────────────────────────────────────────────────────────────

    Http2Stream.prototype._write = function(chunk, encoding, cb) {
        var self = this;
        if (this.id === undefined) { this._later = function() { self._write(chunk, encoding, cb); }; return; }
        if (this._isServer && !this.headersSent) this.respond();
        if (this._muted || this._sentEnd || !chunk.length) { cb(); return; }
        this._active = Date.now();
        this._out = { chunk: chunk, at: 0, cb: cb };
        this._session._ready.add(this);
        this._session._soon();
    };
    Http2Stream.prototype._writev = function(list, cb) {
        this._write(list.length === 1 ? list[0].chunk : globalThis.Buffer.concat(list.map(function(e) { return e.chunk; })), 'buffer', cb);
    };
    Http2Stream.prototype._final = function(cb) {
        var self = this;
        if (this.id === undefined) { this._later = function() { self._final(cb); }; return; }
        if (this._isServer && !this.headersSent) {
            if (this._closing) { cb(); return; }        // (closed without an answer)
            this.respond();
        }
        if (this._sentEnd || this._muted) {
            this._sentEnd = true;
            this._half();
            cb();
        } else if (this._waitTrailers && !this._closing) {
            this._onTrailers = cb;
            node.tick(function() { if (self._onTrailers) self.emit('wantTrailers'); });
        } else {
            this._sendEnd();
            cb();
        }
    };
    Http2Stream.prototype._sendEnd = function() {
        this._session._put(h2.DATA, END_STREAM, this.id, null);
        this._sentEnd = true;
        this._half();
    };

    Http2Stream.prototype._mustBeOpen = function() {
        if (this.closed) throw error(Error, 'ERR_HTTP2_INVALID_STREAM', 'The stream has been destroyed');
    };

    Http2Stream.prototype.sendTrailers = function(headers) {
        this._mustBeOpen();
        if (this.sentTrailers) throw error(Error, 'ERR_HTTP2_TRAILERS_ALREADY_SENT', 'Trailing headers have already been sent');
        if (!this._onTrailers) {
            throw error(Error, 'ERR_HTTP2_TRAILERS_NOT_READY', 'Trailing headers cannot be sent until after the wantTrailers event is emitted');
        }
        var made = listOf(headers, 'trailers'), cb = this._onTrailers;
        this.sentTrailers = headers;
        this._onTrailers = null;
        if (made.list.length) {
            this._session._sendHeaders(this.id, made.list, made.sensitive, END_STREAM);
            this._sentEnd = true;
            this._half();
        } else {
            this._sendEnd();
        }
        cb();
    };

    // ── Its end ──────────────────────────────────────────────────────────────

    Http2Stream.prototype.close = function(code, cb) {
        var self = this;
        code = code === undefined ? E.NO_ERROR : code;
        if (typeof code !== 'number') throw node.badArg('code', 'of type number', code);
        if (!(code >= 0 && code <= 0xffffffff)) throw node.outOfRange('code', '>= 0 && <= 4294967295', code);
        if (typeof cb === 'function') this.once('close', cb);
        if (this.closed) return;
        this._closing = true;
        this.rstCode = code;
        function over() {
            if (self.destroyed || self._gotEnd) return;
            self._session._reset(self.id, code);
            self._rst = true;
            self.destroy();
        }
        if (code !== E.NO_ERROR || this.id === undefined) { this.destroy(); return; }
        if (this.writableFinished) { over(); return; }
        // What was written goes first.
        this.once('finish', over);
        if (!this.writableEnded) this.end();
    };

    Http2Stream.prototype._destroy = function(err, cb) {
        var session = this._session, done = this._gotEnd && this._sentEnd, code;
        clearTimeout(this._idleTimer);
        this._idleTimer = null;
        if (err) code = err.name === 'AbortError' ? E.CANCEL : this.rstCode || E.INTERNAL_ERROR;
        else code = this.rstCode || (done || this._rst ? E.NO_ERROR : E.CANCEL);
        this.rstCode = code;
        if (this.id === undefined) {
            var at = session._waiting.indexOf(this);
            if (at >= 0) session._waiting.splice(at, 1);
        } else {
            if (!done && !this._rst) session._reset(this.id, code);
            session._streams.delete(this.id);
            session._ready.delete(this);
            this._leave();
        }
        if (!err && code !== E.NO_ERROR && code !== E.CANCEL) {
            err = error(Error, 'ERR_HTTP2_STREAM_ERROR', 'Stream closed with error code ' + (h2.ERRORS[code] ? 'NGHTTP2_' + h2.ERRORS[code] : code));
        }
        if (!done && !this.writableEnded) {
            this.aborted = true;
            this.emit('aborted');
        }
        var out = this._out;
        this._out = this._later = this._onTrailers = null;
        if (out && err) out.cb(err);
        cb(err);
        this.session = undefined;
        node.tick(function() { session._perhapsDone(); });
    };

    // ── A client's ───────────────────────────────────────────────────────────

    function ClientHttp2Stream(session) {
        Http2Stream.call(this, session);
        this._responded = false;
        this._pushed = false;
        this._method = undefined;
    }
    node.inherits(ClientHttp2Stream, Http2Stream);
    ClientHttp2Stream.prototype._isServer = false;

    ClientHttp2Stream.prototype._go = function(id) {
        this._admit(id, '_mine');
        var made = this._made, later = this._later;
        this._made = this._later = null;
        this._session._sendHeaders(id, made.list, made.sensitive, this.endAfterHeaders ? END_STREAM : 0);
        if (this.endAfterHeaders) this._sentEnd = true;
        this.emit('ready');
        if (later && !this.destroyed) later();
    };

    function ClientHttp2Session(options, socket) { Session.call(this, options, socket, false); }
    node.inherits(ClientHttp2Session, Session);

    ClientHttp2Session.prototype.request = function(headers, options) {
        this._mustBeOpen();
        if (this.closed) throw error(Error, 'ERR_HTTP2_GOAWAY_SESSION', 'New streams cannot be created after receiving a GOAWAY');
        options = options || {};
        var made = listOf(headers, 'request'), has = Object.create(null), list = made.list;
        for (var i = 0; i < list.length; i += 2) has[list[i]] = list[i + 1];
        var more = [], method = has[':method'] || 'GET', plain = method === 'CONNECT' && has[':protocol'] === undefined;
        if (!has[':method']) more.push(':method', 'GET');
        if (!has[':authority'] && !has['host'] && !plain) more.push(':authority', this._authority);
        if (plain) {
            if (!has[':authority']) throw error(Error, 'ERR_HTTP2_CONNECT_AUTHORITY', ':authority header is required for CONNECT requests');
            if (has[':scheme']) throw error(Error, 'ERR_HTTP2_CONNECT_SCHEME', 'The :scheme header is forbidden for CONNECT requests');
            if (has[':path']) throw error(Error, 'ERR_HTTP2_CONNECT_PATH', 'The :path header is forbidden for CONNECT requests');
        } else {
            if (!has[':scheme']) more.push(':scheme', this._scheme);
            if (!has[':path']) more.push(':path', '/');
        }
        made.list = more.concat(list);

        var req = new ClientHttp2Stream(this), sent = Object.create(null);
        for (i = 0; i < more.length; i += 2) sent[more[i]] = more[i + 1];
        req.sentHeaders = Object.assign(sent, Array.isArray(headers) ? has : headers);
        req._made = made;
        req._method = method;
        req._waitTrailers = !!options.waitForTrailers;
        req.endAfterHeaders = options.endStream === undefined ? /^(GET|HEAD|DELETE)$/.test(method) : !!options.endStream;
        if (options.signal) stream.addAbortSignal(options.signal, req);
        if (req.destroyed) return req;
        this._waiting.push(req);
        if (req.endAfterHeaders) req.end();
        this._open();
        return req;
    };

    // The server has something it was not asked for.
    ClientHttp2Session.prototype._promised = function(id, got) {
        var headers = got.tooLarge ? null : objectOf(got, 'request');
        if (!headers || this.listenerCount('stream') === 0) { this._reset(id, headers ? E.CANCEL : E.PROTOCOL_ERROR); return; }
        var pushed = new ClientHttp2Stream(this);
        pushed._pushed = pushed._sentEnd = true;
        pushed._method = headers[':method'];
        pushed._admit(id, '_theirs');
        pushed.end();
        this.emit('stream', pushed, headers, 4, got.headers);
    };

    // ── A server's ───────────────────────────────────────────────────────────

    function ServerHttp2Stream(session) {
        Http2Stream.call(this, session);
        this.headersSent = false;
        this.headRequest = false;
        this.on('finish', settle);
    }
    node.inherits(ServerHttp2Stream, Http2Stream);
    ServerHttp2Stream.prototype._isServer = true;
    getter(ServerHttp2Stream.prototype, 'pushAllowed', function() {
        return !this.closed && !this._session.closed && this._session.remoteSettings.enablePush && this.id % 2 === 1;
    });

    // The answer is out and nobody looked at the question's body.
    function settle() {
        var self = this;
        setTimeout(function() {
            if (self.destroyed || self.readableFlowing !== null || self.readableDidRead || self.listenerCount('readable')) return;
            if (self._gotEnd) self.resume();
            else self.close();
        }, 0);
    }

    ServerHttp2Stream.prototype.respond = function(headers, options) {
        this._mustBeOpen();
        if (this.headersSent) throw error(Error, 'ERR_HTTP2_HEADERS_SENT', 'Response has already been initiated.');
        options = options || {};
        var made = listOf(headers, 'response'), sent = Object.create(null), at = made.list.indexOf(':status');
        var status = at === 0 ? Number(made.list[1]) : 200;
        if (!(status >= 200 && status < 600)) {
            throw error(RangeError, status >= 100 && status < 200 ? 'ERR_HTTP2_INFO_STATUS_NOT_ALLOWED' : 'ERR_HTTP2_STATUS_INVALID',
                status >= 100 && status < 200 ? 'Informational status codes cannot be used' : 'Invalid status code: ' + made.list[1]);
        }
        if (at !== 0) { made.list.unshift(':status', '200'); sent[':status'] = 200; }
        var dated = made.list.some(function(name, i) { return i % 2 === 0 && name === 'date'; });
        if (!dated && options.sendDate !== false) made.list.push('date', sent.date = new Date().toUTCString());
        if (Array.isArray(headers)) for (var i = 0; i < made.list.length; i += 2) sent[made.list[i]] = made.list[i + 1];
        this.sentHeaders = Object.assign(sent, Array.isArray(headers) ? null : headers);
        this.headersSent = true;
        var ends = !!options.endStream || this.headRequest || status === 204 || status === 205 || status === 304;
        this._waitTrailers = !ends && !!options.waitForTrailers;
        this.endAfterHeaders = ends;
        this._session._sendHeaders(this.id, made.list, made.sensitive, ends ? END_STREAM : 0);
        if (!ends) return;
        this._sentEnd = true;
        this._half();
        if (!this.writableEnded) this.end();
    };

    ServerHttp2Stream.prototype.additionalHeaders = function(headers) {
        this._mustBeOpen();
        if (this.headersSent) throw error(Error, 'ERR_HTTP2_HEADERS_AFTER_RESPOND', 'Cannot specify additional headers after response initiated');
        var made = listOf(headers, 'response'), status = Number(made.list[0] === ':status' ? made.list[1] : 0);
        if (status === 101) throw error(Error, 'ERR_HTTP2_STATUS_101', 'HTTP status code 101 (Switching Protocols) is forbidden in HTTP/2');
        if (!(status >= 100 && status < 200)) throw error(RangeError, 'ERR_HTTP2_INVALID_INFO_STATUS', 'Invalid informational status code: ' + status);
        this.sentInfoHeaders.push(headers);
        this._session._sendHeaders(this.id, made.list, made.sensitive, 0);
    };

    ServerHttp2Stream.prototype.pushStream = function(headers, options, cb) {
        if (typeof options === 'function') { cb = options; options = undefined; }
        node.needFunction('callback', cb);
        if (this.id % 2 === 0) throw error(Error, 'ERR_HTTP2_NESTED_PUSH', 'A push stream cannot initiate another push stream.');
        this._mustBeOpen();
        if (!this.pushAllowed) throw error(Error, 'ERR_HTTP2_PUSH_DISABLED', 'HTTP/2 client has disabled push streams');
        var session = this._session, full = {}, id = session._nextId;
        full[':method'] = 'GET';
        full[':scheme'] = session.encrypted ? 'https' : 'http';
        full[':authority'] = this._authority;
        full[':path'] = '/';
        Object.assign(full, headers);
        if (headers && headers[kSensitive]) full[kSensitive] = headers[kSensitive];
        var made = listOf(full, 'request');
        if (session._mine >= session.remoteSettings.maxConcurrentStreams) {
            node.tick(cb, error(Error, 'ERR_HTTP2_OUT_OF_STREAMS', 'No stream ID is available because maximum stream ID has been reached'));
            return;
        }
        session._nextId += 2;
        session._sendHeaders(this.id, made.list, made.sensitive, 0, id);
        var pushed = new ServerHttp2Stream(session);
        pushed._authority = full[':authority'];
        pushed.headRequest = full[':method'] === 'HEAD';
        pushed._admit(id, '_mine');
        pushed._gotAll();
        node.tick(function() { cb(null, pushed, full); });
    };

    // From `fd`, which stays the caller's unless `own`.
    function sendFile(self, fd, own, headers, options) {
        var fs = node('fs');
        function fail(err) {
            if (own) fs.close(fd, function() {});
            if (typeof options.onError === 'function') options.onError(err);
            else self.destroy(err);
        }
        fs.fstat(fd, function(err, stat) {
            if (self.destroyed || self.closed) { if (own) fs.close(fd, function() {}); return; }
            if (err) { fail(err); return; }
            var offset = options.offset || 0, length = options.length === undefined || options.length < 0 ? -1 : options.length;
            if (!stat.isFile() && own) { fail(error(Error, 'ERR_HTTP2_SEND_FILE', 'Only regular files can be sent')); return; }
            headers = Object.assign({}, headers);
            var how = { offset: offset, length: length };
            try {
                if (typeof options.statCheck === 'function' && options.statCheck.call(self, stat, headers, how) === false) {
                    if (own) fs.close(fd, function() {});
                    return;
                }
                if (stat.isFile()) {
                    var left = Math.max(0, stat.size - how.offset);
                    length = how.length < 0 ? left : Math.min(left, how.length);
                    headers['content-length'] = length;
                }
                self.respond(headers, options);
            } catch (e) { fail(e); return; }
            if (self.writableEnded || length === 0) {
                if (own) fs.close(fd, function() {});
                if (!self.writableEnded) self.end();
                return;
            }
            var from = fs.createReadStream(null, { fd: fd, autoClose: own, start: how.offset, end: length < 0 ? undefined : how.offset + length - 1 });
            from.on('error', function(e) { self.destroy(e); });
            self.on('close', function() { from.destroy(); });
            from.pipe(self);
        });
    }
    ServerHttp2Stream.prototype.respondWithFD = function(fd, headers, options) {
        this._mustBeOpen();
        if (this.headersSent) throw error(Error, 'ERR_HTTP2_HEADERS_SENT', 'Response has already been initiated.');
        sendFile(this, typeof fd === 'number' ? fd : fd.fd, false, headers, options || {});
    };
    ServerHttp2Stream.prototype.respondWithFile = function(path, headers, options) {
        var self = this;
        this._mustBeOpen();
        if (this.headersSent) throw error(Error, 'ERR_HTTP2_HEADERS_SENT', 'Response has already been initiated.');
        options = options || {};
        node('fs').open(path, 'r', function(err, fd) {
            if (!err) sendFile(self, fd, true, headers, options);
            else if (typeof options.onError === 'function') options.onError(err);
            else self.destroy(err);
        });
    };

    function ServerHttp2Session(options, socket, server) {
        Session.call(this, options, socket, true);
        this.server = server;
    }
    node.inherits(ServerHttp2Session, Session);

    ServerHttp2Session.prototype._requested = function(id, got, ended) {
        var headers = got.tooLarge ? null : objectOf(got, 'request');
        var length = headers && headers['content-length'];
        if (!headers || (ended && Number(length || 0) !== 0)) {
            this._reset(id, got.tooLarge ? E.ENHANCE_YOUR_CALM : E.PROTOCOL_ERROR);
            return;
        }
        var made = new ServerHttp2Stream(this);
        made._admit(id, '_theirs');
        made._authority = headers[':authority'] || headers['host'];
        made.headRequest = headers[':method'] === 'HEAD';
        if (length !== undefined) made._expects = Number(length);
        if (ended) made._gotAll();
        this.emit('stream', made, headers, ended ? END_STREAM | 4 : 4, got.headers);
    };

    h2.sensitiveHeaders = kSensitive;
    h2.forbidden = forbidden;
    h2.Stream = Http2Stream;
    h2.ServerSession = ServerHttp2Session;
    h2.ClientSession = ClientHttp2Session;
})();
