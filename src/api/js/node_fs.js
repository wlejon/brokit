// The parts of fs fewer programs use: opendir, links, cp in the background,
// watchFile, exists, vectored reads and writes, promises.watch.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var fs = globalThis.__brokit_fs;
    var promises = fs.promises;
    var toPath = fs.__toPath;

    function attempt(fn) {
        return new Promise(function(resolve) { resolve(fn()); });
    }
    // The callback form of a promise's function; the promise, with none given.
    function callbackOf(fn) {
        return function() {
            var args = Array.prototype.slice.call(arguments);
            var cb = typeof args[args.length - 1] === 'function' ? args.pop() : null;
            var p = fn.apply(null, args);
            if (!cb) return p;
            p.then(function(v) { node.tick(cb, null, v); }, function(err) { node.tick(cb, err); });
        };
    }

    // ── Links ────────────────────────────────────────────────────────────────

    fs.readlinkSync = function(path, options) {
        var text = globalThis.__brokit_fs_readlinkSync(toPath(path));
        var encoding = typeof options === 'string' ? options : options && options.encoding;
        return encoding === 'buffer' ? globalThis.Buffer.from(text) : text;
    };
    fs.linkSync = function(from, to) { globalThis.__brokit_fs_linkSync(toPath(from), toPath(to)); };
    promises.readlink = function(path, options) { return attempt(function() { return fs.readlinkSync(path, options); }); };
    promises.link = function(from, to) { return attempt(function() { fs.linkSync(from, to); }); };
    fs.readlink = callbackOf(promises.readlink);
    fs.link = callbackOf(promises.link);

    // ── The volume a path is on ──────────────────────────────────────────────

    function StatFs(numbers, big) {
        ['type', 'bsize', 'blocks', 'bfree', 'bavail', 'files', 'ffree'].forEach(function(name, i) {
            this[name] = big ? BigInt(numbers[i]) : Number(numbers[i]);
        }, this);
    }
    fs.StatFs = StatFs;
    fs.statfsSync = function(path, options) {
        return new StatFs(globalThis.__brokit_fs_statfs(toPath(path)), !!(options && options.bigint));
    };
    promises.statfs = function(path, options) { return attempt(function() { return fs.statfsSync(path, options); }); };
    fs.statfs = callbackOf(promises.statfs);

    // ── Directories ──────────────────────────────────────────────────────────

    class Dir {
        #entries; #at = 0; #closed = false;
        constructor(path, entries) {
            this.path = path;
            this.#entries = entries;
        }
        #check() {
            if (this.#closed) throw node.error(Error, 'ERR_DIR_CLOSED', 'Directory handle was closed');
        }
        readSync() {
            this.#check();
            return this.#at < this.#entries.length ? this.#entries[this.#at++] : null;
        }
        read(cb) {
            var self = this, p = attempt(function() { return self.readSync(); });
            if (typeof cb !== 'function') return p;
            p.then(function(v) { cb(null, v); }, cb);
        }
        closeSync() { this.#check(); this.#closed = true; }
        close(cb) {
            var self = this, p = attempt(function() { self.closeSync(); });
            if (typeof cb !== 'function') return p;
            p.then(function() { cb(null); }, cb);
        }
        async *[Symbol.asyncIterator]() {
            try {
                for (var e = this.readSync(); e !== null; e = this.readSync()) yield e;
            } finally {
                if (!this.#closed) this.closeSync();
            }
        }
    }
    fs.Dir = Dir;
    fs.opendirSync = function(path, options) {
        return new Dir(toPath(path), fs.readdirSync(path, { withFileTypes: true, recursive: !!(options && options.recursive) }));
    };
    promises.opendir = async function(path, options) {
        var entries = await promises.readdir(path, { withFileTypes: true, recursive: !!(options && options.recursive) });
        return new Dir(toPath(path), entries);
    };
    fs.opendir = callbackOf(promises.opendir);

    fs.exists = function(path, cb) {
        node.needFunction('cb', cb);
        var there = false;
        try { there = fs.existsSync(path); } catch (e) { /* it is not a path */ }
        node.tick(cb, there);
    };
    fs.exists[Symbol.for('nodejs.util.promisify.custom')] = function(path) {
        return new Promise(function(resolve) { fs.exists(path, resolve); });
    };

    // ── cp ───────────────────────────────────────────────────────────────────

    // A file (its parent directories made), or a directory tree with
    // { recursive: true }. force (default true) overwrites a file that exists;
    // with force false it is left, or with errorOnExist throws EEXIST.
    fs.cpSync = function(from, to, options) {
        copySync(toPath(from), toPath(to), options || {});
    };

    function copySync(from, to, o) {
        if (o.filter && !o.filter(from, to)) return;
        var path = globalThis.__brokit_path;
        var force = o.force !== false, stat = fs.statSync(from);
        if (stat.isDirectory()) {
            if (!o.recursive) {
                throw node.error(Error, 'ERR_FS_EISDIR', "cpSync: '" + from + "' is a directory (pass { recursive: true })");
            }
            fs.mkdirSync(to, { recursive: true });
            fs.readdirSync(from).forEach(function(name) { copySync(path.join(from, name), path.join(to, name), o); });
            return;
        }
        if (!force && fs.existsSync(to)) {
            if (o.errorOnExist) throw node.error(Error, 'EEXIST', "cpSync: '" + to + "' exists");
            return;
        }
        fs.mkdirSync(path.dirname(to), { recursive: true });
        fs.copyFileSync(from, to);
        if (o.preserveTimestamps) fs.utimesSync(to, stat.atime, stat.mtime);
    }

    promises.cp = async function(from, to, options) {
        var o = Object.assign({ force: true, recursive: false, errorOnExist: false, preserveTimestamps: false }, options);
        await copy(toPath(from), toPath(to), o);
    };

    async function copy(from, to, o) {
        if (o.filter && !(await o.filter(from, to))) return;
        var path = globalThis.__brokit_path;
        var stat = await (o.dereference ? promises.stat(from) : promises.lstat(from));
        if (stat.isDirectory()) {
            if (!o.recursive) {
                throw node.error(Error, 'ERR_FS_EISDIR', 'Recursive option not enabled, cannot copy a directory: cp ' + from);
            }
            var inside = path.relative(path.resolve(from), path.resolve(to));
            if (inside === '' || (inside.slice(0, 2) !== '..' && !path.isAbsolute(inside))) {
                throw node.error(Error, 'ERR_FS_CP_EINVAL', 'Cannot copy ' + from + ' to a subdirectory of self ' + to);
            }
            await promises.mkdir(to, { recursive: true });
            var names = await promises.readdir(from);
            for (var i = 0; i < names.length; i++) await copy(path.join(from, names[i]), path.join(to, names[i]), o);
            return;
        }
        var there = await promises.lstat(to).then(function() { return true; }, function() { return false; });
        if (there && !o.force) {
            if (o.errorOnExist) throw node.error(Error, 'ERR_FS_CP_EEXIST', 'Target already exists: cp ' + to);
            return;
        }
        await promises.mkdir(path.dirname(to), { recursive: true });
        if (stat.isSymbolicLink()) {
            var target = await promises.readlink(from);
            if (!o.verbatimSymlinks) target = path.resolve(path.dirname(from), target);
            if (there) await promises.unlink(to);
            await promises.symlink(target, to);
            return;
        }
        await promises.copyFile(from, to);
        if (o.preserveTimestamps) await promises.utimes(to, stat.atime, stat.mtime);
    }
    fs.cp = callbackOf(promises.cp);

    // ── Reading and writing several buffers ──────────────────────────────────

    function each(buffers, position, one) {
        if (!Array.isArray(buffers)) throw node.badArg('buffers', 'an instance of ArrayBufferView[]', buffers);
        var total = 0;
        for (var i = 0; i < buffers.length; i++) {
            var n = one(buffers[i], typeof position === 'number' ? position + total : null);
            total += n;
            if (n < buffers[i].byteLength) break;
        }
        return total;
    }
    fs.readvSync = function(fd, buffers, position) {
        return each(buffers, position, function(b, at) { return fs.readSync(fd, b, 0, b.byteLength, at); });
    };
    fs.writevSync = function(fd, buffers, position) {
        return each(buffers, position, function(b, at) { return fs.writeSync(fd, b, 0, b.byteLength, at); });
    };
    ['readv', 'writev'].forEach(function(name) {
        fs[name] = function(fd, buffers, position, cb) {
            if (typeof position === 'function') { cb = position; position = null; }
            attempt(function() { return fs[name + 'Sync'](fd, buffers, position); }).then(
                function(n) { cb(null, n, buffers); }, function(err) { cb(err); });
        };
    });

    // ── Watching ─────────────────────────────────────────────────────────────

    var EventEmitter = node('events');
    var polled = Object.create(null);

    class StatWatcher extends EventEmitter {
        constructor(path, interval) {
            super();
            this.last = look(path);
            var self = this;
            this.timer = setInterval(function() {
                var now = look(path), was = self.last;
                if (now.mtimeMs === was.mtimeMs && now.size === was.size && now.mode === was.mode) return;
                self.last = now;
                self.emit('change', now, was);
            }, interval);
        }
        stop() { clearInterval(this.timer); this.emit('stop'); }
        ref() { return this; }
        unref() { return this; }
    }
    function look(path) {
        return fs.statSync(path, { throwIfNoEntry: false }) || new fs.Stats({ size: 0, mode: 0, mtimeMs: 0 });
    }

    fs.watchFile = function(path, options, listener) {
        if (typeof options === 'function') { listener = options; options = {}; }
        node.needFunction('listener', listener);
        path = globalThis.__brokit_path.resolve(toPath(path));
        var w = polled[path] || (polled[path] = new StatWatcher(path, (options && options.interval) || 5007));
        w.on('change', listener);
        return w;
    };
    fs.unwatchFile = function(path, listener) {
        path = globalThis.__brokit_path.resolve(toPath(path));
        var w = polled[path];
        if (!w) return;
        if (listener) w.removeListener('change', listener);
        else w.removeAllListeners('change');
        if (w.listenerCount('change') === 0) {
            w.stop();
            delete polled[path];
        }
    };

    promises.watch = async function*(path, options) {
        var watcher = fs.watch(path, options), signal = options && options.signal;
        try {
            for await (var args of EventEmitter.on(watcher, 'change', { signal: signal, close: ['close'] })) {
                yield { eventType: args[0], filename: args[1] };
            }
        } finally {
            watcher.close();
        }
    };
    promises.constants = fs.constants;

    // ── glob ─────────────────────────────────────────────────────────────────

    // Every path below `cwd` that one of the patterns fits, and what `exclude`
    // (patterns, or a function) does not. `list` reads a directory's entries.
    function globbing(patterns, options) {
        var path = globalThis.__brokit_path, o = options || {};
        patterns = (Array.isArray(patterns) ? patterns : [patterns]).map(function(p) {
            if (typeof p !== 'string') throw node.badArg('pattern', 'of type string or an instance of Array', p);
            return p.replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        });
        var cwd = path.resolve(o.cwd === undefined ? '.' : toPath(o.cwd)), exclude = o.exclude;
        var fits = function(name, list) { return list.some(function(p) { return path.matchesGlob(name, p); }); };
        // Patterns with a root look from there; the others from cwd. Each start
        // is as deep as a pattern is plain, so that no more is read than needed.
        var starts = Object.create(null);
        patterns.forEach(function(p) {
            var parts = p.split('/'), plain = [];
            while (parts.length > 1 && !/[*?[\]{}()!+@]/.test(parts[0])) plain.push(parts.shift());
            var from = plain.join('/') + (plain.length === 1 && (plain[0] === '' || /:$/.test(plain[0])) ? '/' : '');
            (starts[from] || (starts[from] = [])).push({ pattern: parts.join('/'), deep: parts.indexOf('**') >= 0 ? Infinity : parts.length });
        });
        return {
            starts: Object.keys(starts), withFileTypes: !!o.withFileTypes, seen: new Set(),
            real: function(start, dir) { return path.resolve(cwd, start ? start.replace(/\/$/, '') + '/' + dir : dir || '.'); },
            // What of a directory's entries is wanted: [[path], [directory to look in]].
            sort: function(start, dir, entries) {
                var found = [], inside = [], self = this, rules = starts[start];
                entries.forEach(function(entry) {
                    var below = dir ? dir + '/' + entry.name : entry.name, whole = start ? start.replace(/\/$/, '') + '/' + below : below;
                    var shown = whole.split('/').join(path.sep);
                    if (typeof exclude === 'function' ? exclude(self.withFileTypes ? entry : shown) : Array.isArray(exclude) && fits(whole, exclude)) return;
                    if (fits(below, rules.map(function(r) { return r.pattern; })) && !self.seen.has(whole)) {
                        self.seen.add(whole);
                        found.push(self.withFileTypes ? entry : shown);
                    }
                    if (entry.isDirectory() && rules.some(function(r) { return r.deep > below.split('/').length; })) inside.push(below);
                });
                return [found, inside];
            }
        };
    }
    fs.globSync = function(patterns, options) {
        var g = globbing(patterns, options), out = [];
        g.starts.forEach(function(start) {
            (function walk(dir) {
                var entries;
                try { entries = fs.readdirSync(g.real(start, dir),{ withFileTypes: true }); } catch (e) { return; }
                var got = g.sort(start, dir, entries);
                out = out.concat(got[0]);
                got[1].forEach(walk);
            })('');
        });
        return out;
    };
    promises.glob = function(patterns, options) {
        var g = globbing(patterns, options);
        return (async function*() {
            for (var i = 0; i < g.starts.length; i++) {
                var start = g.starts[i], todo = [''];
                while (todo.length) {
                    var dir = todo.shift(), entries;
                    try { entries = await promises.readdir(g.real(start, dir),{ withFileTypes: true }); } catch (e) { continue; }
                    var got = g.sort(start, dir, entries);
                    for (var k = 0; k < got[0].length; k++) yield got[0][k];
                    todo = got[1].concat(todo);
                }
            }
        })();
    };
    fs.glob = function(patterns, options, cb) {
        if (typeof options === 'function') { cb = options; options = undefined; }
        node.needFunction('callback', cb);
        attempt(async function() {
            var out = [];
            for await (var name of promises.glob(patterns, options)) out.push(name);
            return out;
        }).then(function(v) { node.tick(cb, null, v); }, function(err) { node.tick(cb, err); });
    };
})();
