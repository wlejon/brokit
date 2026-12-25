// Node's `url` module, over the URL class (url_class.js).
(function() {
    // Evaluated lazily (per call): url.js installs before process in installAll,
    // so `process` may not exist yet at module-eval time.
    function isWindows() {
        return (typeof process !== 'undefined' && process.platform === 'win32');
    }

    function fileURLToPath(url) {
        var u = (url instanceof URL) ? url : new URL(String(url));
        if (u.protocol !== 'file:') {
            throw new TypeError('The URL must be of scheme file');
        }
        // Decode percent-encoding (e.g. %20 -> space)
        var decoded = decodeURIComponent(u.pathname);
        if (isWindows()) {
            // "/D:/x/y.js" -> "D:/x/y.js" (strip leading slash before a drive letter)
            if (/^\/[a-zA-Z]:(\/|$)/.test(decoded)) {
                decoded = decoded.substring(1);
            }
            decoded = decoded.replace(/\//g, '\\');
        }
        return decoded;
    }

    function pathToFileURL(p) {
        if (typeof p !== 'string') p = String(p);
        if (globalThis.__brokit_path) {
            var folder = /[\\/]$/.test(p);   // (a trailing slash stays)
            p = globalThis.__brokit_path.resolve(p);
            if (folder && !/[\\/]$/.test(p)) p += '/';
        }
        var resultPath;
        if (isWindows()) {
            var normalized = p.replace(/\\/g, '/');
            var driveMatch = normalized.match(/^([a-zA-Z]):(\/.*)?$/);
            if (driveMatch) {
                var rest = driveMatch[2] || '/';
                if (rest.charAt(0) !== '/') rest = '/' + rest;
                resultPath = '/' + driveMatch[1] + ':' + rest;
            } else if (normalized.charAt(0) === '/') {
                resultPath = normalized;
            } else {
                resultPath = '/' + normalized;
            }
        } else {
            resultPath = (p.charAt(0) === '/') ? p : '/' + p;
        }

        // Percent-encode each path segment, preserving '/' separators and a
        // drive-letter colon (e.g. "/D:/x" must stay "/D:/x", not "/D%3A/x").
        var segments = resultPath.split('/');
        for (var i = 0; i < segments.length; i++) {
            if (segments[i] === '') continue;
            segments[i] = encodeURIComponent(segments[i]).replace(/%3A/gi, ':');
        }
        return new URL('file://' + segments.join('/'));
    }

    // (The legacy parse, format and resolve are in node_url.js, loaded when
    // one of them is first read.)
    var web = globalThis.__brokit_web;
    globalThis.__brokit_modules = globalThis.__brokit_modules || {};
    globalThis.__brokit_modules['url'] = {
        URL: globalThis.URL,
        URLSearchParams: globalThis.URLSearchParams,
        fileURLToPath: fileURLToPath,
        pathToFileURL: pathToFileURL,
        // '' for what is no domain
        domainToASCII: function(s) { return web.domainToAscii(String(s)); },
        domainToUnicode: function(s) { return web.domainToUnicode(String(s)); }
    };
})();
