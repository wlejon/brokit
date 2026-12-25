// URL and URLSearchParams (the URL Standard). The parser is url_parser.cpp.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { expose, iterable, usv, pairsOf, needArgs } = web.idl;

    const decode = (s) => (/[%+]/.test(s) ? web.formDecode(s) : s);
    const encode = (s) => (/^[A-Za-z0-9*._-]*$/.test(s) ? s : web.formEncode(s));

    // The application/x-www-form-urlencoded parser and serializer.
    function parseForm(text) {
        const list = [];
        for (const part of text.split('&')) {
            if (part === '') continue;
            const eq = part.indexOf('=');
            list.push(eq < 0 ? [decode(part), ''] : [decode(part.slice(0, eq)), decode(part.slice(eq + 1))]);
        }
        return list;
    }
    const serializeForm = (list) => list.map(([name, value]) => `${encode(name)}=${encode(value)}`).join('&');
    web.form = { parse: parseForm, serialize: serializeForm };

    let listOf, bind;   // into URLSearchParams, for URL

    class URLSearchParams {
        #list = [];
        #changed = null;    // tells the URL it is the query of

        static {
            listOf = (params, list) => { params.#list = list; };
            bind = (params, changed) => { params.#changed = changed; };
        }
        constructor(init = '') {
            if ((typeof init === 'object' && init !== null) || typeof init === 'function') {
                this.#list = pairsOf(init, 'URLSearchParams', usv, usv);
            } else {
                init = usv(init);
                this.#list = parseForm(init[0] === '?' ? init.slice(1) : init);
            }
        }
        #update() { if (this.#changed) this.#changed(serializeForm(this.#list)); }

        get size() { return this.#list.length; }
        append(name, value) {
            this.#list;
            needArgs(arguments, 2, 'URLSearchParams.append');
            name = usv(name);
            this.#list.push([name, usv(value)]);
            this.#update();
        }
        delete(name, value = undefined) {
            this.#list;
            needArgs(arguments, 1, 'URLSearchParams.delete');
            name = usv(name);
            if (value !== undefined) value = usv(value);
            // (In place: an iterator walks this list.)
            const list = this.#list;
            for (let i = list.length - 1; i >= 0; --i) {
                if (list[i][0] === name && (value === undefined || list[i][1] === value)) list.splice(i, 1);
            }
            this.#update();
        }
        get(name) {
            this.#list;
            needArgs(arguments, 1, 'URLSearchParams.get');
            name = usv(name);
            const found = this.#list.find((pair) => pair[0] === name);
            return found ? found[1] : null;
        }
        getAll(name) {
            this.#list;
            needArgs(arguments, 1, 'URLSearchParams.getAll');
            name = usv(name);
            return this.#list.filter((pair) => pair[0] === name).map((pair) => pair[1]);
        }
        has(name, value = undefined) {
            this.#list;
            needArgs(arguments, 1, 'URLSearchParams.has');
            name = usv(name);
            if (value !== undefined) value = usv(value);
            return this.#list.some((pair) => pair[0] === name && (value === undefined || pair[1] === value));
        }
        set(name, value) {
            this.#list;
            needArgs(arguments, 2, 'URLSearchParams.set');
            name = usv(name);
            value = usv(value);
            const list = this.#list, first = list.findIndex((pair) => pair[0] === name);
            if (first < 0) {
                list.push([name, value]);
            } else {
                list[first] = [name, value];
                for (let i = list.length - 1; i > first; --i) if (list[i][0] === name) list.splice(i, 1);
            }
            this.#update();
        }
        sort() {
            this.#list.sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
            this.#update();
        }
        toString() { return serializeForm(this.#list); }

        static { iterable(URLSearchParams, (params) => params.#list); }
    }

    // What the native parser gives: the URL's parts, a line each.
    const HREF = 0, ORIGIN = 1, PROTOCOL = 2, USERNAME = 3, PASSWORD = 4, HOST = 5, HOSTNAME = 6, PORT = 7,
        PATHNAME = 8, SEARCH = 9, HASH = 10;

    function parsed(url, base) {
        const parts = web.urlParse(url, base);
        return parts === null ? null : parts.split('\n');
    }

    class URL {
        #parts;
        #params = null;

        constructor(url, base = undefined) {
            needArgs(arguments, 1, 'URL');
            url = usv(url);
            if (base !== undefined) base = usv(base);
            this.#parts = parsed(url, base);
            if (this.#parts === null) {
                const error = new TypeError(base === undefined ? `Invalid URL: ${url}` : `Invalid URL: ${url} (with the base ${base})`);
                error.code = 'ERR_INVALID_URL';
                error.input = url;
                throw error;
            }
        }
        #set(part, value) {
            this.#parts = web.urlSet(this.#parts[HREF], part, value).split('\n');
        }

        static parse(url, base = undefined) {
            needArgs(arguments, 1, 'URL.parse');
            url = usv(url);
            if (base !== undefined) base = usv(base);
            return parsed(url, base) === null ? null : new URL(url, base);
        }
        static canParse(url, base = undefined) {
            needArgs(arguments, 1, 'URL.canParse');
            url = usv(url);
            if (base !== undefined) base = usv(base);
            return parsed(url, base) !== null;
        }

        get href() { return this.#parts[HREF]; }
        set href(value) {
            this.#parts;
            value = usv(value);
            const parts = parsed(value, undefined);
            if (parts === null) throw new TypeError(`Invalid URL: ${value}`);
            this.#parts = parts;
            this.#reload();
        }
        get origin() { return this.#parts[ORIGIN]; }
        get protocol() { return this.#parts[PROTOCOL]; }
        set protocol(value) { this.#set('protocol', usv(value)); }
        get username() { return this.#parts[USERNAME]; }
        set username(value) { this.#set('username', usv(value)); }
        get password() { return this.#parts[PASSWORD]; }
        set password(value) { this.#set('password', usv(value)); }
        get host() { return this.#parts[HOST]; }
        set host(value) { this.#set('host', usv(value)); }
        get hostname() { return this.#parts[HOSTNAME]; }
        set hostname(value) { this.#set('hostname', usv(value)); }
        get port() { return this.#parts[PORT]; }
        set port(value) { this.#set('port', usv(value)); }
        get pathname() { return this.#parts[PATHNAME]; }
        set pathname(value) { this.#set('pathname', usv(value)); }
        get search() { return this.#parts[SEARCH]; }
        set search(value) {
            this.#set('search', usv(value));
            this.#reload();
        }
        get hash() { return this.#parts[HASH]; }
        set hash(value) { this.#set('hash', usv(value)); }
        get searchParams() {
            if (!this.#params && this.#parts) {
                this.#params = new URLSearchParams(this.#parts[SEARCH]);
                bind(this.#params, (query) => this.#set('search', query));
            }
            return this.#params;
        }
        #reload() {
            if (this.#params) listOf(this.#params, parseForm(this.#parts[SEARCH].slice(1)));
        }

        toString() { return this.#parts[HREF]; }
        toJSON() { return this.#parts[HREF]; }
    }

    expose(URLSearchParams);
    expose(URL);
})();
