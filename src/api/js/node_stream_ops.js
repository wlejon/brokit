// What works on whole streams: finished, pipeline, compose, Readable.from, the
// iterator helpers (map, filter, toArray, ...), abort signals, the web streams
// both ways, and the modules stream/promises, stream/web and stream/consumers.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var M = globalThis.__brokit_modules;
    var Stream = M['stream'];
    var Buffer = globalThis.Buffer;
    var Readable = Stream.Readable, Writable = Stream.Writable, Duplex = Stream.Duplex, PassThrough = Stream.PassThrough;
    var error = node.error, tick = node.tick;

    function nop() {}
    function isReadableWeb(v) { return !!v && typeof v.getReader === 'function' && typeof v.cancel === 'function'; }
    function isWritableWeb(v) { return !!v && typeof v.getWriter === 'function' && typeof v.abort === 'function'; }
    function isNodeStream(v) {
        return !!v && typeof v === 'object' && (!!v._readableState || !!v._writableState ||
            (typeof v.on === 'function' && (typeof v.write === 'function' || typeof v.pipe === 'function')));
    }
    function canRead(s) { return !!s && (s._readableState ? s._readableState.readable !== false : typeof s.pipe === 'function' && s.readable !== false); }
    function canWrite(s) { return !!s && (s._writableState ? s._writableState.writable !== false : typeof s.write === 'function' && s.writable !== false); }
    function isIterable(v) { return !!v && (typeof v[Symbol.asyncIterator] === 'function' || typeof v[Symbol.iterator] === 'function'); }

    // ── finished ─────────────────────────────────────────────────────────────

    function finished(stream, options, callback) {
        if (typeof options === 'function') { callback = options; options = {}; }
        options = options || {};
        node.needFunction('callback', callback);
        if (isReadableWeb(stream) || isWritableWeb(stream)) return finishedWeb(stream, callback);
        if (!isNodeStream(stream)) throw node.badArg('stream', 'an instance of ReadableStream, WritableStream, or Stream', stream);

        var bind = globalThis.__brokit_async_bind;
        var over = false, target = bind ? bind(callback) : callback;
        function done(err) {
            if (over) return;
            over = true;
            target.call(stream, err);
        }
        var r = stream._readableState, w = stream._writableState;
        var readable = options.readable !== undefined ? options.readable : canRead(stream) && (!w || !!r);
        var writable = options.writable !== undefined ? options.writable : canWrite(stream) && (!!w || !r);
        var writableDone = w ? w.finished : stream.writableFinished === true;
        var readableDone = r ? r.endEmitted : stream.readableEnded === true;

        function onfinish() {
            writableDone = true;
            if (!readable || readableDone) done();
        }
        function onend() {
            readableDone = true;
            if (!writable || writableDone) done();
        }
        function onerror(err) { done(err); }
        function onclose() {
            var errored = (w && w.errored) || (r && r.errored);
            if (errored && typeof errored !== 'boolean') { done(errored); return; }
            if ((readable && !readableDone && !(r && r.endEmitted)) || (writable && !writableDone && !(w && w.finished))) {
                done(error(Error, 'ERR_STREAM_PREMATURE_CLOSE', 'Premature close'));
                return;
            }
            done();
        }
        stream.on('end', onend);
        stream.on('finish', onfinish);
        if (options.error !== false) stream.on('error', onerror);
        stream.on('close', onclose);
        if (!r && !w) stream.on('aborted', onclose);

        var closed = (w && w.closed) || (r && r.closed) || (w && w.errorEmitted) || (r && r.errorEmitted);
        if (closed) tick(onclose);
        else if ((!readable || readableDone) && (!writable || writableDone)) tick(function() { done(); });

        function cleanup() {
            over = true;
            stream.removeListener('end', onend);
            stream.removeListener('finish', onfinish);
            stream.removeListener('error', onerror);
            stream.removeListener('close', onclose);
            stream.removeListener('aborted', onclose);
        }
        if (options.signal) {
            var abort = function() {
                var cb = target;
                if (over) return;
                cleanup();
                cb.call(stream, node.abortError(options.signal));
            };
            if (options.signal.aborted) tick(abort);
            else options.signal.addEventListener('abort', abort, { once: true });
        }
        return cleanup;
    }

    // A web stream has no event for its end; a writer's or reader's `closed`
    // is one, where the stream is not locked already.
    function finishedWeb(stream, callback) {
        var over = false;
        function done(err) { if (!over) { over = true; callback.call(stream, err); } }
        if (stream.locked) {
            throw error(TypeError, 'ERR_INVALID_STATE', 'Invalid state: the stream is locked');
        }
        var handle = isReadableWeb(stream) ? stream.getReader() : stream.getWriter();
        var closed = handle.closed;
        handle.releaseLock();
        Promise.resolve(closed).then(function() { done(); }, done);
        return function() { over = true; };
    }

    function destroyer(stream, err) {
        if (typeof stream.destroy === 'function') stream.destroy(err);
        else if (typeof stream.abort === 'function') stream.abort();
        else if (typeof stream.close === 'function') stream.close();
    }

    // ── Readable.from, Duplex.from ───────────────────────────────────────────

    function from(iterable, options) {
        if (typeof iterable === 'string' || Buffer.isBuffer(iterable)) {
            return new Readable(Object.assign({ objectMode: true }, options, {
                read: function() { this.push(iterable); this.push(null); }
            }));
        }
        if (!isIterable(iterable)) throw node.badArg('iterable', 'an instance of Iterable', iterable);
        var iterator = typeof iterable[Symbol.asyncIterator] === 'function'
            ? iterable[Symbol.asyncIterator]() : iterable[Symbol.iterator]();
        var reading = false;
        var readable = new Readable(Object.assign({ objectMode: true, highWaterMark: 1 }, options));
        readable._read = function() {
            if (reading) return;
            reading = true;
            next();
        };
        readable._destroy = function(err, cb) {
            close(err).then(function() { tick(cb, err); }, function(e) { tick(cb, e || err); });
        };
        async function close(err) {
            if (err && typeof iterator.throw === 'function') {
                var r = await iterator.throw(err);
                await r.value;
                if (r.done) return;
            }
            if (typeof iterator.return === 'function') {
                var last = await iterator.return();
                await (last && last.value);
            }
        }
        async function next() {
            for (;;) {
                try {
                    var step = iterator.next();
                    if (step && typeof step.then === 'function') step = await step;
                    if (step.done) { readable.push(null); return; }
                    var value = step.value && typeof step.value.then === 'function' ? await step.value : step.value;
                    if (value === null) {
                        reading = false;
                        throw error(TypeError, 'ERR_STREAM_NULL_VALUES', 'May not write null values to stream');
                    }
                    if (readable.push(value)) continue;
                    reading = false;
                } catch (err) {
                    readable.destroy(err);
                }
                return;
            }
        }
        return readable;
    }
    Readable.from = from;

    // One duplex of a readable and a writable.
    function join(readable, writable) {
        var ondrain = null, onfinish = null, waiting = false;
        var readableOn = canRead(readable), writableOn = canWrite(writable);
        var d = new Duplex({
            readableObjectMode: !!(readable && readable.readableObjectMode),
            writableObjectMode: !!(writable && writable.writableObjectMode),
            readable: readableOn, writable: writableOn
        });
        if (writableOn) {
            finished(writable, { readable: false }, function(err) {
                if (err) { d.destroy(err); return; }
                var cb = onfinish;
                onfinish = null;
                if (cb) cb();
            });
            d._write = function(chunk, encoding, cb) {
                if (writable.write(chunk, encoding) !== false) cb();
                else ondrain = cb;
            };
            d._final = function(cb) { onfinish = cb; writable.end(); };
            writable.on('drain', function() {
                var cb = ondrain;
                ondrain = null;
                if (cb) cb();
            });
        }
        if (readableOn) {
            finished(readable, { writable: false }, function(err) { if (err) d.destroy(err); });
            var pull = function() {
                for (;;) {
                    var chunk = readable.read();
                    if (chunk === null) { waiting = true; return; }
                    if (!d.push(chunk)) return;
                }
            };
            readable.on('readable', function() { if (waiting) { waiting = false; pull(); } });
            readable.on('end', function() { d.push(null); });
            d._read = pull;
        }
        d._destroy = function(err, cb) {
            if (readableOn) destroyer(readable, err);
            if (writableOn && writable !== readable) destroyer(writable, err);
            cb(err);
        };
        return d;
    }

    Duplex.from = function(body) {
        if (body instanceof Duplex) return body;
        if (isNodeStream(body)) return join(canRead(body) ? body : null, canWrite(body) ? body : null);
        if (isReadableWeb(body)) return join(fromWebReadable(body), null);
        if (isWritableWeb(body)) return join(null, fromWebWritable(body));
        if (typeof body === 'function') return fromFunction(body);
        if (isIterable(body) && typeof body !== 'string') return join(from(body), null);
        if (body && typeof body.then === 'function') {
            return join(from((async function*() { var v = await body; if (v !== undefined && v !== null) yield v; })()), null);
        }
        if (body && (body.readable || body.writable)) {
            var r = isReadableWeb(body.readable) ? fromWebReadable(body.readable) : body.readable;
            var w = isWritableWeb(body.writable) ? fromWebWritable(body.writable) : body.writable;
            return join(r, w);
        }
        if (body !== undefined && body !== null) return join(from([body]), null);
        throw node.badArg('body', 'a stream, an iterable, a function or a promise', body);
    };

    // async function*(source) as a Duplex: what is written is its source.
    function fromFunction(fn) {
        var input = new PassThrough({ objectMode: true });
        var out = fn(input, { signal: new AbortController().signal });
        if (isIterable(out)) return join(from(out), input);
        if (out && typeof out.then === 'function') {
            return join(from((async function*() {
                var v = await out;
                if (v !== undefined && v !== null) yield v;
            })()), input);
        }
        throw error(TypeError, 'ERR_INVALID_RETURN_VALUE', 'Expected the function to return an iterable or a promise');
    }

    // ── pipeline ─────────────────────────────────────────────────────────────

    async function pumpInto(iterable, writable, end, done) {
        var resume = null, failed = null;
        function wake(err) {
            if (err) failed = err;
            var r = resume;
            resume = null;
            if (r) r();
        }
        writable.on('drain', wake);
        var cleanup = finished(writable, { readable: false }, function(err) {
            wake(err || (writable.writableFinished ? null : error(Error, 'ERR_STREAM_PREMATURE_CLOSE', 'Premature close')));
        });
        function room() {
            if (failed) return Promise.reject(failed);
            return new Promise(function(resolve, reject) { resume = function() { failed ? reject(failed) : resolve(); }; });
        }
        try {
            if (writable.writableNeedDrain) await room();
            for await (var chunk of iterable) {
                if (failed) throw failed;
                if (writable.write(chunk) === false) await room();
            }
            if (end) {
                writable.end();
                if (!writable.writableFinished) {
                    await new Promise(function(resolve, reject) {
                        finished(writable, { readable: false }, function(err) { err ? reject(err) : resolve(); });
                    });
                }
            }
            done();
        } catch (err) {
            done(failed || err);
        } finally {
            cleanup();
            writable.removeListener('drain', wake);
        }
    }

    function pipeline() {
        var streams = Array.prototype.slice.call(arguments), callback = nop;
        if (typeof streams[streams.length - 1] === 'function') callback = streams.pop();
        else throw node.badArg('streams[stream.length - 1]', 'of type function', streams[streams.length - 1]);
        return pipelineImpl(streams, callback, {});
    }

    function pipelineImpl(streams, callback, options) {
        if (streams.length === 1 && Array.isArray(streams[0])) streams = streams[0];
        if (streams.length < 2) {
            throw error(TypeError, 'ERR_MISSING_ARGS', 'The "streams" argument must be specified');
        }
        var abort = new AbortController();
        var pending = 0, failure, value, reported = false, destroys = [];
        var end = options.end !== false;

        function fail(err) {
            if (err && (!failure || failure.code === 'ERR_STREAM_PREMATURE_CLOSE')) failure = err;
            if (!err) return;
            destroys.splice(0).forEach(function(d) { d(failure); });
            abort.abort();
        }
        function step(err, final) {
            pending--;
            fail(err);
            if (pending === 0 && !reported) {
                reported = true;
                tick(function() { callback(failure, value); });
            }
        }
        function watch(stream, reading, writing) {
            destroys.push(function(err) {
                if (!stream.destroyed) destroyer(stream, err || error(Error, 'ERR_STREAM_PREMATURE_CLOSE', 'Premature close'));
            });
            pending++;
            finished(stream, { readable: reading, writable: writing }, step);
        }

        var signal = options.signal;
        if (signal) {
            var onabort = function() { fail(node.abortError(signal)); };
            if (signal.aborted) tick(onabort);
            else signal.addEventListener('abort', onabort, { once: true });
        }

        pending++;   // (until everything is joined up)
        var ret, last = streams.length - 1;
        streams.forEach(function(stream, i) {
            if (isReadableWeb(stream)) stream = fromWebReadable(stream);
            else if (isWritableWeb(stream)) stream = fromWebWritable(stream);
            else if (stream && isReadableWeb(stream.readable) && isWritableWeb(stream.writable)) stream = Duplex.from(stream);
            var reading = i < last, writing = i > 0;

            // (stdout is never ended, so there is no waiting for it.)
            if (isNodeStream(stream) && (end || i < last) && !(i > 0 && stream._isStdio)) watch(stream, reading, writing);
            else if (isNodeStream(stream)) stream.on('error', fail);

            if (i === 0) {
                if (typeof stream === 'function') {
                    ret = stream({ signal: abort.signal });
                    if (!isIterable(ret)) throw error(TypeError, 'ERR_INVALID_RETURN_VALUE', 'Expected Iterable, AsyncIterable or Stream to be returned from the "source" function');
                } else if (isIterable(stream) || isNodeStream(stream)) {
                    ret = stream;
                } else {
                    ret = Duplex.from(stream);
                }
                return;
            }
            if (typeof stream === 'function') {
                ret = stream(isNodeStream(ret) && !isIterable(ret) ? new Readable().wrap(ret) : ret, { signal: abort.signal });
                if (i < last) {
                    if (!isIterable(ret)) throw error(TypeError, 'ERR_INVALID_RETURN_VALUE', 'Expected AsyncIterable to be returned from the "transform[' + (i - 1) + ']" function');
                    return;
                }
                if (ret && typeof ret.then === 'function') {
                    pending++;
                    ret.then(function(v) { value = v; step(); }, step);
                } else if (isIterable(ret)) {
                    pending++;
                    var sink = new PassThrough({ objectMode: true });
                    pumpInto(ret, sink, true, step);
                    ret = sink;
                    watch(sink, true, false);
                } else {
                    throw error(TypeError, 'ERR_INVALID_RETURN_VALUE', 'Expected AsyncIterable or Promise to be returned from the "destination" function');
                }
                return;
            }
            if (!isNodeStream(stream)) throw node.badArg('streams[' + i + ']', 'a stream or a function', stream);
            if (isNodeStream(ret)) {
                ret.pipe(stream, { end: end || i < last });
                if (stream._isStdio || (!end && i === last)) {
                    pending++;
                    finished(ret, { writable: false }, step);
                }
            } else {
                pending++;
                pumpInto(ret, stream, end || i < last, step);
            }
            ret = stream;
        });
        step();
        return ret;
    }

    function pipelinePromise() {
        var streams = Array.prototype.slice.call(arguments), options = {};
        var tail = streams[streams.length - 1];
        if (tail && typeof tail === 'object' && !isNodeStream(tail) && !isIterable(tail) && !isReadableWeb(tail) &&
            !isWritableWeb(tail) && !tail.readable && !tail.writable) {
            options = streams.pop();
        }
        return new Promise(function(resolve, reject) {
            pipelineImpl(streams, function(err, value) { err ? reject(err) : resolve(value); }, options);
        });
    }

    function finishedPromise(stream, options) {
        return new Promise(function(resolve, reject) {
            var cleanup = finished(stream, options || {}, function(err) {
                if (options && options.cleanup) cleanup();
                err ? reject(err) : resolve();
            });
        });
    }

    // Several streams as one: written to the first, read from the last.
    function compose() {
        var list = Array.prototype.map.call(arguments, function(s) { return isNodeStream(s) ? s : Duplex.from(s); });
        if (list.length === 0) throw error(TypeError, 'ERR_MISSING_ARGS', 'The "streams" argument must be specified');
        if (list.length === 1) return Duplex.from(list[0]);
        var head = list[0], tail = list[list.length - 1];
        var joined = join(canRead(tail) ? tail : null, canWrite(head) ? head : null);
        pipelineImpl(list, function(err) { if (err) joined.destroy(err); }, {});
        return joined;
    }

    function addAbortSignal(signal, stream) {
        if (!signal || typeof signal !== 'object' || !('aborted' in signal)) throw node.badArg('signal', 'an instance of AbortSignal', signal);
        if (!isNodeStream(stream)) throw node.badArg('stream', 'an instance of Stream', stream);
        function onabort() { stream.destroy(node.abortError(signal)); }
        if (signal.aborted) onabort();
        else {
            signal.addEventListener('abort', onabort, { once: true });
            stream.once('close', function() { signal.removeEventListener('abort', onabort); });
        }
        return stream;
    }

    // ── The iterator helpers ─────────────────────────────────────────────────

    function checkSignal(options) {
        if (options && options.signal && options.signal.aborted) throw node.abortError(options.signal);
    }

    // fn over the stream, `concurrency` calls at a time, in order.
    async function* mapped(stream, fn, options) {
        var most = Math.max(1, Math.floor((options && options.concurrency) || 1));
        var signal = options && options.signal ? options.signal : new AbortController().signal;
        var queue = [], iterator = stream[Symbol.asyncIterator](), ended = false;
        async function one(chunk) { return fn(chunk, { signal: signal }); }
        try {
            for (;;) {
                while (!ended && queue.length < most) {
                    checkSignal(options);
                    var step = await iterator.next();
                    if (step.done) { ended = true; break; }
                    var p = one(step.value);
                    p.then(nop, nop);   // (its error is thrown where it is awaited)
                    queue.push(p);
                }
                if (!queue.length) return;
                yield await queue.shift();
            }
        } finally {
            if (!ended) await iterator.return();
        }
    }

    function helper(name, make) {
        Object.defineProperty(Readable.prototype, name, { value: make, writable: true, configurable: true, enumerable: false });
    }
    helper('map', function(fn, options) {
        node.needFunction('fn', fn);
        return from(mapped(this, fn, options));
    });
    helper('filter', function(fn, options) {
        node.needFunction('fn', fn);
        var pairs = mapped(this, async function(chunk, o) { return [await fn(chunk, o), chunk]; }, options);
        return from((async function*() { for await (var pair of pairs) if (pair[0]) yield pair[1]; })());
    });
    helper('flatMap', function(fn, options) {
        node.needFunction('fn', fn);
        var parts = mapped(this, fn, options);
        return from((async function*() {
            for await (var part of parts) for await (var item of part) yield item;
        })());
    });
    helper('take', function(n, options) {
        var self = this;
        return from((async function*() {
            var left = Number(n);
            if (!(left > 0)) return;
            for await (var chunk of self) {
                checkSignal(options);
                yield chunk;
                if (--left <= 0) return;
            }
        })());
    });
    helper('drop', function(n, options) {
        var self = this;
        return from((async function*() {
            var left = Number(n);
            for await (var chunk of self) {
                checkSignal(options);
                if (left > 0) left--;
                else yield chunk;
            }
        })());
    });
    helper('forEach', async function(fn, options) {
        node.needFunction('fn', fn);
        for await (var ignored of mapped(this, fn, options)) void ignored;
    });
    helper('toArray', async function(options) {
        var out = [];
        for await (var chunk of this) { checkSignal(options); out.push(chunk); }
        return out;
    });
    helper('some', async function(fn, options) {
        for await (var yes of mapped(this, fn, options)) if (yes) return true;
        return false;
    });
    helper('every', async function(fn, options) {
        for await (var yes of mapped(this, fn, options)) if (!yes) return false;
        return true;
    });
    helper('find', async function(fn, options) {
        for await (var chunk of this.filter(fn, options)) return chunk;
        return undefined;
    });
    helper('reduce', async function(fn, initial, options) {
        node.needFunction('reducer', fn);
        var has = arguments.length > 1, value = initial;
        for await (var chunk of this) {
            checkSignal(options);
            if (has) value = await fn(value, chunk, {});
            else { value = chunk; has = true; }
        }
        if (!has) throw error(TypeError, 'ERR_INVALID_ARG_VALUE', 'Reduce of an empty stream requires an initial value');
        return value;
    });
    helper('compose', function(stream) { return compose(this, stream); });

    // ── Web streams ──────────────────────────────────────────────────────────

    function toWebReadable(stream, options) {
        var strategy = (options && options.strategy) || { highWaterMark: stream.readableObjectMode ? stream.readableHighWaterMark : 1 };
        var controller, over = false;
        stream.pause();
        stream.on('data', function(chunk) {
            if (over) return;
            // (A web reader is given a plain Uint8Array of its own.)
            controller.enqueue(Buffer.isBuffer(chunk) ? new Uint8Array(chunk) : chunk);
            if (controller.desiredSize <= 0) stream.pause();
        });
        stream.pause();
        return new ReadableStream({
            start: function(c) {
                controller = c;
                finished(stream, { writable: false }, function(err) {
                    if (over) return;
                    over = true;
                    if (err) c.error(err);
                    else c.close();
                });
            },
            pull: function() { stream.resume(); },
            cancel: function(reason) {
                over = true;
                stream.destroy(reason instanceof Error ? reason : undefined);
            }
        }, strategy);
    }

    function fromWebReadable(web, options) {
        var reader = web.getReader(), closed = false;
        var stream = new Readable(Object.assign({ objectMode: false }, options, {
            read: function() {
                reader.read().then(function(step) {
                    if (step.done) { closed = true; stream.push(null); return; }
                    var v = step.value;
                    stream.push(!stream.readableObjectMode && v instanceof ArrayBuffer ? Buffer.from(v) : v);
                }, function(err) { closed = true; stream.destroy(err); });
            },
            destroy: function(err, cb) {
                if (closed) { cb(err); return; }
                closed = true;
                Promise.resolve(reader.cancel(err || undefined)).then(function() { cb(err); }, function(e) { cb(err || e); });
            }
        }));
        return stream;
    }

    function toWebWritable(stream) {
        var controller = null, waiting = null;
        function wake(err) {
            var w = waiting;
            waiting = null;
            if (w) err ? w.reject(err) : w.resolve();
        }
        stream.on('drain', function() { wake(); });
        finished(stream, { readable: false }, function(err) {
            if (!err) return;
            wake(err);
            if (controller && controller.error) controller.error(err);
        });
        return new WritableStream({
            start: function(c) { controller = c; },
            write: function(chunk) {
                if (chunk instanceof ArrayBuffer) chunk = new Uint8Array(chunk);
                if (stream.write(chunk) !== false) return undefined;
                return new Promise(function(resolve, reject) { waiting = { resolve: resolve, reject: reject }; });
            },
            close: function() {
                return new Promise(function(resolve, reject) {
                    finished(stream, { readable: false }, function(err) { err ? reject(err) : resolve(); });
                    stream.end();
                });
            },
            abort: function(reason) { stream.destroy(reason instanceof Error ? reason : undefined); }
        });
    }

    function fromWebWritable(web, options) {
        var writer = web.getWriter(), closed = false;
        return new Writable(Object.assign({}, options, {
            write: function(chunk, encoding, cb) {
                Promise.resolve(writer.write(chunk)).then(function() { cb(); }, cb);
            },
            final: function(cb) {
                closed = true;
                Promise.resolve(writer.close()).then(function() { cb(); }, cb);
            },
            destroy: function(err, cb) {
                if (closed) { cb(err); return; }
                closed = true;
                Promise.resolve(writer.abort(err || undefined)).then(function() { cb(err); }, function() { cb(err); });
            }
        }));
    }

    Readable.toWeb = toWebReadable;
    Readable.fromWeb = fromWebReadable;
    Writable.toWeb = toWebWritable;
    Writable.fromWeb = fromWebWritable;
    Duplex.toWeb = function(duplex) { return { readable: toWebReadable(duplex), writable: toWebWritable(duplex) }; };
    Duplex.fromWeb = function(pair, options) {
        return join(fromWebReadable(pair.readable, options), fromWebWritable(pair.writable, options));
    };

    // ── The modules ──────────────────────────────────────────────────────────

    var promises = { pipeline: pipelinePromise, finished: finishedPromise };
    var custom = Symbol.for('nodejs.util.promisify.custom');
    pipeline[custom] = pipelinePromise;
    finished[custom] = finishedPromise;

    Stream.finished = finished;
    Stream.pipeline = pipeline;
    Stream.compose = compose;
    Stream.addAbortSignal = addAbortSignal;
    Stream.promises = promises;
    Stream.destroy = function(stream, err) { destroyer(stream, err); return stream; };
    Stream.isReadable = function(s) { return isReadableWeb(s) ? s._state === 'readable' : canRead(s) && !!s.readable; };
    Stream.isWritable = function(s) { return canWrite(s) && !!s.writable; };
    Stream.isErrored = function(s) { return !!(s && (s.errored || s._state === 'errored')); };
    Stream.isDisturbed = function(s) { return !!(s && (s.readableDidRead || s.readableAborted || s._disturbed)); };
    Stream.isDestroyed = function(s) { return !!(s && s.destroyed); };
    Readable.isDisturbed = Stream.isDisturbed;
    M['stream/promises'] = promises;

    var web = {};
    ['ReadableStream', 'ReadableStreamDefaultReader', 'ReadableStreamBYOBReader', 'ReadableStreamDefaultController',
        'ReadableByteStreamController', 'WritableStream', 'WritableStreamDefaultWriter', 'WritableStreamDefaultController',
        'TransformStream', 'TransformStreamDefaultController', 'ByteLengthQueuingStrategy', 'CountQueuingStrategy',
        'TextEncoderStream', 'TextDecoderStream', 'CompressionStream', 'DecompressionStream'].forEach(function(name) {
        if (globalThis[name] !== undefined) web[name] = globalThis[name];
    });
    M['stream/web'] = web;

    async function* chunksOf(source) {
        if (!isReadableWeb(source)) {
            for await (var chunk of source) yield chunk;
            return;
        }
        var reader = source.getReader();
        for (;;) {
            var step = await reader.read();
            if (step.done) return;
            yield step.value;
        }
    }
    async function bufferOf(source) {
        var parts = [];
        for await (var chunk of chunksOf(source)) {
            parts.push(typeof chunk === 'string' ? Buffer.from(chunk) : chunk instanceof ArrayBuffer ? Buffer.from(chunk) : node.buffer(chunk));
        }
        return Buffer.concat(parts);
    }
    M['stream/consumers'] = {
        buffer: bufferOf,
        text: async function(source) { return (await bufferOf(source)).toString('utf8'); },
        json: async function(source) { return JSON.parse((await bufferOf(source)).toString('utf8')); },
        arrayBuffer: async function(source) {
            var b = await bufferOf(source);
            return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
        },
        blob: async function(source) { return new Blob([await bufferOf(source)]); }
    };
})();
