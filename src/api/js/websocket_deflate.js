// permessage-deflate (RFC 7692) for WebSocketServer: which of a client's
// offers is taken and what it is answered, and the two codecs of a connection.

(function() {
    'use strict';

    var EMPTY = new Uint8Array(0);
    var TAIL = new Uint8Array([0, 0, 0xff, 0xff]);   // ends every compressed message, and is not sent

    function native() { return globalThis.__brokit_zlib; }

    // "a; b=1; c, d" as [{ name: 'a', params: { b: '1', c: true } }, ...]; null when it is not that.
    function parse(header) {
        var out = [];
        var parts = String(header).split(',');
        for (var i = 0; i < parts.length; i++) {
            var pieces = parts[i].split(';'), params = Object.create(null);
            for (var k = 1; k < pieces.length; k++) {
                var equals = pieces[k].indexOf('=');
                var key = (equals < 0 ? pieces[k] : pieces[k].slice(0, equals)).trim().toLowerCase();
                if (!key || key in params) return null;
                params[key] = equals < 0 ? true : pieces[k].slice(equals + 1).trim().replace(/^"(.*)"$/, '$1');
            }
            out.push({ name: pieces[0].trim().toLowerCase(), params: params });
        }
        return out;
    }

    function windowBits(v) { return /^([89]|1[0-5])$/.test(v) ? Number(v) : 0; }

    // options: level (6), threshold (bytes, 1024), serverNoContextTakeover,
    // clientNoContextTakeover, serverMaxWindowBits. Null when no offer can be taken.
    function negotiate(header, options) {
        var offers = header ? parse(header) : null;
        for (var i = 0; offers && i < offers.length; i++) {
            var p = offers[i].params;
            if (offers[i].name !== 'permessage-deflate') continue;
            var known = Object.keys(p).every(function(key) {
                if (key === 'server_no_context_takeover' || key === 'client_no_context_takeover') return p[key] === true;
                if (key === 'server_max_window_bits') return windowBits(p[key]) > 0;
                return key === 'client_max_window_bits' && (p[key] === true || windowBits(p[key]) > 0);
            });
            if (!known) continue;
            var asked = p.server_max_window_bits ? windowBits(p.server_max_window_bits) : 15;
            var bits = Math.min(asked, options.serverMaxWindowBits || 15);
            if (bits < 9) continue;   // (which our compressor does not keep to)
            var forget = !!(p.server_no_context_takeover || options.serverNoContextTakeover);
            var theirs = !!options.clientNoContextTakeover;
            return {
                answer: 'permessage-deflate' + (forget ? '; server_no_context_takeover' : '') +
                    (theirs ? '; client_no_context_takeover' : '') + (bits < 15 ? '; server_max_window_bits=' + bits : ''),
                codec: new Codec(bits, forget, theirs, options)
            };
        }
        return null;
    }

    function Codec(bits, forget, theirsForget, options) {
        this._bits = bits;
        this._forget = forget;
        this._theirsForget = theirsForget;
        this._level = options.level;
        this._threshold = options.threshold === undefined ? 1024 : options.threshold;
        this._deflate = null;
        this._inflate = null;
        this._made = 0;
    }

    // The message compressed, or null when it goes as it is.
    Codec.prototype.pack = function(bytes) {
        if (!bytes.length || bytes.length < this._threshold) return null;
        if (!this._deflate || this._forget) {
            this._deflate = native().create('deflate-raw', true, this._level, this._bits, undefined, false, undefined, undefined);
        }
        var out = this._deflate.run(bytes, 1);
        var end = out.length - 4;
        if (end < 0 || out[end] !== 0 || out[end + 1] !== 0 || out[end + 2] !== 0xff || out[end + 3] !== 0xff) {
            this._deflate = null;
            return null;
        }
        return out.subarray(0, end);
    };

    // A message's content; undefined when it is more than `limit` bytes, and it throws when it is damaged.
    Codec.prototype.unpack = function(bytes, limit) {
        if (!this._inflate || this._theirsForget) {
            this._inflate = native().create('deflate-raw', false, undefined, 15, undefined, false, undefined, undefined);
            this._made = 0;
        }
        var most = this._made + limit;
        var first = this._inflate.run(bytes, 0, most);
        if (first === undefined) return undefined;
        var second = this._inflate.ended() ? EMPTY : this._inflate.run(TAIL, 0, most);
        if (second === undefined) return undefined;
        this._made += first.length + second.length;
        if (this._inflate.ended()) this._inflate = null;
        if (!second.length) return first;
        var out = new Uint8Array(first.length + second.length);
        out.set(first);
        out.set(second, first.length);
        return out;
    };

    Object.defineProperty(globalThis, '__brokit_ws_deflate', { value: { negotiate: negotiate }, configurable: true });
})();
