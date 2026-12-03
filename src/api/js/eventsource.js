(function() {
    'use strict';

    var CONNECTING = 0;
    var OPEN = 1;
    var CLOSED = 2;

    // A subclass of the platform EventTarget (installed before this), so its
    // events are real dispatches: each one's target and currentTarget are the
    // EventSource, and a listener's exception is reported without stopping
    // the others.
    class EventSource extends globalThis.EventTarget {
        constructor(url, options) {
            if (!url) throw new SyntaxError("Failed to construct 'EventSource': URL required");
            super();

            this.url = String(url);
            this.withCredentials = (options && options.withCredentials) ? true : false;
            this.readyState = CONNECTING;

            this._lastEventId = '';
            this._retryMs = 3000;
            this._onopen = null;
            this._onmessage = null;
            this._onerror = null;
            this._handlerListeners = {};
            this._abortController = null;
            this._closed = false;

            this._connect();
        }
    }

    EventSource.CONNECTING = CONNECTING;
    EventSource.OPEN = OPEN;
    EventSource.CLOSED = CLOSED;

    EventSource.prototype.CONNECTING = CONNECTING;
    EventSource.prototype.OPEN = OPEN;
    EventSource.prototype.CLOSED = CLOSED;

    // An on<type> handler is a listener, added when the handler is first set,
    // which calls whatever handler is set when the event fires: it runs in
    // the order of that first set among the type's listeners.
    function defineHandler(type) {
        var slot = '_on' + type;
        Object.defineProperty(EventSource.prototype, 'on' + type, {
            get: function() { return this[slot]; },
            set: function(fn) {
                this[slot] = typeof fn === 'function' ? fn : null;
                if (this[slot] && !this._handlerListeners[type]) {
                    var self = this;
                    this._handlerListeners[type] = true;
                    this.addEventListener(type, function(event) {
                        var handler = self[slot];
                        if (handler) handler.call(self, event);
                    });
                }
            },
            enumerable: true,
            configurable: true
        });
    }
    defineHandler('open');
    defineHandler('message');
    defineHandler('error');

    EventSource.prototype.close = function() {
        this._closed = true;
        this.readyState = CLOSED;
        if (this._abortController) {
            this._abortController.abort();
            this._abortController = null;
        }
    };

    EventSource.prototype._connect = function() {
        if (this._closed) return;

        var self = this;
        this.readyState = CONNECTING;

        this._abortController = new AbortController();
        var headers = { 'Accept': 'text/event-stream', 'Cache-Control': 'no-cache' };
        if (this._lastEventId) {
            headers['Last-Event-ID'] = this._lastEventId;
        }

        fetch(this.url, {
            headers: headers,
            signal: this._abortController.signal
        }).then(function(response) {
            if (self._closed) return;

            if (!response.ok) {
                self._failAndReconnect();
                return;
            }

            self.readyState = OPEN;
            self.dispatchEvent(new globalThis.Event('open'));

            self._readStream(response.body);
        }).catch(function(err) {
            if (self._closed) return;
            self._failAndReconnect();
        });
    };

    EventSource.prototype._failAndReconnect = function() {
        if (this._closed) return;
        this.readyState = CONNECTING;

        this.dispatchEvent(new globalThis.Event('error'));

        if (this._closed) return;

        var self = this;
        setTimeout(function() {
            if (!self._closed) self._connect();
        }, self._retryMs);
    };

    EventSource.prototype._readStream = function(body) {
        if (!body || this._closed) return;

        var self = this;
        var reader = body.pipeThrough(new TextDecoderStream()).getReader();
        var buf = '';

        function pump() {
            reader.read().then(function(result) {
                if (self._closed) {
                    reader.releaseLock();
                    return;
                }
                if (result.done) {
                    // Process any remaining buffer
                    if (buf.length > 0) self._processChunk(buf + '\n\n');
                    // Stream ended — reconnect per spec
                    self._failAndReconnect();
                    return;
                }
                buf += result.value;
                // Process complete events (separated by blank lines)
                var parts = buf.split('\n\n');
                // Last element is incomplete — keep in buffer
                buf = parts.pop();
                for (var i = 0; i < parts.length; i++) {
                    if (parts[i].length > 0) self._processEvent(parts[i]);
                }
                pump();
            }).catch(function(err) {
                if (self._closed) return;
                self._failAndReconnect();
            });
        }

        pump();
    };

    EventSource.prototype._processEvent = function(block) {
        var eventType = '';
        var data = [];
        var lines = block.split('\n');

        for (var i = 0; i < lines.length; i++) {
            var line = lines[i];

            // Comment lines (starting with :) are ignored
            if (line.charAt(0) === ':') continue;

            // Empty line should not appear here (we split on \n\n)
            if (line === '') continue;

            var colonIdx = line.indexOf(':');
            var field, value;
            if (colonIdx === -1) {
                field = line;
                value = '';
            } else {
                field = line.substring(0, colonIdx);
                value = line.substring(colonIdx + 1);
                // Strip single leading space after colon
                if (value.charAt(0) === ' ') value = value.substring(1);
            }

            switch (field) {
                case 'event':
                    eventType = value;
                    break;
                case 'data':
                    data.push(value);
                    break;
                case 'id':
                    // Per spec, ignore id fields containing null
                    if (value.indexOf(String.fromCharCode(0)) === -1) {
                        this._lastEventId = value;
                    }
                    break;
                case 'retry':
                    var retry = parseInt(value, 10);
                    if (!isNaN(retry) && retry >= 0) {
                        this._retryMs = retry;
                    }
                    break;
                // Unknown fields are ignored per spec
            }
        }

        // If no data lines, don't dispatch
        if (data.length === 0) return;

        var type = eventType || 'message';
        this.dispatchEvent(new globalThis.MessageEvent(type, {
            data: data.join('\n'),
            lastEventId: this._lastEventId,
            origin: this.url
        }));
    };

    // Expose
    globalThis.EventSource = EventSource;
})();
