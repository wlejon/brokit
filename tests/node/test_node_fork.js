// child_process.fork() and its channel, spawn() with 'ipc' in stdio, and
// cluster over them. The children are programs written here.

const fs = require('fs');
const net = require('net');
const path = require('path');
const { fork, spawn } = require('child_process');
const cluster = require('cluster');

let finished = false;
// (The runner waits for sockets, not for timers.)
const alive = net.createServer().listen(0, '127.0.0.1');
globalThis.__test_onDone = () => assert(finished, 'every part of the test ran');

const dir = path.resolve('fork_scratch');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir);
function program(name, text) {
    const file = path.join(dir, name + '.js');
    fs.writeFileSync(file, text);
    return file;
}
const once = (emitter, type) => new Promise((resolve) => emitter.once(type, (...args) => resolve(args)));

// Answers each message; 'bye' ends its side of the channel.
const echo = program('echo', `
    process.on('message', (m, handle) => {
        if (m === 'bye') { process.disconnect(); return; }
        if (handle) {
            handle.end('from the child');
            process.send({ took: handle.constructor.name });
            return;
        }
        process.send({ back: m, sum: m.bytes ? m.bytes.reduce((a, b) => a + b, 0) : 0, map: m.map instanceof Map, env: process.env.BROKIT_CHANNEL === undefined });
    });
`);

async function json() {
    const child = fork(echo, { silent: true });
    assertEqual([child.connected, typeof child.pid], [true, 'number'], 'a forked child is connected');
    child.send({ n: 1, text: 'a\nb \u00e9', list: [1, null, true] });
    const [first] = await once(child, 'message');
    assertEqual(first.back, { n: 1, text: 'a\nb \u00e9', list: [1, null, true] }, 'a message there and back');
    assert(first.env, 'the channel is not in the child\'s environment');

    const long = 'x'.repeat(300000);
    child.send({ long });
    const [second] = await once(child, 'message');
    assertEqual(second.back.long.length, long.length, 'a long message');

    const gone = once(child, 'disconnect'), exit = once(child, 'exit');
    child.send('bye');
    await gone;
    assertEqual([child.connected, child.channel], [false, null], 'the child disconnected');
    assertEqual((await exit)[0], 0, 'and ended by itself');

    const refused = await new Promise((resolve) => child.send('late', resolve));
    assertEqual(refused.code, 'ERR_IPC_CHANNEL_CLOSED', 'send() after that');
    let wrong = null;
    try { fork(echo, { serialization: 'xml' }); } catch (e) { wrong = e.code; }
    assertEqual(wrong, 'ERR_INVALID_ARG_VALUE', 'an unknown serialization');
}

async function advanced() {
    const child = spawn(process.execPath, [echo], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], serialization: 'advanced' });
    child.send({ bytes: new Uint8Array([1, 2, 250]), map: new Map([[1, 2]]) });
    const [m] = await once(child, 'message');
    assertEqual([m.sum, m.map, m.back.bytes.length], [253, true, 3], 'advanced serialization');
    const exit = once(child, 'exit');
    child.disconnect();
    assertEqual((await exit)[0], 0, 'the child ends when it is let go');
}

async function handle() {
    const child = fork(echo, { silent: true });
    const server = net.createServer((socket) => child.send('yours', socket));
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const client = net.connect(server.address().port);
    let text = '';
    client.on('data', (d) => { text += d; });
    const closed = once(client, 'close');
    const [m] = await once(child, 'message');
    assertEqual(m.took, 'Socket', 'the child has the socket');
    await closed;
    assertEqual(text, 'from the child', 'and answered on it');
    await new Promise((resolve) => server.close(resolve));
    const exit = once(child, 'exit');
    child.disconnect();
    await exit;
}

const worker = program('worker', `
    const cluster = require('cluster');
    require('net').createServer((s) => s.end(cluster.isWorker + ' ' + cluster.worker.id)).listen(0, '127.0.0.1');
`);

async function workers() {
    assertEqual([cluster.isPrimary, cluster.isWorker], [true, false], 'the primary');
    cluster.setupPrimary({ exec: worker, args: [], silent: true });
    const both = [cluster.fork(), cluster.fork()];
    const ports = (await Promise.all(both.map((w) => once(w, 'listening')))).map(([address]) => address.port);
    assertEqual(ports[0], ports[1], 'the workers share a port');
    const seen = new Set();
    for (let i = 0; i < 4; i++) {
        const socket = net.connect(ports[0]);
        let text = '';
        socket.on('data', (d) => { text += d; });
        await once(socket, 'close');
        seen.add(text);
    }
    assertEqual([...seen].sort(), ['true 1', 'true 2'], 'and take turns');
    const exits = both.map((w) => once(w, 'exit'));
    await new Promise((resolve) => cluster.disconnect(resolve));
    assertEqual((await Promise.all(exits)).map(([code]) => code), [0, 0], 'they end when they are disconnected');
    assert(both.every((w) => w.exitedAfterDisconnect), 'exitedAfterDisconnect');
}

(async () => {
    try {
        await json();
        await advanced();
        await handle();
        await workers();
    } catch (e) {
        assert(false, 'threw: ' + (e && e.stack || e));
    }
    finished = true;
    fs.rmSync(dir, { recursive: true, force: true });
    alive.close();
})();
