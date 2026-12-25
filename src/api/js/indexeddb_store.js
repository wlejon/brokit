// IndexedDB: key ranges, object stores, indexes and cursors (indexeddb.js has
// the rest, and how requests are run). A key is, here, the string of the bytes
// it is stored as (indexeddb_codec.h): `<` orders two of them as keys.
(function() {
    'use strict';

    const g = globalThis;
    const N = g.__brokit_idb;
    const shared = N.shared;
    const { construction, own, illegal, tag, domError, enforce, nameList, issue, kick, transactions, requests } = shared;

    const ranges = new WeakMap();
    const stores = new WeakMap();
    const indexes = new WeakMap();
    const cursors = new WeakMap();
    const records = new WeakMap();

    const MOST_COUNT = 0xFFFFFFFF;
    const WANT_KEY = 1, WANT_PRIMARY = 2, WANT_VALUE = 4, WANT_RAW_PRIMARY = 8;
    const has = (o, k) => Object.prototype.hasOwnProperty.call(o, k);

    function toKey(value) {
        const key = N.key(value);
        if (key === null) throw domError('DataError', 'the value is not a valid key');
        return key;
    }

    // ---- IDBKeyRange -----------------------------------------------------------

    function makeRange(lo, hi, lowerOpen, upperOpen) {
        if (lo !== undefined && hi !== undefined && (lo > hi || (lo === hi && (lowerOpen || upperOpen)))) {
            throw domError('DataError', 'the lower key is above the upper key, or the range is empty');
        }
        return new IDBKeyRange(construction, { lo, hi, lowerOpen, upperOpen, lower: undefined, upper: undefined });
    }

    class IDBKeyRange {
        constructor(key, state) {
            illegal(key);
            if (state.lo !== undefined) state.lower = N.keyValue(state.lo);
            if (state.hi !== undefined) state.upper = N.keyValue(state.hi);
            ranges.set(this, state);
        }
        get lower() { return own(ranges, this).lower; }
        get upper() { return own(ranges, this).upper; }
        get lowerOpen() { return own(ranges, this).lowerOpen; }
        get upperOpen() { return own(ranges, this).upperOpen; }
        includes(key) {
            const r = own(ranges, this);
            const k = toKey(key);
            if (r.lo !== undefined && (r.lowerOpen ? k <= r.lo : k < r.lo)) return false;
            return r.hi === undefined || (r.upperOpen ? k < r.hi : k <= r.hi);
        }
        static only(value) {
            const k = toKey(value);
            return makeRange(k, k, false, false);
        }
        static lowerBound(lower, open) { return makeRange(toKey(lower), undefined, !!open, true); }
        static upperBound(upper, open) { return makeRange(undefined, toKey(upper), true, !!open); }
        static bound(lower, upper, lowerOpen, upperOpen) {
            return makeRange(toKey(lower), toKey(upper), !!lowerOpen, !!upperOpen);
        }
    }
    tag(IDBKeyRange, 'IDBKeyRange');

    const EVERYTHING = { lo: undefined, hi: undefined, lowerOpen: false, upperOpen: false };
    function rangeOf(query, needed) {
        const r = query !== null && typeof query === 'object' ? ranges.get(query) : undefined;
        if (r) return r;
        if (query === undefined || query === null) {
            if (needed) throw domError('DataError', 'a key or a key range is needed');
            return EVERYTHING;
        }
        const k = toKey(query);
        return { lo: k, hi: k, lowerOpen: false, upperOpen: false };
    }

    // ---- key paths ----------------------------------------------------------------

    const FAIL = {};      // the path leads nowhere
    const INVALID = {};   // it leads to what is no key

    const IDENTIFIER = /^[\p{ID_Start}$_][\p{ID_Continue}$\u200c\u200d]*$/u;
    const validPath = (path) => path === '' || path.split('.').every((id) => IDENTIFIER.test(id));

    function keyPathOf(value) {
        if (value !== null && typeof value === 'object' && typeof value[Symbol.iterator] === 'function') {
            const list = Array.from(value, String);
            if (!list.length || !list.every(validPath)) throw domError('SyntaxError', 'the key path is not valid');
            return list;
        }
        const path = String(value);
        if (!validPath(path)) throw domError('SyntaxError', "'" + path + "' is not a key path");
        return path;
    }

    // On a clone: every property read here is its own, and data.
    function walk(value, path) {
        if (path === '') return value;
        for (const id of path.split('.')) {
            if (typeof value === 'string' && id === 'length') { value = value.length; continue; }
            if (value === null || typeof value !== 'object') return FAIL;
            if (typeof g.Blob === 'function' && value instanceof g.Blob && !has(value, id)) {
                const known = id === 'size' || id === 'type' ||
                    ((id === 'name' || id === 'lastModified') && value instanceof g.File);
                if (!known) return FAIL;
                value = value[id];
                continue;
            }
            if (!has(value, id)) return FAIL;
            value = value[id];
            if (value === undefined) return FAIL;
        }
        return value;
    }
    function follow(value, keyPath) {
        if (!Array.isArray(keyPath)) return walk(value, keyPath);
        const out = [];
        for (const path of keyPath) {
            const v = walk(value, path);
            if (v === FAIL) return FAIL;
            out.push(v);
        }
        return out;
    }
    function extract(value, keyPath) {
        const v = follow(value, keyPath);
        if (v === FAIL) return FAIL;
        const key = N.key(v);
        return key === null ? INVALID : key;
    }
    function indexKeys(index, value) {
        const v = follow(value, index.keyPath);
        if (v === FAIL) return [];
        const keys = index.multiEntry && Array.isArray(v) ? Array.from(v, (x) => N.key(x)) : [N.key(v)];
        return Array.from(new Set(keys)).filter((k) => k !== null);
    }
    function canInject(value, path) {
        const ids = path.split('.');
        ids.pop();
        for (const id of ids) {
            if (value === null || typeof value !== 'object') return false;
            if (!has(value, id)) return true;
            value = value[id];
        }
        return value !== null && typeof value === 'object';
    }
    function inject(value, path, key) {
        const ids = path.split('.');
        const last = ids.pop();
        const define = (o, k, v) => Object.defineProperty(o, k, { value: v, writable: true, enumerable: true, configurable: true });
        for (const id of ids) {
            if (!has(value, id)) define(value, id, {});
            value = value[id];
        }
        define(value, last, key);
    }

    // ---- the schema ------------------------------------------------------------------
    //
    // { version, next, stores: [{ id, name, keyPath, auto, indexes: [{ id,
    // name, keyPath, unique, multiEntry }] }] }: the tables' ids are never
    // used again.

    function readSchema(text) {
        const schema = text ? JSON.parse(text) : { version: 0, next: 1, stores: [] };
        for (const store of schema.stores) {
            store.deleted = false;
            for (const index of store.indexes) { index.deleted = false; index.built = true; }
        }
        return schema;
    }
    const schemaText = (schema) => JSON.stringify(schema,
        (k, v) => (k === 'deleted' || k === 'built' ? undefined : v));

    // What an aborted upgrade goes back to: the same objects, as they were.
    function saveSchema(s) {
        const schema = s.connection.schema;
        s.before = {
            version: schema.version, stores: schema.stores.slice(),
            each: schema.stores.map((store) => ({
                store, name: store.name, indexes: store.indexes.slice(), names: store.indexes.map((x) => x.name),
            })),
        };
    }
    function restoreSchema(s) {
        const schema = s.connection.schema, was = s.before;
        for (const store of schema.stores) {
            if (was.stores.includes(store)) continue;
            store.deleted = true;
            store.indexes = [];
        }
        for (const e of was.each) {
            for (const index of e.store.indexes) if (!e.indexes.includes(index)) index.deleted = true;
            e.store.deleted = false;
            e.store.name = e.name;
            e.store.indexes = e.indexes;
            e.indexes.forEach((index, i) => { index.deleted = false; index.name = e.names[i]; });
        }
        schema.stores = was.stores;
        schema.version = was.version;
    }

    // ---- what each operation checks first -----------------------------------------------

    function usable(state) {
        const s = state.transaction;
        if (state.record.deleted || (state.index && state.index.deleted)) {
            throw domError('InvalidStateError', 'the object store or index was deleted');
        }
        if (s.state !== 'active') throw domError('TransactionInactiveError', 'the transaction is not active');
        return s;
    }
    function writable(state) {
        const s = usable(state);
        if (s.mode === 'readonly') throw domError('ReadOnlyError', 'the transaction is read-only');
        return s;
    }
    function changing(state) {
        const s = state.transaction;
        if (s.mode !== 'versionchange') {
            throw domError('InvalidStateError', 'only an upgradeneeded handler can change the stores');
        }
        return usable(state);
    }
    // The clone a write keeps, taken while the transaction cannot be used by
    // a getter of the value.
    function cloned(s, value) {
        s.state = 'inactive';
        try {
            return N.serialize(value);
        } finally {
            if (s.state === 'inactive') s.state = 'active';
        }
    }

    // ---- reading, from a store or an index ---------------------------------------------------

    const DIRECTIONS = ['next', 'nextunique', 'prev', 'prevunique'];
    function directionOf(value) {
        const at = DIRECTIONS.indexOf(value === undefined ? 'next' : String(value));
        if (at === -1) throw new TypeError("'" + value + "' is not a cursor direction");
        return at;
    }

    const indexId = (state) => (state.index ? state.index.id : 0);

    function readOne(handle, state, query, want) {
        const s = usable(state);
        const r = rangeOf(query, true);
        return issue(s, handle, (t) =>
            N.scan(t, state.record.id, indexId(state), r.lo, r.hi, r.lowerOpen, r.upperOpen, 0, 1, want)[0]);
    }

    // getAll's argument is a key, a range, or a dictionary of options.
    function isOptions(value) {
        return value !== null && typeof value === 'object' && !ranges.has(value) && !Array.isArray(value) &&
            !(value instanceof Date) && !(value instanceof ArrayBuffer) && !ArrayBuffer.isView(value);
    }
    function readMany(handle, state, query, count, want) {
        const s = usable(state);
        let direction = 0;
        if (isOptions(query)) {
            count = query.count;
            direction = directionOf(query.direction);
            query = query.query;
        }
        const limit = count === undefined ? 0 : enforce(count, MOST_COUNT, 'the count');
        const r = rangeOf(query, false);
        return issue(s, handle, (t) => {
            const list = N.scan(t, state.record.id, indexId(state), r.lo, r.hi, r.lowerOpen, r.upperOpen, direction,
                limit, want);
            if (want !== (WANT_KEY | WANT_PRIMARY | WANT_VALUE)) return list;
            const out = [];
            for (let i = 0; i < list.length; i += 3) out.push(new IDBRecord(construction, list[i], list[i + 1], list[i + 2]));
            return out;
        });
    }
    function countAll(handle, state, query) {
        const s = usable(state);
        const r = rangeOf(query, false);
        return issue(s, handle, (t) =>
            N.count(t, state.record.id, indexId(state), r.lo, r.hi, r.lowerOpen, r.upperOpen));
    }
    function openCursorOn(handle, state, query, direction, keyOnly) {
        const s = usable(state);
        const range = rangeOf(query, false);
        const at = directionOf(direction);
        const Class = keyOnly ? IDBCursor : IDBCursorWithValue;
        const c = {
            source: handle, record: state.record, index: state.index, transaction: s, range, direction: at, keyOnly,
            at: undefined, primaryAt: undefined, key: undefined, primaryKey: undefined, value: undefined,
            got: false, request: null, object: null,
        };
        c.object = new Class(construction, c);
        c.request = issue(s, handle, iterate(c, undefined, undefined, 1));
        return c.request;
    }

    class IDBRecord {
        constructor(key, k, primaryKey, value) {
            illegal(key);
            records.set(this, { k, primaryKey, value });
        }
        get key() { return own(records, this).k; }
        get primaryKey() { return own(records, this).primaryKey; }
        get value() { return own(records, this).value; }
    }
    tag(IDBRecord, 'IDBRecord');

    // ---- writing --------------------------------------------------------------------------------

    function store(handle, state, value, key, noOverwrite) {
        const s = writable(state);
        const record = state.record;
        if (record.keyPath !== null && key !== undefined) {
            throw domError('DataError', 'the object store takes its keys from its values');
        }
        if (record.keyPath === null && !record.auto && key === undefined) {
            throw domError('DataError', 'the object store needs a key');
        }
        let k = key === undefined ? null : toKey(key);
        const bytes = cloned(s, value);
        let copy = null;
        if (record.keyPath !== null) {
            copy = N.deserialize(bytes);
            const found = extract(copy, record.keyPath);
            if (found === INVALID) throw domError('DataError', "the value's key is not a valid key");
            if (found !== FAIL) k = found;
            else if (!record.auto) throw domError('DataError', 'the value has no key at the key path');
            else if (!canInject(copy, record.keyPath)) throw domError('DataError', 'the value cannot be given a key');
        }
        return issue(s, handle, (t) => write(t, record, bytes, copy, k, noOverwrite));
    }

    const MOST_KEY = 9007199254740992;  // 2 ** 53, the last key a generator makes
    function write(t, record, bytes, copy, k, noOverwrite) {
        if (record.auto) {
            const next = N.generator(t, record.id);
            if (k === null) {
                if (next > MOST_KEY) throw domError('ConstraintError', 'the key generator has no more keys');
                k = N.key(next);
                N.setGenerator(t, record.id, next + 1);
                if (record.keyPath !== null) {
                    inject(copy, record.keyPath, next);
                    bytes = N.serialize(copy);
                }
            } else {
                const given = N.keyValue(k);
                if (typeof given === 'number' && given >= next) {
                    N.setGenerator(t, record.id, Math.floor(Math.min(given, MOST_KEY)) + 1);
                }
            }
        }
        const entries = [];
        for (const index of record.indexes) {
            if (!index.built) continue;   // filled in its turn
            if (!copy) copy = N.deserialize(bytes);
            for (const key of indexKeys(index, copy)) entries.push(index.id, index.unique, key);
        }
        const broke = N.put(t, record.id, k, bytes, noOverwrite, entries);
        if (broke === -1) throw domError('ConstraintError', 'the key is already in the object store');
        if (broke) throw domError('ConstraintError', 'another record has that key in a unique index');
        return N.keyValue(k);
    }

    // ---- IDBObjectStore ----------------------------------------------------------------------------

    function storeHandle(s, record) {
        let handle = s.stores.get(record);
        if (!handle) s.stores.set(record, handle = new IDBObjectStore(construction, s, record));
        return handle;
    }

    // An array key path is answered as one array, the same each time.
    const pathValue = (path) => (Array.isArray(path) ? path.slice() : path);

    class IDBObjectStore {
        constructor(key, transaction, record) {
            illegal(key);
            stores.set(this, {
                transaction, record, index: null, handles: new Map(), keyPath: pathValue(record.keyPath),
            });
        }
        get name() { return own(stores, this).record.name; }
        set name(value) {
            const state = own(stores, this);
            const name = String(value);
            const s = changing(state);
            if (name === state.record.name) return;
            if (s.connection.schema.stores.some((r) => r.name === name)) {
                throw domError('ConstraintError', "there is an object store '" + name + "'");
            }
            state.record.name = name;
        }
        get keyPath() { return own(stores, this).keyPath; }
        get indexNames() { return nameList(own(stores, this).record.indexes.map((x) => x.name)); }
        get transaction() { return own(stores, this).transaction.object; }
        get autoIncrement() { return own(stores, this).record.auto; }

        put(value, key) {
            if (arguments.length < 1) throw new TypeError('put: a value is needed');
            return store(this, own(stores, this), value, key, false);
        }
        add(value, key) {
            if (arguments.length < 1) throw new TypeError('add: a value is needed');
            return store(this, own(stores, this), value, key, true);
        }
        delete(query) {
            const state = own(stores, this);
            const s = writable(state);
            const r = rangeOf(query, true);
            return issue(s, this, (t) => N.remove(t, state.record.id, r.lo, r.hi, r.lowerOpen, r.upperOpen));
        }
        clear() {
            const state = own(stores, this);
            return issue(writable(state), this, (t) => N.remove(t, state.record.id, undefined, undefined, false, false));
        }
        get(query) { return readOne(this, own(stores, this), query, WANT_VALUE); }
        getKey(query) { return readOne(this, own(stores, this), query, WANT_PRIMARY); }
        getAll(query, count) { return readMany(this, own(stores, this), query, count, WANT_VALUE); }
        getAllKeys(query, count) { return readMany(this, own(stores, this), query, count, WANT_PRIMARY); }
        getAllRecords(options) {
            return readMany(this, own(stores, this), Object(options), undefined, WANT_KEY | WANT_PRIMARY | WANT_VALUE);
        }
        count(query) { return countAll(this, own(stores, this), query); }
        openCursor(query, direction) { return openCursorOn(this, own(stores, this), query, direction, false); }
        openKeyCursor(query, direction) { return openCursorOn(this, own(stores, this), query, direction, true); }

        index(name) {
            const state = own(stores, this);
            if (arguments.length < 1) throw new TypeError('index: a name is needed');
            name = String(name);
            if (state.record.deleted || state.transaction.state === 'finished') {
                throw domError('InvalidStateError', 'the object store was deleted, or its transaction has finished');
            }
            const index = state.record.indexes.find((x) => x.name === name);
            if (!index) throw domError('NotFoundError', "there is no index '" + name + "'");
            return indexHandle(this, state, index);
        }
        createIndex(name, keyPath, options) {
            const state = own(stores, this);
            if (arguments.length < 2) throw new TypeError('createIndex: a name and a key path are needed');
            name = String(name);
            const o = options || {};
            const multiEntry = !!o.multiEntry, unique = !!o.unique;
            const s = changing(state);
            const record = state.record;
            if (record.indexes.some((x) => x.name === name)) {
                throw domError('ConstraintError', "there is an index '" + name + "'");
            }
            const path = keyPathOf(keyPath);
            if (Array.isArray(path) && multiEntry) {
                throw domError('InvalidAccessError', 'a multiEntry index has one key path');
            }
            const index = {
                id: s.connection.schema.next++, name, keyPath: path, unique, multiEntry, deleted: false, built: false,
            };
            record.indexes = record.indexes.concat(index);
            s.queue.push({ request: null, run: (t) => fill(t, record, index) });
            kick();
            return indexHandle(this, state, index);
        }
        deleteIndex(name) {
            const state = own(stores, this);
            if (arguments.length < 1) throw new TypeError('deleteIndex: a name is needed');
            const s = changing(state);
            const index = state.record.indexes.find((x) => x.name === String(name));
            if (!index) throw domError('NotFoundError', "there is no index '" + name + "'");
            index.deleted = true;
            state.record.indexes = state.record.indexes.filter((x) => x !== index);
            s.queue.push({ request: null, run: (t) => N.dropIndex(t, index.id) });
            kick();
        }
    }
    tag(IDBObjectStore, 'IDBObjectStore');

    // The records already in the store, into a new index.
    function fill(t, record, index) {
        if (index.deleted) return;
        const SOME = 128;
        let after;
        for (;;) {
            const list = N.scan(t, record.id, 0, after, undefined, true, false, 0, SOME, WANT_RAW_PRIMARY | WANT_VALUE);
            for (let i = 0; i < list.length; i += 2) {
                const entries = [];
                for (const key of indexKeys(index, list[i + 1])) entries.push(index.id, index.unique, key);
                if (entries.length && !N.index(t, record.id, list[i], entries)) {
                    throw domError('ConstraintError', "two records have one key in the unique index '" + index.name + "'");
                }
                after = list[i];
            }
            if (list.length < SOME * 2) break;
        }
        index.built = true;
    }

    function createStore(s, name, options) {
        const o = options || {};
        const keyPath = o.keyPath === undefined || o.keyPath === null ? null : keyPathOf(o.keyPath);
        const auto = !!o.autoIncrement;
        const schema = s.connection.schema;
        if (schema.stores.some((r) => r.name === name)) {
            throw domError('ConstraintError', "there is an object store '" + name + "'");
        }
        if (auto && (keyPath === '' || Array.isArray(keyPath))) {
            throw domError('InvalidAccessError', 'a key generator needs a key path that names one property');
        }
        const record = { id: schema.next++, name, keyPath, auto, indexes: [], deleted: false };
        schema.stores = schema.stores.concat(record);
        return storeHandle(s, record);
    }
    function deleteStore(s, name) {
        const schema = s.connection.schema;
        const record = schema.stores.find((r) => r.name === name);
        if (!record) throw domError('NotFoundError', "there is no object store '" + name + "'");
        record.deleted = true;
        for (const index of record.indexes) index.deleted = true;
        record.indexes = [];
        schema.stores = schema.stores.filter((r) => r !== record);
        s.queue.push({ request: null, run: (t) => N.dropStore(t, record.id) });
        kick();
    }

    // ---- IDBIndex ---------------------------------------------------------------------------------------

    function indexHandle(object, state, index) {
        let handle = state.handles.get(index);
        if (!handle) state.handles.set(index, handle = new IDBIndex(construction, object, state, index));
        return handle;
    }

    class IDBIndex {
        constructor(key, object, state, index) {
            illegal(key);
            indexes.set(this, {
                object, transaction: state.transaction, record: state.record, index, keyPath: pathValue(index.keyPath),
            });
        }
        get name() { return own(indexes, this).index.name; }
        set name(value) {
            const state = own(indexes, this);
            const name = String(value);
            changing(state);
            if (name === state.index.name) return;
            if (state.record.indexes.some((x) => x.name === name)) {
                throw domError('ConstraintError', "there is an index '" + name + "'");
            }
            state.index.name = name;
        }
        get objectStore() { return own(indexes, this).object; }
        get keyPath() { return own(indexes, this).keyPath; }
        get multiEntry() { return own(indexes, this).index.multiEntry; }
        get unique() { return own(indexes, this).index.unique; }

        get(query) { return readOne(this, own(indexes, this), query, WANT_VALUE); }
        getKey(query) { return readOne(this, own(indexes, this), query, WANT_PRIMARY); }
        getAll(query, count) { return readMany(this, own(indexes, this), query, count, WANT_VALUE); }
        getAllKeys(query, count) { return readMany(this, own(indexes, this), query, count, WANT_PRIMARY); }
        getAllRecords(options) {
            return readMany(this, own(indexes, this), Object(options), undefined, WANT_KEY | WANT_PRIMARY | WANT_VALUE);
        }
        count(query) { return countAll(this, own(indexes, this), query); }
        openCursor(query, direction) { return openCursorOn(this, own(indexes, this), query, direction, false); }
        openKeyCursor(query, direction) { return openCursorOn(this, own(indexes, this), query, direction, true); }
    }
    tag(IDBIndex, 'IDBIndex');

    // ---- cursors ------------------------------------------------------------------------------------------

    // Moves the cursor `count` records on, or to the first at or past a key.
    function iterate(c, target, primaryTarget, count) {
        return (t) => {
            const r = c.range;
            const to = N.seek(t, c.record.id, indexId(c), r.lo, r.hi, r.lowerOpen, r.upperOpen, c.direction,
                c.at, c.primaryAt, target, primaryTarget, count, !c.keyOnly);
            if (!to) {
                c.at = c.primaryAt = c.key = c.primaryKey = c.value = undefined;
                return null;
            }
            c.at = to[0];
            c.primaryAt = to[1];
            c.key = N.keyValue(to[0]);
            c.primaryKey = N.keyValue(to[1]);
            c.value = to[2];
            c.got = true;
            return c.object;
        };
    }
    function placed(c) {
        if (!c.got) throw domError('InvalidStateError', 'the cursor is moving, or past its last record');
    }
    function move(c, target, primaryTarget, count) {
        c.got = false;
        issue(c.transaction, c.source, iterate(c, target, primaryTarget, count), c.request);
    }

    class IDBCursor {
        constructor(key, state) {
            illegal(key);
            cursors.set(this, state);
        }
        get source() { return own(cursors, this).source; }
        get direction() { return DIRECTIONS[own(cursors, this).direction]; }
        get key() { return own(cursors, this).key; }
        get primaryKey() { return own(cursors, this).primaryKey; }
        get request() { return own(cursors, this).request; }

        advance(count) {
            const c = own(cursors, this);
            const n = enforce(count, MOST_COUNT, 'advance: the count');
            if (n === 0) throw new TypeError('advance: the count is 1 or more');
            usable(c);
            placed(c);
            move(c, undefined, undefined, n);
        }
        continue(key) {
            const c = own(cursors, this);
            usable(c);
            placed(c);
            let target;
            if (key !== undefined) {
                target = toKey(key);
                if (c.direction < 2 ? target <= c.at : target >= c.at) {
                    throw domError('DataError', 'continue: the key is not ahead of the cursor');
                }
            }
            move(c, target, undefined, 1);
        }
        continuePrimaryKey(key, primaryKey) {
            const c = own(cursors, this);
            if (arguments.length < 2) throw new TypeError('continuePrimaryKey: 2 arguments are needed');
            usable(c);
            if (!c.index || c.direction === 1 || c.direction === 3) {
                throw domError('InvalidAccessError', "continuePrimaryKey: for an index's cursor that is not unique");
            }
            placed(c);
            const k = toKey(key), p = toKey(primaryKey);
            const ahead = c.direction === 0 ? k > c.at || (k === c.at && p > c.primaryAt)
                                            : k < c.at || (k === c.at && p < c.primaryAt);
            if (!ahead) throw domError('DataError', 'continuePrimaryKey: the keys are not ahead of the cursor');
            move(c, k, p, 1);
        }
        update(value) {
            const c = own(cursors, this);
            if (arguments.length < 1) throw new TypeError('update: a value is needed');
            const s = writable(c);
            placed(c);
            if (c.keyOnly) throw domError('InvalidStateError', 'update: the cursor has no value');
            const bytes = cloned(s, value);
            const record = c.record, k = c.primaryAt;
            let copy = null;
            if (record.keyPath !== null) {
                copy = N.deserialize(bytes);
                if (extract(copy, record.keyPath) !== k) {
                    throw domError('DataError', "update: the value's key is not the record's");
                }
            }
            return issue(s, this, (t) => write(t, record, bytes, copy, k, false));
        }
        delete() {
            const c = own(cursors, this);
            const s = writable(c);
            placed(c);
            if (c.keyOnly) throw domError('InvalidStateError', 'delete: the cursor has no value');
            const id = c.record.id, k = c.primaryAt;
            return issue(s, this, (t) => N.remove(t, id, k, k, false, false));
        }
    }
    tag(IDBCursor, 'IDBCursor');

    class IDBCursorWithValue extends IDBCursor {
        get value() { return own(cursors, this).value; }
    }
    tag(IDBCursorWithValue, 'IDBCursorWithValue');

    Object.assign(shared, { storeHandle, createStore, deleteStore, schemaText, readSchema, saveSchema, restoreSchema, toKey });
    Object.assign(g, { IDBKeyRange, IDBObjectStore, IDBIndex, IDBCursor, IDBCursorWithValue, IDBRecord });
    delete g.__brokit_idb;
})();
