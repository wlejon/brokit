// require('download') against a loopback http server: a file with Range
// support, resumed from a .part left on disk; a connection that drops
// mid-file (retried, resumed); a server that ignores Range (started over);
// 5xx retried and a 404 not; size and sha256 checked; redirects followed by
// hand, credentials kept to the first host; abort; progress.

var http = require('http');
var fs = require('fs');
var path = require('path');
var crypto = require('crypto');
var download = require('download');

assert(typeof download === 'function' && download.download === download, 'require(download) is the function');

var GC_STRESS = !!(process.env.BRONZE_GC_STRESS && process.env.BRONZE_GC_STRESS !== '0');
var root = path.resolve('brokit_download_test_' + process.pid);
fs.rmSync(root, { recursive: true, force: true });
fs.mkdirSync(root, { recursive: true });

var SIZE = 3 * 1024 * 1024 + 321;
var data = new Uint8Array(SIZE);
for (var i = 0; i < SIZE; i++) data[i] = (Math.imul(i, 2654435761) >>> 24) & 255;
var SHA = crypto.createHash('sha256').update(data).digest('hex');

var seen = { ranges: [], authOnOther: null, authOnSame: null, xTest: null, flakyHits: 0, fiveHits: 0, fourHits: 0 };

function sendFile(req, res, opts) {
    opts = opts || {};
    var m = /^bytes=(\d+)-$/.exec(req.headers['range'] || '');
    var start = m && !opts.ignoreRange ? parseInt(m[1], 10) : 0;
    if (m) seen.ranges.push(req.url + ':' + m[1]);
    if (start > SIZE) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + SIZE });
        res.end();
        return;
    }
    var body = data.subarray(start);
    var headers = { 'Content-Length': String(body.length), 'Accept-Ranges': 'bytes' };
    if (start > 0) headers['Content-Range'] = 'bytes ' + start + '-' + (SIZE - 1) + '/' + SIZE;
    res.writeHead(start > 0 ? 206 : 200, headers);
    if (opts.dropAfter) {
        // Half the body, then the connection goes.
        res.write(Buffer.from(body.subarray(0, opts.dropAfter)));
        setTimeout(function() { res.socket.destroy(); }, 50);
        return;
    }
    if (opts.slow) {
        var off = 0;
        (function more() {
            if (res.socket && res.socket.destroyed) return;
            if (off >= body.length) { res.end(); return; }
            res.write(Buffer.from(body.subarray(off, off + 65536)));
            off += 65536;
            setTimeout(more, 20);
        })();
        return;
    }
    res.end(Buffer.from(body));
}

var server = http.createServer(function(req, res) {
    var u = req.url;
    if (u === '/file') return sendFile(req, res);
    if (u === '/headers') { seen.xTest = req.headers['x-test'] || null; return sendFile(req, res); }
    if (u === '/flaky') {
        seen.flakyHits++;
        return sendFile(req, res, seen.flakyHits === 1 ? { dropAfter: 1024 * 1024 } : {});
    }
    if (u === '/norange') return sendFile(req, res, { ignoreRange: true });
    if (u === '/five') {
        if (++seen.fiveHits <= 2) { res.writeHead(503); res.end('busy'); return; }
        return sendFile(req, res);
    }
    if (u === '/four') { seen.fourHits++; res.writeHead(404); res.end('no'); return; }
    if (u === '/slow') return sendFile(req, res, { slow: true });
    if (u === '/to-same') { seen.authOnSame = req.headers['authorization'] || null; res.writeHead(302, { Location: '/same-target' }); res.end(); return; }
    if (u === '/same-target') { seen.authOnSameTarget = req.headers['authorization'] || null; return sendFile(req, res); }
    if (u === '/to-other') { res.writeHead(302, { Location: 'http://localhost:' + port + '/other-target' }); res.end(); return; }
    if (u === '/other-target') { seen.authOnOther = req.headers['authorization'] || null; return sendFile(req, res); }
    res.writeHead(404);
    res.end();
});
var port = 0;
var results = {};
var finished = false;

function run(name, fn) {
    return fn().then(function(v) { results[name] = { ok: true, value: v }; },
                     function(e) { results[name] = { ok: false, error: e }; });
}

server.listen(0, '127.0.0.1', function() {
    port = server.address().port;
    var base = 'http://127.0.0.1:' + port;
    var dest = function(n) { return path.join(root, n); };

    // A .part from an earlier run: the first MB is already there.
    fs.writeFileSync(dest('resumed.bin') + '.part', Buffer.from(data.subarray(0, 1024 * 1024)));

    var progress = [];
    var steps = [
        function() { return run('plain', function() {
            return download(base + '/file', dest('plain.bin'), {
                sha256: SHA, size: SIZE,
                onProgress: function(p) { progress.push(p); },
            });
        }); },
        function() { return run('resumed', function() { return download(base + '/file', dest('resumed.bin'), { sha256: SHA }); }); },
        function() { return run('headers', function() {
            return download(base + '/headers', dest('headers.bin'), { headers: { 'X-Test': 'yes' } });
        }); },
        function() { return run('flaky', function() { return download(base + '/flaky', dest('flaky.bin'), { sha256: SHA }); }); },
        function() {
            fs.writeFileSync(dest('norange.bin') + '.part', Buffer.from(new Uint8Array(5000)));  // wrong bytes
            return run('norange', function() { return download(base + '/norange', dest('norange.bin'), { sha256: SHA }); });
        },
        function() { return run('five', function() { return download(base + '/five', dest('five.bin')); }); },
        function() { return run('four', function() { return download(base + '/four', dest('four.bin')); }); },
        function() { return run('badsha', function() {
            return download(base + '/file', dest('badsha.bin'), { sha256: '0'.repeat(64), resume: false });
        }); },
        function() { return run('badsize', function() { return download(base + '/file', dest('badsize.bin'), { size: SIZE + 1 }); }); },
        function() { return run('same', function() {
            return download(base + '/to-same', dest('same.bin'), { headers: { Authorization: 'Bearer secret' } });
        }); },
        function() { return run('other', function() {
            return download(base + '/to-other', dest('other.bin'), { headers: [['Authorization', 'Bearer secret']] });
        }); },
        function() {
            var ac = new AbortController();
            return run('abort', function() {
                return download(base + '/slow', dest('abort.bin'), {
                    signal: ac.signal,
                    onProgress: function(p) { if (p.done > 200000) ac.abort(); },
                });
            });
        },
        function() {
            var boom = new Error('stop here');
            return run('throws', function() {
                return download(base + '/slow', dest('throws.bin'), {
                    onProgress: function(p) { if (p.done > 0) throw boom; },
                }).catch(function(e) { if (e === boom) return 'the throw'; throw e; });
            });
        },
        function() { return run('badurl', function() { return download('ftp://x/y', dest('x.bin')); }); },
    ];
    var chain = Promise.resolve();
    steps.forEach(function(s) { chain = chain.then(s); });
    chain.then(function() {
        results.progress = progress;
        finished = true;
        server.close();
    });
});

setTimeout(function() {
    if (!finished) {
        assert(false, 'downloads timed out: ' + Object.keys(results).join(','));
        server.close();
    }
}, 25000 * (GC_STRESS ? 4 : 1));

function fileSha(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex'); }

globalThis.__test_onDone = function() {
    var r = results;
    assert(finished, 'every download settled');
    var dest = function(n) { return path.join(root, n); };

    assert(r.plain && r.plain.ok, 'plain download: ' + (r.plain && r.plain.error));
    if (r.plain && r.plain.ok) {
        var v = r.plain.value;
        assertEqual(v.bytes, SIZE, 'plain: bytes');
        assertEqual(v.sha256, SHA, 'plain: the sha256 it computed');
        assertEqual(v.status, 200, 'plain: status');
        assertEqual(path.resolve(v.path), path.resolve(dest('plain.bin')), 'plain: path');
        assertEqual(fileSha(dest('plain.bin')), SHA, 'plain: the bytes on disk');
        assert(!fs.existsSync(dest('plain.bin') + '.part'), 'plain: no .part left');
    }
    var last = r.progress[r.progress.length - 1];
    assert(r.progress.length >= 1 && last.done === SIZE && last.total === SIZE, 'progress ends at done === total');

    assert(r.resumed && r.resumed.ok && r.resumed.value.status === 206, 'resumed from the .part with a Range request');
    assert(seen.ranges.indexOf('/file:' + (1024 * 1024)) >= 0, 'the server saw bytes=1048576-');
    assertEqual(fileSha(dest('resumed.bin')), SHA, 'resumed: the bytes on disk');

    assert(r.headers && r.headers.ok && seen.xTest === 'yes', 'request headers are sent');

    assert(r.flaky && r.flaky.ok, 'a dropped connection is retried: ' + (r.flaky && r.flaky.error));
    assert(seen.flakyHits >= 2 && seen.ranges.some(function(s) { return s.indexOf('/flaky:') === 0; }),
        'the retry resumed with a Range request');
    assertEqual(fileSha(dest('flaky.bin')), SHA, 'flaky: the bytes on disk');

    assert(r.norange && r.norange.ok, 'a server that ignores Range starts the file over: ' + (r.norange && r.norange.error));
    assertEqual(fileSha(dest('norange.bin')), SHA, 'norange: the bytes on disk');

    assert(r.five && r.five.ok && seen.fiveHits === 3, '503 twice, then retried to success');
    assert(r.four && !r.four.ok && r.four.error.code === 'http' && r.four.error.status === 404 && seen.fourHits === 1,
        'a 404 fails at once with code http, status 404');
    assert(!fs.existsSync(dest('four.bin')), 'a failed download leaves no file');

    assert(r.badsha && !r.badsha.ok && r.badsha.error.code === 'integrity', 'a sha256 mismatch fails with code integrity');
    assert(!fs.existsSync(dest('badsha.bin')) && !fs.existsSync(dest('badsha.bin') + '.part'), 'and leaves nothing');
    assert(r.badsize && !r.badsize.ok && r.badsize.error.code === 'integrity', 'a size mismatch fails with code integrity');

    assert(r.same && r.same.ok, 'a same-host redirect is followed');
    assertEqual(seen.authOnSame, 'Bearer secret', 'Authorization reaches the first host');
    assertEqual(seen.authOnSameTarget, 'Bearer secret', 'and the same host after a redirect');
    assert(r.other && r.other.ok, 'a cross-host redirect is followed');
    assertEqual(seen.authOnOther, null, 'Authorization is not sent to another host');

    assert(r.abort && !r.abort.ok && r.abort.error && r.abort.error.name === 'AbortError', 'abort rejects with AbortError');
    assert(fs.existsSync(dest('abort.bin') + '.part') && !fs.existsSync(dest('abort.bin')), 'an abort keeps the .part for a resume');
    assert(r.throws && r.throws.ok && r.throws.value === 'the throw', "onProgress's throw is the rejection");
    assert(r.badurl && !r.badurl.ok && r.badurl.error instanceof TypeError, 'a non-http URL is a TypeError');

    fs.rmSync(root, { recursive: true, force: true });
};
