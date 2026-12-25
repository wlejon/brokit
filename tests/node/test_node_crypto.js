// crypto's ciphers, derived keys, key objects and signatures. The expected
// values are published ones: NIST SP 800-38A, the GCM specification's test
// case 4, RFC 6070, RFC 5869, RFC 7914 and RFC 8032.

const crypto = require('crypto');
const hex = (s) => Buffer.from(s, 'hex');
function thrown(fn) { try { fn(); } catch (e) { return e; } return null; }

// ── ciphers ──
const key = hex('2b7e151628aed2a6abf7158809cf4f3c');
const iv = hex('000102030405060708090a0b0c0d0e0f');
const plain = hex('6bc1bee22e409f96e93d7e117393172aae2d8a571e03ac9c9eb76fac45af8e51');
const cbc = '7649abac8119b246cee98e9b12e9197d5086cb9b507219ee95db113a917678b2';

let c = crypto.createCipheriv('aes-128-cbc', key, iv).setAutoPadding(false);
assertEqual(c.update(plain, null, 'hex') + c.final('hex'), cbc, 'AES-128-CBC');
c = crypto.createCipheriv('aes-128-cbc', key, iv).setAutoPadding(false);
let pieces = '';
for (const b of plain) pieces += c.update(Buffer.from([b]), null, 'hex');
assertEqual(pieces + c.final('hex'), cbc, 'and a byte at a time');
let d = crypto.createDecipheriv('aes-128-cbc', key, iv).setAutoPadding(false);
assertEqual(d.update(cbc, 'hex', 'hex') + d.final('hex'), plain.toString('hex'), 'and back');

c = crypto.createCipheriv('aes-128-ctr', key, hex('f0f1f2f3f4f5f6f7f8f9fafbfcfdfeff'));
assertEqual(Buffer.concat([c.update(plain.subarray(0, 5)), c.update(plain.subarray(5)), c.final()]).toString('hex'),
    '874d6191b620e3261bef6864990db6ce9806f66b7970fdff8617187bb9fffdff', 'AES-128-CTR in two pieces');
c = crypto.createCipheriv('aes-128-ecb', key, null).setAutoPadding(false);
assertEqual(c.update(plain.subarray(0, 16), null, 'hex'), '3ad77bb40d7a3660a89ecaf32466ef97', 'AES-128-ECB');

const gcmKey = hex('feffe9928665731c6d6a8f9467308308'), gcmIv = hex('cafebabefacedbaddecaf888');
const gcmPlain = hex('d9313225f88406e5a55909c5aff5269a86a7a9531534f7da2e4c303d8a318a721c3c0c95956809532fcf0e2449a6b525b16aedf5aa0de657ba637b39');
const aad = hex('feedfacedeadbeeffeedfacedeadbeefabaddad2');
const gcmText = '42831ec2217774244b7221b784d0d49ce3aa212f2c02a4e035c17e2329aca12e21d514b25466931c7d8f6a5aac84aa051ba30b396a0aac973d58e091';
c = crypto.createCipheriv('aes-128-gcm', gcmKey, gcmIv).setAAD(aad);
assertEqual(c.update(gcmPlain.subarray(0, 21), null, 'hex') + c.update(gcmPlain.subarray(21), null, 'hex'), gcmText, 'AES-128-GCM');
assertEqual(c.final().length, 0, 'whose final() has nothing left');
const tag = c.getAuthTag();
assertEqual(tag.toString('hex'), '5bc94fbc3221a5db94fae95ae7121a47', 'its tag');
d = crypto.createDecipheriv('aes-128-gcm', gcmKey, gcmIv).setAAD(aad).setAuthTag(tag);
assertEqual(d.update(gcmText, 'hex', 'hex') + d.final('hex'), gcmPlain.toString('hex'), 'and back');
d = crypto.createDecipheriv('aes-128-gcm', gcmKey, gcmIv).setAuthTag(tag);
d.update(gcmText, 'hex');
assert(/unable to authenticate/.test(thrown(() => d.final()).message), 'a tag that does not match');

const password = crypto.randomBytes(32), at = crypto.randomBytes(16);
for (const size of [0, 1, 15, 16, 17, 1000]) {
    const message = crypto.randomBytes(size);
    c = crypto.createCipheriv('aes-256-cbc', password, at);
    const sealed = Buffer.concat([c.update(message), c.final()]);
    d = crypto.createDecipheriv('aes-256-cbc', password, at);
    assert(Buffer.concat([d.update(sealed), d.final()]).equals(message), size + ' bytes, padded, and back');
}
assertEqual(thrown(() => crypto.createCipheriv('aes-256-cbc', 'short', at)).code, 'ERR_CRYPTO_INVALID_KEYLEN', 'a wrong key length');
assertEqual(thrown(() => crypto.createCipheriv('aes-256-cbc', password, 'x')).code, 'ERR_CRYPTO_INVALID_IV', 'a wrong iv');
assertEqual(thrown(() => crypto.createCipheriv('rot13', password, at)).code, 'ERR_CRYPTO_UNKNOWN_CIPHER', 'no such cipher');

// ── derived keys ──
assertEqual(crypto.pbkdf2Sync('password', 'salt', 4096, 20, 'sha1').toString('hex'), '4b007901b765489abead49d926f721d065a429c1', 'PBKDF2');
assertEqual(Buffer.from(crypto.hkdfSync('sha256', Buffer.alloc(22, 11), hex('000102030405060708090a0b0c'), hex('f0f1f2f3f4f5f6f7f8f9'), 42)).toString('hex'),
    '3cb25f25faacd57a90434f64d0362f2a2d2d0a90cf1a5a4c5db02d56ecc4c5bf34007208d5b887185865', 'HKDF');
const scrypt = thrown(() => assertEqual(crypto.scryptSync('password', 'NaCl', 64, { N: 1024, r: 8, p: 16 }).toString('hex').slice(0, 32),
    'fdbabe1c9d3472007856e7190d01e9fe', 'scrypt'));
assert(scrypt === null || scrypt.code === 'ERR_CRYPTO_SCRYPT_NOT_SUPPORTED', 'scrypt, or that there is none');
const drawn = crypto.randomInt(3, 6);
assert(drawn >= 3 && drawn < 6, 'randomInt');

// ── keys and signatures ──
function pair(type, options) {
    try { return crypto.generateKeyPairSync(type, options); } catch (e) {
        assertEqual(e.name, 'NotSupportedError', type + ' cannot be generated here');
        return null;
    }
}
const rsa = pair('rsa', { modulusLength: 2048 }), ec = pair('ec', { namedCurve: 'prime256v1' }), ed = pair('ed25519');
assertEqual([rsa.publicKey.asymmetricKeyType, rsa.publicKey.asymmetricKeyDetails.modulusLength], ['rsa', 2048], 'an RSA key');
[['rsa', rsa, 'pkcs8'], ['rsa', rsa, 'pkcs1'], ['ec', ec, 'pkcs8'], ['ec', ec, 'sec1'], ['ed25519', ed, 'pkcs8']].forEach(([name, keys, type]) => {
    if (!keys) return;
    const pem = keys.privateKey.export({ type, format: 'pem' });
    const again = crypto.createPrivateKey(pem);
    assert(again.equals(keys.privateKey), name + ' through ' + type + ' PEM');
    assert(crypto.createPublicKey(pem).equals(keys.publicKey), name + ': the public half of the private key');
    assert(crypto.createPrivateKey({ key: again.export({ format: 'jwk' }), format: 'jwk' }).equals(again), name + ' through JWK');
    const algorithm = name === 'ed25519' ? null : 'sha256';
    const signature = crypto.sign(algorithm, Buffer.from('message'), pem);
    const pub = keys.publicKey.export({ type: 'spki', format: 'pem' });
    assertEqual(crypto.verify(algorithm, Buffer.from('message'), pub, signature), true, name + ' signs');
    assertEqual(crypto.verify(algorithm, Buffer.from('massage'), pub, signature), false, name + ' and not something else');
});
const signature = crypto.createSign('RSA-SHA256').update('mess').update('age').sign(rsa.privateKey, 'base64');
assertEqual(crypto.createVerify('SHA256').update('message').verify(rsa.publicKey, signature, 'base64'), true, 'createSign and createVerify');
const pss = { padding: crypto.constants.RSA_PKCS1_PSS_PADDING, saltLength: 32 };
const salted = crypto.sign('sha256', Buffer.from('m'), { key: rsa.privateKey, ...pss });
assertEqual(crypto.verify('sha256', Buffer.from('m'), { key: rsa.publicKey, padding: pss.padding }, salted), true, 'PSS');
const raw = crypto.sign('sha256', Buffer.from('m'), { key: ec.privateKey, dsaEncoding: 'ieee-p1363' });
assertEqual(raw.length, 64, 'an EC signature as two numbers');
assertEqual(crypto.privateDecrypt(rsa.privateKey, crypto.publicEncrypt(rsa.publicKey, Buffer.from('secret'))).toString(), 'secret', 'RSA-OAEP');

if (ed) {
    const known = crypto.createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: hex('9d61b19deffd5a60ba844af492ec2cc44449c5697b326919703bac031cae7f60').toString('base64'),
        x: hex('d75a980182b10ab7d54bfed3c964073a0ee172f3daa62325af021a68f707511a').toString('base64') }, format: 'jwk' });
    assertEqual(crypto.sign(null, Buffer.alloc(0), known).toString('hex').slice(0, 32), 'e5564300c360ac729086e2cc806e828a', 'Ed25519');
}

const alice = crypto.createECDH('prime256v1'), bob = crypto.createECDH('prime256v1');
alice.generateKeys();
bob.generateKeys();
assertEqual(alice.computeSecret(bob.getPublicKey(), null, 'hex'), bob.computeSecret(alice.getPublicKey('hex'), 'hex', 'hex'), 'ECDH');
const third = crypto.createECDH('prime256v1');
third.setPrivateKey(alice.getPrivateKey('hex'), 'hex');
assertEqual(third.getPublicKey('hex'), alice.getPublicKey('hex'), 'a private key set by hand');
