// The legacy half of `url`: parse, format, resolve and the Url objects they
// use, which take the relative and half-formed URLs that `new URL` refuses.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var url = node('url');

    var slashed = { http: 1, https: 1, ftp: 1, gopher: 1, file: 1, ws: 1, wss: 1 };
    function isSlashed(protocol) { return !!protocol && slashed[protocol.replace(/:$/, '')] === 1; }

    function Url() {
        this.protocol = null;
        this.slashes = null;
        this.auth = null;
        this.host = null;
        this.port = null;
        this.hostname = null;
        this.hash = null;
        this.search = null;
        this.query = null;
        this.pathname = null;
        this.path = null;
        this.href = null;
    }

    function parse(text, parseQuery, slashesDenoteHost) {
        if (text instanceof Url) return text;
        var u = new Url();
        u.parse(text, parseQuery, slashesDenoteHost);
        return u;
    }

    function escapeRest(text) {
        return text.replace(/[\t\n\r "'<>\\^`{|}]/g, function(ch) {
            var hex = ch.charCodeAt(0).toString(16).toUpperCase();
            return '%' + (hex.length < 2 ? '0' : '') + hex;
        });
    }

    Url.prototype.parse = function(text, parseQuery, slashesDenoteHost) {
        if (typeof text !== 'string') throw node.badArg('url', 'of type string', text);
        var rest = text.trim();
        // Backslashes before the query are slashes, as in browsers.
        var cut = rest.search(/[?#]/);
        rest = (cut < 0 ? rest : rest.slice(0, cut)).replace(/\\/g, '/') + (cut < 0 ? '' : rest.slice(cut));

        var proto = /^[a-z0-9.+-]+:/i.exec(rest), lower = null;
        if (proto) {
            lower = proto[0].toLowerCase();
            this.protocol = lower;
            rest = rest.slice(proto[0].length);
        }
        var script = lower === 'javascript:';
        var slashes = false;
        if (slashesDenoteHost || proto || /^\/\/[^@/]+@[^@/]+/.test(rest)) {
            slashes = rest.slice(0, 2) === '//';
            if (slashes && !(lower && script)) {
                rest = rest.slice(2);
                this.slashes = true;
            }
        }
        if (!script && (slashes || (proto && !isSlashed(lower)))) {
            // The host ends at the first / ? or #; before it, up to the last
            // @, is who is asking.
            var end = rest.search(/[/?#]/);
            var at = (end < 0 ? rest : rest.slice(0, end)).lastIndexOf('@');
            if (at >= 0) {
                var auth = rest.slice(0, at);
                try { this.auth = decodeURIComponent(auth); } catch (e) { this.auth = auth; }
                rest = rest.slice(at + 1);
            }
            end = rest.search(/[/?#\t\n\r "'<>\\^`{|}%;]/);
            this.host = end < 0 ? rest : rest.slice(0, end);
            rest = end < 0 ? '' : rest.slice(end);
            var port = /:([0-9]*)$/.exec(this.host);
            if (port && !/\]$/.test(this.host)) {
                if (port[1] !== '') this.port = port[1];
                this.host = this.host.slice(0, -port[0].length);
            }
            this.hostname = this.host.toLowerCase();
            var six = /^\[(.*)\]$/.exec(this.hostname);
            if (this.hostname.length > 255) this.hostname = '';
            else if (!six && url.domainToASCII) this.hostname = url.domainToASCII(this.hostname);
            this.host = this.hostname + (this.port ? ':' + this.port : '');
            if (six) this.hostname = six[1];
            if (rest !== '' && !/^[/?#]/.test(rest)) rest = '/' + rest;
        }
        if (!script) rest = escapeRest(rest);

        var hash = rest.indexOf('#');
        if (hash >= 0) { this.hash = rest.slice(hash); rest = rest.slice(0, hash); }
        var question = rest.indexOf('?');
        if (question >= 0) {
            this.search = rest.slice(question);
            this.query = rest.slice(question + 1);
            if (parseQuery) this.query = node('querystring').parse(this.query);
            rest = rest.slice(0, question);
        } else if (parseQuery) {
            this.search = null;
            this.query = Object.create(null);
        }
        if (rest) this.pathname = rest;
        if (isSlashed(lower) && this.hostname && !this.pathname) this.pathname = '/';
        if (this.pathname || this.search) this.path = (this.pathname || '') + (this.search || '');
        this.href = this.format();
        return this;
    };

    Url.prototype.format = function() {
        var auth = this.auth ? encodeURIComponent(this.auth).replace(/%3A/i, ':') + '@' : '';
        var protocol = this.protocol || '', pathname = this.pathname || '', hash = this.hash || '', host = '', query = '';
        if (this.host) {
            host = auth + this.host;
        } else if (this.hostname) {
            host = auth + (this.hostname.indexOf(':') >= 0 && this.hostname.charAt(0) !== '[' ? '[' + this.hostname + ']' : this.hostname);
            if (this.port) host += ':' + this.port;
        }
        if (this.query !== null && typeof this.query === 'object') query = node('querystring').stringify(this.query);
        else if (typeof this.query === 'string' && !this.search) query = this.query;
        var search = this.search || (query ? '?' + query : '');
        if (protocol && protocol.charAt(protocol.length - 1) !== ':') protocol += ':';
        if (this.slashes || ((!protocol || isSlashed(protocol)) && host)) {
            if (this.slashes || host) {
                if (pathname && pathname.charAt(0) !== '/') pathname = '/' + pathname;
                host = '//' + host;
            } else if (protocol === 'file:') {
                host = '//';
            }
        }
        if (hash && hash.charAt(0) !== '#') hash = '#' + hash;
        if (search && search.charAt(0) !== '?') search = '?' + search;
        return protocol + host + pathname.replace(/[?#]/g, encodeURIComponent) + search.replace(/#/g, '%23') + hash;
    };

    // Relative to this one, by the rules of RFC 3986 as url.resolve had them.
    Url.prototype.resolveObject = function(relative) {
        if (typeof relative === 'string') relative = parse(relative, false, true);
        var out = Object.assign(new Url(), this);
        out.hash = relative.hash;
        if (relative.href === '') { out.href = out.format(); return out; }

        if (relative.protocol && relative.protocol !== out.protocol) {
            Object.keys(relative).forEach(function(k) { if (typeof relative[k] !== 'function') out[k] = relative[k]; });
            out.href = out.format();
            return out;
        }
        var ownPath = relative.pathname || '';
        if (relative.host || (relative.slashes && !relative.protocol)) {
            out.auth = relative.auth;
            out.host = relative.host || '';
            out.hostname = relative.hostname || '';
            out.port = relative.port;
            out.slashes = true;
            out.pathname = tidy(ownPath, true) || (isSlashed(out.protocol) ? '/' : ownPath);
            out.search = relative.search;
            out.query = relative.query;
        } else if (ownPath.charAt(0) === '/') {
            out.pathname = tidy(ownPath, true);
            out.search = relative.search;
            out.query = relative.query;
        } else if (ownPath) {
            var base = out.pathname || (out.host ? '/' : '');
            out.pathname = tidy(base.slice(0, base.lastIndexOf('/') + 1) + ownPath, base.charAt(0) === '/' || !!out.host);
            out.search = relative.search;
            out.query = relative.query;
        } else if (relative.search !== null) {
            out.search = relative.search;
            out.query = relative.query;
        }
        out.path = out.pathname || out.search ? (out.pathname || '') + (out.search || '') : null;
        out.slashes = out.slashes || relative.slashes;
        out.href = out.format();
        return out;
    };
    Url.prototype.resolve = function(relative) { return this.resolveObject(parse(relative, false, true)).format(); };

    function tidy(path, absolute) {
        var parts = path.split('/'), out = [], last = parts[parts.length - 1];
        parts.forEach(function(part) {
            if (part === '.') return;
            if (part === '..') {
                if (out.length && out[out.length - 1] !== '..' && !(out.length === 1 && out[0] === '')) out.pop();
                else if (!absolute) out.push('..');
                return;
            }
            out.push(part);
        });
        if (absolute && out[0] !== '') out.unshift('');
        if (last === '.' || last === '..') out.push('');
        var text = out.join('/');
        return absolute && text === '' ? '/' : text;
    }

    url.Url = Url;
    url.parse = parse;
    url.format = function(value, options) {
        if (typeof value === 'string') return parse(value).format();
        if (value === null || typeof value !== 'object') {
            throw node.badArg('urlObject', 'one of type object or string', value);
        }
        if (value instanceof URL) {
            if (!options) return value.href;
            var u = new URL(value.href), text;
            if (options.fragment === false) u.hash = '';
            if (options.search === false) u.search = '';
            text = u.href;
            if (options.auth === false) text = text.replace(/^([a-z][a-z0-9+.-]*:\/\/)[^/?#@]*@/i, '$1');
            return text;
        }
        return value instanceof Url ? value.format() : Url.prototype.format.call(Object.assign(new Url(), value));
    };
    url.resolve = function(from, to) { return parse(from, false, true).resolve(to); };
    url.resolveObject = function(from, to) { return from ? parse(from, false, true).resolveObject(to) : to; };

    url.urlToHttpOptions = function(u) {
        var host = u.hostname;
        var out = {
            protocol: u.protocol,
            hostname: typeof host === 'string' && host.charAt(0) === '[' ? host.slice(1, -1) : host,
            hash: u.hash, search: u.search, pathname: u.pathname,
            path: (u.pathname || '') + (u.search || ''), href: u.href
        };
        if (u.port !== '' && u.port !== null && u.port !== undefined) out.port = Number(u.port);
        if (u.username || u.password) out.auth = decodeURIComponent(u.username) + ':' + decodeURIComponent(u.password);
        return out;
    };
})();
