// The writing half of node_stream.js: Writable, and what is both, Duplex,
// Transform and PassThrough.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var EventEmitter = node('events');
    var Buffer = globalThis.Buffer;
    var error = node.error, tick = node.tick;
    var Stream = globalThis.__brokit_modules['stream'];
    var Readable = Stream.Readable;
    var shared = node.streams;
    var extend = shared.extend, accessor = shared.accessor, construct = shared.construct, destroy = shared.destroy;
    var errorOrDestroy = shared.errorOrDestroy, setErrored = shared.setErrored, highWaterMark = shared.highWaterMark;

    function nop() {}

    // ── Writable ─────────────────────────────────────────────────────────────

    function WritableState(options, stream, duplex) {
        options = options || {};
        this.objectMode = !!(options.objectMode || (duplex && options.writableObjectMode));
        this.highWaterMark = highWaterMark(options, this.objectMode, 'writableHighWaterMark', duplex);
        this.finalCalled = false;
        this.needDrain = false;
        this.ending = false;
        this.ended = false;
        this.finished = false;
        this.prefinished = false;
        this.destroyed = false;
        this.decodeStrings = options.decodeStrings !== false;
        this.defaultEncoding = options.defaultEncoding || 'utf8';
        this.length = 0;
        this.writing = false;
        this.corked = 0;
        this.sync = true;
        this.bufferProcessing = false;
        this.writecb = null;
        this.writelen = 0;
        this.buffered = [];
        this.finishing = [];      // end()'s callbacks
        this.pendingcb = 0;
        this.constructed = true;
        this.errorEmitted = false;
        this.emitClose = options.emitClose !== false;
        this.autoDestroy = options.autoDestroy !== false;
        this.errored = null;
        this.closed = false;
        this.closeEmitted = false;
        this.onwrite = function(er) { onwrite(stream, er); };
    }
    WritableState.prototype.getBuffer = function() { return this.buffered.slice(); };
    Object.defineProperty(WritableState.prototype, 'bufferedRequestCount', { get: function() { return this.buffered.length; } });

    function Writable(options) {
        var duplex = this instanceof Duplex;
        if (!duplex && !Function.prototype[Symbol.hasInstance].call(Writable, this)) return new Writable(options);
        this._writableState = new WritableState(options, this, duplex);
        if (options) {
            if (typeof options.write === 'function') this._write = options.write;
            if (typeof options.writev === 'function') this._writev = options.writev;
            if (typeof options.destroy === 'function') this._destroy = options.destroy;
            if (typeof options.final === 'function') this._final = options.final;
            if (typeof options.construct === 'function') this._construct = options.construct;
        }
        Stream.call(this, options);
        if (options && options.signal) Stream.addAbortSignal(options.signal, this);
        var stream = this;
        construct(this, function() {
            var state = stream._writableState;
            if (!state.writing) clearBuffer(stream, state);
            finishMaybe(stream, state);
        });
    }
    extend(Writable, Stream);
    Writable.WritableState = WritableState;

    // A Duplex is a Writable, though its prototypes are Readable's.
    Object.defineProperty(Writable, Symbol.hasInstance, {
        value: function(object) {
            if (Function.prototype[Symbol.hasInstance].call(this, object)) return true;
            if (this !== Writable) return false;
            return !!object && object._writableState instanceof WritableState;
        }
    });

    Writable.prototype.pipe = function() {
        errorOrDestroy(this, error(Error, 'ERR_STREAM_CANNOT_PIPE', 'Cannot pipe, not readable'));
    };

    function gone(what) {
        return error(Error, 'ERR_STREAM_DESTROYED', 'Cannot call ' + what + ' after a stream was destroyed');
    }

    function writeAny(stream, chunk, encoding, cb) {
        var state = stream._writableState;
        if (typeof encoding === 'function') {
            cb = encoding;
            encoding = state.defaultEncoding;
        } else {
            if (!encoding) encoding = state.defaultEncoding;
            else if (encoding !== 'buffer' && !Buffer.isEncoding(encoding)) {
                throw error(TypeError, 'ERR_UNKNOWN_ENCODING', 'Unknown encoding: ' + encoding);
            }
            if (typeof cb !== 'function') cb = nop;
        }
        if (chunk === null) throw error(TypeError, 'ERR_STREAM_NULL_VALUES', 'May not write null values to stream');
        if (!state.objectMode) {
            if (typeof chunk === 'string') {
                if (state.decodeStrings) {
                    chunk = Buffer.from(chunk, encoding);
                    encoding = 'buffer';
                }
            } else if (ArrayBuffer.isView(chunk)) {
                chunk = node.buffer(chunk);
                encoding = 'buffer';
            } else {
                throw node.badArg('chunk', 'of type string or an instance of Buffer, TypedArray, or DataView', chunk);
            }
        }
        var err = null;
        if (state.ending) err = error(Error, 'ERR_STREAM_WRITE_AFTER_END', 'write after end');
        else if (state.destroyed) err = gone('write');
        if (err) {
            tick(cb, err);
            errorOrDestroy(stream, err);
            return err;
        }
        state.pendingcb++;
        return writeOrBuffer(stream, state, chunk, encoding, cb);
    }

    Writable.prototype.write = function(chunk, encoding, cb) { return writeAny(this, chunk, encoding, cb) === true; };

    function writeOrBuffer(stream, state, chunk, encoding, cb) {
        var len = state.objectMode ? 1 : chunk.length;
        state.length += len;
        var room = state.length < state.highWaterMark;
        if (!room) state.needDrain = true;
        if (state.writing || state.corked || state.errored || !state.constructed) {
            state.buffered.push({ chunk: chunk, encoding: encoding, callback: cb });
        } else {
            doWrite(stream, state, len, cb, function() { stream._write(chunk, encoding, state.onwrite); });
        }
        return room && !state.errored && !state.destroyed;
    }

    function doWrite(stream, state, len, cb, write) {
        state.writelen = len;
        state.writecb = cb;
        state.writing = true;
        state.sync = true;
        if (state.destroyed) state.onwrite(gone('write'));
        else write();
        state.sync = false;
    }

    function onwrite(stream, er) {
        var state = stream._writableState, sync = state.sync, cb = state.writecb;
        if (typeof cb !== 'function') {
            errorOrDestroy(stream, error(Error, 'ERR_MULTIPLE_CALLBACK', 'Callback called multiple times'));
            return;
        }
        state.writing = false;
        state.writecb = null;
        state.length -= state.writelen;
        state.writelen = 0;
        if (er) {
            setErrored(stream, er);
            if (sync) tick(onwriteError, stream, er, cb);
            else onwriteError(stream, er, cb);
            return;
        }
        if (state.buffered.length) clearBuffer(stream, state);
        if (sync) tick(afterWrite, stream, state, cb);
        else afterWrite(stream, state, cb);
    }

    function onwriteError(stream, er, cb) {
        var state = stream._writableState;
        state.pendingcb--;
        cb(er);
        errorBuffer(state);
        errorOrDestroy(stream, er);
    }

    function afterWrite(stream, state, cb) {
        if (!state.ending && !stream.destroyed && state.length === 0 && state.needDrain) {
            state.needDrain = false;
            stream.emit('drain');
        }
        state.pendingcb--;
        cb(null);
        if (state.destroyed) errorBuffer(state);
        finishMaybe(stream, state);
    }

    // What was waiting when the stream was destroyed never goes.
    function errorBuffer(state) {
        if (state.writing) return;
        var list = state.buffered;
        state.buffered = [];
        list.forEach(function(entry) {
            state.length -= state.objectMode ? 1 : entry.chunk.length;
            state.pendingcb--;
            entry.callback(state.errored || gone('write'));
        });
        var ending = state.finishing;
        state.finishing = [];
        ending.forEach(function(cb) { cb(state.errored || gone('end')); });
    }

    function clearBuffer(stream, state) {
        if (state.corked || state.bufferProcessing || state.destroyed || !state.constructed || !state.buffered.length) return;
        state.bufferProcessing = true;
        if (state.buffered.length > 1 && stream._writev) {
            var list = state.buffered, len = state.length;
            state.buffered = [];
            state.pendingcb -= list.length - 1;
            doWrite(stream, state, len, function(err) {
                for (var i = 0; i < list.length; i++) list[i].callback(err);
            }, function() { stream._writev(list, state.onwrite); });
        } else {
            while (state.buffered.length && !state.writing && !state.destroyed && !state.errored) {
                writeNext(stream, state, state.buffered.shift());
            }
        }
        state.bufferProcessing = false;
    }

    function writeNext(stream, state, entry) {
        doWrite(stream, state, state.objectMode ? 1 : entry.chunk.length, entry.callback, function() {
            stream._write(entry.chunk, entry.encoding, state.onwrite);
        });
    }

    Writable.prototype._write = function(chunk, encoding, cb) {
        if (!this._writev) throw error(Error, 'ERR_METHOD_NOT_IMPLEMENTED', 'The _write() method is not implemented');
        this._writev([{ chunk: chunk, encoding: encoding }], cb);
    };
    Writable.prototype._writev = null;

    Writable.prototype.cork = function() { this._writableState.corked++; };
    Writable.prototype.uncork = function() {
        var state = this._writableState;
        if (!state.corked) return;
        state.corked--;
        if (!state.writing) clearBuffer(this, state);
    };
    Writable.prototype.setDefaultEncoding = function(encoding) {
        if (typeof encoding === 'string') encoding = encoding.toLowerCase();
        if (!Buffer.isEncoding(encoding)) throw error(TypeError, 'ERR_UNKNOWN_ENCODING', 'Unknown encoding: ' + encoding);
        this._writableState.defaultEncoding = encoding;
        return this;
    };

    Writable.prototype.end = function(chunk, encoding, cb) {
        var state = this._writableState, err = null;
        if (typeof chunk === 'function') {
            cb = chunk;
            chunk = encoding = null;
        } else if (typeof encoding === 'function') {
            cb = encoding;
            encoding = null;
        }
        if (chunk !== undefined && chunk !== null) {
            var ret = writeAny(this, chunk, encoding);
            if (ret instanceof Error) err = ret;
        }
        if (state.corked) {
            state.corked = 1;
            this.uncork();
        }
        if (err) {
            // (it goes to the callback below)
        } else if (!state.errored && !state.ending) {
            state.ending = true;
            finishMaybe(this, state, true);
            state.ended = true;
        } else if (state.finished) {
            err = error(Error, 'ERR_STREAM_ALREADY_FINISHED', 'Cannot call end after a stream was finished');
        } else if (state.destroyed) {
            err = gone('end');
        }
        if (typeof cb === 'function') {
            if (err) tick(cb, err);
            else if (state.finished) tick(cb);
            else state.finishing.push(cb);
        }
        return this;
    };

    function needFinish(state) {
        return state.ending && !state.destroyed && state.constructed && state.length === 0 && !state.errored &&
            state.buffered.length === 0 && !state.finished && !state.writing && !state.errorEmitted && !state.closeEmitted;
    }

    function prefinish(stream, state) {
        if (state.prefinished || state.finalCalled) return;
        if (typeof stream._final !== 'function' || state.destroyed) {
            state.prefinished = true;
            stream.emit('prefinish');
            return;
        }
        state.finalCalled = true;
        state.pendingcb++;
        var called = false;
        function done(err) {
            if (called) { errorOrDestroy(stream, err || error(Error, 'ERR_MULTIPLE_CALLBACK', 'Callback called multiple times')); return; }
            called = true;
            state.pendingcb--;
            if (err) {
                var list = state.finishing;
                state.finishing = [];
                list.forEach(function(cb) { cb(err); });
                errorOrDestroy(stream, err);
            } else if (needFinish(state)) {
                state.prefinished = true;
                stream.emit('prefinish');
                state.pendingcb++;
                tick(finish, stream, state);
            }
        }
        try {
            stream._final(done);
        } catch (e) {
            done(e);
        }
    }

    function finishMaybe(stream, state, sync) {
        if (!needFinish(state)) return;
        prefinish(stream, state);
        if (state.pendingcb !== 0 || !needFinish(state)) return;
        state.pendingcb++;
        if (!sync) {
            finish(stream, state);
            return;
        }
        tick(function() {
            if (needFinish(state)) finish(stream, state);
            else state.pendingcb--;
        });
    }

    function finish(stream, state) {
        state.pendingcb--;
        if (state.finished) return;
        state.finished = true;
        var list = state.finishing;
        state.finishing = [];
        list.forEach(function(cb) { cb(); });
        stream.emit('finish');
        if (state.autoDestroy) {
            var r = stream._readableState;
            if (!r || (r.autoDestroy && (r.endEmitted || r.readable === false))) stream.destroy();
        }
    }

    Writable.prototype.destroy = function(err, cb) {
        var state = this._writableState;
        if (!state.destroyed && (state.buffered.length || state.finishing.length)) tick(errorBuffer, state);
        destroy.call(this, err, cb);
        return this;
    };
    Writable.prototype._destroy = function(err, cb) { cb(err); };
    Writable.prototype[EventEmitter.captureRejectionSymbol] = function(err) { this.destroy(err); };

    var writableAccessors = {
        writable: [function() {
            var w = this._writableState;
            return !!w && w.writable !== false && !w.destroyed && !w.errored && !w.ending && !w.ended;
        }, function(v) { if (this._writableState) this._writableState.writable = !!v; }],
        writableFinished: [function() { return this._writableState ? this._writableState.finished : undefined; }],
        writableObjectMode: [function() { return this._writableState ? this._writableState.objectMode : undefined; }],
        writableBuffer: [function() { return this._writableState && this._writableState.getBuffer(); }],
        writableEnded: [function() { return this._writableState ? this._writableState.ending : undefined; }],
        writableNeedDrain: [function() {
            var w = this._writableState;
            return !!w && !w.destroyed && !w.ending && w.needDrain;
        }],
        writableHighWaterMark: [function() { return this._writableState && this._writableState.highWaterMark; }],
        writableCorked: [function() { return this._writableState ? this._writableState.corked : 0; }],
        writableLength: [function() { return this._writableState && this._writableState.length; }],
        writableAborted: [function() {
            var w = this._writableState;
            return !!(w.writable !== false && (w.destroyed || w.errored) && !w.finished);
        }]
    };
    Object.keys(writableAccessors).forEach(function(name) {
        accessor(Writable.prototype, name, writableAccessors[name][0], writableAccessors[name][1]);
    });
    accessor(Writable.prototype, 'errored', function() { return this._writableState ? this._writableState.errored : null; });
    accessor(Writable.prototype, 'closed', function() { return this._writableState ? this._writableState.closed : undefined; });
    accessor(Writable.prototype, 'destroyed', function() {
        return this._writableState ? this._writableState.destroyed : false;
    }, function(v) { if (this._writableState) this._writableState.destroyed = v; });

    // ── Duplex ───────────────────────────────────────────────────────────────

    function Duplex(options) {
        if (!(this instanceof Duplex)) return new Duplex(options);
        this._readableState = new Readable.ReadableState(options, this, true);
        this._writableState = new WritableState(options, this, true);
        this.allowHalfOpen = !options || options.allowHalfOpen !== false;
        if (options) {
            if (options.readable === false) {
                this._readableState.readable = false;
                this._readableState.ended = true;
                this._readableState.endEmitted = true;
            }
            if (options.writable === false) {
                this._writableState.writable = false;
                this._writableState.ending = this._writableState.ended = this._writableState.finished = true;
            }
            if (typeof options.read === 'function') this._read = options.read;
            if (typeof options.write === 'function') this._write = options.write;
            if (typeof options.writev === 'function') this._writev = options.writev;
            if (typeof options.destroy === 'function') this._destroy = options.destroy;
            if (typeof options.final === 'function') this._final = options.final;
            if (typeof options.construct === 'function') this._construct = options.construct;
        }
        Stream.call(this, options);
        if (options && options.signal) Stream.addAbortSignal(options.signal, this);
        var self = this;
        construct(this, function() {
            if (self._readableState.needReadable) shared.maybeReadMore(self, self._readableState);
            if (!self._writableState.writing) clearBuffer(self, self._writableState);
            finishMaybe(self, self._writableState);
        });
    }
    extend(Duplex, Readable);
    Object.getOwnPropertyNames(Writable.prototype).forEach(function(name) {
        if (Object.prototype.hasOwnProperty.call(Duplex.prototype, name)) return;
        if (name === 'pipe' || name === '_destroy' || name === 'errored' || name === 'closed') return;
        Object.defineProperty(Duplex.prototype, name, Object.getOwnPropertyDescriptor(Writable.prototype, name));
    });
    accessor(Duplex.prototype, 'destroyed', function() {
        return !!this._readableState && !!this._writableState && this._readableState.destroyed && this._writableState.destroyed;
    }, function(v) {
        if (this._readableState && this._writableState) this._readableState.destroyed = this._writableState.destroyed = v;
    });

    // ── Transform ────────────────────────────────────────────────────────────

    function Transform(options) {
        if (!(this instanceof Transform)) return new Transform(options);
        Duplex.call(this, options);
        this._readableState.sync = false;   // what is pushed before a _read is asked for is no surprise
        this._transformDone = null;
        if (options) {
            if (typeof options.transform === 'function') this._transform = options.transform;
            if (typeof options.flush === 'function') this._flush = options.flush;
        }
        this.on('prefinish', onprefinish);
    }
    extend(Transform, Duplex);

    function flushAll(cb) {
        var self = this;
        if (typeof this._flush !== 'function' || this.destroyed) {
            this.push(null);
            if (cb) cb();
            return;
        }
        this._flush(function(er, data) {
            if (er) {
                if (cb) cb(er);
                else self.destroy(er);
                return;
            }
            if (data !== undefined && data !== null) self.push(data);
            self.push(null);
            if (cb) cb();
        });
    }
    // A subclass with a _final of its own is flushed after it.
    function onprefinish() { if (this._final !== flushAll) flushAll.call(this); }

    Transform.prototype._final = flushAll;
    Transform.prototype._transform = function() {
        throw error(Error, 'ERR_METHOD_NOT_IMPLEMENTED', 'The _transform() method is not implemented');
    };
    Transform.prototype._write = function(chunk, encoding, cb) {
        var self = this, r = this._readableState, w = this._writableState, before = r.length;
        this._transform(chunk, encoding, function(err, out) {
            if (err) { cb(err); return; }
            if (out !== undefined && out !== null) self.push(out);
            if (w.ended || before === r.length || r.length < r.highWaterMark) cb();
            else self._transformDone = cb;
        });
    };
    Transform.prototype._read = function() {
        if (!this._transformDone) return;
        var cb = this._transformDone;
        this._transformDone = null;
        cb();
    };

    function PassThrough(options) {
        if (!(this instanceof PassThrough)) return new PassThrough(options);
        Transform.call(this, options);
    }
    extend(PassThrough, Transform);
    PassThrough.prototype._transform = function(chunk, encoding, cb) { cb(null, chunk); };

    Stream.Writable = Writable;
    Stream.Duplex = Duplex;
    Stream.Transform = Transform;
    Stream.PassThrough = PassThrough;
})();
