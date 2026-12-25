// Test: require('http-serve'): static files with their types, ranges,
// conditions and compression, compressed responses, and server-sent events.

const http = require('http');
const serve = require('http-serve');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');

const GC_STRESS = !!(process.env.BRONZE_GC_STRESS && process.env.BRONZE_GC_STRESS !== '0');

// ---- the parts of it --------------------------------------------------------------

const all = ['br', 'zstd', 'gzip'];
assertEqual(serve.chooseEncoding('gzip, deflate, br', all), 'br', 'the first of those the client takes');
assertEqual(serve.chooseEncoding('gzip;q=1, br;q=0.5', all), 'gzip', 'q is minded');
assertEqual(serve.chooseEncoding('br;q=0, *', all), 'zstd', 'and so is * and q=0');
assertEqual(serve.chooseEncoding('identity, br;q=0.5', all), null, 'as it is, if that is liked better');
assertEqual(serve.chooseEncoding(undefined, all), null, 'nothing was said');
assertEqual(JSON.stringify([
    serve.parseRange('bytes=0-4', 10), serve.parseRange('bytes=7-', 10), serve.parseRange('bytes=-3', 10),
    serve.parseRange('bytes=5-99, 0-1', 10), serve.parseRange('bytes=0-3,2-6', 10), serve.parseRange('bytes=10-', 10),
    serve.parseRange('bytes=4-2', 10), serve.parseRange('lines=1-2', 10)
]), '[[[0,4]],[[7,9]],[[7,9]],[[0,1],[5,9]],[[0,6]],[],null,null]', 'parseRange');
assertEqual(serve.contentType('a/b.HTML'), 'text/html; charset=utf-8', 'contentType');

// ---- a server ----------------------------------------------------------------------

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brokit-serve-'));
const site = path.join(root, 'site');
const long = 'a line of text that is there many times\n'.repeat(200);
fs.mkdirSync(path.join(site, 'sub'), { recursive: true });
fs.writeFileSync(path.join(root, 'secret.txt'), 'secret');
fs.writeFileSync(path.join(site, 'digits.bin'), '0123456789');
fs.writeFileSync(path.join(site, 'long.txt'), long);
fs.writeFileSync(path.join(site, '.hidden'), 'hidden');
fs.writeFileSync(path.join(site, 'sub', 'index.html'), '<p>index');
fs.writeFileSync(path.join(site, 'page.html'), '<p>page');

const files = serve.serveStatic(site, { maxAge: 60, extensions: ['html'] });
const server = http.createServer((req, res) => {
    if (req.url === '/events') {
        const events = serve.eventStream(req, res, { heartbeat: 0 });
        assertEqual(events.lastEventId, '6', 'Last-Event-ID');
        events.send({ event: 'tick', id: 7, data: { a: 1 } });
        events.send('two\nlines');
        events.close();
        return;
    }
    if (req.url === '/json') { serve.send(req, res, { text: long }); return; }
    if (req.url === '/pieces') {
        serve.compress(req, res);
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.write(long);
        res.flush();
        res.end(long);
        return;
    }
    files(req, res);
});

function ask(url, headers, method) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host: '127.0.0.1', port: server.address().port, path: url, method: method || 'GET', headers: headers || {}, agent: false
        }, (res) => {
            const parts = [];
            res.on('data', (p) => parts.push(p));
            res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(parts) }));
            res.on('error', reject);
        });
        req.on('error', reject);
        req.end();
    });
}

async function run() {
    let r = await ask('/digits.bin');
    assertEqual(r.status + ' ' + r.body, '200 0123456789', 'a file');
    assertEqual(r.headers['cache-control'], 'public, max-age=60', 'Cache-Control');
    assertEqual(r.headers['accept-ranges'], 'bytes', 'Accept-Ranges');
    const etag = r.headers.etag, modified = r.headers['last-modified'];
    assert(/^"/.test(etag) && Date.parse(modified) > 0, 'ETag and Last-Modified');

    r = await ask('/digits.bin', { Range: 'bytes=2-4' });
    assertEqual([r.status, r.headers['content-range'], r.body].join('|'), '206|bytes 2-4/10|234', 'a range');
    r = await ask('/digits.bin', { 'If-None-Match': etag });
    assertEqual(r.status + ' ' + r.body.length, '304 0', 'If-None-Match');
    r = await ask('/long.txt', { 'Accept-Encoding': 'gzip, br' });
    assertEqual(r.headers['content-encoding'] + ' ' + r.headers.vary, 'br Accept-Encoding', 'a compressed file');
    assertEqual(zlib.brotliDecompressSync(r.body).toString(), long, 'and its content');
    r = await ask('/events', { 'Last-Event-ID': '6' });
    assertEqual(r.headers['content-type'], 'text/event-stream; charset=utf-8', 'an event stream');
    assertEqual(r.body.toString(), ':\n\nevent: tick\nid: 7\ndata: {"a":1}\n\ndata: two\ndata: lines\n\n', 'its events');
    r = await ask('/../secret.txt');
    assertEqual(r.status, 404, 'nothing above the root');
    if (GC_STRESS) return;

    r = await ask('/%2e%2e/secret.txt');
    assertEqual(r.status, 404, 'however it is written');
    r = await ask('/.hidden');
    assertEqual(r.status, 404, 'and nothing hidden');
    r = await ask('/digits.bin', { Range: 'bytes=0-1,8-' });
    const mark = /boundary=(\S+)/.exec(r.headers['content-type'])[1];
    assertEqual(r.body.toString(), ['', '--' + mark, 'Content-Type: application/octet-stream', 'Content-Range: bytes 0-1/10', '', '01',
        '--' + mark, 'Content-Type: application/octet-stream', 'Content-Range: bytes 8-9/10', '', '89', '--' + mark + '--', ''].join('\r\n'),
    'two ranges');
    r = await ask('/digits.bin', { Range: 'bytes=20-' });
    assertEqual(r.status + ' ' + r.headers['content-range'], '416 bytes */10', 'a range past the end');
    r = await ask('/digits.bin', { Range: 'bytes=2-4', 'If-Range': '"another"' });
    assertEqual(r.status + ' ' + r.body.length, '200 10', 'If-Range of another version');
    r = await ask('/digits.bin', { Range: 'bytes=2-4', 'If-Range': etag });
    assertEqual(r.status, 206, 'If-Range of this one');
    r = await ask('/digits.bin', { 'If-Modified-Since': modified });
    assertEqual(r.status, 304, 'If-Modified-Since');
    r = await ask('/digits.bin', { 'If-Match': '"another"' });
    assertEqual(r.status, 412, 'If-Match');
    r = await ask('/digits.bin', {}, 'HEAD');
    assertEqual(r.status + ' ' + r.headers['content-length'] + ' ' + r.body.length, '200 10 0', 'HEAD');
    r = await ask('/digits.bin', {}, 'POST');
    assertEqual(r.status + ' ' + r.headers.allow, '405 GET, HEAD', 'POST');
    r = await ask('/sub?q=1');
    assertEqual(r.status + ' ' + r.headers.location, '301 /sub/?q=1', 'a directory without its slash');
    r = await ask('/sub/');
    assertEqual(r.body.toString(), '<p>index', 'its index');
    r = await ask('/page');
    assertEqual(r.body.toString(), '<p>page', 'extensions');

    r = await ask('/json', { 'Accept-Encoding': 'zstd' });
    assertEqual(r.headers['content-encoding'], 'zstd', 'send() compresses');
    assertEqual(JSON.parse(zlib.zstdDecompressSync(r.body).toString()).text, long, 'what it was given');
    const tag = r.headers.etag;
    r = await ask('/json', { 'Accept-Encoding': 'zstd', 'If-None-Match': tag });
    assertEqual(r.status, 304, 'and knows it again');
    r = await ask('/pieces', { 'Accept-Encoding': 'gzip' });
    assertEqual(r.headers['content-encoding'], 'gzip', 'a response in pieces');
    assertEqual(zlib.gunzipSync(r.body).toString(), long + long, 'and all of it');
    r = await ask('/pieces');
    assertEqual(r.headers['content-encoding'], undefined, 'not when it was not asked for');
    assertEqual(r.body.toString(), long + long, 'then as it is');
}

server.listen(0, '127.0.0.1', () => {
    run().catch((e) => assert(false, String(e && e.stack || e))).then(() => {
        server.close();
        fs.rmSync(root, { recursive: true, force: true });
    });
});
