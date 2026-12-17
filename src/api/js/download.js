// require('download'): one file from an http(s) URL to disk, on a native
// thread (download.cpp), so the bytes never pass through JavaScript.
//
//   const download = require('download');   // also require('download').download
//   const r = await download(url, dest, {
//       headers,      // an object, a Headers, or [name, value] pairs
//       sha256,       // expected digest (hex): a mismatch rejects, code 'integrity'
//       size,         // expected byte count: a mismatch rejects, code 'integrity'
//       resume,       // default true: continue from `<dest>.part` with a Range request
//       retries,      // default 4: dropped connections, stalls, 408/429/5xx
//       signal,       // AbortSignal: stops it, the .part file stays for a resume
//       onProgress,   // ({ done, total }) => ..., total 0 while unknown
//   });
//   // r: { path, bytes, sha256, status, url }   (url: the last one, after redirects)
//
// A rejection carries `code`: 'http' (a 4xx; `status` says which),
// 'network' (retries used up), 'integrity', 'io', ERR_ACCESS_DENIED (the access
// gate refused the URL, a redirect, or dest), or the signal's reason.
(function() {
    'use strict';

    var native = globalThis.__brokit_download;
    var POLL_MS = 50;

    function flattenHeaders(h) {
        if (!h) return undefined;
        var out = [];
        if (typeof Headers === 'function' && h instanceof Headers) {
            h.forEach(function(value, name) { out.push(name, String(value)); });
            return out;
        }
        if (Array.isArray(h)) {
            for (var i = 0; i < h.length; i++) {
                if (Array.isArray(h[i]) && h[i].length >= 2) out.push(String(h[i][0]), String(h[i][1]));
            }
            return out;
        }
        var keys = Object.keys(h);
        for (var k = 0; k < keys.length; k++) out.push(keys[k], String(h[keys[k]]));
        return out;
    }

    function abortReason(signal) {
        if (signal && signal.reason !== undefined) return signal.reason;
        if (typeof DOMException === 'function') return new DOMException('The download was aborted', 'AbortError');
        var e = new Error('The download was aborted');
        e.name = 'AbortError';
        return e;
    }

    function download(url, dest, opts) {
        opts = opts || {};
        var signal = opts.signal;
        return new Promise(function(resolve, reject) {
            if (signal && signal.aborted) { reject(abortReason(signal)); return; }
            var id;
            try {
                id = native.start(String(url), String(dest), {
                    headers: flattenHeaders(opts.headers),
                    sha256: opts.sha256 ? String(opts.sha256) : undefined,
                    size: typeof opts.size === 'number' ? opts.size : undefined,
                    resume: opts.resume,
                    retries: opts.retries,
                });
            } catch (e) {
                reject(e);
                return;
            }

            var lastDone = -1;
            var lastTotal = -1;
            var thrown;
            var hasThrown = false;
            function onAbort() { native.cancel(id); }
            if (signal) signal.addEventListener('abort', onAbort);

            function tick() {
                var p = native.poll(id);
                if (!p) {
                    if (signal) signal.removeEventListener('abort', onAbort);
                    reject(new Error('download: the transfer was lost (the page was reset)'));
                    return;
                }
                if (typeof opts.onProgress === 'function' && !hasThrown &&
                    (p.done !== lastDone || p.total !== lastTotal)) {
                    lastDone = p.done;
                    lastTotal = p.total;
                    try {
                        opts.onProgress({ done: p.done, total: p.total });
                    } catch (e) {
                        // A throw from onProgress stops the download and is its rejection.
                        thrown = e;
                        hasThrown = true;
                        native.cancel(id);
                    }
                }
                if (p.state === 'running') {
                    setTimeout(tick, POLL_MS);
                    return;
                }
                if (signal) signal.removeEventListener('abort', onAbort);
                if (hasThrown) { reject(thrown); return; }
                if (p.state === 'done') {
                    resolve({ path: p.path, bytes: p.bytes, sha256: p.sha256, status: p.status, url: p.url });
                } else if (p.state === 'cancelled') {
                    reject(abortReason(signal));
                } else {
                    var err = new Error('download: ' + p.error);
                    err.code = p.code;
                    if (p.status) err.status = p.status;
                    err.url = String(url);
                    reject(err);
                }
            }
            tick();
        });
    }

    download.download = download;
    globalThis.__brokit_modules = globalThis.__brokit_modules || {};
    globalThis.__brokit_modules['download'] = download;
})();
