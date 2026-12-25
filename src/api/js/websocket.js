(function() {
    'use strict';

    var CONNECTING = 0;
    var OPEN = 1;
    var CLOSING = 2;
    var CLOSED = 3;

    // A handler that throws does not stop the socket or the other handlers,
    // and is reported as any listener's error is (event_target.js).
    function hand(fn, self, event) {
        try { fn.call(self, event); } catch (err) {
            if (typeof globalThis.reportError === 'function') globalThis.reportError(err);
            else console.error(err);
        }
    }

    // The bytes a message of `data` holds.
    function byteCount(data) {
        if (data instanceof ArrayBuffer || ArrayBuffer.isView(data) ||
            (typeof SharedArrayBuffer !== 'undefined' && data instanceof SharedArrayBuffer)) return data.byteLength;
        if (typeof Blob !== 'undefined' && data instanceof Blob) return data.size;
        return new TextEncoder().encode(String(data)).length;
    }

    function WebSocket(url, protocols) {
        if (!(this instanceof WebSocket))
            throw new TypeError("Failed to construct 'WebSocket': use 'new'");
        if (!url) throw new SyntaxError("Failed to construct 'WebSocket': URL required");

        // http and https stand for ws and wss; a fragment has no meaning here.
        var parsed;
        try { parsed = new URL(String(url)); } catch (e) { parsed = null; }
        var urlStr = parsed ? parsed.href.replace(/^http/, 'ws') : '';
        if (!/^wss?:/.test(urlStr) || parsed.hash) {
            throw new DOMException("Failed to construct 'WebSocket': '" + url + "' is no ws: or wss: URL", 'SyntaxError');
        }

        this.url = urlStr;
        this.readyState = CONNECTING;
        this.extensions = '';   // both of what the server agreed to, once it is open
        this.protocol = '';
        this.binaryType = 'blob'; // 'blob' or 'arraybuffer'

        this._onopen = null;
        this._onclose = null;
        this._onmessage = null;
        this._onerror = null;
        this._listeners = {};
        this._id = -1;
        this._unsent = 0;   // bytes that never go: left at the close, or sent after it

        // Normalize protocols
        var protoStr = '';
        if (protocols) {
            if (typeof protocols === 'string') {
                protoStr = protocols;
            } else if (Array.isArray(protocols)) {
                protoStr = protocols.join(', ');
            }
        }

        // Initiate native connection
        var self = this;
        var connResult = globalThis.__brokit_ws_connect(urlStr, protoStr);
        this._id = connResult.id;

        connResult.promise.then(function(agreed) {
            if (self.readyState === CONNECTING) {
                self.extensions = agreed.extensions;
                self.protocol = agreed.protocol;
                self.readyState = OPEN;
                var event = { type: 'open' };
                if (self._onopen) hand(self._onopen, self, event);
                self._dispatch(event);
            }
        }).catch(function(err) {
            // The native side tells of the failure too, as an error and a
            // close for _drainEvents: whichever comes first is the one the
            // page hears. (A page that connects again on 'close' would
            // otherwise have twice the sockets after every failed try.)
            if (self.readyState === CLOSED) return;
            self._fail(err.message || 'Connection failed', err.message || '',
                       err.name === 'PermissionRevoked' ? err.name : undefined, err.code);
        });

        // Start polling for messages
        this._startPolling();
    }

    WebSocket.CONNECTING = CONNECTING;
    WebSocket.OPEN = OPEN;
    WebSocket.CLOSING = CLOSING;
    WebSocket.CLOSED = CLOSED;

    WebSocket.prototype.CONNECTING = CONNECTING;
    WebSocket.prototype.OPEN = OPEN;
    WebSocket.prototype.CLOSING = CLOSING;
    WebSocket.prototype.CLOSED = CLOSED;

    Object.defineProperties(WebSocket.prototype, {
        /** Bytes sent that the network has not taken yet. What a closed socket
            did not send stays in it, and what is sent after close() adds to it. */
        bufferedAmount: {
            get: function() { return globalThis.__brokit_ws_buffered(this._id) + this._unsent; }
        },
        onopen: {
            get: function() { return this._onopen; },
            set: function(fn) { this._onopen = typeof fn === 'function' ? fn : null; }
        },
        onclose: {
            get: function() { return this._onclose; },
            set: function(fn) { this._onclose = typeof fn === 'function' ? fn : null; }
        },
        onmessage: {
            get: function() { return this._onmessage; },
            set: function(fn) { this._onmessage = typeof fn === 'function' ? fn : null; }
        },
        onerror: {
            get: function() { return this._onerror; },
            set: function(fn) { this._onerror = typeof fn === 'function' ? fn : null; }
        }
    });

    WebSocket.prototype.addEventListener = function(type, listener) {
        if (typeof listener !== 'function') return;
        if (!this._listeners[type]) this._listeners[type] = [];
        this._listeners[type].push(listener);
    };

    WebSocket.prototype.removeEventListener = function(type, listener) {
        var list = this._listeners[type];
        if (!list) return;
        for (var i = list.length - 1; i >= 0; i--) {
            if (list[i] === listener) { list.splice(i, 1); break; }
        }
    };

    WebSocket.prototype._dispatch = function(event) {
        var list = this._listeners[event.type];
        if (list) {
            for (var i = 0; i < list.length; i++) {
                hand(list[i], this, event);
            }
        }
    };

    WebSocket.prototype.send = function(data) {
        if (this.readyState === CONNECTING) {
            throw new DOMException('WebSocket is not open', 'InvalidStateError');
        }
        if (this.readyState !== OPEN) {
            this._unsent += byteCount(data);
            return;
        }

        var binary = false;
        var toSend = data;
        if (data instanceof ArrayBuffer ||
            (typeof SharedArrayBuffer !== 'undefined' && data instanceof SharedArrayBuffer)) {
            binary = true;
        } else if (ArrayBuffer.isView(data)) {
            binary = true;
            toSend = new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        } else if (typeof Blob !== 'undefined' && data instanceof Blob) {
            binary = true;
        }

        globalThis.__brokit_ws_send(this._id, toSend, binary);
    };

    WebSocket.prototype.close = function(code, reason) {
        if (this.readyState === CLOSING || this.readyState === CLOSED) return;

        if (code !== undefined && code !== 1000 && (code < 3000 || code > 4999)) {
            throw new DOMException('Invalid close code', 'InvalidAccessError');
        }

        var wasConnecting = (this.readyState === CONNECTING);
        this.readyState = CLOSING;
        globalThis.__brokit_ws_close(this._id, code, reason);

        // One still connecting is gone natively, which tells nothing of it: it
        // fails, once this call is over.
        if (wasConnecting) {
            this._id = -1;
            var self = this;
            setTimeout(function() {
                if (self.readyState !== CLOSED) self._fail('Closed before the connection was made', '');
            }, 0);
        }
    };

    // The connection failed: an error, then a close that is not clean.
    WebSocket.prototype._fail = function(message, reason, name, code) {
        this.readyState = CLOSED;
        this._id = -1;
        this._handleError(message, name, code);
        var event = { type: 'close', code: 1006, reason: reason, wasClean: false };
        if (this._onclose) hand(this._onclose, this, event);
        this._dispatch(event);
    };

    // A connection whose grant the host took back carries the Error (name
    // "PermissionRevoked") on its error event as `error`.
    WebSocket.prototype._handleError = function(msg, name, code) {
        var event = { type: 'error', message: msg };
        if (name) {
            event.error = new Error(msg);
            event.error.name = name;
            if (code) event.error.code = code;
        }
        if (this._onerror) hand(this._onerror, this, event);
        this._dispatch(event);
    };

    WebSocket.prototype._drainEvents = function() {
        if (this._id === -1) return;

        var msg;
        while ((msg = globalThis.__brokit_ws_recv(this._id)) !== null) {
            if (msg.type === 'message') {
                var msgData = msg.data;
                if (msg.binary) {
                    if (this.binaryType === 'arraybuffer') {
                        if (msgData instanceof Uint8Array) {
                            msgData = msgData.buffer.slice(
                                msgData.byteOffset,
                                msgData.byteOffset + msgData.byteLength
                            );
                        }
                    } else if (this.binaryType === 'blob') {
                        if (typeof Blob !== 'undefined') {
                            msgData = new Blob([msgData]);
                        }
                    }
                }
                var event = { type: 'message', data: msgData };
                if (this._onmessage) hand(this._onmessage, this, event);
                this._dispatch(event);
            } else if (msg.type === 'error') {
                this._handleError(msg.data, msg.name, msg.code);
            } else if (msg.type === 'close') {
                this.readyState = CLOSED;
                this._id = -1;
                this._unsent += msg.unsent;
                var closeEvent = {
                    type: 'close',
                    code: msg.code || 1000,
                    reason: msg.reason || '',
                    wasClean: (msg.code === 1000 || msg.code === 1005)
                };
                if (this._onclose) hand(this._onclose, this, closeEvent);
                this._dispatch(closeEvent);
                return;
            }
        }
    };

    // Register this instance for tick-driven event delivery
    WebSocket.prototype._startPolling = function() {
        _instances.push(this);
    };

    // ── Instance registry for tick-driven event delivery ────────────────────
    var _instances = [];

    // Called by the native ws_tick to deliver events to all active instances
    globalThis.__brokit_ws_drain_all = function() {
        for (var i = _instances.length - 1; i >= 0; i--) {
            var inst = _instances[i];
            if (inst.readyState === CLOSED && inst._id === -1) {
                _instances.splice(i, 1);
                continue;
            }
            inst._drainEvents();
        }
    };

    // The page these sockets were opened for is gone (a reload;
    // resetPageState has closed them natively): drop them without a 'close'
    // event, whose handlers would be the old page's code.
    globalThis.__brokit_ws_reset = function() {
        _instances = [];
    };

    // Expose
    globalThis.WebSocket = WebSocket;

    if (typeof globalThis.CloseEvent === 'undefined') {
        function CloseEvent(type, init) {
            init = init || {};
            this.type = String(type);
            this.code = init.code !== undefined ? init.code : 0;
            this.reason = init.reason !== undefined ? String(init.reason) : '';
            this.wasClean = init.wasClean !== undefined ? Boolean(init.wasClean) : false;
        }
        if (typeof globalThis.Event !== 'undefined') {
            Object.setPrototypeOf(CloseEvent.prototype, globalThis.Event.prototype);
            Object.setPrototypeOf(CloseEvent, globalThis.Event);
        }
        globalThis.CloseEvent = CloseEvent;
    }
})();
