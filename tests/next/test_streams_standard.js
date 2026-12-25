// Test: byte streams and BYOB readers, tee, ReadableStream.from, pipeTo with a
// signal, and streams transferred by structuredClone (the Streams Standard).

function rejection(promise) {
    return promise.then(function () { return null; }, function (e) { return e; });
}

async function byob() {
    var stream = new ReadableStream({
        type: 'bytes',
        start: function (c) { c.enqueue(new Uint8Array([1, 2, 3])); c.close(); },
    });
    var reader = stream.getReader({ mode: 'byob' });
    var given = new Uint8Array(2);
    var first = await reader.read(given);
    assertEqual(given.byteLength, 0, "byob: the caller's buffer is detached");
    assertEqual(Array.from(first.value).join(), '1,2', 'byob: fills the view');
    var second = await reader.read(new Uint8Array(2));
    assertEqual(Array.from(second.value).join(), '3', 'byob: the rest');
    var last = await reader.read(new Uint8Array(2));
    assertEqual(last.done, true, 'byob: done');
    assertEqual(last.value.byteLength, 0, 'byob: done gives an empty view');
    assert(await rejection(reader.read(new Uint8Array(0))) instanceof TypeError, 'byob: an empty view is a TypeError');
}

async function byobRequest() {
    var stream = new ReadableStream({
        type: 'bytes',
        pull: function (c) {
            c.byobRequest.view[0] = 7;
            c.byobRequest.respond(1);
        },
    });
    var read = await stream.getReader({ mode: 'byob' }).read(new Uint8Array(4));
    assertEqual(Array.from(read.value).join(), '7', 'byobRequest: respond(1) gives one byte');
}

async function tee() {
    var branches = ReadableStream.from(['a', 'b']).tee();
    var seen = [[], []];
    for (var i = 0; i < 2; i++) for await (var chunk of branches[i]) seen[i].push(chunk);
    assertEqual(seen[0].join(), 'a,b', 'tee: the first branch');
    assertEqual(seen[1].join(), 'a,b', 'tee: the second branch');
}

async function iteration() {
    var cancelled = 0;
    var stream = new ReadableStream({
        start: function (c) { c.enqueue(1); c.enqueue(2); },
        cancel: function () { cancelled++; },
    });
    for await (var chunk of stream) {
        assertEqual(chunk, 1, 'iteration: the first chunk');
        break;
    }
    assertEqual(cancelled, 1, 'iteration: leaving the loop cancels');
    assertEqual(stream.locked, false, 'iteration: leaving the loop unlocks');
    var threw = null;
    try { ReadableStream.from(5); } catch (e) { threw = e; }
    assert(threw instanceof TypeError, 'from: a number is a TypeError');
}

async function pipe() {
    var written = [], closed = 0;
    await ReadableStream.from([1, 2, 3]).pipeTo(new WritableStream({
        write: function (chunk) { written.push(chunk); },
        close: function () { closed++; },
    }));
    assertEqual(written.join(), '1,2,3', 'pipeTo: every chunk, in order');
    assertEqual(closed, 1, 'pipeTo: closes the destination');

    var controller = new AbortController(), reasons = [], why = new Error('enough');
    var going = new ReadableStream({ cancel: function (r) { reasons.push(r); } }).pipeTo(new WritableStream({
        abort: function (r) { reasons.push(r); },
    }), { signal: controller.signal });
    controller.abort(why);
    assertEqual(await rejection(going), why, "pipeTo: rejects with the signal's reason");
    assert(reasons.length === 2 && reasons[0] === why && reasons[1] === why, 'pipeTo: both ends hear the reason');
}

async function transfer() {
    var source = ReadableStream.from([{ n: 1 }]);
    var moved = structuredClone(source, { transfer: [source] });
    assert(moved instanceof ReadableStream && moved !== source, 'transfer: another ReadableStream');
    assertEqual(source.locked, true, 'transfer: the original is locked');
    assertEqual((await moved.getReader().read()).value.n, 1, 'transfer: its chunks arrive');
    var threw = null;
    try { structuredClone(new ReadableStream()); } catch (e) { threw = e; }
    assertEqual(threw && threw.name, 'DataCloneError', 'transfer: a stream not in the list is not cloned');
}

var finished = 0;
var parts = [byob, byobRequest, tee, iteration, pipe, transfer];
parts.forEach(function (part) {
    part().then(function () { finished++; }, function (e) { assert(false, part.name + ': ' + (e && e.stack || e)); });
});
// A part that never settles is a failure too.
setTimeout(function () { assertEqual(finished, parts.length, 'every part finished'); }, 500);
