// Test: every native method refuses a handle of another class as its
// receiver or handle argument. The binding unwraps with the class brand
// (src/api/host_class.cpp), never by reinterpreting whatever payload a
// handle carries, so a Blob, File, FileReader, CryptoKey or codec in the
// wrong slot throws a TypeError (or is treated as "not one") instead of
// being read as the wrong struct.

function expectTypeError(fn, what) {
    var err = null;
    try { fn(); } catch (e) { err = e; }
    assert(err !== null, what + ': did not throw');
    assert(err instanceof TypeError, what + ': threw ' + err + ', not a TypeError');
}

var blob = new Blob(['wrong receiver'], { type: 'text/plain' });
var file = new File(['file bytes'], 'a.txt', { type: 'text/plain' });
var reader = new FileReader();
var codec = globalThis.__brokit_compression.create('compress', 'gzip');

// ---- Blob methods on other handles ----
var notBlobs = [reader, codec];
['slice', 'stream', 'textStream'].forEach(function (name) {
    notBlobs.forEach(function (r) {
        expectTypeError(function () { Blob.prototype[name].call(r); }, 'Blob.' + name + ' on a foreign handle');
    });
});
// A method that answers with a promise answers with a rejected one.
['arrayBuffer', 'text', 'bytes'].forEach(function (name) {
    notBlobs.forEach(function (r) {
        Blob.prototype[name].call(r).then(function () {
            assert(false, 'Blob.' + name + ' read a foreign handle');
        }, function (e) {
            assert(e instanceof TypeError, 'Blob.' + name + ' on a foreign handle rejected with ' + e);
        });
    });
});
// A File is still a Blob.
assertEqual(Blob.prototype.slice.call(file, 0, 4).size, 4, 'Blob.slice on a File');
var sizeGet = Object.getOwnPropertyDescriptor(Blob.prototype, 'size').get;
assertEqual(sizeGet.call(file), 10, 'Blob size getter on a File');
expectTypeError(function () { sizeGet.call(codec); }, 'Blob size getter on a codec');
var nameGet = Object.getOwnPropertyDescriptor(File.prototype, 'name').get;
expectTypeError(function () { nameGet.call(blob); }, 'File name getter on a Blob');
expectTypeError(function () { nameGet.call(codec); }, 'File name getter on a codec');

// ---- FileReader methods on other handles ----
var readerMethods = ['readAsArrayBuffer', 'readAsText', 'readAsBinaryString', 'readAsDataURL', 'abort'];
var notReaders = [blob, file, codec];
for (var i = 0; i < readerMethods.length; i++) {
    var m = FileReader.prototype[readerMethods[i]];
    for (var j = 0; j < notReaders.length; j++) {
        (function (m, r, name) {
            expectTypeError(function () { m.call(r, blob); }, 'FileReader.' + name + ' on a foreign handle');
        })(m, notReaders[j], readerMethods[i]);
    }
}
var rsGet = Object.getOwnPropertyDescriptor(FileReader.prototype, 'readyState').get;
expectTypeError(function () { rsGet.call(codec); }, 'readyState getter on a codec');
var resultGet = Object.getOwnPropertyDescriptor(FileReader.prototype, 'result').get;
expectTypeError(function () { resultGet.call(blob); }, 'result getter on a Blob');

// A FileReader given a non-Blob refuses it rather than reading the payload.
var badRead = new FileReader();
expectTypeError(function () { badRead.readAsText(codec); }, 'readAsText of a codec');
assertEqual(badRead.readyState, 0, 'and no read was started');

// ---- the compression codec on other handles ----
var codecProto = Object.getPrototypeOf(codec);
expectTypeError(function () { codecProto.push.call(blob, new Uint8Array(4)); }, 'codec.push on a Blob');
expectTypeError(function () { codecProto.finish.call(reader); }, 'codec.finish on a FileReader');

// ---- crypto.subtle with a non-key where a key is expected ----
async function testSubtle() {
    var data = new TextEncoder().encode('x');
    var candidates = [blob, file, reader, codec];
    for (var i = 0; i < candidates.length; i++) {
        var k = candidates[i];
        var ops = [
            function () { return crypto.subtle.exportKey('raw', k); },
            function () { return crypto.subtle.sign('HMAC', k, data); },
            function () { return crypto.subtle.encrypt({ name: 'AES-GCM', iv: new Uint8Array(12) }, k, data); },
        ];
        for (var j = 0; j < ops.length; j++) {
            var err = null;
            try { await ops[j](); } catch (e) { err = e; }
            assert(err !== null, 'subtle op ' + j + ' accepted a foreign handle as a key');
        }
    }
}

testSubtle().catch(function (e) {
    assert(false, 'test_wrong_receiver failed: ' + (e && e.stack || e));
});
