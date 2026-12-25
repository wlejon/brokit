// Test: IndexedDB keys and their order, key generators, cursors, values of
// every kind, version changes between connections, and errors.
(function() {
    'use strict';

    var finished = false;
    globalThis.__test_onDone = function() { assert(finished, 'every step ran'); };

    function result(request) {
        return new Promise(function(resolve, reject) {
            request.onsuccess = function() { resolve(request.result); };
            request.onerror = function(e) { e.preventDefault(); reject(request.error); };
        });
    }
    function ended(tx) {
        return new Promise(function(resolve) {
            tx.oncomplete = function() { resolve('complete'); };
            tx.onabort = function() { resolve('abort'); };
        });
    }
    function open(name, version, upgrade) {
        var r = indexedDB.open(name, version);
        r.onupgradeneeded = function(e) { if (upgrade) upgrade(r.result, r.transaction, e); };
        return result(r);
    }
    function nameOf(fn) {
        try { fn(); } catch (e) { return e.name; }
        return 'nothing thrown';
    }
    function walk(request, visit) {
        return new Promise(function(resolve, reject) {
            var seen = [];
            request.onerror = function() { reject(request.error); };
            request.onsuccess = function() {
                var c = request.result;
                if (!c) return resolve(seen);
                seen.push(visit ? visit(c, seen.length) : c.key);
                if (!visit) c.continue();
            };
        });
    }

    // ── keys ─────────────────────────────────────────────────────────────
    var ordered = [-Infinity, -2.5, 0, 1, 1e300, Infinity, new Date(0), new Date(5), '', 'a', 'a\0', 'ab', 'b', '\u00ff',
        '\uffff', new Uint8Array([]).buffer, new Uint8Array([0]), new Uint8Array([255]), [], [1], [1, 'x'], [2], ['a']];
    for (var i = 0; i < ordered.length; i++) {
        for (var j = 0; j < ordered.length; j++) {
            assertEqual(indexedDB.cmp(ordered[i], ordered[j]), Math.sign(i - j), 'order of keys ' + i + ' and ' + j);
        }
    }
    assertEqual(indexedDB.cmp(-0, 0), 0, '-0 and 0 are one key');
    [undefined, null, true, NaN, {}, new Date(NaN), [undefined], /x/].forEach(function(bad, at) {
        assertEqual(nameOf(function() { indexedDB.cmp(bad, 1); }), 'DataError', 'no key: ' + at);
    });
    assertEqual(nameOf(function() { IDBKeyRange.bound(2, 1); }), 'DataError', 'a range upside down');
    assertEqual(nameOf(function() { new IDBDatabase(); }), 'TypeError', 'no public constructor');

    async function generators(db) {
        var tx = db.transaction(['auto', 'plain'], 'readwrite');
        var s = tx.objectStore('auto');
        var given = { a: 1 };
        assertEqual(await result(s.add(given)), 1, 'the first generated key');
        assertEqual(given.id, undefined, 'the value handed in is not changed');
        assertEqual(await result(s.add({ id: 10 })), 10, 'a key of its own');
        assertEqual(await result(s.add({})), 11, 'the generator goes on from it');
        assertEqual((await result(s.get(11))).id, 11, 'the stored value has its key');
        var refused = await result(s.add({ id: 10 })).catch(function(e) { return e.name; });
        assertEqual(refused, 'ConstraintError', 'a key already there');
        assertEqual(await result(s.count()), 3, 'and the transaction goes on');
        assertEqual(nameOf(function() { s.put({}, 1); }), 'DataError', 'a key beside a key path');
        assertEqual(nameOf(function() { tx.objectStore('plain').put(1); }), 'DataError', 'no key at all');
        assertEqual(nameOf(function() { tx.objectStore('plain').put(function() {}, 1); }), 'DataCloneError', 'a function');
        assertEqual(await ended(tx), 'complete', 'it commits by itself');
        assertEqual(nameOf(function() { s.get(1); }), 'TransactionInactiveError', 'a finished transaction');
    }

    async function values(db) {
        var shared = { n: 1 };
        var value = {
            u: undefined, big: 12345678901234567890n, date: new Date(7), re: /a+/gi, map: new Map([[1, shared]]),
            set: new Set(['x']), bytes: new Uint16Array([1, 65535]), err: new RangeError('far'), text: 'h\u00e9\u4e16',
            twice: [shared, shared], file: new File(['abc'], 'f.txt', { type: 'text/plain', lastModified: 9 }),
        };
        value.self = value;
        var tx = db.transaction('plain', 'readwrite');
        tx.objectStore('plain').put(value, 'v');
        assertEqual(await ended(tx), 'complete', 'stored');
        var v = await result(db.transaction('plain').objectStore('plain').get('v'));
        assert('u' in v && v.u === undefined, 'undefined');
        assert(v.big === 12345678901234567890n, 'a BigInt');
        assert(v.date instanceof Date && v.date.getTime() === 7, 'a Date');
        assertEqual(String(v.re), '/a+/gi', 'a RegExp');
        assert(v.map.get(1) === v.twice[0] && v.twice[0] === v.twice[1], 'one object stays one');
        assert(v.set.has('x'), 'a Set');
        assert(v.bytes instanceof Uint16Array && v.bytes[1] === 65535, 'a typed array');
        assert(v.err instanceof RangeError && v.err.message === 'far', 'an Error');
        assertEqual(v.text, 'h\u00e9\u4e16', 'text');
        assert(v.self === v, 'a cycle');
        assert(v.file instanceof File && v.file.name === 'f.txt' && v.file.lastModified === 9, 'a File');
        assertEqual(await v.file.text(), 'abc', 'and its bytes');
    }

    async function cursors(db) {
        var tx = db.transaction('people', 'readwrite');
        var s = tx.objectStore('people');
        [['a', 1, ['x', 'y']], ['b', 2, ['y']], ['c', 2, []], ['d', 3, ['x', 'x']]].forEach(function(p) {
            s.put({ id: p[0], age: p[1], tags: p[2] });
        });
        assertEqual(await walk(s.openCursor()), ['a', 'b', 'c', 'd'], 'next');
        assertEqual(await walk(s.openCursor(IDBKeyRange.bound('a', 'd', true, true), 'prev')), ['c', 'b'], 'prev in a range');
        var byAge = s.index('age');
        var pair = function(c) { var p = c.primaryKey; c.continue(); return p; };
        assertEqual(await walk(byAge.openKeyCursor(null, 'nextunique'), pair), ['a', 'b', 'd'], 'nextunique');
        assertEqual(await walk(byAge.openKeyCursor(null, 'prevunique'), pair), ['d', 'b', 'a'], 'prevunique has the first of each');
        assertEqual(await walk(byAge.openKeyCursor(null, 'prev'), pair), ['d', 'c', 'b', 'a'], 'prev');
        assertEqual(await walk(s.openCursor(), function(c) { var k = c.key; c.advance(2); return k; }), ['a', 'c'], 'advance');
        assertEqual(await walk(s.openCursor(), function(c, n) {
            var k = c.key;
            if (n) c.continue(); else c.continue('bb');
            return k;
        }), ['a', 'c', 'd'], 'continue to a key');
        assertEqual(await walk(byAge.openCursor(), function(c, n) {
            var p = c.primaryKey;
            if (n) c.continue(); else c.continuePrimaryKey(2, 'c');
            return p;
        }), ['a', 'c', 'd'], 'continuePrimaryKey');
        assertEqual(await result(s.index('tags').getAllKeys('x')), ['a', 'd'], 'a multiEntry index, one entry a key');

        await walk(s.openCursor(), function(c) {
            if (c.key === 'a') c.update({ id: 'a', age: 9, tags: [] });
            if (c.key === 'b') c.delete();
            assertEqual(nameOf(function() { c.update({ id: 'other' }); }), 'DataError', 'update cannot move a record');
            c.continue();
            assertEqual(nameOf(function() { c.continue(); }), 'InvalidStateError', 'a cursor on its way');
            return 0;
        });
        assertEqual(await result(byAge.getAllKeys()), ['c', 'd', 'a'], 'the index follows update and delete');
        assertEqual((await result(s.getAll({ direction: 'prev', count: 1 })))[0].id, 'd', 'getAll with options');
        var records = await result(byAge.getAllRecords({ count: 1 }));
        assertEqual([records[0].key, records[0].primaryKey, records[0].value.id], [2, 'c', 'c'], 'getAllRecords');
    }

    async function changes(name, db) {
        var heard = null;
        db.onversionchange = function(e) { heard = [e.oldVersion, e.newVersion]; };
        var blocked = false;
        var r = indexedDB.open(name, 2);
        r.onblocked = function() { blocked = true; db.close(); };
        r.onupgradeneeded = function() {
            r.transaction.objectStore('people').createIndex('one', 'age', { unique: true });
            r.transaction.objectStore('plain').name = 'renamed';
        };
        var db2 = await result(r);
        assertEqual(heard, [1, 2], 'versionchange');
        assert(blocked, 'blocked until it closed');
        assert(db2.objectStoreNames.contains('renamed'), 'a store renamed');
        assertEqual(await result(db2.transaction('people').objectStore('people').index('one').count()), 3, 'an index over old records');
        db2.close();

        var low = await open(name, 1).catch(function(e) { return e.name; });
        assertEqual(low, 'VersionError', 'a version below');

        // An upgrade given up leaves the database as it was.
        var up = await open(name, 3, function(d, tx) {
            d.deleteObjectStore('people');
            d.createObjectStore('more');
            tx.abort();
        }).catch(function(e) { return e.name; });
        assertEqual(up, 'AbortError', 'an aborted upgrade');
        var db3 = await open(name);
        assertEqual([db3.version, Array.from(db3.objectStoreNames)], [2, ['auto', 'people', 'renamed']], 'as it was');
        assertEqual(await result(db3.transaction('people').objectStore('people').count()), 3, 'with its records');
        db3.close();
    }

    async function all() {
        var name = 'test_brokit_idb_extras';
        await result(indexedDB.deleteDatabase(name));
        var db = await open(name, 1, function(d) {
            d.createObjectStore('auto', { keyPath: 'id', autoIncrement: true });
            d.createObjectStore('plain');
            var people = d.createObjectStore('people', { keyPath: 'id' });
            people.createIndex('age', 'age');
            people.createIndex('tags', 'tags', { multiEntry: true });
            assertEqual(nameOf(function() { d.createObjectStore('plain'); }), 'ConstraintError', 'a name taken');
            assertEqual(nameOf(function() { d.createObjectStore('z', { keyPath: 'a b' }); }), 'SyntaxError', 'a bad key path');
        });
        assertEqual(nameOf(function() { db.createObjectStore('late'); }), 'InvalidStateError', 'only in an upgrade');
        assertEqual(nameOf(function() { db.transaction('none'); }), 'NotFoundError', 'no such store');
        assertEqual(nameOf(function() { db.transaction([]); }), 'InvalidAccessError', 'no stores');
        assertEqual(nameOf(function() { db.transaction('plain').objectStore('plain').clear(); }), 'ReadOnlyError', 'read-only');
        await generators(db);
        await values(db);
        await cursors(db);
        await changes(name, db);
        assert((await indexedDB.databases()).some(function(d) { return d.name === name && d.version === 2; }), 'databases()');
        await result(indexedDB.deleteDatabase(name));
        assert(!(await indexedDB.databases()).some(function(d) { return d.name === name; }), 'gone from databases()');
        finished = true;
    }
    all().catch(function(e) { assert(false, 'a step failed: ' + (e && e.name) + ': ' + (e && e.message)); });
})();
