// child_process over streams and events, Buffer's whole surface, and os's
// constants and priorities.

const cp = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const stream = require('stream');
const { promisify } = require('util');
const EventEmitter = require('events');

const isWin = process.platform === 'win32';
let finished = false;
// (The runner waits for sockets, not for timers.)
const alive = require('net').createServer().listen(0, '127.0.0.1');
globalThis.__test_onDone = () => assert(finished, 'the asynchronous part ran');
function thrown(fn) { try { fn(); } catch (e) { return e; } return null; }
const sh = (line) => isWin ? ['cmd', ['/c', line]] : ['sh', ['-c', line]];

// ── Buffer ──
assertEqual(Buffer.from([0xfb, 0xff, 0xfe]).toString('base64url'), '-__-', 'base64url written');
assertEqual(Buffer.from('-__-', 'base64url').toString('hex'), 'fbfffe', 'and read');
assertEqual(Buffer.from('-__-', 'base64').toString('hex'), 'fbfffe', "by 'base64' too");
assertEqual(Buffer.from('aGk', 'base64').toString(), 'hi', 'base64 with no padding');
assertEqual(Buffer.from(' aG\nk= rest', 'base64').toString(), 'hi', 'base64 with other things in it');
assertEqual(Buffer.from('\u00e9', 'ascii')[0], 0xe9, "'ascii' writes as latin1 does");
assertEqual(Buffer.from([0xe9]).toString('ascii'), 'i', 'and reads seven bits');
assertEqual(Buffer.from([0xef, 0xbb, 0xbf, 0x61]).toString(), '\ufeffa', 'a byte order mark is kept');
assertEqual(thrown(() => Buffer.from('a', 'nonsense')).code, 'ERR_UNKNOWN_ENCODING', 'an unknown encoding');
assertEqual(thrown(() => Buffer.from(5)).code, 'ERR_INVALID_ARG_TYPE', 'Buffer.from(5)');
assertEqual(thrown(() => Buffer.alloc(-1)).code, 'ERR_OUT_OF_RANGE', 'Buffer.alloc(-1)');
assertEqual(Buffer.from(JSON.parse(JSON.stringify(Buffer.from('json')))).toString(), 'json', 'what toJSON makes, read');
assertEqual(Buffer.from(new String('boxed')).toString(), 'boxed', 'a String object');
assertEqual(Buffer.alloc(5, 'ab').toString(), 'ababa', 'alloc with a text');
assertEqual(Buffer.alloc(3, 'YQ==', 'base64').toString(), 'aaa', 'and its encoding');
const abc = Buffer.from('abcabc');
assertEqual(abc.lastIndexOf('abc'), 3, 'lastIndexOf');
assertEqual(abc.lastIndexOf('abc', 2), 0, 'lastIndexOf from an index');
assertEqual(abc.lastIndexOf('abc', -4), 0, 'from the end');
assertEqual(abc.lastIndexOf(0x7a), -1, 'none');
assertEqual(Buffer.from([1, 2, 3, 4]).swap16().toString('hex'), '02010403', 'swap16');
assertEqual(Buffer.from([1, 2, 3, 4]).swap32().toString('hex'), '04030201', 'swap32');
assertEqual(thrown(() => Buffer.alloc(3).swap16()).code, 'ERR_INVALID_BUFFER_SIZE', 'swap16 of three');
const wide = Buffer.alloc(6);
assertEqual(wide.writeUIntBE(0x123456789abc, 0, 6), 6, 'writeUIntBE answers the end');
assertEqual(wide.toString('hex'), '123456789abc', 'writeUIntBE');
assertEqual(wide.readUIntLE(0, 6), 0xbc9a78563412, 'readUIntLE');
wide.writeIntLE(-2, 0, 3);
assertEqual(wide.readIntLE(0, 3), -2, 'writeIntLE and readIntLE');
assertEqual(wide.toString('hex', 0, 3), 'feffff', 'the bytes of it');
assertEqual(thrown(() => wide.writeIntBE(0x800000, 0, 3)).code, 'ERR_OUT_OF_RANGE', 'too much for three bytes');
assertEqual(Buffer.alloc(4).write('a\u20ac\u20ac'), 4, 'write stops at a whole character');
assertEqual(Buffer.alloc(3).write('a\u20ac'), 1, 'and leaves out half of one');
const over = Buffer.from('12345');
over.copy(over, 1, 0, 4);
assertEqual(over.toString(), '11234', 'copy onto itself');
assertEqual(Buffer.from('xabcx').compare(Buffer.from('abc'), 0, 3, 1, 4), 0, 'compare ranges');
assertEqual(Buffer.from('a').constructor, Buffer, 'constructor');
assertEqual(require('util').inspect(Buffer.from('hi')), '<Buffer 68 69>', 'as util.inspect prints it');
const bufferModule = require('buffer');
assert(bufferModule.isUtf8(Buffer.from('\u20ac')) && !bufferModule.isUtf8(Buffer.from([0xff])), 'isUtf8');
assertEqual(bufferModule.transcode(Buffer.from('\u20acx'), 'utf8', 'latin1').toString('latin1'), '?x', 'transcode');
assertEqual(bufferModule.Blob, globalThis.Blob, 'buffer.Blob');

// ── os ──
assertEqual(os.constants.errno.ENOENT, 2, 'os.constants.errno');
assertEqual(os.constants.priority.PRIORITY_HIGH, -14, 'os.constants.priority');
os.setPriority(os.constants.priority.PRIORITY_BELOW_NORMAL);
assertEqual(os.getPriority(), 10, 'setPriority and getPriority');
assert(thrown(() => os.setPriority(0, 40)) instanceof RangeError, 'a priority there is not');

// ── The calls that wait ──
const missing = cp.spawnSync('brokit-no-such-program', ['x']);
assertEqual(missing.error && missing.error.code, 'ENOENT', 'spawnSync of a program there is not');
assertEqual(missing.status, null, 'with no status');
assertEqual(thrown(() => cp.execFileSync('brokit-no-such-program')).code, 'ENOENT', 'execFileSync throws it');
const failed = thrown(() => cp.execSync(isWin ? 'echo bad 1>&2 & exit 3' : 'echo bad 1>&2; exit 3'));
assert(failed instanceof Error, 'execSync throws an Error');
assertEqual(failed.status, 3, 'with the status');
assert(failed.message.includes('bad'), 'and what was printed to stderr: ' + failed.message);
const sorted = cp.spawnSync('sort', [], { input: Buffer.from(isWin ? 'pear\r\napple\r\n' : 'pear\napple\n'), encoding: 'buffer' });
assert(Buffer.isBuffer(sorted.stdout), 'Buffers out');
assert(/^apple\r?\npear/.test(String(sorted.stdout)), 'bytes as input: ' + JSON.stringify([String(sorted.stdout), String(sorted.stderr), sorted.status]));
assertEqual(sorted.output[1], sorted.stdout, 'output');

const once = (emitter, type) => new Promise((resolve) => emitter.once(type, (...args) => resolve(args)));

(async () => {
    // A program that is not there.
    const none = cp.spawn('brokit-no-such-program', [], { stdio: 'pipe' });
    assertEqual(none.pid, undefined, 'it has no pid');
    const order = [];
    none.on('error', (e) => order.push(e.code + ' ' + e.syscall));
    none.on('close', () => order.push('close'));
    none.stdin.end('never read');
    await once(none, 'close');
    assertEqual(order.join(), 'ENOENT spawn brokit-no-such-program,close', "'error', then 'close'");
    const refused = await cp.execFile('brokit-no-such-program').catch((e) => e);
    assertEqual(refused.code, 'ENOENT', 'execFile rejects with it');

    // Events and streams.
    const [file, args] = sh('echo streamed');
    const child = cp.spawn(file, args, { stdio: 'pipe' });
    assert(child instanceof EventEmitter && child instanceof cp.ChildProcess, 'a ChildProcess is an EventEmitter');
    assert(child.stdout instanceof stream.Readable && child.stdin instanceof stream.Writable, 'its streams are streams');
    assertEqual(child.spawnargs.join(' '), [file].concat(args).join(' '), 'spawnargs');
    await once(child, 'spawn');
    let text = '';
    for await (const chunk of child.stdout) text += chunk;
    assertEqual(text.trim(), 'streamed', 'stdout in a for await');
    if (child.exitCode === null) await once(child, 'exit');
    assertEqual(child.signalCode, null, 'no signal');
    assertEqual(child.kill(), false, 'one that has ended cannot be killed');

    // More than a stream holds, to a reader that takes its time.
    const big = path.join(os.tmpdir(), 'brokit_node_system_' + process.pid + '.txt');
    fs.writeFileSync(big, 'x'.repeat(300000));
    const cat = isWin ? cp.spawn('cmd', ['/c', 'type', big], { stdio: 'pipe', highWaterMark: 16384 })
        : cp.spawn('cat', [big], { stdio: 'pipe', highWaterMark: 16384 });
    const closed = once(cat, 'close');
    let slow = 0;
    await promisify(stream.pipeline)(cat.stdout, new stream.Writable({
        highWaterMark: 1000,
        write(chunk, encoding, cb) { slow += chunk.length; setTimeout(cb, 1); }
    }));
    assertEqual(slow, 300000, 'a slow reader gets it all');
    await closed;
    fs.unlinkSync(big);

    // Nobody reads: the child ends all the same.
    const loud = cp.spawn(...sh('echo unheard'), { stdio: 'pipe' });
    assertEqual((await once(loud, 'close'))[0], 0, "'close' comes with nothing read");

    // One stream piped to another child's.
    const one = cp.spawn(...sh('echo b&& echo a'), { stdio: ['ignore', 'pipe', 'ignore'] });
    assert(one.stdin === null && one.stderr === null, "a stream that is 'ignore' is null");
    const two = cp.spawn('sort', [], { stdio: 'pipe', encoding: 'utf8' });
    let piped = '';
    two.stdout.on('data', (s) => { piped += s; });
    one.stdout.pipe(two.stdin);
    await once(two, 'close');
    assert(/^a\s+b\s*$/.test(piped), 'pipe() from child to child: ' + JSON.stringify(piped));

    // exec: the child, or a promise.
    const direct = await new Promise((resolve) => {
        const c = cp.exec('exit 5', (err) => resolve([c instanceof cp.ChildProcess, err.code, err.cmd]));
    });
    assertEqual(direct.join(), 'true,5,exit 5', 'exec with a callback answers the child');
    assertEqual((await promisify(cp.exec)('echo promised')).stdout.trim(), 'promised', 'promisify(exec)');
    assertEqual((await promisify(cp.execFile)(...sh('echo filed'))).stdout.trim(), 'filed', 'promisify(execFile)');

    // Ended from here.
    const long = isWin ? ['ping', ['-n', '30', '127.0.0.1']] : ['sleep', ['30']];
    const aborter = new AbortController();
    const doomed = cp.spawn(...long, { signal: aborter.signal });
    const why = once(doomed, 'error'), gone = once(doomed, 'exit');
    assertEqual(doomed.kill(0), true, 'kill(0) says it runs');
    aborter.abort();
    assertEqual((await why)[0].name, 'AbortError', 'an aborted child has an AbortError');
    assertEqual((await gone)[1], 'SIGTERM', "and 'exit' has the signal");
    assertEqual(thrown(() => doomed.kill('nonsense')).code, 'ERR_UNKNOWN_SIGNAL', 'a signal there is not');
    const late = await cp.execFile(long[0], long[1], { timeout: 100 }).catch((e) => e);
    assertEqual(late.code, 'ETIMEDOUT', 'execFile with a timeout');
    assert(late.killed, 'was killed');
    finished = true;
})().catch((e) => assert(false, 'the flow threw: ' + (e && e.stack || e))).then(() => alive.close());
