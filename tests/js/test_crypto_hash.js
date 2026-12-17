// require('crypto') as Node's module: createHash / createHmac over native
// incremental hashing (crypto_hash.cpp), the one-shot hash(), and the web
// crypto global carried as webcrypto. Vectors: FIPS 180 "abc", RFC 1321,
// RFC 4231 test case 2.

var crypto = require('crypto');
assertEqual(require('node:crypto'), crypto, 'require(node:crypto) === require(crypto)');
assertEqual(crypto.webcrypto, globalThis.crypto, 'webcrypto is the web crypto global');
assertEqual(crypto.subtle, globalThis.crypto.subtle, 'subtle is the global one');
assertEqual(crypto.getHashes().join(','), 'md5,sha1,sha256,sha384,sha512', 'getHashes');

var ABC = {
    md5: '900150983cd24fb0d6963f7d28e17f72',
    sha1: 'a9993e364706816aba3e25717850c26c9cd0d89d',
    sha256: 'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad',
    sha384: 'cb00753f45a35e8bb5a03d699ac65007272c32ab0eded1631a8b605a43ff5bed8086072ba1e7cc2358baeca134c825a7',
    sha512: 'ddaf35a193617abacc417349ae20413112e6fa4e89a97ea20a9eeee64b55d39a2192992a274fc1a836ba3c23a3feebbd454d4423643ce80e2a9ac94fa54ca49f',
};
Object.keys(ABC).forEach(function(alg) {
    assertEqual(crypto.createHash(alg).update('abc').digest('hex'), ABC[alg], alg + '("abc")');
    assertEqual(crypto.hash(alg, 'abc'), ABC[alg], 'hash(' + alg + ') one shot, hex by default');
});
assertEqual(crypto.createHash('SHA-256').update('abc').digest('hex'), ABC.sha256, "'SHA-256' names sha256");
assertEqual(crypto.createHash('sha256').digest('hex'),
    'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855', 'sha256 of nothing');

// Incremental: pieces of every kind equal the whole.
var h = crypto.createHash('sha256');
assertEqual(h.update('a'), h, 'update chains');
h.update(new Uint8Array([0x62]));
h.update('63', 'hex');
assertEqual(h.digest('hex'), ABC.sha256, 'a string, a Uint8Array and hex make "abc"');
assertEqual(crypto.createHash('sha256').update(Buffer.from('abc')).digest('hex'), ABC.sha256, 'a Buffer');
assertEqual(crypto.createHash('sha256').update(new TextEncoder().encode('abc').buffer).digest('hex'), ABC.sha256,
    'an ArrayBuffer');
assertEqual(crypto.createHash('sha256').update(new DataView(new Uint8Array([97, 98, 99]).buffer)).digest('hex'),
    ABC.sha256, 'a DataView');
assertEqual(crypto.createHash('sha256').update('YWJj', 'base64').digest('hex'), ABC.sha256, 'base64 input');

// Outputs.
assertEqual(crypto.createHash('sha256').update('abc').digest('base64'),
    'ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=', 'base64 digest');
assertEqual(crypto.createHash('sha256').update('abc').digest('base64url'),
    'ungWv48Bz-pBQUDeXa4iI7ADYaOWF3qctBD_YfIAFa0', 'base64url digest');
var raw = crypto.createHash('sha256').update('abc').digest();
assert(Buffer.isBuffer(raw) && raw.length === 32 && raw[0] === 0xba && raw[31] === 0xad, 'digest() is a 32-byte Buffer');

// copy() forks the state.
var base = crypto.createHash('sha256').update('ab');
var fork = base.copy();
assertEqual(base.update('c').digest('hex'), ABC.sha256, 'the original goes on');
assertEqual(fork.update('c').digest('hex'), ABC.sha256, 'the copy goes on independently');

// Finalized and unknown.
var done = crypto.createHash('sha1');
done.digest();
var e1 = null;
try { done.update('x'); } catch (e) { e1 = e; }
assert(e1 && e1.code === 'ERR_CRYPTO_HASH_FINALIZED', 'update after digest throws ERR_CRYPTO_HASH_FINALIZED');
var e2 = null;
try { done.digest(); } catch (e) { e2 = e; }
assert(e2 && e2.code === 'ERR_CRYPTO_HASH_FINALIZED', 'a second digest throws');
var e3 = null;
try { crypto.createHash('sha3-999'); } catch (e) { e3 = e; }
assert(e3 && /Digest method not supported/.test(e3.message), 'an unknown algorithm throws');
var e4 = null;
try { crypto.createHash('sha256').update(42); } catch (e) { e4 = e; }
assert(e4 instanceof TypeError && e4.code === 'ERR_INVALID_ARG_TYPE', 'a number is not data');

// HMAC, RFC 4231 test case 2, in one piece and in two.
var mac = '5bdcc146bf60754e6a042426089575c75a003f089d2739839dec58b964ec3843';
assertEqual(crypto.createHmac('sha256', 'Jefe').update('what do ya want for nothing?').digest('hex'), mac, 'HMAC-SHA256');
assertEqual(crypto.createHmac('sha256', Buffer.from('Jefe')).update('what do ya ').update('want for nothing?').digest('hex'),
    mac, 'HMAC-SHA256 incremental, a Buffer key');
assertEqual(crypto.createHmac('md5', 'Jefe').update('what do ya want for nothing?').digest('hex'),
    '750c783e6ab0b503eaa86e310a5db738', 'HMAC-MD5 (RFC 2104)');

// Other helpers.
var rb = crypto.randomBytes(100000);
assert(Buffer.isBuffer(rb) && rb.length === 100000, 'randomBytes past the 65536-byte getRandomValues limit');
assert(crypto.timingSafeEqual(Buffer.from('same'), Buffer.from('same')) && !crypto.timingSafeEqual(Buffer.from('same'), Buffer.from('sane')),
    'timingSafeEqual');
assert(/^[0-9a-f-]{36}$/.test(crypto.randomUUID()), 'randomUUID');

// A big input in uneven pieces matches crypto.subtle's one-shot digest.
var big = new Uint8Array(10 * 1024 * 1024 + 7);
for (var i = 0; i < big.length; i++) big[i] = (i * 2654435761) >>> 24;
var inc = crypto.createHash('sha256');
for (var off = 0, step = 1; off < big.length; step = step * 3 + 1) {
    var end = Math.min(big.length, off + step);
    inc.update(big.subarray(off, end));
    off = end;
}
var incHex = inc.digest('hex');
var subtleHex = null;
crypto.subtle.digest('SHA-256', big).then(function(d) {
    subtleHex = Array.from(new Uint8Array(d), function(b) { return (b < 16 ? '0' : '') + b.toString(16); }).join('');
});

globalThis.__test_onDone = function() {
    assertEqual(incHex, subtleHex, '10 MB in uneven pieces matches crypto.subtle.digest');
};
