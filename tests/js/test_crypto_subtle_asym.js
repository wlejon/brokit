// Test: crypto.subtle's public-key algorithms (RSASSA-PKCS1-v1_5, RSA-PSS,
// RSA-OAEP, ECDSA, ECDH, Ed25519, X25519), their keys in raw, spki, pkcs8 and
// jwk, and a CryptoKey cloned and stored. The keys, signatures and shared
// secrets given here are web-platform-tests' (WebCryptoAPI).

function bytes(list) { return new Uint8Array(list); }
function same(a, b) {
    a = Array.from(new Uint8Array(a)).join();
    b = Array.from(new Uint8Array(b)).join();
    return a === b;
}
async function rejectsWith(p, name, label) {
    try {
        await p;
        assert(false, label + ' (resolved)');
    } catch (e) {
        assertEqual(e && e.name, name, label);
    }
}
const subtle = crypto.subtle;
const text = new TextEncoder().encode('a message to sign');

const P256 = { name: 'ECDSA', namedCurve: 'P-256' };
const ecSpki = bytes([48, 89, 48, 19, 6, 7, 42, 134, 72, 206, 61, 2, 1, 6, 8, 42, 134, 72, 206, 61, 3, 1, 7, 3, 66, 0, 4, 210, 16, 176, 166, 249, 217, 240, 18, 134, 128, 88, 180, 63, 164, 244, 113, 1, 133, 67, 187, 160, 12, 146, 80, 223, 146, 87, 194, 172, 174, 93, 209, 206, 3, 117, 82, 212, 129, 69, 12, 227, 155, 77, 16, 149, 112, 27, 23, 91, 250, 179, 75, 142, 108, 9, 158, 24, 241, 193, 152, 53, 131, 97, 232]);
const ecPkcs8PrivateOnly = bytes([48, 65, 2, 1, 0, 48, 19, 6, 7, 42, 134, 72, 206, 61, 2, 1, 6, 8, 42, 134, 72, 206, 61, 3, 1, 7, 4, 39, 48, 37, 2, 1, 1, 4, 32, 19, 211, 58, 45, 90, 191, 156, 249, 235, 178, 31, 248, 96, 212, 174, 254, 110, 86, 231, 119, 144, 244, 222, 233, 180, 8, 132, 235, 211, 53, 68, 234]);
const ecJwk = {
    kty: 'EC', crv: 'P-256',
    x: '0hCwpvnZ8BKGgFi0P6T0cQGFQ7ugDJJQ35JXwqyuXdE',
    y: 'zgN1UtSBRQzjm00QlXAbF1v6s0uObAmeGPHBmDWDYeg',
    d: 'E9M6LVq_nPnrsh_4YNSu_m5W53eQ9N7ptAiE69M1ROo'
};

async function testEcKeys() {
    const pub = await subtle.importKey('spki', ecSpki, P256, true, ['verify']);
    assertEqual(pub.type, 'public', 'an spki key is public');
    assertEqual(pub.algorithm.namedCurve, 'P-256', 'its curve');
    const raw = await subtle.exportKey('raw', pub);
    assert(same(raw, ecSpki.subarray(26)), 'raw is the point');
    assert(same(await subtle.exportKey('spki', await subtle.importKey('raw', raw, P256, true, [])), ecSpki), 'raw to spki');

    const priv = await subtle.importKey('jwk', ecJwk, P256, true, ['sign']);
    assertEqual(priv.type, 'private', 'a jwk with d is private');
    const jwk = await subtle.exportKey('jwk', priv);
    assert(jwk.x === ecJwk.x && jwk.y === ecJwk.y && jwk.d === ecJwk.d && jwk.crv === 'P-256', 'jwk round trip');
    const pkcs8 = await subtle.exportKey('pkcs8', priv);
    const again = await subtle.importKey('pkcs8', pkcs8, P256, true, ['sign']);
    assertEqual((await subtle.exportKey('jwk', again)).d, ecJwk.d, 'pkcs8 round trip');

    // The public half worked out from the private one.
    const bare = await subtle.importKey('pkcs8', ecPkcs8PrivateOnly, P256, true, ['sign']);
    assertEqual((await subtle.exportKey('jwk', bare)).x, ecJwk.x, 'a private key without its public half gets one');

    const off = new Uint8Array(raw);
    off[64] ^= 1;
    await rejectsWith(subtle.importKey('raw', off, P256, true, ['verify']), 'DataError', 'a point off the curve');
    await rejectsWith(subtle.importKey('jwk', Object.assign({}, ecJwk, { x: ecJwk.y }), P256, true, ['sign']),
        'DataError', 'halves that do not belong together');
    await rejectsWith(subtle.importKey('spki', ecSpki, P256, true, ['sign']), 'SyntaxError', 'a public key does not sign');
    await rejectsWith(subtle.importKey('jwk', ecJwk, P256, true, []), 'SyntaxError', 'a private key needs a usage');
    await rejectsWith(subtle.importKey('spki', ecSpki, { name: 'ECDSA', namedCurve: 'P-384' }, true, ['verify']),
        'DataError', 'a key of another curve');
    await rejectsWith(subtle.importKey('spki', ecSpki, { name: 'ECDSA', namedCurve: 'P-255' }, true, ['verify']),
        'NotSupportedError', 'no such curve');
    await rejectsWith(subtle.exportKey('raw', priv), 'InvalidAccessError', 'a private key has no raw form');
}

async function testEcdsa() {
    const point = [10, 5, 30, 56, 111, 103, 196, 166, 225, 229, 203, 238, 125, 55, 116, 91, 88, 142, 190, 114, 15, 117, 89, 22, 40, 111, 150, 41, 105, 122, 57, 23, 17, 216, 106, 234, 201, 103, 8, 210, 58, 38, 35, 216, 198, 237, 187, 84, 217, 164, 63, 100, 6, 105, 49, 128, 15, 53, 29, 158, 117, 235, 238, 30];
    const message = bytes([95, 77, 186, 79, 50, 12, 12, 232, 118, 114, 90, 252, 229, 251, 210, 91, 248, 62, 90, 113, 37, 160, 140, 175, 231, 60, 62, 186, 196, 33, 119, 157, 249, 213, 93, 24, 12, 58, 233, 148, 38, 69, 225, 216, 47, 238, 140, 157, 41, 75, 60, 177, 160, 138, 153, 49, 32, 27, 60, 14, 129, 252, 71, 202, 207, 131, 21, 162, 175, 102, 50, 65, 19, 195, 182, 98, 48, 195, 70, 8, 196, 244, 89, 54, 52, 206, 2, 178, 103, 54, 34, 119, 240, 168, 64, 202, 116, 188, 61, 26, 98, 54, 149, 44, 94, 215, 170, 248, 168, 254, 203, 221, 250, 117, 132, 230, 151, 140, 234, 93, 42, 91, 159, 183, 241, 180, 140, 139, 11, 229, 138, 48, 82, 2, 117, 77, 131, 118, 16, 115, 116, 121, 60, 240, 38, 170, 238, 83, 0, 114, 125, 131, 108, 215, 30, 113, 179, 69, 221, 178, 228, 68, 70, 255, 197, 185, 1, 99, 84, 19, 137, 13, 145, 14, 163, 128, 152, 74, 144, 25, 16, 49, 50, 63, 22, 219, 204, 157, 107, 225, 104, 184, 72, 133, 56, 76, 160, 62, 18, 96, 10, 193, 194, 72, 2, 138, 243, 114, 108, 201, 52, 99, 136, 46, 168, 192, 42, 171]);
    const signatures = {
        'SHA-256': [83, 223, 63, 226, 42, 29, 106, 105, 225, 145, 197, 180, 118, 154, 109, 110, 66, 67, 47, 251, 53, 190, 203, 65, 207, 36, 19, 57, 49, 122, 124, 118, 59, 74, 222, 134, 42, 235, 180, 229, 134, 24, 205, 81, 171, 156, 100, 218, 127, 242, 126, 53, 27, 77, 249, 101, 157, 132, 244, 30, 67, 30, 64, 12],
        // (A digest longer than the curve's order, of which the front is used.)
        'SHA-512': [74, 201, 175, 173, 69, 107, 160, 142, 203, 41, 225, 5, 73, 146, 6, 40, 93, 130, 129, 35, 156, 171, 190, 161, 12, 10, 234, 123, 7, 5, 112, 97, 57, 183, 15, 52, 94, 215, 79, 255, 175, 222, 66, 234, 253, 180, 62, 161, 7, 11, 249, 37, 118, 185, 13, 102, 67, 84, 101, 189, 73, 132, 110, 206]
    };
    const key = await subtle.importKey('raw', bytes([4].concat(point)), P256, true, ['verify']);
    for (const hash of Object.keys(signatures)) {
        const how = { name: 'ECDSA', hash }, signature = bytes(signatures[hash]);
        assertEqual(await subtle.verify(how, key, signature, message), true, 'ECDSA P-256 ' + hash);
        signature[5] ^= 1;
        assertEqual(await subtle.verify(how, key, signature, message), false, 'and not when it is changed, ' + hash);
    }
    for (const [curve, size] of [['P-256', 64], ['P-384', 96], ['P-521', 132]]) {
        const pair = await subtle.generateKey({ name: 'ECDSA', namedCurve: curve }, false, ['sign', 'verify']);
        assert(pair.publicKey.extractable && !pair.privateKey.extractable, curve + ': only the public key is extractable');
        assertEqual(pair.publicKey.usages.join() + ' ' + pair.privateKey.usages.join(), 'verify sign', curve + ' usages');
        const signature = await subtle.sign({ name: 'ECDSA', hash: 'SHA-384' }, pair.privateKey, text);
        assertEqual(signature.byteLength, size, curve + ' signature size');
        assertEqual(await subtle.verify({ name: 'ECDSA', hash: 'SHA-384' }, pair.publicKey, signature, text), true, curve + ' signs');
        assertEqual(await subtle.verify({ name: 'ECDSA', hash: 'SHA-384' }, pair.publicKey, new Uint8Array(3), text), false, curve + ': a short signature');
    }
    await rejectsWith(subtle.generateKey(P256, true, ['verify']), 'SyntaxError', 'a pair whose private key could do nothing');
}

async function testEcdh() {
    const how = { name: 'ECDH', namedCurve: 'P-256' };
    const mine = await subtle.importKey('pkcs8', bytes([48, 129, 135, 2, 1, 0, 48, 19, 6, 7, 42, 134, 72, 206, 61, 2, 1, 6, 8, 42, 134, 72, 206, 61, 3, 1, 7, 4, 109, 48, 107, 2, 1, 1, 4, 32, 15, 247, 79, 232, 241, 202, 175, 97, 92, 206, 241, 29, 217, 53, 114, 87, 98, 217, 216, 65, 236, 186, 185, 94, 170, 38, 68, 123, 52, 100, 245, 113, 161, 68, 3, 66, 0, 4, 140, 96, 11, 44, 102, 25, 45, 97, 158, 39, 210, 37, 107, 59, 151, 118, 178, 141, 30, 5, 246, 13, 234, 189, 98, 174, 123, 154, 211, 157, 224, 217, 59, 4, 102, 109, 199, 119, 14, 126, 207, 13, 211, 203, 203, 211, 110, 221, 107, 94, 220, 153, 81, 7, 55, 161, 237, 104, 46, 205, 112, 244, 10, 47]),
        how, false, ['deriveBits', 'deriveKey']);
    const peer = await subtle.importKey('spki', bytes([48, 89, 48, 19, 6, 7, 42, 134, 72, 206, 61, 2, 1, 6, 8, 42, 134, 72, 206, 61, 3, 1, 7, 3, 66, 0, 4, 154, 116, 32, 120, 126, 95, 77, 105, 211, 232, 34, 114, 115, 1, 109, 56, 224, 71, 129, 133, 223, 127, 238, 156, 142, 103, 60, 202, 211, 79, 126, 128, 254, 49, 141, 182, 221, 107, 119, 218, 99, 32, 165, 246, 151, 89, 9, 68, 23, 177, 52, 239, 138, 139, 116, 193, 101, 4, 57, 198, 115, 0, 90, 61]),
        how, false, []);
    const secret = [14, 143, 60, 77, 177, 178, 162, 131, 115, 90, 0, 220, 87, 31, 26, 232, 151, 28, 227, 35, 250, 17, 131, 137, 203, 95, 65, 196, 59, 61, 181, 161];
    const params = { name: 'ECDH', public: peer };
    assert(same(await subtle.deriveBits(params, mine, 256), secret), 'ECDH P-256');
    assert(same(await subtle.deriveBits(params, mine, null), secret), 'a null length is the whole secret');
    assert(same(await subtle.deriveBits(params, mine, 64), secret.slice(0, 8)), 'a shorter one');
    await rejectsWith(subtle.deriveBits(params, mine, 264), 'OperationError', 'more than there is');
    const aes = await subtle.deriveKey(params, mine, { name: 'AES-GCM', length: 256 }, true, ['encrypt']);
    assert(same(await subtle.exportKey('raw', aes), secret), 'deriveKey');
    const other = await subtle.generateKey({ name: 'ECDH', namedCurve: 'P-384' }, false, ['deriveBits']);
    await rejectsWith(subtle.deriveBits({ name: 'ECDH', public: other.publicKey }, mine, 256), 'InvalidAccessError', 'a peer of another curve');
}

async function testRsa() {
    const params = { modulusLength: 2048, publicExponent: bytes([1, 0, 1]), hash: 'SHA-256' };
    const pair = await subtle.generateKey(Object.assign({ name: 'RSASSA-PKCS1-v1_5' }, params), true, ['sign', 'verify']);
    assertEqual(pair.publicKey.algorithm.modulusLength, 2048, 'modulusLength');
    assert(same(pair.publicKey.algorithm.publicExponent, [1, 0, 1]), 'publicExponent');
    assertEqual(pair.privateKey.algorithm.hash.name, 'SHA-256', 'hash');
    const signature = await subtle.sign('RSASSA-PKCS1-v1_5', pair.privateKey, text);
    assertEqual(await subtle.verify('RSASSA-PKCS1-v1_5', pair.publicKey, signature, text), true, 'RSASSA-PKCS1-v1_5');
    assertEqual(await subtle.verify('RSASSA-PKCS1-v1_5', pair.publicKey, signature, text.subarray(1)), false, 'of another message');

    // The same key through each format, for another algorithm.
    const jwk = await subtle.exportKey('jwk', pair.privateKey);
    assertEqual(jwk.alg + ' ' + jwk.kty + ' ' + jwk.e, 'RS256 RSA AQAB', 'jwk');
    const pkcs8 = await subtle.exportKey('pkcs8', pair.privateKey), spki = await subtle.exportKey('spki', pair.publicKey);
    const pss = { name: 'RSA-PSS', hash: 'SHA-256' };
    const signer = await subtle.importKey('pkcs8', pkcs8, pss, false, ['sign']);
    const verifier = await subtle.importKey('spki', spki, pss, false, ['verify']);
    for (const saltLength of [0, 32]) {
        const s = await subtle.sign({ name: 'RSA-PSS', saltLength }, signer, text);
        assertEqual(await subtle.verify({ name: 'RSA-PSS', saltLength }, verifier, s, text), true, 'RSA-PSS, salt ' + saltLength);
        assertEqual(await subtle.verify({ name: 'RSA-PSS', saltLength: 20 }, verifier, s, text), false, 'with another salt length');
    }
    const back = await subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }, true, ['sign']);
    assert(same(await subtle.sign('RSASSA-PKCS1-v1_5', back, text), signature), 'jwk to the same key');
    await rejectsWith(subtle.importKey('jwk', jwk, { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-512' }, true, ['sign']),
        'DataError', 'jwk alg of another hash');

    const oaep = { name: 'RSA-OAEP', hash: 'SHA-256' };
    const enc = await subtle.importKey('spki', spki, oaep, true, ['encrypt', 'wrapKey']);
    const dec = await subtle.importKey('pkcs8', pkcs8, oaep, true, ['decrypt', 'unwrapKey']);
    const label = bytes([1, 2, 3]);
    const sealed = await subtle.encrypt({ name: 'RSA-OAEP', label }, enc, text);
    assert(same(await subtle.decrypt({ name: 'RSA-OAEP', label }, dec, sealed), text), 'RSA-OAEP');
    await rejectsWith(subtle.decrypt({ name: 'RSA-OAEP' }, dec, sealed), 'OperationError', 'without its label');
    await rejectsWith(subtle.encrypt({ name: 'RSA-OAEP' }, enc, new Uint8Array(191)), 'OperationError', 'more than fits the key');
    const aes = await subtle.generateKey({ name: 'AES-GCM', length: 256 }, true, ['encrypt']);
    const wrapped = await subtle.wrapKey('raw', aes, enc, { name: 'RSA-OAEP' });
    const unwrapped = await subtle.unwrapKey('raw', wrapped, dec, { name: 'RSA-OAEP' }, 'AES-GCM', true, ['encrypt']);
    assert(same(await subtle.exportKey('raw', unwrapped), await subtle.exportKey('raw', aes)), 'wrapKey and unwrapKey');
    await rejectsWith(subtle.generateKey(Object.assign({}, params, { name: 'RSA-PSS', publicExponent: bytes([2]) }), true, ['sign']),
        'OperationError', 'an even exponent');
}

// Whether the platform has the algorithm; what it must say when it has not.
async function has(name, usages) {
    try {
        await subtle.generateKey(name, false, usages);
        return true;
    } catch (e) {
        assertEqual(e.name, 'NotSupportedError', name + ' is not here');
        return false;
    }
}

async function testEd25519() {
    if (!await has('Ed25519', ['sign', 'verify'])) return;
    const jwk = { kty: 'OKP', crv: 'Ed25519', d: '88j0xI34eBRujNO_bfTlDjibpwdOFcI1Lc1dMI1MqB8', x: '2OGJY9gJ1IfZVJrMrsZ0Ln7rok2KDTsUt-PK6gaJPcw' };
    const pkcs8 = bytes([48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 112, 4, 34, 4, 32, 243, 200, 244, 196, 141, 248, 120, 20, 110, 140, 211, 191, 109, 244, 229, 14, 56, 155, 167, 7, 78, 21, 194, 53, 45, 205, 93, 48, 141, 76, 168, 31]);
    const priv = await subtle.importKey('pkcs8', pkcs8, 'Ed25519', true, ['sign']);
    assertEqual((await subtle.exportKey('jwk', priv)).x, jwk.x, 'Ed25519: the public half of a pkcs8 key');
    const pub = await subtle.importKey('jwk', { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, 'Ed25519', true, ['verify']);
    const signature = await subtle.sign('Ed25519', priv, text);
    assertEqual(signature.byteLength, 64, 'Ed25519 signature size');
    assertEqual(await subtle.verify('Ed25519', pub, signature, text), true, 'Ed25519');
    assertEqual(await subtle.verify('Ed25519', pub, signature, text.subarray(1)), false, 'of another message');
}

async function testX25519() {
    if (!await has('X25519', ['deriveBits'])) return;
    const pkcs8 = bytes([48, 46, 2, 1, 0, 48, 5, 6, 3, 43, 101, 110, 4, 34, 4, 32, 200, 131, 142, 118, 208, 87, 223, 183, 216, 201, 90, 105, 225, 56, 22, 10, 221, 99, 115, 253, 113, 164, 210, 118, 187, 86, 227, 168, 27, 100, 255, 97]);
    const mine = await subtle.importKey('pkcs8', pkcs8, 'X25519', true, ['deriveBits']);
    assertEqual((await subtle.exportKey('jwk', mine)).x, 'HPKx5gIuxTc3Htf1PlT6EVTYPpjrZOpR-uWzMHz-lwY', 'X25519: the public half');
    const a = await subtle.generateKey('X25519', false, ['deriveBits']);
    const pub = await subtle.importKey('jwk', { kty: 'OKP', crv: 'X25519', x: 'HPKx5gIuxTc3Htf1PlT6EVTYPpjrZOpR-uWzMHz-lwY' }, 'X25519', true, []);
    const one = await subtle.deriveBits({ name: 'X25519', public: pub }, a.privateKey, 256);
    const two = await subtle.deriveBits({ name: 'X25519', public: a.publicKey }, mine, 256);
    assert(one.byteLength === 32 && same(one, two), 'X25519: both sides have one secret');
    const zero = await subtle.importKey('raw', new Uint8Array(32), 'X25519', true, []);
    await rejectsWith(subtle.deriveBits({ name: 'X25519', public: zero }, mine, 256), 'OperationError', 'a peer that gives an all-zero secret');
}

async function testCloneAndStore() {
    const key = await subtle.importKey('jwk', ecJwk, P256, false, ['sign']);
    const copy = structuredClone({ key }).key;
    assert(copy !== key && copy instanceof CryptoKey && copy.extractable === false && copy.usages.join() === 'sign', 'structuredClone');

    const pub = await subtle.importKey('spki', ecSpki, P256, true, ['verify']);
    const opened = indexedDB.open('test_crypto_subtle_asym', 1);
    opened.onupgradeneeded = function() { opened.result.createObjectStore('keys'); };
    const done = function(request) {
        return new Promise(function(resolve, reject) {
            request.onsuccess = function() { resolve(request.result); };
            request.onerror = function() { reject(request.error); };
        });
    };
    const db = await done(opened);
    await done(db.transaction('keys', 'readwrite').objectStore('keys').put({ priv: key, pub: pub }, 1));
    const stored = await done(db.transaction('keys').objectStore('keys').get(1));
    db.close();
    await done(indexedDB.deleteDatabase('test_crypto_subtle_asym'));
    for (const signer of [copy, stored.priv]) {
        const signature = await subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, signer, text);
        assertEqual(await subtle.verify({ name: 'ECDSA', hash: 'SHA-256' }, stored.pub, signature, text), true, 'the copy is the key');
        await rejectsWith(subtle.exportKey('jwk', signer), 'InvalidAccessError', 'and no more extractable than it');
    }
}

(async function() {
    await testEcKeys();
    await testEcdsa();
    await testEcdh();
    await testRsa();
    await testEd25519();
    await testX25519();
    await testCloneAndStore();
})().catch(function(e) {
    assert(false, 'test_crypto_subtle_asym failed: ' + (e && e.stack || e));
});
