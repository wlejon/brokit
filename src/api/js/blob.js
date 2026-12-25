// Blob, File and FileReader (the File API). The objects are blob.cpp's handles,
// which hold the bytes; it takes these classes as theirs once this has run.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { expose, constants, needArgs, dictionary, isArrayBuffer } = web.idl;
    const { DOMException, EventTarget } = globalThis;
    const HANDLE = Symbol('handle');

    const NEWLINE = web.nativeNewline();

    // The parts as blob.cpp takes them: strings, buffers, views and blobs.
    function partsOf(parts, what) {
        const method = parts !== null && (typeof parts === 'object' || typeof parts === 'function') ? parts[Symbol.iterator] : undefined;
        if (typeof method !== 'function') throw new TypeError(`${what}: the parts are not a sequence`);
        const list = [];
        for (const part of { [Symbol.iterator]: () => method.call(parts) }) {
            if (ArrayBuffer.isView(part)) {
                if (!part.buffer.detached) list.push(part);
            } else if (isArrayBuffer(part)) {
                if (!part.detached) list.push(part);
            } else {
                list.push(web.blobSize(part) >= 0 ? part : `${part}`);
            }
        }
        return list;
    }

    const typeOf = (type) => {
        const s = `${type}`;
        return /[^\x20-\x7E]/.test(s) ? '' : s.toLowerCase();
    };

    // The options both constructors have; makes the parts' newlines the
    // platform's where they ask it.
    function readOptions(options, list, what) {
        const { endings, type } = dictionary(options, what);
        const ending = endings === undefined ? 'transparent' : `${endings}`;
        if (ending !== 'transparent' && ending !== 'native') throw new TypeError(`${what}: '${ending}' is no endings`);
        if (ending === 'native') {
            for (let i = 0; i < list.length; ++i) {
                if (typeof list[i] === 'string') list[i] = list[i].replace(/\r\n|\r|\n/g, NEWLINE);
            }
        }
        return type === undefined ? '' : typeOf(type);
    }

    // [Clamp] long long: the nearest whole number, an even one from halfway.
    function clamped(value) {
        const n = Number(value);
        if (Number.isNaN(n)) return 0;
        if (Math.abs(n) >= Number.MAX_SAFE_INTEGER) return n < 0 ? -Number.MAX_SAFE_INTEGER : Number.MAX_SAFE_INTEGER;
        return Math.abs(n % 1) === 0.5 ? 2 * Math.round(n / 2) : Math.round(n);
    }

    function sizeOf(blob, what) {
        const size = web.blobSize(blob);
        if (size < 0) throw new TypeError(`${what}: not called on a Blob`);
        return size;
    }
    const bytesOf = (blob, what) => web.blobRead(blob, 0, sizeOf(blob, what));

    const STREAM_CHUNK = 65536;

    class Blob {
        constructor(parts = undefined, options = undefined) {
            let made = options;
            if (parts !== HANDLE) {
                const list = parts === undefined ? [] : partsOf(parts, 'Blob');
                made = web.blobMake(list, readOptions(options, list, 'Blob'));
            }
            // (A class made from this one has a prototype of its own.)
            if (Object.getPrototypeOf(made) !== new.target.prototype) Object.setPrototypeOf(made, new.target.prototype);
            return made;
        }
        get size() { return sizeOf(this, 'Blob.size'); }
        get type() {
            sizeOf(this, 'Blob.type');
            return web.blobType(this);
        }
        slice(start = undefined, end = undefined, contentType = undefined) {
            const size = sizeOf(this, 'Blob.slice');
            const at = (value) => {
                const n = clamped(value);
                return n < 0 ? Math.max(size + n, 0) : Math.min(n, size);
            };
            const from = start === undefined ? 0 : at(start), to = end === undefined ? size : at(end);
            return web.blobSlice(this, from, Math.max(from, to), contentType === undefined ? '' : typeOf(contentType));
        }
        stream() {
            const size = sizeOf(this, 'Blob.stream');
            let at = 0;
            return new globalThis.ReadableStream({
                type: 'bytes',
                pull: (controller) => {
                    if (at >= size) {
                        controller.close();
                        // (A read into the reader's own buffer waits for an answer.)
                        if (controller.byobRequest) controller.byobRequest.respond(0);
                        return;
                    }
                    const chunk = web.blobRead(this, at, Math.min(at + STREAM_CHUNK, size));
                    // A file on the disk may be shorter than it was.
                    at = chunk.length === 0 ? size : at + chunk.length;
                    if (chunk.length > 0) {
                        controller.enqueue(chunk);
                    } else {
                        controller.error(new DOMException('the file could not be read', 'NotReadableError'));
                    }
                },
            }, { highWaterMark: 0 });
        }
        textStream() {
            sizeOf(this, 'Blob.textStream');
            return Blob.prototype.stream.call(this).pipeThrough(new globalThis.TextDecoderStream());
        }
        async text() { return web.decodeUtf8(bytesOf(this, 'Blob.text'), false, false); }
        async arrayBuffer() { return bytesOf(this, 'Blob.arrayBuffer').buffer; }
        async bytes() { return bytesOf(this, 'Blob.bytes'); }
    }
    expose(Blob);

    // One of what a File has over a Blob.
    function fileFact(file, index, what) {
        const facts = web.fileFacts(file);
        if (facts === null) throw new TypeError(`${what}: not called on a File`);
        return facts[index];
    }

    class File extends Blob {
        constructor(bits, name, options = undefined) {
            needArgs(arguments, 2, 'File');
            const list = partsOf(bits, 'File');
            const fileName = `${name}`;
            const type = readOptions(options, list, 'File');
            // (webkitRelativePath is no page's to give, but a host's: a file
            // of a dropped folder, or a clone of one.)
            const { lastModified, webkitRelativePath } = dictionary(options, 'File');
            const time = lastModified === undefined ? Date.now() : Math.trunc(Number(lastModified));
            super(HANDLE, web.fileMake(list, type, fileName, Number.isFinite(time) ? time + 0 : 0,
                webkitRelativePath === undefined ? '' : `${webkitRelativePath}`));
        }
        get name() { return fileFact(this, 0, 'File.name'); }
        get lastModified() { return fileFact(this, 1, 'File.lastModified'); }
        get webkitRelativePath() { return fileFact(this, 2, 'File.webkitRelativePath'); }
    }
    expose(File);

    // ---- FileReader -------------------------------------------------------------

    if (typeof globalThis.ProgressEvent !== 'function') {
        expose(class ProgressEvent extends globalThis.Event {
            #lengthComputable;
            #loaded;
            #total;
            constructor(type, init = undefined) {
                super(type, init);
                const { lengthComputable = false, loaded = 0, total = 0 } = dictionary(init, 'ProgressEvent');
                this.#lengthComputable = !!lengthComputable;
                this.#loaded = Number(loaded);
                this.#total = Number(total);
            }
            get lengthComputable() { return this.#lengthComputable; }
            get loaded() { return this.#loaded; }
            get total() { return this.#total; }
        });
    }

    const EMPTY = 0, LOADING = 1, DONE = 2;

    // The encoding readAsText decodes with, but for a byte order mark: the one
    // asked for, the type's charset, or UTF-8.
    function encodingFor(blob, label) {
        const charset = /;\s*charset\s*=\s*"?([^;"]+)/i.exec(web.blobType(blob));
        const found = (label === undefined ? null : web.encodingOf(label)) || (charset && web.encodingOf(charset[1]));
        return (found || web.encodingOf('utf-8'))[0];
    }

    class FileReader extends EventTarget {
        #state = EMPTY;
        #result = null;
        #error = null;
        #run = 0;           // the read going on; another number and its tasks do nothing
        #handlers = {};

        get readyState() { return this.#state; }
        get result() { return this.#result; }
        get error() { return this.#error; }

        #fire(type, loaded, total) {
            this.dispatchEvent(new globalThis.ProgressEvent(type, { lengthComputable: true, loaded, total }));
        }

        // Each event is a task of its own, so that what one's handlers leave
        // to promises is done before the next.
        #read(blob, what, resultOf) {
            if (web.blobSize(blob) < 0) throw new TypeError(`FileReader.${what}: the argument is not a Blob`);
            if (this.#state === LOADING) throw new DOMException(`FileReader.${what}: a read is going on`, 'InvalidStateError');
            this.#state = LOADING;
            this.#result = null;
            this.#error = null;
            const run = ++this.#run, size = web.blobSize(blob);
            const steps = [
                () => this.#fire('loadstart', 0, size),
                () => {
                    this.#state = DONE;
                    try {
                        this.#result = resultOf();
                    } catch (e) {
                        this.#error = e;
                    }
                    this.#fire(this.#error ? 'error' : 'load', this.#error ? 0 : size, size);
                },
                () => this.#fire('loadend', this.#error ? 0 : size, size),
            ];
            if (size > 0) steps.splice(1, 0, () => this.#fire('progress', size, size));
            const next = () => {
                if (run !== this.#run) return;
                const step = steps.shift();
                if (steps.length > 0) web.postTask(next);
                step();
            };
            web.postTask(next);
        }

        readAsArrayBuffer(blob) {
            needArgs(arguments, 1, 'FileReader.readAsArrayBuffer');
            this.#read(blob, 'readAsArrayBuffer', () => bytesOf(blob, 'readAsArrayBuffer').buffer);
        }
        readAsBinaryString(blob) {
            needArgs(arguments, 1, 'FileReader.readAsBinaryString');
            this.#read(blob, 'readAsBinaryString', () => web.blobBinary(blob));
        }
        readAsText(blob, encoding = undefined) {
            needArgs(arguments, 1, 'FileReader.readAsText');
            const label = encoding === undefined ? undefined : `${encoding}`;
            this.#read(blob, 'readAsText', () => web.blobText(blob, encodingFor(blob, label)));
        }
        readAsDataURL(blob) {
            needArgs(arguments, 1, 'FileReader.readAsDataURL');
            this.#read(blob, 'readAsDataURL', () => `data:${web.blobType(blob) || 'application/octet-stream'};base64,${web.blobBase64(blob)}`);
        }
        abort() {
            if (this.#state !== LOADING) {
                this.#result = null;
                return;
            }
            ++this.#run;
            this.#state = DONE;
            this.#result = null;
            this.#error = new DOMException('the read was aborted', 'AbortError');
            this.#fire('abort', 0, 0);
            if (this.#state !== LOADING) this.#fire('loadend', 0, 0);
        }

        // An on<type> handler is a listener from when it is first set, which
        // calls the one set when the event fires.
        static {
            for (const type of ['loadstart', 'progress', 'load', 'abort', 'error', 'loadend']) {
                Object.defineProperty(FileReader.prototype, 'on' + type, {
                    get() { return this.#handlers[type] ?? null; },
                    set(handler) {
                        const known = type in this.#handlers;
                        this.#handlers[type] = typeof handler === 'function' ? handler : null;
                        if (known || typeof handler !== 'function') return;
                        this.addEventListener(type, (event) => {
                            const now = this.#handlers[type];
                            if (now) now.call(this, event);
                        });
                    },
                    enumerable: true, configurable: true,
                });
            }
        }
    }
    constants(FileReader, { EMPTY, LOADING, DONE });
    expose(FileReader);
})();
