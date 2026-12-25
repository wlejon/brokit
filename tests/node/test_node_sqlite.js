// node:sqlite past run, get and all (tests/js/test_sqlite.js has those), and
// better-sqlite3's API.

const fs = require('fs');
const net = require('net');
const sqlite = require('node:sqlite');
const Database = require('better-sqlite3');

let finished = false;
const alive = net.createServer().listen(0, '127.0.0.1');
globalThis.__test_onDone = () => assert(finished, 'every part of the test ran');

function thrown(fn) {
    try { fn(); return null; } catch (e) { return e; }
}
function gone(file) { for (const end of ['', '-wal', '-shm']) fs.rmSync(file + end, { force: true }); }

// ── node:sqlite ──
{
    const db = new sqlite.DatabaseSync(':memory:');
    db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, name TEXT UNIQUE, n INTEGER); INSERT INTO t VALUES (1, \'a\', 10), (2, \'b\', 20), (3, \'c\', 9007199254740993)');
    const twice = thrown(() => db.exec("INSERT INTO t VALUES (4, 'a', 0)"));
    assertEqual([twice.code, twice.errcode, twice.message], ['ERR_SQLITE_ERROR', 2067, 'UNIQUE constraint failed: t.name'], 'an error');

    const big = db.prepare('SELECT n FROM t WHERE id = ?');
    assertEqual(thrown(() => big.get(3)).code, 'ERR_OUT_OF_RANGE', 'an integer no number holds');
    big.setReadBigInts(true);
    assertEqual(big.get(3).n === 9007199254740993n, true, 'setReadBigInts');
    assertEqual(db.prepare('SELECT ? AS v').get(2n ** 40n).v, 2 ** 40, 'a BigInt bound');

    const rows = db.prepare('SELECT id, name FROM t ORDER BY id', { returnArrays: true });
    assertEqual([...rows.iterate()], [[1, 'a'], [2, 'b'], [3, 'c']], 'iterate, as arrays');
    for (const [id] of rows.iterate()) if (id === 1) break;
    const first = rows.iterate();
    first.next();
    rows.all();
    assertEqual(thrown(() => first.next()).code, 'ERR_INVALID_STATE', 'an iterator whose statement ran again');
    assertEqual(rows.columns().map((c) => [c.name, c.table, c.type]), [['id', 't', 'INTEGER'], ['name', 't', 'TEXT']], 'columns');

    const mixed = db.prepare('SELECT $a AS a, ? AS b');
    assertEqual(mixed.get({ a: 1 }, 2), { a: 1, b: 2 }, 'named and positional');
    assertEqual(mixed.expandedSQL, 'SELECT 1 AS a, 2 AS b', 'expandedSQL');
    assertEqual(thrown(() => db.prepare('SELECT ?').get({ a: 1 })).code, 'ERR_INVALID_ARG_TYPE', 'an object is no value');
    mixed.setAllowUnknownNamedParameters(false);
    assertEqual(thrown(() => mixed.get({ a: 1, z: 1 }, 2)).code, 'ERR_INVALID_STATE', 'a parameter there is not');

    db.function('shout', (s) => s.toUpperCase() + '!');
    assertEqual(db.prepare("SELECT shout('hey') AS v").get().v, 'HEY!', 'a function');
    db.function('broken', () => { throw new RangeError('mine'); });
    const mine = thrown(() => db.exec('SELECT broken()'));
    assertEqual([mine.name, mine.message], ['RangeError', 'mine'], 'what a function throws');
    db.function('closes', () => { db.close(); });
    assertEqual(thrown(() => db.exec('SELECT closes()')).code, 'ERR_INVALID_STATE', 'a database is not closed from inside');
    db.aggregate('total', { start: 0, step: (sum, v) => sum + v, inverse: (sum, v) => sum - v, result: (sum) => 'is ' + sum });
    assertEqual(db.prepare('SELECT total(id) AS v FROM t').get().v, 'is 6', 'an aggregate');
    assertEqual(db.prepare('SELECT total(id) OVER (ORDER BY id ROWS 1 PRECEDING) AS v FROM t').all().map((r) => r.v), ['is 1', 'is 3', 'is 5'], 'over a window');
    assertEqual(db.prepare('SELECT total(id) AS v FROM t WHERE id > 9').get().v, 'is 0', 'of nothing');

    const { SQLITE_OK, SQLITE_DENY, SQLITE_DELETE } = sqlite.constants;
    db.setAuthorizer((action) => (action === SQLITE_DELETE ? SQLITE_DENY : SQLITE_OK));
    assertEqual(thrown(() => db.exec('DELETE FROM t')).errcode, 23, 'what an authorizer denies');
    db.setAuthorizer(null);

    db.exec('BEGIN');
    assertEqual(db.isTransaction, true, 'isTransaction');
    db.exec('COMMIT');
    const copy = new sqlite.DatabaseSync(':memory:');
    copy.deserialize(db.serialize());
    assertEqual(copy.prepare('SELECT count(*) AS n FROM t').get().n, 3, 'serialize and deserialize');
    copy.close();
    const late = db.prepare('SELECT 1');
    db.close();
    assertEqual(thrown(() => late.get()).code, 'ERR_INVALID_STATE', 'a statement of a closed database');
}

// ── better-sqlite3 ──
const db = new Database();
db.exec('CREATE TABLE p (id INTEGER PRIMARY KEY, name TEXT NOT NULL); CREATE TABLE c (p INTEGER REFERENCES p, data BLOB)');
const add = db.prepare('INSERT INTO p (name) VALUES (@name)');
assertEqual(add.run({ name: 'one' }), { changes: 1, lastInsertRowid: 1 }, 'run');
assertEqual([db.open, db.memory, db.inTransaction, add.reader, add.source], [true, true, false, false, 'INSERT INTO p (name) VALUES (@name)'], 'properties');
{
    const e = thrown(() => add.run({ name: null }));
    assertEqual([e instanceof Database.SqliteError, e.name, e.code], [true, 'SqliteError', 'SQLITE_CONSTRAINT_NOTNULL'], 'SqliteError');
    assertEqual(thrown(() => add.run({})).message, 'Missing named parameter "name"', 'a missing one');
    assertEqual(thrown(() => add.get({ name: 'x' })) instanceof TypeError, true, 'get() of what has no rows');
    assertEqual(thrown(() => db.prepare('SELECT 1; SELECT 2')) instanceof RangeError, true, 'one statement');

    const insertAll = db.transaction((names) => { for (const name of names) add.run({ name }); return names.length; });
    assertEqual(insertAll(['two', 'three']), 2, 'transaction');
    assertEqual(thrown(() => insertAll(['four', null])).code, 'SQLITE_CONSTRAINT_NOTNULL', 'that fails');
    const outer = db.transaction(() => { insertAll(['four']); thrown(() => insertAll(['five', null])); });
    outer.immediate();
    const names = db.prepare('SELECT name FROM p ORDER BY id').pluck();
    assertEqual(names.all(), ['one', 'two', 'three', 'four'], 'pluck, and a savepoint undone');
    assertEqual([...names.iterate()].length, 4, 'iterate');

    db.prepare('INSERT INTO c VALUES (?, ?)').run([1, Buffer.from('hey')]);
    const both = db.prepare('SELECT p.name, c.data, 1 + 1 AS two FROM p JOIN c ON c.p = p.id');
    const row = both.expand().get();
    assertEqual([row.p.name, row.c.data.toString(), row.$.two], ['one', 'hey', 2], 'expand, and blobs as Buffers');
    assertEqual(both.raw().get().length, 3, 'raw');
    assertEqual(db.prepare('SELECT id FROM p WHERE id = ?').bind(2).pluck().safeIntegers().get() === 2n, true, 'bind and safeIntegers');
    assertEqual([db.pragma('foreign_keys', { simple: true }), db.pragma('user_version = 7'), db.pragma('user_version')], [1, [], [{ user_version: 7 }]], 'pragma');
    db.function('add2', (a, b) => a + b);
    db.aggregate('longest', { start: '', step: (best, s) => (s.length > best.length ? s : undefined) });
    assertEqual(db.prepare('SELECT add2(1, 2) AS a, longest(name) AS l FROM p').get(), { a: 3, l: 'three' }, 'function and aggregate');
    assertEqual(new Database(db.serialize()).prepare('SELECT count(*) FROM p').pluck().get(), 4, 'serialize');
}

(async () => {
    const file = 'test_backup.sqlite';
    try {
        gone(file);
        const done = await db.backup(file);
        assertEqual(done.remainingPages, 0, 'backup');
        const read = new Database(file, { readonly: true });
        assertEqual(read.prepare('SELECT count(*) FROM p').pluck().get(), 4, 'what it wrote');
        assertEqual(thrown(() => read.exec('DELETE FROM p')).code, 'SQLITE_READONLY', 'readonly');
        read.close();
        const source = new sqlite.DatabaseSync(file);
        gone(file + '2');
        const seen = [];
        const pages = await sqlite.backup(source, file + '2', { rate: 1, progress: (p) => seen.push(p.remainingPages) });
        assert(pages > 1 && seen.length === pages - 1, 'node:sqlite backup, page by page');
        source.close();
        assertEqual(thrown(() => new Database('no_such_file.sqlite', { fileMustExist: true })).code, 'SQLITE_CANTOPEN', 'fileMustExist');
    } catch (e) {
        assert(false, 'threw: ' + (e && e.stack || e));
    }
    gone(file);
    gone(file + '2');
    db.close();
    finished = true;
    alive.close();
})();
