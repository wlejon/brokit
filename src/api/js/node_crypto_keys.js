// The keys of require('crypto'): KeyObject, reading and writing PEM, DER and
// JWK, making keys, signing and verifying, RSA-OAEP, and Diffie-Hellman over
// curves. The cryptography is the platform's library (crypto_keys.cpp).
//
// Keys are RSA, EC on P-256, P-384 and P-521, Ed25519 and X25519. What the
// library cannot do throws a NotSupportedError: Ed25519 on Windows. RSA's
// PKCS#1 v1.5 encryption and Diffie-Hellman over primes are not here. An
// encrypted private key is PKCS#8 with PBES2 (PBKDF2 and AES-CBC), what
// OpenSSL writes; the older encrypted forms are refused.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var native = globalThis.__brokit_keys;
    var crypto = node('crypto');
    var Buffer = globalThis.Buffer;
    var toBytes = crypto.__bytes.toBytes, encodeOut = crypto.__bytes.encodeOut;
    var BIG = typeof BigInt === 'function' ? BigInt : null;

    var constants = {
        RSA_PKCS1_PADDING: 1, RSA_PKCS1_OAEP_PADDING: 4, RSA_PKCS1_PSS_PADDING: 6,
        RSA_PSS_SALTLEN_DIGEST: -1, RSA_PSS_SALTLEN_MAX_SIGN: -2, RSA_PSS_SALTLEN_AUTO: -2,
        POINT_CONVERSION_COMPRESSED: 2, POINT_CONVERSION_UNCOMPRESSED: 4, POINT_CONVERSION_HYBRID: 6
    };

    // Node's names for the curves, OpenSSL's and the standard's.
    var CURVES = {
        'prime256v1': 'P-256', 'P-256': 'P-256', 'secp256r1': 'P-256',
        'secp384r1': 'P-384', 'P-384': 'P-384', 'secp521r1': 'P-521', 'P-521': 'P-521'
    };
    var OPENSSL_CURVES = { 'P-256': 'prime256v1', 'P-384': 'secp384r1', 'P-521': 'secp521r1' };
    var FIELD = { 'P-256': 32, 'P-384': 48, 'P-521': 66 };
    var OKP = { Ed25519: 'ed25519', X25519: 'x25519' };
    var HASHES = { sha1: 'SHA-1', sha256: 'SHA-256', sha384: 'SHA-384', sha512: 'SHA-512' };

    function notSupported(what) {
        return new globalThis.DOMException(what + ' is not supported by this platform\'s cryptography library', 'NotSupportedError');
    }
    function unreadable(why) {
        return node.error(Error, 'ERR_OSSL_UNSUPPORTED', 'error:1E08010C:DECODER routines::unsupported' + (why ? ' (' + why + ')' : ''));
    }
    function failed(what) {
        return node.error(Error, 'ERR_CRYPTO_OPERATION_FAILED', what + ' failed');
    }

    // { name: 'sha256', web: 'SHA-256' } for 'sha256', 'SHA256', 'RSA-SHA256'.
    function hashNamed(name) {
        if (typeof name !== 'string') throw node.badArg('algorithm', 'of type string', name);
        var plain = name.toLowerCase().replace(/^rsa-|^ecdsa-with-/, '').replace(/-/g, '');
        if (!HASHES[plain]) throw node.error(Error, 'ERR_CRYPTO_INVALID_DIGEST', 'Invalid digest: ' + name);
        return { name: plain, web: HASHES[plain] };
    }

    // A callback is called as from the event loop: what it throws is the
    // program's error, not a promise's.
    function later(callback, err, a, b) {
        globalThis.setTimeout(function() {
            if (err) callback(err);
            else callback(null, a, b);
        }, 0);
    }
    // A program's callback, which runs in the async context it was given in.
    function ready(callback) {
        node.needFunction('callback', callback);
        return globalThis.__brokit_async_bind ? globalThis.__brokit_async_bind(callback) : callback;
    }
    function settle(promise, callback, make) {
        promise.then(make).then(function(v) { later(callback, null, v); }, function(e) { later(callback, e); });
    }

    // ── DER and PEM ──────────────────────────────────────────────────────────

    // One element of `u8` at `at`: its tag, the span of its body, and where the
    // next begins. Throws for what is no DER.
    function element(u8, at, end) {
        var tag = u8[at], p = at + 1, n = u8[p++];
        if (p > end) throw unreadable();
        if (n & 0x80) {
            var count = n & 0x7f;
            if (!count || count > 4 || p + count > end) throw unreadable();
            for (n = 0; count > 0; count--) n = n * 256 + u8[p++];
        }
        if (p + n > end) throw unreadable();
        return { tag: tag, at: at, start: p, end: p + n, body: u8.subarray(p, p + n), raw: u8.subarray(at, p + n) };
    }
    // The elements inside one.
    function children(parent) {
        var u8 = parent.body, out = [];
        for (var at = 0; at < u8.length;) {
            var e = element(u8, at, u8.length);
            out.push(e);
            at = e.end;
        }
        return out;
    }
    function oid(body) {
        var out = [], n = 0;
        for (var i = 0; i < body.length; i++) {
            n = n * 128 + (body[i] & 0x7f);
            if (body[i] & 0x80) continue;
            if (!out.length) {
                var first = Math.min(2, Math.floor(n / 40));
                out.push(first, n - first * 40);
            } else {
                out.push(n);
            }
            n = 0;
        }
        return out.join('.');
    }
    function tlv(tag) {
        var parts = Array.prototype.slice.call(arguments, 1);
        var body = Buffer.concat(parts.map(function(p) { return Buffer.from(p); }));
        var head = [tag], n = body.length;
        if (n < 0x80) head.push(n);
        else if (n < 0x100) head.push(0x81, n);
        else if (n < 0x10000) head.push(0x82, n >> 8, n & 255);
        else head.push(0x83, n >> 16, (n >> 8) & 255, n & 255);
        return Buffer.concat([Buffer.from(head), body]);
    }
    function derOid(text) {
        var n = text.split('.').map(Number), out = [n[0] * 40 + n[1]];
        n.slice(2).forEach(function(v) {
            var group = [v % 128];
            for (v = Math.floor(v / 128); v > 0; v = Math.floor(v / 128)) group.unshift(v % 128 | 0x80);
            out = out.concat(group);
        });
        return tlv(0x06, out);
    }
    // A positive INTEGER of big-endian bytes.
    function derInteger(bytes) {
        var i = 0;
        while (i < bytes.length - 1 && bytes[i] === 0) i++;
        var body = bytes.subarray(i);
        return body[0] & 0x80 ? tlv(0x02, [0], body) : tlv(0x02, body);
    }
    function numberBytes(n) {
        var out = [];
        do { out.unshift(n % 256); n = Math.floor(n / 256); } while (n > 0);
        return Buffer.from(out);
    }

    function pemOf(label, der) {
        var text = encodeOut(der, 'base64');
        return '-----BEGIN ' + label + '-----\n' + (text.match(/.{1,64}/g) || []).join('\n') + '\n-----END ' + label + '-----\n';
    }
    // The first block whose label `wanted` accepts.
    function pemBlock(text, wanted) {
        var re = /-----BEGIN ([A-Z0-9 ]+)-----([\s\S]*?)-----END \1-----/g, m;
        while ((m = re.exec(text))) {
            if (!wanted(m[1])) continue;
            if (/Proc-Type:.*ENCRYPTED/.test(m[2])) throw unreadable('encrypted PKCS#1 and SEC1 keys are not read; use PKCS#8');
            return { label: m[1], der: toBytes(m[2].replace(/[^A-Za-z0-9+\/=]/g, ''), 'base64') };
        }
        return null;
    }

    // ── Encrypted PKCS#8: PBES2 ──────────────────────────────────────────────

    var PBES2 = '1.2.840.113549.1.5.13', PBKDF2 = '1.2.840.113549.1.5.12';
    var PRF = {
        '1.2.840.113549.2.7': 'SHA-1', '1.2.840.113549.2.9': 'SHA-256',
        '1.2.840.113549.2.10': 'SHA-384', '1.2.840.113549.2.11': 'SHA-512'
    };
    var AES_CBC = { '2.16.840.1.101.3.4.1.2': 16, '2.16.840.1.101.3.4.1.22': 24, '2.16.840.1.101.3.4.1.42': 32 };
    var ROUNDS = 2048;   // (OpenSSL's, for the keys written here)

    function small(e) {
        var n = 0;
        if (!e || e.tag !== 0x02 || e.body.length > 6) throw unreadable();
        for (var i = 0; i < e.body.length; i++) n = n * 256 + e.body[i];
        return n;
    }
    // The children of a SEQUENCE.
    function sequence(e) {
        if (!e || e.tag !== 0x30) throw unreadable();
        return children(e);
    }

    function runCipher(encrypt, key, iv, data) {
        var c = native.cipher('cbc', encrypt, key, iv);
        var a = c && c.update(data), b = a && c.finish();
        return b ? Buffer.concat([Buffer.from(a), Buffer.from(b)]) : null;
    }

    function needPassphrase(passphrase, encoding) {
        if (passphrase === undefined || passphrase === null) {
            throw node.error(TypeError, 'ERR_MISSING_PASSPHRASE', 'Passphrase required for encrypted key');
        }
        return toBytes(passphrase, encoding, 'key.passphrase');
    }

    function decryptPkcs8(der, passphrase, encoding) {
        var secret = needPassphrase(passphrase, encoding);
        var top = sequence(element(der, 0, der.length));
        var scheme = sequence(top[0]);
        if (scheme[0].tag !== 0x06 || oid(scheme[0].body) !== PBES2 || !top[1]) throw unreadable('not a PBES2 key');
        var params = sequence(scheme[1]);
        var kdf = sequence(params[0]), cipher = sequence(params[1]);
        var keySize = AES_CBC[oid(cipher[0].body)];
        if (oid(kdf[0].body) !== PBKDF2 || !keySize || !cipher[1]) throw unreadable('only PBKDF2 with AES-CBC');
        var how = sequence(kdf[1]), hash = 'SHA-1';
        how.slice(2).forEach(function(e) { if (e.tag === 0x30) hash = PRF[oid(children(e)[0].body)]; });
        if (!how[0] || how[0].tag !== 0x04 || !hash) throw unreadable();
        var key = native.pbkdf2(hash, secret, how[0].body, small(how[1]), keySize, false);
        var plain = key && runCipher(false, key, cipher[1].body, top[1].body);
        if (!plain) throw node.error(Error, 'ERR_OSSL_BAD_DECRYPT', 'error:1C800064:Provider routines::bad decrypt');
        return plain;
    }

    function encryptPkcs8(der, cipher, passphrase, encoding) {
        var m = /^aes-?(128|192|256)-cbc$/i.exec(cipher);
        if (!m) throw node.error(Error, 'ERR_CRYPTO_UNKNOWN_CIPHER', 'Unknown cipher: ' + cipher + ' (keys are encrypted with AES-CBC)');
        var size = m[1] / 8, secret = needPassphrase(passphrase, encoding);
        var salt = crypto.randomBytes(16), iv = crypto.randomBytes(16);
        var data = runCipher(true, native.pbkdf2('SHA-256', secret, salt, ROUNDS, size, false), iv, der);
        if (!data) throw failed('Encrypting the key');
        var cipherOid = Object.keys(AES_CBC).filter(function(id) { return AES_CBC[id] === size; })[0];
        var kdf = tlv(0x30, derOid(PBKDF2), tlv(0x30, tlv(0x04, salt), derInteger(numberBytes(ROUNDS)),
            tlv(0x30, derOid('1.2.840.113549.2.9'), tlv(0x05))));
        return tlv(0x30, tlv(0x30, derOid(PBES2), tlv(0x30, kdf, tlv(0x30, derOid(cipherOid), tlv(0x04, iv)))), tlv(0x04, data));
    }

    // ── KeyObject ────────────────────────────────────────────────────────────

    var making = null;   // (what a constructor called from here is given)

    function KeyObject(type, handle) {
        if (making === null) {
            if (type !== 'secret' && type !== 'public' && type !== 'private') throw node.badValue('type', 'is invalid', type);
            throw node.error(TypeError, 'ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor');
        }
        Object.defineProperty(this, 'type', { value: type, enumerable: true });
        // A secret's bytes, or the native key.
        Object.defineProperty(this, '_key', { value: handle });
    }
    function SecretKeyObject(handle) { KeyObject.call(this, 'secret', handle); }
    function AsymmetricKeyObject() {}
    function PublicKeyObject(handle) { KeyObject.call(this, 'public', handle); }
    function PrivateKeyObject(handle) { KeyObject.call(this, 'private', handle); }
    node.inherits(SecretKeyObject, KeyObject);
    node.inherits(AsymmetricKeyObject, KeyObject);
    node.inherits(PublicKeyObject, AsymmetricKeyObject);
    node.inherits(PrivateKeyObject, AsymmetricKeyObject);
    Object.defineProperty(KeyObject.prototype, Symbol.toStringTag, { value: 'KeyObject', configurable: true });

    function make(Ctor, handle) {
        making = Ctor;
        try { return new Ctor(handle); } finally { making = null; }
    }
    // The native key read, or the error of what the native half answered.
    function read(handle, what) {
        if (handle === false) throw notSupported(what || 'This key');
        if (!handle) throw unreadable();
        return handle;
    }
    function isKey(value) { return value instanceof KeyObject; }

    KeyObject.from = function(key) {
        var data = native.fromCryptoKey(key);
        if (!data) throw node.badArg('key', 'an instance of CryptoKey', key);
        if (data.type === 'secret') return make(SecretKeyObject, Buffer.from(data.raw));
        return make(data.type === 'public' ? PublicKeyObject : PrivateKeyObject, data.key);
    };
    KeyObject.prototype.equals = function(other) {
        if (!isKey(other)) throw node.badArg('otherKeyObject', 'an instance of KeyObject', other);
        if (other.type !== this.type) return false;
        var a = this._material(), b = other._material();
        return a.length === b.length && crypto.timingSafeEqual(a, b);
    };
    KeyObject.prototype.toCryptoKey = function(algorithm, extractable, usages) {
        var format = { secret: 'raw', 'public': 'spki', 'private': 'pkcs8' }[this.type];
        return native.toCryptoKey(format, this._material(), algorithm, extractable, usages);
    };

    function getter(Ctor, name, get) {
        Object.defineProperty(Ctor.prototype, name, { get: get, enumerable: true, configurable: true });
    }
    function hidden(Ctor, name, value) {
        Object.defineProperty(Ctor.prototype, name, { value: value });
    }

    hidden(SecretKeyObject, '_material', function() { return this._key; });
    hidden(PublicKeyObject, '_material', function() { return native.toDer(this._key, 'spki'); });
    hidden(PrivateKeyObject, '_material', function() { return native.toDer(this._key, 'pkcs8'); });

    getter(SecretKeyObject, 'symmetricKeySize', function() { return this._key.length; });
    SecretKeyObject.prototype.export = function(options) {
        if (options !== undefined && (options === null || typeof options !== 'object')) throw node.badArg('options', 'of type object', options);
        var format = options && options.format;
        if (format === 'jwk') return { kty: 'oct', k: encodeOut(this._key, 'base64url') };
        if (format !== undefined && format !== 'buffer') throw node.badValue('options.format', 'is invalid', format);
        return Buffer.from(this._key);
    };

    getter(AsymmetricKeyObject, 'asymmetricKeyType', function() { return native.info(this._key).kind; });
    getter(AsymmetricKeyObject, 'asymmetricKeyDetails', function() {
        var info = native.info(this._key);
        if (info.kind === 'ec') return { namedCurve: OPENSSL_CURVES[info.curve] };
        if (info.kind !== 'rsa') return {};
        var e = native.toParts(this._key).e, hex = encodeOut(e, 'hex');
        return { modulusLength: info.bits, publicExponent: BIG ? BIG('0x' + hex) : parseInt(hex, 16) };
    });

    function toJwk(key) {
        var info = native.info(key), parts = native.toParts(key), out = {};
        function put(names) {
            names.split(' ').forEach(function(name) { if (parts[name]) out[name] = encodeOut(parts[name], 'base64url'); });
        }
        if (info.kind === 'rsa') {
            out.kty = 'RSA';
            put('n e d p q dp dq qi');
        } else if (info.kind === 'ec') {
            out.kty = 'EC';
            put('x y d');
            out.crv = info.curve;
        } else {
            out.kty = 'OKP';
            out.crv = info.kind === 'ed25519' ? 'Ed25519' : 'X25519';
            put('x d');
        }
        return out;
    }

    // A key written as `options` ask: the same for export() and the encodings
    // of generateKeyPair().
    function write(key, priv, options, name) {
        if (options === null || typeof options !== 'object') throw node.badArg(name, 'of type object', options);
        var format = options.format, type = options.type, kind = native.info(key).kind;
        if (format === 'jwk') {
            if (options.passphrase !== undefined) {
                throw node.error(Error, 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS', 'The selected key encoding jwk does not support encryption.');
            }
            return toJwk(key);
        }
        if (format !== 'pem' && format !== 'der') throw node.badValue(name + '.format', 'is invalid', format);
        if (type !== (priv ? 'pkcs8' : 'spki') && type !== 'pkcs1' && !(priv && type === 'sec1')) {
            throw node.badValue(name + '.type', 'is invalid', type);
        }
        if ((type === 'pkcs1' && kind !== 'rsa') || (type === 'sec1' && kind !== 'ec')) {
            throw node.error(Error, 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS', 'The selected key encoding ' + type +
                (type === 'pkcs1' ? ' can only be used for RSA keys.' : ' can only be used for EC keys.'));
        }
        var der = native.toDer(key, type === 'pkcs1' ? (priv ? 'pkcs1-private' : 'pkcs1-public') : type);
        var label = type === 'spki' ? 'PUBLIC KEY' : type === 'pkcs8' ? 'PRIVATE KEY'
            : type === 'sec1' ? 'EC PRIVATE KEY' : priv ? 'RSA PRIVATE KEY' : 'RSA PUBLIC KEY';
        if (priv && options.cipher !== undefined && options.cipher !== null) {
            if (type !== 'pkcs8') {
                throw node.error(Error, 'ERR_CRYPTO_INCOMPATIBLE_KEY_OPTIONS', 'The selected key encoding ' + type + ' does not support encryption.');
            }
            der = encryptPkcs8(der, options.cipher, options.passphrase, options.encoding);
            label = 'ENCRYPTED PRIVATE KEY';
        } else if (priv && options.passphrase !== undefined) {
            throw node.badValue(name + '.cipher', 'is invalid', options.cipher);
        }
        return format === 'pem' ? pemOf(label, der) : Buffer.from(der);
    }
    PublicKeyObject.prototype.export = function(options) { return write(this._key, false, options, 'options'); };
    PrivateKeyObject.prototype.export = function(options) { return write(this._key, true, options, 'options'); };

    // ── Reading keys ─────────────────────────────────────────────────────────

    function fromJwk(jwk, wantPrivate) {
        if (jwk === null || typeof jwk !== 'object') throw node.badArg('key.key', 'of type object', jwk);
        var priv = jwk.d !== undefined, parts = {}, kind, names;
        if (wantPrivate && !priv) throw invalidJwk();
        if (jwk.kty === 'RSA') {
            kind = 'rsa';
            names = priv ? 'n e d p q dp dq qi' : 'n e';
        } else if (jwk.kty === 'EC') {
            kind = 'ec';
            names = priv ? 'x y d' : 'x y';
            if (!FIELD[jwk.crv]) throw node.error(TypeError, 'ERR_CRYPTO_INVALID_CURVE', 'Invalid EC curve name: ' + jwk.crv);
        } else if (jwk.kty === 'OKP' && OKP[jwk.crv]) {
            kind = OKP[jwk.crv];
            names = priv ? 'x d' : 'x';
        } else {
            throw invalidJwk();
        }
        names.split(' ').forEach(function(name) {
            if (typeof jwk[name] !== 'string') throw invalidJwk();
            parts[name] = toBytes(jwk[name], 'base64url');
        });
        var handle = native.fromParts(kind, kind === 'ec' ? jwk.crv : '', priv, parts);
        if (handle === null) throw invalidJwk();
        return read(handle, jwk.crv || jwk.kty);
    }
    function invalidJwk() { return node.error(Error, 'ERR_CRYPTO_INVALID_JWK', 'Invalid JWK data'); }

    function isPrivateLabel(label) {
        return label === 'PRIVATE KEY' || label === 'ENCRYPTED PRIVATE KEY' || label === 'RSA PRIVATE KEY' || label === 'EC PRIVATE KEY';
    }
    function isPublicLabel(label) {
        return label === 'PUBLIC KEY' || label === 'RSA PUBLIC KEY' || label === 'CERTIFICATE';
    }
    var FORMATS = {
        'PRIVATE KEY': 'pkcs8', 'RSA PRIVATE KEY': 'pkcs1-private', 'EC PRIVATE KEY': 'sec1',
        'PUBLIC KEY': 'spki', 'RSA PUBLIC KEY': 'pkcs1-public'
    };

    // Whether a PKCS#8 SEQUENCE is the encrypted one: it begins with the
    // algorithm, where a plain one begins with its version.
    function isEncrypted(der) {
        try { return children(element(der, 0, der.length))[0].tag === 0x30; } catch (e) { return false; }
    }

    // The SubjectPublicKeyInfo inside a certificate.
    function certificateKey(der) {
        var tbs = sequence(sequence(element(der, 0, der.length))[0]);
        var at = tbs[0] && tbs[0].tag === 0xa0 ? 1 : 0;
        if (!tbs[at + 5]) throw unreadable();
        return tbs[at + 5].raw;
    }

    // The native key in what a program gave: text or bytes, or an object with
    // them and how to read them. `wantPrivate` false takes a private key too,
    // which the caller makes public.
    function readKey(input, wantPrivate, name) {
        var data = input, options = {};
        if (isPlainOptions(input)) {
            options = input;
            data = input.key;
            name = name + '.key';
        }
        if (options.format === 'jwk') return fromJwk(data, wantPrivate);
        if (typeof data !== 'string' && !ArrayBuffer.isView(data) && !(data instanceof ArrayBuffer)) {
            throw node.badArg(name, 'of type string or an instance of ArrayBuffer, Buffer, TypedArray, DataView' +
                (wantPrivate ? '' : ', KeyObject, or CryptoKey'), data);
        }
        if (options.format === undefined || options.format === 'pem') {
            var text = typeof data === 'string' && !options.encoding ? data : toBytes(data, options.encoding, name);
            if (typeof text !== 'string') text = encodeOut(text, 'latin1');
            var block = (wantPrivate ? null : pemBlock(text, isPublicLabel)) || pemBlock(text, isPrivateLabel);
            if (!block) throw unreadable();
            if (block.label === 'CERTIFICATE') return read(native.fromDer('spki', certificateKey(block.der)));
            if (block.label === 'ENCRYPTED PRIVATE KEY') {
                return read(native.fromDer('pkcs8', decryptPkcs8(block.der, options.passphrase, options.encoding)));
            }
            return read(native.fromDer(FORMATS[block.label], block.der));
        }
        if (options.format !== 'der') throw node.badValue('key.format', 'is invalid', options.format);
        var der = toBytes(data, options.encoding, name), type = options.type;
        if (type === 'spki' && !wantPrivate) return read(native.fromDer('spki', der));
        if (type === 'sec1') return read(native.fromDer('sec1', der));
        if (type === 'pkcs1') {
            return read((wantPrivate ? null : native.fromDer('pkcs1-public', der)) || native.fromDer('pkcs1-private', der));
        }
        if (type !== 'pkcs8') throw node.badValue('key.type', 'is invalid', type);
        return read(native.fromDer('pkcs8', isEncrypted(der) ? decryptPkcs8(der, options.passphrase, options.encoding) : der));
    }
    function isPlainOptions(input) {
        return input !== null && typeof input === 'object' && !isKey(input) && !ArrayBuffer.isView(input) &&
            !(input instanceof ArrayBuffer) && !native.fromCryptoKey(input);
    }
    // The KeyObject a program gave as a key or as its `key` member.
    function given(input) {
        var key = isPlainOptions(input) ? input.key : input;
        if (isKey(key)) return key;
        return key !== null && typeof key === 'object' && native.fromCryptoKey(key) ? KeyObject.from(key) : null;
    }

    function publicHalf(handle) { return native.info(handle).priv ? native.publicOf(handle) : handle; }

    function wrongType(key, expected) {
        return node.error(TypeError, 'ERR_CRYPTO_INVALID_KEY_OBJECT_TYPE', 'Invalid key object type ' + key.type + ', expected ' + expected + '.');
    }
    // The native private key, or a public one, that an operation runs with.
    function privateHandle(input, name) {
        var key = given(input);
        if (!key) return readKey(input, true, name || 'key');
        if (key.type !== 'private') throw wrongType(key, 'private');
        return key._key;
    }
    function publicHandle(input, name) {
        var key = given(input);
        if (!key) return publicHalf(readKey(input, false, name || 'key'));
        if (key.type === 'secret') throw wrongType(key, 'private or public');
        return publicHalf(key._key);
    }

    function createSecretKey(key, encoding) {
        if (typeof key !== 'string' && !ArrayBuffer.isView(key) && !(key instanceof ArrayBuffer)) {
            throw node.badArg('key', 'of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView', key);
        }
        return make(SecretKeyObject, Buffer.from(toBytes(key, encoding, 'key')));
    }
    function createPrivateKey(key) {
        if (isKey(key) || (key && isKey(key.key))) throw node.badArg('key', 'of type string or an instance of ArrayBuffer, Buffer, TypedArray, or DataView', key);
        return make(PrivateKeyObject, readKey(key, true, 'key'));
    }
    function createPublicKey(key) {
        var object = given(key);
        if (object && object.type !== 'private') throw wrongType(object, 'private');
        return make(PublicKeyObject, publicHandle(key));
    }

    // ── Making keys ──────────────────────────────────────────────────────────

    // What native.generate() is given for a type and its options.
    function pairParams(type, options) {
        if (typeof type !== 'string') throw node.badArg('type', 'of type string', type);
        if (type === 'rsa') {
            if (options === null || typeof options !== 'object') throw node.badArg('options', 'of type object', options);
            var bits = options.modulusLength, e = options.publicExponent === undefined ? 0x10001 : options.publicExponent;
            if (typeof bits !== 'number') throw node.badArg('options.modulusLength', 'of type number', bits);
            if (!(bits >= 512 && bits <= 16384) || bits % 1) throw node.outOfRange('options.modulusLength', '>= 512 && <= 16384', bits);
            if (typeof e !== 'number') throw node.badArg('options.publicExponent', 'of type number', e);
            if (!(e >= 3 && e <= 0xffffffff) || e % 2 !== 1) throw node.outOfRange('options.publicExponent', 'odd, >= 3 && <= 4294967295', e);
            return ['rsa', bits, numberBytes(e)];
        }
        if (type === 'ec') {
            if (options === null || typeof options !== 'object') throw node.badArg('options', 'of type object', options);
            if (typeof options.namedCurve !== 'string') throw node.badArg('options.namedCurve', 'of type string', options.namedCurve);
            return ['ec', curveNamed(options.namedCurve), undefined];
        }
        if (type === 'ed25519' || type === 'x25519') return [type, '', undefined];
        throw node.badValue('type', 'must be one of rsa, ec, ed25519, x25519', type);
    }
    function pairOf(handle, type, options) {
        if (handle === false) throw notSupported(type);
        if (!handle) throw failed('Key generation');
        var pub = native.publicOf(handle), pubEnc = options && options.publicKeyEncoding, privEnc = options && options.privateKeyEncoding;
        return {
            publicKey: pubEnc === undefined || pubEnc === null ? make(PublicKeyObject, pub) : write(pub, false, pubEnc, 'options.publicKeyEncoding'),
            privateKey: privEnc === undefined || privEnc === null ? make(PrivateKeyObject, handle) : write(handle, true, privEnc, 'options.privateKeyEncoding')
        };
    }
    function generateKeyPairSync(type, options) {
        var p = pairParams(type, options);
        return pairOf(native.generate(p[0], p[1], p[2], false), type, options);
    }
    function generatePair(type, options) {
        var p = pairParams(type, options);
        if (!native.supported(p[0])) throw notSupported(type);
        return native.generate(p[0], p[1], p[2], true).then(function(handle) { return pairOf(handle, type, options); });
    }
    function generateKeyPair(type, options, callback) {
        if (typeof options === 'function') { callback = options; options = undefined; }
        callback = ready(callback);
        generatePair(type, options).then(function(pair) { later(callback, null, pair.publicKey, pair.privateKey); },
            function(e) { later(callback, e); });
    }
    Object.defineProperty(generateKeyPair, Symbol.for('nodejs.util.promisify.custom'), {
        value: function(type, options) {
            return new Promise(function(resolve) { resolve(generatePair(type, options)); });
        }
    });

    function generateKeySync(type, options) {
        if (options === null || typeof options !== 'object') throw node.badArg('options', 'of type object', options);
        var bits = options.length;
        if (typeof bits !== 'number') throw node.badArg('options.length', 'of type number', bits);
        if (type === 'aes') {
            if (bits !== 128 && bits !== 192 && bits !== 256) throw node.badValue('options.length', 'must be one of: 128, 192, 256', bits);
        } else if (type === 'hmac') {
            if (!(bits >= 8 && bits <= 0x7fffffff)) throw node.outOfRange('options.length', '>= 8 && <= 2147483647', bits);
        } else {
            throw node.badValue('type', 'must be a supported key type', type);
        }
        return make(SecretKeyObject, crypto.randomBytes(Math.floor(bits / 8)));
    }
    function generateKey(type, options, callback) {
        callback = ready(callback);
        later(callback, null, generateKeySync(type, options));
    }

    // ── Signing ──────────────────────────────────────────────────────────────

    // An ECDSA signature is two numbers: beside each other natively (and in
    // 'ieee-p1363'), a DER SEQUENCE for everybody else.
    function toDerSignature(raw) {
        var half = raw.length / 2;
        return tlv(0x30, derInteger(raw.subarray(0, half)), derInteger(raw.subarray(half)));
    }
    function fromDerSignature(der, size) {
        var out = new Uint8Array(size * 2);
        try {
            var top = element(der, 0, der.length), two = sequence(top);
            if (top.end !== der.length || two.length !== 2) return null;
            two.forEach(function(e, i) {
                var body = e.body, at = 0;
                if (e.tag !== 0x02 || !body.length || (body[0] & 0x80)) throw unreadable();
                if (body[0] === 0 && body.length > 1) {
                    if (!(body[1] & 0x80)) throw unreadable();
                    at = 1;
                }
                if (body.length - at > size) throw unreadable();
                out.set(body.subarray(at), size * (i + 1) - (body.length - at));
            });
        } catch (e) {
            return null;
        }
        return out;
    }

    // How a key and its options sign: { salt, p1363 } for the native call.
    function signingOptions(input, info, hashSize, verifying) {
        var options = isPlainOptions(input) ? input : {};
        var encoding = options.dsaEncoding, padding = options.padding, salt = options.saltLength;
        if (encoding !== undefined && encoding !== 'der' && encoding !== 'ieee-p1363') throw node.badValue('options.dsaEncoding', 'is invalid', encoding);
        if (salt !== undefined && (typeof salt !== 'number' || salt % 1 || salt < -2)) throw node.badValue('options.saltLength', 'is invalid', salt);
        var out = { salt: -1, p1363: encoding === 'ieee-p1363' };
        if (info.kind !== 'rsa' || padding === undefined || padding === constants.RSA_PKCS1_PADDING) return out;
        if (padding !== constants.RSA_PKCS1_PSS_PADDING) throw node.badValue('options.padding', 'is invalid', padding);
        if (salt === constants.RSA_PSS_SALTLEN_DIGEST) {
            out.salt = hashSize;
        } else if (salt === undefined || salt === constants.RSA_PSS_SALTLEN_AUTO) {
            out.salt = verifying ? -2 : Math.floor((info.bits + 6) / 8) - hashSize - 2;
            if (!verifying && out.salt < 0) throw failed('Signing (the key is too small for the digest)');
        } else {
            out.salt = salt;
        }
        return out;
    }

    function needSigner(info) {
        if (info.kind === 'x25519') {
            throw node.error(Error, 'ERR_OSSL_EVP_OPERATION_NOT_SUPPORTED_FOR_THIS_KEYTYPE', 'x25519 keys do not sign');
        }
    }
    function signDigest(handle, input, info, hash, digest) {
        var how = signingOptions(input, info, digest.length, false);
        var sig = native.sign(handle, hash, how.salt, digest);
        if (!sig) throw failed('Signing');
        return Buffer.from(info.kind === 'ec' && !how.p1363 ? toDerSignature(sig) : sig);
    }
    function verifyDigest(handle, input, info, hash, digest, signature) {
        var how = signingOptions(input, info, digest.length, true);
        if (info.kind === 'ec') {
            var size = FIELD[info.curve];
            if (!how.p1363) signature = fromDerSignature(signature, size);
            if (!signature || signature.length !== size * 2) return false;
        }
        return native.verify(handle, hash, how.salt, digest, signature);
    }

    // What sign() and verify() of a whole message work on.
    function prepare(algorithm, data, info) {
        needSigner(info);
        data = toBytes(data, undefined, 'data');
        if (info.kind === 'ed25519') {
            if (algorithm !== undefined && algorithm !== null) {
                throw node.error(Error, 'ERR_OSSL_EVP_INVALID_DIGEST', 'Ed25519 takes the message itself: algorithm must be null');
            }
            return { hash: '', bytes: data };
        }
        var hash = hashNamed(algorithm === undefined || algorithm === null ? 'sha256' : algorithm);
        return { hash: hash.web, bytes: crypto.createHash(hash.name).update(data).digest() };
    }
    function answer(work, callback) {
        if (callback === undefined) return work();
        callback = ready(callback);
        var out, err = null;
        try { out = work(); } catch (e) { err = e; }
        later(callback, err, out);
    }
    function sign(algorithm, data, key, callback) {
        return answer(function() {
            var handle = privateHandle(key), info = native.info(handle), what = prepare(algorithm, data, info);
            return signDigest(handle, key, info, what.hash, what.bytes);
        }, callback);
    }
    function verify(algorithm, data, key, signature, callback) {
        return answer(function() {
            var handle = publicHandle(key), info = native.info(handle), what = prepare(algorithm, data, info);
            return verifyDigest(handle, key, info, what.hash, what.bytes, toBytes(signature, undefined, 'signature'));
        }, callback);
    }

    // createSign() and createVerify(): Writable streams that keep a hash.
    var Writable = node('stream').Writable;
    function Hashing(algorithm, options) {
        this._hash = hashNamed(algorithm);
        this._state = crypto.createHash(this._hash.name);
        Writable.call(this, options);
    }
    node.inherits(Hashing, Writable);
    Hashing.prototype._write = function(chunk, encoding, callback) {
        this._state.update(chunk, typeof chunk === 'string' ? encoding : undefined);
        callback();
    };
    Hashing.prototype.update = function(data, encoding) {
        this._state.update(data, encoding);
        return this;
    };
    function hashable(info) {
        needSigner(info);
        if (info.kind === 'ed25519') throw node.error(Error, 'ERR_OSSL_EVP_INVALID_DIGEST', 'Ed25519 signs whole messages: use crypto.sign(null, ...)');
    }

    function Sign(algorithm, options) {
        if (!(this instanceof Sign)) return new Sign(algorithm, options);
        Hashing.call(this, algorithm, options);
    }
    node.inherits(Sign, Hashing);
    Sign.prototype.sign = function(key, encoding) {
        if (!key) throw node.error(Error, 'ERR_CRYPTO_SIGN_KEY_REQUIRED', 'No key provided to sign');
        var handle = privateHandle(key), info = native.info(handle);
        hashable(info);
        return encodeOut(signDigest(handle, key, info, this._hash.web, this._state.digest()), encoding);
    };
    function Verify(algorithm, options) {
        if (!(this instanceof Verify)) return new Verify(algorithm, options);
        Hashing.call(this, algorithm, options);
    }
    node.inherits(Verify, Hashing);
    Verify.prototype.verify = function(key, signature, encoding) {
        var handle = publicHandle(key), info = native.info(handle);
        hashable(info);
        return verifyDigest(handle, key, info, this._hash.web, this._state.digest(), toBytes(signature, encoding, 'signature'));
    };

    // ── RSA-OAEP ─────────────────────────────────────────────────────────────

    function oaep(handle, input, data, encrypt) {
        var options = isPlainOptions(input) ? input : {};
        if (options.padding !== undefined && options.padding !== constants.RSA_PKCS1_OAEP_PADDING) {
            throw node.badValue('options.padding', 'must be RSA_PKCS1_OAEP_PADDING', options.padding);
        }
        if (native.info(handle).kind !== 'rsa') throw node.error(Error, 'ERR_CRYPTO_INCOMPATIBLE_KEY', 'Only RSA keys encrypt');
        var label = options.oaepLabel === undefined ? undefined : toBytes(options.oaepLabel, options.encoding, 'key.oaepLabel');
        var out = native.oaep(handle, encrypt, hashNamed(options.oaepHash || 'sha1').web, label, toBytes(data, options.encoding, 'buffer'));
        if (!out) throw node.error(Error, encrypt ? 'ERR_OSSL_RSA_DATA_TOO_LARGE_FOR_KEY_SIZE' : 'ERR_OSSL_RSA_OAEP_DECODING_ERROR',
            encrypt ? 'data too large for key size' : 'oaep decoding error');
        return Buffer.from(out);
    }
    function publicEncrypt(key, data) { return oaep(publicHandle(key), key, data, true); }
    function privateDecrypt(key, data) { return oaep(privateHandle(key), key, data, false); }

    // ── Diffie-Hellman ───────────────────────────────────────────────────────

    function curveNamed(name) {
        var curve = Object.prototype.hasOwnProperty.call(CURVES, name) ? CURVES[name] : undefined;
        if (!curve) throw node.error(TypeError, 'ERR_CRYPTO_INVALID_CURVE', 'Invalid EC curve name: ' + name);
        return curve;
    }

    function diffieHellman(options, callback) {
        if (options === null || typeof options !== 'object') throw node.badArg('options', 'of type object', options);
        return answer(function() {
            var mine = privateHandle(options.privateKey, 'options.privateKey'), peer = publicHandle(options.publicKey, 'options.publicKey');
            var a = native.info(mine), b = native.info(peer);
            if (a.kind !== b.kind || a.curve !== b.curve || (a.kind !== 'ec' && a.kind !== 'x25519')) {
                throw node.error(Error, 'ERR_CRYPTO_INCOMPATIBLE_KEY', 'Incompatible key types for Diffie-Hellman: ' + a.kind + ' and ' + b.kind);
            }
            var secret = native.agree(mine, peer);
            if (!secret) throw failed('Diffie-Hellman');
            return Buffer.from(secret);
        }, callback);
    }

    function pointBytes(handle, format) {
        var p = native.toParts(handle), odd = p.y[p.y.length - 1] & 1;
        if (format === 'compressed') return Buffer.concat([Buffer.from([2 + odd]), Buffer.from(p.x)]);
        if (format !== undefined && format !== null && format !== 'uncompressed' && format !== 'hybrid') {
            throw node.error(TypeError, 'ERR_CRYPTO_ECDH_INVALID_FORMAT', 'Invalid ECDH format: ' + format);
        }
        return Buffer.concat([Buffer.from([format === 'hybrid' ? 6 + odd : 4]), Buffer.from(p.x), Buffer.from(p.y)]);
    }
    function readPoint(curve, bytes) {
        if (bytes.length && (bytes[0] === 6 || bytes[0] === 7)) {   // hybrid: both forms at once
            var odd = bytes[0] & 1;
            if ((bytes[bytes.length - 1] & 1) !== odd) bytes = new Uint8Array(0);
            else { bytes = Buffer.from(bytes); bytes[0] = 4; }
        }
        var handle = native.fromPoint(curve, bytes);
        if (!handle) throw node.error(Error, 'ERR_CRYPTO_ECDH_INVALID_PUBLIC_KEY', 'Public key is not valid for specified curve');
        return handle;
    }

    function ECDH(curve) {
        if (!(this instanceof ECDH)) return new ECDH(curve);
        if (typeof curve !== 'string') throw node.badArg('curve', 'of type string', curve);
        Object.defineProperty(this, '_curve', { value: curveNamed(curve) });
        Object.defineProperty(this, '_pair', { value: null, writable: true });
    }
    function need(ecdh, what) {
        if (!ecdh._pair) throw node.error(Error, 'ERR_CRYPTO_ECDH_INVALID_KEY', 'Failed to get ECDH ' + what);
        return ecdh._pair;
    }
    ECDH.prototype.generateKeys = function(encoding, format) {
        this._pair = native.generate('ec', this._curve, undefined, false);
        if (!this._pair) throw failed('Key generation');
        return this.getPublicKey(encoding, format);
    };
    ECDH.prototype.getPublicKey = function(encoding, format) {
        return encodeOut(pointBytes(need(this, 'public key'), format), encoding);
    };
    ECDH.prototype.getPrivateKey = function(encoding) {
        return encodeOut(Buffer.from(native.toParts(need(this, 'private key')).d), encoding);
    };
    ECDH.prototype.setPrivateKey = function(key, encoding) {
        var bytes = toBytes(key, encoding, 'privateKey'), size = FIELD[this._curve], full = new Uint8Array(size);
        var pair = null;
        if (bytes.length <= size) {
            full.set(bytes, size - bytes.length);
            pair = native.fromParts('ec', this._curve, true, { d: full });
        }
        if (!pair) throw node.error(Error, 'ERR_CRYPTO_INVALID_KEYTYPE', 'Private key is not valid for specified curve.');
        this._pair = pair;
        return this;
    };
    ECDH.prototype.computeSecret = function(other, inputEncoding, outputEncoding) {
        var peer = readPoint(this._curve, toBytes(other, inputEncoding, 'otherPublicKey'));
        var secret = native.agree(need(this, 'private key'), peer);
        if (!secret) throw failed('Diffie-Hellman');
        return encodeOut(Buffer.from(secret), outputEncoding);
    };
    ECDH.convertKey = function(key, curve, inputEncoding, outputEncoding, format) {
        return encodeOut(pointBytes(readPoint(curveNamed(curve), toBytes(key, inputEncoding, 'key')), format), outputEncoding);
    };

    // ── The module ───────────────────────────────────────────────────────────

    // What node_crypto_cipher.js and node_x509.js use of this file.
    Object.defineProperty(crypto, '__keys', { value: {
        element: element, children: children, oid: oid, pemOf: pemOf, pemBlock: pemBlock, unreadable: unreadable,
        ready: ready, later: later, settle: settle,
        hashNamed: hashNamed, failed: failed, fromDerSignature: fromDerSignature, FIELD: FIELD, isKey: isKey, given: given,
        publicFromSpki: function(der) { return make(PublicKeyObject, read(native.fromDer('spki', der), 'The certificate\'s key')); }
    } });

    var mine = {
        KeyObject: KeyObject, createSecretKey: createSecretKey, createPrivateKey: createPrivateKey, createPublicKey: createPublicKey,
        generateKeyPair: generateKeyPair, generateKeyPairSync: generateKeyPairSync, generateKey: generateKey, generateKeySync: generateKeySync,
        sign: sign, verify: verify, Sign: Sign, Verify: Verify,
        createSign: function(algorithm, options) { return new Sign(algorithm, options); },
        createVerify: function(algorithm, options) { return new Verify(algorithm, options); },
        publicEncrypt: publicEncrypt, privateDecrypt: privateDecrypt,
        diffieHellman: diffieHellman, ECDH: ECDH, createECDH: function(curve) { return new ECDH(curve); },
        getCurves: function() { return ['prime256v1', 'secp384r1', 'secp521r1']; },
        constants: constants
    };
    Object.keys(mine).forEach(function(name) {
        Object.defineProperty(crypto, name, { value: mine[name], writable: true, configurable: true, enumerable: true });
    });
})();
