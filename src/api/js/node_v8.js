// Node's `v8`, as far as it is not about V8: serialize() and deserialize(),
// in V8's own format (version 15), and the heap's sizes, which are bronze's.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var Buffer = globalThis.Buffer;
    var VERSION = 15;

    function cannot(what) {
        var err = typeof DOMException === 'function' ? new DOMException(what + ' could not be cloned.', 'DataCloneError') : new Error(what + ' could not be cloned.');
        return err;
    }

    // The kinds of view as Node numbers them (its serializer writes them as
    // host objects of its own).
    var views = [Int8Array, Uint8Array, Uint8ClampedArray, Int16Array, Uint16Array, Int32Array, Uint32Array, Float32Array,
        Float64Array, DataView, Buffer, BigInt64Array, BigUint64Array];

    // ── Writing ──────────────────────────────────────────────────────────────

    function Serializer() {
        this._bytes = new Uint8Array(256);
        this._length = 0;
        this._ids = new Map();
    }
    Serializer.prototype._room = function(n) {
        if (this._length + n <= this._bytes.length) return;
        var bigger = new Uint8Array(Math.max(this._bytes.length * 2, this._length + n));
        bigger.set(this._bytes.subarray(0, this._length));
        this._bytes = bigger;
    };
    Serializer.prototype._byte = function(b) { this._room(1); this._bytes[this._length++] = b; };
    Serializer.prototype._tag = function(c) { this._byte(c.charCodeAt(0)); };
    Serializer.prototype._varint = function(n) {
        while (n >= 128) { this._byte((n % 128) | 128); n = Math.floor(n / 128); }
        this._byte(n);
    };
    Serializer.prototype._text = function(s) {
        var wide = /[^\0-\xFF]/.test(s), i;
        if (!wide) {
            this._tag('"');
            this._varint(s.length);
            this._room(s.length);
            for (i = 0; i < s.length; i++) this._bytes[this._length++] = s.charCodeAt(i);
            return;
        }
        // (Its units begin at an even place.)
        var size = s.length * 2, prefix = 1;
        for (var n = size; n >= 128; n = Math.floor(n / 128)) prefix++;
        if ((this._length + 1 + prefix) & 1) this._byte(0);
        this._tag('c');
        this._varint(size);
        this._room(size);
        for (i = 0; i < s.length; i++) {
            var c = s.charCodeAt(i);
            this._bytes[this._length++] = c & 255;
            this._bytes[this._length++] = c >> 8;
        }
    };
    Serializer.prototype._bigint = function(v) {
        var negative = v < BigInt(0), digits = [], mask = BigInt(255);
        for (var rest = negative ? -v : v; rest > BigInt(0); rest >>= BigInt(8)) digits.push(Number(rest & mask));
        while (digits.length % 8) digits.push(0);
        this._varint(digits.length * 2 + (negative ? 1 : 0));
        this.writeRawBytes(Uint8Array.from(digits));
    };
    Serializer.prototype._properties = function(object, keys) {
        var self = this;
        keys.forEach(function(k) {
            if (/^(?:0|[1-9]\d{0,8})$/.test(k)) self._number(Number(k));
            else self._text(k);
            self.writeValue(object[k]);
        });
        return keys.length;
    };
    Serializer.prototype._number = function(v) {
        if ((v | 0) === v && !Object.is(v, -0) && v >= -0x40000000 && v < 0x40000000) {
            this._tag('I');
            this._varint(((v << 1) ^ (v >> 31)) >>> 0);
        } else {
            this._tag('N');
            this.writeDouble(v);
        }
    };

    Serializer.prototype.writeHeader = function() { this._byte(0xFF); this._byte(VERSION); };
    Serializer.prototype.writeUint32 = function(n) { this._varint(n >>> 0); };
    Serializer.prototype.writeUint64 = function(high, low) { this._varint((high >>> 0) * 0x100000000 + (low >>> 0)); };
    Serializer.prototype.writeDouble = function(v) { this.writeRawBytes(new Uint8Array(new Float64Array([v]).buffer)); };
    Serializer.prototype.writeRawBytes = function(view) {
        var bytes = new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
        this._room(bytes.length);
        this._bytes.set(bytes, this._length);
        this._length += bytes.length;
    };
    Serializer.prototype.releaseBuffer = function() {
        var out = Buffer.from(this._bytes.buffer, 0, this._length);
        this._bytes = new Uint8Array(0);
        this._length = 0;
        return out;
    };
    Serializer.prototype.transferArrayBuffer = function() {};
    Serializer.prototype._writeHostObject = function() { throw cannot('#<Object>'); };

    Serializer.prototype.writeValue = function(v) {
        var self = this;
        switch (typeof v) {
            case 'undefined': this._tag('_'); return true;
            case 'boolean': this._tag(v ? 'T' : 'F'); return true;
            case 'number': this._number(v); return true;
            case 'bigint': this._tag('Z'); this._bigint(v); return true;
            case 'string': this._text(v); return true;
            case 'object': break;
            default: throw cannot(typeof v === 'symbol' ? String(v) : String(v).split('\n')[0]);
        }
        if (v === null) { this._tag('0'); return true; }
        if (this._ids.has(v)) { this._tag('^'); this._varint(this._ids.get(v)); return true; }
        this._ids.set(v, this._ids.size);

        if (ArrayBuffer.isView(v)) { this._tag('\\'); this._writeHostObject(v); return true; }
        if (Array.isArray(v)) {
            var keys = Object.keys(v), whole = keys.length >= v.length;
            for (var i = 0; whole && i < v.length; i++) whole = keys[i] === String(i);
            if (whole) {
                this._tag('A');
                this._varint(v.length);
                for (i = 0; i < v.length; i++) this.writeValue(v[i]);
                var extra = this._properties(v, keys.slice(v.length));
                this._tag('$');
                this._varint(extra);
            } else {
                this._tag('a');
                this._varint(v.length);
                var some = this._properties(v, keys);
                this._tag('@');
                this._varint(some);
            }
            this._varint(v.length);
            return true;
        }
        if (v instanceof Date) { this._tag('D'); this.writeDouble(v.getTime()); return true; }
        if (v instanceof RegExp) {
            this._tag('R');
            this._text(v.source);
            this._varint(['g', 'i', 'm', 'y', 'u', 's', null, 'd', 'v'].reduce(function(bits, f, n) {
                return f && v.flags.indexOf(f) >= 0 ? bits | (1 << n) : bits;
            }, 0));
            return true;
        }
        if (v instanceof Map) {
            var entries = Array.from(v);
            this._tag(';');
            entries.forEach(function(e) { self.writeValue(e[0]); self.writeValue(e[1]); });
            this._tag(':');
            this._varint(entries.length * 2);
            return true;
        }
        if (v instanceof Set) {
            var items = Array.from(v);
            this._tag("'");
            items.forEach(function(e) { self.writeValue(e); });
            this._tag(',');
            this._varint(items.length);
            return true;
        }
        if (v instanceof ArrayBuffer) {
            this._tag('B');
            this._varint(v.byteLength);
            this.writeRawBytes(new Uint8Array(v));
            return true;
        }
        if (v instanceof Boolean) { this._tag(v.valueOf() ? 'y' : 'x'); return true; }
        if (v instanceof Number) { this._tag('n'); this.writeDouble(v.valueOf()); return true; }
        if (v instanceof String) { this._tag('s'); this._text(v.valueOf()); return true; }
        if (v instanceof Error) {
            this._tag('r');
            var kind = { EvalError: 'E', RangeError: 'R', ReferenceError: 'F', SyntaxError: 'S', TypeError: 'T', URIError: 'U' }[v.name];
            if (kind) this._tag(kind);
            if (v.message) { this._tag('m'); this._text(String(v.message)); }
            if (v.stack) { this._tag('s'); this._text(String(v.stack)); }
            this._tag('.');
            return true;
        }
        if (v instanceof Promise || v instanceof WeakMap || v instanceof WeakSet) throw cannot('#<' + v.constructor.name + '>');
        this._tag('o');
        var n = this._properties(v, Object.keys(v));
        this._tag('{');
        this._varint(n);
        return true;
    };

    function DefaultSerializer() { Serializer.call(this); }
    node.inherits(DefaultSerializer, Serializer);
    DefaultSerializer.prototype._writeHostObject = function(view) {
        var kind = Buffer.isBuffer(view) ? 10 : views.findIndex(function(V, i) { return i !== 10 && view instanceof V; });
        this.writeUint32(kind);
        this.writeUint32(view.byteLength);
        this.writeRawBytes(view);
    };

    // ── Reading ──────────────────────────────────────────────────────────────

    function Deserializer(buffer) {
        if (!ArrayBuffer.isView(buffer)) throw node.badArg('buffer', 'an instance of Buffer, TypedArray, or DataView', buffer);
        this.buffer = node.buffer(buffer);
        this._at = 0;
        this._objects = [];
    }
    function bad() { return new Error('Unable to deserialize cloned data.'); }

    Deserializer.prototype._byte = function() {
        if (this._at >= this.buffer.length) throw bad();
        return this.buffer[this._at++];
    };
    Deserializer.prototype._tag = function() {
        for (var b = this._byte(); b === 0; b = this._byte());
        return String.fromCharCode(b);
    };
    Deserializer.prototype._peek = function() {
        var was = this._at, tag = this._tag();
        this._at = was;
        return tag;
    };
    Deserializer.prototype._varint = function() {
        for (var n = 0, unit = 1;; unit *= 128) {
            var b = this._byte();
            n += (b & 127) * unit;
            if (b < 128) return n;
        }
    };
    Deserializer.prototype._keep = function(object) { this._objects.push(object); return object; };
    // Values up to the tag `end`.
    Deserializer.prototype._until = function(end) {
        var list = [];
        while (this._peek() !== end) list.push(this.readValue());
        this._tag();
        return list;
    };
    Deserializer.prototype._into = function(object, end) {
        while (this._peek() !== end) {
            var key = this.readValue();
            Object.defineProperty(object, key, { value: this.readValue(), writable: true, enumerable: true, configurable: true });
        }
        this._tag();
        this._varint();
        return object;
    };

    Deserializer.prototype.readHeader = function() {
        if (this._byte() !== 0xFF) throw bad();
        this._version = this._varint();
        if (this._version > VERSION) throw bad();
        return true;
    };
    Deserializer.prototype.getWireFormatVersion = function() { return this._version; };
    Deserializer.prototype.readUint32 = function() { return this._varint() >>> 0; };
    Deserializer.prototype.readUint64 = function() {
        var n = this._varint();
        return [Math.floor(n / 0x100000000), n >>> 0];
    };
    Deserializer.prototype.readDouble = function() { return this.readRawBytes(8).readDoubleLE(0); };
    Deserializer.prototype.readRawBytes = function(n) {
        if (this._at + n > this.buffer.length) throw bad();
        this._at += n;
        return this.buffer.subarray(this._at - n, this._at);
    };
    Deserializer.prototype.transferArrayBuffer = function() {};
    Deserializer.prototype._readHostObject = function() { throw bad(); };

    Deserializer.prototype.readValue = function() {
        var self = this, tag = this._tag(), out, bits;
        switch (tag) {
            case '_': case '-': return undefined;
            case '0': return null;
            case 'T': return true;
            case 'F': return false;
            case 'I': bits = this._varint(); return (bits >>> 1) ^ -(bits & 1);
            case 'U': return this._varint();
            case 'N': return this.readDouble();
            case 'Z':
                bits = this._varint();
                out = BigInt(0);
                Array.from(this.readRawBytes(Math.floor(bits / 2))).reverse().forEach(function(b) { out = (out << BigInt(8)) | BigInt(b); });
                return bits & 1 ? -out : out;
            case '"': return this.readRawBytes(this._varint()).toString('latin1');
            case 'c': return this.readRawBytes(this._varint()).toString('utf16le');
            case 'S': return this.readRawBytes(this._varint()).toString('utf8');
            case '^':
                bits = this._varint();
                if (bits >= this._objects.length) throw bad();
                return this._objects[bits];
            case 'o': return this._into(this._keep({}), '{');
            case 'A':
                bits = this._varint();
                out = this._keep(new Array(bits));
                for (var i = 0; i < bits; i++) {
                    if (this._peek() === '-') this._tag();   // a hole
                    else out[i] = this.readValue();
                }
                this._into(out, '$');
                this._varint();
                return out;
            case 'a':
                out = this._keep(new Array(this._varint()));
                this._into(out, '@');
                this._varint();
                return out;
            case 'D': return this._keep(new Date(this.readDouble()));
            case 'R':
                var source = this.readValue();
                bits = this._varint();
                return this._keep(new RegExp(source, ['g', 'i', 'm', 'y', 'u', 's', '', 'd', 'v'].filter(function(f, n) { return bits & (1 << n); }).join('')));
            case ';':
                out = this._keep(new Map());
                var pairs = this._until(':');
                for (var p = 0; p + 1 < pairs.length; p += 2) out.set(pairs[p], pairs[p + 1]);
                this._varint();
                return out;
            case "'":
                out = this._keep(new Set());
                this._until(',').forEach(function(v) { out.add(v); });
                this._varint();
                return out;
            case 'B':
                var bytes = Uint8Array.from(this.readRawBytes(this._varint()));
                return this._keep(bytes.buffer);
            case 'y': return this._keep(new Boolean(true));
            case 'x': return this._keep(new Boolean(false));
            case 'n': return this._keep(new Number(this.readDouble()));
            case 's': return this._keep(new String(this.readValue()));
            case 'r': return this._error();
            case '\\':
                // (Its place is taken before what is in it is read.)
                bits = this._objects.push(undefined) - 1;
                out = this._readHostObject();
                self._objects[bits] = out;
                return out;
        }
        throw bad();
    };
    Deserializer.prototype._error = function() {
        var at = this._objects.push(undefined) - 1, Ctor = Error, message, stack;
        for (;;) {
            var tag = this._tag();
            if (tag === '.') break;
            if (tag === 'm') message = this.readValue();
            else if (tag === 's') stack = this.readValue();
            else if (tag === 'c') this.readValue();
            else Ctor = { E: EvalError, R: RangeError, F: ReferenceError, S: SyntaxError, T: TypeError, U: URIError }[tag] || Error;
        }
        var err = message === undefined ? new Ctor() : new Ctor(message);
        if (stack !== undefined) Object.defineProperty(err, 'stack', { value: stack, writable: true, configurable: true });
        this._objects[at] = err;
        return err;
    };

    function DefaultDeserializer(buffer) { Deserializer.call(this, buffer); }
    node.inherits(DefaultDeserializer, Deserializer);
    DefaultDeserializer.prototype._readHostObject = function() {
        var kind = this.readUint32(), size = this.readUint32(), View = views[kind];
        if (!View) throw bad();
        var copy = Uint8Array.from(this.readRawBytes(size));
        if (View === Buffer) return Buffer.from(copy.buffer, 0, size);
        return new View(copy.buffer, 0, size / (View.BYTES_PER_ELEMENT || 1));
    };

    // ── The module ───────────────────────────────────────────────────────────

    function heap() { return globalThis.process.memoryUsage(); }
    function unsupported(name) {
        return function() { throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'v8.' + name + '() is not supported: this is not V8'); };
    }

    globalThis.__brokit_modules['v8'] = {
        serialize: function(value) {
            var s = new DefaultSerializer();
            s.writeHeader();
            s.writeValue(value);
            return s.releaseBuffer();
        },
        deserialize: function(buffer) {
            var d = new DefaultDeserializer(buffer);
            d.readHeader();
            return d.readValue();
        },
        Serializer: Serializer, Deserializer: Deserializer,
        DefaultSerializer: DefaultSerializer, DefaultDeserializer: DefaultDeserializer,
        getHeapStatistics: function() {
            var m = heap(), limit = 4 * 1024 * 1024 * 1024;
            return {
                total_heap_size: m.heapTotal, total_heap_size_executable: 0, total_physical_size: m.heapTotal,
                total_available_size: Math.max(0, limit - m.heapUsed), used_heap_size: m.heapUsed, heap_size_limit: limit,
                malloced_memory: 0, peak_malloced_memory: 0, does_zap_garbage: 0, number_of_native_contexts: 1,
                number_of_detached_contexts: 0, total_global_handles_size: 0, used_global_handles_size: 0, external_memory: m.external || 0
            };
        },
        getHeapSpaceStatistics: function() {
            var m = heap();
            return [{
                space_name: 'heap', space_size: m.heapTotal, space_used_size: m.heapUsed,
                space_available_size: m.heapTotal - m.heapUsed, physical_space_size: m.heapTotal
            }];
        },
        cachedDataVersionTag: function() { return 0; },
        setFlagsFromString: function() {},     // (V8's flags; there is nothing for them to change)
        getHeapSnapshot: unsupported('getHeapSnapshot'),
        writeHeapSnapshot: unsupported('writeHeapSnapshot'),
        startupSnapshot: { isBuildingSnapshot: function() { return false; } }
    };
})();
