// dgram past a plain round trip: connected sockets, slices and lists, options,
// multicast groups, errors, and whether a socket keeps the program going.

const dgram = require('dgram');

let finished = false;
const alive = require('net').createServer().listen(0, '127.0.0.1');
globalThis.__test_onDone = () => assert(finished, 'the asynchronous part ran');
function thrown(fn) { try { fn(); } catch (e) { return e; } return null; }
const once = (emitter, name) => new Promise((resolve) => emitter.once(name, (...args) => resolve(args)));

assertEqual(thrown(() => dgram.createSocket('udp5')).code, 'ERR_SOCKET_BAD_TYPE', 'a type there is not');

(async () => {
    const heard = dgram.createSocket({ type: 'udp4', recvBufferSize: 65536 });
    heard.bind({ port: 0, address: '127.0.0.1' });
    await once(heard, 'listening');
    const port = heard.address().port;
    assertEqual(thrown(() => heard.bind(0)).code, 'ERR_SOCKET_ALREADY_BOUND', 'bound once');
    assert(heard.getRecvBufferSize() >= 65536, 'recvBufferSize');
    heard.setSendBufferSize(32768);
    assert(heard.getSendBufferSize() >= 32768, 'setSendBufferSize');
    assertEqual(heard.setTTL(64), 64, 'setTTL');
    assertEqual(thrown(() => heard.setTTL(0)).code, 'EINVAL', 'one that is too low');
    heard.setMulticastTTL(1);
    heard.setMulticastLoopback(true);
    heard.setMulticastInterface('127.0.0.1');
    heard.addMembership('239.255.0.77', '127.0.0.1');
    heard.dropMembership('239.255.0.77', '127.0.0.1');
    assertEqual(thrown(() => heard.addMembership('10.0.0.1', '127.0.0.1')) !== null, true, 'an address that is no group');
    assertEqual(thrown(() => heard.addMembership()).code, 'ERR_MISSING_ARGS', 'no address');

    // ── What is sent ──
    const from = dgram.createSocket('udp4').bind(0);
    assertEqual(thrown(() => from.send('x', 0)).code, 'ERR_SOCKET_BAD_PORT', 'a port there is not');
    assertEqual(thrown(() => from.send('abc', 2, 5, port)).code, 'ERR_BUFFER_OUT_OF_BOUNDS', 'past the end');
    let got = once(heard, 'message');
    const sent = new Promise((resolve) => from.send(Buffer.from('abcdef'), 2, 3, port, '127.0.0.1', (err, n) => resolve([err, n])));
    assertEqual((await got)[0].toString(), 'cde', 'a slice');
    assertEqual(await sent, [null, 3], 'and what the callback is told');
    got = once(heard, 'message');
    from.send(['one ', new Uint8Array([50])], port);
    assertEqual((await got)[0].toString(), 'one 2', 'a list');

    const lost = await new Promise((resolve) => from.send('x', port, 'no-such-host.invalid', resolve));
    assertEqual([lost.code, lost.syscall, lost.hostname], ['ENOTFOUND', 'getaddrinfo', 'no-such-host.invalid'], 'a name there is not');
    from.send('x', port, 'no-such-host.invalid');
    assertEqual((await once(from, 'error'))[0].hostname, 'no-such-host.invalid', "which is an 'error' with no callback");

    // ── Connected ──
    assertEqual(thrown(() => from.remoteAddress()).code, 'ERR_SOCKET_DGRAM_NOT_CONNECTED', 'not connected yet');
    from.connect(port);
    await once(from, 'connect');
    assertEqual(from.remoteAddress(), { address: '127.0.0.1', port, family: 'IPv4' }, 'connect');
    got = once(heard, 'message');
    from.send('to its peer');
    const [text, rinfo] = await got;
    assertEqual(text.toString(), 'to its peer', 'send without a port');
    assertEqual(thrown(() => from.send('x', 1, 1, port, '127.0.0.1')).code, 'ERR_SOCKET_DGRAM_IS_CONNECTED', 'nor with one');
    const other = dgram.createSocket('udp4').bind(0);
    const messages = [];
    from.on('message', (m) => messages.push(m.toString()));
    other.send('a stranger', rinfo.port);
    heard.send('the peer', rinfo.port);
    await once(from, 'message');
    assertEqual(messages, ['the peer'], 'only the peer is heard');
    from.disconnect();
    assertEqual(thrown(() => from.disconnect()).code, 'ERR_SOCKET_DGRAM_NOT_CONNECTED', 'disconnect');

    // ── A port in use, and closing ──
    const second = dgram.createSocket('udp4');
    second.bind(port, '127.0.0.1');
    const [err] = await once(second, 'error');
    assertEqual([err.code, err.syscall, err.port], ['EADDRINUSE', 'bind', port], 'a port in use');
    await new Promise((resolve) => setTimeout(resolve, 30));
    second.bind(0, '127.0.0.1');        // (It is still there, and can have another.)
    await once(second, 'listening');
    got = once(second, 'message');
    heard.send('found', second.address().port, '127.0.0.1');
    assertEqual((await got)[0].toString(), 'found', 'bound after all');
    const stop = new AbortController();
    const stopped = dgram.createSocket({ type: 'udp4', signal: stop.signal });
    stop.abort();
    await once(stopped, 'close');
    assertEqual(thrown(() => stopped.address()).code, 'ERR_SOCKET_DGRAM_NOT_RUNNING', 'closed by its signal');
    second.close();
    other.close();
    from.close();
    heard.close();
    // Left open: it does not hold the program.
    dgram.createSocket('udp4').unref().bind(0);

    // ── perf_hooks' histograms ──
    const { createHistogram, performance } = require('perf_hooks');
    const h = createHistogram();
    [10, 20, 30, 40].forEach((n) => h.record(n));
    const more = createHistogram({ highest: 100 });
    more.record(50n);
    more.record(1000);
    assertEqual([more.count, more.exceeds], [1, 1], 'what is past the highest');
    h.add(more);
    assertEqual([h.count, h.countBigInt === 5n, h.maxBigInt === 50n, h.minBigInt === 10n, h.exceeds], [5, true, true, true, 1], 'add');
    assertEqual(h.percentileBigInt(50) === 30n, true, 'percentileBigInt');
    assertEqual([h.toJSON().count, h.toJSON().mean], [5, 30], 'toJSON');
    h.recordDelta();
    h.recordDelta();
    assertEqual(h.count, 6, 'recordDelta, from the second on');
    assertEqual(Object.keys(performance.nodeTiming.toJSON()).includes('bootstrapComplete'), true, 'nodeTiming');
    finished = true;
})().catch((e) => assert(false, 'threw ' + (e && e.stack || e))).then(() => alive.close());
