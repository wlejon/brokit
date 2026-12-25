// dns, worker_threads (its part that needs no Worker), console, constants,
// punycode, v8 and node:test.

let finished = false;
// (The runner waits for sockets, not for timers.)
const alive = require('net').createServer().listen(0, '127.0.0.1');
globalThis.__test_onDone = () => assert(finished, 'the asynchronous part ran');
function thrown(fn) { try { fn(); } catch (e) { return e; } return null; }

// ── punycode ──
const punycode = require('punycode');
assertEqual(punycode.encode('ma\u00f1ana'), 'maana-pta', 'punycode.encode');
assertEqual(punycode.decode('maana-pta'), 'ma\u00f1ana', 'punycode.decode');
assertEqual(punycode.toASCII('\u2603-\u2318.com'), 'xn----dqo34k.com', 'punycode.toASCII');
assertEqual(punycode.toUnicode('xn----dqo34k.com'), '\u2603-\u2318.com', 'punycode.toUnicode');
assertEqual(punycode.ucs2.decode('\ud83d\ude00a'), [0x1F600, 97], 'punycode.ucs2.decode');

// ── v8 ──
const v8 = require('v8');
const shared = { s: 'x' };
const value = {
    n: null, u: undefined, t: true, i: -5, d: 1.5, big: -(BigInt(1) << BigInt(70)), s: 'plain', w: '\u20ac\ud83d\ude00',
    a: [1, , 3], m: new Map([['k', shared]]), set: new Set([1, 'b']), date: new Date(5), re: /a+/gi, b: Buffer.from('buf'),
    f: new Float64Array([1, 2.5]), one: shared, 7: 'seven'
};
value.self = value;
const back = v8.deserialize(v8.serialize(value));
const { deepStrictEqual } = require('assert');
assertEqual(thrown(() => deepStrictEqual(back, value)), null, 'v8.serialize and deserialize');
assertEqual(back.one, back.m.get('k'), 'an object met twice is one object');
assertEqual(v8.serialize({ a: 1 }).toString('hex'), 'ff0f6f22016149027b01', 'the bytes are V8\'s');
assertEqual(thrown(() => v8.serialize(() => {})).name, 'DataCloneError', 'a function cannot be');
assert(v8.getHeapStatistics().used_heap_size > 0, 'getHeapStatistics');

// ── console and constants ──
const { Console } = require('console');
const { Writable } = require('stream');
let out = '', err = '';
const c = new Console(new Writable({ write(x, e, cb) { out += x; cb(); } }), new Writable({ write(x, e, cb) { err += x; cb(); } }));
c.log('%s!', 'hi', { a: 1 });
c.group('g');
c.log('in\nside');
c.groupEnd();
c.table([{ a: 1 }, { a: 2, b: 'x' }]);
c.count();
c.warn('w');
c.assert(false, 'not so');
assertEqual(out, 'hi! { a: 1 }\ng\n  in\n  side\n' +
    '\u250c\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u252c\u2500\u2500\u2500\u252c\u2500\u2500\u2500\u2500\u2500\u2510\n' +
    '\u2502 (index) \u2502 a \u2502 b   \u2502\n' +
    '\u251c\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u253c\u2500\u2500\u2500\u253c\u2500\u2500\u2500\u2500\u2500\u2524\n' +
    '\u2502 0       \u2502 1 \u2502     \u2502\n\u2502 1       \u2502 2 \u2502 \'x\' \u2502\n' +
    '\u2514\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2500\u2534\u2500\u2500\u2500\u2534\u2500\u2500\u2500\u2500\u2500\u2518\n' +
    'default: 1\n', 'Console writes as Node\'s does');
assertEqual(err, 'w\nAssertion failed: not so\n', 'and its errors to the other stream');
assertEqual(typeof console.table, 'function', 'the global console has the rest too');
assertEqual(require('constants').O_RDONLY, 0, 'constants');

// ── worker_threads ──
const threads = require('worker_threads');
assertEqual([threads.isMainThread, threads.parentPort, threads.threadId], [true, null, 0], 'the main thread');
const { port1, port2 } = new threads.MessageChannel();
// (A native port does not give up its queue; it says so.)
assertEqual(thrown(() => threads.receiveMessageOnPort(port2)).code, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'receiveMessageOnPort');
assertEqual(thrown(() => threads.receiveMessageOnPort({})).code, 'ERR_INVALID_ARG_TYPE', 'and of what is no port');
if (typeof Worker === 'undefined') {
    assertEqual(thrown(() => new threads.Worker('./x.js')).code, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'no Worker without a host that has one');
}

// ── node:test: what it reports, taken before it is written ──
const test = require('node:test');
const events = [];
test.__listen((e) => events.push(e));
const order = [];
test.describe('suite', () => {
    test.before(() => order.push('before'));
    test.beforeEach(() => order.push('each'));
    test.it('one', (t) => { t.plan(1); t.assert.ok(true); order.push('one'); });
    test.it('two', async (t) => {
        await t.test('sub', () => { order.push('sub'); });
        order.push('two');
    });
    test.it.skip('three', () => order.push('never'));
    test.after(() => order.push('after'));
});
const fn = test.mock.fn((a, b) => a + b);
assertEqual([fn(1, 2), fn.mock.callCount(), fn.mock.calls[0].arguments], [3, 1, [1, 2]], 'mock.fn');
const object = { m() { return 'real'; } };
test.mock.method(object, 'm', () => 'mocked');
assertEqual(object.m(), 'mocked', 'mock.method');
test.mock.restoreAll();
assertEqual(object.m(), 'real', 'and restored');
test.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 100 });
let fired = 0;
setTimeout(() => { fired = Date.now(); }, 50);
test.mock.timers.tick(49);
assertEqual(fired, 0, 'not yet');
test.mock.timers.tick(1);
assertEqual(fired, 150, 'mock.timers');
test.mock.timers.reset();

(async () => {
    const port = await new Promise((resolve) => { port2.on('message', resolve); port1.postMessage('later'); });
    assertEqual(port, 'later', "a port's on('message') gives the value");
    port1.close();
    port2.close();

    const dns = require('dns');
    assertEqual(await dns.promises.lookup('127.0.0.1'), { address: '127.0.0.1', family: 4 }, 'an address is its own');
    const local = await dns.promises.lookup('localhost', { all: true });
    assert(local.some((a) => a.address === '127.0.0.1' || a.address === '::1'), 'localhost');
    const none = await dns.promises.lookup('no-such-host.invalid').catch((e) => e);
    assertEqual([none.syscall, none.hostname], ['getaddrinfo', 'no-such-host.invalid'], 'a name there is not');
    const said = (from) => new Promise((resolve) => from.on('error', (e) =>
        resolve([e.code, e.errno, e.syscall, e.hostname, e.address, e.port, e.message])));
    const host = 'no-such-host.invalid', is = ['ENOTFOUND', -3008, 'getaddrinfo', host, undefined, undefined, 'getaddrinfo ENOTFOUND ' + host];
    assertEqual(await said(require('net').connect(81, host)), is, 'a socket to it says so');
    assertEqual(await said(require('tls').connect({ port: 443, host })), is, 'so does one over TLS');
    assertEqual(await said(require('http').get('http://' + host + '/')), is, 'http.get()');
    assertEqual(await said(require('https').get('https://' + host + '/')), is, 'https.get()');

    while (!events.some((e) => e.type === 'test:summary')) await new Promise((resolve) => setTimeout(resolve, 5));
    assertEqual(order.join(), 'before,each,one,each,each,sub,two,after', 'hooks and tests in order');
    const { counts } = events.find((e) => e.type === 'test:summary').data;
    assertEqual([counts.tests, counts.suites, counts.pass, counts.fail, counts.skipped], [4, 1, 3, 0, 1], 'the counts');
    finished = true;
})().catch((e) => assert(false, 'threw ' + (e && e.stack || e))).then(() => alive.close());
