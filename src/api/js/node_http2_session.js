// HTTP/2 (RFC 9113) on a connection: what goes over it is here, frames,
// windows, settings and the bookkeeping of its streams, for either side.
// node_http2_stream.js has the streams, and node_http2.js, the module, the
// servers and connect(); the three run together after node_hpack.js.
//
// Frames are gathered and written at the end of the turn, so that what is said
// together goes together. While the socket is full no DATA is made, and the
// streams with some take turns, a frame each.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var EventEmitter = node('events');
    var hpack = globalThis.__brokit_modules['__hpack'];
    var Buffer = globalThis.Buffer;
    var error = node.error;

    var DATA = 0, HEADERS = 1, RST = 3, SETTINGS = 4, PROMISE = 5, PING = 6, GOAWAY = 7, WINDOW = 8, CONTINUATION = 9,
        ALTSVC = 10, ORIGIN = 12;
    var END_STREAM = 1, ACK = 1, END_HEADERS = 4, PADDED = 8, PRIORITY = 32;
    var PREFACE = Buffer.from('PRI * HTTP/2.0\r\n\r\nSM\r\n\r\n', 'latin1');
    var NO_BYTES = Buffer.alloc(0);
    var kMostWindow = 0x7fffffff;
    var kMostBlock = 262144;        // of one message's headers, as they come

    var ERRORS = ['NO_ERROR', 'PROTOCOL_ERROR', 'INTERNAL_ERROR', 'FLOW_CONTROL_ERROR', 'SETTINGS_TIMEOUT', 'STREAM_CLOSED',
        'FRAME_SIZE_ERROR', 'REFUSED_STREAM', 'CANCEL', 'COMPRESSION_ERROR', 'CONNECT_ERROR', 'ENHANCE_YOUR_CALM',
        'INADEQUATE_SECURITY', 'HTTP_1_1_REQUIRED'];
    var E = {};
    ERRORS.forEach(function(name, i) { E[name] = i; });

    // ── Settings ─────────────────────────────────────────────────────────────

    var SETTING = { 1: 'headerTableSize', 2: 'enablePush', 3: 'maxConcurrentStreams', 4: 'initialWindowSize', 5: 'maxFrameSize',
        6: 'maxHeaderListSize', 8: 'enableConnectProtocol' };
    var RANGES = { headerTableSize: [0, 0xffffffff], maxConcurrentStreams: [0, 0xffffffff], initialWindowSize: [0, kMostWindow],
        maxFrameSize: [16384, 16777215], maxHeaderListSize: [0, 0xffffffff] };

    function defaultSettings() {
        return { headerTableSize: 4096, enablePush: true, initialWindowSize: 65535, maxFrameSize: 16384,
            maxConcurrentStreams: 0xffffffff, maxHeaderListSize: 65535, maxHeaderSize: 65535, enableConnectProtocol: false };
    }

    function packSettings(settings) {
        settings = settings || {};
        var out = [];
        Object.keys(SETTING).forEach(function(id) {
            var name = SETTING[id], value = settings[name];
            if (name === 'maxHeaderListSize' && value === undefined) value = settings.maxHeaderSize;
            if (value === undefined) return;
            var range = RANGES[name];
            if (range ? !(typeof value === 'number' && value >= range[0] && value <= range[1]) : typeof value !== 'boolean') {
                throw error(range ? RangeError : TypeError, 'ERR_HTTP2_INVALID_SETTING_VALUE', 'Invalid value for setting "' + name + '": ' + value);
            }
            var pair = Buffer.alloc(6);
            pair.writeUInt16BE(+id, 0);
            pair.writeUInt32BE(Number(value), 2);
            out.push(pair);
        });
        return Buffer.concat(out);
    }

    // Into `into`; what it has not heard of is passed over.
    function unpackSettings(bytes, into) {
        for (var at = 0; at + 6 <= bytes.length; at += 6) {
            var name = SETTING[bytes.readUInt16BE(at)], value = bytes.readUInt32BE(at + 2);
            if (!name) continue;
            into[name] = RANGES[name] ? value : value === 1;
            if (name === 'maxHeaderListSize') into.maxHeaderSize = value;
        }
        return into;
    }

    function head(size, type, flags, id) {
        var out = Buffer.allocUnsafe(9);
        out.writeUIntBE(size, 0, 3);
        out[3] = type;
        out[4] = flags;
        out.writeUInt32BE(id, 5);
        return out;
    }
    function word(n) {
        var out = Buffer.allocUnsafe(4);
        out.writeUInt32BE(n, 0);
        return out;
    }

    function sessionError(code) {
        return error(Error, 'ERR_HTTP2_SESSION_ERROR', 'Session closed with error code ' + (ERRORS[code] ? 'NGHTTP2_' + ERRORS[code] : code));
    }

    // 'timeout' after this long with nothing sent or received, for sessions
    // and streams; `_active` is when something last was.
    function setIdle(self, ms, cb) {
        clearTimeout(self._idleTimer);
        self._idleTimer = null;
        if (typeof cb === 'function') {
            if (ms > 0) self.once('timeout', cb);
            else self.removeListener('timeout', cb);
        }
        if (!(ms > 0)) return self;
        self._active = Date.now();
        (function wait(left) {
            self._idleTimer = setTimeout(function() {
                var rest = ms - (Date.now() - self._active);
                if (rest > 0) { wait(rest); return; }
                self._active = Date.now();
                wait(ms);
                self.emit('timeout');
            }, left);
        })(ms);
        return self;
    }

    // ── Session ──────────────────────────────────────────────────────────────

    // node_http2_stream.js adds _requested and _promised, which make the other
    // side's streams.
    function Http2Session(options, socket, isServer) {
        EventEmitter.call(this);
        options = options || {};
        this._isServer = isServer;
        this._options = options;
        this.type = isServer ? 0 : 1;
        this.socket = socket;
        this.closed = false;
        this.destroyed = false;
        this.connecting = true;
        this.encrypted = !!socket.encrypted;
        this.alpnProtocol = undefined;
        this.originSet = undefined;
        this.localSettings = Object.assign(defaultSettings(), isServer ? null : { enablePush: false });
        this.remoteSettings = defaultSettings();
        this._encoder = new hpack.Encoder();
        this._decoder = new hpack.Decoder(4096);
        this._streams = new Map();      // by id, until they are destroyed
        this._waiting = [];             // a client's requests that have no id yet
        this._ready = new Set();        // the streams with DATA to send
        this._ending = false;           // it is being destroyed
        this._mine = 0;                 // the streams of this side's making that are open
        this._theirs = 0;               // and those of the other's
        this._nextId = isServer ? 2 : 1;
        this._lastId = 0;               // the other side's latest stream
        this._goneAfter = -1;           // the last it will answer, once it said so
        this._sendWindow = 65535;
        this._window = 65535;           // what the other side may have on its way here
        this._heardOf = 0;              // of it, what came and was not yet told of
        this._in = NO_BYTES;
        this._prefaced = !isServer;
        this._greeted = false;          // the first SETTINGS came
        this._block = null;             // headers that go on in the next frame
        this._frames = [];
        this._scheduled = false;
        this._blocked = false;
        this._acks = [];                // what to do when each of our SETTINGS is taken
        this._pings = [];
        this._patience = 1000;          // resets the other side may still ask for, refilled with time
        this._patienceAt = Date.now();
        this._active = Date.now();
        this._idleTimer = null;
        this._onSocket = null;
    }
    node.inherits(Http2Session, EventEmitter);

    Object.defineProperty(Http2Session.prototype, 'pendingSettingsAck', { get: function() { return this._acks.length > 0; }, configurable: true });
    Object.defineProperty(Http2Session.prototype, 'state', {
        get: function() {
            return { effectiveLocalWindowSize: this._window, effectiveRecvDataLength: this._heardOf, nextStreamID: this._nextId,
                localWindowSize: this._window, lastProcStreamID: this._lastId, remoteWindowSize: this._sendWindow,
                outboundQueueSize: this._frames.length, deflateDynamicTableSize: 0, inflateDynamicTableSize: 0 };
        }, configurable: true
    });

    // The connection is there: the two sides greet each other.
    Http2Session.prototype._begin = function() {
        var self = this, socket = this.socket;
        this.connecting = false;
        this.encrypted = !!socket.encrypted;
        this.alpnProtocol = this.encrypted ? socket.alpnProtocol || 'h2' : 'h2c';
        if (this.encrypted && !this._isServer) this.originSet = ['https://' + this._authority];
        var on = this._onSocket = {
            data: function(chunk) { self._hear(chunk); },
            end: function() { if (!socket.destroyed) socket.end(); },
            close: function() { self._cut(); },
            // (After it has said that it goes, that it is gone is no error.)
            error: function(err) { self.destroy(err.code === 'ECONNRESET' && self._goneAfter >= 0 ? undefined : err); },
            drain: function() { self._blocked = false; self._flush(); }
        };
        Object.keys(on).forEach(function(name) { socket.on(name, on[name]); });
        // (What the program had to say before this goes after it.)
        var early = this._frames, acks = this._acks, first = Object.assign({}, this._options.settings);
        this._frames = this._isServer ? [] : [PREFACE];
        this._acks = [];
        if (this._isServer) delete first.enablePush;
        else if (first.enablePush === undefined) first.enablePush = this.listenerCount('stream') > 0;
        this._sendSettings(first, null);
        this._frames = this._frames.concat(early);
        this._acks = this._acks.concat(acks);
        this._open();
    };

    // The socket is gone, and nobody here asked it to be.
    Http2Session.prototype._cut = function() {
        if (this.destroyed) return;
        this._streams.forEach(function(stream) { stream.close(E.CANCEL); });
        this._waiting.slice().forEach(function(stream) { stream.close(E.CANCEL); });
        this.closed = true;
        this.destroy();
    };

    // ── Sending ──────────────────────────────────────────────────────────────

    Http2Session.prototype._put = function(type, flags, id, body) {
        if (this.destroyed) return;
        if (this._frames.length > 20000) { this._give(E.ENHANCE_YOUR_CALM); return; }     // (it asks, and does not read the answers)
        this._frames.push(head(body ? body.length : 0, type, flags, id));
        if (body && body.length) this._frames.push(body);
        this._soon();
    };
    Http2Session.prototype._soon = function() {
        if (this._scheduled || this._blocked || this.connecting) return;
        this._scheduled = true;
        var self = this;
        node.tick(function() { self._flush(); });
    };

    Http2Session.prototype._flush = function() {
        this._scheduled = false;
        for (;;) {
            var socket = this.socket;
            if (this._blocked || this.connecting || !socket || socket.destroyed || !socket.writable) return;
            var parts = this._frames;
            this._frames = [];
            if (!this.destroyed) this._collect(parts);
            if (!parts.length) return;
            this._active = Date.now();
            if (!socket.write(parts.length === 1 ? parts[0] : Buffer.concat(parts))) this._blocked = true;
        }
    };

    // The streams' DATA, a frame of each in turn, as far as the windows go.
    Http2Session.prototype._collect = function(parts) {
        var budget = 65536;
        while (budget > 0 && this._sendWindow > 0 && this._ready.size) {
            var turn = Array.from(this._ready);
            for (var i = 0; i < turn.length && budget > 0; i++) {
                var stream = turn[i], out = stream._out;
                if (!out || stream._sendWindow <= 0) { this._ready.delete(stream); continue; }
                var n = Math.min(out.chunk.length - out.at, stream._sendWindow, this._sendWindow, this.remoteSettings.maxFrameSize, budget);
                if (n <= 0) return;
                parts.push(head(n, DATA, 0, stream.id), out.chunk.subarray(out.at, out.at + n));
                out.at += n;
                budget -= n;
                stream._sendWindow -= n;
                this._sendWindow -= n;
                stream._active = Date.now();
                if (out.at < out.chunk.length) continue;
                this._ready.delete(stream);
                stream._out = null;
                out.cb();       // (which may well write the next)
            }
        }
    };

    Http2Session.prototype._sendHeaders = function(id, list, sensitive, flags, promised) {
        var block = this._encoder.encode(list, sensitive), most = this.remoteSettings.maxFrameSize;
        if (promised) block = Buffer.concat([word(promised), block]);
        var type = promised ? PROMISE : HEADERS, at = 0;
        do {
            var part = block.subarray(at, at + most);
            at += part.length;
            this._put(type, flags | (at >= block.length ? END_HEADERS : 0), id, part);
            type = CONTINUATION;
            flags = 0;
        } while (at < block.length);
    };
    Http2Session.prototype._reset = function(id, code) { this._put(RST, 0, id, word(code)); };

    Http2Session.prototype._sendSettings = function(settings, cb) {
        var self = this, packed = packSettings(settings), began = Date.now();
        // (More room is there from now on; what the other side sends before it
        // has read this is held to no less.)
        var said = unpackSettings(packed, {});
        if (said.headerTableSize > this._decoder._most) this._decoder._most = said.headerTableSize;
        this._acks.push(function(err) {
            if (!err) {
                var was = self.localSettings.initialWindowSize;
                Object.assign(self.localSettings, said);
                if (said.initialWindowSize !== undefined) {
                    self._streams.forEach(function(stream) { stream._window += said.initialWindowSize - was; });
                }
                self.emit('localSettings', self.localSettings);
            }
            if (cb) cb(err, err ? undefined : self.localSettings, Date.now() - began);
        });
        this._put(SETTINGS, 0, 0, packed);
    };

    // ── Receiving ────────────────────────────────────────────────────────────

    Http2Session.prototype._hear = function(chunk) {
        if (this.destroyed) return;
        this._active = Date.now();
        var bytes = this._in.length ? Buffer.concat([this._in, chunk]) : chunk, at = 0;
        if (!this._prefaced) {
            var n = Math.min(24, bytes.length);
            if (!bytes.subarray(0, n).equals(PREFACE.subarray(0, n))) { this._give(E.PROTOCOL_ERROR); return; }
            if (n < 24) { this._in = bytes; return; }
            this._prefaced = true;
            at = 24;
        }
        while (bytes.length - at >= 9 && !this.destroyed) {
            var size = bytes.readUIntBE(at, 3);
            if (size > Math.max(16384, this.localSettings.maxFrameSize)) { this._give(E.FRAME_SIZE_ERROR); return; }
            if (bytes.length - at < 9 + size) break;
            var type = bytes[at + 3], flags = bytes[at + 4], id = bytes.readUInt32BE(at + 5) & 0x7fffffff;
            var body = bytes.subarray(at + 9, at + 9 + size);
            at += 9 + size;
            var wrong = this._frame(type, flags, id, body);
            if (wrong) { this._give(wrong); return; }
        }
        this._in = at < bytes.length ? bytes.subarray(at) : NO_BYTES;
    };

    // This connection is over, and it is the other side's doing.
    Http2Session.prototype._give = function(code) { this.destroy(sessionError(code), code); };

    // What came with the padding, if there is any, taken off; null when it is wrong.
    function unpad(flags, body) {
        if (!(flags & PADDED)) return body;
        if (!body.length || body[0] > body.length - 1) return null;
        return body.subarray(1, body.length - body[0]);
    }

    // One frame; the code of what is wrong with it, if the connection ends with that.
    Http2Session.prototype._frame = function(type, flags, id, body) {
        if (!this._greeted) {
            if (type !== SETTINGS || (flags & ACK)) return E.PROTOCOL_ERROR;
            this._greeted = true;
        }
        if (this._block && (type !== CONTINUATION || id !== this._block.id)) return E.PROTOCOL_ERROR;
        switch (type) {
        case DATA: return this._onData(flags, id, body);
        case HEADERS:
            if (!id) return E.PROTOCOL_ERROR;
            body = unpad(flags, body);
            if (body && (flags & PRIORITY)) body = body.length >= 5 ? body.subarray(5) : null;
            if (!body) return E.PROTOCOL_ERROR;
            return this._onBlock({ id: id, flags: flags, promised: 0, parts: [body], size: body.length }, flags);
        case PROMISE:
            body = unpad(flags, body);
            if (this._isServer || !this.localSettings.enablePush || !id || !body || body.length < 4) return E.PROTOCOL_ERROR;
            return this._onBlock({ id: id, flags: 0, promised: body.readUInt32BE(0) & 0x7fffffff, parts: [body.subarray(4)], size: body.length }, flags);
        case CONTINUATION:
            if (!this._block) return E.PROTOCOL_ERROR;
            var block = this._block;
            this._block = null;
            block.parts.push(body);
            block.size += body.length + 64;     // (empty ones are not free)
            return this._onBlock(block, flags);
        case RST: return this._onReset(id, body);
        case SETTINGS: return this._onSettings(flags, id, body);
        case PING: return this._onPing(flags, id, body);
        case GOAWAY: return this._onGoaway(id, body);
        case WINDOW: return this._onWindow(id, body);
        case ALTSVC:
            if (!this._isServer && body.length >= 2) {
                var size = body.readUInt16BE(0);
                this.emit('altsvc', body.toString('latin1', 2 + size), id ? '' : body.toString('latin1', 2, 2 + size), id);
            }
            return 0;
        case ORIGIN:
            if (!this._isServer && !id && this.encrypted) this._onOrigin(body);
            return 0;
        default: return 0;      // (PRIORITY too, which means nothing any more)
        }
    };

    Http2Session.prototype._onOrigin = function(body) {
        var origins = [];
        for (var at = 0; at + 2 <= body.length; at += 2 + body.readUInt16BE(at)) origins.push(body.toString('latin1', at + 2, at + 2 + body.readUInt16BE(at)));
        this.originSet = this.originSet.concat(origins.filter(function(o) { return this.originSet.indexOf(o) < 0; }, this));
        this.emit('origin', origins);
    };

    // Whether a stream of that number has ever been.
    Http2Session.prototype._known = function(id) {
        var mine = (id % 2 === 0) === this._isServer;
        return mine ? id < this._nextId : id <= this._lastId;
    };

    Http2Session.prototype._onData = function(flags, id, body) {
        if (!id || !this._known(id)) return E.PROTOCOL_ERROR;
        var size = body.length;     // (the padding counts)
        this._heardOf += size;
        if (this._heardOf > this._window) return E.FLOW_CONTROL_ERROR;
        // The connection's window is not held back by a stream nobody reads:
        // that is what the stream's own is for.
        if (this._heardOf >= this._window / 2) {
            this._put(WINDOW, 0, 0, word(this._heardOf));
            this._heardOf = 0;
        }
        body = unpad(flags, body);
        if (!body) return E.PROTOCOL_ERROR;
        var stream = this._streams.get(id);
        if (!stream || stream.destroyed) return 0;
        if (stream._gotEnd) { stream._refuse(E.STREAM_CLOSED); return 0; }
        stream._onData(body, size, (flags & END_STREAM) !== 0);
        return 0;
    };

    Http2Session.prototype._onBlock = function(block, flags) {
        if (block.size > kMostBlock) return E.ENHANCE_YOUR_CALM;
        if (!(flags & END_HEADERS)) { this._block = block; return 0; }
        var got;
        try {
            got = this._decoder.decode(block.parts.length === 1 ? block.parts[0] : Buffer.concat(block.parts), this.localSettings.maxHeaderListSize);
        } catch (e) {
            return E.COMPRESSION_ERROR;
        }
        var ended = (block.flags & END_STREAM) !== 0, stream = this._streams.get(block.id);
        if (block.promised) {
            if (!stream || block.promised % 2 || block.promised <= this._lastId) return stream ? E.PROTOCOL_ERROR : 0;
            this._lastId = block.promised;
            this._promised(block.promised, got);
            return 0;
        }
        if (stream) {
            if (stream.destroyed) return 0;
            if (stream._gotEnd) stream._refuse(E.STREAM_CLOSED);
            else stream._onHeaders(got, ended);
            return 0;
        }
        if (this._known(block.id)) return 0;                            // (it was closed here meanwhile)
        if (!this._isServer || block.id % 2 === 0) return E.PROTOCOL_ERROR;
        this._lastId = block.id;
        if (this.closed || this._theirs >= this._mostTheirs()) { this._reset(block.id, E.REFUSED_STREAM); return 0; }
        this._requested(block.id, got, ended);
        return 0;
    };
    Http2Session.prototype._mostTheirs = function() {
        var asked = this._options.settings && this._options.settings.maxConcurrentStreams;
        return Math.max(this.localSettings.maxConcurrentStreams, asked || 0);
    };

    // A stream that is opened to be closed costs its opener nothing and us a
    // request's work: a thousand at once and 33 a second are taken.
    Http2Session.prototype._onReset = function(id, body) {
        if (body.length !== 4) return E.FRAME_SIZE_ERROR;
        if (!id || !this._known(id)) return E.PROTOCOL_ERROR;
        var now = Date.now();
        this._patience = Math.min(1000, this._patience + (now - this._patienceAt) * 0.033) - 1;
        this._patienceAt = now;
        if (this._isServer && this._patience < 0) return E.ENHANCE_YOUR_CALM;
        var stream = this._streams.get(id);
        if (stream && !stream.destroyed) stream._onReset(body.readUInt32BE(0));
        return 0;
    };

    Http2Session.prototype._onSettings = function(flags, id, body) {
        if (id) return E.PROTOCOL_ERROR;
        if (flags & ACK) {
            if (body.length) return E.FRAME_SIZE_ERROR;
            var done = this._acks.shift();
            if (done) done(null);
            return 0;
        }
        if (body.length % 6) return E.FRAME_SIZE_ERROR;
        var said = unpackSettings(body, {}), remote = this.remoteSettings;
        if (said.initialWindowSize > kMostWindow) return E.FLOW_CONTROL_ERROR;
        if (said.maxFrameSize !== undefined && (said.maxFrameSize < 16384 || said.maxFrameSize > 16777215)) return E.PROTOCOL_ERROR;
        var more = said.initialWindowSize === undefined ? 0 : said.initialWindowSize - remote.initialWindowSize, self = this;
        Object.assign(remote, said);
        if (said.headerTableSize !== undefined) this._encoder.setLimit(said.headerTableSize);
        if (more) {
            this._streams.forEach(function(stream) {
                stream._sendWindow += more;
                if (stream._out) self._ready.add(stream);
            });
        }
        this._put(SETTINGS, ACK, 0, null);
        this.emit('remoteSettings', remote);
        if (!this.destroyed) this._open();
        return 0;
    };

    Http2Session.prototype._onPing = function(flags, id, body) {
        if (id) return E.PROTOCOL_ERROR;
        if (body.length !== 8) return E.FRAME_SIZE_ERROR;
        if (!(flags & ACK)) {
            this._put(PING, ACK, 0, Buffer.from(body));
            this.emit('ping', Buffer.from(body));
            return 0;
        }
        var ping = this._pings.shift();
        if (ping) ping.cb(null, Date.now() - ping.at, Buffer.from(body));
        return 0;
    };

    Http2Session.prototype._onGoaway = function(id, body) {
        if (id) return E.PROTOCOL_ERROR;
        if (body.length < 8) return E.FRAME_SIZE_ERROR;
        var last = body.readUInt32BE(0) & 0x7fffffff, code = body.readUInt32BE(4), self = this;
        this._goneAfter = last;
        this.emit('goaway', code, last, body.length > 8 ? Buffer.from(body.subarray(8)) : undefined);
        if (this.destroyed) return 0;
        if (code !== E.NO_ERROR) { this.destroy(sessionError(code), E.NO_ERROR); return 0; }
        // What it has not begun on it never will.
        this._streams.forEach(function(stream) {
            if ((stream.id % 2 === 0) === self._isServer && stream.id > last) stream._onReset(E.REFUSED_STREAM);
        });
        this.close();
        return 0;
    };

    Http2Session.prototype._onWindow = function(id, body) {
        if (body.length !== 4) return E.FRAME_SIZE_ERROR;
        var more = body.readUInt32BE(0) & 0x7fffffff;
        if (!id) {
            if (!more) return E.PROTOCOL_ERROR;
            this._sendWindow += more;
            if (this._sendWindow > kMostWindow) return E.FLOW_CONTROL_ERROR;
            this._soon();
            return 0;
        }
        if (!this._known(id)) return E.PROTOCOL_ERROR;
        var stream = this._streams.get(id);
        if (!stream || stream.destroyed) return 0;
        stream._sendWindow += more;
        if (!more || stream._sendWindow > kMostWindow) {
            stream._refuse(more ? E.FLOW_CONTROL_ERROR : E.PROTOCOL_ERROR);
            return 0;
        }
        if (stream._out) { this._ready.add(stream); this._soon(); }
        return 0;
    };

    // ── What programs call ───────────────────────────────────────────────────

    // The requests that wait, as many as the other side takes.
    Http2Session.prototype._open = function() {
        while (!this.connecting && this._waiting.length && this._mine < this.remoteSettings.maxConcurrentStreams) {
            var stream = this._waiting.shift(), id = this._nextId;
            if (id > kMostWindow) { stream.destroy(error(Error, 'ERR_HTTP2_OUT_OF_STREAMS', 'No stream ID is available because maximum stream ID has been reached')); continue; }
            this._nextId += 2;
            stream._go(id);
        }
    };

    Http2Session.prototype._mustBeOpen = function() {
        if (this.destroyed) throw error(Error, 'ERR_HTTP2_INVALID_SESSION', 'The session has been destroyed');
    };

    Http2Session.prototype.settings = function(settings, cb) {
        this._mustBeOpen();
        this._sendSettings(settings, cb);
    };

    Http2Session.prototype.ping = function(payload, cb) {
        this._mustBeOpen();
        if (typeof payload === 'function') { cb = payload; payload = undefined; }
        node.needFunction('callback', cb);
        if (payload !== undefined && payload !== null) {
            if (!ArrayBuffer.isView(payload)) throw node.badArg('payload', 'an instance of Buffer, TypedArray, or DataView', payload);
            payload = Buffer.from(node.buffer(payload));
            if (payload.length !== 8) throw error(RangeError, 'ERR_HTTP2_PING_LENGTH', 'HTTP2 ping payload must be 8 bytes');
        } else {
            payload = Buffer.alloc(8);
            payload.writeDoubleBE(Date.now(), 0);
        }
        if (this._pings.length >= (this._options.maxOutstandingPings || 10)) {
            node.tick(cb, error(Error, 'ERR_HTTP2_PING_CANCEL', 'HTTP2 ping cancelled'));
            return false;
        }
        this._pings.push({ at: Date.now(), cb: cb });
        this._put(PING, 0, 0, payload);
        return true;
    };

    Http2Session.prototype.goaway = function(code, lastStreamID, opaqueData) {
        this._mustBeOpen();
        var parts = [word(lastStreamID || this._lastId), word(code || 0)];
        if (opaqueData) parts.push(node.buffer(opaqueData));
        this._put(GOAWAY, 0, 0, Buffer.concat(parts));
    };

    Http2Session.prototype.setLocalWindowSize = function(size) {
        this._mustBeOpen();
        if (!(Number.isInteger(size) && size >= 0 && size <= kMostWindow)) throw node.outOfRange('windowSize', '>= 0 && <= 2147483647', size);
        if (size <= this._window) return;       // (what was granted cannot be taken back)
        this._put(WINDOW, 0, 0, word(size - this._window));
        this._window = size;
    };

    Http2Session.prototype.altsvc = function(alt, where) {
        this._mustBeOpen();
        var id = typeof where === 'number' ? where : 0;
        var origin = id || where === undefined ? '' : typeof where === 'string' ? new URL(where).origin : where.origin;
        var name = Buffer.from(origin, 'latin1'), size = Buffer.alloc(2);
        size.writeUInt16BE(name.length, 0);
        this._put(ALTSVC, 0, id, Buffer.concat([size, name, Buffer.from(String(alt), 'latin1')]));
    };
    Http2Session.prototype.origin = function() {
        this._mustBeOpen();
        this._put(ORIGIN, 0, 0, Buffer.concat(Array.prototype.map.call(arguments, function(o) {
            var name = Buffer.from(typeof o === 'string' ? new URL(o).origin : o.origin, 'latin1'), size = Buffer.alloc(2);
            size.writeUInt16BE(name.length, 0);
            return Buffer.concat([size, name]);
        })));
    };

    Http2Session.prototype.setTimeout = function(ms, cb) { return setIdle(this, ms, cb); };
    ['ref', 'unref'].forEach(function(name) {
        Http2Session.prototype[name] = function() { if (this.socket && this.socket[name]) this.socket[name](); };
    });

    // No more streams, and the end when those that are have ended.
    Http2Session.prototype.close = function(cb) {
        if (typeof cb === 'function') {
            if (this.destroyed) node.tick(cb);
            else this.once('close', cb);
        }
        if (this.closed || this.destroyed) return;
        this.closed = true;
        if (!this.connecting) this.goaway(E.NO_ERROR);
        this._perhapsDone();
    };
    Http2Session.prototype._perhapsDone = function() {
        if (this.closed && !this._ending && !this._streams.size && !this._waiting.length) this.destroy();
    };

    Http2Session.prototype.destroy = function(err, code) {
        if (this._ending) return;
        this._ending = true;
        if (typeof err === 'number') {
            code = err;
            err = code === E.NO_ERROR ? undefined : sessionError(code);
        }
        if (code === undefined && err) code = E.INTERNAL_ERROR;
        var self = this, socket = this.socket;
        if (!this.connecting && !(this.closed && !err)) this.goaway(code || E.NO_ERROR);
        this.closed = true;
        this._waiting.splice(0).concat(Array.from(this._streams.values())).forEach(function(stream) {
            if (err) stream.destroy(stream.id === undefined ? error(Error, 'ERR_HTTP2_STREAM_CANCEL', 'The pending stream has been canceled (caused by: ' + err.message + ')') : err);
            else stream.close(E.CANCEL);
        });
        this._flush();
        this.destroyed = true;
        clearTimeout(this._idleTimer);
        this._idleTimer = null;
        var gone = error(Error, 'ERR_HTTP2_PING_CANCEL', 'HTTP2 ping cancelled');
        this._pings.splice(0).forEach(function(ping) { ping.cb(gone); });
        gone = error(Error, 'ERR_HTTP2_SETTINGS_CANCEL', 'HTTP2 session settings canceled');
        this._acks.splice(0).forEach(function(done) { done(gone); });
        this._ready.clear();
        this._frames = [];
        var on = this._onSocket;
        if (on) Object.keys(on).forEach(function(name) { socket.removeListener(name, on[name]); });
        function finish() {
            node.tick(function() {
                if (err) self.emit('error', err);
                self.emit('close');
            });
        }
        if (socket.destroyed) { finish(); return; }
        socket.once('close', finish);
        socket.on('error', function() {});
        if (this.connecting || typeof socket.destroySoon !== 'function') socket.destroy();
        else socket.destroySoon();
    };
    if (Symbol.asyncDispose) {
        Http2Session.prototype[Symbol.asyncDispose] = function() {
            var self = this;
            return new Promise(function(resolve) { self.close(resolve); });
        };
    }

    node.http2 = {
        Session: Http2Session, E: E, ERRORS: ERRORS, setIdle: setIdle, DATA: DATA, WINDOW: WINDOW, END_STREAM: END_STREAM, word: word,
        defaultSettings: defaultSettings, packSettings: packSettings, unpackSettings: unpackSettings
    };
})();
