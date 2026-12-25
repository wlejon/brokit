// node:stream: Readable, Writable, Transform, pipeline, finished, the promise
// forms, async iteration, back pressure and the web interop.

const stream = require('stream');
const { Readable, Writable, Transform, PassThrough, Duplex } = stream;
const { pipeline } = require('node:stream/promises');
const consumers = require('stream/consumers');

assertEqual(require('node:stream'), stream, 'node:stream is stream');
assert(new PassThrough() instanceof Readable, 'a PassThrough is a Readable');
assert(new PassThrough() instanceof Writable, 'a PassThrough is a Writable');
assert(!(new Readable() instanceof Writable), 'a Readable is not a Writable');

let finished = false;
// (The runner waits for sockets, not for timers.)
const alive = require('net').createServer().listen(0, '127.0.0.1');
globalThis.__test_onDone = () => assert(finished, 'every part of the test ran');

function collect() {
    const got = [];
    const sink = new Writable({ write(chunk, enc, cb) { got.push(chunk.toString()); cb(); } });
    sink.got = got;
    return sink;
}

async function main() {
    // Order of events, and end() with a callback.
    const order = [];
    const w = new Writable({ write(c, e, cb) { order.push('write ' + c); setTimeout(cb, 1); }, final(cb) { order.push('final'); cb(); } });
    w.on('finish', () => order.push('finish')).on('close', () => order.push('close'));
    w.write('a');
    w.end('b', () => order.push('ended'));
    await new Promise((r) => w.on('close', r));
    assertEqual(order.join(), 'write a,write b,final,ended,finish,close', 'a Writable ends in order');

    // write() says when to stop, 'drain' when to go on.
    const slow = new Writable({ highWaterMark: 3, write(c, e, cb) { setTimeout(cb, 1); } });
    assertEqual(slow.write('ab'), true, 'room for more');
    assertEqual(slow.write('cd'), false, 'no more room');
    await new Promise((r) => slow.once('drain', r));
    assertEqual(slow.writableLength, 0, 'drained');

    // A transform between a source and a sink.
    const upper = new Transform({ transform(c, e, cb) { cb(null, c.toString().toUpperCase()); }, flush(cb) { cb(null, '!'); } });
    const sink = collect();
    await pipeline(Readable.from(['one ', 'two']), upper, sink);
    assertEqual(sink.got.join(''), 'ONE TWO!', 'pipeline through a Transform');

    // Generators as stages, and a failure that ends all of it.
    const doubled = collect();
    await pipeline(['x', 'y'], async function* (source) { for await (const c of source) yield c + c; }, doubled);
    assertEqual(doubled.got.join(''), 'xxyy', 'a generator as a stage');
    const source = Readable.from(['x', 'y']);
    let failed;
    try {
        await pipeline(source, new Transform({ transform(c, e, cb) { cb(new Error('no')); } }), collect());
    } catch (e) { failed = e; }
    assertEqual(failed && failed.message, 'no', 'the failure comes out of the pipeline');
    assertEqual(source.destroyed, true, 'and its source is destroyed');

    // for await, read(n), unshift, setEncoding across a split character.
    const euro = Buffer.from('a\u20acb');
    const split = new Readable({ read() {} });
    split.setEncoding('utf8');
    split.push(euro.subarray(0, 2));
    split.push(euro.subarray(2));
    split.push(null);
    let text = '';
    for await (const c of split) text += c;
    assertEqual(text, 'a\u20acb', 'a character split between two chunks');

    const manual = new Readable({ read() {} });
    manual.push('abcdef');
    manual.push(null);
    await new Promise((r) => manual.once('readable', r));
    assertEqual(manual.read(2).toString(), 'ab', 'read(2)');
    manual.unshift('Z');
    assertEqual(manual.read(2).toString(), 'Zc', 'unshift puts back');
    manual.destroy();

    // finished() tells of a stream destroyed before its end.
    const early = new Readable({ read() {} });
    const code = await new Promise((r) => { stream.finished(early, (e) => r(e && e.code)); early.destroy(); });
    assertEqual(code, 'ERR_STREAM_PREMATURE_CLOSE', 'finished() on a premature close');

    // Errors with Node's codes.
    const over = collect();
    const wrote = new Promise((r) => over.on('error', (e) => r(e.code)));
    over.end();
    over.write('late');
    assertEqual(await wrote, 'ERR_STREAM_WRITE_AFTER_END', 'write after end');

    // Operators, consumers, object mode.
    const sum = await Readable.from([1, 2, 3, 4]).filter((n) => n % 2 === 0).map((n) => n * 10).reduce((a, b) => a + b, 0);
    assertEqual(sum, 60, 'filter, map and reduce');
    assertEqual(await consumers.json(Readable.from(['{"a":', '1}'])), { a: 1 }, 'consumers.json');

    // The web's streams, both ways.
    const web = Readable.toWeb(Readable.from([Buffer.from('to web')]));
    assert(web instanceof ReadableStream, 'toWeb gives a ReadableStream');
    assertEqual(await new Response(web).text(), 'to web', 'and it reads');
    assertEqual(await consumers.text(Readable.fromWeb(new Response('from web').body)), 'from web', 'fromWeb');

    // Subclasses the old way.
    function Old() { Duplex.call(this); }
    require('util').inherits(Old, Duplex);
    Old.prototype._write = function (c, e, cb) { this.push(c); cb(); };
    Old.prototype._read = function () {};
    Old.prototype._final = function (cb) { this.push(null); cb(); };
    const old = new Old();
    old.end('through');
    assertEqual(await consumers.text(old), 'through', 'a Duplex made with util.inherits');
    finished = true;
}
main().catch((e) => assert(false, 'threw ' + (e && e.stack || e))).then(() => alive.close());
