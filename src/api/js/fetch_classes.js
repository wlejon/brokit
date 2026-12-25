(function() {
    // -----------------------------------------------------------------------
    // Headers
    // -----------------------------------------------------------------------
    function Headers(init) {
        this._map = {};  // lowercase name -> [value, ...]
        if (init instanceof Headers) {
            var self = this;
            init.forEach(function(v, k) { self.append(k, v); });
        } else if (Array.isArray(init)) {
            for (var i = 0; i < init.length; i++) {
                this.append(init[i][0], init[i][1]);
            }
        } else if (init && typeof init === 'object') {
            var keys = Object.keys(init);
            for (var i = 0; i < keys.length; i++) {
                this.append(keys[i], init[keys[i]]);
            }
        }
    }

    Headers.prototype.append = function(name, value) {
        var key = String(name).toLowerCase();
        var val = String(value);
        if (!this._map[key]) this._map[key] = [];
        this._map[key].push(val);
    };

    Headers.prototype.delete = function(name) {
        delete this._map[String(name).toLowerCase()];
    };

    Headers.prototype.get = function(name) {
        var arr = this._map[String(name).toLowerCase()];
        return arr ? arr.join(', ') : null;
    };

    Headers.prototype.has = function(name) {
        return String(name).toLowerCase() in this._map;
    };

    Headers.prototype.set = function(name, value) {
        this._map[String(name).toLowerCase()] = [String(value)];
    };

    Headers.prototype.forEach = function(callback, thisArg) {
        var keys = Object.keys(this._map);
        for (var i = 0; i < keys.length; i++) {
            callback.call(thisArg, this._map[keys[i]].join(', '), keys[i], this);
        }
    };

    Headers.prototype.entries = function() {
        var keys = Object.keys(this._map);
        var map = this._map;
        var idx = 0;
        return {
            next: function() {
                if (idx >= keys.length) return { done: true, value: undefined };
                var k = keys[idx++];
                return { done: false, value: [k, map[k].join(', ')] };
            },
            [Symbol.iterator]: function() { return this; }
        };
    };

    Headers.prototype.keys = function() {
        var keys = Object.keys(this._map);
        var idx = 0;
        return {
            next: function() {
                if (idx >= keys.length) return { done: true, value: undefined };
                return { done: false, value: keys[idx++] };
            },
            [Symbol.iterator]: function() { return this; }
        };
    };

    Headers.prototype.values = function() {
        var keys = Object.keys(this._map);
        var map = this._map;
        var idx = 0;
        return {
            next: function() {
                if (idx >= keys.length) return { done: true, value: undefined };
                return { done: false, value: map[keys[idx++]].join(', ') };
            },
            [Symbol.iterator]: function() { return this; }
        };
    };

    Headers.prototype[Symbol.iterator] = Headers.prototype.entries;
    Headers.prototype[Symbol.toStringTag] = 'Headers';

    // Internal: convert Headers to plain object for native fetch
    Headers.prototype._toObject = function() {
        var obj = {};
        var keys = Object.keys(this._map);
        for (var i = 0; i < keys.length; i++) {
            obj[keys[i]] = this._map[keys[i]].join(', ');
        }
        return obj;
    };

    globalThis.Headers = Headers;

    // -----------------------------------------------------------------------
    // Response
    // -----------------------------------------------------------------------
    function Response(body, init) {
        init = init || {};
        this.status = init.status !== undefined ? init.status : 200;
        this.statusText = init.statusText !== undefined ? init.statusText : '';
        this.ok = this.status >= 200 && this.status < 300;
        this.headers = init.headers instanceof Headers
            ? init.headers : new Headers(init.headers);
        this.url = init.url || '';
        this.bodyUsed = false;
        this._body = body !== undefined && body !== null ? body : null;

        // Eagerly encode body to bytes for consistency
        if (typeof this._body === 'string') {
            this._bodyBytes = new TextEncoder().encode(this._body);
        } else if (this._body instanceof ArrayBuffer) {
            this._bodyBytes = new Uint8Array(this._body);
        } else if (this._body instanceof Uint8Array) {
            this._bodyBytes = this._body;
        } else if (this._body instanceof Blob) {
            // Deferred: use the blob's async methods.
            this._bodyBlob = this._body;
            this._bodyBytes = null;
        } else if (this._body && typeof this._body.getReader === 'function') {
            // A ReadableStream body. This is the shape a progress-reporting
            // loader hands back: it reads the original response's stream, wraps
            // it in one of its own, and passes that to `new Response(stream)` —
            // three.js's FileLoader does precisely this — so a Response that
            // cannot take a stream body breaks every loader built on it.
            this._bodyStream = this._body;
            this._bodyBytes = null;
        } else if (this._body === null) {
            this._bodyBytes = new Uint8Array(0);
        }

        // `body` is a ReadableStream when there is one to read. Reporting null
        // for a response that has a body makes it look bodyless to anything
        // that feature-detects streaming — three.js's FileLoader reads
        // `response.body.getReader` and throws on the null — so the stream is
        // built here even though every consumer method below answers from the
        // bytes directly.
        this.body = null;
        if (this._bodyStream) {
            this.body = this._bodyStream;
        } else if (this._body !== null && typeof ReadableStream === 'function') {
            var self = this;
            var emitted = false;
            this.body = new ReadableStream({
                pull: function (controller) {
                    if (emitted) { controller.close(); return; }
                    emitted = true;
                    if (self._bodyBytes) {
                        controller.enqueue(new Uint8Array(self._bodyBytes));
                        return;
                    }
                    // Blob body: its bytes only come back asynchronously.
                    return self._bodyBlob.arrayBuffer().then(function (buf) {
                        controller.enqueue(new Uint8Array(buf));
                    });
                }
            });
        }
    }

    // Read a ReadableStream body to completion. The consumer methods all need
    // the whole thing, so the chunks are joined once and cached on the response
    // — text() after arrayBuffer() would otherwise find the stream drained.
    function drainStream(resp) {
        if (resp._bodyBytes) return Promise.resolve(resp._bodyBytes);
        var stream = resp._bodyStream || (typeof resp.body === 'object' && resp.body) || resp._stream;
        if (!stream) return Promise.resolve(new Uint8Array(0));
        var reader = stream.getReader();
        var chunks = [];
        var total = 0;
        return (function pump() {
            return reader.read().then(function (r) {
                if (r.done) {
                    var out = new Uint8Array(total);
                    var offset = 0;
                    for (var i = 0; i < chunks.length; i++) {
                        out.set(chunks[i], offset);
                        offset += chunks[i].length;
                    }
                    resp._bodyBytes = out;
                    return out;
                }
                var chunk = r.value instanceof Uint8Array
                    ? r.value : new Uint8Array(r.value);
                chunks.push(chunk);
                total += chunk.length;
                return pump();
            });
        })();
    }

    Response.prototype.text = function() {
        if (this.bodyUsed) return Promise.reject(new TypeError('Body already consumed'));
        this.bodyUsed = true;
        if (this._bodyBlob) return this._bodyBlob.text();
        if (this._bodyStream) {
            return drainStream(this).then(function (bytes) {
                return new TextDecoder().decode(bytes);
            });
        }
        return Promise.resolve(new TextDecoder().decode(this._bodyBytes));
    };

    Response.prototype.json = function() {
        return this.text().then(function(t) { return JSON.parse(t); });
    };

    Response.prototype.arrayBuffer = function() {
        if (this.bodyUsed) return Promise.reject(new TypeError('Body already consumed'));
        this.bodyUsed = true;
        if (this._bodyBlob) return this._bodyBlob.arrayBuffer();
        if (this._bodyStream) {
            return drainStream(this).then(function (bytes) {
                return bytes.buffer.slice(bytes.byteOffset,
                                          bytes.byteOffset + bytes.byteLength);
            });
        }
        return Promise.resolve(this._bodyBytes.buffer.slice(
            this._bodyBytes.byteOffset,
            this._bodyBytes.byteOffset + this._bodyBytes.byteLength));
    };

    Response.prototype.blob = function() {
        if (this.bodyUsed) return Promise.reject(new TypeError('Body already consumed'));
        this.bodyUsed = true;
        var ct = this.headers.get('content-type') || '';
        if (this._bodyBlob) return Promise.resolve(this._bodyBlob);
        if (this._bodyStream) {
            return drainStream(this).then(function (bytes) {
                return new Blob([bytes], { type: ct });
            });
        }
        return Promise.resolve(new Blob([this._bodyBytes], { type: ct }));
    };

    Response.prototype.clone = function() {
        if (this.bodyUsed) throw new TypeError('Cannot clone a consumed response');
        if (this.body && this.body.locked) throw new TypeError('Cannot clone a response with locked body');
        var body;
        if (this._bodyBlob) {
            body = this._bodyBlob;
        } else if (this._bodyBytes) {
            body = this._bodyBytes.slice(0);
        } else if (this.body && typeof this.body.tee === 'function') {
            var branches = this.body.tee();
            this.body = branches[0];
            this._bodyStream = branches[0];
            body = branches[1];
        } else if (this._bodyStream && typeof this._bodyStream.tee === 'function') {
            var branches = this._bodyStream.tee();
            this._bodyStream = branches[0];
            this.body = branches[0];
            body = branches[1];
        } else {
            body = null;
        }
        var r = new Response(body, {
            status: this.status,
            statusText: this.statusText,
            headers: new Headers(this.headers)
        });
        r.url = this.url;
        r.ok = this.ok;
        return r;
    };

    Response.prototype[Symbol.toStringTag] = 'Response';

    Response.error = function() {
        var r = new Response(null, { status: 0, statusText: '' });
        r.ok = false;
        return r;
    };

    Response.redirect = function(url, status) {
        status = status || 302;
        return new Response(null, {
            status: status,
            headers: { 'location': url }
        });
    };

    Response.json = function(data, init) {
        init = init || {};
        var headers = new Headers(init.headers);
        if (!headers.has('content-type')) {
            headers.set('content-type', 'application/json');
        }
        return new Response(JSON.stringify(data), {
            status: init.status !== undefined ? init.status : 200,
            statusText: init.statusText || '',
            headers: headers
        });
    };

    globalThis.Response = Response;

    // -----------------------------------------------------------------------
    // Request
    // -----------------------------------------------------------------------
    function Request(input, init) {
        init = init || {};

        if (input instanceof Request) {
            this.url = init.url || input.url;
            this.method = (init.method || input.method || 'GET').toUpperCase();
            this.headers = new Headers(init.headers || input.headers);
            this._body = init.body !== undefined ? init.body : input._body;
            this.signal = init.signal !== undefined ? init.signal : input.signal;
        } else {
            this.url = String(input);
            this.method = (init.method || 'GET').toUpperCase();
            this.headers = new Headers(init.headers);
            this._body = init.body !== undefined ? init.body : null;
            this.signal = init.signal || null;
        }

        this.bodyUsed = false;
        this._bodyBytes = null;
        this._bodyBlob = null;
        this._bodyStream = null;
        this._stream = null;

        if (this._body !== null && this._body !== undefined) {
            if (typeof this._body === 'string') {
                this._bodyBytes = new TextEncoder().encode(this._body);
            } else if (this._body instanceof ArrayBuffer) {
                this._bodyBytes = new Uint8Array(this._body);
            } else if (ArrayBuffer.isView(this._body)) {
                this._bodyBytes = new Uint8Array(this._body.buffer, this._body.byteOffset, this._body.byteLength);
            } else if (typeof Blob !== 'undefined' && this._body instanceof Blob) {
                this._bodyBlob = this._body;
            } else if (this._body && typeof this._body.getReader === 'function') {
                this._bodyStream = this._body;
            }
        }
    }

    Object.defineProperty(Request.prototype, 'body', {
        get: function() {
            if (this._body === null || this._body === undefined) return null;
            if (this._bodyStream) return this._bodyStream;
            if (this._stream) return this._stream;
            if (typeof ReadableStream !== 'function') return null;
            var self = this;
            var emitted = false;
            this._stream = new ReadableStream({
                pull: function(controller) {
                    if (emitted) { controller.close(); return; }
                    emitted = true;
                    if (self._bodyBytes) {
                        controller.enqueue(new Uint8Array(self._bodyBytes));
                        return;
                    }
                    if (self._bodyBlob) {
                        return self._bodyBlob.arrayBuffer().then(function(buf) {
                            controller.enqueue(new Uint8Array(buf));
                        });
                    }
                    if (typeof FormData !== 'undefined' && self._body instanceof FormData) {
                        return serializeFormData(self._body).then(function(res) {
                            controller.enqueue(res.body);
                        });
                    }
                    var bytes = new TextEncoder().encode(String(self._body));
                    controller.enqueue(bytes);
                }
            });
            return this._stream;
        },
        enumerable: true,
        configurable: true
    });

    Request.prototype.text = function() {
        if (this.bodyUsed) return Promise.reject(new TypeError('Body already consumed'));
        this.bodyUsed = true;
        if (this._body === null || this._body === undefined) return Promise.resolve('');
        if (this._bodyBlob) return this._bodyBlob.text();
        if (this._bodyStream || (this._stream && this._stream.locked)) {
            return drainStream(this).then(function(bytes) {
                return new TextDecoder().decode(bytes);
            });
        }
        if (this._bodyBytes) return Promise.resolve(new TextDecoder().decode(this._bodyBytes));
        if (typeof FormData !== 'undefined' && this._body instanceof FormData) {
            return serializeFormData(this._body).then(function(res) {
                return new TextDecoder().decode(res.body);
            });
        }
        return Promise.resolve(String(this._body));
    };

    Request.prototype.json = function() {
        return this.text().then(function(t) { return JSON.parse(t); });
    };

    Request.prototype.arrayBuffer = function() {
        if (this.bodyUsed) return Promise.reject(new TypeError('Body already consumed'));
        this.bodyUsed = true;
        if (this._body === null || this._body === undefined) return Promise.resolve(new ArrayBuffer(0));
        if (this._bodyBlob) return this._bodyBlob.arrayBuffer();
        if (this._bodyStream || (this._stream && this._stream.locked)) {
            return drainStream(this).then(function(bytes) {
                return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
            });
        }
        if (this._bodyBytes) {
            return Promise.resolve(this._bodyBytes.buffer.slice(
                this._bodyBytes.byteOffset,
                this._bodyBytes.byteOffset + this._bodyBytes.byteLength
            ));
        }
        if (typeof FormData !== 'undefined' && this._body instanceof FormData) {
            return serializeFormData(this._body).then(function(res) {
                return res.body.buffer.slice(res.body.byteOffset, res.body.byteOffset + res.body.byteLength);
            });
        }
        var bytes = new TextEncoder().encode(String(this._body));
        return Promise.resolve(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
    };

    Request.prototype.blob = function() {
        if (this.bodyUsed) return Promise.reject(new TypeError('Body already consumed'));
        this.bodyUsed = true;
        var ct = this.headers.get('content-type') || '';
        if (this._body === null || this._body === undefined) return Promise.resolve(new Blob([], { type: ct }));
        if (this._bodyBlob) return Promise.resolve(this._bodyBlob);
        if (this._bodyStream || (this._stream && this._stream.locked)) {
            return drainStream(this).then(function(bytes) {
                return new Blob([bytes], { type: ct });
            });
        }
        if (this._bodyBytes) return Promise.resolve(new Blob([this._bodyBytes], { type: ct }));
        if (typeof FormData !== 'undefined' && this._body instanceof FormData) {
            return serializeFormData(this._body).then(function(res) {
                return new Blob([res.body], { type: ct || res.contentType });
            });
        }
        var bytes = new TextEncoder().encode(String(this._body));
        return Promise.resolve(new Blob([bytes], { type: ct }));
    };

    Request.prototype.clone = function() {
        if (this.bodyUsed) throw new TypeError('Cannot clone a consumed request');
        var stream = this._bodyStream || this._stream;
        if (stream && stream.locked) throw new TypeError('Cannot clone a request with locked body');
        var body = this._body;
        if (this._bodyBlob) {
            body = this._bodyBlob;
        } else if (this._bodyBytes) {
            body = this._bodyBytes.slice(0);
        } else if (stream && typeof stream.tee === 'function') {
            var branches = stream.tee();
            this._bodyStream = branches[0];
            this._stream = branches[0];
            body = branches[1];
        }
        return new Request(this.url, {
            method: this.method,
            headers: new Headers(this.headers),
            body: body,
            signal: this.signal
        });
    };

    Request.prototype[Symbol.toStringTag] = 'Request';

    globalThis.Request = Request;

    // -----------------------------------------------------------------------
    // FormData multipart serialization
    // -----------------------------------------------------------------------

    // Generate a random boundary string
    function generateBoundary() {
        var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        var boundary = '----brokit';
        for (var i = 0; i < 24; i++) {
            boundary += chars.charAt(Math.floor(Math.random() * chars.length));
        }
        return boundary;
    }

    // Serialize FormData to multipart/form-data byte buffer
    // Returns Promise<{ body: Uint8Array, contentType: string }>
    // For File/Blob entries, extracts raw bytes without String.fromCharCode / UTF-8 conversion.
    function serializeFormData(fd) {
        var boundary = generateBoundary();
        var encoder = new TextEncoder();
        var items = [];

        fd.forEach(function(value, name) {
            if (value instanceof File) {
                var header = '--' + boundary + '\r\n' +
                    'Content-Disposition: form-data; name="' + name + '"; filename="' + value.name + '"\r\n' +
                    'Content-Type: ' + (value.type || 'application/octet-stream') + '\r\n\r\n';
                items.push({ header: encoder.encode(header), file: value });
            } else if (value instanceof Blob) {
                var header = '--' + boundary + '\r\n' +
                    'Content-Disposition: form-data; name="' + name + '"; filename="blob"\r\n' +
                    'Content-Type: ' + (value.type || 'application/octet-stream') + '\r\n\r\n';
                items.push({ header: encoder.encode(header), file: value });
            } else {
                var header = '--' + boundary + '\r\n' +
                    'Content-Disposition: form-data; name="' + name + '"\r\n\r\n';
                var valBytes = encoder.encode(String(value));
                items.push({ header: encoder.encode(header), data: valBytes });
            }
        });

        var crlf = new Uint8Array([13, 10]);
        var footer = encoder.encode('--' + boundary + '--\r\n');
        var contentType = 'multipart/form-data; boundary=' + boundary;

        var promises = items.map(function(item) {
            if (item.data) {
                return Promise.resolve([item.header, item.data, crlf]);
            }
            return item.file.arrayBuffer().then(function(ab) {
                return [item.header, new Uint8Array(ab), crlf];
            });
        });

        return Promise.all(promises).then(function(chunksArray) {
            var totalLen = footer.length;
            for (var i = 0; i < chunksArray.length; i++) {
                var triplet = chunksArray[i];
                totalLen += triplet[0].length + triplet[1].length + triplet[2].length;
            }
            var result = new Uint8Array(totalLen);
            var offset = 0;
            for (var i = 0; i < chunksArray.length; i++) {
                var triplet = chunksArray[i];
                result.set(triplet[0], offset);
                offset += triplet[0].length;
                result.set(triplet[1], offset);
                offset += triplet[1].length;
                result.set(triplet[2], offset);
                offset += triplet[2].length;
            }
            result.set(footer, offset);
            return { body: result, contentType: contentType };
        });
    }

    if (typeof globalThis.FormData !== 'undefined') {
        globalThis.FormData._serialize = serializeFormData;
    }

    // -----------------------------------------------------------------------
    // Wrap native fetch to support Headers, Request, FormData body
    // -----------------------------------------------------------------------
    var nativeFetch = globalThis.fetch;

    var directFetch = function(input, init) {
        var url, options;

        if (input instanceof Request) {
            url = input.url;
            options = {
                method: input.method,
                headers: input.headers._toObject(),
                body: input._body
            };
            // init overrides Request properties
            if (init) {
                if (init.method) options.method = init.method;
                if (init.headers) {
                    var h = init.headers instanceof Headers
                        ? init.headers : new Headers(init.headers);
                    options.headers = h._toObject();
                }
                if (init.body !== undefined) options.body = init.body;
                if (init.signal) options.signal = init.signal;
            }
        } else {
            url = String(input);
            options = {};
            if (init) {
                options.method = init.method;
                if (init.headers) {
                    var h = init.headers instanceof Headers
                        ? init.headers : new Headers(init.headers);
                    options.headers = h._toObject();
                } else {
                    options.headers = {};
                }
                options.body = init.body;
                if (init.signal) options.signal = init.signal;
            }
        }

        // Handle FormData body
        var body = options.body;
        if (body instanceof FormData) {
            if (!options.headers) options.headers = {};
            return serializeFormData(body).then(function(result) {
                options.body = result.body;
                // Set content-type with boundary (don't override if user set it)
                if (!options.headers['content-type'] && !options.headers['Content-Type']) {
                    options.headers['content-type'] = result.contentType;
                }
                if (!options.method) options.method = 'POST';
                return nativeFetch(url, options);
            }).then(wrapResponse);
        }

        // Handle Blob body: the bytes go to the native fetch as bytes. Going
        // through text() would re-encode every byte >= 0x80 as UTF-8 and
        // corrupt a binary upload.
        if (body instanceof Blob) {
            if (!options.headers) options.headers = {};
            if (!options.headers['content-type'] && !options.headers['Content-Type'] && body.type) {
                options.headers['content-type'] = body.type;
            }
            return body.arrayBuffer().then(function(buffer) {
                options.body = new Uint8Array(buffer);
                if (!options.method) options.method = 'POST';
                return nativeFetch(url, options);
            }).then(wrapResponse);
        }

        // Handle ArrayBuffer / TypedArray body: handed to the native fetch as
        // a byte view, which it reads directly.
        if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) {
            options.body = body instanceof ArrayBuffer
                ? new Uint8Array(body)
                : new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
            if (!options.method) options.method = 'POST';
        }

        // Handle URLSearchParams body
        if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
            options.body = body.toString();
            if (!options.headers) options.headers = {};
            if (!options.headers['content-type'] && !options.headers['Content-Type']) {
                options.headers['content-type'] = 'application/x-www-form-urlencoded;charset=UTF-8';
            }
            if (!options.method) options.method = 'POST';
        }

        return nativeFetch(url, options).then(wrapResponse);
    };

    // A host may answer fetches itself (a service worker's): __intercept is
    // called with the arguments and the fetch it stands in front of.
    var outerFetch = function(input, init) {
        var intercept = outerFetch.__intercept;
        return typeof intercept === 'function'
            ? intercept(input, init, directFetch) : directFetch(input, init);
    };
    Object.defineProperty(outerFetch, 'name', { value: 'fetch', configurable: true });
    Object.defineProperty(outerFetch, '__intercept', { value: null, writable: true, enumerable: false });
    Object.defineProperty(Request, '_fetch', { value: outerFetch });
    globalThis.fetch = outerFetch;

    // Wrap native response object with proper Headers instance
    function wrapResponse(resp) {
        if (resp instanceof Response) return resp;
        // Native fetch returns plain objects — wrap headers
        if (resp.headers && !(resp.headers instanceof Headers)) {
            var h = new Headers();
            if (typeof resp.headers.forEach === 'function') {
                resp.headers.forEach(function(v, k) { h.append(k, v); });
            }
            resp.headers = h;
        }
        if (typeof Response !== 'undefined' && Object.getPrototypeOf(resp) === Object.prototype) {
            Object.setPrototypeOf(resp, Response.prototype);
        }
        return resp;
    }
})();
