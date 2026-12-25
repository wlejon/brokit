// FormData (the XMLHttpRequest Standard), and multipart/form-data both ways,
// which fetch_body.js reads and writes bodies with (__brokit_web.multipart).
// Installed over a runtime's own FormData (bronze's builtin) too: it takes
// this Blob and File, which another FormData does not know as such.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { expose, iterable, usv, needArgs } = web.idl;
    const { Blob, File } = globalThis;

    // ---- the entries of a form -------------------------------------------------

    const tagOf = (element) => String((element && element.tagName) || '').toUpperCase();
    const isSubmitButton = (element) => {
        const tag = tagOf(element), type = String(element.type || '').toLowerCase();
        return tag === 'BUTTON' ? type !== 'reset' && type !== 'button' : tag === 'INPUT' && (type === 'submit' || type === 'image');
    };

    // The inputs, by type, that submit their direction under their `dirname`.
    const directed = ['hidden', 'text', 'search', 'tel', 'url', 'email', 'password', 'submit', 'reset', 'button', ''];

    function entriesOfForm(form, submitter) {
        const list = [], add = (name, value) => list.push([usv(name), typeof value === 'string' ? usv(value) : value]);
        const elements = Array.from(form.elements || []);
        // (form.elements leaves image buttons out; the one pressed is in its
        // place in the document.)
        if (submitter && tagOf(submitter) === 'INPUT' && !elements.includes(submitter)) {
            const after = typeof submitter.compareDocumentPosition !== 'function' ? -1
                : elements.findIndex((c) => c && (submitter.compareDocumentPosition(c) & 4) !== 0);
            elements.splice(after < 0 ? elements.length : after, 0, submitter);
        }
        for (const c of elements) {
            if (!c) continue;
            // (Its own attribute's doing, or a <fieldset>'s.)
            if (typeof c.matches === 'function' && c.matches(':disabled')) continue;
            // A form-associated custom element says itself what it submits.
            const contribute = c[Symbol.for('brokit.formEntries')];
            const own = typeof contribute === 'function' ? contribute.call(c) : null;
            if (own) {
                for (const entry of own) add(entry.name, entry.value);
                continue;
            }
            const tag = tagOf(c), type = String(c.type || '').toLowerCase();
            if (c.disabled || tag === 'FIELDSET' || tag === 'OBJECT' || tag === 'OUTPUT') continue;
            if (typeof c.closest === 'function' && c.closest('datalist')) continue;
            const name = c.name || (c.getAttribute && c.getAttribute('name')) || '';
            if (tag === 'INPUT' && type === 'image') {
                if (c !== submitter) continue;
                // (Where it was clicked, of a host that knows.)
                const clicked = c[Symbol.for('brokit.clickPoint')];
                const at = typeof clicked === 'function' ? clicked.call(c) : { x: 0, y: 0 };
                add(name ? `${name}.x` : 'x', `${at.x}`);
                add(name ? `${name}.y` : 'y', `${at.y}`);
                continue;
            }
            if (name === '') continue;
            if (tag === 'BUTTON' || (tag === 'INPUT' && (type === 'submit' || type === 'button' || type === 'reset'))) {
                if (c !== submitter) continue;
                add(name, `${c.value ?? ''}`);
            } else if (tag === 'INPUT' && type === 'hidden' && name.toLowerCase() === '_charset_') {
                add(name, 'UTF-8');
            } else if (tag === 'SELECT') {
                const options = c.options || c.children || [];
                for (let j = 0; j < options.length; ++j) {
                    const o = options[j], group = o && o.parentNode;
                    if (tagOf(o) !== 'OPTION' || !o.selected || o.disabled) continue;
                    if (!(tagOf(group) === 'OPTGROUP' && group.disabled)) add(name, `${o.value ?? o.textContent ?? ''}`);
                }
            } else if (tag === 'INPUT' && (type === 'checkbox' || type === 'radio')) {
                if (c.checked) add(name, `${c.value || (c.hasAttribute && c.hasAttribute('value') ? '' : 'on')}`);
            } else if (tag === 'INPUT' && type === 'file') {
                const files = c.files || [];
                if (files.length === 0) add(name, new File([], '', { type: 'application/octet-stream' }));
                for (let j = 0; j < files.length; ++j) add(name, files[j]);
            } else if (tag === 'INPUT' || tag === 'TEXTAREA') {
                add(name, `${c.value ?? ''}`);
            }
            if (tag === 'TEXTAREA' || (tag === 'INPUT' && directed.includes(type))) {
                const dirname = (c.getAttribute && c.getAttribute('dirname')) || '';
                if (dirname !== '') add(dirname, typeof c.matches === 'function' && c.matches(':dir(rtl)') ? 'rtl' : 'ltr');
            }
        }
        return list;
    }

    // ---- FormData ----------------------------------------------------------------

    // An entry's value: a string, or a File.
    function valueOf(value, args, what) {
        if (!(value instanceof Blob)) {
            if (args.length > 2 && args[2] !== undefined) throw new TypeError(`${what}: a file name, and a value that is not a Blob`);
            return usv(value);
        }
        const filename = args.length > 2 && args[2] !== undefined ? usv(args[2]) : undefined;
        if (value instanceof File) {
            return filename === undefined ? value
                : new File([value], filename, { type: value.type, lastModified: value.lastModified });
        }
        return new File([value], filename === undefined ? 'blob' : filename, { type: value.type });
    }

    let listOf;     // a FormData's entries, [name, value] each
    const constructing = new WeakSet();     // the forms whose entries are being gathered

    // A form's entries, which listeners of its `formdata` event may change.
    function gather(form, submitter) {
        if (constructing.has(form)) {
            throw new globalThis.DOMException("FormData: the form's entries are being gathered already", 'InvalidStateError');
        }
        constructing.add(form);
        try {
            const data = new FormData(), list = listOf(data);
            for (const entry of entriesOfForm(form, submitter)) list.push(entry);
            const Event = globalThis.FormDataEvent;
            if (typeof Event === 'function' && typeof form.dispatchEvent === 'function') {
                form.dispatchEvent(new Event('formdata', { formData: data, bubbles: true }));
            }
            return list.slice();
        } finally {
            constructing.delete(form);
        }
    }

    class FormData {
        #list = [];
        static { listOf = (value) => (typeof value === 'object' && value !== null && #list in value ? value.#list : undefined); }

        constructor(form = undefined, submitter = null) {
            if (form === undefined) return;
            if (tagOf(form) !== 'FORM') throw new TypeError('FormData: the argument is not an HTMLFormElement');
            if (submitter !== null && submitter !== undefined) {
                if (tagOf(submitter) === '' || !isSubmitButton(submitter)) {
                    throw new TypeError('FormData: the submitter is not a submit button');
                }
                if (submitter.form !== form) throw new globalThis.DOMException("FormData: the submitter is not the form's", 'NotFoundError');
            }
            this.#list = gather(form, submitter);
        }
        append(name, value) {
            this.#list;
            needArgs(arguments, 2, 'FormData.append');
            name = usv(name);
            this.#list.push([name, valueOf(value, arguments, 'FormData.append')]);
        }
        delete(name) {
            this.#list;
            needArgs(arguments, 1, 'FormData.delete');
            name = usv(name);
            const list = this.#list;
            for (let i = list.length - 1; i >= 0; --i) if (list[i][0] === name) list.splice(i, 1);
        }
        get(name) {
            this.#list;
            needArgs(arguments, 1, 'FormData.get');
            name = usv(name);
            const found = this.#list.find((entry) => entry[0] === name);
            return found ? found[1] : null;
        }
        getAll(name) {
            this.#list;
            needArgs(arguments, 1, 'FormData.getAll');
            name = usv(name);
            return this.#list.filter((entry) => entry[0] === name).map((entry) => entry[1]);
        }
        has(name) {
            this.#list;
            needArgs(arguments, 1, 'FormData.has');
            name = usv(name);
            return this.#list.some((entry) => entry[0] === name);
        }
        set(name, value) {
            this.#list;
            needArgs(arguments, 2, 'FormData.set');
            name = usv(name);
            const entry = [name, valueOf(value, arguments, 'FormData.set')];
            const list = this.#list, first = list.findIndex((e) => e[0] === name);
            if (first < 0) { list.push(entry); return; }
            list[first] = entry;
            for (let i = list.length - 1; i > first; --i) if (list[i][0] === name) list.splice(i, 1);
        }
        static { iterable(FormData, (form) => form.#list); }
    }

    // ---- multipart/form-data -------------------------------------------------------

    const CRLF = '\r\n';
    const lines = (text) => text.replace(/\r\n|\r|\n/g, CRLF);
    const escapeName = (text) => text.replace(/\n/g, '%0A').replace(/\r/g, '%0D').replace(/"/g, '%22');
    const unescapeName = (text) => text.replace(/%0A/gi, '\n').replace(/%0D/gi, '\r').replace(/%22/g, '"');

    function newBoundary() {
        const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
        let boundary = '----brokit';
        for (let i = 0; i < 24; ++i) boundary += chars[Math.floor(Math.random() * chars.length)];
        return boundary;
    }

    // The pieces of a body, in order: bytes, and Files to be read.
    function piecesOf(form, boundary) {
        const pieces = [];
        for (const [name, value] of listOf(form)) {
            const head = `--${boundary}${CRLF}Content-Disposition: form-data; name="${escapeName(lines(name))}"`;
            if (typeof value === 'string') {
                pieces.push(web.encode(`${head}${CRLF}${CRLF}${lines(value)}${CRLF}`));
            } else {
                pieces.push(web.encode(`${head}; filename="${escapeName(value.name)}"${CRLF}` +
                    `Content-Type: ${value.type || 'application/octet-stream'}${CRLF}${CRLF}`), value, web.encode(CRLF));
            }
        }
        pieces.push(web.encode(`--${boundary}--${CRLF}`));
        return pieces;
    }

    function find(bytes, what, from) {
        for (let i = bytes.indexOf(what[0], from); i >= 0 && i + what.length <= bytes.length; i = bytes.indexOf(what[0], i + 1)) {
            let n = 1;
            while (n < what.length && bytes[i + n] === what[n]) ++n;
            if (n === what.length) return i;
        }
        return -1;
    }
    const startsAt = (bytes, what, at) => at + what.length <= bytes.length && what.every((b, i) => bytes[at + i] === b);

    // A FormData of a body's bytes; a TypeError for one that is not such a body.
    function parse(bytes, boundary) {
        const fail = (why) => { throw new TypeError(`formData: ${why}`); };
        const ascii = (text) => web.encode(text), text = (from, to) => web.decodeUtf8(bytes.slice(from, to), false, true);
        const dashes = ascii(`--${boundary}`), end = ascii(CRLF), next = ascii(`${CRLF}--${boundary}`);
        const form = new FormData(), list = listOf(form);
        let at = 0;
        while (startsAt(bytes, end, at)) at += 2;
        if (!startsAt(bytes, dashes, at)) fail('the body does not start with the boundary');
        for (;;) {
            at += dashes.length;
            if (bytes[at] === 0x2D && bytes[at + 1] === 0x2D) return form;
            while (bytes[at] === 0x20 || bytes[at] === 0x09) ++at;
            if (!startsAt(bytes, end, at)) fail('no line end after a boundary');
            at += 2;
            let name = null, filename = null, type = null;
            while (!startsAt(bytes, end, at)) {
                const stop = find(bytes, end, at);
                if (stop < 0) fail("a part's headers do not end");
                const line = text(at, stop), colon = line.indexOf(':');
                if (colon < 0) fail(`'${line}' is no header`);
                const key = line.slice(0, colon).trim().toLowerCase(), value = line.slice(colon + 1).trim();
                if (key === 'content-disposition') {
                    if (!/^form-data\s*(;|$)/i.test(value)) fail('a part that is not form-data');
                    const given = (what) => {
                        const m = new RegExp(`;\\s*${what}=(?:"([^"]*)"|([^\\s;]+))`, 'i').exec(value);
                        return m ? unescapeName(m[1] ?? m[2]) : null;
                    };
                    name = given('name');
                    filename = given('filename');
                } else if (key === 'content-type') {
                    type = value;
                }
                at = stop + 2;
            }
            at += 2;
            if (name === null) fail('a part with no name');
            // (The line end before the next boundary may be the headers' own.)
            const stop = startsAt(bytes, dashes, at) ? at - 2 : find(bytes, next, at);
            if (stop < 0) fail('a part does not end');
            const to = Math.max(stop, at);
            list.push([name.toWellFormed(), filename === null ? text(at, to)
                : new File([bytes.slice(at, to)], filename, { type: type === null ? 'text/plain' : type })]);
            at = stop + 2;
        }
    }

    // All pieces as one Uint8Array, for a caller that wants the bytes alone.
    async function serialize(form) {
        const boundary = newBoundary();
        const bytes = await new Blob(piecesOf(form, boundary)).arrayBuffer();
        return { body: new Uint8Array(bytes), contentType: `multipart/form-data; boundary=${boundary}` };
    }

    expose(FormData);
    Object.defineProperty(FormData, '_serialize', { value: serialize, configurable: true });
    web.multipart = { newBoundary, piecesOf, parse, isForm: (value) => listOf(value) !== undefined, append: (form, pair) => listOf(form).push(pair) };
})();
