// TransformStream (the Streams Standard), and the Encoding Standard's
// TextEncoderStream and TextDecoderStream.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { expose, isBufferSource, isSharedBuffer } = web.idl;
    const streams = web.streams;
    const {
        resolved, rejected, upon, transformed, deferred, apply, SECRET, illegal, readStrategy, hwmOf, sizeOf, readMethods,
        promiseCall, readableOf, writableOf, createReadableStream, createWritableStream, controllerErrorIfNeeded,
        canCloseOrEnqueue, shouldPull, desiredSize, defaultClose, defaultEnqueue, defaultError,
    } = streams;

    // ---- the record ----------------------------------------------------------------

    // `algorithms`: { transform(chunk), flush(), cancel(reason) }, each giving a
    // promise; made by `makeAlgorithms(controller)`.
    function createTransform(started, makeAlgorithms, writableHwm = 1, writableSize = undefined, readableHwm = 0, readableSize = undefined) {
        const stream = { readable: null, writable: null, backpressure: false, change: null };
        const controller = { stream, finish: null, algorithms: null, wrapper: null };
        stream.controller = controller;
        controller.wrapper = new TransformStreamDefaultController(SECRET, controller);
        controller.algorithms = makeAlgorithms(controller);
        const start = () => started;

        // What ends it from either side, once: `run` of the algorithms, then
        // the other side.
        const finish = (run, other, done, failed) => {
            if (controller.finish) return controller.finish.promise;
            const end = controller.finish = deferred(), promise = run(controller.algorithms);
            controller.algorithms = null;
            upon(promise, () => {
                const side = other();
                if (side.state === 'errored') {
                    end.reject(side.storedError);
                } else {
                    done();
                    end.resolve(undefined);
                }
            }, (reason) => {
                failed(reason);
                end.reject(reason);
            });
            return end.promise;
        };
        const readableSide = () => stream.readable, writableSide = () => stream.writable;
        const errorReadable = (reason) => defaultError(stream.readable.controller, reason);
        const errorWritable = (reason) => {
            controllerErrorIfNeeded(stream.writable.controller, reason);
            unblockWrite(stream);
        };

        stream.writableWrapper = createWritableStream(start, (chunk) => {
            if (!stream.backpressure) return performTransform(controller, chunk);
            return transformed(stream.change.promise, () => {
                if (stream.writable.state === 'erroring') throw stream.writable.storedError;
                return performTransform(controller, chunk);
            });
        }, () => finish((a) => a.flush(), readableSide, () => defaultClose(stream.readable.controller), errorReadable),
        (reason) => finish((a) => a.cancel(reason), readableSide, () => errorReadable(reason), errorReadable),
        writableHwm, writableSize);
        stream.writable = writableOf(stream.writableWrapper);

        stream.readableWrapper = createReadableStream(start, () => {
            setBackpressure(stream, false);
            return stream.change.promise;
        }, (reason) => finish((a) => a.cancel(reason), writableSide, () => errorWritable(reason), errorWritable),
        readableHwm, readableSize);
        stream.readable = readableOf(stream.readableWrapper);
        setBackpressure(stream, true);
        return stream;
    }
    function performTransform(controller, chunk) {
        // (Terminated or errored while the chunk waited.)
        if (!controller.algorithms) return resolved(undefined);
        return transformed(controller.algorithms.transform(chunk), undefined, (reason) => {
            transformError(controller.stream, reason);
            throw reason;
        });
    }
    function setBackpressure(stream, backpressure) {
        if (stream.change) stream.change.resolve(undefined);
        stream.change = deferred();
        stream.backpressure = backpressure;
    }
    function unblockWrite(stream) { if (stream.backpressure) setBackpressure(stream, false); }
    function errorWritableAndUnblock(stream, error) {
        stream.controller.algorithms = null;
        controllerErrorIfNeeded(stream.writable.controller, error);
        unblockWrite(stream);
    }
    function transformError(stream, error) {
        defaultError(stream.readable.controller, error);
        errorWritableAndUnblock(stream, error);
    }
    function transformEnqueue(controller, chunk) {
        const { stream } = controller, readable = stream.readable.controller;
        if (!canCloseOrEnqueue(readable)) throw new TypeError('the readable side is closing, closed or errored, and takes no chunk');
        try {
            defaultEnqueue(readable, chunk);
        } catch (e) {
            errorWritableAndUnblock(stream, e);
            throw stream.readable.storedError;
        }
        if (!shouldPull(readable) && !stream.backpressure) setBackpressure(stream, true);
    }

    // ---- the classes -----------------------------------------------------------------

    let transformOf;    // a TransformStream's record; undefined for anything else

    class TransformStream {
        #stream;
        static { transformOf = (value) => (typeof value === 'object' && value !== null && #stream in value ? value.#stream : undefined); }

        constructor(transformer = undefined, writableStrategy = undefined, readableStrategy = undefined) {
            if (transformer === SECRET) { this.#stream = writableStrategy; return; }
            if (transformer !== undefined && (transformer === null || (typeof transformer !== 'object' && typeof transformer !== 'function'))) {
                throw new TypeError('TransformStream: the transformer is not an object');
            }
            const forWritable = readStrategy(writableStrategy, 'TransformStream');
            const forReadable = readStrategy(readableStrategy, 'TransformStream');
            const from = transformer || {};
            const { cancel, flush } = readMethods(from, ['cancel', 'flush'], 'TransformStream');
            const { readableType } = from;
            const { start, transform } = readMethods(from, ['start', 'transform'], 'TransformStream');
            if (readableType !== undefined) throw new RangeError('TransformStream: the transformer has a readableType');
            if (from.writableType !== undefined) throw new RangeError('TransformStream: the transformer has a writableType');
            const readableHwm = hwmOf(forReadable, 0), readableSize = sizeOf(forReadable);
            const writableHwm = hwmOf(forWritable, 1), writableSize = sizeOf(forWritable);

            const started = deferred();
            const stream = this.#stream = createTransform(started.promise, (controller) => ({
                transform: transform ? (chunk) => promiseCall(transform, transformer, [chunk, controller.wrapper]) : (chunk) => {
                    try {
                        transformEnqueue(controller, chunk);
                        return resolved(undefined);
                    } catch (e) {
                        return rejected(e);
                    }
                },
                flush: flush ? () => promiseCall(flush, transformer, [controller.wrapper]) : () => resolved(undefined),
                cancel: cancel ? (reason) => promiseCall(cancel, transformer, [reason]) : () => resolved(undefined),
            }), writableHwm, writableSize, readableHwm, readableSize);
            started.resolve(start ? apply(start, transformer, [stream.controller.wrapper]) : undefined);
        }
        get readable() { return this.#stream.readableWrapper; }
        get writable() { return this.#stream.writableWrapper; }
    }
    // A TransformStream of two streams there already are (a transferred one).
    const wrapTransform = (readableWrapper, writableWrapper) => new TransformStream(SECRET, {
        readableWrapper, writableWrapper, readable: readableOf(readableWrapper), writable: writableOf(writableWrapper),
    });

    class TransformStreamDefaultController {
        #controller;
        constructor(secret, controller) {
            if (secret !== SECRET) throw illegal();
            this.#controller = controller;
        }
        get desiredSize() { return desiredSize(this.#controller.stream.readable.controller); }
        enqueue(chunk = undefined) { transformEnqueue(this.#controller, chunk); }
        error(reason = undefined) { transformError(this.#controller.stream, reason); }
        terminate() {
            const { stream } = this.#controller;
            defaultClose(stream.readable.controller);
            errorWritableAndUnblock(stream, new TypeError('the TransformStream has been terminated'));
        }
    }

    // ---- text ----------------------------------------------------------------------------

    // A transform of two functions, which enqueue what they make.
    function textTransform(transform, flush) {
        const run = (work) => {
            try {
                work();
                return resolved(undefined);
            } catch (e) {
                return rejected(e);
            }
        };
        return createTransform(undefined, (controller) => {
            const enqueue = (chunk) => transformEnqueue(controller, chunk);
            return {
                transform: (chunk) => run(() => transform(chunk, enqueue)),
                flush: () => run(() => flush(enqueue)),
                cancel: () => resolved(undefined),
            };
        });
    }

    class TextEncoderStream {
        #stream;
        constructor() {
            let high = '';   // half a pair, whose other half may be in the next chunk
            this.#stream = textTransform((chunk, enqueue) => {
                let text = high + `${chunk}`;
                high = '';
                const last = text.charCodeAt(text.length - 1);
                if (last >= 0xD800 && last < 0xDC00) {
                    high = text[text.length - 1];
                    text = text.slice(0, -1);
                }
                if (text !== '') enqueue(web.encode(text));
            }, (enqueue) => {
                if (high !== '') enqueue(new Uint8Array([0xEF, 0xBF, 0xBD]));
            });
        }
        get encoding() { return this.#stream, 'utf-8'; }
        get readable() { return this.#stream.readableWrapper; }
        get writable() { return this.#stream.writableWrapper; }
    }

    const { TextDecoder } = globalThis, { decode } = TextDecoder.prototype;

    class TextDecoderStream {
        #stream;
        #decoder;
        constructor(label = 'utf-8', options = undefined) {
            const decoder = this.#decoder = new TextDecoder(label, options);
            this.#stream = textTransform((chunk, enqueue) => {
                if (!isBufferSource(chunk) && !isSharedBuffer(chunk)) {
                    throw new TypeError('TextDecoderStream: a chunk is not an ArrayBuffer or a view of one');
                }
                const text = apply(decode, decoder, [chunk, { stream: true }]);
                if (text !== '') enqueue(text);
            }, (enqueue) => {
                const text = apply(decode, decoder, []);
                if (text !== '') enqueue(text);
            });
        }
        get encoding() { return this.#decoder.encoding; }
        get fatal() { return this.#decoder.fatal; }
        get ignoreBOM() { return this.#decoder.ignoreBOM; }
        get readable() { return this.#stream.readableWrapper; }
        get writable() { return this.#stream.writableWrapper; }
    }

    for (const Class of [TransformStream, TransformStreamDefaultController, TextEncoderStream, TextDecoderStream]) expose(Class);
    Object.assign(streams, { transformOf, wrapTransform });
})();
