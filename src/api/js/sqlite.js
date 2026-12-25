// Node's `node:sqlite` over the natives of sqlite.cpp, sqlite_statement.cpp,
// sqlite_function.cpp and sqlite_backup.cpp.
//
// Where it is more lenient than Node: true and false are 1 and 0, undefined is
// NULL, and named parameters a statement does not have are left out unless
// they were said to matter. db.transaction(fn) is brokit's own.

(function() {
    'use strict';

    // The natives' flags (sqlite_handles.h).
    var ARRAYS = 1, BIGINTS = 2, EXACT = 16, NO_BARE = 128;

    function bad(code, message, Type) {
        var err = new (Type || Error)(message);
        err.code = code;
        return err;
    }
    function badType(name, expected) { return bad('ERR_INVALID_ARG_TYPE', 'The "' + name + '" argument must be ' + expected + '.', TypeError); }
    function flag(options, name, otherwise) {
        var v = options[name];
        if (v === undefined) return otherwise;
        if (typeof v !== 'boolean') throw badType('options.' + name, 'a boolean');
        return v;
    }
    function optionsOf(options) {
        if (options === undefined) return {};
        if (options === null || typeof options !== 'object') throw badType('options', 'an object');
        return options;
    }

    // ── Statements ───────────────────────────────────────────────────────────

    var left = typeof globalThis.FinalizationRegistry === 'function'
        ? new globalThis.FinalizationRegistry(function(id) { globalThis.__brokit_sqlite_finalize(id); }) : null;

    function StatementSync(db, sql, options) {
        if (!(db instanceof DatabaseSync)) throw bad('ERR_ILLEGAL_CONSTRUCTOR', 'Illegal constructor', TypeError);
        var own = {
            db: db, id: globalThis.__brokit_sqlite_prepare(open(db), sql, false), last: [], unknown: options.unknown,
            flags: EXACT | (options.arrays ? ARRAYS : 0) | (options.bigInts ? BIGINTS : 0) | (options.bare ? 0 : NO_BARE)
        };
        Object.defineProperty(this, '_own', { value: own });
        this.sourceSQL = sql;
        if (left) left.register(this, own.id);
    }

    function given(statement, args) {
        var own = statement._own;
        if (!own.db.isOpen) throw bad('ERR_INVALID_STATE', 'Database is not open');
        own.last = Array.prototype.slice.call(args);
        var names = own.last[0];
        if (!own.unknown && names !== null && typeof names === 'object' && !ArrayBuffer.isView(names) && !(names instanceof ArrayBuffer)) {
            var known = globalThis.__brokit_sqlite_info(own.id).parameters;
            Object.keys(names).forEach(function(name) {
                if (known.some(function(k) { return k !== null && (k === name || k.slice(1) === name); })) return;
                throw bad('ERR_INVALID_STATE', "Unknown named parameter '" + name + "'");
            });
        }
        return own.last;
    }

    StatementSync.prototype.run = function() { return globalThis.__brokit_sqlite_run(this._own.id, given(this, arguments), this._own.flags); };
    StatementSync.prototype.get = function() { return globalThis.__brokit_sqlite_get(this._own.id, given(this, arguments), this._own.flags); };
    StatementSync.prototype.all = function() { return globalThis.__brokit_sqlite_all(this._own.id, given(this, arguments), this._own.flags); };
    StatementSync.prototype.iterate = function() {
        var own = this._own, statement = this, run = globalThis.__brokit_sqlite_start(own.id, given(this, arguments), own.flags), over = false;
        var iterator = Object.create(typeof globalThis.Iterator === 'function' ? globalThis.Iterator.prototype : Object.prototype);
        iterator.next = function() {
            if (over) return { done: true, value: null };
            void statement;     // (kept for as long as its rows are read)
            var row;
            try {
                row = globalThis.__brokit_sqlite_next(own.id, run, own.flags);
            } catch (e) {
                over = true;
                throw e;
            }
            if (row === undefined) { over = true; return { done: true, value: null }; }
            return { done: false, value: row };
        };
        iterator.return = function() {
            if (!over) { over = true; globalThis.__brokit_sqlite_stop(own.id, run); }
            return { done: true, value: null };
        };
        iterator[Symbol.iterator] = function() { return iterator; };
        return iterator;
    };
    StatementSync.prototype.columns = function() { return globalThis.__brokit_sqlite_info(this._own.id).columns; };
    Object.defineProperty(StatementSync.prototype, 'expandedSQL', {
        get: function() { return globalThis.__brokit_sqlite_expanded(this._own.id, this._own.last, this._own.flags); }, configurable: true
    });
    function setter(name, change) {
        StatementSync.prototype[name] = function(enabled) {
            if (typeof enabled !== 'boolean') throw badType('enabled', 'a boolean');
            change(this._own, enabled);
        };
    }
    setter('setReadBigInts', function(own, on) { own.flags = on ? own.flags | BIGINTS : own.flags & ~BIGINTS; });
    setter('setReturnArrays', function(own, on) { own.flags = on ? own.flags | ARRAYS : own.flags & ~ARRAYS; });
    setter('setAllowBareNamedParameters', function(own, on) { own.flags = on ? own.flags & ~NO_BARE : own.flags | NO_BARE; });
    setter('setAllowUnknownNamedParameters', function(own, on) { own.unknown = on; });

    // ── Databases ────────────────────────────────────────────────────────────

    // The number of an open database.
    function open(db) {
        if (!db.isOpen) throw bad('ERR_INVALID_STATE', 'Database is not open');
        return db._id;
    }

    function DatabaseSync(path, options) {
        if (!(this instanceof DatabaseSync)) return new DatabaseSync(path, options);
        options = optionsOf(options);
        if (path === undefined || path === null) path = ':memory:';
        else if (typeof path === 'object' && typeof path.href === 'string') path = globalThis.__brokit_node('url').fileURLToPath(path);
        else if (ArrayBuffer.isView(path)) path = globalThis.Buffer.from(path.buffer, path.byteOffset, path.byteLength).toString();
        path = String(path);
        if (path.indexOf('\0') >= 0) throw badType('path', 'a string without null bytes');
        if (flag(options, 'allowExtension', false)) throw noExtensions();
        var timeout = options.timeout === undefined ? 5000 : options.timeout;
        if (!Number.isInteger(timeout)) throw badType('options.timeout', 'an integer');
        var settings = {
            path: path, timeout: timeout,
            flags: (flag(options, 'readOnly', false) ? 1 : 0) | (flag(options, 'enableForeignKeyConstraints', true) ? 4 : 0) |
                (flag(options, 'enableDoubleQuotedStringLiterals', false) ? 8 : 0) | (flag(options, 'defensive', false) ? 16 : 0),
            statements: {
                bigInts: flag(options, 'readBigInts', false), arrays: flag(options, 'returnArrays', false),
                bare: flag(options, 'allowBareNamedParameters', true), unknown: flag(options, 'allowUnknownNamedParameters', true)
            }
        };
        Object.defineProperty(this, '_settings', { value: settings });
        Object.defineProperty(this, '_id', { value: -1, writable: true });
        if (flag(options, 'open', true)) this.open();
    }

    function noExtensions() { return bad('ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'This SQLite cannot load extensions'); }

    Object.defineProperties(DatabaseSync.prototype, {
        isOpen: { get: function() { return this._id >= 0; }, configurable: true, enumerable: true },
        isTransaction: { get: function() { return globalThis.__brokit_sqlite_state(open(this))[0]; }, configurable: true, enumerable: true }
    });
    DatabaseSync.prototype.open = function() {
        if (this.isOpen) throw bad('ERR_INVALID_STATE', 'database is already open');
        this._id = globalThis.__brokit_sqlite_open(this._settings.path, this._settings.flags, this._settings.timeout);
    };
    // (Closed already: nothing to do.)
    DatabaseSync.prototype.close = function() {
        if (!this.isOpen) return;
        globalThis.__brokit_sqlite_close(this._id);
        this._id = -1;
    };
    if (Symbol.dispose) DatabaseSync.prototype[Symbol.dispose] = DatabaseSync.prototype.close;

    DatabaseSync.prototype.exec = function(sql) { globalThis.__brokit_sqlite_exec(open(this), String(sql)); };
    DatabaseSync.prototype.prepare = function(sql, options) {
        open(this);
        if (typeof sql !== 'string' || !sql.trim()) throw badType('sql', 'a string with a statement');
        options = optionsOf(options);
        var usual = this._settings.statements;
        return new StatementSync(this, sql, {
            bigInts: flag(options, 'readBigInts', usual.bigInts), arrays: flag(options, 'returnArrays', usual.arrays),
            bare: flag(options, 'allowBareNamedParameters', usual.bare), unknown: flag(options, 'allowUnknownNamedParameters', usual.unknown)
        });
    };
    DatabaseSync.prototype.location = function(name) { return globalThis.__brokit_sqlite_location(open(this), name === undefined ? 'main' : String(name)); };

    function kind(options) { return (flag(options, 'deterministic', false) ? 1 : 0) | (flag(options, 'directOnly', false) ? 2 : 0); }
    function reading(options) { return EXACT | (flag(options, 'useBigIntArguments', false) ? BIGINTS : 0); }

    DatabaseSync.prototype.function = function(name, options, fn) {
        if (typeof name !== 'string') throw badType('name', 'a string');
        if (typeof options === 'function') { fn = options; options = {}; }
        if (typeof fn !== 'function') throw badType('function', 'a function');
        options = optionsOf(options);
        globalThis.__brokit_sqlite_function(open(this), name, flag(options, 'varargs', false) ? -1 : fn.length, kind(options), reading(options), fn);
    };
    DatabaseSync.prototype.aggregate = function(name, options) {
        if (typeof name !== 'string') throw badType('name', 'a string');
        if (options === null || typeof options !== 'object') throw badType('options', 'an object');
        if (options.start === undefined) throw badType('options.start', 'a function or a primitive value');
        if (typeof options.step !== 'function') throw badType('options.step', 'a function');
        ['inverse', 'result'].forEach(function(key) {
            if (options[key] !== undefined && typeof options[key] !== 'function') throw badType('options.' + key, 'a function');
        });
        // (The first argument of a step is the value so far.)
        var count = flag(options, 'varargs', false) ? -1 : Math.max(0, options.step.length - 1, options.inverse ? options.inverse.length - 1 : 0);
        globalThis.__brokit_sqlite_aggregate(open(this), name, count, kind(options), reading(options),
            options.start, options.step, options.inverse || null, options.result || null, false);
    };
    DatabaseSync.prototype.setAuthorizer = function(fn) {
        if (fn !== null && typeof fn !== 'function') throw badType('callback', 'a function or null');
        globalThis.__brokit_sqlite_authorizer(open(this), fn);
    };
    DatabaseSync.prototype.serialize = function(name) {
        return new Uint8Array(globalThis.__brokit_sqlite_serialize(open(this), name === undefined ? 'main' : String(name)));
    };
    DatabaseSync.prototype.deserialize = function(bytes, options) {
        if (!(bytes instanceof Uint8Array)) throw badType('buffer', 'an instance of Uint8Array');
        globalThis.__brokit_sqlite_deserialize(open(this), bytes, optionsOf(options).dbName || 'main', false);
    };
    DatabaseSync.prototype.enableLoadExtension = function(allow) { if (allow) throw noExtensions(); };
    DatabaseSync.prototype.loadExtension = function() { throw noExtensions(); };

    // fn, in a transaction that is undone when it throws.
    DatabaseSync.prototype.transaction = function(fn) {
        if (typeof fn !== 'function') throw new TypeError('transaction() expects a function');
        var self = this;
        return function() {
            self.exec('BEGIN IMMEDIATE');
            try {
                var res = fn.apply(this, arguments);
                self.exec('COMMIT');
                return res;
            } catch (e) {
                try { self.exec('ROLLBACK'); } catch (_) {}
                throw e;
            }
        };
    };

    // ── backup() ─────────────────────────────────────────────────────────────

    function backup(db, path, options) {
        if (!(db instanceof DatabaseSync)) throw badType('sourceDb', 'an instance of DatabaseSync');
        if (path !== null && typeof path === 'object' && typeof path.href === 'string') path = globalThis.__brokit_node('url').fileURLToPath(path);
        if (typeof path !== 'string') throw badType('path', 'a string or an instance of URL');
        options = optionsOf(options);
        var rate = options.rate === undefined ? 100 : options.rate;
        if (!Number.isInteger(rate)) throw badType('options.rate', 'an integer');
        if (options.progress !== undefined && typeof options.progress !== 'function') throw badType('options.progress', 'a function');
        var id = open(db);
        return new Promise(function(resolve, reject) {
            var copy = globalThis.__brokit_sqlite_backup(id, options.source || 'main', path, options.target || 'main');
            (function step() {
                try {
                    var now = globalThis.__brokit_sqlite_backup_step(copy, rate);
                    if (now[0]) {
                        globalThis.__brokit_sqlite_backup_end(copy);
                        resolve(now[1]);
                        return;
                    }
                    if (options.progress) options.progress({ totalPages: now[1], remainingPages: now[2] });
                    setTimeout(step, 0);
                } catch (e) {
                    globalThis.__brokit_sqlite_backup_end(copy);
                    reject(e);
                }
            })();
        });
    }

    // ── The module ───────────────────────────────────────────────────────────

    // What an authorizer answers, and what it is asked about.
    var constants = { SQLITE_OK: 0, SQLITE_DENY: 1, SQLITE_IGNORE: 2 };
    ['COPY', 'CREATE_INDEX', 'CREATE_TABLE', 'CREATE_TEMP_INDEX', 'CREATE_TEMP_TABLE', 'CREATE_TEMP_TRIGGER', 'CREATE_TEMP_VIEW',
        'CREATE_TRIGGER', 'CREATE_VIEW', 'DELETE', 'DROP_INDEX', 'DROP_TABLE', 'DROP_TEMP_INDEX', 'DROP_TEMP_TABLE', 'DROP_TEMP_TRIGGER',
        'DROP_TEMP_VIEW', 'DROP_TRIGGER', 'DROP_VIEW', 'INSERT', 'PRAGMA', 'READ', 'SELECT', 'TRANSACTION', 'UPDATE', 'ATTACH', 'DETACH',
        'ALTER_TABLE', 'REINDEX', 'ANALYZE', 'CREATE_VTABLE', 'DROP_VTABLE', 'FUNCTION', 'SAVEPOINT', 'RECURSIVE'
    ].forEach(function(name, i) { constants['SQLITE_' + name] = i; });

    globalThis.__brokit_modules = globalThis.__brokit_modules || {};
    globalThis.__brokit_modules['sqlite'] = {
        DatabaseSync: DatabaseSync, Database: DatabaseSync, StatementSync: StatementSync, backup: backup, constants: constants
    };
})();
