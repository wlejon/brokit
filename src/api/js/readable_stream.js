// The Streams Standard: ReadableStream, its default controller and reader,
// async iteration, ReadableStream.from, tee of a default stream. What reads
// and makes byte streams is in readable_byte_stream.js, piping in
// stream_pipe.js; both are reached through __brokit_web.streams.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { expose, needArgs, dictionary } = web.idl;
    const streams = web.streams;
    const {
        resolved, rejected, upon, transformed, handled, deferred, settled, noop, apply, Queue, SECRET, illegal,
        enqueueValueWithSize, dequeueValue, resetQueue, readStrategy, hwmOf, sizeOf, readMethods, promiseCall, writableOf,
    } = streams;

    // ---- the stream's record -----------------------------------------------------

    function initializeReadable() {
        return { state: 'readable', storedError: undefined, disturbed: false, reader: null, controller: null };
    }
    function createReadableStream(start, pull, cancel, hwm = 1, size = () => 1) {
        const stream = initializeReadable();
        setUpDefaultController(stream, newDefaultController(), start, pull, cancel, hwm, size);
        return new ReadableStream(SECRET, stream);
    }
    function readableStreamClose(stream) {
        stream.state = 'closed';
        const { reader } = stream;
        if (!reader) return;
        reader.closed.resolve(undefined);
        if (reader.kind === 'default') for (const request of reader.requests.takeAll()) request.close();
    }
    function readableStreamError(stream, error) {
        stream.state = 'errored';
        stream.storedError = error;
        const { reader } = stream;
        if (!reader) return;
        reader.closed.reject(error);
        handled(reader.closed.promise);
        errorRequests(reader, error);
    }
    function errorRequests(reader, error) {
        for (const request of reader.requests.takeAll()) request.error(error);
    }
    function readableStreamCancel(stream, reason) {
        stream.disturbed = true;
        if (stream.state === 'closed') return resolved(undefined);
        if (stream.state === 'errored') return rejected(stream.storedError);
        readableStreamClose(stream);
        const { reader } = stream;
        if (reader && reader.kind === 'byob') for (const request of reader.requests.takeAll()) request.close(undefined);
        return transformed(stream.controller.cancelSteps(reason), noop);
    }

    // ---- readers -------------------------------------------------------------------

    // A reader's record: `requests` are { chunk(value), close(), error(e) }.
    function acquireReader(stream, kind = 'default') {
        if (stream.reader) throw new TypeError('the ReadableStream is locked');
        const reader = { kind, stream, requests: new Queue(), closed: null };
        stream.reader = reader;
        reader.closed = stream.state === 'readable' ? deferred()
            : stream.state === 'closed' ? settled() : settled(stream.storedError, true);
        return reader;
    }
    function readerRelease(reader) {
        const { stream } = reader, error = new TypeError('the reader has released its lock');
        if (stream.state === 'readable') {
            reader.closed.reject(error);
            handled(reader.closed.promise);
        } else {
            reader.closed = settled(error, true);
        }
        stream.controller.releaseSteps();
        stream.reader = null;
        reader.stream = null;
        errorRequests(reader, error);
    }
    function readerRead(reader, request) {
        const { stream } = reader;
        stream.disturbed = true;
        if (stream.state === 'closed') request.close();
        else if (stream.state === 'errored') request.error(stream.storedError);
        else stream.controller.pullSteps(request);
    }
    const hasRequests = (stream) => stream.reader !== null && stream.reader.kind === 'default' && stream.reader.requests.length > 0;

    // ---- the default controller ------------------------------------------------------

    function newDefaultController() {
        const c = {
            cancelSteps(reason) {
                resetQueue(c);
                const promise = c.cancelAlgorithm(reason);
                clearAlgorithms(c);
                return promise;
            },
            pullSteps(request) {
                const { stream } = c;
                if (c.queue.length > 0) {
                    const chunk = dequeueValue(c);
                    if (c.closeRequested && c.queue.length === 0) {
                        clearAlgorithms(c);
                        readableStreamClose(stream);
                    } else {
                        pullIfNeeded(c);
                    }
                    request.chunk(chunk);
                } else {
                    stream.reader.requests.push(request);
                    pullIfNeeded(c);
                }
            },
            releaseSteps() {},
        };
        c.wrapper = new ReadableStreamDefaultController(SECRET, c);
        return c;
    }
    // What the default and the byte controller start with alike.
    function startController(stream, c, start, pull, cancel, hwm, pullNow, failed) {
        Object.assign(c, {
            stream, started: false, closeRequested: false, pullAgain: false, pulling: false, hwm,
            pullAlgorithm: pull, cancelAlgorithm: cancel,
        });
        stream.controller = c;
        resetQueue(c);
        upon(resolved(start()), () => {
            c.started = true;
            pullNow(c);
        }, (reason) => failed(c, reason));
    }
    function setUpDefaultController(stream, c, start, pull, cancel, hwm, size) {
        c.size = size;
        startController(stream, c, start, pull, cancel, hwm, pullIfNeeded, defaultError);
    }
    function clearAlgorithms(c) { c.pullAlgorithm = c.cancelAlgorithm = c.size = undefined; }
    function pull(c, again, failed) {
        if (c.pulling) { c.pullAgain = true; return; }
        c.pulling = true;
        upon(c.pullAlgorithm(), () => {
            c.pulling = false;
            if (c.pullAgain) {
                c.pullAgain = false;
                again(c);
            }
        }, (reason) => failed(c, reason));
    }
    function pullIfNeeded(c) { if (shouldPull(c)) pull(c, pullIfNeeded, defaultError); }
    function shouldPull(c) {
        return canCloseOrEnqueue(c) && c.started && (hasRequests(c.stream) || desiredSize(c) > 0);
    }
    const canCloseOrEnqueue = (c) => !c.closeRequested && c.stream.state === 'readable';
    function desiredSize(c) {
        const { state } = c.stream;
        return state === 'errored' ? null : state === 'closed' ? 0 : c.hwm - c.total;
    }
    function defaultClose(c) {
        if (!canCloseOrEnqueue(c)) return;
        c.closeRequested = true;
        if (c.queue.length === 0) {
            clearAlgorithms(c);
            readableStreamClose(c.stream);
        }
    }
    function defaultEnqueue(c, chunk) {
        if (!canCloseOrEnqueue(c)) return;
        if (hasRequests(c.stream)) {
            c.stream.reader.requests.shift().chunk(chunk);
        } else {
            try {
                enqueueValueWithSize(c, chunk, c.size(chunk));
            } catch (e) {
                defaultError(c, e);
                throw e;
            }
        }
        pullIfNeeded(c);
    }
    function defaultError(c, error) {
        if (c.stream.state !== 'readable') return;
        resetQueue(c);
        clearAlgorithms(c);
        readableStreamError(c.stream, error);
    }

    // ---- tee -----------------------------------------------------------------------------

    function defaultTee(stream, clone) {
        const reader = acquireReader(stream);
        let reading = false, again = false, reason1, reason2, canceled1 = false, canceled2 = false;
        let branch1 = null, branch2 = null;
        const canceled = deferred();
        const pullBoth = () => {
            if (reading) { again = true; return resolved(undefined); }
            reading = true;
            readerRead(reader, {
                chunk(value) {
                    upon(resolved(undefined), () => {
                        again = false;
                        let second = value;
                        if (!canceled2 && clone) {
                            try {
                                second = globalThis.structuredClone(value);
                            } catch (e) {
                                defaultError(branch1, e);
                                defaultError(branch2, e);
                                canceled.resolve(readableStreamCancel(stream, e));
                                return;
                            }
                        }
                        if (!canceled1) defaultEnqueue(branch1, value);
                        if (!canceled2) defaultEnqueue(branch2, second);
                        reading = false;
                        if (again) pullBoth();
                    });
                },
                close() {
                    reading = false;
                    if (!canceled1) defaultClose(branch1);
                    if (!canceled2) defaultClose(branch2);
                    if (!canceled1 || !canceled2) canceled.resolve(undefined);
                },
                error() { reading = false; },
            });
            return resolved(undefined);
        };
        const cancel1 = (reason) => {
            canceled1 = true;
            reason1 = reason;
            if (canceled2) canceled.resolve(readableStreamCancel(stream, [reason1, reason2]));
            return canceled.promise;
        };
        const cancel2 = (reason) => {
            canceled2 = true;
            reason2 = reason;
            if (canceled1) canceled.resolve(readableStreamCancel(stream, [reason1, reason2]));
            return canceled.promise;
        };
        const out1 = createReadableStream(noop, pullBoth, cancel1), out2 = createReadableStream(noop, pullBoth, cancel2);
        branch1 = readableOf(out1).controller;
        branch2 = readableOf(out2).controller;
        upon(reader.closed.promise, noop, (error) => {
            defaultError(branch1, error);
            defaultError(branch2, error);
            if (!canceled1 || !canceled2) canceled.resolve(undefined);
        });
        return [out1, out2];
    }
    // As `tee`; with `clone` the second branch gets structured clones, as the
    // two bodies of a cloned Response do.
    const tee = (stream, clone = false) => (stream.controller.bytes ? streams.byteTee(stream) : defaultTee(stream, clone));

    // ---- ReadableStream.from -----------------------------------------------------------------

    const isObject = (value) => (typeof value === 'object' && value !== null) || typeof value === 'function';
    function methodOf(object, key) {
        const method = object[key];
        if (method === undefined || method === null) return undefined;
        if (typeof method !== 'function') throw new TypeError(`${String(key)} is not a function`);
        return method;
    }
    // { next(), cancel(reason) } of an async iterable, or of an iterable whose
    // values are awaited.
    function iteratorOf(iterable) {
        if (iterable === null || iterable === undefined) throw new TypeError('ReadableStream.from: not iterable');
        const async = methodOf(iterable, Symbol.asyncIterator);
        const sync = async ? undefined : methodOf(iterable, Symbol.iterator);
        if (!async && !sync) throw new TypeError('ReadableStream.from: not iterable');
        const iterator = apply(async || sync, iterable, []);
        if (!isObject(iterator)) throw new TypeError('ReadableStream.from: the iterator is not an object');
        const nextMethod = iterator.next;
        const result = (value, what) => {
            if (!isObject(value)) throw new TypeError(`ReadableStream.from: ${what} gave ${String(value)}, not an object`);
            return value;
        };
        // One step of a sync iterator, its value awaited.
        const waited = (step, what, closeOnFailure) => {
            const done = !!result(step, what).done;
            return transformed(resolved(step.value), (value) => ({ value, done }), (reason) => {
                if (closeOnFailure && !done) {
                    try {
                        const giveUp = methodOf(iterator, 'return');
                        if (giveUp) apply(giveUp, iterator, []);
                    } catch {}
                }
                throw reason;
            });
        };
        const promised = (run) => { try { return run(); } catch (e) { return rejected(e); } };
        return {
            next() {
                return promised(() => {
                    const step = apply(nextMethod, iterator, []);
                    return transformed(async ? resolved(step) : waited(step, 'next()', true), (value) => result(value, 'next()'));
                });
            },
            cancel(reason) {
                return promised(() => {
                    const method = methodOf(iterator, 'return');
                    if (!method) return resolved(undefined);
                    const step = apply(method, iterator, [reason]);
                    return transformed(async ? resolved(step) : waited(step, 'return()', false), (value) => { result(value, 'return()'); });
                });
            },
        };
    }
    function fromIterable(iterable) {
        const iterator = iteratorOf(iterable);
        const out = createReadableStream(noop, () => transformed(iterator.next(), (step) => {
            const { controller } = readableOf(out);
            if (step.done) defaultClose(controller);
            else defaultEnqueue(controller, step.value);
        }), (reason) => iterator.cancel(reason), 0);
        return out;
    }

    // ---- the classes ---------------------------------------------------------------------------

    let readableOf;     // a ReadableStream's record; undefined for anything else

    class ReadableStream {
        #stream;
        static { readableOf = (value) => (typeof value === 'object' && value !== null && #stream in value ? value.#stream : undefined); }

        constructor(underlyingSource = undefined, strategy = undefined) {
            if (underlyingSource === SECRET) { this.#stream = strategy; return; }
            if (underlyingSource !== undefined && !isObject(underlyingSource)) {
                throw new TypeError('ReadableStream: the underlying source is not an object');
            }
            const options = readStrategy(strategy, 'ReadableStream');
            const source = underlyingSource || {};
            let { autoAllocateChunkSize } = source;
            if (autoAllocateChunkSize !== undefined) {
                autoAllocateChunkSize = Math.trunc(Number(autoAllocateChunkSize));
                if (!(autoAllocateChunkSize >= 0 && autoAllocateChunkSize <= Number.MAX_SAFE_INTEGER)) {
                    throw new TypeError('ReadableStream: autoAllocateChunkSize is no size');
                }
            }
            const { cancel, pull, start } = readMethods(source, ['cancel', 'pull', 'start'], 'ReadableStream');
            const type = source.type === undefined ? undefined : `${source.type}`;
            if (type !== undefined && type !== 'bytes') throw new TypeError(`ReadableStream: the type '${type}' is not 'bytes'`);

            const stream = this.#stream = initializeReadable();
            let controller, setUp;
            if (type === 'bytes') {
                if (options.size) throw new RangeError('ReadableStream: a byte stream takes no size function');
                const hwm = hwmOf(options, 0);
                if (autoAllocateChunkSize === 0) throw new TypeError('ReadableStream: autoAllocateChunkSize is 0');
                controller = streams.newByteController();
                setUp = (...algorithms) => streams.setUpByteController(stream, controller, ...algorithms, hwm, autoAllocateChunkSize);
            } else {
                const size = sizeOf(options), hwm = hwmOf(options, 1);
                controller = newDefaultController();
                setUp = (...algorithms) => setUpDefaultController(stream, controller, ...algorithms, hwm, size);
            }
            setUp(start ? () => apply(start, underlyingSource, [controller.wrapper]) : noop,
                pull ? () => promiseCall(pull, underlyingSource, [controller.wrapper]) : () => resolved(undefined),
                cancel ? (reason) => promiseCall(cancel, underlyingSource, [reason]) : () => resolved(undefined));
        }
        static from(asyncIterable) {
            needArgs(arguments, 1, 'ReadableStream.from');
            return fromIterable(asyncIterable);
        }
        get locked() { return this.#stream.reader !== null; }
        cancel(reason = undefined) {
            if (!readableOf(this)) return rejected(new TypeError('ReadableStream.cancel: not a ReadableStream'));
            if (this.#stream.reader) return rejected(new TypeError('ReadableStream.cancel: the stream is locked'));
            return readableStreamCancel(this.#stream, reason);
        }
        getReader(options = undefined) {
            this.#stream;
            const mode = dictionary(options, 'ReadableStream.getReader').mode;
            if (mode === undefined) return new ReadableStreamDefaultReader(this);
            if (`${mode}` !== 'byob') throw new TypeError(`ReadableStream.getReader: the mode '${mode}' is not 'byob'`);
            return streams.newByobReader(this);
        }
        pipeThrough(transform, options = undefined) {
            this.#stream;
            needArgs(arguments, 1, 'ReadableStream.pipeThrough');
            if (!isObject(transform)) throw new TypeError('ReadableStream.pipeThrough: the transform is not an object');
            const { readable } = transform;
            if (!readableOf(readable)) throw new TypeError('ReadableStream.pipeThrough: readable is not a ReadableStream');
            const to = writableOf(transform.writable);
            if (!to) throw new TypeError('ReadableStream.pipeThrough: writable is not a WritableStream');
            const how = streams.readPipeOptions(options, 'ReadableStream.pipeThrough');
            if (this.#stream.reader) throw new TypeError('ReadableStream.pipeThrough: the stream is locked');
            if (to.writer) throw new TypeError('ReadableStream.pipeThrough: writable is locked');
            handled(streams.pipeTo(this.#stream, to, how));
            return readable;
        }
        pipeTo(destination, options = undefined) {
            if (!readableOf(this)) return rejected(new TypeError('ReadableStream.pipeTo: not a ReadableStream'));
            const to = writableOf(destination);
            if (!to) return rejected(new TypeError('ReadableStream.pipeTo: the destination is not a WritableStream'));
            let how;
            try {
                how = streams.readPipeOptions(options, 'ReadableStream.pipeTo');
            } catch (e) {
                return rejected(e);
            }
            if (this.#stream.reader) return rejected(new TypeError('ReadableStream.pipeTo: the stream is locked'));
            if (to.writer) return rejected(new TypeError('ReadableStream.pipeTo: the destination is locked'));
            return streams.pipeTo(this.#stream, to, how);
        }
        tee() { return tee(this.#stream); }
        values(options = undefined) {
            this.#stream;
            const preventCancel = !!dictionary(options, 'ReadableStream.values').preventCancel;
            const iterator = Object.create(AsyncIterator);
            iterations.set(iterator, { reader: acquireReader(this.#stream), preventCancel, ongoing: null, finished: false });
            return iterator;
        }
    }

    // What both readers have. `#refuse` answers a promise for a reader that is
    // none, or (with `open`) has let its stream go.
    class ReadableStreamDefaultReader {
        #reader;
        constructor(stream) {
            needArgs(arguments, 1, 'ReadableStreamDefaultReader');
            const record = readableOf(stream);
            if (!record) throw new TypeError('ReadableStreamDefaultReader: the stream is not a ReadableStream');
            this.#reader = acquireReader(record);
        }
        static #refuse(value, member, open) {
            if (typeof value !== 'object' || value === null || !(#reader in value)) {
                return rejected(new TypeError(`ReadableStreamDefaultReader.${member}: not a default reader`));
            }
            if (open && !value.#reader.stream) {
                return rejected(new TypeError(`ReadableStreamDefaultReader.${member}: the reader has released its lock`));
            }
            return null;
        }
        get closed() { return ReadableStreamDefaultReader.#refuse(this, 'closed', false) || this.#reader.closed.promise; }
        cancel(reason = undefined) {
            return ReadableStreamDefaultReader.#refuse(this, 'cancel', true) || readableStreamCancel(this.#reader.stream, reason);
        }
        read() {
            const refused = ReadableStreamDefaultReader.#refuse(this, 'read', true);
            if (refused) return refused;
            const result = deferred();
            readerRead(this.#reader, {
                chunk(value) { result.resolve({ value, done: false }); },
                close() { result.resolve({ value: undefined, done: true }); },
                error(e) { result.reject(e); },
            });
            return result.promise;
        }
        releaseLock() { if (this.#reader.stream) readerRelease(this.#reader); }
    }

    class ReadableStreamDefaultController {
        #controller;
        constructor(secret, controller) {
            if (secret !== SECRET) throw illegal();
            this.#controller = controller;
        }
        get desiredSize() { return desiredSize(this.#controller); }
        close() {
            if (!canCloseOrEnqueue(this.#controller)) {
                throw new TypeError('ReadableStreamDefaultController.close: the stream is closing, closed or errored');
            }
            defaultClose(this.#controller);
        }
        enqueue(chunk = undefined) {
            if (!canCloseOrEnqueue(this.#controller)) {
                throw new TypeError('ReadableStreamDefaultController.enqueue: the stream is closing, closed or errored');
            }
            defaultEnqueue(this.#controller, chunk);
        }
        error(e = undefined) { defaultError(this.#controller, e); }
    }

    // ---- async iteration -------------------------------------------------------------------------

    const iterations = new WeakMap();
    const END = Symbol('end');
    const notIterator = (member) => rejected(new TypeError(`ReadableStream AsyncIterator.${member}: not such an iterator`));

    function nextOf(it) {
        if (it.finished) return resolved({ value: undefined, done: true });
        const { reader } = it, result = deferred();
        readerRead(reader, {
            chunk(value) { result.resolve({ value, done: false }); },
            close() {
                readerRelease(reader);
                result.resolve(END);
            },
            error(e) {
                readerRelease(reader);
                result.reject(e);
            },
        });
        return transformed(result.promise, (step) => {
            it.ongoing = null;
            if (step !== END) return step;
            it.finished = true;
            return { value: undefined, done: true };
        }, (reason) => {
            it.ongoing = null;
            it.finished = true;
            throw reason;
        });
    }
    function returnOf(it, value) {
        const done = { value, done: true };
        if (it.finished) return resolved(done);
        it.finished = true;
        const { reader } = it;
        if (it.preventCancel) {
            readerRelease(reader);
            return resolved(done);
        }
        const canceled = readableStreamCancel(reader.stream, value);
        readerRelease(reader);
        return transformed(canceled, () => done);
    }
    const AsyncIterator = Object.create(Object.getPrototypeOf(Object.getPrototypeOf(async function*() {}.prototype)), {
        [Symbol.toStringTag]: { value: 'ReadableStream AsyncIterator', configurable: true },
    });
    Object.assign(AsyncIterator, {
        next() {
            const it = iterations.get(this);
            if (!it) return notIterator('next');
            const run = () => nextOf(it);
            it.ongoing = it.ongoing ? transformed(it.ongoing, run, run) : run();
            return it.ongoing;
        },
        return(value = undefined) {
            const it = iterations.get(this);
            if (!it) return notIterator('return');
            const run = () => returnOf(it, value);
            return it.ongoing ? transformed(it.ongoing, run, run) : run();
        },
    });
    Object.defineProperty(AsyncIterator.return, 'length', { value: 1, configurable: true });

    for (const Class of [ReadableStream, ReadableStreamDefaultReader, ReadableStreamDefaultController]) expose(Class);
    Object.defineProperty(ReadableStream.prototype, Symbol.asyncIterator,
        { value: ReadableStream.prototype.values, writable: true, configurable: true });

    Object.assign(streams, {
        readableOf, createReadableStream, wrapReadable: (stream) => new ReadableStream(SECRET, stream), initializeReadable,
        readableStreamClose, readableStreamError, readableStreamCancel, acquireReader, readerRelease, readerRead, hasRequests, startController, pull, shouldPull, canCloseOrEnqueue, desiredSize,
        clearAlgorithms, defaultClose, defaultEnqueue, defaultError, tee,
        // Whether a stream has been read from or canceled.
        isDisturbed: (stream) => { const s = readableOf(stream); return !!s && s.disturbed; },
    });
})();
