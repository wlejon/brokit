// Node's streams: Stream and Readable; the ones that are written to are in
// node_stream_writable.js, and what works on whole streams (finished,
// pipeline, the web interop) in node_stream_ops.js, all loaded together. The
// constructors are plain functions, since much of npm calls them as such
// (`Readable.call(this)` after util.inherits).

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var EventEmitter = node('events');
    var Buffer = globalThis.Buffer;
    var error = node.error, tick = node.tick;
    var kDestroy = Symbol('kDestroy');
    var kConstruct = Symbol('kConstruct');

    var defaults = { bytes: 65536, objects: 16 };

    function nop() {}

    function extend(Ctor, Base) {
        Ctor.prototype = Object.create(Base.prototype, {
            constructor: { value: Ctor, writable: true, configurable: true }
        });
        Object.setPrototypeOf(Ctor, Base);
    }

    // ── The old Stream: an EventEmitter that pipes ───────────────────────────

    function Stream(options) {
        EventEmitter.call(this, options);
    }
    extend(Stream, EventEmitter);

    Stream.prototype.pipe = function(dest, options) {
        var source = this, didEnd = false;
        function ondata(chunk) {
            if (dest.writable && dest.write(chunk) === false && source.pause) source.pause();
        }
        function ondrain() { if (source.readable && source.resume) source.resume(); }
        function onend() { if (!didEnd) { didEnd = true; dest.end(); } }
        function onclose() {
            if (didEnd) return;
            didEnd = true;
            if (typeof dest.destroy === 'function') dest.destroy();
        }
        function onerror(er) {
            cleanup();
            if (EventEmitter.listenerCount(this, 'error') === 0) this.emit('error', er);
        }
        function cleanup() {
            source.removeListener('data', ondata);
            dest.removeListener('drain', ondrain);
            source.removeListener('end', onend);
            source.removeListener('close', onclose);
            source.removeListener('error', onerror);
            dest.removeListener('error', onerror);
            source.removeListener('end', cleanup);
            source.removeListener('close', cleanup);
            dest.removeListener('close', cleanup);
        }
        source.on('data', ondata);
        dest.on('drain', ondrain);
        if (!dest._isStdio && (!options || options.end !== false)) {
            source.on('end', onend);
            source.on('close', onclose);
        }
        source.on('error', onerror);
        dest.on('error', onerror);
        source.on('end', cleanup);
        source.on('close', cleanup);
        dest.on('close', cleanup);
        dest.emit('pipe', source);
        return dest;
    };

    // ── Ending one: destroy, 'error' and 'close' ─────────────────────────────

    function setErrored(stream, err) {
        var w = stream._writableState, r = stream._readableState;
        if (w && !w.errored) w.errored = err;
        if (r && !r.errored) r.errored = err;
    }

    function emitError(stream, err) {
        var w = stream._writableState, r = stream._readableState;
        if ((w && w.errorEmitted) || (r && r.errorEmitted)) return;
        if (w) w.errorEmitted = true;
        if (r) r.errorEmitted = true;
        stream.emit('error', err);
    }

    function emitClose(stream) {
        var w = stream._writableState, r = stream._readableState;
        if (w) w.closeEmitted = true;
        if (r) r.closeEmitted = true;
        if ((w && w.emitClose) || (r && r.emitClose)) stream.emit('close');
    }

    function runDestroy(stream, err, cb) {
        var called = false;
        function done(er) {
            if (called) return;
            called = true;
            var w = stream._writableState, r = stream._readableState;
            if (er) setErrored(stream, er);
            if (w) w.closed = true;
            if (r) r.closed = true;
            if (typeof cb === 'function') cb(er);
            if (er) {
                tick(function() {
                    try { emitError(stream, er); } finally { emitClose(stream); }
                });
            } else {
                tick(emitClose, stream);
            }
        }
        try {
            stream._destroy(err || null, done);
        } catch (e) {
            done(e);
        }
    }

    function destroy(err, cb) {
        var r = this._readableState, w = this._writableState, s = w || r;
        if ((w && w.destroyed) || (r && r.destroyed)) {
            if (typeof cb === 'function') cb();
            return this;
        }
        if (err) setErrored(this, err);
        if (w) w.destroyed = true;
        if (r) r.destroyed = true;
        var self = this;
        if (s && !s.constructed) {
            this.once(kDestroy, function(er) { runDestroy(self, er || err, cb); });
        } else {
            runDestroy(this, err, cb);
        }
        return this;
    }

    function errorOrDestroy(stream, err) {
        var r = stream._readableState, w = stream._writableState;
        if ((w && w.destroyed) || (r && r.destroyed)) return;
        if ((r && r.autoDestroy) || (w && w.autoDestroy)) {
            stream.destroy(err);
        } else if (err) {
            setErrored(stream, err);
            tick(emitError, stream, err);
        }
    }

    function construct(stream, after) {
        if (typeof stream._construct !== 'function') return;
        var r = stream._readableState, w = stream._writableState;
        if (r) r.constructed = false;
        if (w) w.constructed = false;
        stream.once(kConstruct, after);
        if (stream.listenerCount(kConstruct) > 1) return;   // (a Duplex asks for each of its halves)
        tick(function() {
            var called = false;
            function done(err) {
                if (called) { errorOrDestroy(stream, error(Error, 'ERR_MULTIPLE_CALLBACK', 'Callback called multiple times')); return; }
                called = true;
                if (r) r.constructed = true;
                if (w) w.constructed = true;
                if ((w || r).destroyed) stream.emit(kDestroy, err);
                else if (err) errorOrDestroy(stream, err);
                else tick(function() { stream.emit(kConstruct); });
            }
            try {
                stream._construct(function(err) { tick(done, err); });
            } catch (e) {
                tick(done, e);
            }
        });
    }

    function highWaterMark(options, objectMode, own, duplex) {
        var hwm = duplex && options[own] !== undefined && options[own] !== null ? options[own] : options.highWaterMark;
        if (hwm === undefined || hwm === null) return objectMode ? defaults.objects : defaults.bytes;
        if (typeof hwm !== 'number' || !(hwm >= 0) || (hwm !== Infinity && Math.floor(hwm) !== hwm)) {
            throw node.badValue(duplex ? 'options.' + own : 'options.highWaterMark', 'is invalid', hwm);
        }
        return hwm;
    }

    // ── Readable ─────────────────────────────────────────────────────────────

    function ReadableState(options, stream, duplex) {
        options = options || {};
        this.objectMode = !!(options.objectMode || (duplex && options.readableObjectMode));
        this.highWaterMark = highWaterMark(options, this.objectMode, 'readableHighWaterMark', duplex);
        this.buffer = [];
        this.length = 0;
        this.pipes = [];
        this.flowing = null;
        this.paused = false;
        this.ended = false;
        this.endEmitted = false;
        this.reading = false;
        this.constructed = true;
        this.sync = true;
        this.needReadable = false;
        this.emittedReadable = false;
        this.readableListening = false;
        this.resumeScheduled = false;
        this.errorEmitted = false;
        this.emitClose = options.emitClose !== false;
        this.autoDestroy = options.autoDestroy !== false;
        this.destroyed = false;
        this.errored = null;
        this.closed = false;
        this.closeEmitted = false;
        this.defaultEncoding = options.defaultEncoding || 'utf8';
        this.awaitDrain = [];
        this.readingMore = false;
        this.dataEmitted = false;
        this.decoder = null;
        this.encoding = null;
        if (options.encoding) {
            this.decoder = newDecoder(options.encoding);
            this.encoding = options.encoding;
        }
    }

    function newDecoder(encoding) {
        var StringDecoder = node('string_decoder').StringDecoder;
        return new StringDecoder(encoding);
    }

    function Readable(options) {
        if (!(this instanceof Readable)) return new Readable(options);
        this._readableState = new ReadableState(options, this, !!Stream.Duplex && this instanceof Stream.Duplex);
        if (options) {
            if (typeof options.read === 'function') this._read = options.read;
            if (typeof options.destroy === 'function') this._destroy = options.destroy;
            if (typeof options.construct === 'function') this._construct = options.construct;
        }
        Stream.call(this, options);
        if (options && options.signal) Stream.addAbortSignal(options.signal, this);
        var self = this;
        construct(this, function() {
            if (self._readableState.needReadable) maybeReadMore(self, self._readableState);
        });
    }
    extend(Readable, Stream);
    Readable.ReadableState = ReadableState;

    Readable.prototype.destroy = destroy;
    Readable.prototype._destroy = function(err, cb) { cb(err); };
    Readable.prototype[EventEmitter.captureRejectionSymbol] = function(err) { this.destroy(err); };

    Readable.prototype.push = function(chunk, encoding) { return addChunk(this, chunk, encoding, false); };
    Readable.prototype.unshift = function(chunk, encoding) { return addChunk(this, chunk, encoding, true); };

    function addChunk(stream, chunk, encoding, front) {
        var state = stream._readableState;
        if (!state.objectMode) {
            if (typeof chunk === 'string') {
                encoding = encoding || state.defaultEncoding;
                if (state.encoding !== encoding) {
                    if (front && state.encoding) {
                        chunk = Buffer.from(chunk, encoding).toString(state.encoding);
                    } else {
                        chunk = Buffer.from(chunk, encoding);
                        encoding = '';
                    }
                }
            } else if (chunk instanceof Uint8Array || ArrayBuffer.isView(chunk)) {
                chunk = node.buffer(chunk);
                encoding = '';
            } else if (chunk !== undefined && chunk !== null) {
                errorOrDestroy(stream, node.badArg('chunk', 'of type string or an instance of Buffer, TypedArray, or DataView', chunk));
                return false;
            }
        }
        if (chunk === null) {
            state.reading = false;
            onEof(stream, state);
        } else if (state.objectMode || (chunk && chunk.length > 0)) {
            if (front) {
                if (state.endEmitted) {
                    errorOrDestroy(stream, error(Error, 'ERR_STREAM_UNSHIFT_AFTER_END_EVENT', 'stream.unshift() after end event'));
                } else if (state.destroyed || state.errored) {
                    return false;
                } else {
                    insert(stream, state, chunk, true);
                }
            } else if (state.ended) {
                errorOrDestroy(stream, error(Error, 'ERR_STREAM_PUSH_AFTER_EOF', 'stream.push() after EOF'));
            } else if (state.destroyed || state.errored) {
                return false;
            } else {
                state.reading = false;
                if (state.decoder && !encoding) {
                    chunk = state.decoder.write(chunk);
                    if (state.objectMode || chunk.length !== 0) insert(stream, state, chunk, false);
                    else maybeReadMore(stream, state);
                } else {
                    insert(stream, state, chunk, false);
                }
            }
        } else if (!front) {
            state.reading = false;
            maybeReadMore(stream, state);
        }
        return !state.ended && (state.length < state.highWaterMark || state.length === 0);
    }

    function insert(stream, state, chunk, front) {
        if (state.flowing && state.length === 0 && !state.sync && stream.listenerCount('data') > 0) {
            state.dataEmitted = true;
            stream.emit('data', chunk);
        } else {
            state.length += state.objectMode ? 1 : chunk.length;
            if (front) state.buffer.unshift(chunk);
            else state.buffer.push(chunk);
            if (state.needReadable) emitReadable(stream);
        }
        maybeReadMore(stream, state);
    }

    Readable.prototype.isPaused = function() {
        var state = this._readableState;
        return state.paused === true || state.flowing === false;
    };

    Readable.prototype.setEncoding = function(encoding) {
        var state = this._readableState, decoder = newDecoder(encoding);
        state.decoder = decoder;
        state.encoding = decoder.encoding;
        var text = '';
        state.buffer.forEach(function(chunk) { text += typeof chunk === 'string' ? chunk : decoder.write(chunk); });
        state.buffer = text === '' ? [] : [text];
        state.length = text.length;
        return this;
    };

    function howMuch(n, state) {
        if (n <= 0 || (state.length === 0 && state.ended)) return 0;
        if (state.objectMode) return 1;
        if (n !== n) return state.flowing && state.length ? state.buffer[0].length : state.length;
        if (n <= state.length) return n;
        return state.ended ? state.length : 0;
    }

    Readable.prototype.read = function(n) {
        if (n === undefined) n = NaN;
        else if (!Number.isInteger(n)) n = parseInt(n, 10);
        var state = this._readableState, asked = n;
        if (n > state.highWaterMark && !state.objectMode) {
            state.highWaterMark = n >= 0x40000000 ? 0x40000000 : Math.pow(2, Math.ceil(Math.log2(n)));
        }
        if (n !== 0) state.emittedReadable = false;
        if (n === 0 && state.needReadable &&
            ((state.highWaterMark !== 0 ? state.length >= state.highWaterMark : state.length > 0) || state.ended)) {
            if (state.length === 0 && state.ended) endReadable(this);
            else emitReadable(this);
            return null;
        }
        n = howMuch(n, state);
        if (n === 0 && state.ended) {
            if (state.length === 0) endReadable(this);
            return null;
        }
        var doRead = state.needReadable || state.length === 0 || state.length - n < state.highWaterMark;
        if (state.ended || state.reading || state.destroyed || state.errored || !state.constructed) {
            doRead = false;
        } else if (doRead) {
            state.reading = true;
            state.sync = true;
            if (state.length === 0) state.needReadable = true;
            try {
                this._read(state.highWaterMark);
            } catch (e) {
                errorOrDestroy(this, e);
            }
            state.sync = false;
            if (!state.reading) n = howMuch(asked, state);
        }
        var out = n > 0 ? take(n, state) : null;
        if (out === null) {
            state.needReadable = state.length <= state.highWaterMark;
            n = 0;
        } else {
            state.length -= n;
            state.awaitDrain.length = 0;
        }
        if (state.length === 0) {
            if (!state.ended) state.needReadable = true;
            if (asked !== n && state.ended) endReadable(this);
        }
        if (out !== null && !state.errored && !state.closeEmitted) {
            state.dataEmitted = true;
            this.emit('data', out);
        }
        return out;
    };

    // The first n of what is buffered (n is never more than there is).
    function take(n, state) {
        var list = state.buffer;
        if (list.length === 0) return null;
        if (state.objectMode) return list.shift();
        if (n >= state.length) {
            var all = list.length === 1 ? list[0] : state.decoder ? list.join('') : Buffer.concat(list, state.length);
            state.buffer = [];
            return all;
        }
        var first = list[0];
        if (n < first.length) {
            list[0] = first.slice(n);
            return first.slice(0, n);
        }
        if (n === first.length) return list.shift();
        var parts = [], left = n;
        while (left > 0) {
            var chunk = list[0];
            if (chunk.length <= left) {
                parts.push(list.shift());
                left -= chunk.length;
            } else {
                parts.push(chunk.slice(0, left));
                list[0] = chunk.slice(left);
                left = 0;
            }
        }
        return state.decoder ? parts.join('') : Buffer.concat(parts, n);
    }

    function onEof(stream, state) {
        if (state.ended) return;
        if (state.decoder) {
            var rest = state.decoder.end();
            if (rest && rest.length) {
                state.buffer.push(rest);
                state.length += state.objectMode ? 1 : rest.length;
            }
        }
        state.ended = true;
        if (state.sync) {
            emitReadable(stream);
        } else {
            state.needReadable = false;
            state.emittedReadable = true;
            emitReadableNow(stream);
        }
    }

    function emitReadable(stream) {
        var state = stream._readableState;
        state.needReadable = false;
        if (state.emittedReadable) return;
        state.emittedReadable = true;
        tick(emitReadableNow, stream);
    }

    function emitReadableNow(stream) {
        var state = stream._readableState;
        if (!state.destroyed && !state.errored && (state.length || state.ended)) {
            stream.emit('readable');
            state.emittedReadable = false;
        }
        state.needReadable = !state.flowing && !state.ended && state.length <= state.highWaterMark;
        flow(stream);
    }

    function maybeReadMore(stream, state) {
        if (state.readingMore || !state.constructed) return;
        state.readingMore = true;
        tick(function() {
            while (!state.reading && !state.ended &&
                   (state.length < state.highWaterMark || (state.flowing && state.length === 0))) {
                var before = state.length;
                stream.read(0);
                if (before === state.length) break;
            }
            state.readingMore = false;
        });
    }

    Readable.prototype._read = function() {
        throw error(Error, 'ERR_METHOD_NOT_IMPLEMENTED', 'The _read() method is not implemented');
    };

    Readable.prototype.pipe = function(dest, options) {
        var src = this, state = this._readableState, ondrain = null, cleanedUp = false;
        state.pipes.push(dest);

        var doEnd = (!options || options.end !== false) && !dest._isStdio;
        var endFn = doEnd ? onend : unpipe;
        if (state.endEmitted) tick(endFn);
        else src.once('end', endFn);

        dest.on('unpipe', onunpipe);
        function onunpipe(readable, info) {
            if (readable === src && info && !info.hasUnpiped) {
                info.hasUnpiped = true;
                cleanup();
            }
        }
        function onend() { dest.end(); }
        function cleanup() {
            dest.removeListener('close', onclose);
            dest.removeListener('finish', onfinish);
            if (ondrain) dest.removeListener('drain', ondrain);
            dest.removeListener('error', onerror);
            dest.removeListener('unpipe', onunpipe);
            src.removeListener('end', onend);
            src.removeListener('end', unpipe);
            src.removeListener('data', ondata);
            cleanedUp = true;
            if (ondrain && state.awaitDrain.length && (!dest._writableState || dest._writableState.needDrain)) ondrain();
        }
        function pause() {
            if (!cleanedUp) {
                if (state.awaitDrain.indexOf(dest) < 0) state.awaitDrain.push(dest);
                src.pause();
            }
            if (!ondrain) {
                ondrain = function() {
                    var i = state.awaitDrain.indexOf(dest);
                    if (i >= 0) state.awaitDrain.splice(i, 1);
                    if (state.awaitDrain.length === 0 && src.listenerCount('data')) src.resume();
                };
                dest.on('drain', ondrain);
            }
        }
        src.on('data', ondata);
        function ondata(chunk) {
            if (dest.write(chunk) === false) pause();
        }
        function onerror(er) {
            unpipe();
            dest.removeListener('error', onerror);
            if (dest.listenerCount('error') === 0) {
                var s = dest._writableState || dest._readableState;
                if (s && !s.errorEmitted) errorOrDestroy(dest, er);
                else dest.emit('error', er);
            }
        }
        if (typeof dest.prependListener === 'function') dest.prependListener('error', onerror);
        else dest.on('error', onerror);
        function onclose() { dest.removeListener('finish', onfinish); unpipe(); }
        dest.once('close', onclose);
        function onfinish() { dest.removeListener('close', onclose); unpipe(); }
        dest.once('finish', onfinish);
        function unpipe() { src.unpipe(dest); }

        dest.emit('pipe', src);
        if (dest.writableNeedDrain === true) pause();
        else if (!state.flowing) src.resume();
        return dest;
    };

    Readable.prototype.unpipe = function(dest) {
        var state = this._readableState, info = { hasUnpiped: false };
        if (state.pipes.length === 0) return this;
        if (!dest) {
            var all = state.pipes;
            state.pipes = [];
            this.pause();
            for (var i = 0; i < all.length; i++) all[i].emit('unpipe', this, { hasUnpiped: false });
            return this;
        }
        var at = state.pipes.indexOf(dest);
        if (at < 0) return this;
        state.pipes.splice(at, 1);
        if (state.pipes.length === 0) this.pause();
        dest.emit('unpipe', this, info);
        return this;
    };

    Readable.prototype.on = function(type, listener) {
        var out = Stream.prototype.on.call(this, type, listener), state = this._readableState;
        if (type === 'data') {
            state.readableListening = this.listenerCount('readable') > 0;
            if (state.flowing !== false) this.resume();
        } else if (type === 'readable' && !state.endEmitted && !state.readableListening) {
            state.readableListening = state.needReadable = true;
            state.flowing = false;
            state.emittedReadable = false;
            if (state.length) emitReadable(this);
            else if (!state.reading) tick(function(self) { self.read(0); }, this);
        }
        return out;
    };
    Readable.prototype.addListener = Readable.prototype.on;

    function updateListening(stream) {
        var state = stream._readableState;
        state.readableListening = stream.listenerCount('readable') > 0;
        if (state.resumeScheduled && !state.paused) state.flowing = true;
        else if (stream.listenerCount('data') > 0) stream.resume();
        else if (!state.readableListening) state.flowing = null;
    }

    Readable.prototype.removeListener = function(type, listener) {
        var out = Stream.prototype.removeListener.call(this, type, listener);
        if (type === 'readable') tick(updateListening, this);
        return out;
    };
    Readable.prototype.off = Readable.prototype.removeListener;

    Readable.prototype.removeAllListeners = function(type) {
        var out = Stream.prototype.removeAllListeners.apply(this, arguments);
        if (type === 'readable' || type === undefined) tick(updateListening, this);
        return out;
    };

    Readable.prototype.resume = function() {
        var state = this._readableState, self = this;
        if (!state.flowing) {
            state.flowing = !state.readableListening;
            if (!state.resumeScheduled) {
                state.resumeScheduled = true;
                tick(function() {
                    if (!state.reading) self.read(0);
                    state.resumeScheduled = false;
                    self.emit('resume');
                    flow(self);
                    if (state.flowing && !state.reading) self.read(0);
                });
            }
        }
        state.paused = false;
        return this;
    };

    Readable.prototype.pause = function() {
        var state = this._readableState;
        if (state.flowing !== false) {
            state.flowing = false;
            this.emit('pause');
        }
        state.paused = true;
        return this;
    };

    function flow(stream) {
        var state = stream._readableState;
        while (state.flowing && stream.read() !== null);
    }

    function endReadable(stream) {
        var state = stream._readableState;
        if (state.endEmitted) return;
        state.ended = true;
        tick(function() {
            if (state.errored || state.closeEmitted || state.endEmitted || state.length !== 0) return;
            state.endEmitted = true;
            stream.emit('end');
            if (stream.writable && stream.allowHalfOpen === false) {
                tick(function() {
                    if (stream.writable && !stream.writableEnded && !stream.destroyed) stream.end();
                });
            } else if (state.autoDestroy) {
                var w = stream._writableState;
                if (!w || (w.autoDestroy && (w.finished || w.writable === false))) stream.destroy();
            }
        });
    }

    // An old-style stream ('data' and 'end' events) read through a new one.
    Readable.prototype.wrap = function(old) {
        var self = this, paused = false;
        old.on('data', function(chunk) {
            if (!self.push(chunk) && old.pause) { paused = true; old.pause(); }
        });
        old.on('end', function() { self.push(null); });
        old.on('error', function(err) { errorOrDestroy(self, err); });
        old.on('close', function() { self.destroy(); });
        this._read = function() {
            if (paused && old.resume) { paused = false; old.resume(); }
        };
        return this;
    };

    Readable.prototype.iterator = function(options) { return iterate(this, options); };
    Readable.prototype[Symbol.asyncIterator] = function() { return iterate(this); };

    async function* iterate(stream, options) {
        var wake = nop, failed;   // undefined: going on; null: ended
        function onreadable() { var w = wake; wake = nop; w(); }
        stream.on('readable', onreadable);
        var cleanup = Stream.finished(stream, { writable: false }, function(err) {
            failed = err || null;
            onreadable();
        });
        try {
            for (;;) {
                var chunk = stream.destroyed ? null : stream.read();
                if (chunk !== null) yield chunk;
                else if (failed) throw failed;
                else if (failed === null) return;
                else await new Promise(function(resolve) { wake = resolve; });
            }
        } finally {
            if ((failed || !options || options.destroyOnReturn !== false) &&
                (failed === undefined || stream._readableState.autoDestroy)) {
                stream.destroy();
            } else {
                stream.removeListener('readable', onreadable);
                cleanup();
            }
        }
    }

    if (Symbol.asyncDispose) {
        Readable.prototype[Symbol.asyncDispose] = function() {
            var self = this;
            if (!this.destroyed) this.destroy(this.readableEnded ? null : node.abortError());
            return new Promise(function(resolve) { Stream.finished(self, function() { resolve(); }); });
        };
    }

    function accessor(proto, name, get, set) {
        Object.defineProperty(proto, name, { get: get, set: set, configurable: true, enumerable: false });
    }
    function readState(name, field) {
        accessor(Readable.prototype, name, function() { return this._readableState ? this._readableState[field] : undefined; });
    }
    accessor(Readable.prototype, 'readable', function() {
        var r = this._readableState;
        return !!r && r.readable !== false && !r.destroyed && !r.errorEmitted && !r.endEmitted;
    }, function(v) { if (this._readableState) this._readableState.readable = !!v; });
    accessor(Readable.prototype, 'readableFlowing', function() { return this._readableState.flowing; },
        function(v) { this._readableState.flowing = v; });
    accessor(Readable.prototype, 'readableDidRead', function() { return this._readableState.dataEmitted; });
    accessor(Readable.prototype, 'readableAborted', function() {
        var r = this._readableState;
        return !!(r.readable !== false && (r.destroyed || r.errored) && !r.endEmitted);
    });
    readState('readableHighWaterMark', 'highWaterMark');
    readState('readableBuffer', 'buffer');
    readState('readableLength', 'length');
    readState('readableObjectMode', 'objectMode');
    readState('readableEncoding', 'encoding');
    readState('readableEnded', 'endEmitted');
    readState('errored', 'errored');
    readState('closed', 'closed');
    accessor(Readable.prototype, 'destroyed', function() {
        return this._readableState ? this._readableState.destroyed : false;
    }, function(v) { if (this._readableState) this._readableState.destroyed = v; });

    // ── The module ───────────────────────────────────────────────────────────

    // What node_stream_writable.js, run next, shares with this.
    node.streams = {
        extend: extend, accessor: accessor, construct: construct, destroy: destroy, errorOrDestroy: errorOrDestroy,
        setErrored: setErrored, highWaterMark: highWaterMark, maybeReadMore: maybeReadMore
    };

    Stream.Stream = Stream;
    Stream.Readable = Readable;
    Stream.getDefaultHighWaterMark = function(objectMode) { return objectMode ? defaults.objects : defaults.bytes; };
    Stream.setDefaultHighWaterMark = function(objectMode, value) {
        if (typeof value !== 'number' || !(value >= 0)) throw node.outOfRange('value', '>= 0', value);
        defaults[objectMode ? 'objects' : 'bytes'] = value;
    };
    Stream._isUint8Array = function(v) { return v instanceof Uint8Array; };
    Stream._uint8ArrayToBuffer = node.buffer;

    globalThis.__brokit_modules['stream'] = Stream;
})();
