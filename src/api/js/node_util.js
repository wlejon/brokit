// The parts of util fewer programs use: parseArgs, styleText, debuglog, the
// system's error names, MIMEType, parseEnv.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var util = node('util');
    var error = node.error;
    var has = Object.prototype.hasOwnProperty;

    // ── parseArgs ────────────────────────────────────────────────────────────

    function tokensOf(args, options) {
        var shorts = {}, tokens = [], queue = args.slice(), index = -1, grouped = 0;
        Object.keys(options).forEach(function(name) { if (options[name].short) shorts[options[name].short] = name; });
        function takesValue(name) { return has.call(options, name) && options[name].type === 'string'; }
        function isValue(v) { return v !== undefined && (v === '-' || v.charAt(0) !== '-'); }
        while (queue.length) {
            var arg = queue.shift();
            if (grouped > 0) grouped--;
            else index++;
            if (arg === '--') {
                tokens.push({ kind: 'option-terminator', index: index });
                queue.forEach(function(value) { tokens.push({ kind: 'positional', index: ++index, value: value }); });
                break;
            }
            var name, value, inline;
            if (/^-[^-]$/.test(arg)) {
                name = shorts[arg.charAt(1)] || arg.charAt(1);
                value = undefined;
                inline = undefined;
                if (takesValue(name) && isValue(queue[0])) { value = queue.shift(); inline = false; }
                tokens.push({ kind: 'option', name: name, rawName: arg, index: index, value: value, inlineValue: inline });
                if (value !== undefined) index++;
            } else if (/^-[^-]./.test(arg)) {
                var first = shorts[arg.charAt(1)] || arg.charAt(1);
                if (takesValue(first)) {
                    tokens.push({ kind: 'option', name: first, rawName: arg.slice(0, 2), index: index, value: arg.slice(2), inlineValue: true });
                    continue;
                }
                var apart = [];
                for (var i = 1; i < arg.length; i++) {
                    var one = shorts[arg.charAt(i)] || arg.charAt(i);
                    if (!takesValue(one) || i === arg.length - 1) {
                        apart.push('-' + arg.charAt(i));
                    } else {
                        apart.push('-' + arg.slice(i));
                        break;
                    }
                }
                queue = apart.concat(queue);
                grouped = apart.length;   // (they are all of this one argument)
            } else if (/^--[^=]+$/.test(arg)) {
                name = arg.slice(2);
                value = undefined;
                inline = undefined;
                if (takesValue(name) && isValue(queue[0])) { value = queue.shift(); inline = false; }
                tokens.push({ kind: 'option', name: name, rawName: arg, index: index, value: value, inlineValue: inline });
                if (value !== undefined) index++;
            } else if (/^--.+=/.test(arg)) {
                var eq = arg.indexOf('=');
                name = arg.slice(2, eq);
                tokens.push({ kind: 'option', name: name, rawName: '--' + name, index: index, value: arg.slice(eq + 1), inlineValue: true });
            } else {
                tokens.push({ kind: 'positional', index: index, value: arg });
            }
        }
        return tokens;
    }

    util.parseArgs = function(config) {
        config = config || {};
        var options = config.options || {}, strict = config.strict !== false;
        var positionalsOk = config.allowPositionals !== undefined ? config.allowPositionals : !strict;
        var args = config.args ? Array.from(config.args) : globalThis.process.argv.slice(2);
        Object.keys(options).forEach(function(name) {
            var o = options[name];
            if (o.type !== 'string' && o.type !== 'boolean') {
                throw node.badArg('options.' + name + '.type', "one of 'string' or 'boolean'", o.type);
            }
            if (o.short !== undefined && String(o.short).length !== 1) {
                throw node.badValue('options.' + name + '.short', 'must be a single character', o.short);
            }
        });
        var out = { values: Object.create(null), positionals: [] };
        function parseError(code, message) { return error(TypeError, code, message); }
        function store(name, value) {
            if (name === '__proto__') return;
            if (options[name] && options[name].multiple) {
                if (out.values[name]) out.values[name].push(value);
                else out.values[name] = [value];
            } else {
                out.values[name] = value;
            }
        }
        var tokens = tokensOf(args, options);
        tokens.forEach(function(token) {
            if (token.kind === 'positional') {
                if (!positionalsOk) {
                    throw parseError('ERR_PARSE_ARGS_UNEXPECTED_POSITIONAL', "Unexpected argument '" + token.value +
                        "'. This command does not take positional arguments");
                }
                out.positionals.push(token.value);
                return;
            }
            if (token.kind !== 'option') return;
            var name = token.name, known = has.call(options, name);
            if (!known && config.allowNegative && /^no-/.test(name) && has.call(options, name.slice(3)) &&
                options[name.slice(3)].type === 'boolean' && token.value === undefined) {
                store(name.slice(3), false);
                return;
            }
            if (strict) {
                if (!known) {
                    throw parseError('ERR_PARSE_ARGS_UNKNOWN_OPTION', "Unknown option '" + token.rawName + "'" +
                        (positionalsOk ? ". To specify a positional argument starting with a '-', place it at the end of " +
                            "the command after '--', as in '-- \"" + token.rawName + '"' : ''));
                }
                var shown = (options[name].short ? '-' + options[name].short + ', ' : '') + '--' + name;
                if (options[name].type === 'string' && typeof token.value !== 'string') {
                    throw parseError('ERR_PARSE_ARGS_INVALID_OPTION_VALUE', "Option '" + shown + " <value>' argument missing");
                }
                if (options[name].type === 'boolean' && token.value !== undefined) {
                    throw parseError('ERR_PARSE_ARGS_INVALID_OPTION_VALUE', "Option '" + shown + "' does not take an argument");
                }
            }
            store(name, token.value === undefined ? true : token.value);
        });
        Object.keys(options).forEach(function(name) {
            if (options[name].default !== undefined && out.values[name] === undefined) out.values[name] = options[name].default;
        });
        if (config.tokens) out.tokens = tokens;
        return out;
    };

    // ── Small ones ───────────────────────────────────────────────────────────

    util.styleText = function(format, text, options) {
        var formats = Array.isArray(format) ? format : [format];
        var stream = options && options.stream;
        if (options && options.validateStream !== false && stream && !stream.isTTY) return String(text);
        return formats.reduceRight(function(out, name) {
            if (name === 'none') return out;
            var c = util.inspect.colors[name];
            if (!c) throw node.badValue('format', 'must be one of: ' + Object.keys(util.inspect.colors).join(', '), name);
            var open = '\u001b[' + c[0] + 'm', close = '\u001b[' + c[1] + 'm';
            return open + out.split(close).join(close + open) + close;
        }, String(text));
    };

    util.debuglog = function(set, cb) {
        set = String(set).toUpperCase();
        var enabled = String(globalThis.process.env.NODE_DEBUG || '').split(',').some(function(one) {
            return one && new RegExp('^' + one.trim().replace(/[|\\{}()[\]^$+?.]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i').test(set);
        });
        function log() {
            if (!enabled) return;
            console.error(set + ' ' + globalThis.process.pid + ': ' + util.format.apply(null, arguments));
        }
        Object.defineProperty(log, 'enabled', { get: function() { return enabled; } });
        if (typeof cb === 'function') cb(log);
        return log;
    };
    util.debug = util.debuglog;

    // libuv's numbers: the system's own where it has them, below -4000 on
    // Windows.
    var names = {
        E2BIG: 7, EACCES: 13, EADDRINUSE: 98, EADDRNOTAVAIL: 99, EAGAIN: 11, EBADF: 9, EBUSY: 16, ECANCELED: 125,
        ECONNABORTED: 103, ECONNREFUSED: 111, ECONNRESET: 104, EEXIST: 17, EFAULT: 14, EHOSTUNREACH: 113, EINTR: 4,
        EINVAL: 22, EIO: 5, EISCONN: 106, EISDIR: 21, ELOOP: 40, EMFILE: 24, EMSGSIZE: 90, ENAMETOOLONG: 36,
        ENETUNREACH: 101, ENOENT: 2, ENOMEM: 12, ENOSPC: 28, ENOSYS: 38, ENOTCONN: 107, ENOTDIR: 20, ENOTEMPTY: 39,
        ENOTSOCK: 88, ENOTSUP: 95, EPERM: 1, EPIPE: 32, EROFS: 30, ESRCH: 3, ETIMEDOUT: 110, EXDEV: 18
    };
    var windows = {
        E2BIG: 4093, EACCES: 4092, EADDRINUSE: 4091, EADDRNOTAVAIL: 4090, EAGAIN: 4088, EBADF: 4083, EBUSY: 4082,
        ECANCELED: 4081, ECONNABORTED: 4079, ECONNREFUSED: 4078, ECONNRESET: 4077, EEXIST: 4075, EFAULT: 4074,
        EHOSTUNREACH: 4073, EINTR: 4072, EINVAL: 4071, EIO: 4070, EISCONN: 4069, EISDIR: 4068, ELOOP: 4067,
        EMFILE: 4066, EMSGSIZE: 4065, ENAMETOOLONG: 4064, ENETUNREACH: 4062, ENOENT: 4058, ENOMEM: 4057, ENOSPC: 4055,
        ENOSYS: 4054, ENOTCONN: 4053, ENOTDIR: 4052, ENOTEMPTY: 4051, ENOTSOCK: 4050, ENOTSUP: 4049, EPERM: 4048,
        EPIPE: 4047, EROFS: 4043, ESRCH: 4040, ETIMEDOUT: 4039, EXDEV: 4037
    };
    var mac = {
        EADDRINUSE: 48, EADDRNOTAVAIL: 49, EAGAIN: 35, ECANCELED: 89, ECONNABORTED: 53, ECONNREFUSED: 61, ECONNRESET: 54,
        EHOSTUNREACH: 65, EISCONN: 56, ELOOP: 62, EMSGSIZE: 40, ENAMETOOLONG: 63, ENETUNREACH: 51, ENOSYS: 78,
        ENOTCONN: 57, ENOTEMPTY: 66, ENOTSOCK: 38, ENOTSUP: 45, ETIMEDOUT: 60
    };
    var texts = {
        E2BIG: 'argument list too long', EADDRNOTAVAIL: 'address not available', EAGAIN: 'resource temporarily unavailable',
        EBADF: 'bad file descriptor', EBUSY: 'resource busy or locked', ECANCELED: 'operation canceled',
        ECONNABORTED: 'software caused connection abort', EFAULT: 'bad address in system call argument',
        EHOSTUNREACH: 'host is unreachable', EINTR: 'interrupted system call', EIO: 'i/o error',
        EISCONN: 'socket is already connected', ELOOP: 'too many symbolic links encountered', EMSGSIZE: 'message too long',
        ENAMETOOLONG: 'name too long', ENETUNREACH: 'network is unreachable', ENOMEM: 'not enough memory',
        ENOSPC: 'no space left on device', ENOSYS: 'function not implemented', ENOTCONN: 'socket is not connected',
        ENOTSOCK: 'socket operation on non-socket', EROFS: 'read-only file system', ESRCH: 'no such process',
        EXDEV: 'cross-device link not permitted',
        EACCES: 'permission denied', EADDRINUSE: 'address already in use', ECONNREFUSED: 'connection refused',
        ECONNRESET: 'connection reset by peer', EEXIST: 'file already exists', EINVAL: 'invalid argument',
        EISDIR: 'illegal operation on a directory', EMFILE: 'too many open files', ENOENT: 'no such file or directory',
        ENOTDIR: 'not a directory', ENOTEMPTY: 'directory not empty', EPERM: 'operation not permitted',
        EPIPE: 'broken pipe', ETIMEDOUT: 'connection timed out', ENOTSUP: 'operation not supported on socket'
    };
    var platform = globalThis.process.platform;
    var numbers = platform === 'win32' ? windows : platform === 'darwin' ? Object.assign({}, names, mac) : names;

    util.getSystemErrorMap = function() {
        var map = new Map();
        Object.keys(numbers).forEach(function(name) { map.set(-numbers[name], [name, texts[name] || name]); });
        return map;
    };
    util.getSystemErrorName = function(number) {
        if (typeof number !== 'number') throw node.badArg('err', 'of type number', number);
        return Object.keys(numbers).find(function(name) { return numbers[name] === -number; }) || 'Unknown system error ' + number;
    };
    util.getSystemErrorMessage = function(number) { return texts[util.getSystemErrorName(number)]; };

    util.aborted = function(signal) {
        if (signal.aborted) return Promise.resolve();
        return new Promise(function(resolve) {
            signal.addEventListener('abort', function() { resolve(); }, { once: true });
        });
    };
    util._extend = function(target, source) {
        if (source === null || typeof source !== 'object') return target;
        return Object.assign(target, source);
    };

    // What differs, by the shortest way from one to the other: [1, what only
    // `actual` has], [-1, what only `expected` has], [0, what both have].
    util.diff = function(actual, expected) {
        [['actual', actual], ['expected', expected]].forEach(function(a) {
            if (typeof a[1] !== 'string' && !Array.isArray(a[1])) throw node.badArg(a[0], 'of type string or an instance of Array', a[1]);
        });
        var a = actual, b = expected, n = a.length, m = b.length, trace = [], best = { 1: 0 }, x, y, k, d;
        search: for (d = 0; d <= n + m; d++) {
            trace.push(Object.assign({}, best));
            for (k = -d; k <= d; k += 2) {
                x = k === -d || (k !== d && best[k - 1] < best[k + 1]) ? best[k + 1] : best[k - 1] + 1;
                y = x - k;
                while (x < n && y < m && a[x] === b[y]) { x++; y++; }
                best[k] = x;
                if (x >= n && y >= m) break search;
            }
        }
        var out = [];
        x = n;
        y = m;
        for (; d >= 0; d--) {
            best = trace[d];
            k = x - y;
            var before = k === -d || (k !== d && best[k - 1] < best[k + 1]) ? k + 1 : k - 1;
            var fromX = d === 0 ? 0 : best[before], fromY = d === 0 ? 0 : fromX - before;
            while (x > fromX && y > fromY && a[x - 1] === b[y - 1]) { out.push([0, a[x - 1]]); x--; y--; }
            if (d === 0) break;
            if (x === fromX) out.push([-1, b[--y]]);
            else out.push([1, a[--x]]);
        }
        return out.reverse();
    };

    util.toUSVString =function(text) {
        return String(text).replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '\ufffd');
    };
    util.isArray = Array.isArray;

    util.parseEnv = function(text) {
        var out = {}, line = /^\s*(?:export\s+)?([\w.-]+)\s*=[ \t]*('(?:[^'])*'|"(?:\\"|[^"])*"|`(?:[^`])*`|[^#\r\n]*)?.*$/gm, m;
        text = String(text).replace(/\r\n?/g, '\n');
        while ((m = line.exec(text)) !== null) {
            var value = (m[2] || '').trim(), q = value.charAt(0);
            if ((q === '"' || q === "'" || q === '`') && value.length > 1 && value.charAt(value.length - 1) === q) {
                value = value.slice(1, -1);
                if (q === '"') value = value.replace(/\\n/g, '\n');
            }
            out[m[1]] = value;
        }
        return out;
    };

    // ── MIMEType ─────────────────────────────────────────────────────────────

    var token = /^[!#$%&'*+\-.^_`|~A-Za-z0-9]+$/;

    class MIMEParams {
        #map = new Map();
        get(name) { return this.#map.has(name) ? this.#map.get(name) : null; }
        has(name) { return this.#map.has(name); }
        set(name, value) {
            name = String(name);
            if (!token.test(name)) throw error(TypeError, 'ERR_INVALID_MIME_SYNTAX', 'The MIME syntax for a parameter name in ' + name + ' is invalid');
            this.#map.set(name, String(value));
        }
        delete(name) { this.#map.delete(name); }
        entries() { return this.#map.entries(); }
        keys() { return this.#map.keys(); }
        values() { return this.#map.values(); }
        [Symbol.iterator]() { return this.#map.entries(); }
        toString() {
            return Array.from(this.#map, function(e) {
                return e[0] + '=' + (token.test(e[1]) ? e[1] : '"' + e[1].replace(/(["\\])/g, '\\$1') + '"');
            }).join(';');
        }
        toJSON() { return this.toString(); }
    }

    class MIMEType {
        #type; #subtype; #params = new MIMEParams();
        constructor(input) {
            input = String(input);
            var semi = input.indexOf(';');
            var parts = (semi < 0 ? input : input.slice(0, semi)).trim().split('/');
            if (parts.length !== 2 || !token.test(parts[0]) || !token.test(parts[1])) {
                throw error(TypeError, 'ERR_INVALID_MIME_SYNTAX', 'The MIME syntax for a type in "' + input + '" is invalid');
            }
            this.#type = parts[0].toLowerCase();
            this.#subtype = parts[1].toLowerCase();
            var param = /;\s*([^=;\s]+)=(?:"((?:\\.|[^"\\])*)"|([^;]*))/g, rest = semi < 0 ? '' : input.slice(semi), m;
            while ((m = param.exec(rest)) !== null) {
                var name = m[1].toLowerCase();
                var value = m[2] !== undefined ? m[2].replace(/\\(.)/g, '$1') : m[3].trim();
                if (token.test(name) && value !== '' && !this.#params.has(name)) this.#params.set(name, value);
            }
        }
        get type() { return this.#type; }
        set type(v) { this.#type = String(v).toLowerCase(); }
        get subtype() { return this.#subtype; }
        set subtype(v) { this.#subtype = String(v).toLowerCase(); }
        get essence() { return this.#type + '/' + this.#subtype; }
        get params() { return this.#params; }
        toString() {
            var p = this.#params.toString();
            return this.essence + (p ? ';' + p : '');
        }
        toJSON() { return this.toString(); }
    }
    util.MIMEType = MIMEType;
    util.MIMEParams = MIMEParams;
})();
