// dns.Resolver with servers of its own: one written here, over UDP and TCP.

const dgram = require('dgram');
const dns = require('dns');
const net = require('net');

let finished = false;
const alive = net.createServer().listen(0, '127.0.0.1');
globalThis.__test_onDone = () => assert(finished, 'every part of the test ran');

const name = (text) => Buffer.concat([...text.split('.').map((l) => Buffer.concat([Buffer.from([l.length]), Buffer.from(l)])), Buffer.from([0])]);
// A record of the name asked for (a pointer to it), with a ttl of 60.
function record(type, data) {
    const head = Buffer.from([0xc0, 12, 0, type, 0, 1, 0, 0, 0, 60, 0, 0]);
    head.writeUInt16BE(data.length, 10);
    return Buffer.concat([head, data]);
}
const zone = {
    'a.test/1': [record(1, Buffer.from([10, 0, 0, 1])), record(1, Buffer.from([10, 0, 0, 2]))],
    'a.test/28': [record(28, Buffer.from('20010db8000000000000000000000001', 'hex'))],
    'a.test/15': [record(15, Buffer.concat([Buffer.from([0, 5]), name('mail.a.test')]))],
    'a.test/16': [record(16, Buffer.from('\x03one\x03two', 'latin1'))],
    '1.0.0.10.in-addr.arpa/12': [record(12, name('a.test'))]
};

function answer(q, whole) {
    const labels = [];
    let at = 12;
    while (q[at]) { labels.push(q.toString('latin1', at + 1, at + 1 + q[at])); at += 1 + q[at]; }
    const asked = labels.join('.') + '/' + q.readUInt16BE(at + 1), records = zone[asked] || [];
    const out = Buffer.from(q.subarray(0, at + 5));
    out[2] = 0x81;
    out[3] = 0x80;
    if (labels[0] === 'none') out[3] |= 3;
    if (labels[0] === 'long' && !whole) { out[2] |= 2; return out; }     // (cut short: ask over TCP)
    if (labels[0] === 'long') records.push(record(1, Buffer.from([10, 0, 0, 9])));
    out.writeUInt16BE(records.length, 6);
    return Buffer.concat([out, ...records]);
}

const tcp = net.createServer((socket) => socket.once('data', (d) => {
    const reply = answer(d.subarray(2), true), size = Buffer.alloc(2);
    size.writeUInt16BE(reply.length, 0);
    socket.end(Buffer.concat([size, reply]));
}));
const udp = dgram.createSocket('udp4');
udp.on('message', (q, from) => { if (!q.includes('quiet')) udp.send(answer(q, false), from.port, from.address); });

function code(fn) {
    try { fn(); return 'nothing'; } catch (e) { return e.code; }
}

(async () => {
    try {
        await new Promise((resolve) => tcp.listen(0, '127.0.0.1', resolve));
        const port = tcp.address().port;
        await new Promise((resolve) => udp.bind(port, '127.0.0.1', resolve));

        const resolver = new dns.promises.Resolver({ timeout: 2000, tries: 1 });
        resolver.setServers(['127.0.0.1:' + port]);
        assertEqual(resolver.getServers(), ['127.0.0.1:' + port], 'getServers');
        assertEqual(await resolver.resolve4('a.test'), ['10.0.0.1', '10.0.0.2'], 'A');
        assertEqual(await resolver.resolve4('a.test', { ttl: true }), [{ address: '10.0.0.1', ttl: 60 }, { address: '10.0.0.2', ttl: 60 }], 'with ttl');
        assertEqual(await resolver.resolve('a.test', 'AAAA'), ['2001:db8::1'], 'AAAA');
        assertEqual(await resolver.resolveMx('a.test'), [{ exchange: 'mail.a.test', priority: 5 }], 'MX');
        assertEqual(await resolver.resolveTxt('a.test'), [['one', 'two']], 'TXT');
        assertEqual(await resolver.reverse('10.0.0.1'), ['a.test'], 'reverse');
        assertEqual(await resolver.resolve4('long.test'), ['10.0.0.9'], 'an answer that needs TCP');

        const missing = await resolver.resolve4('none.test').catch((e) => e);
        assertEqual([missing.code, missing.syscall, missing.hostname], ['ENOTFOUND', 'queryA', 'none.test'], 'a name there is not');
        assertEqual((await resolver.resolveNs('a.test').catch((e) => e)).code, 'ENODATA', 'a name with none of the type');
        const quiet = new dns.promises.Resolver({ timeout: 100, tries: 1 });
        quiet.setServers(['127.0.0.1:' + port]);
        assertEqual((await quiet.resolve4('quiet.test').catch((e) => e)).code, 'ETIMEOUT', 'no answer');

        const slow = new dns.Resolver();
        slow.setServers(['127.0.0.1:' + port]);
        const cancelled = new Promise((resolve) => slow.resolve4('quiet.test', (err) => resolve(err.code)));
        slow.cancel();
        assertEqual(await cancelled, 'ECANCELLED', 'cancel');
        assertEqual(code(() => slow.setServers(['nowhere'])), 'ERR_INVALID_IP_ADDRESS', 'a server that is no address');
        assert(Array.isArray(dns.getServers()) && !dns.getServers().includes('127.0.0.1:' + port), "the module's own are left alone");
    } catch (e) {
        assert(false, 'threw: ' + (e && e.stack || e));
    }
    finished = true;
    udp.close();
    tcp.close();
    alive.close();
})();
