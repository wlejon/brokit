// The Streams Standard: what its classes share, the queuing strategies and
// WritableStream. The functions keep the standard's names, and its order of
// steps; each class is a brand around a plain record, which they work on.
// __brokit_web.streams holds what the other stream files use.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { expose, needArgs, dictionary } = web.idl;

    // ---- promises ------------------------------------------------------------

    // (Taken now: a page that patches Promise does not see the streams' own.)
    const P = Promise, then = Promise.prototype.then, apply = Reflect.apply;
    const noop = () => {};
    const resolved = (value) => new P((resolve) => resolve(value));
    const rejected = (reason) => P.reject.call(P, reason);
    const upon = (promise, fulfilled, failed) => { apply(then, promise, [fulfilled, failed]); };
    const transformed = (promise, fulfilled, failed) => apply(then, promise, [fulfilled, failed]);
    const handled = (promise) => { apply(then, promise, [undefined, noop]); return promise; };

    function deferred() {
        const d = { pending: true };
        d.promise = new P((resolve, reject) => {
            d.resolve = (value) => { d.pending = false; resolve(value); };
            d.reject = (reason) => { d.pending = false; reject(reason); };
        });
        return d;
    }
    function settled(reason, failed) {
        const d = deferred();
        if (failed) { d.reject(reason); handled(d.promise); } else d.resolve(undefined);
        return d;
    }

    // ---- queues --------------------------------------------------------------

    class Queue {
        #items = [];
        #head = 0;
        get length() { return this.#items.length - this.#head; }
        push(item) { this.#items.push(item); }
        peek() { return this.#items[this.#head]; }
        shift() {
            const item = this.#items[this.#head];
            this.#items[this.#head++] = undefined;
            if (this.#head > 64 && this.#head * 2 > this.#items.length) {
                this.#items = this.#items.slice(this.#head);
                this.#head = 0;
            }
            return item;
        }
        takeAll() {
            const all = this.#items.slice(this.#head);
            this.#items = [];
            this.#head = 0;
            return all;
        }
        *[Symbol.iterator]() { for (let i = this.#head; i < this.#items.length; ++i) yield this.#items[i]; }
    }

    // Queues with sizes: `c` has { queue, total }.
    function enqueueValueWithSize(c, value, size) {
        size = Number(size);
        if (!(size >= 0) || size === Infinity) throw new RangeError(`a chunk's size is ${size}, not a finite number from 0 on`);
        c.queue.push({ value, size });
        c.total += size;
    }
    function dequeueValue(c) {
        const { value, size } = c.queue.shift();
        c.total = Math.max(0, c.total - size);
        return value;
    }
    function resetQueue(c) { c.queue = new Queue(); c.total = 0; }

    // ---- arguments -----------------------------------------------------------

    function readStrategy(strategy, what) {
        strategy = dictionary(strategy, what);
        const { highWaterMark, size } = strategy;
        const out = { hwm: highWaterMark === undefined ? undefined : Number(highWaterMark), size: undefined };
        if (size !== undefined) {
            if (typeof size !== 'function') throw new TypeError(`${what}: size is not a function`);
            out.size = size;
        }
        return out;
    }
    function hwmOf(strategy, fallback) {
        if (strategy.hwm === undefined) return fallback;
        if (!(strategy.hwm >= 0)) throw new RangeError(`highWaterMark is ${strategy.hwm}, not a number from 0 on`);
        return strategy.hwm;
    }
    const sizeOf = (strategy) => {
        const size = strategy.size;
        return size === undefined ? () => 1 : (chunk) => Number(apply(size, undefined, [chunk]));
    };

    // The methods of an underlying source, sink or transformer, read once.
    function readMethods(object, names, what) {
        const out = {};
        for (const name of names) {
            const method = object[name];
            if (method === undefined) continue;
            if (typeof method !== 'function') throw new TypeError(`${what}: ${name} is not a function`);
            out[name] = method;
        }
        return out;
    }
    // One of them, called for a promise.
    function promiseCall(method, object, args) {
        try {
            return resolved(apply(method, object, args));
        } catch (e) {
            return rejected(e);
        }
    }

    const SECRET = Symbol('streams');   // what the classes' constructors take a record with
    const illegal = () => new TypeError('Illegal constructor');

    // ---- WritableStream's records ----------------------------------------------

    function createWritableStream(startAlgorithm, writeAlgorithm, closeAlgorithm, abortAlgorithm, hwm = 1, size = () => 1) {
        const stream = initializeWritable();
        const controller = newWritableController();
        setUpWritableController(stream, controller, startAlgorithm, writeAlgorithm, closeAlgorithm, abortAlgorithm, hwm, size);
        return new WritableStream(SECRET, stream);
    }
    function initializeWritable() {
        return {
            state: 'writable', storedError: undefined, writer: null, controller: null, writeRequests: new Queue(),
            inFlightWrite: null, closeRequest: null, inFlightClose: null, pendingAbort: null, backpressure: false,
        };
    }
    function newWritableController() {
        const controller = {};
        controller.wrapper = new WritableStreamDefaultController(SECRET, controller);
        return controller;
    }

    function acquireWriter(stream) {
        const writer = { stream: null, ready: null, closed: null };
        setUpWriter(writer, stream);
        return writer;
    }
    function setUpWriter(writer, stream) {
        if (stream.writer) throw new TypeError('the WritableStream is locked');
        writer.stream = stream;
        stream.writer = writer;
        if (stream.state === 'writable') {
            writer.ready = !closeQueuedOrInFlight(stream) && stream.backpressure ? deferred() : settled();
            writer.closed = deferred();
        } else if (stream.state === 'erroring') {
            writer.ready = settled(stream.storedError, true);
            writer.closed = deferred();
        } else if (stream.state === 'closed') {
            writer.ready = settled();
            writer.closed = settled();
        } else {
            writer.ready = settled(stream.storedError, true);
            writer.closed = settled(stream.storedError, true);
        }
    }

    function writableStreamAbort(stream, reason) {
        if (stream.state === 'closed' || stream.state === 'errored') return resolved(undefined);
        stream.controller.abortController.abort(reason);
        const state = stream.state;
        if (state === 'closed' || state === 'errored') return resolved(undefined);
        if (stream.pendingAbort) return stream.pendingAbort.promise;
        const wasErroring = state === 'erroring';
        if (wasErroring) reason = undefined;
        const abort = deferred();
        abort.reason = reason;
        abort.wasErroring = wasErroring;
        stream.pendingAbort = abort;
        if (!wasErroring) startErroring(stream, reason);
        return abort.promise;
    }
    function writableStreamClose(stream) {
        if (stream.state === 'closed' || stream.state === 'errored') {
            return rejected(new TypeError(`the WritableStream is ${stream.state}, and cannot be closed`));
        }
        // (The queue may take it before this returns.)
        const request = stream.closeRequest = deferred();
        const { writer, controller } = stream;
        if (writer && stream.backpressure && stream.state === 'writable') writer.ready.resolve(undefined);
        enqueueValueWithSize(controller, CLOSE, 0);
        advanceQueue(controller);
        return request.promise;
    }
    const CLOSE = Symbol('close');

    function closeQueuedOrInFlight(stream) { return stream.closeRequest !== null || stream.inFlightClose !== null; }
    function dealWithRejection(stream, error) {
        if (stream.state === 'writable') startErroring(stream, error);
        else finishErroring(stream);
    }
    function startErroring(stream, reason) {
        const { controller, writer } = stream;
        stream.state = 'erroring';
        stream.storedError = reason;
        if (writer) ensureReadyRejected(writer, reason);
        if (!stream.inFlightWrite && !stream.inFlightClose && controller.started) finishErroring(stream);
    }
    function finishErroring(stream) {
        stream.state = 'errored';
        resetQueue(stream.controller);
        const error = stream.storedError;
        for (const request of stream.writeRequests.takeAll()) request.reject(error);
        const abort = stream.pendingAbort;
        if (!abort) return rejectCloseAndClosed(stream);
        stream.pendingAbort = null;
        if (abort.wasErroring) {
            abort.reject(error);
            return rejectCloseAndClosed(stream);
        }
        const { controller } = stream, promise = controller.abortAlgorithm(abort.reason);
        clearWritableAlgorithms(controller);
        upon(promise, () => {
            abort.resolve(undefined);
            rejectCloseAndClosed(stream);
        }, (reason) => {
            abort.reject(reason);
            rejectCloseAndClosed(stream);
        });
    }
    function rejectCloseAndClosed(stream) {
        if (stream.closeRequest) {
            stream.closeRequest.reject(stream.storedError);
            stream.closeRequest = null;
        }
        if (stream.writer) {
            stream.writer.closed.reject(stream.storedError);
            handled(stream.writer.closed.promise);
        }
    }
    function finishInFlightWrite(stream) {
        stream.inFlightWrite.resolve(undefined);
        stream.inFlightWrite = null;
    }
    function finishInFlightWriteWithError(stream, error) {
        stream.inFlightWrite.reject(error);
        stream.inFlightWrite = null;
        dealWithRejection(stream, error);
    }
    function finishInFlightClose(stream) {
        stream.inFlightClose.resolve(undefined);
        stream.inFlightClose = null;
        if (stream.state === 'erroring') {
            stream.storedError = undefined;
            if (stream.pendingAbort) {
                stream.pendingAbort.resolve(undefined);
                stream.pendingAbort = null;
            }
        }
        stream.state = 'closed';
        if (stream.writer) stream.writer.closed.resolve(undefined);
    }
    function finishInFlightCloseWithError(stream, error) {
        stream.inFlightClose.reject(error);
        stream.inFlightClose = null;
        if (stream.pendingAbort) {
            stream.pendingAbort.reject(error);
            stream.pendingAbort = null;
        }
        dealWithRejection(stream, error);
    }
    function updateBackpressure(stream, backpressure) {
        const { writer } = stream;
        if (writer && backpressure !== stream.backpressure) {
            if (backpressure) writer.ready = deferred();
            else writer.ready.resolve(undefined);
        }
        stream.backpressure = backpressure;
    }

    // ---- writers -----------------------------------------------------------------

    function writerCloseWithErrorPropagation(writer) {
        const { stream } = writer;
        if (closeQueuedOrInFlight(stream) || stream.state === 'closed') return resolved(undefined);
        if (stream.state === 'errored') return rejected(stream.storedError);
        return writableStreamClose(stream);
    }
    function ensureReadyRejected(writer, error) {
        if (writer.ready.pending) {
            writer.ready.reject(error);
            handled(writer.ready.promise);
        } else {
            writer.ready = settled(error, true);
        }
    }
    function writerDesiredSize(writer) {
        const { state, controller } = writer.stream;
        if (state === 'errored' || state === 'erroring') return null;
        return state === 'closed' ? 0 : controller.hwm - controller.total;
    }
    function writerRelease(writer) {
        const { stream } = writer, error = new TypeError('the writer has released its lock');
        ensureReadyRejected(writer, error);
        if (writer.closed.pending) {
            writer.closed.reject(error);
            handled(writer.closed.promise);
        } else {
            writer.closed = settled(error, true);
        }
        stream.writer = null;
        writer.stream = null;
    }
    function writerWrite(writer, chunk) {
        const { stream } = writer, { controller } = stream;
        const size = chunkSize(controller, chunk);
        if (stream !== writer.stream) return rejected(new TypeError('the writer has released its lock'));
        if (stream.state === 'errored') return rejected(stream.storedError);
        if (closeQueuedOrInFlight(stream) || stream.state === 'closed') {
            return rejected(new TypeError('the WritableStream is closing or closed, and cannot be written to'));
        }
        if (stream.state === 'erroring') return rejected(stream.storedError);
        const request = deferred();
        stream.writeRequests.push(request);
        controllerWrite(controller, chunk, size);
        return request.promise;
    }

    // ---- the controller ------------------------------------------------------------

    function setUpWritableController(stream, controller, start, write, close, abort, hwm, size) {
        Object.assign(controller, {
            stream, started: false, hwm, size, writeAlgorithm: write, closeAlgorithm: close, abortAlgorithm: abort,
            abortController: new globalThis.AbortController(),
        });
        stream.controller = controller;
        resetQueue(controller);
        updateBackpressure(stream, controller.hwm - controller.total <= 0);
        upon(resolved(start()), () => {
            controller.started = true;
            advanceQueue(controller);
        }, (reason) => {
            controller.started = true;
            dealWithRejection(stream, reason);
        });
    }
    function clearWritableAlgorithms(controller) {
        controller.writeAlgorithm = controller.closeAlgorithm = controller.abortAlgorithm = controller.size = undefined;
    }
    function chunkSize(controller, chunk) {
        if (!controller.size) return 1;   // (erroring)
        try {
            return controller.size(chunk);
        } catch (e) {
            controllerErrorIfNeeded(controller, e);
            return 1;
        }
    }
    function controllerErrorIfNeeded(controller, error) {
        if (controller.stream.state === 'writable') controllerError(controller, error);
    }
    function controllerError(controller, error) {
        clearWritableAlgorithms(controller);
        startErroring(controller.stream, error);
    }
    function controllerWrite(controller, chunk, size) {
        try {
            enqueueValueWithSize(controller, chunk, size);
        } catch (e) {
            controllerErrorIfNeeded(controller, e);
            return;
        }
        const { stream } = controller;
        if (!closeQueuedOrInFlight(stream) && stream.state === 'writable') {
            updateBackpressure(stream, controller.hwm - controller.total <= 0);
        }
        advanceQueue(controller);
    }
    function advanceQueue(controller) {
        const { stream } = controller;
        if (!controller.started || stream.inFlightWrite) return;
        if (stream.state === 'erroring') { finishErroring(stream); return; }
        if (controller.queue.length === 0) return;
        const { value } = controller.queue.peek();
        if (value === CLOSE) processClose(controller);
        else processWrite(controller, value);
    }
    function processClose(controller) {
        const { stream } = controller;
        stream.inFlightClose = stream.closeRequest;
        stream.closeRequest = null;
        dequeueValue(controller);
        const promise = controller.closeAlgorithm();
        clearWritableAlgorithms(controller);
        upon(promise, () => finishInFlightClose(stream), (reason) => finishInFlightCloseWithError(stream, reason));
    }
    function processWrite(controller, chunk) {
        const { stream } = controller;
        stream.inFlightWrite = stream.writeRequests.shift();
        upon(controller.writeAlgorithm(chunk), () => {
            finishInFlightWrite(stream);
            const { state } = stream;
            dequeueValue(controller);
            if (!closeQueuedOrInFlight(stream) && state === 'writable') {
                updateBackpressure(stream, controller.hwm - controller.total <= 0);
            }
            advanceQueue(controller);
        }, (reason) => {
            if (stream.state === 'writable') clearWritableAlgorithms(controller);
            finishInFlightWriteWithError(stream, reason);
        });
    }

    // ---- the classes -----------------------------------------------------------------

    let writableOf;     // a WritableStream's record; undefined for anything else

    class WritableStream {
        #stream;
        static { writableOf = (value) => (typeof value === 'object' && value !== null && #stream in value ? value.#stream : undefined); }

        constructor(underlyingSink = undefined, strategy = undefined) {
            if (underlyingSink === SECRET) { this.#stream = strategy; return; }
            if (underlyingSink === undefined) underlyingSink = null;
            else if (underlyingSink === null || (typeof underlyingSink !== 'object' && typeof underlyingSink !== 'function')) {
                throw new TypeError('WritableStream: the underlying sink is not an object');
            }
            const options = readStrategy(strategy, 'WritableStream');
            const sink = underlyingSink || {};
            const { abort, close, start } = readMethods(sink, ['abort', 'close', 'start'], 'WritableStream');
            if (sink.type !== undefined) throw new RangeError('WritableStream: the underlying sink has a type');
            const { write } = readMethods(sink, ['write'], 'WritableStream');
            const size = sizeOf(options), hwm = hwmOf(options, 1);
            const stream = this.#stream = initializeWritable(), controller = newWritableController();
            setUpWritableController(stream, controller,
                start ? () => apply(start, underlyingSink, [controller.wrapper]) : noop,
                write ? (chunk) => promiseCall(write, underlyingSink, [chunk, controller.wrapper]) : () => resolved(undefined),
                close ? () => promiseCall(close, underlyingSink, []) : () => resolved(undefined),
                abort ? (reason) => promiseCall(abort, underlyingSink, [reason]) : () => resolved(undefined),
                hwm, size);
        }
        get locked() { return this.#stream.writer !== null; }
        abort(reason = undefined) {
            if (!writableOf(this)) return rejected(new TypeError('WritableStream.abort: not a WritableStream'));
            if (this.#stream.writer) return rejected(new TypeError('WritableStream.abort: the stream is locked'));
            return writableStreamAbort(this.#stream, reason);
        }
        close() {
            if (!writableOf(this)) return rejected(new TypeError('WritableStream.close: not a WritableStream'));
            if (this.#stream.writer) return rejected(new TypeError('WritableStream.close: the stream is locked'));
            if (closeQueuedOrInFlight(this.#stream)) return rejected(new TypeError('WritableStream.close: the stream is closing'));
            return writableStreamClose(this.#stream);
        }
        getWriter() { return this.#stream, new WritableStreamDefaultWriter(this); }
    }

    class WritableStreamDefaultWriter {
        #writer;
        constructor(stream) {
            needArgs(arguments, 1, 'WritableStreamDefaultWriter');
            const record = writableOf(stream);
            if (!record) throw new TypeError('WritableStreamDefaultWriter: the stream is not a WritableStream');
            this.#writer = acquireWriter(record);
        }
        static #refuse(value, member, open) {
            if (typeof value !== 'object' || value === null || !(#writer in value)) {
                return rejected(new TypeError(`WritableStreamDefaultWriter.${member}: not a writer`));
            }
            if (open && !value.#writer.stream) {
                return rejected(new TypeError(`WritableStreamDefaultWriter.${member}: the writer has released its lock`));
            }
            return null;
        }
        get closed() { return WritableStreamDefaultWriter.#refuse(this, 'closed', false) || this.#writer.closed.promise; }
        get ready() { return WritableStreamDefaultWriter.#refuse(this, 'ready', false) || this.#writer.ready.promise; }
        get desiredSize() {
            if (!this.#writer.stream) throw new TypeError('WritableStreamDefaultWriter.desiredSize: the writer has released its lock');
            return writerDesiredSize(this.#writer);
        }
        abort(reason = undefined) {
            return WritableStreamDefaultWriter.#refuse(this, 'abort', true) || writableStreamAbort(this.#writer.stream, reason);
        }
        close() {
            const refused = WritableStreamDefaultWriter.#refuse(this, 'close', true);
            if (refused) return refused;
            const { stream } = this.#writer;
            if (closeQueuedOrInFlight(stream)) {
                return rejected(new TypeError('WritableStreamDefaultWriter.close: the stream is closing'));
            }
            return writableStreamClose(stream);
        }
        releaseLock() { if (this.#writer.stream) writerRelease(this.#writer); }
        write(chunk = undefined) {
            return WritableStreamDefaultWriter.#refuse(this, 'write', true) || writerWrite(this.#writer, chunk);
        }
    }

    class WritableStreamDefaultController {
        #controller;
        constructor(secret, controller) {
            if (secret !== SECRET) throw illegal();
            this.#controller = controller;
        }
        get signal() { return this.#controller.abortController.signal; }
        error(e = undefined) {
            if (this.#controller.stream.state === 'writable') controllerError(this.#controller, e);
        }
    }

    // ---- queuing strategies ------------------------------------------------------------

    function strategyInit(init, what) {
        needArgs({ length: init === undefined ? 0 : 1 }, 1, what);
        const { highWaterMark } = dictionary(init, what);
        if (highWaterMark === undefined) throw new TypeError(`${what}: highWaterMark is needed`);
        return Number(highWaterMark);
    }
    // (One function each, the same for every instance.)
    const byteSize = { size(chunk) { return chunk.byteLength; } }.size;
    const countSize = { size() { return 1; } }.size;

    class ByteLengthQueuingStrategy {
        #hwm;
        constructor(init) { this.#hwm = strategyInit(init, 'ByteLengthQueuingStrategy'); }
        get highWaterMark() { return this.#hwm; }
        get size() { return this.#hwm, byteSize; }
    }
    class CountQueuingStrategy {
        #hwm;
        constructor(init) { this.#hwm = strategyInit(init, 'CountQueuingStrategy'); }
        get highWaterMark() { return this.#hwm; }
        get size() { return this.#hwm, countSize; }
    }

    for (const Class of [WritableStream, WritableStreamDefaultWriter, WritableStreamDefaultController,
        ByteLengthQueuingStrategy, CountQueuingStrategy]) expose(Class);

    web.streams = {
        resolved, rejected, upon, transformed, handled, deferred, settled, noop, apply,
        Queue, enqueueValueWithSize, dequeueValue, resetQueue,
        readStrategy, hwmOf, sizeOf, readMethods, promiseCall, SECRET, illegal,
        writableOf, createWritableStream, acquireWriter, writerRelease, writerWrite, writerDesiredSize,
        writerCloseWithErrorPropagation, writableStreamAbort, closeQueuedOrInFlight, controllerErrorIfNeeded,
    };
})();
