// What Request and Response (fetch_classes.js) are made of: Headers, MIME types
// and bodies (the Fetch and MIME Sniffing Standards). Left on
// __brokit_web.fetch.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { expose, iterable, usv, byteString, pairsOf, needArgs, isBufferSource, bytesOf } = web.idl;
    const { multipart, streams } = web;
    const { Blob, ReadableStream, URLSearchParams } = globalThis;

    // ---- Headers -------------------------------------------------------------------

    const TOKEN = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/;
    const trim = (value) => value.replace(/^[\t\n\r ]+|[\t\n\r ]+$/g, '');

    function headerName(name, what) {
        name = byteString(name, what);
        if (!TOKEN.test(name)) throw new TypeError(`${what}: '${name}' is no header name`);
        return name.toLowerCase();
    }
    function headerValue(value, what) {
        value = trim(byteString(value, what));
        if (/[\0\r\n]/.test(value)) throw new TypeError(`${what}: a header's value has a line end or a zero in it`);
        return value;
    }

    // A list of headers: `items` are [lower-case name, value].
    function get(list, name) {
        const values = list.items.filter((item) => item[0] === name).map((item) => item[1]);
        return values.length === 0 ? null : values.join(', ');
    }
    const has = (list, name) => list.items.some((item) => item[0] === name);
    function change(list, items) { list.items = items; list.sorted = null; }
    function append(list, name, value) { change(list, [...list.items, [name, value]]); }
    // As they are walked: sorted, one of each name but for set-cookie.
    function sorted(list) {
        if (list.sorted) return list.sorted;
        const names = [...new Set(list.items.map((item) => item[0]))].sort();
        return list.sorted = names.flatMap((name) => (name === 'set-cookie'
            ? list.items.filter((item) => item[0] === name).map((item) => [...item]) : [[name, get(list, name)]]));
    }
    const newList = (items = [], immutable = false) => ({ items, immutable, sorted: null });

    let listOf;     // a Headers's list; undefined for anything else
    const INTERNAL = Symbol('headers');

    class Headers {
        #list;
        static { listOf = (value) => (typeof value === 'object' && value !== null && #list in value ? value.#list : undefined); }

        constructor(init = undefined, list = undefined) {
            if (init === INTERNAL) { this.#list = list; return; }
            this.#list = newList();
            if (init !== undefined) fill(this.#list, init);
        }
        static #writable(list, what) {
            if (list.immutable) throw new TypeError(`${what}: these headers cannot be changed`);
            return list;
        }
        append(name, value) {
            this.#list;
            needArgs(arguments, 2, 'Headers.append');
            name = headerName(name, 'Headers.append');
            value = headerValue(value, 'Headers.append');
            append(Headers.#writable(this.#list, 'Headers.append'), name, value);
        }
        delete(name) {
            this.#list;
            needArgs(arguments, 1, 'Headers.delete');
            name = headerName(name, 'Headers.delete');
            const list = Headers.#writable(this.#list, 'Headers.delete');
            if (has(list, name)) change(list, list.items.filter((item) => item[0] !== name));
        }
        get(name) {
            this.#list;
            needArgs(arguments, 1, 'Headers.get');
            return get(this.#list, headerName(name, 'Headers.get'));
        }
        getSetCookie() { return this.#list.items.filter((item) => item[0] === 'set-cookie').map((item) => item[1]); }
        has(name) {
            this.#list;
            needArgs(arguments, 1, 'Headers.has');
            return has(this.#list, headerName(name, 'Headers.has'));
        }
        set(name, value) {
            this.#list;
            needArgs(arguments, 2, 'Headers.set');
            name = headerName(name, 'Headers.set');
            value = headerValue(value, 'Headers.set');
            const list = Headers.#writable(this.#list, 'Headers.set'), first = list.items.findIndex((item) => item[0] === name);
            if (first < 0) { append(list, name, value); return; }
            change(list, list.items.map((item, i) => (i === first ? [name, value] : item)).filter((item, i) => i <= first || item[0] !== name));
        }
        static { iterable(Headers, (headers) => sorted(headers.#list)); }
    }
    function fill(list, init) {
        if (init === null || (typeof init !== 'object' && typeof init !== 'function')) {
            throw new TypeError('Headers: the headers are not an object');
        }
        // (Read whole before any is checked, as a sequence or record is.)
        const pairs = pairsOf(init, 'Headers', (name) => byteString(name, 'Headers'), (value) => byteString(value, 'Headers'));
        for (const [name, value] of pairs) append(list, headerName(name, 'Headers'), headerValue(value, 'Headers'));
    }
    expose(Headers);
    // The headers as the native fetch takes them.
    Object.defineProperty(Headers.prototype, '_toObject', {
        value: function _toObject() {
            const list = listOf(this), out = {};
            for (const [name] of list.items) out[name] = get(list, name);
            return out;
        },
        configurable: true,
    });
    const wrapHeaders = (list) => new Headers(INTERNAL, list);

    // ---- MIME types ------------------------------------------------------------------

    // { essence, parameters: Map }, or null.
    function parseMime(text) {
        text = trim(text);
        const m = /^([^/]+)\/([^;]*)/.exec(text);
        if (!m) return null;
        const subtype = m[2].replace(/[\t\n\r ]+$/, '');
        if (!TOKEN.test(m[1]) || !TOKEN.test(subtype)) return null;
        const parameters = new Map();
        let at = m[0].length;
        while (at < text.length) {
            ++at;   // the ';'
            while (/[\t\n\r ]/.test(text[at] || '')) ++at;
            const start = at;
            while (at < text.length && text[at] !== ';' && text[at] !== '=') ++at;
            const name = text.slice(start, at).toLowerCase();
            if (text[at] !== '=') continue;
            ++at;
            let value = '';
            if (text[at] === '"') {
                for (++at; at < text.length && text[at] !== '"'; ++at) {
                    if (text[at] === '\\' && at + 1 < text.length) ++at;
                    value += text[at];
                }
                while (at < text.length && text[at] !== ';') ++at;
            } else {
                const from = at;
                while (at < text.length && text[at] !== ';') ++at;
                value = text.slice(from, at).replace(/[\t\n\r ]+$/, '');
                if (value === '') continue;
            }
            if (TOKEN.test(name) && /^[\t\x20-\x7E\x80-\xFF]*$/.test(value) && !parameters.has(name)) parameters.set(name, value);
        }
        return { essence: `${m[1]}/${subtype}`.toLowerCase(), parameters };
    }
    function serializeMime({ essence, parameters }) {
        let out = essence;
        for (const [name, value] of parameters) {
            out += `;${name}=${TOKEN.test(value) ? value : `"${value.replace(/["\\]/g, '\\$&')}"`}`;
        }
        return out;
    }
    // The type of a message with these headers, or null.
    function mimeOf(list) {
        const text = get(list, 'content-type');
        if (text === null) return null;
        let mime = null, charset = null;
        for (const part of text.match(/(?:"(?:\\.|[^"\\])*(?:"|$)|[^,"])+/g) || []) {
            const found = parseMime(part);
            if (!found || found.essence === '*/*') continue;
            if (!mime || mime.essence !== found.essence) charset = found.parameters.get('charset') ?? null;
            else if (!found.parameters.has('charset') && charset !== null) found.parameters.set('charset', charset);
            mime = found;
        }
        return mime;
    }

    // ---- bodies ------------------------------------------------------------------------

    // A body is { source, bytes, load, stream, used }: what it was made of; its
    // bytes when they are at hand, else load() for a promise of them; the
    // stream, made when it is asked for; and whether it was read without one.

    function joined(pieces) {
        const out = new Uint8Array(pieces.reduce((n, piece) => n + piece.byteLength, 0));
        let at = 0;
        for (const piece of pieces) {
            out.set(piece, at);
            at += piece.byteLength;
        }
        return out;
    }
    const readBlob = async (blob) => new Uint8Array(await blob.arrayBuffer());
    const newBody = (source, { bytes = null, load = null, stream = null } = {}) => ({ source, bytes, load, stream, used: false });

    // [body, content type or null] of a BodyInit.
    function extract(init) {
        const record = streams.readableOf(init);
        if (record) {
            if (record.reader) throw new TypeError('the stream given as a body is locked');
            if (record.disturbed) throw new TypeError('the stream given as a body has been read from');
            return [newBody(init, { stream: init }), null];
        }
        if (init instanceof Blob) return [newBody(init, { load: () => readBlob(init) }), init.type === '' ? null : init.type];
        if (isBufferSource(init)) return [newBody(init, { bytes: bytesOf(init) }), null];
        if (multipart.isForm(init)) {
            const boundary = multipart.newBoundary(), pieces = multipart.piecesOf(init, boundary);
            const type = `multipart/form-data; boundary=${boundary}`;
            if (!pieces.some((piece) => piece instanceof Blob)) return [newBody(init, { bytes: joined(pieces) }), type];
            const load = async () => joined(await Promise.all(pieces.map((p) => (p instanceof Blob ? readBlob(p) : p))));
            return [newBody(init, { load }), type];
        }
        if (init instanceof URLSearchParams) {
            return [newBody(init, { bytes: web.encode(init.toString()) }), 'application/x-www-form-urlencoded;charset=UTF-8'];
        }
        const text = usv(init);
        return [newBody(text, { bytes: web.encode(text) }), 'text/plain;charset=UTF-8'];
    }

    function streamOf(body) {
        if (!body.stream) {
            body.stream = new ReadableStream({
                type: 'bytes',
                async pull(controller) {
                    const bytes = body.bytes ? body.bytes.slice() : await body.load();
                    if (bytes.byteLength > 0) controller.enqueue(bytes);
                    controller.close();
                    if (controller.byobRequest) controller.byobRequest.respond(0);
                },
            });
            if (body.used) streams.readableStreamCancel(streams.readableOf(body.stream), undefined);
        }
        return body.stream;
    }
    const isUsed = (body) => body !== null && (body.used || (body.stream !== null && streams.isDisturbed(body.stream)));
    const isUnusable = (body) => isUsed(body) || (body !== null && body.stream !== null && body.stream.locked);

    // All the bytes; the body is used then.
    async function consume(body) {
        if (body === null) return new Uint8Array(0);
        if (!body.stream) {
            body.used = true;
            return body.bytes ? body.bytes.slice() : body.load();
        }
        const reader = body.stream.getReader(), pieces = [];
        for (;;) {
            const { value, done } = await reader.read();
            if (done) return pieces.length === 1 ? pieces[0] : joined(pieces);
            if (!(value instanceof Uint8Array)) {
                const error = new TypeError('a chunk of the body is not a Uint8Array');
                reader.cancel(error).catch(() => {});
                throw error;
            }
            pieces.push(value);
        }
    }
    // A body of the same bytes, both to be read.
    function cloneBody(body) {
        if (body === null) return null;
        if (!body.stream) return newBody(body.source, body);
        const [one, two] = streams.tee(streams.readableOf(body.stream), true);
        body.stream = one;
        return newBody(body.source === null ? null : two, { stream: two });
    }
    // The body moved out of its owner, which has used it then.
    function takeBody(body) {
        if (!body.stream) {
            const taken = newBody(body.source, body);
            body.used = true;
            return taken;
        }
        const through = new globalThis.TransformStream();
        return newBody(body.source, { stream: body.stream.pipeThrough(through) });
    }

    const buffer = (bytes) => (bytes.byteLength === bytes.buffer.byteLength ? bytes.buffer : bytes.slice().buffer);
    const text = (bytes) => web.decodeUtf8(bytes, false, false);
    const makers = {
        arrayBuffer: (bytes) => buffer(bytes),
        blob: (bytes, mime) => new Blob([bytes], { type: mime ? serializeMime(mime) : '' }),
        bytes: (bytes) => new Uint8Array(buffer(bytes)),
        formData(bytes, mime) {
            const essence = mime ? mime.essence : '';
            if (essence === 'multipart/form-data') {
                const boundary = mime.parameters.get('boundary');
                if (boundary === undefined) throw new TypeError('formData: the content type has no boundary');
                return multipart.parse(bytes, boundary);
            }
            if (essence !== 'application/x-www-form-urlencoded') {
                throw new TypeError(`formData: a body of the type '${essence}' is not a form's`);
            }
            const form = new globalThis.FormData();
            for (const pair of web.form.parse(web.decodeUtf8(bytes, false, true))) multipart.append(form, pair);
            return form;
        },
        json: (bytes) => JSON.parse(text(bytes)),
        text,
    };

    // The Body mixin; `recordOf(this)` is { headers, body }, `headers` a list.
    function addBody(Class, recordOf) {
        const own = (self, member) => {
            const record = recordOf(self);
            if (!record) throw new TypeError(`${Class.name}.${member}: not a ${Class.name}`);
            return record;
        };
        const members = {
            get body() {
                const { body } = own(this, 'body');
                return body === null ? null : streamOf(body);
            },
            get bodyUsed() { return isUsed(own(this, 'bodyUsed').body); },
        };
        for (const [name, make] of Object.entries(makers)) {
            // (The checks are made at the call, and answered by the promise.)
            members[name] = {
                async [name]() {
                    const record = own(this, name);
                    if (isUnusable(record.body)) throw new TypeError(`${Class.name}.${name}: the body has been read, or is locked`);
                    return make(await consume(record.body), mimeOf(record.headers));
                },
            }[name];
        }
        Object.defineProperties(Class.prototype, Object.getOwnPropertyDescriptors(members));
    }

    web.fetch = {
        TOKEN, listOf, newList, wrapHeaders, fill, get, has, append,
        extract, newBody, isUnusable, consume, cloneBody, takeBody, addBody,
    };
})();
