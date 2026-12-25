// Test: Content-Encoding of what fetch, XMLHttpRequest and http.request read,
// decoded as it comes (src/compress, fetch.cpp, http.js).

const http = require('http');
const zlib = require('zlib');

const TEXT = 'The same words, over and over. '.repeat(300);
const pack = {
    gzip: (b) => zlib.gzipSync(b),
    deflate: (b) => zlib.deflateSync(b),
    raw: (b) => zlib.deflateRawSync(b),
    br: (b) => zlib.brotliCompressSync(b),
    zstd: (b) => zlib.zstdCompressSync(b),
};

let asked = null, finished = false;
const server = http.createServer((req, res) => {
    asked = req.headers['accept-encoding'];
    const [, what, how] = req.url.split('/');
    let body = Buffer.from(TEXT), encoding = what;
    if (what === 'both') {
        body = pack.br(pack.gzip(body));
        encoding = 'gzip, br';
    } else if (what === 'raw') {
        body = pack.raw(body);
        encoding = 'deflate';
    } else if (what === 'unknown') {
        encoding = 'x-other';
    } else if (what === 'empty') {
        body = Buffer.alloc(0);
        encoding = 'br';
    } else if (pack[what]) {
        body = pack[what](body);
    }
    if (how === 'cut') body = body.subarray(0, body.length - 3);
    if (how === 'damaged') body = Buffer.from(body.map((b, i) => (i > 4 ? b ^ 0x5a : b ^ 1)));
    res.setHeader('Content-Encoding', encoding);
    if (how === 'pieces') {
        res.writeHead(200);
        for (let i = 0; i < body.length; i += 7) res.write(body.subarray(i, i + 7));
        res.end();
    } else {
        res.end(body);
    }
});
server.listen(0, '127.0.0.1');
const base = 'http://127.0.0.1:' + server.address().port;

function request(path, options) {
    return new Promise((resolve, reject) => {
        http.request(base + path, options, (res) => {
            const parts = [];
            res.on('data', (p) => parts.push(p));
            res.on('error', reject);
            res.on('end', () => resolve({ res, body: Buffer.concat(parts) }));
        }).end();
    });
}

(async () => {
    for (const encoding of ['gzip', 'deflate', 'raw', 'br', 'zstd', 'both']) {
        const r = await fetch(base + '/' + encoding);
        assertEqual(await r.text(), TEXT, 'fetch: ' + encoding);
        const p = await fetch(base + '/' + encoding + '/pieces');
        assertEqual(await p.text(), TEXT, 'fetch: ' + encoding + ' in pieces');
    }
    for (const name of ['gzip', 'deflate', 'br', 'zstd']) assert(asked.indexOf(name) >= 0, 'fetch asks for ' + name + ': ' + asked);
    await (await fetch(base + '/br', { headers: { 'Accept-Encoding': 'br' } })).text();
    assertEqual(asked, 'br', "the caller's Accept-Encoding is sent as it is");
    assertEqual(await (await fetch(base + '/unknown')).text(), TEXT, 'an encoding that is not known is left as it is');
    assertEqual(await (await fetch(base + '/empty')).text(), '', 'an empty body has nothing to decode');
    assertEqual((await fetch(base + '/br', { method: 'HEAD' })).status, 200, 'nor has the answer to HEAD');

    for (const encoding of ['gzip', 'br', 'zstd']) {
        for (const how of ['cut', 'damaged']) {
            let error = null;
            try { await (await fetch(base + '/' + encoding + '/' + how)).arrayBuffer(); } catch (e) { error = e; }
            assert(error instanceof TypeError, encoding + ' ' + how + ' is a TypeError: ' + error);
        }
    }

    const xhr = await new Promise((resolve) => {
        const x = new XMLHttpRequest();
        x.open('GET', base + '/zstd');
        x.onloadend = () => resolve(x);
        x.send();
    });
    assertEqual(xhr.responseText, TEXT, 'XMLHttpRequest');

    // http.request gives the body as it was sent, as Node does, unless asked to decode it.
    const plain = await request('/br', {});
    assertEqual(zlib.brotliDecompressSync(plain.body).toString(), TEXT, 'http.request: the bytes as sent');
    for (const encoding of ['gzip', 'br', 'zstd', 'both']) {
        const { body } = await request('/' + encoding + '/pieces', { decompress: true });
        assertEqual(body.toString(), TEXT, 'http.request, decompress: ' + encoding);
    }
    assert(asked.indexOf('zstd') >= 0, 'which asks for them: ' + asked);
    const failed = await request('/br/damaged', { decompress: true }).then(() => null, (e) => e);
    assert(failed instanceof Error, 'http.request, decompress: damaged data is an error');
    const piped = await new Promise((resolve, reject) => {
        http.get(base + '/gzip', (res) => {
            const parts = [];
            const un = res.pipe(zlib.createGunzip());
            un.on('data', (p) => parts.push(p));
            un.on('end', () => resolve(Buffer.concat(parts).toString()));
            un.on('error', reject);
        });
    });
    assertEqual(piped, TEXT, 'a response piped through createGunzip');
})().catch((e) => assert(false, 'failed: ' + e + (e && e.stack ? '\n' + e.stack : ''))).then(() => {
    finished = true;
    server.close();
});

const GC_STRESS = !!(process.env.BRONZE_GC_STRESS && process.env.BRONZE_GC_STRESS !== '0');
setTimeout(() => {
    if (finished) return;
    assert(false, 'timed out');
    server.close();
}, 20000 * (GC_STRESS ? 8 : 1));
