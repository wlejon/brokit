// Node's `http`, what both sides share: status codes and methods, the checks on
// what goes in a head, the parser (llhttp, __brokit_http_parser_*) on a socket,
// and the two messages, IncomingMessage (a Readable) and OutgoingMessage (a
// Writable). The server is http_server.js and the client, with its Agent,
// http_client.js; the three are loaded together.
//
// Security default: like net.Server, server.listen(port) binds 127.0.0.1
// unless an explicit host ('0.0.0.0', interface IP, etc.) is passed.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var M = globalThis.__brokit_modules;
    var stream = node('stream');
    var Readable = stream.Readable, Writable = stream.Writable;
    var Buffer = globalThis.Buffer;
    var error = node.error;

    var STATUS_CODES = {
        100: 'Continue', 101: 'Switching Protocols', 102: 'Processing', 103: 'Early Hints',
        200: 'OK', 201: 'Created', 202: 'Accepted', 203: 'Non-Authoritative Information', 204: 'No Content',
        205: 'Reset Content', 206: 'Partial Content', 207: 'Multi-Status', 208: 'Already Reported', 226: 'IM Used',
        300: 'Multiple Choices', 301: 'Moved Permanently', 302: 'Found', 303: 'See Other', 304: 'Not Modified',
        305: 'Use Proxy', 307: 'Temporary Redirect', 308: 'Permanent Redirect',
        400: 'Bad Request', 401: 'Unauthorized', 402: 'Payment Required', 403: 'Forbidden', 404: 'Not Found',
        405: 'Method Not Allowed', 406: 'Not Acceptable', 407: 'Proxy Authentication Required', 408: 'Request Timeout',
        409: 'Conflict', 410: 'Gone', 411: 'Length Required', 412: 'Precondition Failed', 413: 'Payload Too Large',
        414: 'URI Too Long', 415: 'Unsupported Media Type', 416: 'Range Not Satisfiable', 417: 'Expectation Failed',
        418: "I'm a Teapot", 421: 'Misdirected Request', 422: 'Unprocessable Entity', 423: 'Locked',
        424: 'Failed Dependency', 425: 'Too Early', 426: 'Upgrade Required', 428: 'Precondition Required',
        429: 'Too Many Requests', 431: 'Request Header Fields Too Large', 451: 'Unavailable For Legal Reasons',
        500: 'Internal Server Error', 501: 'Not Implemented', 502: 'Bad Gateway', 503: 'Service Unavailable',
        504: 'Gateway Timeout', 505: 'HTTP Version Not Supported', 506: 'Variant Also Negotiates',
        507: 'Insufficient Storage', 508: 'Loop Detected', 509: 'Bandwidth Limit Exceeded', 510: 'Not Extended',
        511: 'Network Authentication Required'
    };

    var METHODS = [
        'ACL', 'BIND', 'CHECKOUT', 'CONNECT', 'COPY', 'DELETE', 'GET', 'HEAD',
        'LINK', 'LOCK', 'M-SEARCH', 'MERGE', 'MKACTIVITY', 'MKCALENDAR', 'MKCOL',
        'MOVE', 'NOTIFY', 'OPTIONS', 'PATCH', 'POST', 'PROPFIND', 'PROPPATCH',
        'PURGE', 'PUT', 'QUERY', 'REBIND', 'REPORT', 'SEARCH', 'SOURCE', 'SUBSCRIBE',
        'TRACE', 'UNBIND', 'UNLINK', 'UNLOCK', 'UNSUBSCRIBE'
    ];

    // The module is asked for first: a host may install it on that first read.
    function nativeZlib() {
        if (!M['zlib']) throw new Error("http: `decompress` needs the zlib module");
        return globalThis.__brokit_zlib;
    }

    // ── Checks ───────────────────────────────────────────────────────────────

    var HTTP_TOKEN_RE = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
    var HTTP_INVALID_HEADER_VAL_RE = /[\r\n\x00-\x08\x0b-\x1f\x7f]/;
    var HTTP_INVALID_PATH_RE = /[\x00-\x20\x7f]/;

    function validateHeaderName(name) {
        var s = String(name);
        if (!HTTP_TOKEN_RE.test(s)) {
            throw error(TypeError, 'ERR_INVALID_HTTP_TOKEN', 'Invalid HTTP header name: ' + s);
        }
        return s;
    }

    function validateHeaderValue(name, value) {
        if (value === undefined) {
            throw error(TypeError, 'ERR_HTTP_INVALID_HEADER_VALUE', 'Invalid value "undefined" for header "' + name + '"');
        }
        (Array.isArray(value) ? value : [value]).forEach(function(item) {
            if (HTTP_INVALID_HEADER_VAL_RE.test(String(item))) {
                throw error(TypeError, 'ERR_INVALID_CHAR', 'Invalid character in header content ["' + name + '"]');
            }
        });
        return value;
    }

    function validateStatusMessage(msg) {
        var s = String(msg);
        if (HTTP_INVALID_HEADER_VAL_RE.test(s)) {
            throw error(TypeError, 'ERR_INVALID_CHAR', 'Invalid character in statusMessage');
        }
        return s;
    }

    function validateMethod(method) {
        var s = String(method);
        if (!HTTP_TOKEN_RE.test(s)) throw error(TypeError, 'ERR_INVALID_HTTP_TOKEN', 'Invalid HTTP method: ' + s);
        return s;
    }

    function validatePath(path) {
        var s = String(path);
        if (s.length === 0 || HTTP_INVALID_PATH_RE.test(s)) {
            throw error(TypeError, 'ERR_UNESCAPED_CHARACTERS', 'Invalid HTTP request path');
        }
        return s;
    }

    function resetError(message) { return error(Error, 'ECONNRESET', message); }

    // ── The parser on a socket ───────────────────────────────────────────────

    // Every event of the bytes `socket` gives goes to `on[event.type]`, until
    // the answer's detach(). `on.end` is the end of the socket's own bytes.
    // `skip` is __brokit_http_parser_create's.
    function parse(socket, isResponse, skip, on) {
        var id = globalThis.__brokit_http_parser_create(isResponse, skip), off = false;
        function tell(event) {
            if (off || !on[event.type]) return;
            try {
                on[event.type](event);
            } catch (err) {
                // A listener that throws does not cost the connection the
                // rest of what came with it.
                if (typeof globalThis.reportError === 'function') globalThis.reportError(err);
                else console.error(err);
            }
        }
        function ondata(chunk) { if (!off) globalThis.__brokit_http_parser_execute(id, chunk).forEach(tell); }
        function onend() {
            if (off) return;
            // (A response the end cuts short is a lost connection, as `on.end`
            // finds, and not one that says something wrong.)
            globalThis.__brokit_http_parser_finish(id).forEach(function(event) {
                if (!isResponse || event.type !== 'error') tell(event);
            });
            tell({ type: 'end' });
        }
        socket.on('data', ondata);
        socket.on('end', onend);
        return {
            detach: function() {
                if (off) return;
                off = true;
                globalThis.__brokit_http_parser_destroy(id);
                socket.removeListener('data', ondata);
                socket.removeListener('end', onend);
                // (Nobody listens now: what comes waits for whoever does next.)
                if (socket._readableState && !socket.listenerCount('data')) socket._readableState.flowing = null;
            }
        };
    }

    // ── IncomingMessage ──────────────────────────────────────────────────────

    // Headers of which a second one is not added to the first.
    var single = Object.create(null);
    ['age', 'authorization', 'content-length', 'content-type', 'etag', 'expires', 'from', 'host', 'if-modified-since',
        'if-unmodified-since', 'last-modified', 'location', 'max-forwards', 'proxy-authorization', 'referer',
        'retry-after', 'server', 'user-agent'].forEach(function(name) { single[name] = true; });

    function headerMap(raw) {
        var headers = {};
        for (var i = 0; i + 1 < raw.length; i += 2) {
            var k = String(raw[i]).toLowerCase(), v = String(raw[i + 1]);
            var have = Object.prototype.hasOwnProperty.call(headers, k);
            if (k === 'set-cookie') { if (have) headers[k].push(v); else headers[k] = [v]; }
            else if (!have) Object.defineProperty(headers, k, { value: v, writable: true, enumerable: true, configurable: true });
            else if (!single[k]) headers[k] += (k === 'cookie' ? '; ' : ', ') + v;
        }
        return headers;
    }
    function distinct(raw) {
        var out = Object.create(null);
        for (var i = 0; i + 1 < raw.length; i += 2) {
            var k = String(raw[i]).toLowerCase();
            (out[k] || (out[k] = [])).push(String(raw[i + 1]));
        }
        return out;
    }

    function IncomingMessage(socket) {
        if (!(this instanceof IncomingMessage)) return new IncomingMessage(socket);
        Readable.call(this, socket && socket.readableHighWaterMark ? { highWaterMark: socket.readableHighWaterMark } : undefined);
        this.socket = socket || null;
        this.httpVersionMajor = null;
        this.httpVersionMinor = null;
        this.httpVersion = null;
        this.complete = false;
        this.rawHeaders = [];
        this.rawTrailers = [];
        this.trailers = {};
        this.headers = {};
        this.aborted = false;
        this.upgrade = null;
        this.url = '';
        this.method = null;
        this.statusCode = null;
        this.statusMessage = null;
        this._dumped = false;
        this._held = false;         // the socket waits for this to be read
        this._decoder = null;       // of the Content-Encoding, for a request with `decompress`
        this._decoded = false;      // it was given something
    }
    node.inherits(IncomingMessage, Readable);

    // What the parser's 'headers' event says.
    IncomingMessage.prototype._start = function(ev) {
        this.method = ev.method || null;
        this.url = ev.url || '';
        this.statusCode = ev.statusCode || null;
        this.statusMessage = ev.statusCode ? ev.statusMessage || STATUS_CODES[ev.statusCode] || '' : null;
        this.httpVersionMajor = ev.versionMajor;
        this.httpVersionMinor = ev.versionMinor;
        this.httpVersion = ev.versionMajor + '.' + ev.versionMinor;
        this.rawHeaders = ev.rawHeaders || [];
        this.headers = headerMap(this.rawHeaders);
        this.upgrade = !!ev.upgrade;
        this.shouldKeepAlive = !!ev.shouldKeepAlive;
        return this;
    };
    Object.defineProperty(IncomingMessage.prototype, 'connection', {
        get: function() { return this.socket; }, set: function(v) { this.socket = v; }, configurable: true
    });
    Object.defineProperty(IncomingMessage.prototype, 'headersDistinct', { get: function() { return distinct(this.rawHeaders); }, configurable: true });
    Object.defineProperty(IncomingMessage.prototype, 'trailersDistinct', { get: function() { return distinct(this.rawTrailers); }, configurable: true });

    IncomingMessage.prototype._read = function() {
        if (this._held) { this._held = false; if (this.socket) this.socket.resume(); }
    };

    // What the decoder makes of `u8`; null once the body turned out to be damaged.
    IncomingMessage.prototype._decode = function(u8, op) {
        var out, failure = null;
        try {
            out = this._decoder.run(u8, op, 0x40000000);
            if (out === undefined) failure = new Error('the decoded body is too large');
        } catch (e) { failure = e; }
        if (!failure) return out;
        failure.code = 'Z_DATA_ERROR';
        this.destroy(failure);
        return null;
    };

    IncomingMessage.prototype._body = function(u8) {
        if (this._dumped || this.destroyed) return;
        if (this._decoder) {
            this._decoded = true;
            u8 = this._decode(u8, 0);
            if (!u8 || !u8.length) return;
        }
        if (!this.push(node.buffer(u8)) && this.socket && !this._held) {
            this._held = true;
            this.socket.pause();
        }
    };

    IncomingMessage.prototype._done = function(ev) {
        if (this.complete || this.destroyed) return;
        if (this._decoder && this._decoded) {
            var rest = this._decode(new Uint8Array(0), 2);
            if (!rest) return;
            if (rest.length) this.push(node.buffer(rest));
        }
        this.complete = true;
        if (ev && ev.rawTrailers) {
            this.rawTrailers = ev.rawTrailers;
            this.trailers = headerMap(ev.rawTrailers);
        }
        this.push(null);
        this._release();
    };
    IncomingMessage.prototype._release = function() {
        if (this._held) { this._held = false; if (this.socket) this.socket.resume(); }
    };

    // Nobody will read the rest.
    IncomingMessage.prototype._dump = function() {
        if (this._dumped) return;
        this._dumped = true;
        this._release();
        this.resume();
    };

    IncomingMessage.prototype._destroy = function(err, cb) {
        var self = this;
        if (!this.complete) {
            if (this.statusCode || this.method) {
                this.aborted = true;
                this.emit('aborted');
            }
            if (this.socket && !this.socket.destroyed) this.socket.destroy(this.statusCode ? undefined : err);
        }
        // An error nobody listens for is a connection that went, not a fault
        // of the program.
        node.tick(function() { cb(err && self.listenerCount('error') === 0 ? null : err); });
    };

    IncomingMessage.prototype.setTimeout = function(ms, cb) {
        if (cb) this.on('timeout', cb);
        if (this.socket) this.socket.setTimeout(ms);
        return this;
    };

    // ── OutgoingMessage ──────────────────────────────────────────────────────

    // A subclass has _firstLine(), and _implicitHeader(), which settles the
    // headers when the body begins without anyone having said so.
    function OutgoingMessage(options) {
        Writable.call(this, options && options.highWaterMark !== undefined ? { highWaterMark: options.highWaterMark } : undefined);
        this.socket = null;
        this.sendDate = false;
        this.shouldKeepAlive = true;
        this.chunkedEncoding = false;
        this._headers = Object.create(null);     // lowerKey -> { name, value }
        this._removed = Object.create(null);     // what the program took out is not put back
        this._trailers = '';
        this._settled = false;                   // no header can be added
        this._headSent = false;                  // they are made, and on their way
        this._hasBody = true;
        this._length = null;                     // of the body, when all of it is known
        this._held = [];                         // written before there is a socket for it
    }
    node.inherits(OutgoingMessage, Writable);

    function property(name, get, set) {
        Object.defineProperty(OutgoingMessage.prototype, name, { get: get, set: set, configurable: true });
    }
    property('headersSent', function() { return this._settled; });
    property('_header', function() { return this._settled ? this._firstLine() + '\r\n' : null; });
    property('finished', function() { return this.writableEnded; });
    property('connection', function() { return this.socket; }, function(v) { this.socket = v; });

    function sent(what) {
        return error(Error, 'ERR_HTTP_HEADERS_SENT', 'Cannot ' + what + ' headers after they are sent to the client');
    }

    OutgoingMessage.prototype.setHeader = function(name, value) {
        if (this._settled) throw sent('set');
        var clean = validateHeaderName(name);
        validateHeaderValue(clean, value);
        this._headers[clean.toLowerCase()] = { name: clean, value: value };
        return this;
    };
    OutgoingMessage.prototype.appendHeader = function(name, value) {
        var had = this.getHeader(name);
        return this.setHeader(name, had === undefined ? value : [].concat(had, value));
    };
    OutgoingMessage.prototype.setHeaders = function(headers) {
        var self = this;
        if (!headers || typeof headers.forEach !== 'function' || Array.isArray(headers)) {
            throw node.badArg('headers', 'an instance of Headers or Map', headers);
        }
        var cookies = typeof headers.getSetCookie === 'function' ? headers.getSetCookie() : [];
        headers.forEach(function(value, name) { if (!cookies.length || name !== 'set-cookie') self.setHeader(name, value); });
        if (cookies.length) this.setHeader('Set-Cookie', cookies);
        return this;
    };
    OutgoingMessage.prototype.getHeader = function(name) {
        var entry = this._headers[String(name).toLowerCase()];
        return entry ? entry.value : undefined;
    };
    OutgoingMessage.prototype.getHeaders = function() {
        var out = Object.create(null);
        for (var k in this._headers) out[k] = this._headers[k].value;
        return out;
    };
    OutgoingMessage.prototype.getHeaderNames = function() { return Object.keys(this._headers); };
    OutgoingMessage.prototype.getRawHeaderNames = function() {
        var headers = this._headers;
        return Object.keys(headers).map(function(k) { return headers[k].name; });
    };
    OutgoingMessage.prototype.hasHeader = function(name) { return String(name).toLowerCase() in this._headers; };
    OutgoingMessage.prototype.removeHeader = function(name) {
        if (this._settled) throw sent('remove');
        var key = String(name).toLowerCase();
        delete this._headers[key];
        this._removed[key] = true;
    };
    // From an object, a list of pairs or a flat list of names and values.
    OutgoingMessage.prototype._addHeaders = function(headers) {
        var self = this;
        if (!headers) return;
        if (Array.isArray(headers)) {
            var pairs = headers;
            if (headers.length && !Array.isArray(headers[0])) {
                pairs = [];
                for (var i = 0; i + 1 < headers.length; i += 2) pairs.push([headers[i], headers[i + 1]]);
            }
            var seen = Object.create(null);
            pairs.forEach(function(pair) {
                var key = String(pair[0]).toLowerCase();
                if (seen[key]) self.appendHeader(pair[0], pair[1]);
                else self.setHeader(pair[0], pair[1]);
                seen[key] = true;
            });
            return;
        }
        Object.keys(headers).forEach(function(name) { self.setHeader(name, headers[name]); });
    };
    OutgoingMessage.prototype.addTrailers = function(headers) {
        var self = this;
        (Array.isArray(headers) ? headers : Object.keys(headers).map(function(k) { return [k, headers[k]]; })).forEach(function(pair) {
            var name = validateHeaderName(pair[0]);
            validateHeaderValue(name, pair[1]);
            self._trailers += name + ': ' + pair[1] + '\r\n';
        });
    };

    // The head as bytes; `length` is the body's, null when it is not known yet.
    OutgoingMessage.prototype._makeHead = function(length) {
        var lines = [this._firstLine()], headers = this._headers, self = this;
        function wants(key) { return !headers[key] && !self._removed[key]; }

        if (this.sendDate && wants('date')) lines.push('Date: ' + new Date().toUTCString());
        var coding = headers['transfer-encoding'];
        if (coding) {
            this.chunkedEncoding = /\bchunked\b/i.test(String(coding.value));
        } else if (!headers['content-length'] && this._mayHaveBody()) {
            if (length !== null && !this._trailers) {
                if (wants('content-length') && (length > 0 || this._saysEmpty())) lines.push('Content-Length: ' + length);
            } else if (wants('transfer-encoding') && this._mayChunk()) {
                lines.push('Transfer-Encoding: chunked');
                this.chunkedEncoding = true;
            } else {
                this.shouldKeepAlive = false;    // the end of the connection is the end of the body
            }
        }
        if (headers['connection']) {
            var said = String(headers['connection'].value);
            if (/\bclose\b/i.test(said)) this.shouldKeepAlive = false;
            else if (/\bkeep-alive\b/i.test(said)) this.shouldKeepAlive = true;
        } else if (wants('connection')) {
            lines.push('Connection: ' + (this.shouldKeepAlive ? 'keep-alive' : 'close'));
            if (this.shouldKeepAlive && this._keepAliveHeader && wants('keep-alive')) lines.push('Keep-Alive: ' + this._keepAliveHeader);
        }
        for (var k in headers) {
            var name = headers[k].name, value = headers[k].value;
            if (Array.isArray(value) && k !== 'cookie') value.forEach(function(v) { lines.push(name + ': ' + v); });
            else lines.push(name + ': ' + (Array.isArray(value) ? value.join('; ') : value));
        }
        this._headSent = true;
        return Buffer.from(lines.join('\r\n') + '\r\n\r\n', 'latin1');
    };
    OutgoingMessage.prototype._mayHaveBody = function() { return true; };
    OutgoingMessage.prototype._saysEmpty = function() { return true; };
    OutgoingMessage.prototype._mayChunk = function() { return true; };

    // `parts` to the socket together, or kept until there is one.
    OutgoingMessage.prototype._out = function(parts, cb) {
        if (this._held) { this._held.push([parts, cb]); return; }
        var socket = this.socket;
        if (!socket || socket.destroyed) { cb(); return; }
        if (!parts.length) { cb(); return; }
        socket.cork();
        for (var i = 0; i < parts.length; i++) {
            if (i < parts.length - 1) socket.write(parts[i]);
            // (A socket that went tells of it by closing, not here.)
            else socket.write(parts[i], function() { cb(); });
        }
        socket.uncork();
    };
    // The socket is this message's to write to.
    OutgoingMessage.prototype._open = function(socket) {
        var held = this._held, self = this;
        this.socket = socket;
        this._held = null;
        if (held) held.forEach(function(entry) { self._out(entry[0], entry[1]); });
        this.emit('socket', socket);
    };

    OutgoingMessage.prototype._frame = function(chunk) {
        if (!this._hasBody || !chunk.length) return [];
        return this.chunkedEncoding ? [Buffer.from(chunk.length.toString(16) + '\r\n', 'latin1'), chunk, Buffer.from('\r\n')] : [chunk];
    };
    OutgoingMessage.prototype._write = function(chunk, encoding, cb) {
        var head = this._headSent ? [] : [this._makeHead(this._length)];
        this._out(head.concat(this._frame(chunk)), cb);
    };
    OutgoingMessage.prototype._writev = function(list, cb) {
        this._write(Buffer.concat(list.map(function(entry) { return entry.chunk; })), 'buffer', cb);
    };
    OutgoingMessage.prototype._final = function(cb) {
        var parts = this._headSent ? [] : [this._makeHead(this._length === null ? 0 : this._length)];
        if (this.chunkedEncoding && this._hasBody) parts.push(Buffer.from('0\r\n' + this._trailers + '\r\n', 'latin1'));
        this._out(parts, cb);
    };

    OutgoingMessage.prototype.write = function(chunk, encoding, cb) {
        if (!this._settled && !this.writableEnded && !this.destroyed) this._implicitHeader();
        return Writable.prototype.write.call(this, chunk, encoding, cb);
    };
    OutgoingMessage.prototype.end = function(chunk, encoding, cb) {
        if (typeof chunk === 'function') { cb = chunk; chunk = encoding = undefined; }
        else if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
        if (this.writableEnded) {
            if (typeof cb === 'function') {
                if (this.writableFinished) node.tick(cb, error(Error, 'ERR_STREAM_ALREADY_FINISHED', 'Cannot call end after a stream was finished'));
                else this.once('finish', cb);
            }
            return this;
        }
        if (chunk === null) chunk = undefined;
        // All of the body at once: its length is known.
        if (!this._headSent && this.writableLength === 0) {
            this._length = chunk === undefined ? 0 : typeof chunk === 'string' ? Buffer.byteLength(chunk, encoding || 'utf8') : chunk.byteLength;
        }
        if (!this._settled) this._implicitHeader();
        return Writable.prototype.end.call(this, chunk, encoding, cb);
    };
    OutgoingMessage.prototype.flushHeaders = function() {
        if (!this._settled) this._implicitHeader();
        if (!this._headSent) this._out([this._makeHead(null)], function() {});
    };
    OutgoingMessage.prototype._destroy = function(err, cb) {
        if (!this.writableFinished && this.socket && !this.socket.destroyed) this.socket.destroy();
        cb(err);
    };
    OutgoingMessage.prototype.setTimeout = function(ms, cb) {
        if (cb) this.on('timeout', cb);
        if (this.socket) this.socket.setTimeout(ms);
        else this.once('socket', function(socket) { socket.setTimeout(ms); });
        return this;
    };
    OutgoingMessage.prototype.pipe = function() { this.emit('error', error(Error, 'ERR_STREAM_CANNOT_PIPE', 'Cannot pipe, not readable')); };

    M['http'] = {
        STATUS_CODES: STATUS_CODES, METHODS: METHODS, maxHeaderSize: 16384,
        IncomingMessage: IncomingMessage, OutgoingMessage: OutgoingMessage,
        validateHeaderName: function(name) { validateHeaderName(name); },
        validateHeaderValue: function(name, value) { validateHeaderValue(name, value); },
        setMaxIdleHTTPParsers: function() {}
    };
    // What the other two files take from here.
    Object.defineProperty(M['http'], '__shared', {
        value: {
            parse: parse, nativeZlib: nativeZlib, validateMethod: validateMethod, validatePath: validatePath,
            validateStatusMessage: validateStatusMessage, resetError: resetError
        }
    });
})();
