// Request, Response and fetch (the Fetch Standard) over the native fetch
// (fetch.cpp). Headers and bodies are fetch_body.js's.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { expose, usv, byteString, needArgs, dictionary } = web.idl;
    const { streams } = web;
    const {
        TOKEN, listOf, newList, wrapHeaders, fill, has, append, extract, newBody, isUnusable, consume, cloneBody, takeBody, addBody,
    } = web.fetch;
    const { AbortSignal, AbortController, Blob } = globalThis;
    const INTERNAL = Symbol('fetch');

    // ---- URLs ------------------------------------------------------------------

    // What a relative URL is relative to: the document, or a worker's script.
    // Undefined where there is neither (brokit by itself), and a relative URL is
    // a file's path there.
    function baseUrl() {
        const { document, location } = globalThis;
        const base = (document && document.baseURI) || (location && location.href);
        // (Nothing is relative to about:blank.)
        return base && web.urlParse('x', base) !== null ? base : undefined;
    }

    // { url, given }: the URL a request has, and what the native fetch is given.
    // A path from the root ("/lib/x", a mounted folder's) or of a drive goes to
    // it as it was written.
    function resolve(input, what) {
        const local = /^[A-Za-z]:[\\/]/.test(input);
        const base = baseUrl();
        const bad = () => new TypeError(`${what}: '${input}' is no URL`);
        const relative = local || web.urlParse(input) === null;
        if (relative && (local || base === undefined)) {
            if (!local && /^[A-Za-z][A-Za-z0-9+.-]*:\/\//.test(input)) throw bad();
            return { url: input, given: input, blob: null };
        }
        const parts = web.urlParse(input, relative ? base : undefined);
        if (parts === null) throw bad();
        const [url, , , username, password] = parts.split('\n');
        if (username !== '' || password !== '') throw new TypeError(`${what}: '${input}' has credentials in it`);
        // (From a page at the top, what it wrote is a path from the app's folder.)
        const asWritten = relative && /^bro:/.test(base) && (input[0] === '/' || /^bro:\/\/[^/]*\/[^/]*$/.test(base.replace(/[?#].*$/, '')));
        const given = asWritten ? input : withoutHash(url);
        // (A blob: URL is the Blob it is now, though it be revoked after.)
        return { url, given, blob: isBlobUrl(url) ? web.objectUrls.blobAt(given) : null };
    }
    const isBlobUrl = (url) => url.startsWith('blob:');
    const withoutHash = (url) => (url.includes('#') ? url.slice(0, url.indexOf('#')) : url);

    // ---- Response ----------------------------------------------------------------

    const NULL_BODY = [101, 103, 204, 205, 304];
    let responseOf;     // a Response's record; undefined for anything else

    const newResponse = (record) => new Response(INTERNAL, {
        type: 'default', url: '', status: 200, statusText: '', headers: newList(), redirected: false, body: null, wrapper: null, ...record,
    });

    // [body, type] of `body`, set on the record as an init asks.
    function initResponse(record, init, [body, type], what) {
        const { status, statusText, headers, url } = dictionary(init, what);
        if (status !== undefined) {
            const n = Math.trunc(Number(status)) & 0xFFFF;
            if (n < 200 || n > 599) throw new RangeError(`${what}: the status ${status} is not from 200 to 599`);
            record.status = n;
        }
        if (statusText !== undefined) {
            record.statusText = byteString(statusText, what);
            if (/[^\t\x20-\x7E\x80-\xFF]/.test(record.statusText)) throw new TypeError(`${what}: '${statusText}' is no status text`);
        }
        if (headers !== undefined) fill(record.headers, headers);
        // (A host's own: a response it kept, or that a service worker made.)
        if (url !== undefined) record.url = `${url}`;
        if (body === null) return;
        if (NULL_BODY.includes(record.status)) throw new TypeError(`${what}: a response with the status ${record.status} has no body`);
        record.body = body;
        if (type !== null && !has(record.headers, 'content-type')) append(record.headers, 'content-type', type);
    }

    class Response {
        #record;
        static { responseOf = (value) => (typeof value === 'object' && value !== null && #record in value ? value.#record : undefined); }

        constructor(body = null, init = undefined) {
            if (body === INTERNAL) { this.#record = init; return; }
            this.#record = { type: 'default', url: '', status: 200, statusText: '', headers: newList(), redirected: false, body: null, wrapper: null };
            dictionary(init, 'Response');
            initResponse(this.#record, init, body === null ? [null, null] : extract(body), 'Response');
        }
        static error() { return newResponse({ type: 'error', status: 0, headers: newList([], true) }); }
        static redirect(url, status = 302) {
            needArgs(arguments, 1, 'Response.redirect');
            url = usv(url);
            const n = Math.trunc(Number(status)) & 0xFFFF, parts = web.urlParse(url, baseUrl());
            if (parts === null) throw new TypeError(`Response.redirect: '${url}' is no URL`);
            if (![301, 302, 303, 307, 308].includes(n)) throw new RangeError(`Response.redirect: ${status} is no redirect's status`);
            return newResponse({ status: n, headers: newList([['location', parts.split('\n')[0]]], true) });
        }
        static json(data, init = undefined) {
            needArgs(arguments, 1, 'Response.json');
            const text = JSON.stringify(data);
            if (text === undefined) throw new TypeError('Response.json: the value has no JSON');
            const response = newResponse({});
            initResponse(responseOf(response), init, [extract(text)[0], 'application/json'], 'Response.json');
            return response;
        }
        get type() { return this.#record.type; }
        get url() { return withoutHash(this.#record.url); }
        get redirected() { return this.#record.redirected; }
        get status() { return this.#record.status; }
        get ok() { return this.#record.status >= 200 && this.#record.status < 300; }
        get statusText() { return this.#record.statusText; }
        get headers() { return this.#record.wrapper ??= wrapHeaders(this.#record.headers); }
        clone() {
            const record = this.#record;
            if (isUnusable(record.body)) throw new TypeError('Response.clone: the body has been read, or is locked');
            return newResponse({
                ...record, headers: newList(record.headers.items, record.headers.immutable), body: cloneBody(record.body), wrapper: null,
            });
        }
        static { addBody(Response, responseOf); }
    }
    expose(Response);

    // ---- Request -------------------------------------------------------------------

    const REFERRER_POLICIES = ['', 'no-referrer', 'no-referrer-when-downgrade', 'same-origin', 'origin', 'strict-origin',
        'origin-when-cross-origin', 'strict-origin-when-cross-origin', 'unsafe-url'];
    const ENUMS = {
        mode: ['navigate', 'same-origin', 'no-cors', 'cors'],
        credentials: ['omit', 'same-origin', 'include'],
        cache: ['default', 'no-store', 'reload', 'no-cache', 'force-cache', 'only-if-cached'],
        redirect: ['follow', 'error', 'manual'],
        referrerPolicy: REFERRER_POLICIES,
        duplex: ['half'],
        priority: ['high', 'low', 'auto'],
    };
    const DEFAULTS = {
        method: 'GET', mode: 'cors', credentials: 'same-origin', cache: 'default', redirect: 'follow', referrerPolicy: '',
        referrer: 'about:client', integrity: '', keepalive: false, body: null, wrapper: null,
    };

    function methodOf(value) {
        const method = byteString(value, 'Request');
        if (!TOKEN.test(method)) throw new TypeError(`Request: '${method}' is no method`);
        const upper = method.toUpperCase();
        if (['CONNECT', 'TRACE', 'TRACK'].includes(upper)) throw new TypeError(`Request: the method ${upper} is forbidden`);
        return ['DELETE', 'GET', 'HEAD', 'OPTIONS', 'POST', 'PUT'].includes(upper) ? upper : method;
    }
    function referrerOf(value) {
        const referrer = usv(value);
        if (referrer === '') return 'no-referrer';
        const parts = web.urlParse(referrer, baseUrl());
        if (parts === null) throw new TypeError(`Request: the referrer '${referrer}' is no URL`);
        const url = parts.split('\n')[0];
        return url === 'about:client' ? url : withoutHash(url);
    }
    // A signal of the request's own, which follows the one given.
    const following = (signal) => (signal ? AbortSignal.any([signal]) : new AbortController().signal);

    let requestOf;      // a Request's record; undefined for anything else

    class Request {
        #record;
        static { requestOf = (value) => (typeof value === 'object' && value !== null && #record in value ? value.#record : undefined); }

        constructor(input, init = undefined) {
            if (input === INTERNAL) { this.#record = init; return; }
            needArgs(arguments, 1, 'Request');
            init = dictionary(init, 'Request');
            const from = requestOf(input);
            const record = from ? { ...from, body: null, wrapper: null } : { ...DEFAULTS, ...resolve(usv(input), 'Request') };
            // (A host's own: the same request, of another URL.)
            if (from && init.url !== undefined) Object.assign(record, resolve(usv(init.url), 'Request'));

            const given = {};
            for (const [name, values] of Object.entries(ENUMS)) {
                if (init[name] === undefined) continue;
                given[name] = `${init[name]}`;
                if (!values.includes(given[name])) throw new TypeError(`Request: '${given[name]}' is no ${name}`);
            }
            const { body, headers, integrity, keepalive, method, referrer, signal, window } = init;
            if (window !== undefined && window !== null) throw new TypeError('Request: window can only be null');
            if (given.mode === 'navigate') throw new TypeError("Request: the mode cannot be 'navigate'");
            if (referrer !== undefined) record.referrer = referrerOf(referrer);
            for (const name of ['mode', 'credentials', 'cache', 'redirect', 'referrerPolicy']) if (given[name] !== undefined) record[name] = given[name];
            if (record.cache === 'only-if-cached' && record.mode !== 'same-origin') {
                throw new TypeError("Request: 'only-if-cached' needs the mode 'same-origin'");
            }
            if (integrity !== undefined) record.integrity = `${integrity}`;
            if (keepalive !== undefined) record.keepalive = !!keepalive;
            if (method !== undefined) record.method = methodOf(method);
            let follow = from ? from.signal : null;
            if (signal !== undefined) {
                if (signal !== null && !(signal instanceof AbortSignal)) throw new TypeError('Request: signal is not an AbortSignal');
                follow = signal;
            }
            record.signal = following(follow);
            if (record.mode === 'no-cors' && !['GET', 'HEAD', 'POST'].includes(record.method)) {
                throw new TypeError(`Request: the method ${record.method} cannot be sent with the mode 'no-cors'`);
            }
            record.headers = newList(from ? from.headers.items : []);
            if (headers !== undefined) {
                record.headers = newList();
                fill(record.headers, headers);
            }

            const inputBody = from ? from.body : null, hasBody = body !== undefined && body !== null;
            if ((hasBody || inputBody !== null) && (record.method === 'GET' || record.method === 'HEAD')) {
                throw new TypeError(`Request: a ${record.method} has no body`);
            }
            if (hasBody) {
                const [made, type] = extract(body);
                if (made.stream && given.duplex === undefined) throw new TypeError("Request: a stream for a body needs duplex: 'half'");
                record.body = made;
                if (type !== null && !has(record.headers, 'content-type')) append(record.headers, 'content-type', type);
            } else if (inputBody !== null) {
                if (isUnusable(inputBody)) throw new TypeError("Request: the other request's body has been read, or is locked");
                record.body = takeBody(inputBody);
            }
            this.#record = record;
        }
        get method() { return this.#record.method; }
        get url() { return this.#record.url; }
        get headers() { return this.#record.wrapper ??= wrapHeaders(this.#record.headers); }
        get destination() { return this.#record, ''; }
        get referrer() {
            const { referrer } = this.#record;
            return referrer === 'no-referrer' ? '' : referrer;
        }
        get referrerPolicy() { return this.#record.referrerPolicy; }
        get mode() { return this.#record.mode; }
        get credentials() { return this.#record.credentials; }
        get cache() { return this.#record.cache; }
        get redirect() { return this.#record.redirect; }
        get integrity() { return this.#record.integrity; }
        get keepalive() { return this.#record.keepalive; }
        get isReloadNavigation() { return this.#record, false; }
        get isHistoryNavigation() { return this.#record, false; }
        get signal() { return this.#record.signal; }
        get duplex() { return this.#record, 'half'; }
        clone() {
            const record = this.#record;
            if (isUnusable(record.body)) throw new TypeError('Request.clone: the body has been read, or is locked');
            return new Request(INTERNAL, {
                ...record, headers: newList(record.headers.items), body: cloneBody(record.body), signal: following(record.signal), wrapper: null,
            });
        }
        static { addBody(Request, requestOf); }
    }
    expose(Request);
    // For a host that answers fetches: what the body was made of, and the URL
    // as it was written (/lib/x may be a mounted folder's, which the URL does
    // not say).
    Object.defineProperties(Request.prototype, {
        _body: { get() { const { body } = requestOf(this); return body && (body.source ?? body.stream); }, configurable: true },
        _given: { get() { return requestOf(this).given; }, configurable: true },
    });

    // ---- fetch -----------------------------------------------------------------------

    // What fetch_helpers.js makes of a native answer: a stream (or bytes) and
    // the rest. `network.signal` is set below, for a body that is cut off.
    web.fetch.answer = ({ status, statusText, url, headers, stream = null, bytes = null, network = null }) => newResponse({
        type: 'basic', status, statusText, url, network, headers: newList(headers, true),
        body: stream ? newBody(null, { stream }) : bytes ? newBody(null, { bytes }) : null,
    });

    const nativeFetch = globalThis.fetch;

    async function answered(request, given, promise) {
        let response;
        try {
            response = await promise;
        } catch (e) {
            throw request.signal.aborted ? request.signal.reason : e;
        } finally {
            if (given !== request.given) web.objectUrls.drop(given);
        }
        const record = responseOf(response);
        if (!record) return response;
        if (record.network) record.network.signal = request.signal;
        if (record.url === given) record.url = request.url;
        else record.redirected = withoutHash(record.url) !== withoutHash(request.url);
        if (request.redirect === 'error' && [301, 302, 303, 307, 308].includes(record.status)) {
            throw new TypeError(`fetch: '${request.url}' is redirected, and redirect is 'error'`);
        }
        return response;
    }

    function directFetch(input, init) {
        let request;
        try {
            request = requestOf(new Request(input, init));
        } catch (e) {
            return Promise.reject(e);
        }
        const { signal, body } = request;
        if (signal.aborted) {
            if (body && body.stream && !body.stream.locked) body.stream.cancel(signal.reason).catch(() => {});
            return Promise.reject(signal.reason);
        }
        let { given } = request;
        if (isBlobUrl(request.url)) {
            if (request.method !== 'GET') return Promise.reject(new TypeError(`fetch: a blob: URL is fetched with GET, not ${request.method}`));
            // Revoked since the request was made: another URL of the same Blob.
            if (request.blob && web.objectUrls.blobAt(given) !== request.blob) given = web.objectUrls.mint(request.blob);
        }
        const options = {
            method: request.method, headers: wrapHeaders(request.headers)._toObject(), signal,
            mode: request.mode, credentials: request.credentials, cache: request.cache, redirect: request.redirect,
        };
        if (request.referrer !== 'about:client') options.referrer = request.referrer;
        const send = (bytes) => {
            if (bytes) options.body = bytes;
            return nativeFetch(given, options);
        };
        // (At once when the bytes are at hand: a file's path is resolved in the call.)
        const sent = body === null ? send(null) : body.bytes && !body.stream ? send(body.bytes)
            : consume(body).then((bytes) => (signal.aborted ? Promise.reject(signal.reason) : send(bytes)));
        return answered(request, given, sent);
    }

    // A host may answer fetches itself (a service worker's): __intercept is
    // called with the arguments and the fetch it stands in front of.
    const fetch = {
        fetch(input, init = undefined) {
            if (arguments.length === 0) return Promise.reject(new TypeError('fetch: 1 argument needed, and 0 given'));
            const intercept = fetch.__intercept;
            return typeof intercept === 'function' ? intercept(input, init, directFetch) : directFetch(input, init);
        },
    }.fetch;
    Object.defineProperty(fetch, '__intercept', { value: null, writable: true, enumerable: false });
    // xhr.js's: [response, bytes] of what is at hand (a file, data:, blob:), in
    // the call; undefined of anything else. Throws where the host refuses it.
    const nativeLocal = globalThis.__brokit_fetch_local;
    web.fetchLocal = (url) => {
        const request = requestOf(new Request(url)), response = nativeLocal(request.given), record = responseOf(response);
        if (!record) return undefined;
        if (record.url === request.given) record.url = request.url;
        return [response, (record.body && record.body.bytes) || new Uint8Array(0)];
    };
    Object.defineProperty(Request, '_fetch', { value: fetch });
    globalThis.fetch = fetch;
})();
