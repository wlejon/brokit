// require('crypto'): Node's crypto module. The hashing is native and
// incremental (crypto_hash.cpp, __brokit_hash), so a multi-gigabyte file is
// hashed a chunk at a time and never held whole; randomness and
// crypto.subtle are the web crypto global's, which this module also carries
// as `webcrypto`.
//
//   createHash(alg)       md5, sha1, sha256, sha384, sha512 (any case, 'SHA-256' too)
//   createHmac(alg, key)
//   hash(alg, data, outputEncoding = 'hex')     one shot
//   getHashes(), randomBytes(n[, cb]), randomUUID(), getRandomValues(a),
//   timingSafeEqual(a, b), webcrypto, subtle
//
// Keys, signatures, ciphers, derived keys and certificates are in files of
// their own, run when one of their names is first read (node_modules.js).
//
// update(data[, inputEncoding]) takes a string (utf8 unless named: hex,
// base64, base64url, latin1/binary, ascii, utf16le), a Buffer, a TypedArray,
// a DataView or an ArrayBuffer; digest([encoding]) answers a Buffer, or a
// string in hex, base64, base64url or latin1/binary.
(function() {
    'use strict';

    var native = globalThis.__brokit_hash;
    var web = globalThis.crypto;
    var ALGORITHMS = ['md5', 'sha1', 'sha256', 'sha384', 'sha512'];

    function codedError(code, message, Ctor) {
        var e = new (Ctor || Error)(message);
        e.code = code;
        return e;
    }

    function base64urlToBase64(s) {
        s = s.replace(/-/g, '+').replace(/_/g, '/');
        while (s.length % 4) s += '=';
        return s;
    }

    function toBytes(data, enc, what) {
        if (typeof data === 'string') {
            var e = enc ? String(enc).toLowerCase() : 'utf8';
            if (e === 'base64url') return Buffer.from(base64urlToBase64(data), 'base64');
            if (e === 'buffer') e = 'utf8';
            return Buffer.from(data, e);
        }
        if (data instanceof ArrayBuffer) return new Uint8Array(data);
        if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        throw codedError('ERR_INVALID_ARG_TYPE',
            'The "' + what + '" argument must be of type string or an instance of Buffer, TypedArray, DataView or ArrayBuffer',
            TypeError);
    }

    function encodeOut(u8, enc) {
        if (enc === undefined || enc === null || enc === 'buffer') {
            return typeof Buffer === 'function' ? Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength) : u8;
        }
        var e = String(enc).toLowerCase();
        if (e === 'hex') {
            var s = '';
            for (var i = 0; i < u8.length; i++) s += (u8[i] < 16 ? '0' : '') + u8[i].toString(16);
            return s;
        }
        var b = Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength);
        if (e === 'base64url') return b.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        return b.toString(e);
    }

    function Hash(handle, alg) {
        this._h = handle;
        this._alg = alg;
        this._done = false;
    }
    Hash.prototype.update = function(data, inputEncoding) {
        if (this._done) throw codedError('ERR_CRYPTO_HASH_FINALIZED', 'Digest already called');
        this._h.update(toBytes(data, inputEncoding, 'data'));
        return this;
    };
    Hash.prototype.digest = function(encoding) {
        if (this._done) throw codedError('ERR_CRYPTO_HASH_FINALIZED', 'Digest already called');
        this._done = true;
        return encodeOut(this._h.digest(), encoding);
    };
    Hash.prototype.copy = function() {
        if (this._done) throw codedError('ERR_CRYPTO_HASH_FINALIZED', 'Digest already called');
        return new Hash(this._h.copy(), this._alg);
    };

    function Hmac(handle, alg) {
        this._h = handle;
        this._alg = alg;
        this._done = false;
    }
    Hmac.prototype.update = Hash.prototype.update;
    // A second digest() of an Hmac answers empty, as Node's does.
    Hmac.prototype.digest = function(encoding) {
        if (this._done) return encodeOut(new Uint8Array(0), encoding);
        this._done = true;
        return encodeOut(this._h.digest(), encoding);
    };

    function createHash(algorithm) {
        var h = native.create(String(algorithm), false);
        if (!h) throw new Error('Digest method not supported');
        return new Hash(h, String(algorithm));
    }

    function createHmac(algorithm, key) {
        // (A secret KeyObject, or its bytes.)
        var secret = key !== null && typeof key === 'object' && key.type === 'secret' && typeof key.export === 'function';
        var k = toBytes(secret ? key.export() : key, 'utf8', 'key');
        var h = native.create(String(algorithm), true, k);
        if (!h) throw new Error('Invalid digest: ' + algorithm);
        return new Hmac(h, String(algorithm));
    }

    function hash(algorithm, data, outputEncoding) {
        return createHash(algorithm).update(data).digest(outputEncoding === undefined ? 'hex' : outputEncoding);
    }

    function randomBytes(size, callback) {
        var n = Number(size);
        if (!(n >= 0) || n > 0x7fffffff || Math.floor(n) !== n) {
            throw codedError('ERR_OUT_OF_RANGE', 'The value of "size" is out of range. Received ' + size, RangeError);
        }
        var u8 = new Uint8Array(n);
        for (var off = 0; off < n; off += 65536) web.getRandomValues(u8.subarray(off, Math.min(n, off + 65536)));
        var buf = encodeOut(u8);
        if (typeof callback === 'function') {
            setTimeout(function() { callback(null, buf); }, 0);
            return undefined;
        }
        return buf;
    }

    function timingSafeEqual(a, b) {
        var x = toBytes(a, undefined, 'buf1');
        var y = toBytes(b, undefined, 'buf2');
        if (x.length !== y.length) {
            throw codedError('ERR_CRYPTO_TIMING_SAFE_EQUAL_LENGTH', 'Input buffers must have the same byte length', RangeError);
        }
        var diff = 0;
        for (var i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
        return diff === 0;
    }

    var mod = {
        createHash: createHash,
        createHmac: createHmac,
        hash: hash,
        getHashes: function() { return ALGORITHMS.slice(); },
        randomBytes: randomBytes,
        randomUUID: function() { return web.randomUUID(); },
        getRandomValues: function(a) { return web.getRandomValues(a); },
        timingSafeEqual: timingSafeEqual,
        webcrypto: web,
        subtle: web.subtle,
        Hash: Hash,
        Hmac: Hmac,
    };

    // For node_crypto_keys.js, node_crypto_cipher.js and node_x509.js.
    Object.defineProperty(mod, '__bytes', { value: { toBytes: toBytes, encodeOut: encodeOut } });

    var modules = globalThis.__brokit_modules || (globalThis.__brokit_modules = {});
    modules['crypto'] = mod;
    // Their names, where node_modules.js has run; it looks for this module
    // itself when it runs later.
    var nodeModules = Object.getOwnPropertyDescriptor(modules, '__node');
    if (nodeModules && nodeModules.value.crypto) nodeModules.value.crypto(mod);
})();
