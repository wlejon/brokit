// The Streams Standard: readable byte streams, the controller of one, BYOB
// readers and requests, tee of a byte stream.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { expose, needArgs, dictionary, isArrayBuffer, isSharedBuffer } = web.idl;
    const streams = web.streams;
    const {
        resolved, rejected, upon, transformed, deferred, noop, apply, Queue, SECRET, illegal, readableOf, resetQueue,
        initializeReadable, readableStreamClose, readableStreamError, readableStreamCancel, acquireReader, readerRelease,
        readerRead, hasRequests, startController, pull, desiredSize, clearAlgorithms,
    } = streams;

    // ---- buffers ---------------------------------------------------------------------

    const transfer = ArrayBuffer.prototype.transfer;
    const detachedOf = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'detached').get;
    const isDetached = (buffer) => isArrayBuffer(buffer) && apply(detachedOf, buffer, []);
    // A buffer's bytes in a new one, the old one detached. A TypeError for one
    // that cannot be (a WebAssembly.Memory's, a shared one).
    const transferred = (buffer) => apply(transfer, buffer, []);
    const bytesIn = (buffer, offset, length) => new Uint8Array(buffer, offset, length);

    const typedArray = Object.getPrototypeOf(Uint8Array);
    const constructorName = Object.getOwnPropertyDescriptor(typedArray.prototype, Symbol.toStringTag).get;
    // The view's own constructor (not a subclass's) and element size; a
    // DataView's elements are bytes.
    function kindOf(view) {
        const name = apply(constructorName, view, []);
        const Class = name === undefined ? DataView : globalThis[name];
        return { Class, elementSize: name === undefined ? 1 : Class.BYTES_PER_ELEMENT };
    }
    const lengthOf = (view) => (apply(constructorName, view, []) === undefined ? view.byteLength : view.length);

    // ---- the controller ----------------------------------------------------------------

    function newByteController() {
        const c = {
            bytes: true, byobRequest: null, pullIntos: new Queue(), autoAllocate: undefined,
            cancelSteps(reason) {
                clearPendingPullIntos(c);
                resetQueue(c);
                const promise = c.cancelAlgorithm(reason);
                clearAlgorithms(c);
                return promise;
            },
            pullSteps(request) {
                const { stream } = c;
                if (c.total > 0) {
                    fillFromQueue(c, request);
                    return;
                }
                if (c.autoAllocate !== undefined) {
                    let buffer;
                    try {
                        buffer = new ArrayBuffer(c.autoAllocate);
                    } catch (e) {
                        request.error(e);
                        return;
                    }
                    c.pullIntos.push({
                        buffer, bufferByteLength: c.autoAllocate, byteOffset: 0, byteLength: c.autoAllocate, bytesFilled: 0,
                        minimumFill: 1, elementSize: 1, Class: Uint8Array, readerType: 'default',
                    });
                }
                stream.reader.requests.push(request);
                pullIfNeeded(c);
            },
            releaseSteps() {
                if (c.pullIntos.length === 0) return;
                const first = c.pullIntos.peek();
                first.readerType = 'none';
                c.pullIntos = new Queue();
                c.pullIntos.push(first);
            },
        };
        c.wrapper = new ReadableByteStreamController(SECRET, c);
        return c;
    }
    function setUpByteController(stream, c, start, pullAlgorithm, cancel, hwm, autoAllocate) {
        c.autoAllocate = autoAllocate;
        startController(stream, c, start, pullAlgorithm, cancel, hwm, pullIfNeeded, byteError);
    }
    function createByteStream(start, pullAlgorithm, cancel) {
        const stream = initializeReadable();
        setUpByteController(stream, newByteController(), start, pullAlgorithm, cancel, 0, undefined);
        return streams.wrapReadable(stream);
    }

    const hasIntoRequests = (stream) => stream.reader !== null && stream.reader.kind === 'byob' && stream.reader.requests.length > 0;
    function pullIfNeeded(c) {
        const { stream } = c;
        if (stream.state !== 'readable' || c.closeRequested || !c.started) return;
        if (hasRequests(stream) || hasIntoRequests(stream) || desiredSize(c) > 0) pull(c, pullIfNeeded, byteError);
    }
    function invalidateRequest(c) {
        if (!c.byobRequest) return;
        c.byobRequest.controller = null;
        c.byobRequest.view = null;
        c.byobRequest = null;
    }
    function clearPendingPullIntos(c) {
        invalidateRequest(c);
        c.pullIntos = new Queue();
    }
    function byteError(c, error) {
        if (c.stream.state !== 'readable') return;
        clearPendingPullIntos(c);
        resetQueue(c);
        clearAlgorithms(c);
        readableStreamError(c.stream, error);
    }
    function byteClose(c) {
        const { stream } = c;
        if (c.closeRequested || stream.state !== 'readable') return;
        if (c.total > 0) { c.closeRequested = true; return; }
        if (c.pullIntos.length > 0) {
            const first = c.pullIntos.peek();
            if (first.bytesFilled % first.elementSize !== 0) {
                const error = new TypeError('the stream closed within an element of the view being read into');
                byteError(c, error);
                throw error;
            }
        }
        clearAlgorithms(c);
        readableStreamClose(stream);
    }
    function closeOrPull(c) {
        if (c.total === 0 && c.closeRequested) {
            clearAlgorithms(c);
            readableStreamClose(c.stream);
        } else {
            pullIfNeeded(c);
        }
    }

    function byteEnqueue(c, chunk) {
        const { stream } = c;
        if (c.closeRequested || stream.state !== 'readable') return;
        const { buffer, byteOffset, byteLength } = chunk;
        if (isDetached(buffer)) throw new TypeError("the chunk's buffer is detached");
        const own = transferred(buffer);
        if (c.pullIntos.length > 0) {
            const first = c.pullIntos.peek();
            if (isDetached(first.buffer)) throw new TypeError("the BYOB request's buffer has been detached, and cannot be filled");
            invalidateRequest(c);
            first.buffer = transferred(first.buffer);
            if (first.readerType === 'none') enqueueDetachedPullInto(c, first);
        }
        if (stream.reader && stream.reader.kind === 'default') {
            // (Reads that wait are served from what is queued first.)
            while (stream.reader.requests.length > 0 && c.total > 0) fillFromQueue(c, stream.reader.requests.shift());
            if (stream.reader.requests.length === 0) {
                enqueueChunk(c, own, byteOffset, byteLength);
            } else {
                if (c.pullIntos.length > 0) c.pullIntos.shift();
                stream.reader.requests.shift().chunk(bytesIn(own, byteOffset, byteLength));
            }
        } else if (hasIntoRequests(stream)) {
            enqueueChunk(c, own, byteOffset, byteLength);
            for (const filled of fillPullIntosFromQueue(c)) commitPullInto(stream, filled);
        } else {
            enqueueChunk(c, own, byteOffset, byteLength);
        }
        pullIfNeeded(c);
    }
    function enqueueChunk(c, buffer, byteOffset, byteLength) {
        c.queue.push({ buffer, byteOffset, byteLength });
        c.total += byteLength;
    }
    function enqueueClonedChunk(c, buffer, byteOffset, byteLength) {
        let clone;
        try {
            clone = buffer.slice(byteOffset, byteOffset + byteLength);
        } catch (e) {
            byteError(c, e);
            throw e;
        }
        enqueueChunk(c, clone, 0, byteLength);
    }
    // What a reader that has let go of the stream left filled goes to the queue.
    function enqueueDetachedPullInto(c, descriptor) {
        if (descriptor.bytesFilled > 0) enqueueClonedChunk(c, descriptor.buffer, descriptor.byteOffset, descriptor.bytesFilled);
        c.pullIntos.shift();
    }
    function fillFromQueue(c, request) {
        const { buffer, byteOffset, byteLength } = c.queue.shift();
        c.total -= byteLength;
        closeOrPull(c);
        request.chunk(bytesIn(buffer, byteOffset, byteLength));
    }

    // ---- reading into a view -------------------------------------------------------------

    function commitPullInto(stream, descriptor) {
        const done = stream.state === 'closed', view = filledView(descriptor);
        const request = stream.reader.requests.shift();
        if (descriptor.readerType === 'default') {
            if (done) request.close();
            else request.chunk(view);
        } else if (done) {
            request.close(view);
        } else {
            request.chunk(view);
        }
    }
    function filledView({ buffer, bytesFilled, elementSize, Class, byteOffset }) {
        return new Class(transferred(buffer), byteOffset, bytesFilled / elementSize);
    }
    // Moves queued bytes into a descriptor; true when it has enough.
    function fillPullIntoFromQueue(c, descriptor) {
        const { elementSize, bytesFilled } = descriptor;
        const most = Math.min(c.total, descriptor.byteLength - bytesFilled), filled = bytesFilled + most;
        let left = most, ready = false;
        const aligned = filled - filled % elementSize;
        if (aligned >= descriptor.minimumFill) {
            left = aligned - bytesFilled;
            ready = true;
        }
        while (left > 0) {
            const head = c.queue.peek(), n = Math.min(left, head.byteLength);
            bytesIn(descriptor.buffer, descriptor.byteOffset + descriptor.bytesFilled, n).set(bytesIn(head.buffer, head.byteOffset, n));
            if (head.byteLength === n) c.queue.shift();
            else { head.byteOffset += n; head.byteLength -= n; }
            c.total -= n;
            descriptor.bytesFilled += n;
            left -= n;
        }
        return ready;
    }
    function fillPullIntosFromQueue(c) {
        const filled = [];
        while (c.pullIntos.length > 0 && c.total > 0) {
            if (!fillPullIntoFromQueue(c, c.pullIntos.peek())) break;
            filled.push(c.pullIntos.shift());
        }
        return filled;
    }
    function pullInto(c, view, min, request) {
        const { stream } = c, { Class, elementSize } = kindOf(view), { byteOffset, byteLength } = view;
        let buffer;
        try {
            buffer = transferred(view.buffer);
        } catch (e) {
            request.error(e);
            return;
        }
        const descriptor = {
            buffer, bufferByteLength: buffer.byteLength, byteOffset, byteLength, bytesFilled: 0, minimumFill: min * elementSize,
            elementSize, Class, readerType: 'byob',
        };
        if (c.pullIntos.length > 0) {
            c.pullIntos.push(descriptor);
            stream.reader.requests.push(request);
            return;
        }
        if (stream.state === 'closed') {
            request.close(new Class(buffer, byteOffset, 0));
            return;
        }
        if (c.total > 0) {
            if (fillPullIntoFromQueue(c, descriptor)) {
                const filled = filledView(descriptor);
                closeOrPull(c);
                request.chunk(filled);
                return;
            }
            if (c.closeRequested) {
                const error = new TypeError('the stream has closed, with too few bytes for the view');
                byteError(c, error);
                request.error(error);
                return;
            }
        }
        c.pullIntos.push(descriptor);
        stream.reader.requests.push(request);
        pullIfNeeded(c);
    }

    // ---- answering a BYOB request ------------------------------------------------------------

    function byobRequestOf(c) {
        if (!c.byobRequest && c.pullIntos.length > 0) {
            const first = c.pullIntos.peek();
            const request = {
                controller: c,
                view: bytesIn(first.buffer, first.byteOffset + first.bytesFilled, first.byteLength - first.bytesFilled),
            };
            request.wrapper = new ReadableStreamBYOBRequest(SECRET, request);
            c.byobRequest = request;
        }
        return c.byobRequest ? c.byobRequest.wrapper : null;
    }
    function respond(c, bytesWritten) {
        const first = c.pullIntos.peek();
        if (c.stream.state === 'closed') {
            if (bytesWritten !== 0) throw new TypeError('bytesWritten is not 0, and the stream is closed');
        } else {
            if (bytesWritten === 0) throw new TypeError('bytesWritten is 0');
            if (first.bytesFilled + bytesWritten > first.byteLength) throw new RangeError('bytesWritten is more than the view has');
        }
        first.buffer = transferred(first.buffer);
        respondInternal(c, bytesWritten);
    }
    function respondWithNewView(c, view) {
        const first = c.pullIntos.peek();
        if (c.stream.state === 'closed') {
            if (view.byteLength !== 0) throw new TypeError('the view is not empty, and the stream is closed');
        } else if (view.byteLength === 0) {
            throw new TypeError('the view is empty');
        }
        if (first.byteOffset + first.bytesFilled !== view.byteOffset) throw new RangeError("the view is not where the request's is");
        if (first.bufferByteLength !== view.buffer.byteLength) throw new RangeError("the view's buffer is of another length");
        if (first.bytesFilled + view.byteLength > first.byteLength) throw new RangeError('the view is longer than what was asked for');
        const { byteLength } = view;
        first.buffer = transferred(view.buffer);
        respondInternal(c, byteLength);
    }
    function respondInternal(c, bytesWritten) {
        const first = c.pullIntos.peek(), { stream } = c;
        invalidateRequest(c);
        if (stream.state === 'closed') {
            if (first.readerType === 'none') c.pullIntos.shift();
            const filled = [];
            if (stream.reader && stream.reader.kind === 'byob') {
                while (filled.length < stream.reader.requests.length) filled.push(c.pullIntos.shift());
            }
            for (const descriptor of filled) commitPullInto(stream, descriptor);
        } else {
            first.bytesFilled += bytesWritten;
            if (first.readerType === 'none') {
                enqueueDetachedPullInto(c, first);
                for (const filled of fillPullIntosFromQueue(c)) commitPullInto(stream, filled);
            } else if (first.bytesFilled >= first.minimumFill) {
                c.pullIntos.shift();
                const extra = first.bytesFilled % first.elementSize;
                if (extra > 0) {
                    const end = first.byteOffset + first.bytesFilled;
                    enqueueClonedChunk(c, first.buffer, end - extra, extra);
                }
                first.bytesFilled -= extra;
                const others = fillPullIntosFromQueue(c);
                commitPullInto(stream, first);
                for (const filled of others) commitPullInto(stream, filled);
            }
        }
        pullIfNeeded(c);
    }

    // ---- tee ------------------------------------------------------------------------------------

    function byteTee(stream) {
        let reader = acquireReader(stream);
        let reading = false, again1 = false, again2 = false;
        let reason1, reason2, canceled1 = false, canceled2 = false, branch1 = null, branch2 = null;
        const canceled = deferred();

        const forwardErrors = (current) => upon(current.closed.promise, noop, (error) => {
            if (current !== reader) return;
            byteError(branch1, error);
            byteError(branch2, error);
            if (!canceled1 || !canceled2) canceled.resolve(undefined);
        });
        const use = (kind) => {
            if (reader.kind === kind) return;
            readerRelease(reader);
            reader = acquireReader(stream, kind);
            forwardErrors(reader);
        };
        const cloneOr = (chunk) => {
            try {
                return new Uint8Array(chunk.buffer.slice(chunk.byteOffset, chunk.byteOffset + chunk.byteLength));
            } catch (e) {
                byteError(branch1, e);
                byteError(branch2, e);
                canceled.resolve(readableStreamCancel(stream, e));
                return null;
            }
        };
        const pullAgain = () => {
            reading = false;
            if (again1) pull1();
            else if (again2) pull2();
        };
        const pullWithDefault = () => {
            use('default');
            readerRead(reader, {
                chunk(chunk) {
                    upon(resolved(undefined), () => {
                        again1 = again2 = false;
                        let second = chunk;
                        if (!canceled1 && !canceled2 && !(second = cloneOr(chunk))) return;
                        if (!canceled1) byteEnqueue(branch1, chunk);
                        if (!canceled2) byteEnqueue(branch2, second);
                        pullAgain();
                    });
                },
                close() {
                    reading = false;
                    if (!canceled1) byteClose(branch1);
                    if (!canceled2) byteClose(branch2);
                    if (branch1.pullIntos.length > 0) respond(branch1, 0);
                    if (branch2.pullIntos.length > 0) respond(branch2, 0);
                    if (!canceled1 || !canceled2) canceled.resolve(undefined);
                },
                error() { reading = false; },
            });
        };
        const pullWithByob = (view, forBranch2) => {
            use('byob');
            const own = forBranch2 ? branch2 : branch1, other = forBranch2 ? branch1 : branch2;
            const ownCanceled = () => (forBranch2 ? canceled2 : canceled1), otherCanceled = () => (forBranch2 ? canceled1 : canceled2);
            byobRead(reader, view, 1, {
                chunk(chunk) {
                    upon(resolved(undefined), () => {
                        again1 = again2 = false;
                        if (!otherCanceled()) {
                            const clone = cloneOr(chunk);
                            if (!clone) return;
                            if (!ownCanceled()) respondWithNewView(own, chunk);
                            byteEnqueue(other, clone);
                        } else if (!ownCanceled()) {
                            respondWithNewView(own, chunk);
                        }
                        pullAgain();
                    });
                },
                close(chunk) {
                    reading = false;
                    if (!ownCanceled()) byteClose(own);
                    if (!otherCanceled()) byteClose(other);
                    if (chunk !== undefined) {
                        if (!ownCanceled()) respondWithNewView(own, chunk);
                        if (!otherCanceled() && other.pullIntos.length > 0) respond(other, 0);
                    }
                    if (!ownCanceled() || !otherCanceled()) canceled.resolve(undefined);
                },
                error() { reading = false; },
            });
        };
        const pullBranch = (forBranch2) => {
            if (reading) {
                if (forBranch2) again2 = true;
                else again1 = true;
                return resolved(undefined);
            }
            reading = true;
            const own = forBranch2 ? branch2 : branch1;
            if (byobRequestOf(own) === null) pullWithDefault();
            else pullWithByob(own.byobRequest.view, forBranch2);
            return resolved(undefined);
        };
        const pull1 = () => pullBranch(false), pull2 = () => pullBranch(true);
        const cancel = () => { if (canceled1 && canceled2) canceled.resolve(readableStreamCancel(stream, [reason1, reason2])); };

        const out1 = createByteStream(noop, pull1, (reason) => { canceled1 = true; reason1 = reason; cancel(); return canceled.promise; });
        const out2 = createByteStream(noop, pull2, (reason) => { canceled2 = true; reason2 = reason; cancel(); return canceled.promise; });
        branch1 = readableOf(out1).controller;
        branch2 = readableOf(out2).controller;
        forwardErrors(reader);
        return [out1, out2];
    }

    // ---- the classes --------------------------------------------------------------------------------

    function byobRead(reader, view, min, request) {
        const { stream } = reader;
        stream.disturbed = true;
        if (stream.state === 'errored') request.error(stream.storedError);
        else pullInto(stream.controller, view, min, request);
    }

    class ReadableStreamBYOBReader {
        #reader;
        constructor(stream) {
            needArgs(arguments, 1, 'ReadableStreamBYOBReader');
            const record = readableOf(stream);
            if (!record) throw new TypeError('ReadableStreamBYOBReader: the stream is not a ReadableStream');
            if (record.reader) throw new TypeError('ReadableStreamBYOBReader: the stream is locked');
            if (!record.controller.bytes) throw new TypeError('ReadableStreamBYOBReader: the stream is not a byte stream');
            this.#reader = acquireReader(record, 'byob');
        }
        static #refuse(value, member, open) {
            if (typeof value !== 'object' || value === null || !(#reader in value)) {
                return rejected(new TypeError(`ReadableStreamBYOBReader.${member}: not a BYOB reader`));
            }
            if (open && !value.#reader.stream) {
                return rejected(new TypeError(`ReadableStreamBYOBReader.${member}: the reader has released its lock`));
            }
            return null;
        }
        get closed() { return ReadableStreamBYOBReader.#refuse(this, 'closed', false) || this.#reader.closed.promise; }
        cancel(reason = undefined) {
            return ReadableStreamBYOBReader.#refuse(this, 'cancel', true) || readableStreamCancel(this.#reader.stream, reason);
        }
        read(view, options = undefined) {
            const brand = ReadableStreamBYOBReader.#refuse(this, 'read', false);
            if (brand) return brand;
            const no = (why) => rejected(new TypeError(`ReadableStreamBYOBReader.read: ${why}`));
            if (!ArrayBuffer.isView(view)) return no('no view to read into');
            let min;
            try {
                min = dictionary(options, 'ReadableStreamBYOBReader.read').min;
                min = min === undefined ? 1 : Math.trunc(Number(min));
            } catch (e) {
                return rejected(e);
            }
            if (!(min >= 0 && min <= Number.MAX_SAFE_INTEGER)) return no('min is no count');
            const { buffer } = view;
            if (isSharedBuffer(buffer)) return no("the view's buffer is shared");
            if (view.byteLength === 0) return no('the view is empty');
            if (buffer.byteLength === 0 || isDetached(buffer)) return no("the view's buffer is empty or detached");
            if (min === 0) return no('min is 0');
            if (min > lengthOf(view)) return rejected(new RangeError('ReadableStreamBYOBReader.read: min is more than the view has'));
            const refused = ReadableStreamBYOBReader.#refuse(this, 'read', true);
            if (refused) return refused;
            const result = deferred();
            byobRead(this.#reader, view, min, {
                chunk(value) { result.resolve({ value, done: false }); },
                close(value) { result.resolve({ value, done: true }); },
                error(e) { result.reject(e); },
            });
            return result.promise;
        }
        releaseLock() { if (this.#reader.stream) readerRelease(this.#reader); }
    }

    class ReadableStreamBYOBRequest {
        #request;
        constructor(secret, request) {
            if (secret !== SECRET) throw illegal();
            this.#request = request;
        }
        get view() { return this.#request.view; }
        respond(bytesWritten) {
            this.#request;
            needArgs(arguments, 1, 'ReadableStreamBYOBRequest.respond');
            bytesWritten = Math.trunc(Number(bytesWritten));
            if (!(bytesWritten >= 0 && bytesWritten <= Number.MAX_SAFE_INTEGER)) {
                throw new TypeError('ReadableStreamBYOBRequest.respond: bytesWritten is no count');
            }
            const { controller, view } = this.#request;
            if (!controller) throw new TypeError('ReadableStreamBYOBRequest.respond: the request has been answered');
            if (isDetached(view.buffer)) throw new TypeError("ReadableStreamBYOBRequest.respond: the view's buffer is detached");
            respond(controller, bytesWritten);
        }
        respondWithNewView(view) {
            this.#request;
            needArgs(arguments, 1, 'ReadableStreamBYOBRequest.respondWithNewView');
            if (!ArrayBuffer.isView(view) || isSharedBuffer(view.buffer)) {
                throw new TypeError('ReadableStreamBYOBRequest.respondWithNewView: not a view of an ArrayBuffer');
            }
            const { controller } = this.#request;
            if (!controller) throw new TypeError('ReadableStreamBYOBRequest.respondWithNewView: the request has been answered');
            if (isDetached(view.buffer)) {
                throw new TypeError("ReadableStreamBYOBRequest.respondWithNewView: the view's buffer is detached");
            }
            respondWithNewView(controller, view);
        }
    }

    class ReadableByteStreamController {
        #controller;
        constructor(secret, controller) {
            if (secret !== SECRET) throw illegal();
            this.#controller = controller;
        }
        get byobRequest() { return byobRequestOf(this.#controller); }
        get desiredSize() { return desiredSize(this.#controller); }
        close() {
            const c = this.#controller;
            if (c.closeRequested || c.stream.state !== 'readable') {
                throw new TypeError('ReadableByteStreamController.close: the stream is closing, closed or errored');
            }
            byteClose(c);
        }
        enqueue(chunk) {
            const c = this.#controller;
            needArgs(arguments, 1, 'ReadableByteStreamController.enqueue');
            const no = (why) => { throw new TypeError(`ReadableByteStreamController.enqueue: ${why}`); };
            if (!ArrayBuffer.isView(chunk) || isSharedBuffer(chunk.buffer)) no('the chunk is not a view of an ArrayBuffer');
            if (chunk.byteLength === 0) no('the chunk is empty');
            if (chunk.buffer.byteLength === 0) no("the chunk's buffer is empty");
            if (c.closeRequested || c.stream.state !== 'readable') no('the stream is closing, closed or errored');
            byteEnqueue(c, chunk);
        }
        error(e = undefined) { byteError(this.#controller, e); }
    }

    for (const Class of [ReadableStreamBYOBReader, ReadableStreamBYOBRequest, ReadableByteStreamController]) expose(Class);
    Object.assign(streams, {
        newByteController, setUpByteController, byteTee, newByobReader: (stream) => new ReadableStreamBYOBReader(stream),
    });
})();
