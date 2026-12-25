// HPACK (RFC 7541), HTTP/2's form for headers: an Encoder and a Decoder for
// each direction of a connection. Headers are flat lists of names and values.

(function() {
    'use strict';

    var Buffer = globalThis.Buffer;

    // ── Huffman ──────────────────────────────────────────────────────────────

    // How long each byte's code is, by the RFC's appendix B; the last is the
    // end's. The codes themselves count up from the shortest, in the order of
    // the bytes, so they need no table.
    var LENGTHS = [
        13, 23, 28, 28, 28, 28, 28, 28, 28, 24, 30, 28, 28, 30, 28, 28, 28, 28, 28, 28, 28, 28, 30, 28, 28, 28, 28, 28, 28, 28, 28, 28,
        6, 10, 10, 12, 13, 6, 8, 11, 10, 10, 8, 11, 8, 6, 6, 6, 5, 5, 5, 6, 6, 6, 6, 6, 6, 6, 7, 8, 15, 6, 12, 10,
        13, 6, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 7, 8, 7, 8, 13, 19, 13, 14, 6,
        15, 5, 6, 5, 6, 5, 6, 6, 6, 5, 7, 7, 6, 6, 6, 5, 6, 7, 6, 5, 5, 6, 7, 7, 7, 7, 7, 15, 11, 14, 13, 28,
        20, 22, 20, 20, 22, 22, 22, 23, 22, 23, 23, 23, 23, 23, 24, 23, 24, 24, 22, 23, 24, 23, 23, 23, 23, 21, 22, 23, 22, 23, 23, 24,
        22, 21, 20, 22, 22, 23, 23, 21, 23, 22, 22, 24, 21, 22, 23, 23, 21, 21, 22, 21, 23, 22, 23, 23, 20, 22, 22, 22, 23, 22, 22, 23,
        26, 26, 20, 19, 22, 23, 22, 25, 26, 26, 26, 27, 27, 26, 24, 25, 19, 21, 26, 27, 27, 26, 27, 24, 21, 21, 26, 26, 28, 27, 27, 27,
        20, 24, 20, 21, 22, 21, 21, 23, 22, 22, 25, 25, 24, 24, 26, 23, 26, 27, 26, 26, 27, 27, 27, 27, 27, 28, 27, 27, 27, 27, 27, 26,
        30
    ];
    var kEnd = 256;
    var codes = new Uint32Array(257);
    var bySize = new Uint16Array(257);      // the bytes in the order of their codes
    var firstCode = new Uint32Array(32);    // of each length
    var firstAt = new Uint16Array(32);      // where its bytes begin in bySize
    var counts = new Uint16Array(32);
    (function() {
        var code = 0, at = 0;
        for (var size = 1; size <= 30; size++) {
            code *= 2;
            firstCode[size] = code;
            firstAt[size] = at;
            for (var i = 0; i < 257; i++) {
                if (LENGTHS[i] !== size) continue;
                codes[i] = code++;
                bySize[at++] = i;
                counts[size]++;
            }
        }
    })();

    function broken(why) { return new Error('HPACK: ' + why); }

    function expand(bytes, from, to) {
        var out = '', code = 0, size = 0;
        for (var i = from; i < to; i++) {
            var byte = bytes[i];
            for (var bit = 7; bit >= 0; bit--) {
                code = code * 2 + ((byte >> bit) & 1);
                size++;
                if (size > 30) throw broken('a code that does not exist');
                var nth = code - firstCode[size];
                if (nth >= 0 && nth < counts[size]) {
                    var value = bySize[firstAt[size] + nth];
                    if (value === kEnd) throw broken('the end\'s code in a string');
                    out += String.fromCharCode(value);
                    code = size = 0;
                }
            }
        }
        // What is left over is the beginning of the end's code: ones.
        if (size > 7 || code !== Math.pow(2, size) - 1) throw broken('wrong padding');
        return out;
    }

    // ── The tables ───────────────────────────────────────────────────────────

    var STATIC = [
        [':authority', ''], [':method', 'GET'], [':method', 'POST'], [':path', '/'], [':path', '/index.html'], [':scheme', 'http'],
        [':scheme', 'https'], [':status', '200'], [':status', '204'], [':status', '206'], [':status', '304'], [':status', '400'],
        [':status', '404'], [':status', '500'], ['accept-charset', ''], ['accept-encoding', 'gzip, deflate'], ['accept-language', ''],
        ['accept-ranges', ''], ['accept', ''], ['access-control-allow-origin', ''], ['age', ''], ['allow', ''], ['authorization', ''],
        ['cache-control', ''], ['content-disposition', ''], ['content-encoding', ''], ['content-language', ''], ['content-length', ''],
        ['content-location', ''], ['content-range', ''], ['content-type', ''], ['cookie', ''], ['date', ''], ['etag', ''], ['expect', ''],
        ['expires', ''], ['from', ''], ['host', ''], ['if-match', ''], ['if-modified-since', ''], ['if-none-match', ''], ['if-range', ''],
        ['if-unmodified-since', ''], ['last-modified', ''], ['link', ''], ['location', ''], ['max-forwards', ''], ['proxy-authenticate', ''],
        ['proxy-authorization', ''], ['range', ''], ['referer', ''], ['refresh', ''], ['retry-after', ''], ['server', ''], ['set-cookie', ''],
        ['strict-transport-security', ''], ['transfer-encoding', ''], ['user-agent', ''], ['vary', ''], ['via', ''], ['www-authenticate', '']
    ];
    var staticPairs = new Map(), staticNames = new Map();
    STATIC.forEach(function(pair, i) {
        staticPairs.set(pair[0] + '\0' + pair[1], i + 1);
        if (!staticNames.has(pair[0])) staticNames.set(pair[0], i + 1);
    });

    function costOf(name, value) { return name.length + value.length + 32; }

    // What has been said lately, newest first by its index.
    function Table(limit) {
        this.limit = limit;
        this.size = 0;
        this.entries = [];      // oldest first
        this.dropped = 0;       // how many have gone from the front of it, ever
    }
    Table.prototype.shrink = function(to) {
        var n = 0;
        while (this.size > to) {
            this.size -= costOf(this.entries[n][0], this.entries[n][1]);
            n++;
        }
        if (!n) return;
        this.entries.splice(0, n);
        this.dropped += n;
    };
    Table.prototype.add = function(name, value) {
        var cost = costOf(name, value);
        this.shrink(Math.max(0, this.limit - cost));
        if (cost > this.limit) return false;
        this.entries.push([name, value]);
        this.size += cost;
        return true;
    };

    // ── Decoder ──────────────────────────────────────────────────────────────

    // `limit`: the largest table the other side may have, which it was told.
    function Decoder(limit) {
        this._most = limit;
        this._table = new Table(limit);
        this._at = 0;
    }

    Decoder.prototype._number = function(bytes, bits) {
        var most = (1 << bits) - 1, n = bytes[this._at++] & most, scale = 1;
        if (n < most) return n;
        for (;;) {
            if (this._at >= bytes.length) throw broken('it ends in a number');
            var byte = bytes[this._at++];
            n += (byte & 127) * scale;
            if (n > 0xffffff) throw broken('a number that is too large');
            if (!(byte & 128)) return n;
            scale *= 128;
        }
    };
    Decoder.prototype._text = function(bytes) {
        if (this._at >= bytes.length) throw broken('it ends before a string');
        var short = bytes[this._at] & 128, size = this._number(bytes, 7), from = this._at;
        if (from + size > bytes.length) throw broken('it ends in a string');
        this._at += size;
        return short ? expand(bytes, from, from + size) : bytes.toString('latin1', from, from + size);
    };
    Decoder.prototype._entry = function(index) {
        var entries = this._table.entries;
        var entry = index <= STATIC.length ? STATIC[index - 1] : entries[entries.length - (index - STATIC.length)];
        if (!entry) throw broken('no entry ' + index);
        return entry;
    };

    // { headers, sensitive, tooLarge }: the names that were never to be kept
    // are `sensitive`. More than `most` bytes of headers are read, as the
    // table needs them to be, and not returned.
    Decoder.prototype.decode = function(bytes, most) {
        var headers = [], sensitive = [], total = 0, began = false;
        this._at = 0;
        while (this._at < bytes.length) {
            var first = bytes[this._at], name, value;
            if ((first & 0xe0) === 0x20) {
                if (began) throw broken('a table size after a header');
                var limit = this._number(bytes, 5);
                if (limit > this._most) throw broken('a table that is too large');
                this._table.limit = limit;
                this._table.shrink(limit);
                continue;
            }
            began = true;
            if (first & 128) {
                var known = this._entry(this._number(bytes, 7));
                name = known[0];
                value = known[1];
            } else {
                var kept = (first & 64) !== 0, index = this._number(bytes, kept ? 6 : 4);
                name = index ? this._entry(index)[0] : this._text(bytes);
                value = this._text(bytes);
                if (kept) this._table.add(name, value);
                else if (first & 16) sensitive.push(name);
            }
            total += costOf(name, value);
            if (total <= most) headers.push(name, value);
        }
        return { headers: headers, sensitive: sensitive, tooLarge: total > most };
    };

    // ── Encoder ──────────────────────────────────────────────────────────────

    function Encoder() {
        this._table = new Table(4096);
        this._where = new Map();        // a pair's place, counting every one ever added
        this._resized = false;
        this._lowest = 4096;
        this._out = Buffer.allocUnsafe(1024);
        this._at = 0;
    }

    // The other side takes a table no larger than this.
    Encoder.prototype.setLimit = function(limit) {
        limit = Math.min(4096, limit);
        if (limit === this._table.limit) return;
        this._table.limit = limit;
        this._table.shrink(limit);
        this._lowest = this._resized ? Math.min(this._lowest, limit) : limit;
        this._resized = true;
    };

    Encoder.prototype._room = function(n) {
        if (this._at + n <= this._out.length) return;
        var more = Buffer.allocUnsafe(Math.max(this._out.length * 2, this._at + n));
        this._out.copy(more, 0, 0, this._at);
        this._out = more;
    };
    Encoder.prototype._number = function(lead, bits, n) {
        this._room(8);
        var most = (1 << bits) - 1;
        if (n < most) { this._out[this._at++] = lead | n; return; }
        this._out[this._at++] = lead | most;
        n -= most;
        while (n > 127) {
            this._out[this._at++] = (n & 127) | 128;
            n = Math.floor(n / 128);
        }
        this._out[this._at++] = n;
    };
    Encoder.prototype._text = function(text) {
        var bits = 0, i;
        for (i = 0; i < text.length; i++) bits += LENGTHS[text.charCodeAt(i) & 255];
        var size = Math.ceil(bits / 8);
        if (size >= text.length) {
            this._number(0, 7, text.length);
            this._room(text.length);
            this._at += this._out.write(text, this._at, 'latin1');
            return;
        }
        this._number(128, 7, size);
        this._room(size);
        var out = this._out, at = this._at, have = 0, count = 0;    // `count` bits of `have`, fewer than 8 between codes
        for (i = 0; i < text.length; i++) {
            var c = text.charCodeAt(i) & 255, left = LENGTHS[c], code = codes[c];
            while (left > 0) {
                var take = Math.min(left, 8 - count);
                left -= take;
                have = (have << take) | ((code >>> left) & ((1 << take) - 1));
                count += take;
                if (count === 8) { out[at++] = have; have = count = 0; }
            }
        }
        if (count) out[at++] = (have << (8 - count)) | (255 >> count);
        this._at = at;
    };

    // What changes from one message to the next is not worth a place.
    var passing = { ':path': 1, 'content-length': 1, 'date': 1, 'etag': 1, 'last-modified': 1, 'if-none-match': 1, 'if-modified-since': 1,
        'age': 1, 'location': 1 };

    // `sensitive`: the names neither side, nor any in between, is to keep.
    Encoder.prototype.encode = function(headers, sensitive) {
        var table = this._table, where = this._where;
        this._at = 0;
        if (this._resized) {
            this._resized = false;
            if (this._lowest < table.limit) this._number(0x20, 5, this._lowest);    // (it emptied the table on the way)
            this._number(0x20, 5, table.limit);
        }
        for (var i = 0; i < headers.length; i += 2) {
            var name = headers[i], value = headers[i + 1], pair = name + '\0' + value;
            var secret = !!sensitive && sensitive.indexOf(name) >= 0, index = secret ? undefined : staticPairs.get(pair);
            if (index === undefined && !secret) {
                var place = where.get(pair);
                if (place !== undefined && place >= table.dropped) index = STATIC.length + table.entries.length - (place - table.dropped);
            }
            if (index !== undefined) { this._number(128, 7, index); continue; }
            index = staticNames.get(name) || 0;
            var keep = !secret && !passing[name] && costOf(name, value) <= table.limit / 4;
            if (secret) this._number(16, 4, index);
            else if (keep) this._number(64, 6, index);
            else this._number(0, 4, index);
            if (!index) this._text(name);
            this._text(value);
            if (keep && table.add(name, value)) {
                where.set(pair, table.dropped + table.entries.length - 1);
                if (where.size > 512) where.forEach(function(place, key) { if (place < table.dropped) where.delete(key); });
            }
        }
        return Buffer.from(this._out.subarray(0, this._at));
    };

    globalThis.__brokit_modules['__hpack'] = { Encoder: Encoder, Decoder: Decoder };
})();
