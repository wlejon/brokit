// Node's `querystring`.

(function() {
    'use strict';

    var Buffer = globalThis.Buffer;

    function unescapeBuffer(s) {
        s = String(s);
        var out = [], bytes = Buffer.from(s);
        for (var i = 0; i < bytes.length; i++) {
            if (bytes[i] === 37 && i + 2 < bytes.length) {
                var hex = String.fromCharCode(bytes[i + 1], bytes[i + 2]);
                if (/^[0-9a-fA-F]{2}$/.test(hex)) {
                    out.push(parseInt(hex, 16));
                    i += 2;
                    continue;
                }
            }
            out.push(bytes[i]);
        }
        return Buffer.from(out);
    }

    function unescape(s) {
        try {
            return decodeURIComponent(s);
        } catch (e) {
            return unescapeBuffer(s).toString();
        }
    }

    function escape(value) {
        if (typeof value !== 'string') value = typeof value === 'object' ? String(value) : value + '';
        try {
            return encodeURIComponent(value);
        } catch (e) {
            e.code = 'ERR_INVALID_URI';
            throw e;
        }
    }

    function primitive(v) {
        if (typeof v === 'string') return v;
        if (typeof v === 'number' && isFinite(v)) return '' + v;
        if (typeof v === 'bigint') return '' + v;
        if (typeof v === 'boolean') return v ? 'true' : 'false';
        return '';
    }

    function stringify(object, sep, eq, options) {
        sep = sep || '&';
        eq = eq || '=';
        var encode = options && typeof options.encodeURIComponent === 'function' ? options.encodeURIComponent : querystring.escape;
        if (object === null || typeof object !== 'object') return '';
        return Object.keys(object).map(function(key) {
            var v = object[key], k = encode(primitive(key)) + eq;
            if (!Array.isArray(v)) return k + encode(primitive(v));
            return v.map(function(one) { return k + encode(primitive(one)); }).join(sep);
        }).filter(function(part) { return part !== ''; }).join(sep);
    }

    function parse(text, sep, eq, options) {
        var out = Object.create(null);
        if (typeof text !== 'string' || text.length === 0) return out;
        sep = sep ? String(sep) : '&';
        eq = eq ? String(eq) : '=';
        var most = options && typeof options.maxKeys === 'number' ? options.maxKeys : 1000;
        var custom = options && typeof options.decodeURIComponent === 'function' ? options.decodeURIComponent : null;
        function decode(s) {
            s = s.replace(/\+/g, '%20');
            if (s.indexOf('%') < 0) return s;
            var fn = custom || querystring.unescape;
            try { return fn(s); } catch (e) { return unescape(s); }
        }
        var parts = text.split(sep), taken = 0;
        for (var i = 0; i < parts.length; i++) {
            if (parts[i] === '') continue;
            if (most > 0 && taken++ >= most) break;
            var at = parts[i].indexOf(eq);
            var key = decode(at < 0 ? parts[i] : parts[i].slice(0, at));
            var value = at < 0 ? '' : decode(parts[i].slice(at + eq.length));
            if (out[key] === undefined) out[key] = value;
            else if (Array.isArray(out[key])) out[key].push(value);
            else out[key] = [out[key], value];
        }
        return out;
    }

    var querystring = {
        stringify: stringify, encode: stringify,
        parse: parse, decode: parse,
        escape: escape, unescape: unescape, unescapeBuffer: unescapeBuffer
    };
    globalThis.__brokit_modules['querystring'] = querystring;
})();
