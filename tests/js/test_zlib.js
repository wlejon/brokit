// Test: require('zlib') and the codecs under it (src/compress): gzip, zlib, raw
// DEFLATE, Brotli, Zstandard, xz, bzip2 and lz4.

const zlib = require('zlib');
assertEqual(require('node:zlib'), zlib, 'require(node:zlib) is the same module');

const GC_STRESS = !!(process.env.BRONZE_GC_STRESS && process.env.BRONZE_GC_STRESS !== '0');
const c = zlib.constants;

function same(a, b) {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
    return true;
}
function hex(s) { return Buffer.from(s.replace(/ /g, ''), 'hex'); }
function thrown(fn) { try { fn(); } catch (e) { return e; } return null; }

let state = 1;
function random() {
    state ^= state << 13; state ^= state >>> 17; state ^= state << 5;
    return state >>> 0;
}

// ---- known streams ----------------------------------------------------------------

const known = [
    ['brotliDecompressSync', '3b', ''],
    ['brotliDecompressSync', '06', ''],
    ['brotliDecompressSync', '0b 05 80 68 65 6c 6c 6f 20 77 6f 72 6c 64 03', 'hello world'],
    // (zstd's own output for nothing: a checksum, which is XXH64 of nothing.)
    ['zstdDecompressSync', '28 b5 2f fd 24 00 01 00 00 99 e9 d8 51', ''],
    ['zstdDecompressSync', '28 b5 2f fd 20 05 29 00 00 68 65 6c 6c 6f', 'hello'],
    ['zstdDecompressSync', '28 b5 2f fd 20 64 23 03 00 61', 'a'.repeat(100)],
    // A frame to skip, then one after another.
    ['zstdDecompressSync', '50 2a 4d 18 03 00 00 00 01 02 03 28 b5 2f fd 20 01 09 00 00 78 28 b5 2f fd 20 01 09 00 00 79', 'xy'],
    ['inflateRawSync', '4b 4c 4a 06 00', 'abc'],
    // What xz, bzip2 and lz4 make of an empty file.
    ['xzDecompressSync', 'fd 37 7a 58 5a 00 00 04 e6 d6 b4 46 00 00 00 00 1c df 44 21 1f b6 f3 7d 01 00 00 00 00 04 59 5a', ''],
    ['bzip2DecompressSync', '42 5a 68 39 17 72 45 38 50 90 00 00 00 00', ''],
    ['lz4DecompressSync', '04 22 4d 18 64 40 a7 00 00 00 00 05 5d cc 02', ''],
];
for (const [fn, bytes, text] of known) assertEqual(zlib[fn](hex(bytes)).toString(), text, fn + ' of ' + bytes);
assertEqual(zlib.brotliCompressSync('').toString('hex').length > 0, true, 'Brotli of nothing is something');
assertEqual(zlib.crc32('hello world'), 0x0d4a1185, 'crc32');
assertEqual(zlib.crc32('world', zlib.crc32('hello ')), 0x0d4a1185, 'crc32 goes on from another');

// ---- round trips --------------------------------------------------------------------

const words = ('the quick brown fox jumps over a lazy dog while information about the government of each ' +
    'country is available from the department and <div class="content"> function return {"name": 12.5}').split(' ');
const kinds = {
    zeros: (n) => new Uint8Array(n),
    noise: (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = random(); return b; },
    text: (n) => {
        let s = '';
        while (s.length < n) s += words[random() % words.length] + (random() % 9 ? ' ' : '.\n');
        return new Uint8Array(Buffer.from(s.slice(0, n)));
    },
    few: (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = 65 + (random() % 3) * (random() % 2); return b; },
    records: (n) => {
        const b = new Uint8Array(n);
        for (let i = 0; i < n; i++) b[i] = i % 12 < 4 ? (i / 12) >> (8 * (i % 12)) : i % 12 < 8 ? i % 12 : random() % 16;
        return b;
    },
    waves: (n) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = 128 + 100 * Math.sin(i / 9) + random() % 4; return b; },
    changing: (n) => {
        const b = new Uint8Array(n);
        for (let i = 0; i < n; i++) b[i] = (i >> 13) & 1 ? random() : 97 + random() % 6;
        return b;
    },
};
const sizes = GC_STRESS ? [0, 1, 5, 300] : [0, 1, 2, 3, 4, 5, 17, 63, 64, 65, 255, 256, 257, 1023, 1024, 4097, 70000];

const codecs = [];
for (let q = 0; q <= 11; q++) codecs.push(['brotli ' + q, 'brotli', { params: { [c.BROTLI_PARAM_QUALITY]: q } }]);
for (const w of [10, 16, 17, 18, 24]) {
    codecs.push(['brotli window ' + w, 'brotli', { params: { [c.BROTLI_PARAM_QUALITY]: 5, [c.BROTLI_PARAM_LGWIN]: w } }]);
}
codecs.push(['brotli font', 'brotli', { params: { [c.BROTLI_PARAM_MODE]: c.BROTLI_MODE_FONT, [c.BROTLI_PARAM_QUALITY]: 10 } }]);
for (const l of [-5, 1, 2, 3, 6, 9, 13, 19, 22]) {
    codecs.push(['zstd ' + l, 'zstd', { params: { [c.ZSTD_c_compressionLevel]: l, [c.ZSTD_c_checksumFlag]: 1 } }]);
}
codecs.push(['zstd window 10', 'zstd', { params: { [c.ZSTD_c_windowLog]: 10 } }]);
for (let l = 0; l <= 10; l++) codecs.push(['gzip ' + l, 'gzip', { level: l }], ['zlib ' + l, 'deflate', { level: l }]);
for (const windowBits of [8, 9, 12]) codecs.push(['zlib window ' + windowBits, 'deflate', { windowBits }]);
for (const memLevel of [1, 5, 9]) codecs.push(['zlib memLevel ' + memLevel, 'deflate', { memLevel }]);
for (const strategy of [c.Z_FILTERED, c.Z_HUFFMAN_ONLY, c.Z_RLE, c.Z_FIXED]) {
    for (const level of [1, 6, 10]) codecs.push(['zlib strategy ' + strategy + ' at ' + level, 'deflate', { strategy, level }]);
}
for (const level of [0, 1, 3, 6, 9]) codecs.push(['xz ' + level, 'xz', { level }]);
for (const level of [1, 9]) codecs.push(['bzip2 ' + level, 'bzip2', { level }]);
for (const level of [1, 4, 9, 12]) codecs.push(['lz4 ' + level, 'lz4', { level }]);

const back = {
    brotli: 'brotliDecompressSync', zstd: 'zstdDecompressSync', gzip: 'gunzipSync', deflate: 'inflateSync',
    xz: 'xzDecompressSync', bzip2: 'bzip2DecompressSync', lz4: 'lz4DecompressSync'
};
const forth = {
    brotli: 'brotliCompressSync', zstd: 'zstdCompressSync', gzip: 'gzipSync', deflate: 'deflateSync',
    xz: 'xzCompressSync', bzip2: 'bzip2CompressSync', lz4: 'lz4CompressSync'
};
// How much larger than `n` bytes they may get: bzip2 always has its tables, and the fixed codes know no way out.
function growth(format, options, n) {
    if (format === 'bzip2') return n / 50 + 600;
    if (options.strategy === c.Z_FIXED) return n / 8 + 64;
    // Zstandard's blocks are no larger than the window, and each has a header of three bytes.
    if (options.params && options.params[c.ZSTD_c_windowLog] === 10) return 3 * n / 1024 + 64;
    return format === 'xz' ? 80 : 64;
}

const inputs = [];
for (const kind in kinds) for (const n of sizes) inputs.push([kind, n, kinds[kind](n)]);
const slow = /^(brotli (10|11|font)|zstd (19|22)|(gzip|zlib) 10|zlib strategy . at 10|xz (6|9))$/;

for (const [name, format, options] of codecs) {
    let wrong = '';
    for (const [kind, n, data] of inputs) {
        if (n > 5000 && slow.test(name) && kind !== 'text' && kind !== 'changing') continue;
        const packed = zlib[forth[format]](data, options);
        const e = thrown(() => { if (!same(zlib[back[format]](packed), data)) throw new Error('not the same'); });
        if (e && !wrong) wrong = kind + ' of ' + n + ': ' + e.message;
        if (packed.length > n + growth(format, options, n) && !wrong) wrong = kind + ' of ' + n + ' grew to ' + packed.length;
    }
    assertEqual(wrong, '', name + ' round trips');
}

if (!GC_STRESS) {
    // Past every window and block.
    const long = kinds.text(1500000);
    long.copyWithin(1200000, 0, 200000);
    for (const [fn, un, options] of [
        ['brotliCompressSync', 'brotliDecompressSync', { params: { [c.BROTLI_PARAM_QUALITY]: 2, [c.BROTLI_PARAM_LGWIN]: 16 } }],
        ['brotliCompressSync', 'brotliDecompressSync', { params: { [c.BROTLI_PARAM_QUALITY]: 6 } }],
        ['zstdCompressSync', 'zstdDecompressSync', { params: { [c.ZSTD_c_windowLog]: 15 } }],
        ['zstdCompressSync', 'zstdDecompressSync', { params: { [c.ZSTD_c_compressionLevel]: 9 } }],
        ['deflateSync', 'inflateSync', { level: 9 }],
        ['deflateSync', 'inflateSync', { windowBits: 10 }],
        ['xzCompressSync', 'xzDecompressSync', { level: 3 }],
        ['bzip2CompressSync', 'bzip2DecompressSync', {}],
        ['lz4CompressSync', 'lz4DecompressSync', { level: 9 }],
    ]) {
        const packed = zlib[fn](long, options);
        assert(packed.length < long.length / 2, fn + ' makes a long text smaller: ' + packed.length);
        assert(same(zlib[un](packed), long), fn + ' of a long text round trips');
    }
    // Trying harder is worth something.
    const page = kinds.text(100000);
    const at = (q) => zlib.brotliCompressSync(page, { params: { [c.BROTLI_PARAM_QUALITY]: q } }).length;
    const low = at(1), middle = at(6), high = at(11);
    assert(high < middle && middle < low, 'Brotli at 1, 6 and 11: ' + low + ', ' + middle + ', ' + high);
    assert(at(9) < zlib.gzipSync(page, { level: 9 }).length, 'and it is smaller than gzip');
    const [one, six, nine, ten] = [1, 6, 9, 10].map((level) => zlib.deflateSync(page, { level }).length);
    assert(ten < nine && nine <= six && six < one, 'DEFLATE at 1, 6, 9 and 10: ' + [one, six, nine, ten].join(', '));
    assert(zlib.xzCompressSync(page).length < nine, 'xz is smaller than zlib');
}

// ---- what DEFLATE's options do --------------------------------------------------------

{
    const text = kinds.text(GC_STRESS ? 600 : 20000), zeros = kinds.zeros(2000);
    assertEqual(zlib.deflateSync(text, { windowBits: 9 })[0], 0x18, 'windowBits is in the header of zlib data');
    assertEqual(zlib.deflateSync(text)[0], 0x78, 'and is 15 when it is not given');
    assertEqual((zlib.deflateRawSync('abcabc', { strategy: c.Z_FIXED })[0] >> 1) & 3, 1, 'Z_FIXED uses the fixed codes');
    assert(zlib.deflateSync(zeros, { strategy: c.Z_HUFFMAN_ONLY }).length > 200, 'Z_HUFFMAN_ONLY makes no copies');
    assert(zlib.deflateSync(zeros, { strategy: c.Z_RLE }).length < 60, 'Z_RLE makes those of one byte');
    if (!GC_STRESS) {
        const far = zlib.deflateRawSync(text, { level: 9 });
        assert(thrown(() => zlib.inflateRawSync(far, { windowBits: 9 })) !== null, 'a window smaller than the data needs');
        const near = zlib.deflateRawSync(text, { level: 9, windowBits: 9 });
        assert(same(zlib.inflateRawSync(near, { windowBits: 9 }), text), 'and one that is enough');
    }
    assert(same(zlib.inflateSync(zlib.deflateSync(text), { windowBits: 0 }), text), 'windowBits 0 is what the data says');

    const dictionary = kinds.text(1000), data = Buffer.concat([dictionary.subarray(200, 800), Buffer.from('and more')]);
    for (const level of [1, 6, 9, 10]) {
        const packed = zlib.deflateSync(data, { dictionary, level });
        assert(packed.length < 60, 'zlib with a dictionary at ' + level + ': ' + packed.length);
        assert(same(zlib.inflateSync(packed, { dictionary }), data), 'and back');
    }
    const packed = zlib.deflateSync(data, { dictionary });
    const without = thrown(() => zlib.inflateSync(packed)), other = thrown(() => zlib.inflateSync(packed, { dictionary: Buffer.from('other') }));
    assertEqual([without.message, without.code, without.errno].join(), 'Missing dictionary,Z_NEED_DICT,2', 'without it, as Node says');
    assertEqual([other.message, other.code, other.errno].join(), 'Bad dictionary,Z_DATA_ERROR,-3', 'and with another');
    const raw = zlib.deflateRawSync(data, { dictionary });
    assert(same(zlib.inflateRawSync(raw, { dictionary }), data), 'raw DEFLATE with a dictionary');
}

// ---- in pieces ------------------------------------------------------------------------

const piece = kinds.text(GC_STRESS ? 400 : 20000);
for (const format in forth) {
    const packed = zlib[forth[format]](piece);
    const codec = __brokit_zlib.create(format, false);
    const parts = [];
    for (let i = 0; i < packed.length; i++) parts.push(Buffer.from(codec.run(packed.subarray(i, i + 1), 0, 1e9)));
    codec.run(new Uint8Array(0), 2, 1e9);
    assert(same(Buffer.concat(parts), piece), format + ' decodes a byte at a time');
}

// ---- damaged and cut ---------------------------------------------------------------------

for (const format in forth) {
    const packed = zlib[forth[format]](kinds.text(3000), { params: { [c.ZSTD_c_checksumFlag]: 1 } });
    const tries = GC_STRESS ? 20 : 150;
    let cut = 0, wrongKind = '';
    for (let i = 0; i < tries; i++) {
        const n = Math.floor(packed.length * i / tries);
        const e = thrown(() => zlib[back[format]](packed.subarray(0, n)));
        if (e instanceof Error && typeof e.code === 'string') cut++;
        const damaged = new Uint8Array(packed);
        for (let k = 0; k <= i % 3; k++) damaged[random() % damaged.length] ^= 1 + random() % 255;
        const d = thrown(() => zlib[back[format]](damaged, { maxOutputLength: 1 << 20 }));
        if (d && !d.code) wrongKind = String(d);
    }
    assertEqual(cut, tries, format + ': data cut anywhere is refused');
    assertEqual(wrongKind, '', format + ': damaged data is an error with a code');
    for (let i = 0; i < tries; i++) {
        thrown(() => zlib[back[format]](kinds.noise(random() % 200), { maxOutputLength: 1 << 20 }));
    }
}
assertEqual(thrown(() => zlib.gunzipSync(zlib.gzipSync('hello').subarray(0, 12))).code, 'Z_BUF_ERROR', 'cut short: Z_BUF_ERROR');
assertEqual(thrown(() => zlib.gunzipSync(zlib.gzipSync('hello').subarray(0, 12))).message, 'unexpected end of file', 'as Node says it');
assertEqual(thrown(() => zlib.zstdDecompressSync('nonsense')).code, 'Z_DATA_ERROR', 'no Zstandard data');
assertEqual(thrown(() => zlib.brotliDecompressSync(zlib.brotliCompressSync(new Uint8Array(1 << 20)), { maxOutputLength: 1000 })).code,
    'ERR_BUFFER_TOO_LARGE', 'more than maxOutputLength');
assert(thrown(() => zlib.gzipSync('x', { level: 12 })) instanceof RangeError, 'a level that is none');
assert(thrown(() => zlib.gzipSync(12)) instanceof TypeError, 'a number is not data');
// A window over the limit: 2^41 bytes and a frame of nothing.
assert(/window/.test(thrown(() => zlib.zstdDecompressSync(hex('28 b5 2f fd 00 f8 01 00 00'))).message), 'a window that is too large');

// ---- dictionaries --------------------------------------------------------------------------

{
    const dictionary = kinds.text(4000), data = Buffer.concat([dictionary.subarray(1000, 2500), Buffer.from('and more')]);
    const packed = zlib.zstdCompressSync(data, { dictionary });
    assert(packed.length < 60, 'a dictionary saves what is in it: ' + packed.length);
    assert(same(zlib.zstdDecompressSync(packed, { dictionary }), data), 'and gives it back');
    assert(thrown(() => { if (same(zlib.zstdDecompressSync(packed), data)) return; throw new Error('no'); }) !== null, 'not without it');
}
{
    const record = () => JSON.stringify({
        id: random() % 100000, name: 'user' + random() % 1000, email: 'user' + random() % 1000 + '@example.com',
        active: random() % 2 === 0, roles: ['reader', 'writer', 'admin'].slice(random() % 3), created: '2026-0' + (1 + random() % 9) + '-14T09:30:00Z'
    });
    const samples = Array.from({ length: GC_STRESS ? 40 : 400 }, record);
    const dictionary = zlib.zstdTrainDictionary(samples, { size: 4096 });
    assert(dictionary.length > 100 && dictionary.length <= 4096, 'a trained dictionary is as large as was asked for: ' + dictionary.length);
    assertEqual(dictionary.subarray(0, 4).toString('hex'), '37a430ec', 'and is one of Zstandard\'s');
    let plain = 0, trained = 0, wrong = '';
    for (const level of [1, 3, 9, 19]) {
        for (let k = 0; k < (GC_STRESS ? 2 : 50); k++) {
            const text = Buffer.from(record()), params = { [c.ZSTD_c_compressionLevel]: level };
            const packed = zlib.zstdCompressSync(text, { dictionary, params });
            plain += zlib.zstdCompressSync(text, { params }).length;
            trained += packed.length;
            const e = thrown(() => { if (!same(zlib.zstdDecompressSync(packed, { dictionary }), text)) throw new Error('not the same'); });
            if (e && !wrong) wrong = 'at ' + level + ': ' + e.message;
        }
    }
    assertEqual(wrong, '', 'what is compressed with a trained dictionary comes back');
    assert(trained < plain * 0.7, 'and is much smaller: ' + trained + ' against ' + plain);
    const packed = zlib.zstdCompressSync(samples[0], { dictionary });
    assert(thrown(() => zlib.zstdDecompressSync(packed)) !== null, 'without the dictionary it is an error');
    assertEqual(zlib.zstdTrainDictionary(samples, { size: 4096, id: 77 }).readUInt32LE(4), 77, 'its id can be given');
}

// ---- the other forms -------------------------------------------------------------------------

assertEqual(zlib.unzipSync(zlib.gzipSync('one')).toString(), 'one', 'unzip takes gzip');
assertEqual(zlib.unzipSync(zlib.deflateSync('two')).toString(), 'two', 'and zlib');
assertEqual(zlib.gunzipSync(Buffer.concat([zlib.gzipSync('one'), zlib.gzipSync('two')])).toString(), 'onetwo', 'gzip after gzip');
assertEqual(zlib.inflateSync(zlib.deflateSync('partial').subarray(0, 11), { finishFlush: c.Z_SYNC_FLUSH }).length > 0, true,
    'finishFlush takes data that is cut short');

const done = {};
zlib.brotliCompress('callback', (e, packed) => {
    assertEqual(e, null, 'brotliCompress calls back');
    zlib.brotliDecompress(packed, (e2, out) => {
        assertEqual(out.toString(), 'callback', 'brotliDecompress too');
        done.callback = true;
    });
});
zlib.gunzip('no', (e) => { assert(e instanceof Error && !!e.code, 'an error comes to the callback'); done.error = true; });

function collect(stream) {
    return new Promise((resolve, reject) => {
        const parts = [];
        stream.on('data', (p) => parts.push(p));
        stream.on('end', () => resolve(Buffer.concat(parts)));
        stream.on('error', reject);
    });
}

(async () => {
    const promised = await require('util').promisify(zlib.zstdCompress)('promise');
    assertEqual(zlib.zstdDecompressSync(promised).toString(), 'promise', 'promisified');

    for (const [make, unmake] of [['createGzip', 'createGunzip'], ['createDeflate', 'createInflate'],
        ['createDeflateRaw', 'createInflateRaw'], ['createBrotliCompress', 'createBrotliDecompress'],
        ['createZstdCompress', 'createZstdDecompress'], ['createXzCompress', 'createXzDecompress'],
        ['createBzip2Compress', 'createBzip2Decompress'], ['createLz4Compress', 'createLz4Decompress']]) {
        const pack = zlib[make](), unpack = zlib[unmake]();
        const all = collect(pack.pipe(unpack));
        pack.write('first ');
        pack.write(Buffer.from('second '));
        pack.end('third');
        assertEqual((await all).toString(), 'first second third', make + ' piped to ' + unmake);
    }

    // What a flush gives out can be read before there is more.
    for (const [make, unmake] of [['createBrotliCompress', 'createBrotliDecompress'], ['createZstdCompress', 'createZstdDecompress'],
        ['createGzip', 'createGunzip']]) {
        const pack = zlib[make](), unpack = zlib[unmake]();
        let got = '';
        pack.on('data', (p) => unpack.write(p));
        unpack.on('data', (p) => { got += p; });
        pack.write('early');
        await new Promise((r) => pack.flush(r));
        await new Promise((r) => setTimeout(r, 5));
        assertEqual(got, 'early', make + ': flush() gives out what was written');
        pack.destroy();
        unpack.destroy();
    }

    const pack = zlib.createZstdCompress();
    pack.end('iterated');
    const parts = [];
    for await (const p of pack) parts.push(p);
    assertEqual(zlib.zstdDecompressSync(Buffer.concat(parts)).toString(), 'iterated', 'for await');

    const broken = zlib.createBrotliDecompress();
    const failed = collect(broken).then(() => null, (e) => e);
    broken.end(new Uint8Array(50).fill(0x11));   // (a window size that does not exist)
    assert(await failed instanceof Error, 'a stream of damaged data emits an error');

    // CompressionStream has the two as well.
    for (const format of ['brotli', 'zstd']) {
        const through = async (stream, bytes) => {
            const writer = stream.writable.getWriter();
            const all = new Response(stream.readable).arrayBuffer();
            const written = (async () => { await writer.write(bytes); await writer.close(); })();
            const out = new Uint8Array(await all);
            await written;
            return out;
        };
        const packed = await through(new CompressionStream(format), piece);
        assert(packed.length < piece.length, format + ': CompressionStream compresses');
        assert(same(await through(new DecompressionStream(format), packed), piece), format + ': DecompressionStream');
    }
    done.streams = true;
})().then(() => {
    assert(done.streams && done.callback && done.error, 'everything asynchronous ran: ' + JSON.stringify(done));
}, (e) => assert(false, 'the asynchronous half failed: ' + e + (e && e.stack ? '\n' + e.stack : '')));
