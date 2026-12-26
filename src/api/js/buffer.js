(function() {
    'use strict';

    var _enc = null;
    function getEncoder() {
        if (!_enc && typeof TextEncoder !== 'undefined') _enc = new TextEncoder();
        return _enc;
    }

    function utf8Encode(str) {
        var enc = getEncoder();
        if (enc) {
            var out = enc.encode(str);
            return new Uint8Array(out.buffer, out.byteOffset, out.byteLength);
        }
        var bytes = [];
        for (var i = 0; i < str.length; i++) {
            var c = str.charCodeAt(i);
            if (c < 0x80) bytes.push(c);
            else if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
            else if (c < 0xd800 || c >= 0xe000) bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
            else {
                i++;
                var c2 = str.charCodeAt(i);
                var cp = 0x10000 + (((c & 0x3ff) << 10) | (c2 & 0x3ff));
                bytes.push(0xf0 | (cp >> 18), 0x80 | ((cp >> 12) & 0x3f), 0x80 | ((cp >> 6) & 0x3f), 0x80 | (cp & 0x3f));
            }
        }
        return new Uint8Array(bytes);
    }

    var _dec = null;
    function utf8Decode(u8) {
        if (typeof TextDecoder !== 'undefined') {
            if (!_dec) _dec = new TextDecoder('utf-8', { ignoreBOM: true });
            return _dec.decode(u8);
        }
        var s = '';
        var i = 0;
        while (i < u8.length) {
            var b1 = u8[i++];
            if (b1 < 0x80) s += String.fromCharCode(b1);
            else if ((b1 >> 5) === 6) s += String.fromCharCode(((b1 & 0x1f) << 6) | (u8[i++] & 0x3f));
            else if ((b1 >> 4) === 14) s += String.fromCharCode(((b1 & 0x0f) << 12) | ((u8[i++] & 0x3f) << 6) | (u8[i++] & 0x3f));
            else if ((b1 >> 3) === 30) {
                var cp = ((b1 & 0x07) << 18) | ((u8[i++] & 0x3f) << 12) | ((u8[i++] & 0x3f) << 6) | (u8[i++] & 0x3f);
                cp -= 0x10000;
                s += String.fromCharCode(0xd800 + (cp >> 10), 0xdc00 + (cp & 0x3ff));
            }
        }
        return s;
    }

    var HEX = '0123456789abcdef';
    var HEXVAL = {};
    (function() {
        for (var i = 0; i < 16; i++) {
            HEXVAL[HEX[i]] = i;
            HEXVAL[HEX[i].toUpperCase()] = i;
        }
    })();

    function hexEncode(u8) {
        var out = '';
        for (var i = 0; i < u8.length; i++) {
            var b = u8[i];
            out += HEX[(b >> 4) & 0xf] + HEX[b & 0xf];
        }
        return out;
    }

    function hexDecode(str) {
        // Stop at first invalid character / odd trailing nibble (Node behavior).
        var bytes = [];
        for (var i = 0; i + 1 < str.length + 1; i += 2) {
            var hi = HEXVAL[str[i]];
            var lo = HEXVAL[str[i + 1]];
            if (hi === undefined || lo === undefined) break;
            bytes.push((hi << 4) | lo);
        }
        return new Uint8Array(bytes);
    }

    function base64Encode(u8) {
        // btoa needs a binary (Latin1) string; build it byte-by-byte.
        var bin = '';
        var CHUNK = 0x8000;
        for (var i = 0; i < u8.length; i += CHUNK) {
            var slice = u8.subarray(i, Math.min(i + CHUNK, u8.length));
            bin += String.fromCharCode.apply(null, slice);
        }
        return globalThis.btoa(bin);
    }

    // Either alphabet, as far as the first '='; what is in neither is passed over.
    function base64Decode(str) {
        // Cut first: the '=' at its end is no reason to go through the whole of it three times.
        var end = str.indexOf('=');
        if (end >= 0) str = str.slice(0, end);
        if (/[^A-Za-z0-9+\/]/.test(str)) {
            str = str.replace(/-/g, '+').replace(/_/g, '/').replace(/[^A-Za-z0-9+\/]/g, '');
        }
        var over = str.length % 4;
        if (over === 1) str = str.slice(0, -1);
        else if (over) str += over === 2 ? '==' : '=';
        var bin = globalThis.atob(str);
        var u8 = new Uint8Array(bin.length);
        for (var i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i) & 0xff;
        return u8;
    }

    function latin1Encode(str) {
        var u8 = new Uint8Array(str.length);
        for (var i = 0; i < str.length; i++) u8[i] = str.charCodeAt(i) & 0xff;
        return u8;
    }

    function latin1Decode(u8) {
        var out = '';
        var CHUNK = 0x8000;
        for (var i = 0; i < u8.length; i += CHUNK) {
            out += String.fromCharCode.apply(null, u8.subarray(i, Math.min(i + CHUNK, u8.length)));
        }
        return out;
    }

    function asciiDecode(u8) {
        var low = new Uint8Array(u8.length);
        for (var i = 0; i < u8.length; i++) low[i] = u8[i] & 0x7f;
        return latin1Decode(low);
    }

    function coded(error, code) {
        error.code = code;
        return error;
    }

    function encodingOf(enc) {
        switch (enc) {
            case 'utf-8': case 'utf8': return 'utf8';
            case 'base64': case 'base64url': case 'hex': case 'ascii': return enc;
            case 'latin1': case 'binary': return 'latin1';
            case 'utf16le': case 'utf-16le': case 'ucs2': case 'ucs-2': return 'utf16le';
        }
        return undefined;
    }

    function normEnc(enc) {
        if (!enc) return 'utf8';
        var known = encodingOf(enc) || encodingOf(String(enc).toLowerCase());
        if (!known) throw coded(new TypeError('Unknown encoding: ' + String(enc)), 'ERR_UNKNOWN_ENCODING');
        return known;
    }

    function utf16leEncode(str) {
        var u8 = new Uint8Array(str.length * 2);
        for (var i = 0; i < str.length; i++) {
            var c = str.charCodeAt(i);
            u8[i * 2] = c & 0xff;
            u8[i * 2 + 1] = c >> 8;
        }
        return u8;
    }

    function utf16leDecode(u8) {
        var out = '';
        for (var i = 0; i + 1 < u8.length; i += 2) out += String.fromCharCode(u8[i] | (u8[i + 1] << 8));
        return out;
    }

    function strToBytes(str, enc) {
        enc = normEnc(enc);
        switch (enc) {
            case 'utf8': return utf8Encode(str);
            case 'base64':
            case 'base64url': return base64Decode(str);
            case 'hex': return hexDecode(str);
            case 'ascii':
            case 'latin1': return latin1Encode(str);
            case 'utf16le': return utf16leEncode(str);
        }
    }

    function bytesToStr(u8, enc) {
        enc = normEnc(enc);
        switch (enc) {
            case 'utf8': return utf8Decode(u8);
            case 'base64': return base64Encode(u8);
            case 'base64url': return base64Encode(u8).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
            case 'hex': return hexEncode(u8);
            case 'ascii': return asciiDecode(u8);
            case 'latin1': return latin1Decode(u8);
            case 'utf16le': return utf16leDecode(u8);
        }
    }

    // A Buffer is a Uint8Array with these methods in front of its own.
    function createBuffer(u8) {
        return Object.setPrototypeOf(u8, bufferPrototype);
    }

    function Buffer(arg, encodingOrOffset, length) {
        if (typeof arg === 'number') {
            return createBuffer(new Uint8Array(arg | 0));
        }
        if (arg instanceof ArrayBuffer) {
            var off = encodingOrOffset === undefined ? 0 : (encodingOrOffset | 0);
            var len = length === undefined ? (arg.byteLength - off) : (length | 0);
            return createBuffer(new Uint8Array(arg, off, len));
        }
        return Buffer.from(arg, encodingOrOffset, length);
    }

    Buffer.from = function(value, encodingOrOffset, length) {
        if (typeof value === 'string') {
            var bytes = strToBytes(value, encodingOrOffset);
            return Buffer._wrap(bytes);
        }
        var Shared = globalThis.SharedArrayBuffer;
        if (value instanceof ArrayBuffer || (typeof Shared === 'function' && value instanceof Shared)) {
            var off = encodingOrOffset === undefined ? 0 : (encodingOrOffset | 0);
            var len = length === undefined ? (value.byteLength - off) : (length | 0);
            if (off < 0 || off > value.byteLength) throw coded(new RangeError('"offset" is outside of buffer bounds'), 'ERR_BUFFER_OUT_OF_BOUNDS');
            if (off + len > value.byteLength) throw coded(new RangeError('"length" is outside of buffer bounds'), 'ERR_BUFFER_OUT_OF_BOUNDS');
            return createBuffer(new Uint8Array(value, off, Math.max(0, len)));
        }
        if (ArrayBuffer.isView(value)) {
            var src = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
            var copy = new Uint8Array(src.length);
            copy.set(src);
            return createBuffer(copy);
        }
        if (value && typeof value === 'object') {
            var plain = typeof value.valueOf === 'function' ? value.valueOf() : value;
            if (plain !== value && (typeof plain === 'string' || (plain && typeof plain === 'object'))) {
                return Buffer.from(plain, encodingOrOffset, length);
            }
            // (What toJSON makes of one is one again.)
            var items = value.type === 'Buffer' && Array.isArray(value.data) ? value.data : value;
            if (typeof items.length === 'number') {
                var out = new Uint8Array(Math.max(0, items.length));
                for (var i = 0; i < out.length; i++) out[i] = items[i] & 0xff;
                return createBuffer(out);
            }
            if (typeof value[Symbol.toPrimitive] === 'function') {
                var text = value[Symbol.toPrimitive]('string');
                if (typeof text === 'string') return Buffer.from(text, encodingOrOffset);
            }
        }
        throw coded(new TypeError('The first argument must be of type string or an instance of Buffer, ArrayBuffer, or Array ' +
            'or an Array-like Object. Received ' + (value === null || value === undefined ? value
                : typeof value === 'object' ? 'an instance of ' + (value.constructor && value.constructor.name || 'Object')
                : 'type ' + typeof value + (typeof value === 'function' ? '' : ' (' + String(value) + ')'))), 'ERR_INVALID_ARG_TYPE');
    };

    Buffer._wrap = function(u8) {
        var b = new Uint8Array(u8.length);
        b.set(u8);
        return createBuffer(b);
    };

    Buffer.isEncoding = function(enc) {
        if (typeof enc !== 'string' || !enc) return false;
        try { normEnc(enc); return true; } catch (e) { return false; }
    };

    var MAX_LENGTH = 0x7fffffff;

    function sized(size) {
        if (typeof size !== 'number') {
            throw coded(new TypeError('The "size" argument must be of type number. Received ' +
                (size === null || size === undefined ? size : 'type ' + typeof size)), 'ERR_INVALID_ARG_TYPE');
        }
        if (!(size >= 0 && size <= MAX_LENGTH)) {
            throw coded(new RangeError('The value of "size" is out of range. It must be >= 0 && <= ' + MAX_LENGTH +
                '. Received ' + size), 'ERR_OUT_OF_RANGE');
        }
        return createBuffer(new Uint8Array(Math.floor(size)));
    }

    Buffer.alloc = function(size, fill, encoding) {
        var b = sized(size);
        if (fill !== undefined && fill !== 0 && b.length) b.fill(fill, encoding);
        return b;
    };

    Buffer.allocUnsafe = Buffer.allocUnsafeSlow = function(size) { return sized(size); };

    Buffer.of = function() { return Buffer.from(Array.prototype.slice.call(arguments)); };

    // The bytes of some of a typed array's elements, copied.
    Buffer.copyBytesFrom = function(view, offset, length) {
        if (!ArrayBuffer.isView(view) || view instanceof DataView) {
            throw coded(new TypeError('The "view" argument must be an instance of TypedArray'), 'ERR_INVALID_ARG_TYPE');
        }
        offset = offset || 0;
        return Buffer.from(view.subarray(offset, length === undefined ? view.length : offset + length));
    };

    Buffer.poolSize = 8192;

    Buffer.isBuffer = function(x) {
        return x instanceof Buffer;
    };

    Buffer.byteLength = function(string, encoding) {
        if (typeof string !== 'string') {
            if (ArrayBuffer.isView(string)) return string.byteLength;
            if (string instanceof ArrayBuffer) return string.byteLength;
        }
        return strToBytes(String(string), encoding).length;
    };

    Buffer.concat = function(list, totalLength) {
        if (!Array.isArray(list)) list = Array.prototype.slice.call(list);
        if (totalLength === undefined) {
            totalLength = 0;
            for (var i = 0; i < list.length; i++) totalLength += list[i].length;
        }
        var out = Buffer.alloc(totalLength);
        var offset = 0;
        for (var j = 0; j < list.length; j++) {
            var item = list[j];
            if (offset >= totalLength) break;
            var take = Math.min(item.length, totalLength - offset);
            out.set(take === item.length ? item : item.subarray(0, take), offset);
            offset += take;
        }
        return out;
    };

    Buffer.compare = function(a, b) {
        var len = Math.min(a.length, b.length);
        for (var i = 0; i < len; i++) {
            if (a[i] !== b[i]) return a[i] < b[i] ? -1 : 1;
        }
        if (a.length < b.length) return -1;
        if (a.length > b.length) return 1;
        return 0;
    };

    function checkOffset(offset, ext, length) {
        if (offset === undefined) return 0;
        if (typeof offset !== 'number' || !Number.isFinite(offset) ||
            Math.floor(offset) !== offset || offset < 0 || offset + ext > length) {
            var err = new RangeError('Attempt to access memory outside buffer bounds');
            err.code = 'ERR_OUT_OF_RANGE';
            throw err;
        }
        return offset;
    }

    function outside(name, value, least, most) {
        var err = new RangeError(name + ': ' + value + ' is outside ' + least + ' to ' + most);
        err.code = 'ERR_OUT_OF_RANGE';
        return err;
    }

    // From an index a caller gave (from the end below 0) to one within the buffer.
    function within(at, length, otherwise) {
        if (at === undefined) return otherwise;
        at = Math.trunc(Number(at)) || 0;
        return at < 0 ? Math.max(length + at, 0) : Math.min(at, length);
    }

    var methods = {
        toString: function(encoding, start, end) {
            start = start === undefined ? 0 : (start | 0);
            end = end === undefined ? this.length : (end | 0);
            if (start < 0) start = 0;
            if (end > this.length) end = this.length;
            if (end < start) end = start;
            var view = new Uint8Array(this.buffer, this.byteOffset + start, end - start);
            return bytesToStr(view, encoding);
        },
        write: function(string, offset, length, encoding) {
            if (typeof offset === 'string') { encoding = offset; offset = 0; length = undefined; }
            else if (typeof length === 'string') { encoding = length; length = undefined; }
            offset = offset === undefined ? 0 : (offset | 0);
            var bytes = strToBytes(string, encoding);
            var max = this.length - offset;
            var n = length === undefined ? bytes.length : Math.min(length | 0, bytes.length);
            if (offset < 0 || max < 0) throw coded(new RangeError('The value of "offset" is out of range. Received ' + offset), 'ERR_OUT_OF_RANGE');
            if (n > max) n = max;
            if (n < 0) n = 0;
            if (n < bytes.length) {
                // No part of a character.
                var kind = normEnc(encoding);
                if (kind === 'utf8') while (n > 0 && (bytes[n] & 0xc0) === 0x80) n--;
                else if (kind === 'utf16le') n -= n % 2;
            }
            for (var i = 0; i < n; i++) this[offset + i] = bytes[i];
            return n;
        },
        slice: function(start, end) {
            return this.subarray(start, end);
        },
        subarray: function(start, end) {
            var len = this.length;
            start = start === undefined ? 0 : (start | 0);
            end = end === undefined ? len : (end | 0);
            if (start < 0) start = Math.max(len + start, 0);
            if (end < 0) end = Math.max(len + end, 0);
            if (start > len) start = len;
            if (end > len) end = len;
            if (end < start) end = start;
            return createBuffer(new Uint8Array(this.buffer, this.byteOffset + start, end - start));
        },
        equals: function(other) {
            if (this.length !== other.length) return false;
            for (var i = 0; i < this.length; i++) {
                if (this[i] !== other[i]) return false;
            }
            return true;
        },
        copy: function(target, targetStart, sourceStart, sourceEnd) {
            targetStart = targetStart === undefined ? 0 : (targetStart | 0);
            sourceStart = sourceStart === undefined ? 0 : (sourceStart | 0);
            sourceEnd = sourceEnd === undefined ? this.length : (sourceEnd | 0);
            if (sourceEnd > this.length) sourceEnd = this.length;
            if (targetStart < 0 || sourceStart < 0 || sourceStart > this.length) {
                throw coded(new RangeError('The value of "' + (targetStart < 0 ? 'targetStart' : 'sourceStart') + '" is out of range'), 'ERR_OUT_OF_RANGE');
            }
            var n = Math.min(sourceEnd - sourceStart, target.length - targetStart);
            if (n <= 0) return 0;
            // (set() minds an overlap, where a loop would copy what it had just written.)
            Uint8Array.prototype.set.call(target, new Uint8Array(this.buffer, this.byteOffset + sourceStart, n), targetStart);
            return n;
        },
        fill: function(value, offset, end, encoding) {
            if (typeof offset === 'string') { encoding = offset; offset = undefined; end = undefined; }
            else if (typeof end === 'string') { encoding = end; end = undefined; }
            var from = checkOffset(offset, 0, this.length);
            var to = end === undefined ? this.length : checkOffset(end, 0, this.length);
            if (typeof value !== 'string' && !(value instanceof Uint8Array)) {
                Uint8Array.prototype.fill.call(this, value & 0xff, from, to);
                return this;
            }
            var bytes = typeof value === 'string' ? strToBytes(value, encoding) : value;
            if (bytes.length === 0) bytes = [0];
            for (var i = from; i < to; i++) this[i] = bytes[(i - from) % bytes.length];
            return this;
        },
        indexOf: function(value, byteOffset, encoding) {
            if (typeof byteOffset === 'string') { encoding = byteOffset; byteOffset = undefined; }
            var from = within(byteOffset, this.length, 0);
            if (typeof value === 'number') return Uint8Array.prototype.indexOf.call(this, value & 0xff, from);
            var needle = typeof value === 'string' ? strToBytes(value, encoding) : value;
            if (needle.length === 0) return from;
            for (var i = from; i + needle.length <= this.length; i++) {
                var j = 0;
                while (j < needle.length && this[i + j] === needle[j]) j++;
                if (j === needle.length) return i;
            }
            return -1;
        },
        includes: function(value, byteOffset, encoding) {
            return this.indexOf(value, byteOffset, encoding) !== -1;
        },
        lastIndexOf: function(value, byteOffset, encoding) {
            if (typeof byteOffset === 'string') { encoding = byteOffset; byteOffset = undefined; }
            var needle = typeof value === 'number' ? [value & 0xff] : typeof value === 'string' ? strToBytes(value, encoding) : value;
            var from = byteOffset === undefined || byteOffset !== byteOffset ? this.length : Math.trunc(Number(byteOffset)) || 0;
            if (from < 0) from += this.length;
            for (var i = Math.min(from, this.length - needle.length); i >= 0; i--) {
                var j = 0;
                while (j < needle.length && this[i + j] === needle[j]) j++;
                if (j === needle.length) return i;
            }
            return -1;
        },
        // This one's [start, end) with the other's [otherStart, otherEnd).
        compare: function(other, otherStart, otherEnd, start, end) {
            if (!(other instanceof Uint8Array)) {
                throw coded(new TypeError('The "target" argument must be an instance of Buffer or Uint8Array'), 'ERR_INVALID_ARG_TYPE');
            }
            if (arguments.length === 1) return Buffer.compare(this, other);
            return Buffer.compare(this.subarray(checkOffset(start, 0, this.length), end === undefined ? this.length : checkOffset(end, 0, this.length)),
                other.subarray(checkOffset(otherStart, 0, other.length), otherEnd === undefined ? other.length : checkOffset(otherEnd, 0, other.length)));
        },
        toLocaleString: function(encoding, start, end) { return this.toString(encoding, start, end); },
        toJSON: function() {
            return { type: 'Buffer', data: Array.from(this) };
        }
    };

    // The bytes of each 2, 4 or 8 turned about.
    [2, 4, 8].forEach(function(size) {
        methods['swap' + size * 8] = function() {
            if (this.length % size) {
                throw coded(new RangeError('Buffer size must be a multiple of ' + size * 8 + '-bits'), 'ERR_INVALID_BUFFER_SIZE');
            }
            for (var at = 0; at < this.length; at += size) {
                for (var i = 0; i < size / 2; i++) {
                    var b = this[at + i];
                    this[at + i] = this[at + size - 1 - i];
                    this[at + size - 1 - i] = b;
                }
            }
            return this;
        };
    });

    // Whole numbers of 1 to 6 bytes: readUIntBE(offset, byteLength), writeIntLE(value, offset, byteLength)
    // and the rest.
    function checkWidth(size) {
        if (typeof size !== 'number') throw coded(new TypeError('The "byteLength" argument must be of type number'), 'ERR_INVALID_ARG_TYPE');
        if (!(size >= 1 && size <= 6) || Math.floor(size) !== size) {
            throw coded(new RangeError('The value of "byteLength" is out of range. It must be >= 1 and <= 6. Received ' + size), 'ERR_OUT_OF_RANGE');
        }
    }
    ['LE', 'BE'].forEach(function(order) {
        [false, true].forEach(function(unsigned) {
            function read(offset, size) {
                checkWidth(size);
                offset = checkOffset(offset, size, this.length);
                var value = 0;
                for (var i = 0; i < size; i++) value = value * 256 + this[offset + (order === 'LE' ? size - 1 - i : i)];
                return unsigned || value < Math.pow(2, 8 * size - 1) ? value : value - Math.pow(2, 8 * size);
            }
            function write(value, offset, size) {
                checkWidth(size);
                offset = checkOffset(offset, size, this.length);
                value = Number(value);
                var all = Math.pow(2, 8 * size), least = unsigned ? 0 : -all / 2, most = (unsigned ? all : all / 2) - 1;
                if (value < least || value > most) throw outside('write' + stem, value, least, most);
                var left = Math.trunc(value) || 0;
                if (left < 0) left += all;
                for (var i = 0; i < size; i++) {
                    this[offset + (order === 'LE' ? i : size - 1 - i)] = left % 256;
                    left = Math.floor(left / 256);
                }
                return offset + size;
            }
            var stem = (unsigned ? 'UInt' : 'Int') + order;
            methods['read' + stem] = read;
            methods['write' + stem] = write;
            if (unsigned) {
                methods['readUint' + order] = read;
                methods['writeUint' + order] = write;
            }
        });
    });

    // Numbers read and written, as DataView has them: readInt16LE(offset), writeInt16LE(value, offset) and
    // the rest. A whole number that does not fit throws, as Node's does.
    var numbers = [['Int', 8], ['Int', 16], ['Int', 32], ['Float', 32], ['Double', 64], ['BigInt', 64]];
    numbers.forEach(function(kind) {
        var name = kind[0], bits = kind[1], size = bits / 8, big = name === 'BigInt';
        var whole = name === 'Int' || big;
        (whole ? [false, true] : [false]).forEach(function(unsigned) {
            var view = name === 'Double' ? 'Float64' : name === 'Float' ? 'Float32'
                : big ? (unsigned ? 'BigUint64' : 'BigInt64') : (unsigned ? 'Uint' : 'Int') + bits;
            var least, most;
            if (big) {
                least = unsigned ? BigInt(0) : -(BigInt(1) << BigInt(63));
                most = (BigInt(1) << BigInt(unsigned ? 64 : 63)) - BigInt(1);
            } else if (whole) {
                least = unsigned ? 0 : -Math.pow(2, bits - 1);
                most = Math.pow(2, unsigned ? bits : bits - 1) - 1;
            }
            (bits === 8 ? [''] : ['LE', 'BE']).forEach(function(order) {
                var little = order === 'LE';
                var stem = (big ? 'Big' : '') + (unsigned ? 'UInt' : big ? 'Int' : name) + (whole ? bits : '') + order;
                var get = DataView.prototype['get' + view], set = DataView.prototype['set' + view];
                function read(offset) {
                    offset = checkOffset(offset, size, this.length);
                    return get.call(new DataView(this.buffer, this.byteOffset, this.length), offset, little);
                }
                function write(value, offset) {
                    offset = checkOffset(offset, size, this.length);
                    if (!big) value = Number(value);
                    if (whole && (value < least || value > most)) throw outside('write' + stem, value, least, most);
                    set.call(new DataView(this.buffer, this.byteOffset, this.length), offset, value, little);
                    return offset + size;
                }
                methods['read' + stem] = read;
                methods['write' + stem] = write;
                if (unsigned) {
                    methods['read' + stem.replace('UInt', 'Uint')] = read;
                    methods['write' + stem.replace('UInt', 'Uint')] = write;
                }
            });
        });
    });

    var bufferPrototype = Object.create(Uint8Array.prototype);
    Object.keys(methods).forEach(function(name) {
        Object.defineProperty(bufferPrototype, name, { value: methods[name], writable: true, configurable: true });
    });
    Object.defineProperty(bufferPrototype, 'constructor', { value: Buffer, writable: true, configurable: true });
    Object.defineProperty(bufferPrototype, 'parent', { get: function() { return this.buffer; }, configurable: true });
    Object.defineProperty(bufferPrototype, 'offset', { get: function() { return this.byteOffset; }, configurable: true });
    // <Buffer 68 69>, as util.inspect and the console print it.
    function inspect() {
        var most = bufferModule.INSPECT_MAX_BYTES, shown = Math.min(this.length, most), text = '';
        for (var i = 0; i < shown; i++) text += ' ' + HEX[this[i] >> 4] + HEX[this[i] & 0xf];
        var more = this.length - shown;
        return '<Buffer' + text + (more > 0 ? ' ... ' + more + ' more byte' + (more > 1 ? 's' : '') : '') + '>';
    }
    Object.defineProperty(bufferPrototype, 'inspect', { value: inspect, writable: true, configurable: true });
    Object.defineProperty(bufferPrototype, Symbol.for('nodejs.util.inspect.custom'), { value: inspect, writable: true, configurable: true });
    Buffer.prototype = bufferPrototype;

    globalThis.Buffer = Buffer;

    function bytesOf(input) {
        if (input instanceof ArrayBuffer) return new Uint8Array(input);
        if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
        throw coded(new TypeError('The "input" argument must be an instance of ArrayBuffer, Buffer, or TypedArray'), 'ERR_INVALID_ARG_TYPE');
    }

    function SlowBuffer(size) { return Buffer.allocUnsafeSlow(size); }
    SlowBuffer.prototype = bufferPrototype;

    var bufferModule = {
        Buffer: Buffer,
        SlowBuffer: SlowBuffer,
        INSPECT_MAX_BYTES: 50,
        kMaxLength: MAX_LENGTH,
        kStringMaxLength: 0x1fffffe8,
        constants: { MAX_LENGTH: MAX_LENGTH, MAX_STRING_LENGTH: 0x1fffffe8 },
        isAscii: function(input) { return bytesOf(input).every(function(b) { return b < 0x80; }); },
        isUtf8: function(input) {
            var bytes = bytesOf(input);
            try { new TextDecoder('utf-8', { fatal: true }).decode(bytes); return true; } catch (e) { return false; }
        },
        // From one encoding to another; what the second has not got is '?'.
        transcode: function(source, from, to) {
            var text = bytesToStr(bytesOf(source), from), kind = normEnc(to);
            if (kind === 'ascii' || kind === 'latin1') {
                var most = kind === 'ascii' ? 0x7f : 0xff;
                text = Array.from(text, function(c) { return c.length > 1 || c.charCodeAt(0) > most ? '?' : c; }).join('');
            }
            return Buffer.from(text, kind);
        },
        // The Blob of a URL of URL.createObjectURL().
        resolveObjectURL: function(id) {
            return (globalThis.__brokit_getBlobByURL && globalThis.__brokit_getBlobByURL(String(id))) || undefined;
        }
    };
    // The web's own, which may be installed after this.
    ['atob', 'btoa', 'Blob', 'File'].forEach(function(name) {
        Object.defineProperty(bufferModule, name, { get: function() { return globalThis[name]; }, enumerable: true, configurable: true });
    });

    globalThis.__brokit_modules = globalThis.__brokit_modules || {};
    globalThis.__brokit_modules['buffer'] = bufferModule;
})();
