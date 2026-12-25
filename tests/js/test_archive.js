// Test: require('archive'): writing tar, reading it plain and compressed,
// extracting it, and what an archive may not do.

const archive = require('archive');
const zlib = require('zlib');
const fs = require('fs');
const os = require('os');
const path = require('path');

const GC_STRESS = !!(process.env.BRONZE_GC_STRESS && process.env.BRONZE_GC_STRESS !== '0');
function thrown(fn) { try { fn(); } catch (e) { return e; } return null; }

const large = new Uint8Array(GC_STRESS ? 3000 : 300000);
for (let i = 0; i < large.length; i++) large[i] = (i * i) >> 5;
const longName = 'a/' + 'long'.repeat(40) + '/name.txt';
const entries = [
    { path: 'top/', mode: 0o755 },
    { path: 'top/hello.txt', data: 'hello', modified: new Date(1700000000000), user: 'me', uid: 1000 },
    { path: 'top/empty' },
    { path: 'top/large.bin', data: large },
    { path: longName, data: 'long' },
    { path: 'top/gr\u00fc\u00dfe.txt', data: 'greetings' },
];
const tar = archive.tar(entries);
assertEqual(tar.length % 512, 0, 'a tar file is made of blocks');
assertEqual(tar.subarray(257, 262).toString(), 'ustar', 'and says that it is one');

// ---- reading --------------------------------------------------------------------

function check(bytes, what) {
    const got = archive.open(bytes);
    const seen = [];
    let entry;
    while ((entry = got.next()) !== null) {
        seen.push(entry.path);
        const from = entries.find((e) => e.path === entry.path || e.path === entry.path + '/');
        if (!from) { assert(false, what + ' has ' + entry.path); continue; }
        if (entry.type === 'directory') continue;
        const want = Buffer.from(from.data || '');
        assertEqual(entry.size, want.length, what + ': the size of ' + entry.path);
        assert(entry.bytes().equals(want), what + ': the content of ' + entry.path);
        assertEqual(entry.read(), null, what + ': and no more');
    }
    assertEqual(seen.length, entries.length, what + ' has every entry');
}
check(tar, 'tar');
for (const [name, pack] of [['gzip', 'gzipSync'], ['zstd', 'zstdCompressSync'], ['xz', 'xzCompressSync'],
    ['bzip2', 'bzip2CompressSync'], ['lz4', 'lz4CompressSync']]) {
    check(zlib[pack](tar), 'tar in ' + name);
}

const second = archive.list(tar)[1];
assertEqual(second.type + ' ' + second.user + ' ' + second.uid + ' ' + second.modified.getTime(), 'file me 1000 1700000000000', 'who and when');
const names = [];
for (const entry of archive.open(tar)) names.push(entry.path);
assertEqual(names.length, entries.length, 'for ... of');
{
    const a = archive.open(tar), first = a.next();
    a.next();
    assert(thrown(() => first.read()) !== null, 'an entry cannot be read after the next');
}
assert(thrown(() => archive.list(tar.subarray(0, 512 * 3 + 2))) !== null, 'a tar file that is cut short');
assert(thrown(() => archive.list(Buffer.from('nothing of the kind, but long enough to be looked at'.repeat(20)))) !== null, 'no archive');
assert(thrown(() => archive.open(12)) instanceof TypeError, 'a number is no archive');
{
    const tries = GC_STRESS ? 10 : 300, packed = zlib.gzipSync(archive.tar(entries.slice(0, 3)));
    let odd = '';
    for (let i = 0; i < tries; i++) {
        const damaged = Buffer.from(i % 2 ? packed : archive.tar(entries.slice(0, 3)));
        damaged[(i * 7919) % damaged.length] ^= 1 + i % 255;
        const e = thrown(() => archive.list(damaged));
        if (e && !(e instanceof Error)) odd = String(e);
    }
    assertEqual(odd, '', 'damage is an error or is not noticed');
}

// ---- extracting -------------------------------------------------------------------

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'brokit-archive-'));
try {
    const file = path.join(root, 'some.tar.gz'), out = path.join(root, 'out');
    fs.writeFileSync(file, zlib.gzipSync(tar));
    const done = archive.extract(file, out);
    assertEqual(done.files, 5, 'five files are written');
    assertEqual(fs.readFileSync(path.join(out, 'top', 'hello.txt'), 'utf8'), 'hello', 'with their content');
    assert(Buffer.from(fs.readFileSync(path.join(out, 'top', 'large.bin'))).equals(Buffer.from(large)), 'also a large one');
    assertEqual(fs.readFileSync(path.join(out, longName), 'utf8'), 'long', 'and one with a long name');
    const at = fs.statSync(path.join(out, 'top', 'hello.txt')).mtimeMs;
    assert(Math.abs(at - 1700000000000) < 3000, 'and its time: ' + at);

    archive.extract(tar, path.join(root, 'stripped'), { strip: 1 });
    assert(fs.existsSync(path.join(root, 'stripped', 'hello.txt')), 'strip leaves out the first part');
    assert(thrown(() => archive.extract(tar, out, { overwrite: false })) !== null, 'overwrite: false');
    assert(thrown(() => archive.extract(tar, path.join(root, 'less'), { maxBytes: 100 })) !== null, 'maxBytes');
    assert(thrown(() => archive.extract(tar, path.join(root, 'fewer'), { maxEntries: 2 })) !== null, 'maxEntries');

    const hostile = [
        [{ path: '../escaped', data: 'x' }],
        [{ path: 'a/../../escaped', data: 'x' }],
        [{ path: '/escaped', data: 'x' }],
        [{ path: 'link', target: '../escaped' }],
        [{ path: 'link', target: '/escaped' }],
        [{ path: 'd/link', target: 'x/../../../escaped' }],
        [{ path: 'link', type: 'link', target: '../escaped' }],
    ];
    if (process.platform === 'win32') {
        hostile.push([{ path: 'C:/escaped', data: 'x' }], [{ path: '..\\escaped', data: 'x' }],
            [{ path: 'a:stream', data: 'x' }], [{ path: 'nul.txt', data: 'x' }]);
    }
    hostile.forEach((bad, i) => {
        const e = thrown(() => archive.extract(archive.tar(bad), path.join(root, 'in', 'hostile' + i)));
        assert(e instanceof Error, 'refused: ' + JSON.stringify(bad[0]));
    });
    assert(!fs.existsSync(path.join(root, 'escaped')) && !fs.existsSync(path.join(root, 'in', 'escaped')), 'and nothing got out');
    // Links are made last, so what comes after one is not written through it.
    const twice = [{ path: 'there', target: 'here' }, { path: 'there/file', data: 'x' }];
    const e = thrown(() => archive.extract(archive.tar(twice), path.join(root, 'twice')));
    assert(e instanceof Error, 'a file below a link');
    assert(!fs.existsSync(path.join(root, 'twice', 'here')), 'is not where the link leads');
} finally {
    fs.rmSync(root, { recursive: true, force: true });
}
