// What a program hears through process.on() of errors, rejections and signals;
// process's lesser members; domain, repl, inspector; and what util, net and fs
// have beside their main parts.

const { PassThrough } = require('stream');
const EventEmitter = require('events');

let finished = false;
// (The runner waits for sockets, not for timers.)
const alive = require('net').createServer().listen(0, '127.0.0.1');
globalThis.__test_onDone = () => assert(finished, 'the asynchronous part ran');
function thrown(fn) { try { fn(); } catch (e) { return e; } return null; }
const later = (ms) => new Promise((resolve) => setTimeout(resolve, ms || 0));

// ── process ──
const report = process.report.getReport();
assertEqual([report.header.platform, report.header.processId], [process.platform, process.pid], 'report.getReport');
assertEqual('glibcVersionRuntime' in report.header, process.platform === 'linux' && !!report.header.glibcVersionRuntime, 'the C library, on Linux');
const flags = process.allowedNodeEnvironmentFlags;
assertEqual([flags.has('--preserve-symlinks'), flags.has('preserve_symlinks'), flags.has('--stack-trace-limit=5'), flags.has('--nonsense')],
    [true, true, true, false], 'allowedNodeEnvironmentFlags');
assertEqual(process.binding('util').isDate(new Date()), true, "binding('util')");
assertEqual(typeof process.binding('tty_wrap').isTTY(1), 'boolean', "binding('tty_wrap')");
assertEqual(thrown(() => process.binding('nonsense')).code, 'ERR_INVALID_MODULE', 'binding of nothing');
process.setSourceMapsEnabled(true);
assertEqual(process.sourceMapsEnabled, true, 'setSourceMapsEnabled');
assert(process.availableMemory() > 0 && process.constrainedMemory() >= 0, 'availableMemory');
assert(process.threadCpuUsage().user >= 0, 'threadCpuUsage');
const kSymbol = Symbol('s');
let bySymbol = 0;
process.once(kSymbol, () => bySymbol++);
process.emit(Symbol('s'));
process.emit(kSymbol);
assertEqual(bySymbol, 1, 'a symbol is an event of its own');

// ── Signals ──
assertEqual(thrown(() => process.on('SIGKILL', () => {})).code, 'EINVAL', 'SIGKILL cannot be caught');
const onInterrupt = () => {};
process.on('SIGINT', onInterrupt);
process.off('SIGINT', onInterrupt);
assertEqual(process.listenerCount('SIGINT'), 0, 'and let go again');

// ── util ──
const util = require('util');
assertEqual(util.diff('abcd', 'abxd'), [[0, 'a'], [0, 'b'], [1, 'c'], [-1, 'x'], [0, 'd']], 'util.diff');
assertEqual(util.diff([], ['a']), [[-1, 'a']], 'of nothing and something');
assertEqual(util._extend({ a: 1 }, { b: 2 }), { a: 1, b: 2 }, 'util._extend');
const enoent = process.platform === 'win32' ? -4058 : -2;
assertEqual(util.getSystemErrorMessage(enoent), 'no such file or directory', 'getSystemErrorMessage');

// ── net's addresses ──
const net = require('net');
const list = new net.BlockList();
list.addAddress('123.123.123.123');
list.addRange('10.0.0.1', '10.0.0.10');
list.addSubnet('8592:757c:efae:4e45::', 64, 'ipv6');
assertEqual(['123.123.123.123', '10.0.0.3', '10.0.0.11', '222.111.111.222'].map((a) => list.check(a)), [true, true, false, false], 'BlockList of IPv4');
assertEqual([list.check('8592:757c:efae:4e45:a:b:c:d', 'ipv6'), list.check('8592:757c:efae:4e46::', 'ipv6')], [true, false], 'and of IPv6');
assertEqual(list.check('::ffff:7b7b:7b7b', 'ipv6'), true, 'IPv4 written as IPv6');
assertEqual(list.rules, ['Subnet: IPv6 8592:757c:efae:4e45::/64', 'Range: IPv4 10.0.0.1-10.0.0.10', 'Address: IPv4 123.123.123.123'], 'rules');
const copy = new net.BlockList();
copy.fromJSON(list.toJSON());
assertEqual(copy.rules, list.rules, 'fromJSON');
assertEqual(net.BlockList.isBlockList(copy) && !net.BlockList.isBlockList({}), true, 'isBlockList');
const at = new net.SocketAddress({ address: '0:0:0:0:0:0:0:1', family: 'ipv6', port: 80 });
assertEqual([at.address, at.port, at.family], ['::1', 80, 'ipv6'], 'SocketAddress');
assertEqual(net.SocketAddress.parse('[::1]:1234').port, 1234, 'SocketAddress.parse');
assertEqual(net.SocketAddress.parse('no.address'), undefined, 'and of no address');

// ── fs.statfs ──
const fs = require('fs');
const volume = fs.statfsSync('.');
assert(volume.bsize > 0 && volume.blocks >= volume.bfree && volume.blocks > 0, 'statfsSync');
assertEqual(typeof fs.statfsSync('.', { bigint: true }).blocks, 'bigint', 'as BigInt');
assertEqual(thrown(() => fs.statfsSync('./no/such/folder')).code, 'ENOENT', 'of a path there is not');

// ── inspector, trace_events, sea, and older names ──
const inspector = require('inspector');
assertEqual(inspector.url(), undefined, 'no inspector is open');
const session = new inspector.Session();
assertEqual(thrown(() => session.post('Runtime.enable')).code, 'ERR_INSPECTOR_NOT_CONNECTED', 'a session not connected');
session.connect();
assertEqual(require('trace_events').getEnabledCategories(), undefined, 'trace_events');
assertEqual(require('node:sea').isSea(), false, 'node:sea');
assertEqual(require('_stream_readable'), require('stream').Readable, '_stream_readable');
assertEqual(require('_http_agent').Agent, require('http').Agent, '_http_agent');

(async () => {
    const answer = await new Promise((resolve) => session.post('Runtime.evaluate', { expression: '6 * 7' }, (err, r) => resolve(err || r)));
    assertEqual(answer.result.value, 42, 'Runtime.evaluate');
    const unknown = await new Promise((resolve) => session.post('Page.enable', resolve));
    assertEqual(unknown.code, 'ERR_INSPECTOR_COMMAND', 'a command there is not');
    assertEqual((await fs.promises.statfs('.')).bsize, volume.bsize, 'promises.statfs');

    // ── Uncaught ──
    const heard = [];
    const onUncaught = (err, origin) => heard.push([err.message, origin]);
    process.on('uncaughtException', onUncaught);
    process.on('uncaughtExceptionMonitor', (err) => heard.push('seen ' + err.message));
    setTimeout(() => { throw new Error('from a timer'); }, 0);
    await later(20);
    process.nextTick(() => { throw new Error('from nextTick'); });
    await later(20);
    assertEqual(heard, ['seen from a timer', ['from a timer', 'uncaughtException'], 'seen from nextTick', ['from nextTick', 'uncaughtException']],
        'uncaughtException');
    process.removeAllListeners('uncaughtExceptionMonitor');

    // ── Rejected ──
    heard.length = 0;
    Promise.reject(new Error('nobody'));
    await later(20);
    assertEqual(heard, [['nobody', 'unhandledRejection']], 'a rejection is uncaught where nothing listens for it');
    process.off('uncaughtException', onUncaught);
    const rejections = [];
    process.on('unhandledRejection', (reason, promise) => rejections.push(reason, promise));
    process.on('rejectionHandled', (promise) => rejections.push(promise));
    const lost = Promise.reject('why');
    await later(20);
    assert(rejections[0] === 'why' && rejections[1] === lost, 'unhandledRejection');
    lost.catch(() => {});
    await later(20);
    assert(rejections[2] === lost, 'rejectionHandled');
    process.removeAllListeners('unhandledRejection');
    process.removeAllListeners('rejectionHandled');

    let captured = null;
    process.setUncaughtExceptionCaptureCallback((err) => { captured = err.message; });
    assertEqual(thrown(() => process.setUncaughtExceptionCaptureCallback(() => {})).code, 'ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET', 'one at a time');
    setTimeout(() => { throw new Error('kept'); }, 0);
    await later(20);
    assertEqual(captured, 'kept', 'setUncaughtExceptionCaptureCallback');
    process.setUncaughtExceptionCaptureCallback(null);

    // ── A signal ── (one a process sends itself ends it on Windows)
    if (process.platform !== 'win32') {
        const signal = new Promise((resolve) => process.once('SIGUSR2', (name, number) => resolve([name, number])));
        process.kill(process.pid, 'SIGUSR2');
        assertEqual(await signal, ['SIGUSR2', require('os').constants.signals.SIGUSR2], 'a signal is heard');
    }

    // ── repl ──
    const repl = require('repl');
    const input = new PassThrough(), output = new PassThrough();
    let said = '';
    output.on('data', (chunk) => { said += chunk; });
    const server = repl.start({ prompt: '> ', input, output, terminal: false });
    server.context.given = 5;
    server.defineCommand('hello', { help: 'Say hello', action(name) { this.output.write('hello ' + name + '\n'); this.displayPrompt(); } });
    const closed = new Promise((resolve) => server.on('exit', resolve));
    input.write('given + 1\n{ a: 1 }\n(function() {\nreturn 7; })()\n_ + 1\n.hello you\nnope\n');
    await later(20);
    input.write('.exit\n');
    await closed;
    assert(/^> 6\n> \{ a: 1 \}\n> \| 7\n> 8\n> hello you\n> Uncaught ReferenceError/.test(said), 'repl: ' + JSON.stringify(said));

    // ── domain ──
    const domain = require('domain');
    const d = domain.create(), errors = [];
    d.on('error', (err) => errors.push(err.message));
    const emitter = d.run(() => {
        setTimeout(() => { throw new Error('timer in a domain'); }, 0);
        return new EventEmitter();
    });
    assertEqual([emitter.domain === d, process.domain], [true, undefined], 'what is made in a domain is its');
    emitter.emit('error', new Error('emitted'));
    d.intercept(() => errors.push('never'))(new Error('intercepted'));
    assertEqual(d.bind((x) => x + 1)(1), 2, 'domain.bind');
    await later(20);
    assertEqual(errors, ['emitted', 'intercepted', 'timer in a domain'], 'its errors come to it');
    finished = true;
})().catch((e) => assert(false, 'threw ' + (e && e.stack || e))).then(() => alive.close());
