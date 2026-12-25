// require('http-serve'): what a program needs on top of http.createServer to
// serve files and pages well. compress(req, res) makes the response compressed
// as the client asked; serveFile and serveStatic answer with files (types,
// ranges, conditions, caching, their compressed forms); send answers with a
// body that is at hand, conditions included; eventStream keeps a response open
// for server-sent events.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var http = node('http');
    var fs = node('fs');
    var path = node('path');
    var Buffer = globalThis.Buffer;

    // ── What the client takes ────────────────────────────────────────────────

    // "a;q=0.5, b" as { a: 0.5, b: 1 }.
    function weights(header) {
        var out = Object.create(null);
        String(header).split(',').forEach(function(item) {
            var parts = item.split(';'), name = parts[0].trim().toLowerCase(), q = 1;
            if (!name) return;
            for (var i = 1; i < parts.length; i++) {
                var m = /^\s*q\s*=\s*([01](?:\.\d{0,3})?)\s*$/i.exec(parts[i]);
                if (m) q = Math.min(1, Number(m[1]));
            }
            out[name] = q;
        });
        return out;
    }

    // The one of `offered` that an Accept-Encoding header likes best, the first
    // of those it likes as much; null for none (the body goes as it is).
    function chooseEncoding(header, offered) {
        if (header === undefined || header === null) return null;
        var accepts = weights(header), best = null, most = 0;
        offered.forEach(function(name) {
            var q = name in accepts ? accepts[name] : name === 'gzip' && 'x-gzip' in accepts ? accepts['x-gzip'] : accepts['*'] || 0;
            if (q > most) { best = name; most = q; }
        });
        return best !== null && 'identity' in accepts && accepts.identity > most ? null : best;
    }

    var FORMATS = { br: ['brotli', 5], zstd: ['zstd', 3], gzip: ['gzip', 6], deflate: ['deflate', 6] };
    var ENCODINGS = ['br', 'zstd', 'gzip', 'deflate'];

    // `size` is the content's where it is known.
    function encoder(encoding, level, size) {
        var format = FORMATS[encoding], window;
        // (RFC 9659: no more than 8 MB of window over HTTP.)
        if (encoding === 'zstd' && level > 19) window = 23;
        return http.__shared.nativeZlib().create(format[0], true, level === undefined ? format[1] : level, window, undefined, false, size, undefined);
    }

    function compressible(type) {
        var t = String(type || '').split(';')[0].trim().toLowerCase();
        return /^text\/(?!event-stream$)|[/+](?:json|xml|javascript|ecmascript|wasm|yaml|toml|x-ndjson|x-sh|manifest\+json)$|^image\/(?:bmp|x-icon|vnd\.microsoft\.icon)$|^font\/(?:ttf|otf|collection)$|^application\/(?:rtf|sql|vnd\.ms-fontobject|x-tar)$|^model\/(?!.*draco)/.test(t);
    }

    function vary(res, name) {
        var entry = res._headers.vary, had = entry ? [].concat(entry.value).join(', ') : '';
        var names = had.toLowerCase().split(',').map(function(s) { return s.trim(); });
        if (names.indexOf('*') >= 0 || names.indexOf(name.toLowerCase()) >= 0) return;
        res._headers.vary = { name: 'Vary', value: had ? had + ', ' + name : name };
    }

    // ── Compressed responses ─────────────────────────────────────────────────

    // options: encodings (in order of preference), level (of whichever is
    // chosen) or levels ({ br: 4, gzip: 9 }), threshold (bytes, 1024; a body
    // of unknown length always counts as longer), filter(req, res). Adds
    // res.flush(), which sends what the compressor holds back.
    function compress(req, res, options) {
        options = options || {};
        var write = res.write, end = res.end, flushHeaders = res.flushHeaders;
        var threshold = options.threshold === undefined ? 1024 : options.threshold;
        var codec, decided = false;

        // The headers are settled by now, and not sent: here they can still be changed.
        function decide(length) {
            if (decided) return;
            decided = true;
            var whole = length === null ? undefined : length;
            if (res._headSent) return;
            if (!res._settled) res._implicitHeader();
            var headers = res._headers;
            function value(name) { return headers[name] ? String(headers[name].value) : ''; }
            if (!res._mayHaveBody() || headers['content-encoding'] || headers['content-range'] || res.statusCode === 206) return;
            if (/\bno-transform\b/i.test(value('cache-control'))) return;
            if (!(options.filter ? options.filter(req, res) : compressible(value('content-type')))) return;
            vary(res, 'Accept-Encoding');
            if (headers['content-length']) length = Number(value('content-length'));
            if (length !== null && length < threshold) return;
            var encoding = chooseEncoding(req.headers['accept-encoding'], options.encodings || ENCODINGS);
            if (!encoding) return;
            headers['content-encoding'] = { name: 'Content-Encoding', value: encoding };
            delete headers['content-length'];
            // Equal bytes are not what the tag promises any more.
            if (headers.etag && !/^W\//.test(value('etag'))) headers.etag = { name: headers.etag.name, value: 'W/' + value('etag') };
            // (For HEAD as well: its Content-Length is of what GET would get.)
            codec = encoder(encoding, options.levels ? options.levels[encoding] : options.level, whole);
        }
        function bytes(chunk, encoding) {
            return typeof chunk === 'string' ? Buffer.from(chunk, encoding || 'utf8') : chunk;
        }
        function run(chunk, op) { return node.buffer(codec.run(chunk, op, Infinity)); }

        res.write = function(chunk, encoding, cb) {
            if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
            if (this.writableEnded || this.destroyed) return write.call(this, chunk, encoding, cb);
            decide(null);
            if (!codec) return write.call(this, chunk, encoding, cb);
            var out = run(bytes(chunk, encoding), 0);
            if (out.length) return write.call(this, out, undefined, cb);
            if (cb) node.tick(cb);
            return !this.writableNeedDrain;
        };
        res.end = function(chunk, encoding, cb) {
            if (typeof chunk === 'function') { cb = chunk; chunk = encoding = undefined; }
            else if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
            if (this.writableEnded) return end.call(this, chunk, encoding, cb);
            if (chunk === null) chunk = undefined;
            if (!decided) {
                if (chunk !== undefined) chunk = bytes(chunk, encoding);
                encoding = undefined;
                decide(chunk === undefined ? 0 : chunk.byteLength);
            }
            if (!codec) return end.call(this, chunk, encoding, cb);
            var out = run(chunk === undefined ? Buffer.alloc(0) : bytes(chunk, encoding), 2);
            codec = null;
            return end.call(this, out, undefined, cb);
        };
        res.flushHeaders = function() {
            decide(null);
            return flushHeaders.call(this);
        };
        res.flush = function() {
            if (!codec) return;
            var out = run(Buffer.alloc(0), 1);
            if (out.length) write.call(res, out);
        };
        return res;
    }

    // ── Conditions and ranges ────────────────────────────────────────────────

    function tags(header) { return String(header).match(/(?:W\/)?"[^"]*"/g) || []; }
    function bare(tag) { return tag.replace(/^W\//, ''); }
    function when(header) {
        var t = Date.parse(header);
        return isNaN(t) ? null : Math.floor(t / 1000);
    }

    // RFC 9110, 13.2.2: 0 to go on, or the status that answers instead. `tag`
    // and `modified` (milliseconds) are of what would be sent, or undefined.
    function precondition(req, tag, modified) {
        var h = req.headers, reads = req.method === 'GET' || req.method === 'HEAD';
        var seconds = modified === undefined ? null : Math.floor(modified / 1000);
        var date;
        if (h['if-match'] !== undefined) {
            var strong = tag && !/^W\//.test(tag);
            if (h['if-match'].trim() !== '*' && !(strong && tags(h['if-match']).indexOf(tag) >= 0)) return 412;
        } else if (h['if-unmodified-since'] !== undefined && seconds !== null) {
            date = when(h['if-unmodified-since']);
            if (date !== null && seconds > date) return 412;
        }
        if (h['if-none-match'] !== undefined) {
            var same = h['if-none-match'].trim() === '*' || (tag && tags(h['if-none-match']).some(function(t) { return bare(t) === bare(tag); }));
            if (same) return reads ? 304 : 412;
        } else if (reads && h['if-modified-since'] !== undefined && seconds !== null) {
            date = when(h['if-modified-since']);
            if (date !== null && seconds <= date) return 304;
        }
        return 0;
    }

    // The parts of `size` bytes a Range header asks for, as [first, last]; null
    // where the header is to be ignored, and [] where none of it can be had.
    function parseRange(header, size) {
        var m = /^\s*bytes\s*=\s*(.+)$/i.exec(header || '');
        if (!m) return null;
        var parts = m[1].split(','), out = [];
        for (var i = 0; i < parts.length; i++) {
            if (!parts[i].trim()) continue;
            var r = /^\s*(\d*)\s*-\s*(\d*)\s*$/.exec(parts[i]);
            if (!r || (!r[1] && !r[2])) return null;
            var first = r[1] ? Number(r[1]) : Math.max(0, size - Number(r[2]));
            var last = r[1] && r[2] ? Number(r[2]) : size - 1;
            if (r[1] && r[2] && last < first) return null;
            if (first < size && !(!r[1] && Number(r[2]) === 0)) out.push([first, Math.min(last, size - 1)]);
        }
        // Ones that touch are one; many small ones are a way to make work.
        out.sort(function(a, b) { return a[0] - b[0]; });
        var joined = [];
        out.forEach(function(part) {
            var last = joined[joined.length - 1];
            if (last && part[0] <= last[1] + 1) last[1] = Math.max(last[1], part[1]);
            else joined.push(part);
        });
        return joined.length > 32 ? null : joined;
    }

    // Whether If-Range, where it is given, still means what is here.
    function rangeStands(req, tag, modified) {
        var said = req.headers['if-range'];
        if (said === undefined) return true;
        if (/"/.test(said)) return !!tag && !/^W\//.test(tag) && said.trim() === tag;
        return modified !== undefined && when(said) === Math.floor(modified / 1000);
    }

    // ── Answers ──────────────────────────────────────────────────────────────

    var TYPES = {
        html: 'text/html; charset=utf-8', htm: 'text/html; charset=utf-8', css: 'text/css; charset=utf-8',
        js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', cjs: 'text/javascript; charset=utf-8',
        txt: 'text/plain; charset=utf-8', md: 'text/markdown; charset=utf-8', csv: 'text/csv; charset=utf-8',
        ics: 'text/calendar; charset=utf-8', vtt: 'text/vtt; charset=utf-8',
        json: 'application/json', map: 'application/json', webmanifest: 'application/manifest+json', jsonld: 'application/ld+json',
        xml: 'application/xml', xhtml: 'application/xhtml+xml', rss: 'application/rss+xml', atom: 'application/atom+xml',
        wasm: 'application/wasm', pdf: 'application/pdf', rtf: 'application/rtf', zip: 'application/zip', gz: 'application/gzip',
        tar: 'application/x-tar', xz: 'application/x-xz', bz2: 'application/x-bzip2', zst: 'application/zstd', '7z': 'application/x-7z-compressed',
        svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
        avif: 'image/avif', jxl: 'image/jxl', ico: 'image/x-icon', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
        woff2: 'font/woff2', woff: 'font/woff', ttf: 'font/ttf', otf: 'font/otf', ttc: 'font/collection',
        mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', opus: 'audio/ogg', oga: 'audio/ogg', wav: 'audio/wav',
        flac: 'audio/flac', weba: 'audio/webm', mid: 'audio/midi', mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm',
        ogv: 'video/ogg', mov: 'video/quicktime', mkv: 'video/x-matroska', m3u8: 'application/vnd.apple.mpegurl', mpd: 'application/dash+xml',
        gltf: 'model/gltf+json', glb: 'model/gltf-binary', obj: 'model/obj', stl: 'model/stl'
    };
    function typeOf(name, more) {
        var ext = path.extname(name).slice(1).toLowerCase();
        return (more && more[ext]) || (Object.prototype.hasOwnProperty.call(TYPES, ext) ? TYPES[ext] : 'application/octet-stream');
    }

    // An answer of a few words. (Whatever headers were set for another are not of this one.)
    function plain(req, res, status, headers) {
        ['Content-Type', 'Content-Length', 'Content-Encoding', 'Content-Range', 'Content-Disposition', 'ETag', 'Last-Modified',
            'Cache-Control', 'Accept-Ranges'].forEach(function(name) { delete res._headers[name.toLowerCase()]; });
        var text = status + ' ' + (http.STATUS_CODES[status] || '') + '\n';
        Object.keys(headers || {}).forEach(function(name) { res.setHeader(name, headers[name]); });
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.statusCode = status;
        res.end(text);
    }

    // 304 keeps the headers that a cache goes by, and has none of a body's.
    function notModified(res) {
        ['content-type', 'content-length', 'content-encoding', 'content-range'].forEach(function(name) { delete res._headers[name]; });
        res.statusCode = 304;
        res.end();
    }

    function cacheControl(options) {
        if (options.cacheControl !== undefined) return options.cacheControl;
        var age = Math.max(0, Math.floor(options.maxAge || 0));
        return 'public, max-age=' + age + (options.immutable ? ', immutable' : '');
    }
    function setIfMissing(res, name, value) {
        if (value && !res.hasHeader(name)) res.setHeader(name, value);
    }

    // FNV-1a over 32-bit words of two seeds, with the length: tells versions
    // of a body apart, and is no protection against anyone.
    function etagOf(bytes) {
        var a = 0x811c9dc5, b = 0x01000193;
        for (var i = 0; i < bytes.length; i++) {
            a = Math.imul(a ^ bytes[i], 0x01000193);
            b = Math.imul(b ^ bytes[i], 0x5bd1e995);
            b ^= b >>> 15;
        }
        return '"' + bytes.length.toString(16) + '-' + (a >>> 0).toString(16) + (b >>> 0).toString(16) + '"';
    }

    // A whole body: a string, bytes, or anything else as JSON. options: type,
    // etag (false for none, or the tag), lastModified (a Date or
    // milliseconds), and compress's (compress: false for none).
    function send(req, res, body, options) {
        options = options || {};
        var type = options.type, bytes;
        if (typeof body === 'string') {
            bytes = Buffer.from(body);
            type = type || 'text/html; charset=utf-8';
        } else if (body instanceof Uint8Array) {
            bytes = body;
        } else {
            bytes = Buffer.from(JSON.stringify(body));
            type = type || 'application/json';
        }
        setIfMissing(res, 'Content-Type', type || 'application/octet-stream');
        if (options.etag !== false) setIfMissing(res, 'ETag', options.etag || etagOf(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength)));
        var modified = options.lastModified === undefined ? undefined : Number(options.lastModified);
        if (modified !== undefined) setIfMissing(res, 'Last-Modified', new Date(modified).toUTCString());
        if (res.statusCode >= 200 && res.statusCode < 300) {
            var status = precondition(req, res.getHeader('ETag'), modified);
            if (status === 304) {
                vary(res, 'Accept-Encoding');
                notModified(res);
                return;
            }
            if (status) { plain(req, res, status); return; }
        }
        if (options.compress !== false) compress(req, res, options);
        res.end(bytes);
    }

    // ── Files ────────────────────────────────────────────────────────────────

    // The compressed forms of small files, the ones used last; one for all servers.
    var kept = new Map(), keptBytes = 0, KEEP = 32 * 1024 * 1024, WHOLE = 2 * 1024 * 1024;
    function keep(key, bytes) {
        if (kept.has(key)) keptBytes -= kept.get(key).length;
        kept.delete(key);
        kept.set(key, bytes);
        keptBytes += bytes.length;
        var oldest = kept.keys();
        while (keptBytes > KEEP) {
            var old = oldest.next().value;
            keptBytes -= kept.get(old).length;
            kept.delete(old);
        }
    }

    // `name` from byte `first` to `last` into `res`, which goes on being open.
    function pour(res, name, first, last) {
        return new Promise(function(resolve, reject) {
            if (last < first) { resolve(); return; }
            if (res.destroyed) { reject(new Error('the client went away')); return; }
            var from = fs.createReadStream(name, { start: first, end: last }), left = last - first + 1;
            function gone() { from.destroy(); reject(new Error('the client went away')); }
            res.on('close', gone);
            function drained() { from.resume(); }
            res.on('drain', drained);
            function over() {
                res.removeListener('close', gone);
                res.removeListener('drain', drained);
            }
            from.on('data', function(chunk) {
                left -= chunk.length;
                if (!res.write(chunk)) from.pause();
            });
            from.on('error', function(e) { over(); reject(e); });
            from.on('end', function() {
                over();
                // (Shorter than it was when it was announced.)
                if (left) reject(new Error(name + ' changed while it was read'));
                else resolve();
            });
        });
    }

    var SUFFIXES = { br: '.br', zstd: '.zst', gzip: '.gz' };

    // options: root (`name` is below it), maxAge (seconds), immutable,
    // cacheControl (the whole header, or false), etag (false for none), type,
    // types ({ ext: type }), headers, download (true or a file name),
    // compress (false for none, or compress's options), precompressed (true:
    // name.br, name.zst and name.gz are the file compressed, where they
    // exist). Answers a promise of the status that was sent.
    async function serveFile(req, res, name, options) {
        options = options || {};
        if (options.root !== undefined) {
            var below = partsOf(encodeURI(String(name)).replace(/[?#]/g, encodeURIComponent));
            if (!below) { plain(req, res, 404); return 404; }
            name = path.join.apply(path, [options.root].concat(below));
        }
        var stat = null;
        try { stat = await fs.promises.stat(name); } catch (e) {
            if (e.code !== 'ENOENT' && e.code !== 'ENOTDIR' && e.code !== 'EACCES' && e.code !== 'EPERM') throw e;
        }
        if (!stat || !stat.isFile()) { plain(req, res, 404); return 404; }

        Object.keys(options.headers || {}).forEach(function(k) { res.setHeader(k, options.headers[k]); });
        setIfMissing(res, 'Content-Type', options.type || typeOf(name, options.types));
        setIfMissing(res, 'Cache-Control', cacheControl(options));
        if (options.download) {
            var as = String(options.download === true ? path.basename(name) : options.download);
            res.setHeader('Content-Disposition', 'attachment; filename="' + as.replace(/[^\x20-\x7e]|["\\%]/g, '_') +
                '"; filename*=UTF-8\'\'' + encodeURIComponent(as).replace(/['()*]/g, function(c) { return '%' + c.charCodeAt(0).toString(16).toUpperCase(); }));
        }

        // Which form of it: as it is, a compressed one beside it, or one made here.
        var choice = options.compress || {}, source = name, encoding = null, made = null;
        var offered = choice.encodings || ENCODINGS;
        if (options.compress !== false && compressible(res.getHeader('Content-Type')) && !res.hasHeader('Content-Encoding')) {
            vary(res, 'Accept-Encoding');
            // A range is of the plain file, which every client can put together.
            if (req.headers.range === undefined && stat.size >= (choice.threshold === undefined ? 1024 : choice.threshold)) {
                var beside = null;
                if (options.precompressed) {
                    var there = [];
                    for (var i = 0; i < offered.length; i++) {
                        var s = SUFFIXES[offered[i]] && await fs.promises.stat(name + SUFFIXES[offered[i]]).catch(function() { return null; });
                        if (s && s.isFile() && s.mtimeMs >= stat.mtimeMs) there.push([offered[i], s]);
                    }
                    var best = chooseEncoding(req.headers['accept-encoding'], there.map(function(t) { return t[0]; }));
                    beside = there.filter(function(t) { return t[0] === best; })[0];
                }
                if (beside) {
                    encoding = beside[0];
                    source = name + SUFFIXES[encoding];
                } else {
                    encoding = chooseEncoding(req.headers['accept-encoding'], offered);
                }
                if (encoding) res.setHeader('Content-Encoding', encoding);
                if (beside) stat = { size: beside[1].size, mtimeMs: stat.mtimeMs };
            }
        }

        var tag, modified = Math.floor(stat.mtimeMs);
        if (options.etag !== false) {
            tag = '"' + stat.size.toString(16) + '-' + modified.toString(16) + (encoding ? '-' + encoding : '') + '"';
            res.setHeader('ETag', tag);
        }
        res.setHeader('Last-Modified', new Date(modified).toUTCString());
        if (!encoding) res.setHeader('Accept-Ranges', 'bytes');

        var status = precondition(req, tag, modified);
        if (status === 304) { notModified(res); return 304; }
        if (status) { plain(req, res, status); return status; }

        var head = req.method === 'HEAD';
        if (encoding && source === name) {
            var level = choice.levels ? choice.levels[encoding] : choice.level;
            if (stat.size > WHOLE) {
                if (head) {
                    res.flushHeaders();   // (so that no length is said: it is not known)
                    res.end();
                    return 200;
                }
                if (res.destroyed) return 200;
                var codec = encoder(encoding, level, stat.size);
                await new Promise(function(resolve, reject) {
                    var from = fs.createReadStream(name, { end: stat.size - 1 });
                    function gone() { from.destroy(); resolve(); }
                    res.on('close', gone);
                    res.on('drain', function() { from.resume(); });
                    from.on('error', reject);
                    from.on('data', function(chunk) {
                        var out;
                        try { out = codec.run(chunk, 0, Infinity); } catch (e) { from.destroy(); reject(e); return; }
                        if (out.length && !res.write(node.buffer(out))) from.pause();
                    });
                    from.on('end', function() {
                        res.removeListener('close', gone);
                        var out;
                        try { out = codec.run(new Uint8Array(0), 2, Infinity); } catch (e) { reject(e); return; }
                        res.end(node.buffer(out));
                        resolve();
                    });
                }).catch(function() { res.destroy(); });
                return 200;
            }
            var key = JSON.stringify([path.resolve(name), tag || modified + '-' + stat.size, encoding, level === undefined ? null : level]);
            made = kept.get(key);
            if (!made) {
                var bytes = await fs.promises.readFile(name);
                made = node.buffer(encoder(encoding, level, bytes.length).run(bytes, 2, Infinity));
            }
            keep(key, made);   // (and so it is the one used last)
            res.end(made);
            return 200;
        }

        var ranges = req.method === 'GET' && !encoding && rangeStands(req, tag, modified) ? parseRange(req.headers.range, stat.size) : null;
        if (ranges && !ranges.length) {
            plain(req, res, 416, { 'Content-Range': 'bytes */' + stat.size });
            return 416;
        }
        try {
            if (!ranges) {
                res.setHeader('Content-Length', stat.size);
                res.statusCode = 200;
                if (!head) await pour(res, source, 0, stat.size - 1);
            } else if (ranges.length === 1) {
                res.statusCode = 206;
                res.setHeader('Content-Range', 'bytes ' + ranges[0][0] + '-' + ranges[0][1] + '/' + stat.size);
                res.setHeader('Content-Length', ranges[0][1] - ranges[0][0] + 1);
                await pour(res, source, ranges[0][0], ranges[0][1]);
            } else {
                var mark = 'part-' + Math.random().toString(36).slice(2) + Math.random().toString(36).slice(2);
                var type = res.getHeader('Content-Type');
                var heads = ranges.map(function(r) {
                    return Buffer.from('\r\n--' + mark + '\r\nContent-Type: ' + type + '\r\nContent-Range: bytes ' + r[0] + '-' + r[1] + '/' + stat.size + '\r\n\r\n', 'latin1');
                });
                var foot = Buffer.from('\r\n--' + mark + '--\r\n');
                res.statusCode = 206;
                res.setHeader('Content-Type', 'multipart/byteranges; boundary=' + mark);
                res.setHeader('Content-Length', ranges.reduce(function(sum, r, k) { return sum + heads[k].length + r[1] - r[0] + 1; }, foot.length));
                for (var k = 0; k < ranges.length; k++) {
                    res.write(heads[k]);
                    await pour(res, source, ranges[k][0], ranges[k][1]);
                }
                res.write(foot);
            }
            res.end();
        } catch (e) {
            res.destroy();   // (what was announced cannot be kept: the client is to see that)
        }
        return res.statusCode;
    }

    // The parts of a URL's path, or null when no file can have such a name.
    function partsOf(url) {
        var text = String(url).split(/[?#]/)[0];
        if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text)) text = text.replace(/^[^/]*\/\/[^/]*/, '');
        try { text = decodeURIComponent(text); } catch (e) { return null; }
        if (text.indexOf('\0') >= 0 || text.indexOf('\\') >= 0) return null;
        var parts = text.split('/').filter(function(part) { return part !== '' && part !== '.'; });
        var windows = path.sep === '\\';
        var good = parts.every(function(part) {
            if (part === '..') return false;
            // (Drives, streams and devices, and names that Windows reads as others.)
            return !windows || !(/[<>:"|?*\x00-\x1f]|[. ]$/.test(part) || /^(?:con|prn|aux|nul|conin\$|conout\$|com\d|lpt\d)\s*(?:\.|$)/i.test(part));
        });
        return good ? parts : null;
    }

    // A request listener for the files below `root`. options: serveFile's, and
    // index (the file of a directory, 'index.html', or false), extensions
    // (tried in turn where there is no such file: ['html']), dotfiles (true to
    // serve what begins with a dot), fallback (a file below the root for paths
    // that name nothing, as single-page apps want). With `next`, what is not
    // here is handed on to it instead of being answered with 404.
    function serveStatic(root, options) {
        options = options || {};
        root = path.resolve(root);
        var index = options.index === undefined ? 'index.html' : options.index;
        var real = null;

        async function find(name) {
            var stat = await fs.promises.stat(name).catch(function() { return null; });
            if (!stat) return null;
            // A link may lead out of the root, which then does not have it.
            real = real || await fs.promises.realpath(root);
            var where = await fs.promises.realpath(name).catch(function() { return null; });
            if (where === null || (where !== real && where.indexOf(real.endsWith(path.sep) ? real : real + path.sep) !== 0)) return null;
            return stat;
        }

        async function answer(req, res, next) {
            function missing(status, headers) {
                if (typeof next === 'function') { next(); return; }
                plain(req, res, status, headers);
            }
            if (req.method !== 'GET' && req.method !== 'HEAD') { missing(405, { Allow: 'GET, HEAD' }); return; }
            var parts = partsOf(req.url);
            if (!parts || (!options.dotfiles && parts.some(function(p) { return p[0] === '.' && p !== '.well-known'; }))) { missing(404); return; }
            var name = path.join.apply(path, [root].concat(parts)), stat = await find(name);
            var where = String(req.url).split(/[?#]/)[0], slash = where.endsWith('/');
            if (stat && stat.isDirectory()) {
                var page = index ? path.join(name, index) : null, inside = page && await find(page);
                if (inside && inside.isFile()) {
                    if (!slash && parts.length) {
                        // (Never "//host", which would be another place.)
                        var query = String(req.url).slice(where.length);
                        plain(req, res, 301, { Location: '/' + parts.map(encodeURIComponent).join('/') + '/' + query });
                        return;
                    }
                    name = page;
                    stat = inside;
                } else {
                    stat = null;
                }
            } else if (stat && slash) {
                stat = null;
            }
            for (var i = 0; !stat && !slash && parts.length && i < (options.extensions || []).length; i++) {
                var other = name + '.' + options.extensions[i], s = await find(other);
                if (s && s.isFile()) { name = other; stat = s; }
            }
            if (!stat && options.fallback) {
                name = path.join(root, options.fallback);
                stat = await find(name);
            }
            if (!stat || !stat.isFile()) { missing(404); return; }
            await serveFile(req, res, name, Object.assign({}, options, { root: undefined }));
        }

        return function(req, res, next) {
            return answer(req, res, next).catch(function(e) {
                if (typeof next === 'function') { next(e); return; }
                if (res.headersSent) res.destroy();
                else plain(req, res, 500);
            });
        };
    }

    // ── Server-sent events ───────────────────────────────────────────────────

    // options: retry (milliseconds the client waits before it connects again),
    // heartbeat (milliseconds between comments that keep the connection from
    // being given up, 15000; 0 for none), headers, compress (true, or
    // compress's options). Answers { send(event), comment(text), close(),
    // closed, lastEventId, onclose }.
    function eventStream(req, res, options) {
        options = options || {};
        Object.keys(options.headers || {}).forEach(function(k) { res.setHeader(k, options.headers[k]); });
        res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
        setIfMissing(res, 'Cache-Control', 'no-cache');
        setIfMissing(res, 'X-Accel-Buffering', 'no');   // (nginx holds it back otherwise)
        if (options.compress) {
            compress(req, res, Object.assign({ threshold: 0, filter: function() { return true; } }, options.compress === true ? {} : options.compress));
        }
        res.statusCode = 200;
        var timer = null;
        var stream = { closed: false, lastEventId: req.headers['last-event-id'] || '', onclose: null };

        function put(text) {
            if (stream.closed) return false;
            var room = res.write(text);
            if (res.flush) res.flush();
            return room;
        }
        function lines(name, text) {
            return String(text).split(/\r\n|\r|\n/).map(function(line) { return name + ': ' + line + '\n'; }).join('');
        }
        function gone() {
            if (stream.closed) return;
            stream.closed = true;
            clearInterval(timer);
            if (typeof stream.onclose === 'function') stream.onclose();
        }

        // A string is the data of a plain message; data that is no string goes as
        // JSON. False while the client reads slower than events are sent.
        stream.send = function(event) {
            var e = event !== null && typeof event === 'object' ? event : { data: event }, text = '';
            if (e.event !== undefined) {
                if (/[\r\n]/.test(e.event)) throw new TypeError('an event\'s name is one line');
                text += 'event: ' + e.event + '\n';
            }
            if (e.id !== undefined) {
                if (/[\r\n\0]/.test(e.id)) throw new TypeError('an event\'s id is one line');
                text += 'id: ' + e.id + '\n';
            }
            if (e.retry !== undefined) text += 'retry: ' + Math.max(0, Math.floor(e.retry)) + '\n';
            if (e.data !== undefined) text += lines('data', typeof e.data === 'string' ? e.data : JSON.stringify(e.data));
            return put(text + '\n');
        };
        stream.comment = function(text) { return put(lines('', text === undefined ? '' : text) + '\n'); };
        stream.close = function() {
            if (stream.closed) return;
            res.end();
            gone();
        };

        res.on('close', gone);
        put(options.retry !== undefined ? 'retry: ' + Math.max(0, Math.floor(options.retry)) + '\n\n' : ':\n\n');
        var beat = options.heartbeat === undefined ? 15000 : options.heartbeat;
        if (beat > 0) {
            timer = setInterval(function() { put(':\n\n'); }, beat);
            if (timer && typeof timer.unref === 'function') timer.unref();
        }
        return stream;
    }

    globalThis.__brokit_modules['http-serve'] = {
        compress: compress, serveFile: serveFile, serveStatic: serveStatic, send: send, eventStream: eventStream,
        chooseEncoding: chooseEncoding, parseRange: parseRange, precondition: precondition, etag: function(body) {
            var b = typeof body === 'string' ? Buffer.from(body) : body;
            return etagOf(new Uint8Array(b.buffer, b.byteOffset, b.byteLength));
        }, contentType: typeOf
    };
})();
