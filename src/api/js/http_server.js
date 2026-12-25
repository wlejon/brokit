// http.Server and ServerResponse (http.js has what they share with the client).
//
// A connection's requests are answered in the order they came, whatever order
// they are finished in, and it stays open for more until keepAliveTimeout.
// close() closes the connections that wait for a request, and each other one
// once its response is done.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var http = globalThis.__brokit_modules['http'];
    var shared = http.__shared;
    var net = node('net');
    var Buffer = globalThis.Buffer;
    var error = node.error;

    // ── ServerResponse ───────────────────────────────────────────────────────

    function ServerResponse(req, options) {
        if (!(this instanceof ServerResponse)) return new ServerResponse(req, options);
        http.OutgoingMessage.call(this, options);
        this.req = req;
        this.statusCode = 200;
        this.statusMessage = undefined;
        this.sendDate = true;
        this.strictContentLength = false;
        this.shouldKeepAlive = req ? req.shouldKeepAlive !== false : true;
        this._old = !!req && req.httpVersionMajor === 1 && req.httpVersionMinor === 0;   // knows no chunks
        if (req && req.method === 'HEAD') this._hasBody = false;
    }
    node.inherits(ServerResponse, http.OutgoingMessage);

    ServerResponse.prototype._firstLine = function() {
        var reason = this.statusMessage !== undefined ? this.statusMessage : http.STATUS_CODES[this.statusCode] || 'unknown';
        return 'HTTP/1.1 ' + this.statusCode + ' ' + reason;
    };
    ServerResponse.prototype._mayHaveBody = function() {
        return this.statusCode !== 204 && this.statusCode !== 304 && this.statusCode >= 200;
    };
    ServerResponse.prototype._mayChunk = function() { return !this._old; };
    ServerResponse.prototype._implicitHeader = function() { this.writeHead(this.statusCode); };

    ServerResponse.prototype.writeHead = function(statusCode, statusMessage, headers) {
        if (this._settled) throw error(Error, 'ERR_HTTP_HEADERS_SENT', 'Cannot write headers after they are sent to the client');
        var code = statusCode | 0;
        if (code < 100 || code > 999) throw error(RangeError, 'ERR_HTTP_INVALID_STATUS_CODE', 'Invalid status code: ' + statusCode);
        if (statusMessage !== null && typeof statusMessage === 'object') {
            headers = statusMessage;
            statusMessage = undefined;
        }
        this.statusCode = code;
        if (statusMessage !== undefined) this.statusMessage = statusMessage;
        if (this.statusMessage !== undefined) this.statusMessage = shared.validateStatusMessage(this.statusMessage);
        this._addHeaders(headers);
        if (!this._mayHaveBody()) this._hasBody = false;
        this._settled = true;
        return this;
    };
    ServerResponse.prototype.writeHeader = ServerResponse.prototype.writeHead;

    function interim(res, line, headers, cb) {
        var text = 'HTTP/1.1 ' + line + '\r\n';
        Object.keys(headers || {}).forEach(function(name) {
            [].concat(headers[name]).forEach(function(v) {
                http.validateHeaderName(name);
                http.validateHeaderValue(name, v);
                text += name + ': ' + v + '\r\n';
            });
        });
        res._out([Buffer.from(text + '\r\n', 'latin1')], cb || function() {});
    }
    ServerResponse.prototype.writeContinue = function(cb) { interim(this, '100 Continue', null, cb); };
    ServerResponse.prototype.writeProcessing = function() { interim(this, '102 Processing'); };
    ServerResponse.prototype.writeEarlyHints = function(hints, cb) { interim(this, '103 Early Hints', hints, cb); };

    ServerResponse.prototype.assignSocket = function(socket) { this._open(socket); };
    ServerResponse.prototype.detachSocket = function() { this.socket = null; };

    // ── Server ───────────────────────────────────────────────────────────────

    function Server(options, requestListener) {
        if (!(this instanceof Server)) return new Server(options, requestListener);
        if (typeof options === 'function') {
            requestListener = options;
            options = {};
        }
        options = options || {};
        // (A client that has sent its end still reads its answer.)
        net.Server.call(this, { allowHalfOpen: true });
        setUp(this, options, requestListener);
        this.on('connection', serve);
    }
    node.inherits(Server, net.Server);

    // What serve() below finds on its server, be it this one or https's.
    function setUp(server, options, requestListener) {
        server._IncomingMessage = options.IncomingMessage || http.IncomingMessage;
        server._ServerResponse = options.ServerResponse || ServerResponse;
        server.timeout = 0;
        server.keepAliveTimeout = options.keepAliveTimeout === undefined ? 5000 : options.keepAliveTimeout;
        server.requestTimeout = options.requestTimeout === undefined ? 300000 : options.requestTimeout;
        server.headersTimeout = options.headersTimeout === undefined ? 60000 : options.headersTimeout;
        server.maxHeadersCount = null;
        server.maxRequestsPerSocket = 0;
        server._stopping = false;
        if (typeof requestListener === 'function') server.on('request', requestListener);
    }
    shared.serving = { setUp: setUp, serve: serve };

    Server.prototype.setTimeout = function(ms, cb) {
        if (typeof ms === 'function') { cb = ms; ms = 0; }
        this.timeout = ms;
        if (cb) this.on('timeout', cb);
        return this;
    };
    Server.prototype.listen = function() {
        this._stopping = false;
        return net.Server.prototype.listen.apply(this, arguments);
    };
    Server.prototype.closeAllConnections = function() { this._open.forEach(function(socket) { socket.destroy(); }); };
    Server.prototype.closeIdleConnections = function() {
        this._open.forEach(function(socket) { if (socket._http && socket._http.idle()) socket.destroy(); });
    };
    Server.prototype.close = function(cb) {
        this._stopping = true;
        net.Server.prototype.close.call(this, cb);
        this.closeIdleConnections();
        return this;
    };

    // One connection.
    function serve(socket) {
        var server = this;
        var answers = [];       // the responses that are not done, first come first
        var req = null;         // the request that is being read
        var idleTimer = null, served = 0, last = false;

        function rest() {       // nothing to answer: wait for more, not for ever
            clearTimeout(idleTimer);
            if (server._stopping) { socket.destroy(); return; }
            if (server.keepAliveTimeout > 0) {
                idleTimer = setTimeout(function() { if (!answers.length && !req) socket.destroy(); }, server.keepAliveTimeout + 1000);
            }
        }
        socket._http = { idle: function() { return !answers.length && !req; } };

        function answer(message, ev) {
            var res = new server._ServerResponse(message);
            if (last || (server.maxRequestsPerSocket > 0 && ++served >= server.maxRequestsPerSocket)) res.shouldKeepAlive = false;
            if (server.keepAliveTimeout > 0) res._keepAliveHeader = 'timeout=' + Math.floor(server.keepAliveTimeout / 1000);
            answers.push(res);
            res.on('finish', function() {
                message._dump();
                answers.shift();
                res.detachSocket(socket);
                if (!res.shouldKeepAlive || server._stopping) {
                    last = true;
                    // Whatever else came on this connection is not answered.
                    parser.detach();
                    answers.forEach(function(r) { r.destroy(); });
                    answers.length = 0;
                    socket.on('data', function() {});
                    socket.end();
                    return;
                }
                if (answers.length) answers[0].assignSocket(socket);
                else if (!req) rest();
            });
            if (answers.length === 1) res.assignSocket(socket);

            var expect = message.headers['expect'];
            if (expect !== undefined && ev.versionMinor >= 1) {
                if (!/^100-continue$/i.test(expect)) {
                    if (server.listenerCount('checkExpectation') > 0) { server.emit('checkExpectation', message, res); return; }
                    res.writeHead(417);
                    res.end();
                    return;
                }
                if (server.listenerCount('checkContinue') > 0) { server.emit('checkContinue', message, res); return; }
                res.writeContinue();
            }
            server.emit('request', message, res);
        }

        var parser = shared.parse(socket, false, 0, {
            headers: function(ev) {
                clearTimeout(idleTimer);
                req = new server._IncomingMessage(socket)._start(ev);
                if (!ev.upgrade) answer(req, ev);
            },
            body: function(ev) { if (req && !req.upgrade) req._body(ev.data); },
            complete: function(ev) {
                if (!req || req.upgrade) return;
                var done = req;
                req = null;
                done._done(ev);
                if (!answers.length) rest();
            },
            upgrade: function(ev) {
                var up = req, event = up && up.method === 'CONNECT' ? 'connect' : 'upgrade';
                req = null;
                parser.detach();
                clearTimeout(idleTimer);
                socket._http = null;
                socket.removeListener('close', onclose);
                socket.removeListener('error', onerror);
                socket.removeListener('timeout', ontimeout);
                if (up && server.listenerCount(event) > 0) server.emit(event, up, socket, node.buffer(ev.head));
                else socket.destroy();
            },
            error: function(ev) {
                parser.detach();
                var err = error(Error, ev.code, 'Parse Error: ' + ev.reason);
                err.reason = ev.reason;
                if (server.listenerCount('clientError') > 0) { server.emit('clientError', err, socket); return; }
                if (socket.writable && !(answers.length && answers[0]._headSent)) {
                    socket.on('data', function() {});
                    socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
                } else {
                    socket.destroy(err);
                }
            },
            // The client sends no more: once its last answer is out, neither do we.
            end: function() {
                last = true;
                if (!answers.length) { socket.end(); return; }
                answers.forEach(function(res) { res.shouldKeepAlive = false; });
            }
        });

        function onclose() {
            clearTimeout(idleTimer);
            parser.detach();
            var gone = answers.splice(0), cut = req;
            req = null;
            if (cut) cut.destroy(shared.resetError('aborted'));
            gone.forEach(function(res) { if (!res.writableFinished) res.destroy(); });
        }
        function onerror(err) {
            if (server.listenerCount('clientError') > 0) server.emit('clientError', err, socket);
        }
        function ontimeout() {
            if (answers.length && answers[0].emit('timeout', socket)) return;
            if (!server.emit('timeout', socket)) socket.destroy();
        }
        socket.on('close', onclose);
        socket.on('error', onerror);
        socket.on('timeout', ontimeout);
        if (server.timeout > 0) socket.setTimeout(server.timeout);
    }

    http.ServerResponse = ServerResponse;
    http.Server = Server;
    http.createServer = function(options, requestListener) { return new Server(options, requestListener); };
})();
