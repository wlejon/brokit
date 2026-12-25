// Node's `string_decoder`: text from bytes that come in pieces, a character
// split between two of them kept until the rest is there.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var Buffer = globalThis.Buffer;

    function canonical(encoding) {
        var e = encoding === undefined || encoding === null || encoding === '' ? 'utf8' : String(encoding).toLowerCase();
        switch (e) {
            case 'utf8': case 'utf-8': return 'utf8';
            case 'ucs2': case 'ucs-2': case 'utf16le': case 'utf-16le': return 'utf16le';
            case 'latin1': case 'binary': return 'latin1';
            case 'base64': case 'base64url': case 'ascii': case 'hex': return e;
        }
        throw node.error(TypeError, 'ERR_UNKNOWN_ENCODING', 'Unknown encoding: ' + encoding);
    }

    // How many bytes at the end begin a character that is not all there.
    function openUtf8(b) {
        for (var back = 1; back <= 3 && back <= b.length; back++) {
            var c = b[b.length - back];
            if ((c & 0xC0) === 0x80) continue;
            var need = c >= 0xF0 && c < 0xF5 ? 4 : c >= 0xE0 && c < 0xF0 ? 3 : c >= 0xC2 && c < 0xE0 ? 2 : 1;
            if (need <= back) return 0;
            // (A second byte that cannot follow the first ends it at once.)
            if (back > 1) {
                var second = b[b.length - back + 1];
                if ((c === 0xE0 && second < 0xA0) || (c === 0xED && second > 0x9F) ||
                    (c === 0xF0 && second < 0x90) || (c === 0xF4 && second > 0x8F)) return 0;
            }
            return back;
        }
        return 0;
    }

    function open(encoding, b) {
        if (encoding === 'utf8') return openUtf8(b);
        if (encoding === 'base64' || encoding === 'base64url') return b.length % 3;
        if (encoding === 'utf16le') {
            var odd = b.length % 2, high = b.length - odd - 1;
            return odd + (high > 0 && b[high] >= 0xD8 && b[high] <= 0xDB ? 2 : 0);
        }
        return 0;
    }

    function StringDecoder(encoding) {
        this.encoding = canonical(encoding);
        this._kept = null;
    }

    StringDecoder.prototype.write = function(data) {
        if (typeof data === 'string') return data;
        if (!ArrayBuffer.isView(data)) {
            throw node.badArg('buf', 'an instance of Buffer, TypedArray, or DataView', data);
        }
        var b = node.buffer(data);
        if (this._kept) b = Buffer.concat([this._kept, b]);
        var keep = open(this.encoding, b);
        this._kept = keep ? Buffer.from(b.subarray(b.length - keep)) : null;
        return b.length > keep ? b.toString(this.encoding, 0, b.length - keep) : '';
    };

    StringDecoder.prototype.end = function(data) {
        var text = data === undefined || data === null ? '' : this.write(data);
        if (this._kept) {
            var kept = this._kept;
            this._kept = null;
            // One that never came whole is one replacement character.
            text += this.encoding === 'utf8' ? '\ufffd' : kept.toString(this.encoding);
        }
        return text;
    };
    StringDecoder.prototype.text = function(data, offset) {
        this._kept = null;
        return this.write(data.slice(offset));
    };
    Object.defineProperty(StringDecoder.prototype, 'lastNeed', { get: function() { return this._kept ? 1 : 0; } });

    globalThis.__brokit_modules['string_decoder'] = { StringDecoder: StringDecoder };
})();
