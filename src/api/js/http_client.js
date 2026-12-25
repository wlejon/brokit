// http.request, http.get and the Agent that keeps connections for the next
// request to the same place. An idle connection does not keep the program going.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var http = globalThis.__brokit_modules['http'];
    var shared = http.__shared;
    var net = node('net');
    var EventEmitter = node('events');
    var Buffer = globalThis.Buffer;

    // ── Agent ────────────────────────────────────────────────────────────────

    function Agent(options) {
        if (!(this instanceof Agent)) return new Agent(options);
        EventEmitter.call(this);
        this.options = Object.assign({ path: null }, options);
        if (this.options.noDelay === undefined) this.options.noDelay = true;
        this.defaultPort = 80;
        this.protocol = 'http:';
        this.requests = Object.create(null);
        this.sockets = Object.create(null);
        this.freeSockets = Object.create(null);
        this.keepAliveMsecs = this.options.keepAliveMsecs || 1000;
        this.keepAlive = !!this.options.keepAlive;
        this.maxSockets = this.options.maxSockets || Infinity;
        this.maxFreeSockets = this.options.maxFreeSockets || 256;
        this.maxTotalSockets = this.options.maxTotalSockets || Infinity;
        this.scheduling = this.options.scheduling || 'lifo';
        this.totalSocketCount = 0;
        this.on('free', function(socket, options) { this._freed(socket, options); });
    }
    node.inherits(Agent, EventEmitter);
    Agent.defaultMaxSockets = Infinity;

    Agent.prototype.createConnection = function(options, cb) {
        return cb ? net.connect(options, undefined) : net.connect(options);
    };
    Agent.prototype.getName = function(options) {
        options = options || {};
        return (options.host || 'localhost') + ':' + (options.port || '') + ':' + (options.localAddress || '') +
            (options.family === 4 || options.family === 6 ? ':' + options.family : '') + (options.socketPath ? ':' + options.socketPath : '');
    };

    function add(map, name, item) { (map[name] || (map[name] = [])).push(item); }
    function take(map, name, item) {
        var list = map[name], at = list ? list.indexOf(item) : -1;
        if (at < 0) return false;
        list.splice(at, 1);
        if (!list.length) delete map[name];
        return true;
    }

    Agent.prototype.addRequest = function(req, options) {
        options = Object.assign({}, options, this.options);
        if (options.path === null) delete options.path;
        var name = this.getName(options), self = this, free = this.freeSockets[name], socket;
        while (free && free.length && !socket) {
            socket = this.scheduling === 'fifo' ? free.shift() : free.pop();
            if (this.options.timeout && Date.now() - socket._freeSince > this.options.timeout) socket.destroy();
            if (socket.destroyed || !socket.writable) socket = null;
        }
        if (free && !free.length) delete this.freeSockets[name];
        if (socket) {
            socket.removeListener('error', nop);
            socket.ref();
            add(this.sockets, name, socket);
            this.reuseSocket(socket, req);
            use(this, socket, req);
        } else if ((this.sockets[name] || []).length < this.maxSockets && this.totalSocketCount < this.maxTotalSockets) {
            this.createSocket(req, options, function(err, made) {
                if (err) node.tick(function() { req.destroy(err); });
                else use(self, made, req);
            });
        } else {
            req._agentOptions = options;
            add(this.requests, name, req);
        }
    };
    function nop() {}

    function use(agent, socket, req) {
        var timeout = req.timeout || 0;     // (the agent's own is for the idle ones)
        if ((socket.timeout || 0) !== timeout) socket.setTimeout(timeout);
        req.onSocket(socket);
    }

    // cb(err, socket); createConnection may return the socket or call back.
    Agent.prototype.createSocket = function(req, options, cb) {
        var self = this, name, told = false;
        options = Object.assign({}, options, this.options);
        if (options.path === null) delete options.path;
        if (!options.servername && options.servername !== '') {
            var host = req && req.getHeader && req.getHeader('host');
            var servername = host ? String(host).replace(/^\[|\](:\d+)?$|:\d+$/g, '') : options.host;
            options.servername = net.isIP(servername) ? '' : servername;
        }
        name = this.getName(options);
        options.encoding = null;
        delete options.path;     // (the request's, not a pipe's)
        delete options.signal;   // (the request's: the connection may outlive it)
        function oncreate(err, socket) {
            if (told) return;
            told = true;
            if (err) { cb(err); return; }
            add(self.sockets, name, socket);
            self.totalSocketCount++;
            install(self, socket, options, name);
            cb(null, socket);
        }
        var made = this.createConnection(options, oncreate);
        if (made) oncreate(null, made);
    };

    function install(agent, socket, options, name) {
        function onfree() { agent.emit('free', socket, options); }
        function onclose() {
            agent.totalSocketCount--;
            agent.removeSocket(socket, options);
        }
        function onremove() {
            agent.totalSocketCount--;
            take(agent.sockets, name, socket);
            socket.removeListener('close', onclose);
            socket.removeListener('free', onfree);
            socket.removeListener('agentRemove', onremove);
        }
        socket.on('free', onfree);
        socket.on('close', onclose);
        socket.on('agentRemove', onremove);
    }

    Agent.prototype._next = function(name) {
        var list = this.requests[name];
        if (!list) return null;
        var req = list.shift();
        if (!list.length) delete this.requests[name];
        return req.destroyed ? this._next(name) : req;
    };

    Agent.prototype._freed = function(socket, options) {
        var name = this.getName(options);
        if (!socket.writable) { socket.destroy(); return; }
        var req = this._next(name);
        if (req) {
            this.reuseSocket(socket, req);
            use(this, socket, req);
            return;
        }
        take(this.sockets, name, socket);
        if (!this.keepAlive || (this.freeSockets[name] || []).length >= this.maxFreeSockets || !this.keepSocketAlive(socket)) {
            socket.destroy();
            return;
        }
        // (An idle connection that fails is only one less.)
        socket.on('error', nop);
        // (No timer for how long it is idle, which would keep the program going:
        // addRequest looks at the age of what it takes.)
        socket.setTimeout(0);
        socket._freeSince = Date.now();
        socket.unref();
        add(this.freeSockets, name, socket);
    };
    Agent.prototype.keepSocketAlive = function() { return true; };
    Agent.prototype.reuseSocket = function(socket, req) { req.reusedSocket = true; };

    // It is gone: whoever waited for its place has it.
    Agent.prototype.removeSocket = function(socket, options) {
        var name = this.getName(options), self = this;
        take(this.freeSockets, name, socket);
        take(this.sockets, name, socket);
        if (!this.requests[name] || (this.sockets[name] || []).length >= this.maxSockets) return;
        var req = this._next(name);
        if (!req) return;
        this.createSocket(req, req._agentOptions || options, function(err, made) {
            if (err) req.destroy(err);
            else use(self, made, req);
        });
    };
    Agent.prototype.destroy = function() {
        [this.freeSockets, this.sockets].forEach(function(map) {
            Object.keys(map).forEach(function(name) { map[name].slice().forEach(function(socket) { socket.destroy(); }); });
        });
    };

    // ── ClientRequest ────────────────────────────────────────────────────────

    // What a URL says, as request()'s options.
    function fromUrl(url) {
        var out = {
            protocol: url.protocol, hostname: url.hostname.replace(/^\[|\]$/g, ''), hash: url.hash, search: url.search,
            pathname: url.pathname, path: (url.pathname || '/') + (url.search || ''), href: url.href
        };
        if (url.port !== '') out.port = Number(url.port);
        if (url.username || url.password) out.auth = decodeURIComponent(url.username) + ':' + decodeURIComponent(url.password);
        return out;
    }

    function ClientRequest(input, options, cb) {
        if (!(this instanceof ClientRequest)) return new ClientRequest(input, options, cb);
        http.OutgoingMessage.call(this);
        this._writableState.autoDestroy = false;    // written is not over: it is to be answered
        if (typeof input === 'string') {
            try { input = new URL(input); } catch (e) { throw node.error(TypeError, 'ERR_INVALID_URL', 'Invalid URL'); }
        }
        if (input && typeof input.href === 'string' && input.searchParams) {
            input = fromUrl(input);
        } else {
            cb = options;
            options = input;
            input = null;
        }
        if (typeof options === 'function') { cb = options; options = null; }
        options = Object.assign(input || {}, options);

        var agent = options.agent, fallback = options._defaultAgent || http.globalAgent;
        if (agent === false) agent = new fallback.constructor();
        else if (agent === undefined || agent === null) agent = typeof options.createConnection === 'function' ? null : fallback;
        else if (typeof agent.addRequest !== 'function') throw node.badArg('options.agent', 'an instance of Agent-like Object, undefined, or false', agent);
        this.agent = agent;

        var protocol = options.protocol || (agent && agent.protocol) || fallback.protocol;
        var expected = (agent && agent.protocol) || fallback.protocol;
        if (options.protocol && expected && protocol !== expected && !(agent && agent.protocol === undefined)) {
            throw node.error(TypeError, 'ERR_INVALID_PROTOCOL', 'Protocol "' + protocol + '" not supported. Expected "' + expected + '"');
        }
        var defaultPort = options.defaultPort || (agent && agent.defaultPort) || fallback.defaultPort;
        options.port = options.port || defaultPort || 80;
        options.host = options.hostname || options.host || '127.0.0.1';

        this.method = shared.validateMethod(String(options.method || 'GET').toUpperCase());
        this.path = shared.validatePath(options.path || '/');
        this.host = options.host;
        this.port = options.port;
        this.protocol = protocol;
        this.timeout = options.timeout;
        this.reusedSocket = false;
        this.res = null;
        this.aborted = false;
        this.maxHeadersCount = null;
        this._answered = false;       // all of the response has come
        this._parser = null;
        // A body whose length is not known goes in chunks; these have none.
        this._bodyless = /^(?:GET|HEAD|DELETE|OPTIONS|TRACE|CONNECT)$/.test(this.method);
        this.shouldKeepAlive = !!(agent && agent.keepAlive);
        if (typeof cb === 'function') this.once('response', cb);

        if (Array.isArray(options.headers)) this._addHeaders(options.headers);
        else if (options.headers) this._addHeaders(options.headers);
        if (!this.hasHeader('host') && options.setHost !== false) {
            var host = net.isIPv6(options.host) ? '[' + options.host + ']' : options.host;
            this.setHeader('Host', Number(options.port) !== defaultPort ? host + ':' + options.port : host);
        }
        if (options.auth && !this.hasHeader('authorization')) {
            this.setHeader('Authorization', 'Basic ' + Buffer.from(options.auth).toString('base64'));
        }
        // `decompress: true` (which Node has not): the response's
        // Content-Encoding is asked for, and taken off as the body comes.
        this._decompress = !!options.decompress;
        if (this._decompress && !this.hasHeader('accept-encoding')) {
            this.setHeader('Accept-Encoding', shared.nativeZlib().acceptEncoding);
        }
        if (this.hasHeader('expect')) this.flushHeaders();
        if (options.signal) node('stream').addAbortSignal(options.signal, this);

        if (agent) {
            agent.addRequest(this, options);
        } else {
            var self = this, told = false;
            var oncreate = function(err, socket) {
                if (told) return;
                told = true;
                if (err) node.tick(function() { self.destroy(err); });
                else self.onSocket(socket);
            };
            var connection = Object.assign({}, options);
            delete connection.path;
            delete connection.signal;
            var made = options.createConnection(connection, oncreate);
            if (made) oncreate(null, made);
        }
    }
    node.inherits(ClientRequest, http.OutgoingMessage);

    ClientRequest.prototype._firstLine = function() { return this.method + ' ' + this.path + ' HTTP/1.1'; };
    ClientRequest.prototype._implicitHeader = function() { this._settled = true; };
    ClientRequest.prototype._saysEmpty = function() { return !this._bodyless; };
    ClientRequest.prototype.setNoDelay = function() {};
    ClientRequest.prototype.setSocketKeepAlive = function() {};
    ClientRequest.prototype.flushHeaders = function() {
        this._implicitHeader();
        if (!this._headSent) this._out([this._makeHead(this._bodyless ? 0 : null)], nop);
    };

    ClientRequest.prototype.onSocket = function(socket, err) {
        var self = this;
        node.tick(function() {
            if (err || !socket) { self.destroy(err); return; }
            if (self.destroyed) {
                // Nobody wants it now; it is as good as it was.
                if (self.agent && !socket.destroyed && !socket.connecting) socket.emit('free');
                else socket.destroy();
                return;
            }
            self._attach(socket);
        });
    };

    ClientRequest.prototype._attach = function(socket) {
        var self = this, res = null;

        function onclose() {
            self._leave();
            if (res && !res.complete) {
                res.destroy(shared.resetError('aborted'));
                self.destroy();
            } else if (!self._answered && !self.destroyed) {
                self.destroy(shared.resetError('socket hang up'));
            } else if (self._answered) {
                self.destroy();
            }
        }
        function onerror(err) {
            self._leave();
            if (res && !res.complete) res.destroy(err);
            self.destroy(res ? undefined : err);
        }
        function ontimeout() { self.emit('timeout'); }

        this._parser = shared.parse(socket, true, this.method === 'HEAD' ? 1 : this.method === 'CONNECT' ? 2 : 0, {
            headers: function(ev) {
                if (ev.statusCode < 200 && ev.statusCode !== 101) {
                    self.emit('information', { statusCode: ev.statusCode, statusMessage: ev.statusMessage || '', rawHeaders: ev.rawHeaders });
                    if (ev.statusCode === 100) self.emit('continue');
                    return;
                }
                res = new http.IncomingMessage(socket)._start(ev);
                res.req = self;
                self.res = res;
                if (ev.upgrade) return;
                var coding = res.headers['content-encoding'];
                if (self._decompress && coding) res._decoder = shared.nativeZlib().contentDecoder(coding);
                if (!self.emit('response', res)) res._dump();
            },
            body: function(ev) { if (res) res._body(ev.data); },
            complete: function(ev) {
                if (!res || res.upgrade) return;
                self._answered = true;
                self._again = ev.shouldKeepAlive;
                res._done(ev);
                self._release();
            },
            upgrade: function(ev) {
                var event = self.method === 'CONNECT' ? 'connect' : 'upgrade';
                self._leave();
                self._answered = true;
                res.complete = true;
                socket.emit('agentRemove');
                if (self.listenerCount(event) === 0) { socket.destroy(); self.destroy(); return; }
                self.emit(event, res, socket, node.buffer(ev.head));
                self.socket = null;      // it is the program's now
                self.destroy();
            },
            error: function(ev) {
                var err = node.error(Error, ev.code, 'Parse Error: ' + ev.reason);
                err.reason = ev.reason;
                onerror(err);
                socket.destroy();
            },
            end: function() { if (!self._answered) onclose(); socket.destroy(); }
        });

        this._leave = function() {
            self._parser.detach();
            socket.removeListener('close', onclose);
            socket.removeListener('error', onerror);
            socket.removeListener('timeout', ontimeout);
            self._leave = function() {};
        };
        socket.on('close', onclose);
        socket.on('error', onerror);
        socket.on('timeout', ontimeout);
        this._socketUsed = socket;
        this._open(socket);
    };
    ClientRequest.prototype._leave = function() {};

    // Both ways are done: the connection is the agent's again.
    ClientRequest.prototype._release = function() {
        if (!this._answered || !this.writableFinished || !this._socketUsed) return;
        var socket = this._socketUsed;
        this._socketUsed = null;
        this._leave();
        if (this.shouldKeepAlive && this._again && this.agent && !socket.destroyed) {
            // (What is left to read of the response is in the response.)
            socket.resume();
            node.tick(function() { socket.emit('free'); });
        } else {
            socket.resume();
            socket.destroySoon();
        }
        var self = this;
        node.tick(function() { self._finished = true; self.destroy(); });
    };

    // Written, but not answered: 'finish' is not the end of a request.
    ClientRequest.prototype._final = function(cb) {
        var self = this;
        http.OutgoingMessage.prototype._final.call(this, function() {
            cb();
            self.once('finish', function() { node.tick(function() { self._release(); }); });
        });
    };

    ClientRequest.prototype._destroy = function(err, cb) {
        var socket = this._socketUsed;
        if (socket) {
            this._socketUsed = null;
            this._leave();
            if (!err && !this.res) err = shared.resetError('socket hang up');
            if (this.res && !this.res.complete) this.res.destroy(err || undefined);
            socket.on('error', nop);
            socket.destroy();
        } else if (!err && !this._finished && !this._answered && !this.res) {
            err = shared.resetError('socket hang up');
        }
        cb(err);
    };
    ClientRequest.prototype.abort = function() {
        if (this.aborted) return;
        this.aborted = true;
        var self = this;
        node.tick(function() { self.emit('abort'); });
        this.destroy();
    };

    http.Agent = Agent;
    http.globalAgent = new Agent({ keepAlive: true, scheduling: 'lifo', timeout: 5000 });
    // The page is gone and its sockets are closed (resetPageState): there are
    // no idle ones to take up again. https adds its agent.
    shared.agents = [http.globalAgent];
    globalThis.__brokit_http_reset = function() {
        shared.agents.forEach(function(agent) {
            agent.sockets = Object.create(null);
            agent.freeSockets = Object.create(null);
            agent.requests = Object.create(null);
            agent.totalSocketCount = 0;
        });
    };
    http.ClientRequest = ClientRequest;
    http.request = function(input, options, cb) { return new ClientRequest(input, options, cb); };
    http.get = function(input, options, cb) {
        var req = http.request(input, options, cb);
        req.end();
        return req;
    };
})();
