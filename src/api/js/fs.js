(function() {
    // What stat/lstat/fstat and readdir({ withFileTypes }) answer. The kind of
    // entry is kept apart from the fields, where it is not listed.
    function kinds(proto) {
        proto.isFile = function() { return !!this._raw._isFile; };
        proto.isDirectory = function() { return !!this._raw._isDirectory; };
        proto.isSymbolicLink = function() { return !!this._raw._isSymbolicLink; };
        ['isBlockDevice', 'isCharacterDevice', 'isFIFO', 'isSocket'].forEach(function(name) {
            proto[name] = function() { return false; };
        });
    }

    function Stats(raw) {
        var mtimeMs = raw.mtimeMs || 0;
        var mode = raw.mode || 0;
        // (The native side gives the permission bits alone.)
        if ((mode & 0xF000) === 0) mode |= raw._isDirectory ? 0x4000 : raw._isFile ? 0x8000 : raw._isSymbolicLink ? 0xA000 : 0;
        this.mode = mode;
        this.size = raw.size;
        this.atimeMs = raw.atimeMs !== undefined ? raw.atimeMs : mtimeMs;
        this.mtimeMs = mtimeMs;
        this.ctimeMs = raw.ctimeMs !== undefined ? raw.ctimeMs : mtimeMs;
        this.birthtimeMs = raw.birthtimeMs !== undefined ? raw.birthtimeMs : this.ctimeMs;
        Object.defineProperty(this, '_raw', { value: raw });
    }
    kinds(Stats.prototype);
    ['mtime', 'atime', 'ctime', 'birthtime'].forEach(function(name) {
        Object.defineProperty(Stats.prototype, name, {
            get: function() { return new Date(this[name + 'Ms']); }, enumerable: true, configurable: true
        });
    });

    function Dirent(raw, dir) {
        this.name = raw.name;
        this.parentPath = dir;
        this.path = dir;
        Object.defineProperty(this, '_raw', { value: raw });
    }
    kinds(Dirent.prototype);

    function wrapStats(raw) { return new Stats(raw); }

    // A path as Node takes one: a string, a file: URL or a Buffer. (A number
    // is a descriptor, for the calls that take either.)
    function toPath(path) {
        if (typeof path === 'string' || typeof path === 'number') return path;
        if (path instanceof Uint8Array) return new TextDecoder().decode(path);
        if (path && typeof path === 'object' && typeof path.href === 'string' && path.protocol) {
            return globalThis.__brokit_modules.url.fileURLToPath(path);
        }
        var err = new TypeError('The "path" argument must be of type string or an instance of Buffer or URL. Received ' +
            (path === null ? 'null' : typeof path === 'object' ? 'an object' : typeof path));
        err.code = 'ERR_INVALID_ARG_TYPE';
        throw err;
    }

    // Each of `names` in `target` takes its first `count` arguments as paths.
    // `later`: what is wrong with one is the promise's error, not a throw.
    function takePaths(target, names, count, later) {
        names.split(' ').forEach(function(name) {
            var fn = target[name];
            target[name] = function() {
                var args = Array.prototype.slice.call(arguments);
                try {
                    for (var i = 0; i < count; i++) if (typeof args[i] !== 'string') args[i] = toPath(args[i]);
                } catch (err) {
                    if (later) return Promise.reject(err);
                    throw err;
                }
                return fn.apply(this, args);
            };
        });
    }

    function joined(dir, name) { return dir === '' ? name : globalThis.__brokit_path.join(dir, name); }

    // Convert Node timestamp argument (number in Unix seconds, numeric string,
    // or Date object) to Unix epoch seconds (with fractional sub-second precision).
    function toUnixTimestamp(time, name) {
        if (typeof time === 'string') {
            var trimmed = time.trim();
            var num = Number(trimmed);
            if (trimmed !== '' && Number.isFinite(num)) return num;
        } else if (typeof time === 'number') {
            if (Number.isFinite(time)) return time;
        } else if (time instanceof Date || (time && typeof time === 'object' && typeof time.getTime === 'function')) {
            var ms = time.getTime();
            if (Number.isFinite(ms)) return ms / 1000;
        }
        var err = new TypeError(
            'The "' + (name || 'time') + '" argument must be of type number, string, or Date. Received ' + String(time));
        err.code = 'ERR_INVALID_ARG_TYPE';
        throw err;
    }

    function allocBuffer(size) {
        var B = globalThis.Buffer;
        if (typeof B === 'function' && B.alloc) return B.alloc(size);
        return new Uint8Array(size);
    }

    function wrapBuffer(u8) {
        var B = globalThis.Buffer;
        if (typeof B === 'function' && B.from) return B.from(u8.buffer, u8.byteOffset, u8.byteLength);   // the same bytes
        return u8;
    }

    function isBufferLike(v) {
        return Boolean(v && ArrayBuffer.isView(v));
    }

    // ── Sync API ──────────────────────────────────────────────────────────────

    // A read's options and what to make of what it gives, as Node does: a
    // Buffer with no encoding, text in the one named. The native side reads
    // UTF-8 text itself; for any other it gives the bytes, decoded here.
    function reading(options) {
        var enc = encodingOf(options);
        if (!enc) return { ask: options, make: wrapBuffer };
        if (/^utf-?8$/i.test(enc)) return { ask: options, make: function(text) { return text; } };
        var B = globalThis.Buffer;
        if (typeof B === 'function' && !B.isEncoding(enc)) throw new TypeError('Unknown encoding: ' + enc);
        var slice = typeof options === 'object' ? { offset: options.offset, length: options.length } : undefined;
        return { ask: slice, make: function(u8) { return decodeBytes(u8, enc); } };
    }

    function readFileSync(path, options) {
        if (typeof path === 'number') {
            var whole = path === 0 && globalThis.process ? globalThis.process.stdin._readAllSync() : readAll(path, null);
            var enc = encodingOf(options);
            return enc ? decodeBytes(whole, enc) : wrapBuffer(whole);
        }
        var how = reading(options);
        return how.make(globalThis.__brokit_fs_readFileSync(path, how.ask));
    }

    // What an open file holds from `position` on (null: from where it is).
    function readAll(fd, position) {
        var chunks = [], total = 0;
        for (;;) {
            var chunk = new Uint8Array(65536);
            var got = readSync(fd, chunk, 0, chunk.byteLength, position === null ? null : position + total);
            if (got <= 0) break;
            chunks.push(got === chunk.byteLength ? chunk : chunk.subarray(0, got));
            total += got;
        }
        var out = new Uint8Array(total), at = 0;
        for (var i = 0; i < chunks.length; i++) {
            out.set(chunks[i], at);
            at += chunks[i].byteLength;
        }
        return out;
    }

    function readFileSliceSync(path, offset, length) {
        return wrapBuffer(globalThis.__brokit_fs_readFileSliceSync(path, offset, length));
    }

    // A string in another encoding than UTF-8 is written as its bytes.
    function encoded(data, options) {
        var enc = encodingOf(options);
        return typeof data === 'string' && enc && !/^utf-?8$/i.test(enc) ? stringBytes(data, enc) : data;
    }

    // Written through a descriptor: to an open file, or with a flag of the
    // caller's ('wx', 'a').
    function writeThrough(path, data, flag) {
        var fd = typeof path === 'number' ? path : openSync(path, flag);
        try {
            if (typeof data === 'string') data = stringBytes(data);
            for (var at = 0; at < data.byteLength;) {
                var n = writeSync(fd, data, at, data.byteLength - at, null);
                if (n <= 0) break;
                at += n;
            }
        } finally {
            if (fd !== path) closeSync(fd);
        }
    }

    function writeFileSync(path, data, options) {
        data = encoded(data, options);
        var flag = options && options.flag;
        if (typeof path === 'number' || (flag && flag !== 'w')) return writeThrough(path, data, flag);
        return globalThis.__brokit_fs_writeFileSync(path, data);
    }

    function appendFileSync(path, data, options) {
        data = encoded(data, options);
        if (typeof path === 'number') return writeThrough(path, data);
        return globalThis.__brokit_fs_appendFileSync(path, data);
    }

    // stat of what is not there, asked for without a throw, is undefined.
    function statOr(native, path, options) {
        if (!options || options.throwIfNoEntry !== false) return wrapStats(native(path));
        try {
            return wrapStats(native(path));
        } catch (err) {
            if (err.code === 'ENOENT' || err.code === 'ENOTDIR') return undefined;
            throw err;
        }
    }

    function statSync(path, options) {
        return statOr(globalThis.__brokit_fs_statSync, path, options);
    }

    // access(path, mode): there, and writable where that is asked. Who may
    // read or run a file is the system's to say when it is opened.
    function accessError(path, stat, mode) {
        if (!(mode & 2) || (stat.mode & 0x92)) return null;
        var err = new Error("EPERM: operation not permitted, access '" + path + "'");
        err.code = 'EPERM';
        err.syscall = 'access';
        err.path = path;
        return err;
    }

    function accessSync(path, mode) {
        try {
            var stat = statSync(path);
        } catch (err) {
            if (err.syscall === 'stat') {
                err.syscall = 'access';
                err.message = err.message.replace(/, stat '/, ", access '");
            }
            throw err;
        }
        var refused = accessError(path, stat, mode || 0);
        if (refused) throw refused;
    }

    // ── File descriptors ──────────────────────────────────────────────────────
    // readSync(fd, buffer, offset, length, position) is the only way to read
    // part of a file. `position` of null means "continue from the last read",
    // matching Node; a number seeks first.

    function openSync(path, flags, mode) {
        void mode;
        return globalThis.__brokit_fs_openSync(path, flagText(flags));
    }

    // O_RDWR | O_CREAT | ... as the letters for it.
    function flagText(flags) {
        if (flags === undefined || flags === null) return 'r';
        if (typeof flags !== 'number') return ({ 'xw': 'wx', 'xw+': 'wx+', 'xa': 'ax', 'xa+': 'ax+', 'sr': 'rs', 'sr+': 'rs+',
            'as': 'a', 'sa': 'a', 'as+': 'a+', 'sa+': 'a+' })[flags] || flags;
        var both = (flags & 3) === constants.O_RDWR ? '+' : '', x = flags & constants.O_EXCL ? 'x' : '';
        if (flags & constants.O_APPEND) return 'a' + x + both;
        if (flags & constants.O_TRUNC) return 'w' + x + both;
        if (flags & constants.O_CREAT) return 'a' + x + both;   // (made, and what is in it kept)
        return (flags & 3) === 0 ? 'r' : 'r+';
    }

    var system = globalThis.process ? globalThis.process.platform : 'linux';
    var constants = {
        F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1,
        COPYFILE_EXCL: 1, COPYFILE_FICLONE: 2, COPYFILE_FICLONE_FORCE: 4,
        UV_FS_COPYFILE_EXCL: 1, UV_FS_COPYFILE_FICLONE: 2, UV_FS_COPYFILE_FICLONE_FORCE: 4,
        UV_FS_SYMLINK_DIR: 1, UV_FS_SYMLINK_JUNCTION: 2,
        UV_DIRENT_UNKNOWN: 0, UV_DIRENT_FILE: 1, UV_DIRENT_DIR: 2, UV_DIRENT_LINK: 3,
        O_RDONLY: 0, O_WRONLY: 1, O_RDWR: 2,
        O_CREAT: system === 'win32' ? 0x100 : system === 'darwin' ? 0x200 : 0x40,
        O_EXCL: system === 'win32' ? 0x400 : system === 'darwin' ? 0x800 : 0x80,
        O_TRUNC: system === 'win32' ? 0x200 : system === 'darwin' ? 0x400 : 0x200,
        O_APPEND: system === 'linux' ? 0x400 : 8,
        S_IFMT: 0xF000, S_IFREG: 0x8000, S_IFDIR: 0x4000, S_IFCHR: 0x2000, S_IFIFO: 0x1000, S_IFLNK: 0xA000,
        S_IRUSR: 0x100, S_IWUSR: 0x80, S_IXUSR: 0x40, S_IRWXU: 0x1C0
    };

    function readSync(fd, buffer, offset, length, position) {
        if (offset !== null && typeof offset === 'object') {
            // Node's options-object form: readSync(fd, buffer, { offset, length, position })
            var o = offset;
            return globalThis.__brokit_fs_readSync(
                fd, buffer,
                o.offset === undefined ? 0 : o.offset,
                o.length === undefined ? buffer.byteLength : o.length,
                o.position === undefined ? null : o.position);
        }
        return globalThis.__brokit_fs_readSync(
            fd, buffer,
            offset === undefined ? 0 : offset,
            length === undefined ? buffer.byteLength : length,
            position === undefined ? null : position);
    }

    // A string's bytes in a Node encoding (utf8 when none is named), by
    // Buffer's encoders where Buffer is installed.
    function stringBytes(str, encoding) {
        var B = globalThis.Buffer;
        if (typeof B === 'function' && B.from) return B.from(str, encoding || 'utf8');
        var enc = encoding ? String(encoding).toLowerCase() : 'utf8';
        if (enc !== 'utf8' && enc !== 'utf-8') throw new TypeError('Unknown encoding: ' + encoding);
        return new TextEncoder().encode(str);
    }

    function decodeBytes(u8, encoding) {
        var B = globalThis.Buffer;
        if (typeof B === 'function' && B.from) return B.from(u8.buffer, u8.byteOffset, u8.byteLength).toString(encoding);
        return new TextDecoder(encoding || 'utf-8').decode(u8);
    }

    // writeSync(fd, buffer[, offset[, length[, position]]])
    // writeSync(fd, buffer, { offset, length, position })
    // writeSync(fd, string[, position[, encoding]])
    function writeSync(fd, buffer, offset, length, position) {
        if (typeof buffer === 'string') {
            var enc = typeof offset === 'string' ? offset : (typeof length === 'string' ? length : undefined);
            var bytes = stringBytes(buffer, enc);
            return globalThis.__brokit_fs_writeSync(
                fd, bytes, 0, bytes.byteLength,
                typeof offset === 'number' ? offset : null);
        }
        if (buffer === null || typeof buffer !== 'object') {
            throw new TypeError('writeSync: data must be a string, Buffer, TypedArray or DataView');
        }
        if (offset !== null && typeof offset === 'object') {
            var o = offset;
            offset = o.offset;
            length = o.length;
            position = o.position;
        }
        var off = offset === undefined || offset === null ? 0 : offset;
        return globalThis.__brokit_fs_writeSync(
            fd, buffer, off,
            length === undefined || length === null ? buffer.byteLength - off : length,
            position === undefined ? null : position);
    }

    function fsyncSync(fd) {
        globalThis.__brokit_fs_fsyncSync(fd, false);
    }

    function fdatasyncSync(fd) {
        globalThis.__brokit_fs_fsyncSync(fd, true);
    }

    function ftruncateSync(fd, len) {
        globalThis.__brokit_fs_ftruncateSync(fd, len === undefined ? 0 : len);
    }

    function truncateSync(path, len) {
        globalThis.__brokit_fs_truncateSync(path, len === undefined ? 0 : len);
    }

    function utimesSync(path, atime, mtime) {
        var a = toUnixTimestamp(atime, 'atime');
        var m = toUnixTimestamp(mtime, 'mtime');
        globalThis.__brokit_fs_utimesSync(path, a, m, true);
    }

    function lutimesSync(path, atime, mtime) {
        var a = toUnixTimestamp(atime, 'atime');
        var m = toUnixTimestamp(mtime, 'mtime');
        globalThis.__brokit_fs_utimesSync(path, a, m, false);
    }

    function futimesSync(fd, atime, mtime) {
        var a = toUnixTimestamp(atime, 'atime');
        var m = toUnixTimestamp(mtime, 'mtime');
        globalThis.__brokit_fs_futimesSync(fd, a, m);
    }

    function symlinkSync(target, path, type) {
        globalThis.__brokit_fs_symlinkSync(target, path, type);
    }

    function mkdtempSync(prefix) {
        return globalThis.__brokit_fs_mkdtempSync(prefix);
    }

    function fstatSync(fd) {
        return wrapStats(globalThis.__brokit_fs_fstatSync(fd));
    }

    function closeSync(fd) {
        return globalThis.__brokit_fs_closeSync(fd);
    }

    function lstatSync(path, options) {
        return statOr(globalThis.__brokit_fs_lstatSync, path, options);
    }

    function readdirSync(path, options) {
        var types = !!(options && options.withFileTypes);
        if (!options || !options.recursive) {
            var raw = globalThis.__brokit_fs_readdirSync(path, options);
            return types ? raw.map(function(entry) { return new Dirent(entry, path); }) : raw;
        }
        var out = [];
        (function walk(dir) {
            globalThis.__brokit_fs_readdirSync(joined(path, dir), { withFileTypes: true }).forEach(function(entry) {
                var name = joined(dir, entry.name);
                out.push(types ? new Dirent(entry, joined(path, dir)) : name);
                if (entry._isDirectory && !entry._isSymbolicLink) walk(name);
            });
        })('');
        return out;
    }

    async function readdirTree(path, types) {
        var out = [], left = [''];
        while (left.length) {
            var dir = left.shift(), entries = await run('readdir', joined(path, dir), true);
            for (var i = 0; i < entries.length; i++) {
                var name = joined(dir, entries[i].name);
                out.push(types ? new Dirent(entries[i], joined(path, dir)) : name);
                if (entries[i]._isDirectory && !entries[i]._isSymbolicLink) left.push(name);
            }
        }
        return out;
    }

    function existsSync(path) {
        return globalThis.__brokit_fs_existsSync(path);
    }

    function mkdirSync(path, options) {
        return globalThis.__brokit_fs_mkdirSync(path, options);
    }

    function rmdirSync(path) {
        return globalThis.__brokit_fs_rmdirSync(path);
    }

    function rmSync(path, options) {
        return globalThis.__brokit_fs_rmSync(path, options);
    }

    function unlinkSync(path) {
        return globalThis.__brokit_fs_unlinkSync(path);
    }

    function renameSync(oldPath, newPath) {
        return globalThis.__brokit_fs_renameSync(oldPath, newPath);
    }

    function copyFileSync(src, dest) {
        return globalThis.__brokit_fs_copyFileSync(src, dest);
    }

    function chmodSync(path, mode) {
        return globalThis.__brokit_fs_chmodSync(path, mode);
    }

    function realpathSync(path) {
        return globalThis.__brokit_fs_realpathSync(path);
    }

    // ── fs.promises namespace & FileHandle ────────────────────────────────────
    // Asynchronous for real: the I/O runs on brokit's fs threads and the
    // promise settles on this thread at its next frame (fs_async.cpp), so
    // awaiting a slow disk never stalls the page.

    function run(op, a, b, c) {
        return globalThis.__brokit_fs_async(op, a, b, c);
    }

    function encodingOf(options) {
        if (typeof options === 'string') return options;
        if (options && typeof options.encoding === 'string') return options.encoding;
        return '';
    }

    function bytesOf(data) {
        return data;
    }

    function makeEbadf(syscall) {
        var err = new Error('EBADF: bad file descriptor, ' + syscall);
        err.code = 'EBADF';
        err.syscall = syscall;
        return err;
    }

    // Parse read arguments for FileHandle.read and fs.read:
    //   read()
    //   read(options)
    //   read(buffer, options)
    //   read(buffer, offset, length, position)
    function parseReadArgs(buffer, offset, length, position) {
        var buf = buffer;
        var off = offset;
        var len = length;
        var pos = position;

        if (buf === undefined || buf === null) {
            buf = allocBuffer(16384);
            off = 0;
            len = buf.byteLength;
            pos = null;
        } else if (!isBufferLike(buf) && typeof buf === 'object') {
            var opts = buf;
            buf = opts.buffer ? opts.buffer : allocBuffer(16384);
            off = opts.offset !== undefined && opts.offset !== null ? opts.offset : 0;
            len = opts.length !== undefined && opts.length !== null ? opts.length : (buf.byteLength - off);
            pos = opts.position !== undefined ? opts.position : null;
        } else if (off !== null && typeof off === 'object') {
            var o = off;
            off = o.offset !== undefined && o.offset !== null ? o.offset : 0;
            len = o.length !== undefined && o.length !== null ? o.length : (buf.byteLength - off);
            pos = o.position !== undefined ? o.position : null;
        } else {
            off = off === undefined || off === null ? 0 : off;
            len = len === undefined || len === null ? (buf.byteLength - off) : len;
            pos = pos === undefined ? null : pos;
        }
        return { buffer: buf, offset: off, length: len, position: pos };
    }

    function FileHandle(fd, path, flags) {
        this.fd = fd;
        this._path = path;
        this._flags = flags || 'r';
        this._closed = false;
    }

    FileHandle.prototype.read = function(buffer, offset, length, position) {
        if (this._closed || this.fd < 0) return Promise.reject(makeEbadf('read'));
        try {
            var parsed = parseReadArgs(buffer, offset, length, position);
            var bytesRead = readSync(this.fd, parsed.buffer, parsed.offset, parsed.length, parsed.position);
            return Promise.resolve({ bytesRead: bytesRead, buffer: parsed.buffer });
        } catch (err) {
            return Promise.reject(err);
        }
    };

    FileHandle.prototype.write = function(buffer, offset, length, position) {
        if (this._closed || this.fd < 0) return Promise.reject(makeEbadf('write'));
        try {
            var bytesWritten = writeSync(this.fd, buffer, offset, length, position);
            return Promise.resolve({ bytesWritten: bytesWritten, buffer: buffer });
        } catch (err) {
            return Promise.reject(err);
        }
    };

    FileHandle.prototype.readFile = function(options) {
        if (this._closed || this.fd < 0) return Promise.reject(makeEbadf('read'));
        try {
            var out = readAll(this.fd, 0);
            var enc = encodingOf(options);
            if (enc) {
                return Promise.resolve(decodeBytes(out, enc));
            }
            return Promise.resolve(wrapBuffer(out));
        } catch (err) {
            return Promise.reject(err);
        }
    };

    FileHandle.prototype.writeFile = function(data, options) {
        if (this._closed || this.fd < 0) return Promise.reject(makeEbadf('write'));
        try {
            var isAppend = this._flags.indexOf('a') === 0;
            if (!isAppend) {
                ftruncateSync(this.fd, 0);
            }
            if (typeof data === 'string') {
                writeSync(this.fd, data, isAppend ? null : 0, encodingOf(options) || 'utf8');
            } else {
                var b = bytesOf(data);
                writeSync(this.fd, b, 0, b.byteLength, isAppend ? null : 0);
            }
            return Promise.resolve(undefined);
        } catch (err) {
            return Promise.reject(err);
        }
    };

    FileHandle.prototype.appendFile = function(data, options) {
        if (this._closed || this.fd < 0) return Promise.reject(makeEbadf('write'));
        try {
            var st = fstatSync(this.fd);
            var endPos = st.size || 0;
            if (typeof data === 'string') {
                writeSync(this.fd, data, endPos, encodingOf(options) || 'utf8');
            } else {
                var b = bytesOf(data);
                writeSync(this.fd, b, 0, b.byteLength, endPos);
            }
            return Promise.resolve(undefined);
        } catch (err) {
            return Promise.reject(err);
        }
    };

    FileHandle.prototype.stat = function(options) {
        void options;
        if (this._closed || this.fd < 0) return Promise.reject(makeEbadf('fstat'));
        return run('fstat', this.fd).then(wrapStats);
    };

    FileHandle.prototype.truncate = function(len) {
        if (this._closed || this.fd < 0) return Promise.reject(makeEbadf('ftruncate'));
        return run('ftruncate', this.fd, len === undefined ? 0 : len);
    };

    FileHandle.prototype.datasync = function() {
        if (this._closed || this.fd < 0) return Promise.reject(makeEbadf('fdatasync'));
        return run('fdatasync', this.fd);
    };

    FileHandle.prototype.sync = function() {
        if (this._closed || this.fd < 0) return Promise.reject(makeEbadf('fsync'));
        return run('fsync', this.fd);
    };

    FileHandle.prototype.utimes = function(atime, mtime) {
        if (this._closed || this.fd < 0) return Promise.reject(makeEbadf('futime'));
        try {
            var a = toUnixTimestamp(atime, 'atime');
            var m = toUnixTimestamp(mtime, 'mtime');
            return run('futimes', this.fd, a, m);
        } catch (err) {
            return Promise.reject(err);
        }
    };

    FileHandle.prototype.close = function() {
        if (this._closed) return Promise.resolve(undefined);
        var fd = this.fd;
        this._closed = true;
        this.fd = -1;
        try {
            closeSync(fd);
            return Promise.resolve(undefined);
        } catch (err) {
            return Promise.reject(err);
        }
    };

    FileHandle.prototype.chmod = function(mode) { return promises.chmod(this._path, mode); };
    FileHandle.prototype.readv = function(buffers, position) {
        var fd = this.fd;
        return new Promise(function(resolve) {
            resolve({ bytesRead: globalThis.__brokit_fs.readvSync(fd, buffers, position), buffers: buffers });
        });
    };
    FileHandle.prototype.writev = function(buffers, position) {
        var fd = this.fd;
        return new Promise(function(resolve) {
            resolve({ bytesWritten: globalThis.__brokit_fs.writevSync(fd, buffers, position), buffers: buffers });
        });
    };
    FileHandle.prototype.createReadStream = function(options) {
        return new globalThis.__brokit_fs.ReadStream(undefined, Object.assign({}, options, { fd: this }));
    };
    FileHandle.prototype.createWriteStream = function(options) {
        return new globalThis.__brokit_fs.WriteStream(undefined, Object.assign({}, options, { fd: this }));
    };
    FileHandle.prototype.readLines = function(options) {
        return globalThis.__brokit_modules.readline.createInterface({ input: this.createReadStream(options), crlfDelay: Infinity });
    };
    FileHandle.prototype.readableWebStream = function() {
        return globalThis.__brokit_modules.stream.Readable.toWeb(this.createReadStream({ autoClose: false }));
    };

    if (typeof Symbol === 'function') {
        if (!Symbol.asyncDispose) {
            try { Symbol.asyncDispose = Symbol.for('Symbol.asyncDispose'); } catch (e) {}
        }
        if (Symbol.asyncDispose) {
            FileHandle.prototype[Symbol.asyncDispose] = function() {
                return this.close();
            };
        }
    }

    function openFileHandle(path, flags, mode) {
        var f = flags === undefined ? 'r' : flags;
        try {
            var fd = openSync(path, f, mode);
            return Promise.resolve(new FileHandle(fd, path, f));
        } catch (err) {
            return Promise.reject(err);
        }
    }

    var promises = {
        open:       openFileHandle,
        readFile:   function(path, options) {
            try { var how = reading(options); return run('readFile', path, how.ask).then(how.make); } catch (err) { return Promise.reject(err); }
        },
        writeFile:  function(path, data, options) {
            var flag = options && options.flag;
            if (options && options.signal && options.signal.aborted) return Promise.reject(options.signal.reason);
            if (path instanceof FileHandle) return path.writeFile(data, options);
            if (data !== null && typeof data === 'object' && !ArrayBuffer.isView(data) && !(data instanceof ArrayBuffer)) {
                return writeParts(path, data, options);
            }
            try {
                data = encoded(data, options);
                if (typeof path === 'number' || (flag && flag !== 'w')) return Promise.resolve(writeThrough(path, data, flag));
            } catch (err) {
                return Promise.reject(err);
            }
            return run('writeFile', path, bytesOf(data));
        },
        appendFile: function(path, data, options) {
            if (path instanceof FileHandle) return path.appendFile(data, options);
            try { return run('appendFile', path, bytesOf(encoded(data, options))); } catch (err) { return Promise.reject(err); }
        },
        stat:       function(path) { return run('stat', path).then(wrapStats); },
        lstat:      function(path) { return run('lstat', path).then(wrapStats); },
        readdir:    function(path, options) {
            var types = !!(options && options.withFileTypes);
            if (options && options.recursive) return readdirTree(path, types);
            return run('readdir', path, types).then(function(raw) {
                return types ? raw.map(function(entry) { return new Dirent(entry, path); }) : raw;
            });
        },
        mkdir:      function(path, options) { return run('mkdir', path, !!(options && options.recursive)); },
        rmdir:      function(path) { return run('rmdir', path); },
        rm:         function(path, options) {
            return run('rm', path, !!(options && options.recursive), !!(options && options.force));
        },
        unlink:     function(path) { return run('unlink', path); },
        rename:     function(from, to) { return run('rename', from, to); },
        copyFile:   function(from, to) { return run('copyFile', from, to); },
        realpath:   function(path) { return run('realpath', path); },
        access:     function(path, mode) {
            if (!(mode & 2)) return run('access', path);
            return run('stat', path).then(function(raw) {
                var refused = accessError(path, wrapStats(raw), mode);
                if (refused) throw refused;
            });
        },
        mkdtemp:    function(prefix) { return run('mkdtemp', prefix); },
        truncate:   function(path, len) { return run('truncate', path, len === undefined ? 0 : len); },
        symlink:    function(target, path, type) { return run('symlink', target, path, type); },
        utimes:     function(path, atime, mtime) {
            try {
                var a = toUnixTimestamp(atime, 'atime');
                var m = toUnixTimestamp(mtime, 'mtime');
                return run('utimes', path, a, m);
            } catch (err) {
                return Promise.reject(err);
            }
        },
        lutimes:    function(path, atime, mtime) {
            try {
                var a = toUnixTimestamp(atime, 'atime');
                var m = toUnixTimestamp(mtime, 'mtime');
                return run('lutimes', path, a, m);
            } catch (err) {
                return Promise.reject(err);
            }
        },
        // chmod is a metadata write with nothing to wait on.
        chmod:      function(path, mode) {
            try { return Promise.resolve(chmodSync(path, mode)); } catch (err) { return Promise.reject(err); }
        },
        FileHandle: FileHandle
    };

    // writeFile of a stream or another iterable, a piece at a time.
    async function writeParts(path, parts, options) {
        var fd = openSync(path, (options && options.flag) || 'w');
        try {
            for await (var part of parts) writeThrough(fd, encoded(part, options));
        } finally {
            closeSync(fd);
        }
    }

    var readWhole = promises.readFile;
    promises.readFile = function(path, options) {
        if (path instanceof FileHandle) return path.readFile(options);
        if (typeof path !== 'number') return readWhole(path, options);
        try { return Promise.resolve(readFileSync(path, options)); } catch (err) { return Promise.reject(err); }
    };
    // (readFile and the writers look at a FileHandle first, themselves)
    ['readFile', 'writeFile', 'appendFile'].forEach(function(name) {
        var fn = promises[name];
        promises[name] = function(path, a, b) {
            try {
                if (!(path instanceof FileHandle)) path = toPath(path);
            } catch (err) {
                return Promise.reject(err);
            }
            return fn(path, a, b);
        };
    });
    takePaths(promises, 'open stat lstat readdir mkdir rmdir rm unlink realpath access truncate utimes lutimes chmod mkdtemp', 1, true);
    takePaths(promises, 'rename copyFile symlink', 2, true);

    // ── Callback functions: fs.readFile(path, enc, callback) ──────────────────
    // The callback runs later, never inside the call, as in Node; without a
    // callback the promise is returned.

    function wrapAsync(promiseFn) {
        return function() {
            var args = Array.prototype.slice.call(arguments);
            var callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;
            var p = promiseFn.apply(null, args);
            if (!callback) return p;
            p.then(function(v) { callback(null, v); }, function(err) { callback(err); });
        };
    }

    function openAsync(path, flags, mode) {
        try {
            return Promise.resolve(openSync(toPath(path), flags, mode));
        } catch (err) {
            return Promise.reject(err);
        }
    }

    function closeAsync(fd) {
        try {
            return Promise.resolve(closeSync(fd));
        } catch (err) {
            return Promise.reject(err);
        }
    }

    // fs.read(fd, buffer, offset, length, position, callback), (fd, buffer,
    // options, callback), (fd, options, callback), or (fd, callback):
    // callback(err, bytesRead, buffer).
    function read(fd) {
        var args = Array.prototype.slice.call(arguments, 1);
        var callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;
        var p;
        try {
            var parsed = parseReadArgs(args[0], args[1], args[2], args[3]);
            var bytesRead = readSync(fd, parsed.buffer, parsed.offset, parsed.length, parsed.position);
            p = Promise.resolve({ bytesRead: bytesRead, buffer: parsed.buffer });
        } catch (err) {
            p = Promise.reject(err);
        }
        if (!callback) return p;
        p.then(function(r) { callback(null, r.bytesRead, r.buffer); }, function(err) { callback(err); });
    }

    // fs.write(fd, buffer, offset, length, position, callback), (fd, buffer,
    // options, callback) or (fd, string, position, encoding, callback):
    // callback(err, bytesWritten, data). A write lands in the fd's stream
    // buffer, so it runs in the call; the callback still runs later.
    function write(fd, data) {
        var args = Array.prototype.slice.call(arguments);
        var callback = typeof args[args.length - 1] === 'function' ? args.pop() : null;
        var p;
        try {
            p = Promise.resolve(writeSync.apply(null, args));
        } catch (err) {
            p = Promise.reject(err);
        }
        if (!callback) return p;
        p.then(function(n) { callback(null, n, data); }, function(err) { callback(err); });
    }

    // fsync / fdatasync / fstat / ftruncate / futimes: the stream's buffer
    // reaches the OS in the call, the disk operation runs on the fs threads.
    function fsyncAsync(fd) { return run('fsync', fd); }
    function fdatasyncAsync(fd) { return run('fdatasync', fd); }
    function fstatAsync(fd) { return run('fstat', fd).then(wrapStats); }
    function ftruncateAsync(fd, len) { return run('ftruncate', fd, len === undefined ? 0 : len); }
    function futimesAsync(fd, atime, mtime) {
        try {
            var a = toUnixTimestamp(atime, 'atime');
            var m = toUnixTimestamp(mtime, 'mtime');
            return run('futimes', fd, a, m);
        } catch (err) {
            return Promise.reject(err);
        }
    }

    // ── Main fs object ────────────────────────────────────────────────────────

    var fs = {
        // Sync
        readFileSync:       readFileSync,
        readFileSliceSync:  readFileSliceSync,
        writeFileSync:      writeFileSync,
        appendFileSync:  appendFileSync,
        statSync:        statSync,
        lstatSync:       lstatSync,
        readdirSync:     readdirSync,
        existsSync:      existsSync,
        mkdirSync:       mkdirSync,
        rmdirSync:       rmdirSync,
        rmSync:          rmSync,
        unlinkSync:      unlinkSync,
        renameSync:      renameSync,
        copyFileSync:    copyFileSync,
        chmodSync:       chmodSync,
        realpathSync:    realpathSync,
        utimesSync:      utimesSync,
        lutimesSync:     lutimesSync,
        truncateSync:    truncateSync,
        symlinkSync:     symlinkSync,

        // File descriptors
        openSync:        openSync,
        readSync:        readSync,
        writeSync:       writeSync,
        fstatSync:       fstatSync,
        closeSync:       closeSync,
        fsyncSync:       fsyncSync,
        fdatasyncSync:   fdatasyncSync,
        ftruncateSync:   ftruncateSync,
        futimesSync:     futimesSync,
        mkdtempSync:     mkdtempSync,
        open:            wrapAsync(openAsync),
        close:           wrapAsync(closeAsync),
        read:            read,
        write:           write,
        fstat:           wrapAsync(fstatAsync),
        ftruncate:       wrapAsync(ftruncateAsync),
        futimes:         wrapAsync(futimesAsync),
        fsync:           wrapAsync(fsyncAsync),
        fdatasync:       wrapAsync(fdatasyncAsync),

        // Async (callback or Promise)
        readFile:    wrapAsync(promises.readFile),
        writeFile:   wrapAsync(promises.writeFile),
        appendFile:  wrapAsync(promises.appendFile),
        stat:        wrapAsync(promises.stat),
        lstat:       wrapAsync(promises.lstat),
        readdir:     wrapAsync(promises.readdir),
        mkdir:       wrapAsync(promises.mkdir),
        rmdir:       wrapAsync(promises.rmdir),
        rm:          wrapAsync(promises.rm),
        unlink:      wrapAsync(promises.unlink),
        rename:      wrapAsync(promises.rename),
        copyFile:    wrapAsync(promises.copyFile),
        chmod:       wrapAsync(promises.chmod),
        realpath:    wrapAsync(promises.realpath),
        mkdtemp:     wrapAsync(promises.mkdtemp),
        utimes:      wrapAsync(promises.utimes),
        lutimes:     wrapAsync(promises.lutimes),
        truncate:    wrapAsync(promises.truncate),
        symlink:     wrapAsync(promises.symlink),
        access:      wrapAsync(promises.access),
        accessSync:  accessSync,

        // Promises namespace
        promises: promises,

        Stats: Stats,
        Dirent: Dirent,
        constants: constants,
        F_OK: 0, R_OK: 4, W_OK: 2, X_OK: 1
    };
    takePaths(fs, 'readFileSync writeFileSync appendFileSync statSync lstatSync readdirSync mkdirSync rmdirSync rmSync ' +
        'unlinkSync chmodSync realpathSync utimesSync lutimesSync truncateSync openSync mkdtempSync accessSync', 1);
    takePaths(fs, 'renameSync copyFileSync symlinkSync', 2);
    fs.existsSync = function(path) {
        try { return existsSync(toPath(path)); } catch (err) { return false; }
    };
    fs.realpath.native = fs.realpath;
    fs.realpathSync.native = fs.realpathSync;
    Object.defineProperty(fs, '__toPath', { value: toPath });

    // Expose on globalThis
    globalThis.__brokit_fs = fs;
})();
