// Test: Node-compat smoke — the exact idioms the `pi` agent harness (and its
// deps) rely on, exercised together in one file. Guards the whole Node-compat
// surface (Buffer, events, util, url, process, registry-driven require) as a
// unit so a regression in any single module is caught here too.

// --- registry-driven require(): node: prefix + built-in aliases ------------
assert(typeof require === 'function', 'require is a function');
assertEqual(require('node:fs'), require('fs'), 'require(node:fs) === require(fs)');
assertEqual(require('node:path'), require('path'), 'require(node:path) === require(path)');
assertEqual(require('node:events'), require('events'), 'require(node:events) === require(events)');
assertEqual(require('node:util'), require('util'), 'require(node:util) === require(util)');
assertEqual(require('node:url'), require('url'), 'require(node:url) === require(url)');
assertEqual(require('node:buffer').Buffer, require('buffer').Buffer, 'require(node:buffer) === require(buffer)');

// --- Buffer: global + module, base64 round-trip (multibyte) ----------------
assert(typeof Buffer === 'function', 'Buffer is a global');
assertEqual(require('buffer').Buffer, Buffer, "require('buffer').Buffer === global Buffer");
var b64 = Buffer.from('héllo').toString('base64');
assertEqual(Buffer.from(b64, 'base64').toString('utf8'), 'héllo', 'Buffer base64 round-trip (multibyte)');
assert(Buffer.from('x') instanceof Uint8Array, 'Buffer instanceof Uint8Array');

// A Buffer is a real Uint8Array: numbers of every kind, offsets heeded, values that do not fit refused.
var nb = Buffer.alloc(16);
assert(nb instanceof Buffer && nb instanceof Uint8Array && ArrayBuffer.isView(nb), 'a Buffer is a Uint8Array');
assert(!(new Uint8Array(1) instanceof Buffer) && !Buffer.isBuffer(new Uint8Array(1)), 'a Uint8Array is no Buffer');
assert(!([] instanceof Uint8Array) && !(new Int8Array(1) instanceof Uint8Array), 'instanceof Uint8Array is its own');
assertEqual(nb.writeInt16LE(-2, 0), 2, 'writeInt16LE returns the next offset');
assertEqual([nb[0], nb[1], nb.readInt16LE(0), nb.readUInt16LE(0), nb.readUint16BE(0)].join(), '254,255,-2,65534,65279', 'signed and unsigned 16');
nb.writeInt32BE(-5, 4); assertEqual(nb.readInt32BE(4) + ',' + nb.readUInt32BE(4), '-5,4294967291', 'signed and unsigned 32');
nb.writeDoubleLE(Math.PI, 8); assertEqual(nb.readDoubleLE(8), Math.PI, 'a double');
nb.writeFloatBE(0.5, 0); assertEqual(nb.readFloatBE(0), 0.5, 'a float');
nb.writeBigInt64LE(BigInt(-7), 0); assertEqual(String(nb.readBigInt64LE(0)), '-7', 'a big one');
[[function () { nb.writeInt16LE(40000, 0); }, 'too large'], [function () { nb.writeUInt8(-1, 0); }, 'below 0'], [function () { nb.readInt32LE(13); }, 'past the end']].forEach(function (c) {
    var code = ''; try { c[0](); } catch (e) { code = e.code; } assertEqual(code, 'ERR_OUT_OF_RANGE', 'refused: ' + c[1]);
});
assertEqual(Buffer.alloc(6).fill('ab', 1, 4).toString('hex'), '006162610000', 'fill heeds its ends');
assertEqual(Buffer.from('abcabc').indexOf('bc', 2) + ',' + Buffer.from('abcabc').indexOf(97, -3), '4,3', 'indexOf heeds where to begin');
var part = Buffer.from('hello').subarray(1, 3); part[0] = 69;
assert(part instanceof Buffer && part.toString() === 'El' && Buffer.concat([part, part]).toString() === 'ElEl', 'a part is a Buffer over the same bytes');
assertEqual(Array.from(Buffer.from([1, 2, 3]).map(function (x) { return x * 2; })).join(), '2,4,6', 'map');

// --- events: EventEmitter global + module, on/emit -------------------------
var EE = require('events').EventEmitter;
assert(typeof EE === 'function', "require('events').EventEmitter is a ctor");
assertEqual(require('events'), EE, "require('events') === EventEmitter (Node shape)");
var ee = new EE();
var got = null;
ee.on('ping', function (x) { got = x; });
assertEqual(ee.emit('ping', 42), true, 'emit returns true with a listener');
assertEqual(got, 42, 'listener received the emitted arg');

// --- util: promisify / format ----------------------------------------------
var util = require('util');
assert(typeof util.promisify === 'function', 'util.promisify is a function');
assert(util.promisify(function (v, cb) { cb(null, v); })(1) instanceof Promise, 'promisify returns a Promise');
assertEqual(util.format('%s-%d', 'a', 3), 'a-3', 'util.format specifiers');

// --- url: fileURLToPath <-> pathToFileURL round-trip ------------------------
// Platform-dependent (as in Node): use an input that is absolute on the host OS
// so the round-trip is identity (drive path on Windows, /-rooted on POSIX).
var url = require('url');
var urlAbsPath = (typeof process !== 'undefined' && process.platform === 'win32') ? 'D:/x/y.js' : '/x/y.js';
var rt = url.fileURLToPath(url.pathToFileURL(urlAbsPath)).replace(/\\/g, '/');
assertEqual(rt, urlAbsPath, 'url fileURLToPath(pathToFileURL()) round-trips');
assertEqual(url.URL, URL, "require('url').URL === global URL");

// --- process: shims agents/deps probe --------------------------------------
assert(Array.isArray(process.argv), 'process.argv is an array');
assert(/^\d+\.\d+\.\d+$/.test(process.versions.node), 'process.versions.node is semver');
assert(typeof process.nextTick === 'function', 'process.nextTick is a function');
assertEqual(process.stdout.write('smoke\n'), true, 'process.stdout.write returns true');
process.nextTick(function () {}); // must not throw
