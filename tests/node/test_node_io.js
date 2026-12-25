// The streams of fs, net and http, readline over one of them, and http's
// Agent and bodies that come and go a piece at a time.

const fs = require('fs');
const path = require('path');
const net = require('net');
const http = require('http');
const readline = require('readline');
const { pipeline } = require('stream/promises');
const { text } = require('stream/consumers');

let finished = false;
// (The runner waits for sockets, not for timers.)
const alive = net.createServer().listen(0, '127.0.0.1');
globalThis.__test_onDone = () => assert(finished, 'every part of the test ran');

async function files(dir) {
    const file = path.join(dir, 'a.txt'), copy = path.join(dir, 'b.txt');
    const w = fs.createWriteStream(file);
    for (let i = 0; i < 1000; i++) w.write('line ' + i + '\n');
    await new Promise((resolve) => w.end(resolve));
    await pipeline(fs.createReadStream(file), fs.createWriteStream(copy));
    assertEqual(fs.readFileSync(copy, 'utf8'), fs.readFileSync(file, 'utf8'), 'a file copied through streams');
    assertEqual(await text(fs.createReadStream(file, { start: 5, end: 11 })), '0\nline ', 'part of a file');

    let n = 0, last;
    for await (const line of readline.createInterface({ input: fs.createReadStream(file), crlfDelay: Infinity })) { n++; last = line; }
    assertEqual([n, last], [1000, 'line 999'], 'readline over a file');

    const missing = await new Promise((resolve) => fs.createReadStream(path.join(dir, 'none')).on('error', resolve));
    assertEqual(missing.code, 'ENOENT', 'a stream of no file');

    fs.mkdirSync(path.join(dir, 'tree', 'in'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'tree', 'in', 'x'), 'x');
    await fs.promises.cp(path.join(dir, 'tree'), path.join(dir, 'tree2'), { recursive: true });
    assertEqual(fs.readFileSync(path.join(dir, 'tree2', 'in', 'x'), 'utf8'), 'x', 'fs.promises.cp');
    const names = [];
    for await (const entry of await fs.promises.opendir(dir)) names.push(entry.name);
    assertEqual(names.sort().join(), 'a.txt,b.txt,tree,tree2', 'opendir');
}

async function sockets() {
    const server = net.createServer((s) => s.pipe(s));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = net.connect(server.address().port);
    const big = Buffer.alloc(3 << 20, 'net ');
    client.end(big);
    const back = [];
    for await (const chunk of client) back.push(chunk);
    assert(Buffer.concat(back).equals(big), 'three megabytes there and back');
    await new Promise((resolve) => server.close(resolve));

    const refused = await new Promise((resolve) => net.connect(1).on('error', resolve));
    assertEqual([refused.code, refused.syscall], ['ECONNREFUSED', 'connect'], 'a connection nobody takes');
}

function ask(options, body) {
    return new Promise((resolve, reject) => {
        const req = http.request(options, async (res) => resolve({ res, req, body: await text(res) }));
        req.on('error', reject);
        for (const part of [].concat(body || [])) req.write(part);
        req.end();
    });
}

async function web() {
    let connections = 0;
    const server = http.createServer(async (req, res) => {
        if (req.url === '/echo') {
            res.setHeader('X-Length', req.headers['content-length'] || req.headers['transfer-encoding'] || 'none');
            req.pipe(res);
        } else if (req.url === '/big') {
            const block = Buffer.alloc(65536, 'b');
            for (let i = 0; i < 40; i++) if (!res.write(block)) await new Promise((resolve) => res.once('drain', resolve));
            res.end();
        } else if (req.url === '/cut') {
            res.writeHead(200, { 'Content-Length': 100 });
            res.write('some');
            setTimeout(() => res.destroy(), 5);
        } else {
            res.end('hello');
        }
    });
    server.on('connection', () => connections++);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port, agent = new http.Agent({ keepAlive: true, maxSockets: 1 });

    const first = await ask({ port, agent });
    assertEqual([first.res.statusCode, first.body, first.res.headers['content-length']], [200, 'hello', '5'], 'a plain answer');
    const second = await ask({ port, agent, path: '/echo', method: 'POST' }, ['one ', 'two']);
    assertEqual([second.body, second.res.headers['x-length']], ['one two', 'chunked'], 'a body in pieces');
    assertEqual([connections, second.req.reusedSocket], [1, true], 'over the same connection');
    const three = await Promise.all([1, 2, 3].map(() => ask({ port, agent })));
    assertEqual([three.length, connections], [3, 1], 'requests wait for the one connection');
    assertEqual((await ask({ port, agent, path: '/big' })).body.length, 40 * 65536, 'a large answer');

    const cut = await new Promise((resolve) => {
        http.get({ port, agent, path: '/cut' }, (res) => { res.on('error', resolve); res.resume(); });
    });
    assertEqual(cut.code, 'ECONNRESET', 'an answer cut short is an error of the response');

    const aborted = new AbortController();
    const stopped = new Promise((resolve) => http.get({ port, signal: aborted.signal }).on('error', resolve));
    aborted.abort();
    assertEqual((await stopped).name, 'AbortError', 'a request given up');

    const bare = await new Promise((resolve) => {
        let got = '';
        const s = net.connect(port, () => s.write('GET / HTTP/1.1\r\nHost: x\r\n\r\nGET /echo HTTP/1.1\r\nHost: x\r\nConnection: close\r\n\r\n'));
        s.on('data', (d) => { got += d; }).on('end', () => resolve(got));
    });
    assertEqual(bare.match(/HTTP\/1\.1 200 OK/g).length, 2, 'two requests sent at once are both answered');
    agent.destroy();
    await new Promise((resolve) => server.close(resolve));
}

(async () => {
    const dir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'brokit-io-'));
    try {
        await files(dir);
        await sockets();
        await web();
    } finally {
        fs.rmSync(dir, { recursive: true, force: true });
    }
    finished = true;
})().catch((err) => assert(false, 'threw ' + (err && err.stack || err))).then(() => alive.close());
