// The Streams Standard: piping, and transferring a stream (structuredClone and
// the postMessages made of it).
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { dictionary } = web.idl;
    const streams = web.streams;
    const {
        resolved, upon, transformed, handled, deferred, noop, readableOf, writableOf, acquireReader, readerRelease,
        readerRead, readableStreamCancel, acquireWriter, writerRelease, writerWrite, writerDesiredSize,
        writerCloseWithErrorPropagation, writableStreamAbort, closeQueuedOrInFlight, createReadableStream,
        createWritableStream, defaultClose, defaultEnqueue, defaultError, controllerErrorIfNeeded,
    } = streams;

    // ---- pipeTo ------------------------------------------------------------------

    const abortedOf = Object.getOwnPropertyDescriptor(globalThis.AbortSignal.prototype, 'aborted').get;
    function isSignal(value) {
        if (!(value instanceof globalThis.AbortSignal)) return false;
        try {
            return typeof abortedOf.call(value) === 'boolean';
        } catch {
            return false;
        }
    }
    function readPipeOptions(options, what) {
        options = dictionary(options, what);
        const preventAbort = !!options.preventAbort, preventCancel = !!options.preventCancel;
        const preventClose = !!options.preventClose, { signal } = options;
        if (signal !== undefined && !isSignal(signal)) throw new TypeError(`${what}: signal is not an AbortSignal`);
        return { preventAbort, preventCancel, preventClose, signal };
    }

    // Settles when all have, with the first rejection.
    function waitForAll(promises) {
        const all = deferred();
        let left = promises.length;
        if (left === 0) all.resolve(undefined);
        for (const promise of promises) {
            upon(promise, () => { if (--left === 0) all.resolve(undefined); }, (reason) => all.reject(reason));
        }
        return all.promise;
    }

    function pipeTo(source, dest, { preventAbort = false, preventCancel = false, preventClose = false, signal = undefined } = {}) {
        const reader = acquireReader(source), writer = acquireWriter(dest), result = deferred();
        source.disturbed = true;
        let shuttingDown = false, writing = resolved(undefined);

        const finalize = (failed, error) => {
            writerRelease(writer);
            readerRelease(reader);
            if (signal !== undefined) signal.removeEventListener('abort', onAbort);
            if (failed) result.reject(error);
            else result.resolve(undefined);
        };
        // The writes there were when it was asked, and those made meanwhile.
        const written = () => {
            const last = writing;
            return transformed(last, () => (last === writing ? undefined : written()));
        };
        // `action`, if there is one, once the chunks read are written; then the
        // end, with its error or the one given.
        const shutdown = (failed, error, action) => {
            if (shuttingDown) return;
            shuttingDown = true;
            const act = () => {
                if (action) upon(action(), () => finalize(failed, error), (reason) => finalize(true, reason));
                else finalize(failed, error);
            };
            if (dest.state === 'writable' && !closeQueuedOrInFlight(dest)) upon(written(), act);
            else act();
        };
        function onAbort() {
            const error = signal.reason;
            shutdown(true, error, () => {
                const actions = [];
                if (!preventAbort && dest.state === 'writable') actions.push(writableStreamAbort(dest, error));
                if (!preventCancel && source.state === 'readable') actions.push(readableStreamCancel(source, error));
                return waitForAll(actions);
            });
        }

        if (signal !== undefined) {
            if (signal.aborted) {
                onAbort();
                return result.promise;
            }
            signal.addEventListener('abort', onAbort);
        }

        const sourceErrored = (error) => shutdown(true, error, preventAbort ? null : () => writableStreamAbort(dest, error));
        const destErrored = (error) => shutdown(true, error, preventCancel ? null : () => readableStreamCancel(source, error));
        const sourceClosed = () => shutdown(false, undefined, preventClose ? null : () => writerCloseWithErrorPropagation(writer));

        if (source.state === 'errored') sourceErrored(source.storedError);
        else upon(reader.closed.promise, noop, sourceErrored);
        if (dest.state === 'errored') destErrored(dest.storedError);
        else upon(writer.closed.promise, noop, destErrored);
        if (source.state === 'closed') sourceClosed();
        else upon(reader.closed.promise, sourceClosed, noop);
        if (closeQueuedOrInFlight(dest) || dest.state === 'closed') {
            const error = new TypeError('the destination has closed, and nothing more can be piped to it');
            shutdown(true, error, preventCancel ? null : () => readableStreamCancel(source, error));
        }

        const step = () => {
            if (shuttingDown) return;
            upon(writer.ready.promise, () => {
                if (shuttingDown) return;
                if (!(writerDesiredSize(writer) > 0)) {
                    // (Ready, yet full or no longer writable: the state's own
                    // handlers end the pipe; a new `ready` starts the next step.)
                    if (writer.ready.pending) step();
                    return;
                }
                readerRead(reader, {
                    chunk(chunk) {
                        writing = handled(transformed(writerWrite(writer, chunk), undefined, noop));
                        // (A turn between chunks, which lets an error or an
                        // abort be seen before the next read.)
                        upon(resolved(undefined), step);
                    },
                    close: noop,
                    error: noop,
                });
            }, noop);
        };
        step();
        return result.promise;
    }

    // ---- transfer ----------------------------------------------------------------

    // The two ends of a transferred stream: what is written to `writable` comes
    // out of `readable` as a structured clone, made when it is asked for.
    function channel() {
        let asked = deferred(), into = null, from = null;
        const clone = (value) => globalThis.structuredClone(value);
        const cloneReason = (reason) => {
            try {
                return clone(reason);
            } catch (e) {
                return e;
            }
        };
        const writable = createWritableStream(noop, (chunk) => transformed(asked.promise, () => {
            asked = deferred();
            let copy;
            try {
                copy = clone(chunk);
            } catch (e) {
                defaultError(into, e);
                throw e;
            }
            defaultEnqueue(into, copy);
        }), () => {
            defaultClose(into);
            return resolved(undefined);
        }, (reason) => {
            defaultError(into, cloneReason(reason));
            return resolved(undefined);
        });
        const readable = createReadableStream(noop, () => {
            asked.resolve(undefined);
            return resolved(undefined);
        }, (reason) => {
            controllerErrorIfNeeded(from, cloneReason(reason));
            asked.resolve(undefined);
            return resolved(undefined);
        }, 0);
        into = readableOf(readable).controller;
        from = writableOf(writable).controller;
        return { readable, writable };
    }

    const locked = (what) => new globalThis.DOMException(`a locked ${what} cannot be transferred`, 'DataCloneError');

    // How to transfer `value`: { clone, commit() }, where commit gives the
    // stream away; null if it is no stream.
    function transferOf(value) {
        const readable = readableOf(value);
        if (readable) {
            if (readable.reader) throw locked('ReadableStream');
            const ends = channel();
            return { clone: ends.readable, commit() { handled(pipeTo(readable, writableOf(ends.writable))); } };
        }
        const writable = writableOf(value);
        if (writable) {
            if (writable.writer) throw locked('WritableStream');
            const ends = channel();
            return { clone: ends.writable, commit() { handled(pipeTo(readableOf(ends.readable), writable)); } };
        }
        const transform = streams.transformOf(value);
        if (!transform) return null;
        if (transform.readable.reader || transform.writable.writer) throw locked('TransformStream');
        const out = transferOf(transform.readableWrapper), into = transferOf(transform.writableWrapper);
        return {
            clone: streams.wrapTransform(out.clone, into.clone),
            commit() { out.commit(); into.commit(); },
        };
    }
    const isStream = (value) => !!(readableOf(value) || writableOf(value) || streams.transformOf(value));

    Object.assign(streams, { readPipeOptions, pipeTo, transferOf, isStream });
})();
