// Servers over TLS: tls (names, protocols, client certificates), https and
// http2, each with the client of the same module. The certificates are made
// here, signed by their own keys.

const net = require('net');
const tls = require('tls');
const https = require('https');
const http2 = require('http2');
const crypto = require('crypto');
const { text } = require('stream/consumers');

let finished = false;
// (The runner waits for sockets, not for timers.)
const alive = net.createServer().listen(0, '127.0.0.1');
globalThis.__test_onDone = () => assert(finished, 'every part of the test ran');

const once = (emitter, type) => new Promise((resolve, reject) => {
    emitter.once(type, (...args) => resolve(args));
    if (type !== 'error') emitter.once('error', reject);
});
const listening = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const closed = (server) => new Promise((resolve) => server.close(resolve));

// ── A certificate ────────────────────────────────────────────────────────────

function der(tag, ...parts) {
    const body = Buffer.concat(parts), n = body.length;
    const size = n < 128 ? [n] : n < 256 ? [0x81, n] : [0x82, n >> 8, n & 255];
    return Buffer.concat([Buffer.from([tag, ...size]), body]);
}
const hex = (s) => Buffer.from(s, 'hex');

function identity(name, kind) {
    const pair = kind === 'rsa' ? crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
        : crypto.generateKeyPairSync('ec', { namedCurve: 'P-256' });
    const algorithm = kind === 'rsa' ? der(0x30, der(6, hex('2a864886f70d01010b')), der(5)) : der(0x30, der(6, hex('2a8648ce3d040302')));
    const subject = der(0x30, der(0x31, der(0x30, der(6, hex('550403')), der(12, Buffer.from(name)))));
    const names = der(0x30, der(6, hex('551d11')), der(4, der(0x30, der(0x82, Buffer.from(name)), der(0x87, Buffer.from([127, 0, 0, 1])))));
    const authority = der(0x30, der(6, hex('551d13')), der(4, der(0x30, der(1, hex('ff')))));
    const body = der(0x30,
        der(0xa0, der(2, hex('02'))), der(2, Buffer.concat([hex('01'), crypto.randomBytes(8)])), algorithm, subject,
        der(0x30, der(23, Buffer.from('200101000000Z')), der(23, Buffer.from('491231235959Z'))), subject,
        pair.publicKey.export({ type: 'spki', format: 'der' }),
        der(0xa3, der(0x30, names, authority)));
    const all = der(0x30, body, algorithm, der(3, hex('00'), crypto.sign('sha256', body, pair.privateKey)));
    return {
        cert: '-----BEGIN CERTIFICATE-----\n' + all.toString('base64').match(/.{1,64}/g).join('\n') + '\n-----END CERTIFICATE-----\n',
        key: pair.privateKey.export({ type: 'pkcs8', format: 'pem' })
    };
}

const main = identity('localhost', 'ec'), other = identity('other.test', 'rsa'), person = identity('client.test', 'ec');

// ── tls ──────────────────────────────────────────────────────────────────────

async function plainTls() {
    const server = tls.createServer({ cert: main.cert, key: main.key, ALPNProtocols: ['one', 'two'] }, (socket) => {
        socket.write(JSON.stringify([socket.servername, socket.alpnProtocol, socket.getProtocol()]) + '\n');
        socket.pipe(socket);
    });
    server.addContext('other.test', { cert: other.cert, key: other.key });
    const port = await listening(server);

    const socket = tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca: main.cert, ALPNProtocols: ['two', 'three'] });
    await once(socket, 'secureConnect');
    assertEqual([socket.authorized, socket.alpnProtocol], [true, 'two'], 'a certificate that `ca` vouches for, and the protocol in common');
    assertEqual(socket.getPeerCertificate().subject.CN, 'localhost', 'the server\'s certificate');
    const big = 'tls '.repeat(100000);
    socket.end(big);
    const said = await text(socket), at = said.indexOf('\n');
    const [servername, protocol, version] = JSON.parse(said.slice(0, at));
    assertEqual([servername, protocol], ['localhost', 'two'], 'what the server knows');
    assert(/^TLSv1\.[23]$/.test(version), 'the version: ' + version);
    assertEqual(said.length - at - 1, big.length, 'all of it there and back');

    const named = tls.connect({ port, host: '127.0.0.1', servername: 'other.test', ca: other.cert, ALPNProtocols: ['one'], maxVersion: 'TLSv1.2' });
    await once(named, 'secureConnect');
    assertEqual([named.getPeerCertificate().subject.CN, named.getProtocol()], ['other.test', 'TLSv1.2'], 'the certificate for another name');
    named.destroy();

    const [stranger] = await once(tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ALPNProtocols: ['one'] }), 'error');
    assert(/SELF_SIGNED|UNABLE_TO|CERT_/.test(stranger.code), 'a certificate nobody vouches for: ' + stranger.code);

    server.on('tlsClientError', () => {});
    const plain = net.connect(port, '127.0.0.1');
    plain.on('error', () => {});
    plain.write('GET / HTTP/1.1\r\n\r\n');
    await new Promise((resolve) => plain.on('close', resolve).resume());
    await closed(server);
}

async function clientCertificates() {
    const server = tls.createServer({ cert: main.cert, key: main.key, requestCert: true, rejectUnauthorized: false, ca: person.cert }, (socket) => {
        const peer = socket.getPeerCertificate();
        socket.end(JSON.stringify([socket.authorized, peer.subject ? peer.subject.CN : null]));
    });
    const port = await listening(server);
    const ask = (extra) => text(tls.connect({ port, host: '127.0.0.1', servername: 'localhost', ca: main.cert, minVersion: 'TLSv1.2', ...extra }));
    assertEqual(JSON.parse(await ask({ cert: person.cert, key: person.key })), [true, 'client.test'], 'a client that shows who it is');
    assertEqual(JSON.parse(await ask({})), [false, null], 'and one that does not');
    await closed(server);
}

// ── https ────────────────────────────────────────────────────────────────────

async function web() {
    const server = https.createServer({ cert: main.cert, key: main.key }, async (req, res) => {
        res.setHeader('X-Encrypted', String(req.socket.encrypted));
        res.end(req.method + ' ' + req.url + ' ' + await text(req));
    });
    const port = await listening(server);
    const agent = new https.Agent({ keepAlive: true });
    const ask = (body) => new Promise((resolve, reject) => {
        const req = https.request({ port, host: '127.0.0.1', servername: 'localhost', path: '/a', method: 'POST', agent, rejectUnauthorized: false },
            async (res) => resolve([res.statusCode, res.headers['x-encrypted'], await text(res)]));
        req.on('error', reject);
        req.end(body);
    });
    assertEqual(await ask('hello'), [200, 'true', 'POST /a hello'], 'https there and back');
    assertEqual(await ask('again'), [200, 'true', 'POST /a again'], 'and again');
    agent.destroy();
    await closed(server);
}

// ── http2 ────────────────────────────────────────────────────────────────────

function fetch2(client, headers, body) {
    return new Promise((resolve, reject) => {
        const req = client.request(headers);
        let answer;
        req.on('response', (h) => { answer = h; });
        req.on('error', reject);
        text(req).then((said) => resolve([answer[':status'], said, answer]), reject);
        req.end(body);
    });
}

async function two(client, label) {
    client.on('error', (e) => assert(false, label + ': ' + e.message));
    const [status, said, headers] = await fetch2(client, { ':path': '/x', ':method': 'POST' }, 'body');
    assertEqual([status, said, headers['x-one']], [200, 'POST /x body', '1'], label + ': a request');
    const many = await Promise.all(Array.from({ length: 20 }, (_, i) => fetch2(client, { ':path': '/' + i })));
    assertEqual(many.map(([, t]) => t), many.map((_, i) => 'GET /' + i + ' '), label + ': twenty at once');
    const long = 'h2 '.repeat(100000);
    assertEqual((await fetch2(client, { ':path': '/long', ':method': 'POST' }, long))[1].length, long.length + 11, label + ': more than the windows hold');
    await new Promise((resolve) => client.close(resolve));
}

async function second() {
    const answer = async (req, res) => {
        res.setHeader('x-one', '1');
        res.end(req.method + ' ' + req.url + ' ' + await text(req));
    };
    const open = http2.createServer(answer);
    await two(http2.connect('http://127.0.0.1:' + await listening(open)), 'http2');
    await closed(open);

    const secure = http2.createSecureServer({ cert: main.cert, key: main.key, allowHTTP1: true }, answer);
    const port = await listening(secure);
    await two(http2.connect('https://localhost:' + port, { ca: main.cert }), 'http2 over tls');
    const old = await new Promise((resolve, reject) => https.get({ port, host: '127.0.0.1', rejectUnauthorized: false, agent: false },
        async (res) => resolve([res.httpVersion, await text(res)])).on('error', reject));
    assertEqual(old, ['1.1', 'GET / '], 'the same server for HTTP/1.1');
    await closed(secure);

    const settings = { headerTableSize: 100, initialWindowSize: 70000 };
    const packed = http2.getPackedSettings(settings), back = http2.getUnpackedSettings(packed);
    assertEqual([packed.length, back.headerTableSize, back.initialWindowSize], [12, 100, 70000], 'packed settings');
    assertEqual([http2.constants.HTTP2_HEADER_STATUS, http2.constants.NGHTTP2_CANCEL], [':status', 8], 'constants');
}

(async () => {
    for (const part of [plainTls, clientCertificates, web, second]) {
        try {
            await part();
        } catch (e) {
            assert(false, part.name + ' threw: ' + (e && e.stack || e));
        }
    }
    finished = true;
    alive.close();
})();
