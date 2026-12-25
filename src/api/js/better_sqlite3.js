// require('better-sqlite3'): the API of the npm package of that name, over the
// natives node:sqlite has (sqlite.js), for programs written to it. Its own
// addon is not loaded. Not here: table() (virtual tables) and loadExtension().

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    // The natives' flags (sqlite_handles.h).
    var ARRAYS = 1, BIGINTS = 2, PLUCK = 4, EXPAND = 8, BUFFERS = 32, STRICT = 64;

    // ── Errors ───────────────────────────────────────────────────────────────

    // SQLite's result codes by name; what is added to one, times 256, is after it.
    var NAMES = ('OK ERROR INTERNAL PERM ABORT BUSY LOCKED NOMEM READONLY INTERRUPT IOERR CORRUPT NOTFOUND FULL CANTOPEN PROTOCOL EMPTY SCHEMA ' +
        'TOOBIG CONSTRAINT MISMATCH MISUSE NOLFS AUTH FORMAT RANGE NOTADB NOTICE WARNING').split(' ');
    var MORE = {
        ERROR: 'MISSING_COLLSEQ RETRY SNAPSHOT',
        ABORT: '- ROLLBACK',
        BUSY: 'RECOVERY SNAPSHOT TIMEOUT',
        LOCKED: 'SHAREDCACHE VTAB',
        READONLY: 'RECOVERY CANTLOCK ROLLBACK DBMOVED CANTINIT DIRECTORY',
        IOERR: 'READ SHORT_READ WRITE FSYNC DIR_FSYNC TRUNCATE FSTAT UNLOCK RDLOCK DELETE BLOCKED NOMEM ACCESS CHECKRESERVEDLOCK LOCK CLOSE ' +
            'DIR_CLOSE SHMOPEN SHMSIZE SHMLOCK SHMMAP SEEK DELETE_NOENT MMAP GETTEMPPATH CONVPATH VNODE AUTH BEGIN_ATOMIC COMMIT_ATOMIC ' +
            'ROLLBACK_ATOMIC DATA CORRUPTFS IN_PAGE',
        CORRUPT: 'VTAB SEQUENCE INDEX',
        CANTOPEN: 'NOTEMPDIR ISDIR FULLPATH CONVPATH DIRTYWAL SYMLINK',
        CONSTRAINT: 'CHECK COMMITHOOK FOREIGNKEY FUNCTION NOTNULL PRIMARYKEY TRIGGER UNIQUE VTAB ROWID PINNED DATATYPE',
        AUTH: 'USER',
        NOTICE: 'RECOVER_WAL RECOVER_ROLLBACK RBU',
        WARNING: 'AUTOINDEX'
    };
    function codeName(code) {
        var name = NAMES[code & 255];
        if (!name) return 'UNKNOWN_SQLITE_ERROR_' + code;
        var more = code >> 8 && MORE[name] ? MORE[name].split(' ')[(code >> 8) - 1] : undefined;
        return 'SQLITE_' + name + (more && more !== '-' ? '_' + more : '');
    }

    class SqliteError extends Error {
        constructor(message, code) {
            if (typeof code !== 'string') throw new TypeError('Expected second argument to be a string');
            super(String(message));
            this.code = code;
        }
    }
    Object.defineProperty(SqliteError.prototype, 'name', { value: 'SqliteError', writable: true, configurable: true });

    // native(...args), its errors as this package's.
    function ask(name) {
        try {
            return globalThis['__brokit_sqlite_' + name].apply(undefined, Array.prototype.slice.call(arguments, 1));
        } catch (e) {
            if (e && e.code === 'ERR_SQLITE_ERROR' && typeof e.errcode === 'number') throw new SqliteError(e.message, codeName(e.errcode));
            if (e && e.code === 'ERR_INVALID_ARG_TYPE') throw new TypeError('SQLite3 can only bind numbers, strings, bigints, buffers, and null');
            if (e && e.code === 'ERR_INVALID_STATE') throw new TypeError(e.message);
            throw e;
        }
    }

    function isTrue(options, key) {
        if (!(key in options)) return false;
        if (typeof options[key] !== 'boolean') throw new TypeError('Expected the "' + key + '" option to be a boolean');
        return options[key];
    }
    function toggle(value) {
        if (value === undefined) return true;
        if (typeof value !== 'boolean') throw new TypeError('Expected first argument to be a boolean');
        return value;
    }

    // ── Statements ───────────────────────────────────────────────────────────

    var left = typeof globalThis.FinalizationRegistry === 'function'
        ? new globalThis.FinalizationRegistry(function(id) { globalThis.__brokit_sqlite_finalize(id); }) : null;

    class Statement {
        #db; #id; #info; #flags; #bound = null;
        constructor(db, sql) {
            if (typeof sql !== 'string') throw new TypeError('Expected first argument to be a string');
            this.#db = db;
            this.#id = ask('prepare', opened(db), sql, true);
            this.#info = ask('info', this.#id);
            this.#flags = BUFFERS | STRICT | (own(db).bigInts ? BIGINTS : 0);
            if (left) left.register(this, this.#id);
            Object.defineProperties(this, {
                source: { value: sql, enumerable: true },
                reader: { value: this.#info.columns.length > 0, enumerable: true },
                readonly: { value: this.#info.readonly, enumerable: true },
                database: { value: db, enumerable: true }
            });
        }
        // Arrays among the arguments are their values; objects are the named parameters'.
        #values(args) {
            opened(this.#db);
            var values = [], names = null, bound = this.#bound;
            for (var i = 0; i < args.length; i++) {
                var a = args[i];
                if (bound) throw new TypeError('This statement already has bound parameters');
                if (Array.isArray(a)) for (var k = 0; k < a.length; k++) values.push(a[k]);
                else if (a !== null && typeof a === 'object' && !ArrayBuffer.isView(a) && !(a instanceof ArrayBuffer)) {
                    var proto = Object.getPrototypeOf(a);
                    if (proto !== null && Object.getPrototypeOf(proto) !== null) throw new TypeError('SQLite3 can only bind numbers, strings, bigints, buffers, and null');
                    if (names) throw new TypeError('You cannot specify named parameters in two different objects');
                    names = a;
                } else values.push(a);
            }
            if (bound) return bound;
            if (names) values.unshift(names);
            return values;
        }
        #tell(values) {
            var verbose = own(this.#db).verbose;
            if (verbose) verbose(ask('expanded', this.#id, values, this.#flags));
        }
        #needRows() {
            if (!this.reader) throw new TypeError('This statement does not return data. Use run() instead');
        }
        run() {
            if (this.reader) throw new TypeError('This statement returns data. Use get(), all(), or iterate() instead');
            var values = this.#values(arguments);
            this.#tell(values);
            var out = ask('run', this.#id, values, this.#flags);
            out.changes = Number(out.changes);
            return out;
        }
        get() {
            this.#needRows();
            var values = this.#values(arguments);
            this.#tell(values);
            return ask('get', this.#id, values, this.#flags);
        }
        all() {
            this.#needRows();
            var values = this.#values(arguments);
            this.#tell(values);
            return ask('all', this.#id, values, this.#flags);
        }
        iterate() {
            this.#needRows();
            var values = this.#values(arguments), statement = this, id = this.#id, flags = this.#flags, over = false;
            this.#tell(values);
            var run = ask('start', id, values, flags);
            return {
                next: function() {
                    if (over) return { value: undefined, done: true };
                    void statement;     // (kept for as long as its rows are read)
                    over = true;        // (unless there is a row)
                    var row = ask('next', id, run, flags);
                    if (row === undefined) return { value: undefined, done: true };
                    over = false;
                    return { value: row, done: false };
                },
                return: function() {
                    if (!over) { over = true; ask('stop', id, run); }
                    return { value: undefined, done: true };
                },
                [Symbol.iterator]: function() { return this; }
            };
        }
        bind() {
            if (this.#bound) throw new TypeError('The bind() method can only be invoked once per statement object');
            var values = this.#values(arguments);
            ask('expanded', this.#id, values, this.#flags);     // (they fit, or it throws)
            this.#bound = values;
            return this;
        }
        #shape(flag, on) {
            this.#needRows();
            if (toggle(on)) this.#flags = this.#flags & ~(ARRAYS | PLUCK | EXPAND) | flag;
            else this.#flags &= ~flag;
            return this;
        }
        pluck(on) { return this.#shape(PLUCK, on); }
        expand(on) { return this.#shape(EXPAND, on); }
        raw(on) { return this.#shape(ARRAYS, on); }
        safeIntegers(on) {
            this.#flags = toggle(on) ? this.#flags | BIGINTS : this.#flags & ~BIGINTS;
            return this;
        }
        columns() {
            this.#needRows();
            return ask('info', this.#id).columns;
        }
    }

    // ── Databases ────────────────────────────────────────────────────────────

    var inside = new WeakMap();
    function own(db) {
        var o = inside.get(db);
        if (!o) throw new TypeError('Illegal invocation');
        return o;
    }
    function opened(db) {
        var o = own(db);
        if (o.id < 0) throw new TypeError('The database connection is not open');
        return o.id;
    }

    function Database(filename, options) {
        if (new.target === undefined) return new Database(filename, options);
        var bytes = null;
        if (ArrayBuffer.isView(filename)) { bytes = filename; filename = ':memory:'; }
        if (filename === undefined || filename === null) filename = '';
        if (options === undefined || options === null) options = {};
        if (typeof filename !== 'string') throw new TypeError('Expected first argument to be a string');
        if (typeof options !== 'object') throw new TypeError('Expected second argument to be an options object');
        if ('readOnly' in options) throw new TypeError('Misspelled option "readOnly" should be "readonly"');
        var file = filename.trim(), memory = file === '' || file === ':memory:';
        var readonly = isTrue(options, 'readonly'), exists = isTrue(options, 'fileMustExist');
        var timeout = 'timeout' in options ? options.timeout : 5000, verbose = 'verbose' in options ? options.verbose : null;
        if (readonly && memory && !bytes) throw new TypeError('In-memory/temporary databases cannot be readonly');
        if (!Number.isInteger(timeout) || timeout < 0) throw new TypeError('Expected the "timeout" option to be a positive integer');
        if (timeout > 0x7fffffff) throw new RangeError('Option "timeout" cannot be greater than 2147483647');
        if (verbose !== null && verbose !== undefined && typeof verbose !== 'function') throw new TypeError('Expected the "verbose" option to be a function');
        if (!memory && file.indexOf('file:') !== 0 && !node('fs').existsSync(node('path').dirname(file))) {
            throw new TypeError('Cannot open database because the directory does not exist');
        }
        // (Foreign keys are on, as in the package's build of SQLite.)
        var o = { id: ask('open', file, (readonly && !bytes ? 1 : 0) | (exists ? 2 : 0) | 4, timeout), bigInts: false, verbose: verbose || null };
        inside.set(this, o);
        if (bytes) ask('deserialize', o.id, bytes, 'main', readonly);
        Object.defineProperties(this, {
            name: { value: filename, enumerable: true },
            memory: { value: memory, enumerable: true },
            readonly: { value: readonly, enumerable: true },
            open: { get: function() { return o.id >= 0; }, enumerable: true },
            inTransaction: { get: function() { return o.id >= 0 && ask('state', o.id)[0]; }, enumerable: true }
        });
    }

    Database.prototype.prepare = function(sql) { return new Statement(this, sql); };
    Database.prototype.exec = function(sql) {
        if (typeof sql !== 'string') throw new TypeError('Expected first argument to be a string');
        var id = opened(this), verbose = own(this).verbose;
        if (verbose) verbose(sql);
        ask('exec', id, sql);
        return this;
    };
    Database.prototype.close = function() {
        var o = own(this);
        if (o.id >= 0) { ask('close', o.id); o.id = -1; }
        return this;
    };
    Database.prototype.defaultSafeIntegers = function(on) { own(this).bigInts = toggle(on); return this; };
    // (There is nothing it would let through that is stopped otherwise.)
    Database.prototype.unsafeMode = function(on) { toggle(on); own(this); return this; };

    Database.prototype.pragma = function(source, options) {
        if (options === undefined || options === null) options = {};
        if (typeof source !== 'string') throw new TypeError('Expected first argument to be a string');
        if (typeof options !== 'object') throw new TypeError('Expected second argument to be an options object');
        var simple = isTrue(options, 'simple'), id = opened(this), verbose = own(this).verbose;
        var flags = BUFFERS | (own(this).bigInts ? BIGINTS : 0), statement = ask('prepare', id, 'PRAGMA ' + source, true);
        if (verbose) verbose('PRAGMA ' + source);
        try {
            return simple ? ask('get', statement, [], flags | PLUCK) : ask('all', statement, [], flags);
        } finally {
            ask('finalize', statement);
        }
    };

    // fn in a transaction, or in one that has begun, in a savepoint of it.
    Database.prototype.transaction = function(fn) {
        if (typeof fn !== 'function') throw new TypeError('Expected first argument to be a function');
        var db = this;
        function wrapped(begin) {
            return function sqliteTransaction() {
                var nested = db.inTransaction;
                db.exec(nested ? 'SAVEPOINT `\t_bs3.\t`' : begin);
                try {
                    var result = fn.apply(this, arguments);
                    if (result && typeof result.then === 'function') throw new TypeError('Transaction function cannot return a promise');
                    db.exec(nested ? 'RELEASE `\t_bs3.\t`' : 'COMMIT');
                    return result;
                } catch (e) {
                    if (db.inTransaction) {
                        db.exec(nested ? 'ROLLBACK TO `\t_bs3.\t`' : 'ROLLBACK');
                        if (nested) db.exec('RELEASE `\t_bs3.\t`');
                    }
                    throw e;
                }
            };
        }
        var kinds = { default: wrapped('BEGIN'), deferred: wrapped('BEGIN DEFERRED'), immediate: wrapped('BEGIN IMMEDIATE'), exclusive: wrapped('BEGIN EXCLUSIVE') };
        var all = { database: { value: db, enumerable: true } };
        Object.keys(kinds).forEach(function(k) { all[k] = { value: kinds[k] }; });
        Object.keys(kinds).forEach(function(k) { Object.defineProperties(kinds[k], all); });
        return kinds.default;
    };

    function named(name) {
        if (typeof name !== 'string') throw new TypeError('Expected first argument to be a string');
        if (!name) throw new TypeError('User-defined function name cannot be an empty string');
    }
    function kind(options) { return (isTrue(options, 'deterministic') ? 1 : 0) | (isTrue(options, 'directOnly') ? 2 : 0); }
    function reading(db, options) { return BUFFERS | (('safeIntegers' in options ? isTrue(options, 'safeIntegers') : own(db).bigInts) ? BIGINTS : 0); }
    function counted(count) {
        if (count > 100) throw new RangeError('User-defined functions cannot have more than 100 arguments');
        return count;
    }

    Database.prototype.function = function(name, options, fn) {
        if (typeof options === 'function') { fn = options; options = {}; }
        if (options === undefined || options === null) options = {};
        named(name);
        if (typeof fn !== 'function') throw new TypeError('Expected last argument to be a function');
        ask('function', opened(this), name, isTrue(options, 'varargs') ? -1 : counted(fn.length), kind(options), reading(this, options), fn);
        return this;
    };
    Database.prototype.aggregate = function(name, options) {
        if (typeof options !== 'object' || options === null) throw new TypeError('Expected second argument to be an options object');
        named(name);
        ['step', 'inverse', 'result'].forEach(function(key) {
            var fn = options[key];
            if (fn !== undefined && fn !== null && typeof fn !== 'function') throw new TypeError('Expected the "' + key + '" option to be a function');
        });
        if (!options.step) throw new TypeError('Missing required option "step"');
        var count = isTrue(options, 'varargs') ? -1
            : counted(Math.max(0, options.step.length - 1, options.inverse ? options.inverse.length - 1 : 0));
        ask('aggregate', opened(this), name, count, kind(options), reading(this, options), options.start === undefined ? null : options.start,
            options.step, options.inverse || null, options.result || null, true);
        return this;
    };
    Database.prototype.table = function() {
        throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'better-sqlite3: table() is not supported');
    };
    Database.prototype.loadExtension = function() {
        throw node.error(Error, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'better-sqlite3: this SQLite cannot load extensions');
    };

    Database.prototype.serialize = function(options) {
        var name = options && options.attached !== undefined ? options.attached : 'main';
        if (typeof name !== 'string' || !name) throw new TypeError('Expected the "attached" option to be a string');
        return globalThis.Buffer.from(ask('serialize', opened(this), name));
    };
    Database.prototype.backup = async function(filename, options) {
        if (options === undefined || options === null) options = {};
        if (typeof filename !== 'string') throw new TypeError('Expected first argument to be a string');
        filename = filename.trim();
        var name = 'attached' in options ? options.attached : 'main', progress = options.progress;
        if (!filename) throw new TypeError('Backup filename cannot be an empty string');
        if (filename === ':memory:') throw new TypeError('Invalid backup filename ":memory:"');
        if (typeof name !== 'string' || !name) throw new TypeError('Expected the "attached" option to be a string');
        if (progress !== undefined && progress !== null && typeof progress !== 'function') throw new TypeError('Expected the "progress" option to be a function');
        if (!node('fs').existsSync(node('path').dirname(filename))) {
            throw new TypeError('Cannot save backup because the directory does not exist');
        }
        var copy = ask('backup', opened(this), name, filename, 'main'), rate = 100;
        try {
            for (;;) {
                var now = ask('backup_step', copy, rate), at = { totalPages: now[1], remainingPages: now[2] };
                if (now[0]) return at;
                var wanted = progress ? progress(at) : undefined;
                if (wanted !== undefined) {
                    if (typeof wanted !== 'number' || wanted !== wanted) throw new TypeError('Expected progress callback to return a number or undefined');
                    rate = Math.max(0, Math.min(0x7fffffff, Math.round(wanted)));
                }
                await new Promise(function(resolve) { setTimeout(resolve, 0); });
            }
        } finally {
            ask('backup_end', copy);
        }
    };

    Database.SqliteError = SqliteError;
    Database.default = Database;
    globalThis.__brokit_modules['better-sqlite3'] = Database;
})();
