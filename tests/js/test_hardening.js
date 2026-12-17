// Hardening & adversarial edge-case regression tests for brokit native bindings.

function expectThrows(fn, label) {
    var threw = false;
    try { fn(); } catch (e) { threw = true; }
    assert(threw, label + ' must throw');
}

// ── 1. Compression codec adversarial inputs ──────────────────────────────
{
    // Empty chunk push on compress and decompress (must not UB on null/0 ptr)
    var enc = __brokit_compression.create('compress', 'gzip');
    var gz1 = enc.push(new Uint8Array(0));
    var gz2 = enc.finish();
    var gz = new Uint8Array(gz1.length + gz2.length);
    gz.set(gz1, 0);
    gz.set(gz2, gz1.length);
    assert(gz.length >= 18, 'empty gzip has header + trailer');

    var dec = __brokit_compression.create('decompress', 'gzip');
    dec.push(new Uint8Array(0));
    dec.push(gz);
    var out = dec.finish();
    assertEqual(out.length, 0, 'empty gzip roundtrip');

    // Invalid gzip compression method byte (CM != 8) must fail immediately
    var badCm = __brokit_compression.create('decompress', 'gzip');
    expectThrows(function() {
        badCm.push(new Uint8Array([0x1f, 0x8b, 0x09, 0x00, 0, 0, 0, 0, 0, 0]));
    }, 'invalid gzip CM');

    // Oversized unterminated FNAME gzip header must fail rather than grow unboundedly
    var hugeHdr = __brokit_compression.create('decompress', 'gzip');
    var hdrStart = new Uint8Array([0x1f, 0x8b, 0x08, 0x08, 0, 0, 0, 0, 0, 0]);
    hugeHdr.push(hdrStart);
    var bigChunk = new Uint8Array(256 * 1024);
    bigChunk.fill(65);
    expectThrows(function() {
        for (var i = 0; i < 6; i++) hugeHdr.push(bigChunk);
    }, 'oversized gzip header');

    // Trailing garbage after gzip stream must fail when excessive
    var badTrail = __brokit_compression.create('decompress', 'gzip');
    badTrail.push(gz);
    expectThrows(function() {
        badTrail.push(new Uint8Array(128));
    }, 'excessive gzip trailer');
}

// ── 2. HTTP/1.1 parser malformed inputs & unfreed handle cleanup ─────────
{
    // Bogus parser IDs are safe no-ops
    var ev0 = __brokit_http_parser_execute(999999, 'GET / HTTP/1.1\r\n\r\n');
    assertEqual(ev0.length, 0, 'bogus parser id returns []');
    __brokit_http_parser_finish(999999);
    __brokit_http_parser_reset(999999);
    __brokit_http_parser_destroy(999999);

    // Malformed HTTP bytes produce Error events without crashing
    var p = __brokit_http_parser_create(false, false);
    var ev1 = __brokit_http_parser_execute(p, 'NOT_HTTP\x00\xff\r\n\r\n');
    assert(ev1.length > 0 && ev1[ev1.length - 1].type === 'error', 'malformed request yields error');
    __brokit_http_parser_reset(p);
    var ev2 = __brokit_http_parser_execute(p, 'GET /ok HTTP/1.1\r\nHost: a\r\nContent-Length: 0\r\n\r\n');
    assert(ev2.length >= 2, 'reset parser recovers');
    __brokit_http_parser_destroy(p);

    // Intentionally leave one parser undestroyed to verify clean thread-exit / teardown (no leak)
    var leaked = __brokit_http_parser_create(true, false);
    __brokit_http_parser_execute(leaked, 'HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nhi');
    assert(typeof __brokit_http_status_text(-1) === 'string', 'negative status text safe');
    assert(typeof __brokit_http_status_text(999999) === 'string', 'huge status text safe');
}

// ── 3. Base64 & TextEncoder/TextDecoder edge cases ───────────────────────
{
    assertEqual(btoa(''), '', 'btoa empty');
    assertEqual(atob(''), '', 'atob empty');
    expectThrows(function() { btoa('\u0100'); }, 'btoa non-latin1');
    expectThrows(function() { atob('A'); }, 'atob len mod 4 == 1');
    expectThrows(function() { atob('AA=A'); }, 'atob bad padding');
    expectThrows(function() { atob('!!!!'); }, 'atob bad chars');

    var te = new TextEncoder();
    var td = new TextDecoder();
    assertEqual(te.encode('').length, 0, 'TextEncoder empty');
    assertEqual(td.decode(new Uint8Array(0)), '', 'TextDecoder empty');
    assertEqual(td.decode(null), '', 'TextDecoder null');
    assertEqual(td.decode(undefined), '', 'TextDecoder undefined');
    // Invalid UTF-8 bytes must not crash
    var inv = td.decode(new Uint8Array([0xff, 0xfe, 0x80, 0xc0, 0xaf]));
    assert(typeof inv === 'string', 'TextDecoder invalid utf8 returns string');
}

// ── 4. Storage GC hazard & special chars ─────────────────────────────────
{
    localStorage.clear();
    // Object key whose toString() allocates heavily (exercises moving-GC hazard on val arg)
    var keyObj = {
        toString: function() {
            var tmp = [];
            for (var i = 0; i < 64; i++) tmp.push('alloc_' + i);
            return 'gc_key_' + tmp.length;
        }
    };
    var valObj = { toString: function() { return 'val_with_\r\n\t_"\\'; } };
    localStorage.setItem(keyObj, valObj);
    assertEqual(localStorage.getItem('gc_key_64'), 'val_with_\r\n\t_"\\', 'storage gc-safe setItem');
    localStorage.removeItem('gc_key_64');
    assertEqual(localStorage.key(NaN), null, 'storage key(NaN)');
    assertEqual(localStorage.key(1e30), null, 'storage key(1e30)');
}

// ── 5. SQLite & IndexedDB adversarial inputs ─────────────────────────────
{
    var sqlite = require('sqlite');
    var db = new sqlite.DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (id INT, b BLOB, s TEXT)');
    var ins = db.prepare('INSERT INTO t VALUES (?, ?, ?)');
    ins.run(1, new Uint8Array(0), '');
    ins.run(2, null, null);
    var rows = db.prepare('SELECT id, b, s FROM t ORDER BY id').all();
    assertEqual(rows.length, 2, 'sqlite 2 rows');
    assertEqual(rows[0].s, '', 'sqlite empty text');
    assert(rows[0].b instanceof Uint8Array && rows[0].b.length === 0, 'sqlite empty blob');
    assertEqual(rows[1].b, null, 'sqlite null blob');
    assertEqual(rows[1].s, null, 'sqlite null text');
    expectThrows(function() { db.exec('SELECT * FROM nonexistent_table'); }, 'sqlite bad SQL');
    db.close();

    // IndexedDB rejects empty or NUL-containing store names
    expectThrows(function() { __brokit_idb_create_store('hdb', ''); }, 'idb empty store');
    expectThrows(function() { __brokit_idb_create_store('hdb', 'bad\0name'); }, 'idb nul store');
}

// ── 6. Path & URL & EventTarget edge cases ───────────────────────────────
{
    var path = require('path');
    assertEqual(path.normalize(''), '.', 'path normalize empty');
    assertEqual(path.normalize('a/../../b/./c/..'), '..' + path.sep + 'b', 'path normalize dotdots');
    assertEqual(path.join(), '.', 'path join no args');
    assertEqual(path.dirname('/'), '/', 'path dirname root');
    assertEqual(path.basename('///'), '', 'path basename slashes');
    assertEqual(path.extname('.hidden'), '', 'path extname dotfile');

    expectThrows(function() { new URL('not a valid url'); }, 'invalid URL');
    var et = new EventTarget();
    var count = 0;
    function fn() { count++; et.removeEventListener('x', fn); }
    et.addEventListener('x', fn);
    et.dispatchEvent(new Event('x'));
    et.dispatchEvent(new Event('x'));
    assertEqual(count, 1, 'EventTarget self-removal');
}

console.log('test_hardening passed');
