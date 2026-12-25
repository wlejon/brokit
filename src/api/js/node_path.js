// path.posix and path.win32: the path functions of the system this is not
// running on, in JavaScript. The one it is running on stays path itself
// (path.js, native).

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var path = globalThis.__brokit_path;
    var M = globalThis.__brokit_modules;

    function check(value, name) {
        if (typeof value !== 'string') throw node.badArg(name || 'path', 'of type string', value);
        return value;
    }

    function make(windows) {
        var sep = windows ? '\\' : '/';
        var any = windows ? /[\\/]+/ : /\/+/;
        var p = { sep: sep, delimiter: windows ? ';' : ':' };

        function isSep(ch) { return ch === '/' || (windows && ch === '\\'); }

        // What a path starts from: '/', 'C:', 'C:\', '\\server\share\', or ''.
        function rootOf(text) {
            if (!windows) return text.charAt(0) === '/' ? '/' : '';
            var m = /^[\\/]{2}[^\\/]+[\\/]+[^\\/]+[\\/]*/.exec(text);
            if (m) return m[0];
            m = /^[A-Za-z]:[\\/]*/.exec(text);
            if (m) return m[0].slice(0, 3);
            return isSep(text.charAt(0)) ? text.charAt(0) : '';
        }

        function dots(parts, absolute) {
            var out = [];
            parts.forEach(function(part) {
                if (part === '' || part === '.') return;
                if (part === '..') {
                    if (out.length && out[out.length - 1] !== '..') out.pop();
                    else if (!absolute) out.push('..');
                } else {
                    out.push(part);
                }
            });
            return out.join(sep);
        }

        p.isAbsolute = function(text) {
            var root = rootOf(check(text));
            return windows ? /[\\/]$/.test(root) || /^[\\/]{2}/.test(root) : root === '/';
        };

        p.normalize = function(text) {
            check(text);
            if (text === '') return '.';
            var root = rootOf(text), rest = text.slice(root.length);
            var absolute = p.isAbsolute(text);
            var body = dots(rest.split(any), absolute);
            var head = windows ? root.replace(/\//g, '\\') : root;
            if (windows && /^\\\\/.test(head)) head = '\\\\' + head.slice(2).split(/\\+/).filter(Boolean).join('\\') + '\\';
            if (body === '' && !absolute) body = '.';
            if (body !== '' && body !== '.' && isSep(text.charAt(text.length - 1))) body += sep;
            if (body === '.' && isSep(text.charAt(text.length - 1)) && head === '') body += sep;
            return head + body;
        };

        p.join = function() {
            var parts = Array.prototype.filter.call(arguments, function(a) { return check(a) !== ''; });
            if (!parts.length) return '.';
            var joined = parts.join(sep);
            // (Only a first part written so is a server's name.)
            if (windows && !/^[\\/]{2}[^\\/]/.test(parts[0])) joined = joined.replace(/^[\\/]{2,}/, '\\');
            return p.normalize(joined);
        };

        p.resolve = function() {
            var out = '', drive = '';
            for (var i = arguments.length - 1; i >= -1; i--) {
                var part = i >= 0 ? check(arguments[i], 'paths[' + i + ']') : cwd(drive);
                if (part === '') continue;
                var d = windows ? (/^[A-Za-z]:/.exec(part) || [''])[0] : '';
                if (windows && drive && d && d.toLowerCase() !== drive.toLowerCase()) continue;
                if (d && !drive) drive = d;
                if (d) part = part.slice(2);
                out = out === '' ? part : part + sep + out;
                if (p.isAbsolute(part)) {
                    if (!windows || drive || /^[\\/]{2}/.test(part)) break;
                    // Absolute, but of which drive is still open.
                    drive = (/^[A-Za-z]:/.exec(cwd('')) || [''])[0];
                    break;
                }
            }
            var whole = p.normalize(drive + out);
            var root = rootOf(whole);
            return whole.length > root.length && isSep(whole.charAt(whole.length - 1)) ? whole.slice(0, -1) : whole;
        };

        function cwd(drive) {
            var here = globalThis.process.cwd();
            if (!windows) return here.replace(/\\/g, '/').replace(/^[A-Za-z]:/, '');
            if (!/^[A-Za-z]:/.test(here)) return (drive || 'C:') + here.replace(/\//g, '\\');
            return drive && here.slice(0, 2).toLowerCase() !== drive.toLowerCase() ? drive + '\\' : here;
        }

        p.relative = function(from, to) {
            check(from, 'from');
            check(to, 'to');
            from = p.resolve(from);
            to = p.resolve(to);
            function same(a, b) { return windows ? a.toLowerCase() === b.toLowerCase() : a === b; }
            if (same(from, to)) return '';
            if (windows && !same(rootOf(from), rootOf(to))) return to;
            var a = from.split(any).filter(Boolean), b = to.split(any).filter(Boolean), n = 0;
            while (n < a.length && n < b.length && same(a[n], b[n])) n++;
            return a.slice(n).map(function() { return '..'; }).concat(b.slice(n)).join(sep);
        };

        function trimmed(text) {
            var root = rootOf(text), end = text.length;
            while (end > root.length && isSep(text.charAt(end - 1))) end--;
            return text.slice(0, end);
        }
        function lastSep(text, from) {
            for (var i = text.length - 1; i >= from; i--) if (isSep(text.charAt(i))) return i;
            return -1;
        }

        p.dirname = function(text) {
            check(text);
            if (text === '') return '.';
            var root = rootOf(text), whole = trimmed(text), at = lastSep(whole, root.length);
            if (at < 0) return root || '.';
            while (at > root.length && isSep(whole.charAt(at - 1))) at--;
            return whole.slice(0, at) || root;
        };

        p.basename = function(text, suffix) {
            check(text);
            if (suffix !== undefined) check(suffix, 'suffix');
            var whole = trimmed(text), root = rootOf(whole);
            var base = whole.slice(Math.max(root.length, lastSep(whole, root.length) + 1));
            if (suffix && base !== suffix && base.endsWith(suffix)) base = base.slice(0, -suffix.length);
            return base;
        };

        p.extname = function(text) {
            var base = p.basename(text), dot = base.lastIndexOf('.');
            return dot <= 0 || base === '..' ? '' : base.slice(dot);
        };

        p.parse = function(text) {
            check(text);
            var root = rootOf(text), base = p.basename(text), ext = p.extname(text), dir = p.dirname(text);
            if (dir === '.' && root === '' && lastSep(trimmed(text), 0) < 0) dir = '';
            return { root: root, dir: dir, base: base, ext: ext, name: ext ? base.slice(0, -ext.length) : base };
        };

        p.format = function(object) {
            if (object === null || typeof object !== 'object') throw node.badArg('pathObject', 'of type object', object);
            var dir = object.dir || object.root;
            var ext = object.ext ? (object.ext.charAt(0) === '.' ? '' : '.') + object.ext : '';
            var base = object.base || (object.name || '') + ext;
            if (!dir) return base;
            return dir === object.root ? dir + base : dir + sep + base;
        };

        p.toNamespacedPath = function(text) {
            if (!windows || typeof text !== 'string' || text === '') return text;
            var whole = p.resolve(text);
            if (/^\\\\[^?.]/.test(whole)) return '\\\\?\\UNC\\' + whole.slice(2);
            return /^[A-Za-z]:\\/.test(whole) ? '\\\\?\\' + whole : text;
        };

        p.matchesGlob = function(text, pattern) { return globToRegExp(pattern, windows).test(text); };
        return p;
    }

    // `**`, `*`, `?`, `[...]` and `{a,b}`.
    function globToRegExp(pattern, windows) {
        var slash = windows ? '[\\\\/]' : '/', other = windows ? '[^\\\\/]' : '[^/]', out = '', depth = 0;
        for (var i = 0; i < pattern.length; i++) {
            var ch = pattern.charAt(i);
            if (ch === '*' && pattern.charAt(i + 1) === '*') {
                i++;
                if (pattern.charAt(i + 1) === '/') { i++; out += '(?:.*' + slash + ')?'; }
                else out += '.*';
            } else if (ch === '*') out += other + '*';
            else if (ch === '?') out += other;
            else if (ch === '[') {
                var close = pattern.indexOf(']', i + 2);
                if (close < 0) { out += '\\['; continue; }
                out += '[' + pattern.slice(i + 1, close).replace(/^!/, '^').replace(/\\/g, '\\\\') + ']';
                i = close;
            } else if (ch === '{') { depth++; out += '(?:'; }
            else if (ch === '}' && depth) { depth--; out += ')'; }
            else if (ch === ',' && depth) out += '|';
            else if (ch === '/' || (windows && ch === '\\')) out += slash;
            else out += ch.replace(/[\\^$.*+?()[\]{}|]/g, '\\$&');
        }
        return new RegExp('^' + out + '$', windows ? 'i' : '');
    }

    var windows = globalThis.process.platform === 'win32';
    var other = make(!windows), own = make(windows);
    path.matchesGlob = own.matchesGlob;
    path.toNamespacedPath = own.toNamespacedPath;
    path.posix = windows ? other : path;
    path.win32 = windows ? path : other;
    other.posix = path.posix;
    other.win32 = path.win32;
    M['path/posix'] = path.posix;
    M['path/win32'] = path.win32;
})();
