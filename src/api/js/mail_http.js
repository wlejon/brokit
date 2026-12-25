// Signed-in HTTP under the JMAP, CalDAV and CardDAV clients, over `fetch`.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;

    kit.HttpSession = class HttpSession {
        // { url, auth: { user, pass } or { accessToken }, allowInsecure, trust }.
        // The password goes to the host of `url` only, and to those of `trust`:
        // domains, each with what is under it.
        constructor(options) {
            this.auth = options.auth || {};
            this.allowInsecure = !!options.allowInsecure;
            this.trust = [].concat(options.trust || []).map(function(d) { return String(d).toLowerCase().replace(/^\*?\./, ''); });
            this.hosts = new Set();
            this.admit(options.url);
        }

        admit(url) { this.hosts.add(new URL(url).host); }

        _check(url) {
            const name = url.hostname;
            if (this.hosts.has(url.host) || this.trust.some(function(d) { return name === d || name.endsWith('.' + d); })) return;
            throw kit.error(Error, 'ERR_HTTP_HOST', 'the server points to another host, ' + url.host + ': name it in `trust` to sign in there too', { location: url.href });
        }

        async _authorization(url) {
            const a = this.auth;
            if (!a.accessToken && a.user === undefined) return null;
            const local = /^(localhost|127(\.\d+){3}|\[::1\])$/.test(url.hostname);
            if (url.protocol !== 'https:' && !local && !this.allowInsecure) {
                throw kit.error(Error, 'ERR_MAIL_INSECURE', 'not signing in to ' + url.host + ' without TLS');
            }
            if (a.accessToken) return 'Bearer ' + String(typeof a.accessToken === 'function' ? await a.accessToken() : a.accessToken);
            return 'Basic ' + kit.base64(kit.utf8(a.user + ':' + (a.pass === undefined ? '' : a.pass)));
        }

        // { status, url, headers, bytes, text }. Redirects are followed with
        // method and body as they were.
        async request(method, address, options) {
            const o = options || {};
            let url = new URL(address);
            for (let hops = 0; hops < 6; hops++) {
                this._check(url);
                const headers = Object.assign({}, o.headers), authorization = await this._authorization(url);
                if (authorization) headers.authorization = authorization;
                const init = { method: method, headers: headers, redirect: 'manual' };
                if (o.body !== undefined) init.body = o.body;
                if (o.signal) init.signal = o.signal;
                const r = await globalThis.fetch(url.href, init);
                const to = [301, 302, 303, 307, 308].indexOf(r.status) >= 0 ? r.headers.get('location') : null;
                if (to) {
                    url = new URL(to, url);
                    continue;
                }
                const bytes = new Uint8Array(await r.arrayBuffer());
                return { status: r.status, url: url.href, headers: r.headers, bytes: bytes, get text() { return kit.decodeText(bytes, 'utf-8'); } };
            }
            throw kit.error(Error, 'ERR_HTTP_REDIRECT', url.host + ' redirects without an end');
        }

        // The same, and an error for any status but those of success.
        async ask(method, address, options) {
            const r = await this.request(method, address, options);
            if (r.status >= 200 && r.status < 300) return r;
            const why = /^(text\/plain|application\/(problem\+)?json)/.test(r.headers.get('content-type') || '') ? ': ' + r.text.slice(0, 300) : '';
            throw kit.error(Error, 'ERR_HTTP_STATUS', method + ' ' + r.url + ' was answered with ' + r.status + why, { status: r.status });
        }
    };
})();
