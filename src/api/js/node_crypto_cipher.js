// The part of require('crypto') that is ciphers, derived keys and random
// numbers: AES in CBC, ECB, CTR and GCM as streams (crypto_cipher.cpp),
// PBKDF2, HKDF, scrypt, randomInt and randomFill. scrypt is OpenSSL's: Windows
// has none and it throws there.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var native = globalThis.__brokit_keys;
    var crypto = node('crypto');
    var Transform = node('stream').Transform;
    var StringDecoder = node('string_decoder').StringDecoder;
    var Buffer = globalThis.Buffer;
    var toBytes = crypto.__bytes.toBytes, encodeOut = crypto.__bytes.encodeOut;
    var keys = crypto.__keys;

    // The bytes of a key given as bytes, text or a secret KeyObject.
    function keyBytes(key, encoding, name) {
        var object = keys.given(key);
        if (!object) return toBytes(key, encoding, name);
        if (object.type !== 'secret') {
            throw node.error(TypeError, 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', 'Invalid key object type ' + object.type + ', expected secret.');
        }
        return object.export();
    }

    // ── Ciphers ──────────────────────────────────────────────────────────────

    // OpenSSL's numbers for them.
    var IDS = {
        'aes-128-cbc': 419, 'aes-128-ctr': 904, 'aes-128-ecb': 418, 'aes-128-gcm': 895,
        'aes-192-cbc': 423, 'aes-192-ctr': 905, 'aes-192-ecb': 422, 'aes-192-gcm': 898,
        'aes-256-cbc': 427, 'aes-256-ctr': 906, 'aes-256-ecb': 426, 'aes-256-gcm': 901
    };

    function parse(name) {
        var m = /^(?:id-)?aes-?(128|192|256)-?(ecb|cbc|ctr|gcm)$/i.exec(name);
        return m ? { size: m[1] / 8, mode: m[2].toLowerCase(), name: 'aes-' + m[1] + '-' + m[2].toLowerCase() } : null;
    }
    function invalidState(what) {
        return node.error(Error, 'ERR_CRYPTO_INVALID_STATE', 'Invalid state for operation ' + what);
    }
    function needTagLength(n) {
        if (typeof n !== 'number' || n % 1 || n < 12 || n > 16) {
            throw node.error(TypeError, 'ERR_CRYPTO_INVALID_AUTH_TAG', 'Invalid authentication tag length: ' + n);
        }
        return n;
    }

    function start(self, encrypt, algorithm, key, iv, options) {
        if (typeof algorithm !== 'string') throw node.badArg('cipher', 'of type string', algorithm);
        var kind = parse(algorithm);
        if (!kind) throw node.error(Error, 'ERR_CRYPTO_UNKNOWN_CIPHER', 'Unknown cipher');
        var secret = keyBytes(key, options && options.encoding, 'key');
        if (iv === undefined) throw node.badArg('iv', 'of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView', iv);
        var from = iv === null ? new Uint8Array(0) : toBytes(iv, undefined, 'iv');
        if (secret.length !== kind.size) throw node.error(RangeError, 'ERR_CRYPTO_INVALID_KEYLEN', 'Invalid key length');
        if (kind.mode === 'gcm' ? !from.length : from.length !== (kind.mode === 'ecb' ? 0 : 16)) {
            throw node.error(TypeError, 'ERR_CRYPTO_INVALID_IV', 'Invalid initialization vector');
        }
        var tagLength = options && options.authTagLength;
        if (kind.mode === 'gcm' && tagLength !== undefined) needTagLength(tagLength);
        var cipher = native.cipher(kind.mode, encrypt, secret, from);
        if (!cipher) throw keys.failed('Making the cipher');
        Transform.call(self, options);
        Object.defineProperty(self, '_state', { value: {
            cipher: cipher, mode: kind.mode, tagLength: tagLength, tag: false, started: false, done: false, decoder: null, encoding: undefined
        } });
    }

    // What a call answers: bytes when it names no encoding, whatever the calls
    // before it named, else text. The text is in one encoding from the first
    // such call to the last, a character's bytes kept together.
    function out(state, bytes, encoding, last) {
        if (!encoding || encoding === 'buffer') return Buffer.from(bytes);
        encoding = String(encoding).toLowerCase();
        if (!state.decoder) {
            state.decoder = new StringDecoder(encoding);
            state.encoding = encoding;
        } else if (state.encoding !== encoding) {
            throw node.error(Error, 'ERR_CRYPTO_INVALID_STATE', 'Cannot change encoding');
        }
        return last ? state.decoder.end(Buffer.from(bytes)) : state.decoder.write(Buffer.from(bytes));
    }

    var methods = {
        update: function(data, inputEncoding, outputEncoding) {
            var state = this._state;
            if (state.done) throw invalidState('update');
            var bytes = toBytes(data, inputEncoding, 'data');
            state.started = true;
            var made = state.cipher.update(bytes);
            if (!made) throw keys.failed('Cipher update');
            return out(state, made, outputEncoding, false);
        },
        final: function(outputEncoding) {
            var state = this._state;
            if (state.done) throw invalidState('final');
            state.done = true;
            var made = state.cipher.finish();
            if (!made) {
                if (state.mode === 'gcm') throw new Error('Unsupported state or unable to authenticate data');
                throw node.error(Error, 'ERR_OSSL_BAD_DECRYPT', 'bad decrypt or wrong final block length');
            }
            return out(state, made, outputEncoding, true);
        },
        setAutoPadding: function(on) {
            if (this._state.done) throw invalidState('setAutoPadding');
            this._state.cipher.setPadding(on === undefined || !!on);
            return this;
        },
        setAAD: function(data, options) {
            var state = this._state;
            var bytes = toBytes(data, options && options.encoding, 'buffer');
            if (state.done || state.started || !state.cipher.aad(bytes)) throw invalidState('setAAD');
            return this;
        },
        _transform: function(chunk, encoding, callback) {
            var made;
            try { made = this.update(chunk, encoding); } catch (e) { callback(e); return; }
            callback(null, made.length ? made : undefined);
        },
        _flush: function(callback) {
            var made;
            try { made = this.final(); } catch (e) { callback(e); return; }
            callback(null, made.length ? made : undefined);
        }
    };

    function Cipheriv(cipher, key, iv, options) {
        if (!(this instanceof Cipheriv)) return new Cipheriv(cipher, key, iv, options);
        start(this, true, cipher, key, iv, options);
    }
    function Decipheriv(cipher, key, iv, options) {
        if (!(this instanceof Decipheriv)) return new Decipheriv(cipher, key, iv, options);
        start(this, false, cipher, key, iv, options);
    }
    node.inherits(Cipheriv, Transform);
    node.inherits(Decipheriv, Transform);
    Object.assign(Cipheriv.prototype, methods, {
        getAuthTag: function() {
            var state = this._state;
            if (state.mode !== 'gcm' || !state.done) throw invalidState('getAuthTag');
            return Buffer.from(state.cipher.getTag().subarray(0, state.tagLength || 16));
        }
    });
    Object.assign(Decipheriv.prototype, methods, {
        setAuthTag: function(tag, encoding) {
            var state = this._state;
            if (state.mode !== 'gcm' || state.done || state.tag) throw invalidState('setAuthTag');
            var bytes = toBytes(tag, encoding, 'buffer');
            needTagLength(bytes.length);
            if (state.tagLength !== undefined && bytes.length !== state.tagLength) {
                throw node.error(TypeError, 'ERR_CRYPTO_INVALID_AUTH_TAG', 'Invalid authentication tag length: ' + bytes.length);
            }
            state.cipher.setTag(bytes);
            state.tag = true;
            return this;
        }
    });

    function getCipherInfo(name, options) {
        var kind = typeof name === 'number' ? parse(Object.keys(IDS).filter(function(n) { return IDS[n] === name; })[0] || '') : parse(String(name));
        if (!kind) return undefined;
        var iv = kind.mode === 'ecb' ? undefined : kind.mode === 'gcm' ? 12 : 16;
        if (options && options.keyLength !== undefined && options.keyLength !== kind.size) return undefined;
        if (options && options.ivLength !== undefined) {
            if (kind.mode === 'gcm' ? options.ivLength < 1 : options.ivLength !== iv) return undefined;
            iv = options.ivLength;
        }
        var info = { mode: kind.mode, name: kind.name, nid: IDS[kind.name] };
        if (kind.mode === 'cbc' || kind.mode === 'ecb') info.blockSize = 16;
        if (iv !== undefined) info.ivLength = iv;
        info.keyLength = kind.size;
        return info;
    }

    // ── Derived keys ─────────────────────────────────────────────────────────

    function whole(name, value, least, most) {
        if (typeof value !== 'number') throw node.badArg(name, 'of type number', value);
        if (!Number.isInteger(value) || value < least || value > most) throw node.outOfRange(name, '>= ' + least + ' && <= ' + most, value);
        return value;
    }
    // The call `run(background)` makes, now or for a callback.
    function derive(run, make, callback) {
        if (callback === undefined) return make(run(false));
        callback = keys.ready(callback);
        var made = run(true);
        if (made === false) throw noScrypt();
        keys.settle(made, callback, make);
    }
    function derived(bytes) {
        if (bytes === false) throw noScrypt();
        if (!bytes) throw keys.failed('Deriving bits');
        return Buffer.from(bytes);
    }
    function noScrypt() {
        return node.error(Error, 'ERR_CRYPTO_SCRYPT_NOT_SUPPORTED', 'Scrypt algorithm not supported');
    }

    function pbkdf2(password, salt, iterations, size, digest, callback) {
        password = keyBytes(password, undefined, 'password');
        salt = toBytes(salt, undefined, 'salt');
        whole('iterations', iterations, 1, 2147483647);
        whole('keylen', size, 0, 2147483647);
        var hash = keys.hashNamed(digest).web;
        return derive(function(background) { return native.pbkdf2(hash, password, salt, iterations, size, background); }, derived, callback);
    }

    var HASH_SIZE = { 'SHA-1': 20, 'SHA-256': 32, 'SHA-384': 48, 'SHA-512': 64 };
    function hkdf(digest, key, salt, info, size, callback) {
        var hash = keys.hashNamed(digest).web;
        key = keyBytes(key, undefined, 'ikm');
        salt = toBytes(salt, undefined, 'salt');
        info = toBytes(info, undefined, 'info');
        whole('length', size, 0, 2147483647);
        if (info.length > 1024) throw node.outOfRange('info', 'must not contain more than 1024 bytes', info.length);
        if (size > 255 * HASH_SIZE[hash]) throw node.error(RangeError, 'ERR_CRYPTO_INVALID_KEYLEN', 'Invalid key length');
        return derive(function(background) { return native.hkdf(hash, key, salt, info, size, background); },
            function(bytes) { return new Uint8Array(derived(bytes)).buffer; }, callback);
    }

    function scrypt(password, salt, size, options, callback) {
        options = options || {};
        password = keyBytes(password, undefined, 'password');
        salt = toBytes(salt, undefined, 'salt');
        whole('keylen', size, 0, 2147483647);
        function pick(a, b, otherwise) {
            return options[a] !== undefined ? options[a] : options[b] !== undefined ? options[b] : otherwise;
        }
        var N = whole('N', pick('N', 'cost', 16384), 0, 4294967295), r = whole('r', pick('r', 'blockSize', 8), 0, 4294967295);
        var p = whole('p', pick('p', 'parallelization', 1), 0, 4294967295);
        var most = whole('maxmem', options.maxmem === undefined ? 32 * 1024 * 1024 : options.maxmem, 0, Number.MAX_SAFE_INTEGER);
        var why = N < 2 || Math.log2(N) % 1 !== 0 || !r || !p ? '' : 128 * N * r > most ? ': memory limit exceeded' : null;
        if (why !== null) throw node.error(RangeError, 'ERR_CRYPTO_INVALID_SCRYPT_PARAMS', 'Invalid scrypt params' + why);
        return derive(function(background) { return native.scrypt(password, salt, N, r, p, most, size, background); }, derived, callback);
    }

    // ── Random numbers ───────────────────────────────────────────────────────

    function randomInt(min, max, callback) {
        if (max === undefined || typeof max === 'function') {
            callback = max;
            max = min;
            min = 0;
        }
        if (!Number.isSafeInteger(min)) throw node.badArg('min', 'a safe integer', min);
        if (!Number.isSafeInteger(max)) throw node.badArg('max', 'a safe integer', max);
        if (max <= min) throw node.outOfRange('max', 'greater than the value of "min" (' + min + ')', max);
        var range = max - min;
        if (range > 0xFFFFFFFFFFFF) throw node.outOfRange('max - min', '<= 281474976710655', range);
        // A draw past the last whole multiple of the range is drawn again.
        var limit = 0x1000000000000 - 0x1000000000000 % range, n;
        do {
            n = crypto.randomBytes(6).reduce(function(sum, b) { return sum * 256 + b; }, 0);
        } while (n >= limit);
        if (callback === undefined) return min + n % range;
        keys.later(keys.ready(callback), null, min + n % range);
    }

    // `offset` and `size` count the target's elements.
    function fill(target, offset, size) {
        var buffer = target instanceof ArrayBuffer;
        if (!buffer && !ArrayBuffer.isView(target)) throw node.badArg('buf', 'an instance of ArrayBuffer, Buffer, TypedArray, or DataView', target);
        var unit = target.BYTES_PER_ELEMENT || 1;
        var view = buffer ? new Uint8Array(target) : new Uint8Array(target.buffer, target.byteOffset, target.byteLength);
        var from = whole('offset', offset === undefined ? 0 : offset, 0, view.length / unit) * unit;
        var length = size === undefined ? view.length - from : whole('size', size, 0, (view.length - from) / unit) * unit;
        view.set(crypto.randomBytes(length), from);
        return target;
    }

    var mine = {
        Cipheriv: Cipheriv, Decipheriv: Decipheriv,
        createCipheriv: function(cipher, key, iv, options) { return new Cipheriv(cipher, key, iv, options); },
        createDecipheriv: function(cipher, key, iv, options) { return new Decipheriv(cipher, key, iv, options); },
        getCiphers: function() { return Object.keys(IDS); },
        getCipherInfo: getCipherInfo,
        pbkdf2: function(password, salt, iterations, size, digest, callback) {
            node.needFunction('callback', callback);
            pbkdf2(password, salt, iterations, size, digest, callback);
        },
        pbkdf2Sync: function(password, salt, iterations, size, digest) { return pbkdf2(password, salt, iterations, size, digest); },
        hkdf: function(digest, key, salt, info, size, callback) {
            node.needFunction('callback', callback);
            hkdf(digest, key, salt, info, size, callback);
        },
        hkdfSync: function(digest, key, salt, info, size) { return hkdf(digest, key, salt, info, size); },
        scrypt: function(password, salt, size, options, callback) {
            if (typeof options === 'function') { callback = options; options = undefined; }
            node.needFunction('callback', callback);
            scrypt(password, salt, size, options, callback);
        },
        scryptSync: function(password, salt, size, options) { return scrypt(password, salt, size, options); },
        randomInt: randomInt,
        randomFillSync: fill,
        randomFill: function(target, offset, size, callback) {
            if (typeof offset === 'function') { callback = offset; offset = size = undefined; }
            else if (typeof size === 'function') { callback = size; size = undefined; }
            node.needFunction('callback', callback);
            keys.later(keys.ready(callback), null, fill(target, offset, size));
        }
    };
    Object.keys(mine).forEach(function(name) {
        Object.defineProperty(crypto, name, { value: mine[name], writable: true, configurable: true, enumerable: true });
    });
})();
