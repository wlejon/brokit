// IndexedDB: requests, transactions, databases and the factory, over the store
// in indexeddb.cpp. Object stores, indexes, cursors and key ranges are
// indexeddb_store.js.
//
// TURNS. Everything that happens later (a request's event, a commit, an open's
// next step) is one step() of the pump: a task of its own, a microtask
// checkpoint after it. A transaction is active in the script that made it and
// in its requests' events, until that checkpoint; with no request left then,
// it commits.
//
// ORDER. A transaction waits for the earlier ones whose stores it shares when
// either writes, and a writer for any other writer of the database.
(function() {
    'use strict';

    const g = globalThis;
    const N = g.__brokit_idb;
    const setTimeout_ = g.setTimeout, clearTimeout_ = g.clearTimeout;

    const requests = new WeakMap();
    const transactions = new WeakMap();
    const databases = new WeakMap();
    const targets = new WeakMap();      // event target -> its listeners
    const construction = {};            // what a constructor must be handed

    const domError = (name, message) => new g.DOMException(message, name);
    function own(map, object) {
        const s = map.get(object);
        if (!s) throw new TypeError('Illegal invocation');
        return s;
    }
    function illegal(key) {
        if (key !== construction) throw new TypeError('Illegal constructor');
    }
    function tag(Class, name) {
        Object.defineProperty(Class.prototype, Symbol.toStringTag, { value: name, configurable: true });
    }
    // [EnforceRange] unsigned long, or long long.
    function enforce(value, most, what) {
        const n = Math.trunc(Number(value));
        if (!Number.isFinite(n) || n < 0 || n > most) throw new TypeError(what + ' is out of range');
        return n + 0;
    }

    // ---- names -------------------------------------------------------------------

    class DOMStringList {
        #names;
        constructor(key, names) {
            illegal(key);
            this.#names = names;
            for (let i = 0; i < names.length; i++) {
                Object.defineProperty(this, i, { value: names[i], enumerable: true, configurable: true });
            }
        }
        get length() { return this.#names.length; }
        item(index) {
            const i = index >>> 0;
            return i < this.#names.length ? this.#names[i] : null;
        }
        contains(name) { return this.#names.includes(String(name)); }
    }
    Object.defineProperty(DOMStringList.prototype, Symbol.iterator, {
        value: Array.prototype[Symbol.iterator], writable: true, configurable: true,
    });
    tag(DOMStringList, 'DOMStringList');
    const nameList = (names) => new DOMStringList(construction, names.slice().sort());

    // ---- events --------------------------------------------------------------------
    //
    // A request's event goes on to its transaction and that one's database, and
    // a handler that throws aborts the transaction: what EventTarget's own
    // dispatch, which has one target, does not do.

    const STOPPED = 1 << 8, STOPPED_NOW = 1 << 9, DISPATCHING = 1 << 2, PASSIVE = 1, TRUSTED = 2;

    function pathOf(target) {
        const r = requests.get(target);
        if (r) return r.open || !r.transaction ? [target] : [target, r.transaction, transactions.get(r.transaction).db];
        const t = transactions.get(target);
        return t ? [target, t.db] : [target];
    }

    function invoke(target, current, event, phase, capture) {
        const all = targets.get(current);
        if (!all.length) return false;
        const type = event.type;
        let threw = false;
        N.setEventStep(event, target, current, phase);
        for (const l of all.slice()) {
            if (l.removed || l.type !== type || l.capture !== capture || !l.callback) continue;
            if (l.once) drop(all, l);
            if (l.passive) N.setEventFlags(event, PASSIVE, true);
            try {
                if (typeof l.callback === 'function') {
                    const answer = l.callback.call(current, event);
                    if (l.handler && answer === false) event.preventDefault();
                } else {
                    l.callback.handleEvent(event);
                }
            } catch (e) {
                threw = true;
                if (typeof g.reportError === 'function') g.reportError(e);
                else console.error(e);
            }
            if (l.passive) N.setEventFlags(event, PASSIVE, false);
            if (N.eventFlags(event) & STOPPED_NOW) break;
        }
        return threw;
    }

    // Answers whether a listener threw.
    function dispatch(event, target) {
        const path = pathOf(target);
        const stopped = () => (N.eventFlags(event) & STOPPED) !== 0;
        let threw = false;
        N.setEventFlags(event, DISPATCHING, true);
        N.setEventStep(event, target, null, 0);
        for (let i = path.length - 1; i > 0 && !stopped(); i--) threw = invoke(target, path[i], event, 1, true) || threw;
        if (!stopped()) threw = invoke(target, target, event, 2, true) || threw;
        if (!stopped()) threw = invoke(target, target, event, 2, false) || threw;
        if (event.bubbles) {
            for (let i = 1; i < path.length && !stopped(); i++) threw = invoke(target, path[i], event, 3, false) || threw;
        }
        N.setEventStep(event, target, null, 0);
        N.setEventFlags(event, DISPATCHING | STOPPED | STOPPED_NOW, false);
        return threw;
    }

    function drop(all, l) {
        l.removed = true;
        const i = all.indexOf(l);
        if (i !== -1) all.splice(i, 1);
    }

    const captures = (options) => (options !== null && typeof options === 'object' ? !!options.capture : !!options);

    const listening = {
        addEventListener(type, callback, options) {
            const all = own(targets, this);
            if (arguments.length < 2) throw new TypeError('addEventListener: 2 arguments are needed');
            type = String(type);
            const o = options !== null && typeof options === 'object' ? options : {};
            const capture = captures(options);
            const signal = o.signal;
            if (signal !== undefined && !(signal instanceof g.AbortSignal)) {
                throw new TypeError('addEventListener: `signal` is not an AbortSignal');
            }
            if (callback === null || callback === undefined) return;
            if (typeof callback !== 'function' && typeof callback !== 'object') {
                throw new TypeError('addEventListener: the listener is not a function or an object');
            }
            if (signal && signal.aborted) return;
            if (all.some((l) => !l.handler && l.type === type && l.callback === callback && l.capture === capture)) return;
            const l = { type, callback, capture, once: !!o.once, passive: !!o.passive, handler: false, removed: false };
            all.push(l);
            if (signal) signal.addEventListener('abort', () => drop(all, l), { once: true });
        },
        removeEventListener(type, callback, options) {
            const all = own(targets, this);
            type = String(type);
            const capture = captures(options);
            const l = all.find((x) => !x.handler && x.type === type && x.callback === callback && x.capture === capture);
            if (l) drop(all, l);
        },
        dispatchEvent(event) {
            own(targets, this);
            if (!N.isEvent(event)) throw new TypeError('dispatchEvent: the argument is not an Event');
            if (N.eventFlags(event) & (DISPATCHING | (1 << 3))) {
                throw domError('InvalidStateError', 'the event is being dispatched, or was not initialized');
            }
            N.setEventFlags(event, TRUSTED, false);
            dispatch(event, this);
            return !event.defaultPrevented;
        },
    };

    // Over EventTarget's three methods, and an `on` attribute for each type.
    function listenable(Class, types) {
        for (const name of Object.keys(listening)) {
            Object.defineProperty(Class.prototype, name, { value: listening[name], writable: true, configurable: true });
        }
        for (const type of types) {
            Object.defineProperty(Class.prototype, 'on' + type, {
                enumerable: true, configurable: true,
                get() {
                    const l = own(targets, this).find((x) => x.handler && x.type === type);
                    return l ? l.callback : null;
                },
                set(value) {
                    const all = own(targets, this);
                    const callback = typeof value === 'function' ? value : null;
                    const l = all.find((x) => x.handler && x.type === type);
                    if (l && callback) l.callback = callback;
                    else if (l) drop(all, l);
                    else if (callback) {
                        all.push({ type, callback, capture: false, once: false, passive: false, handler: true, removed: false });
                    }
                },
            });
        }
    }

    const versions = new WeakMap();
    class IDBVersionChangeEvent extends g.Event {
        constructor(type, init) {
            super(type, init);
            const o = init || {};
            versions.set(this, [
                o.oldVersion === undefined ? 0 : Math.trunc(Number(o.oldVersion)) || 0,
                o.newVersion === undefined || o.newVersion === null ? null : Math.trunc(Number(o.newVersion)) || 0,
            ]);
        }
        get oldVersion() { return own(versions, this)[0]; }
        get newVersion() { return own(versions, this)[1]; }
    }
    tag(IDBVersionChangeEvent, 'IDBVersionChangeEvent');

    const plainEvent = (type, bubbles, cancelable) => N.event(g.Event.prototype, type, bubbles, cancelable);
    function versionEvent(type, oldVersion, newVersion) {
        const e = N.event(IDBVersionChangeEvent.prototype, type, false, false);
        versions.set(e, [oldVersion, newVersion]);
        return e;
    }

    // ---- requests ---------------------------------------------------------------------

    class IDBRequest extends g.EventTarget {
        constructor(key, source, transaction, open) {
            illegal(key);
            super();
            targets.set(this, []);
            requests.set(this, {
                source, transaction, open: !!open, done: false, result: undefined, error: null,
            });
        }
        get result() {
            const r = own(requests, this);
            if (!r.done) throw domError('InvalidStateError', 'the request has not finished');
            return r.result;
        }
        get error() {
            const r = own(requests, this);
            if (!r.done) throw domError('InvalidStateError', 'the request has not finished');
            return r.error;
        }
        get source() { return own(requests, this).source; }
        get transaction() { return own(requests, this).transaction; }
        get readyState() { return own(requests, this).done ? 'done' : 'pending'; }
    }
    listenable(IDBRequest, ['success', 'error']);
    tag(IDBRequest, 'IDBRequest');

    class IDBOpenDBRequest extends IDBRequest {
        constructor(key) { super(key, null, null, true); }
    }
    for (const type of ['blocked', 'upgradeneeded']) {
        Object.defineProperty(IDBOpenDBRequest.prototype, 'on' + type, {
            enumerable: true, configurable: true,
            get() {
                const l = own(targets, this).find((x) => x.handler && x.type === type);
                return l ? l.callback : null;
            },
            set(value) {
                const all = own(targets, this);
                const l = all.find((x) => x.handler && x.type === type);
                if (l) drop(all, l);
                if (typeof value === 'function') {
                    all.push({ type, callback: value, capture: false, once: false, passive: false, handler: true, removed: false });
                }
            },
        });
    }
    tag(IDBOpenDBRequest, 'IDBOpenDBRequest');

    // ---- the pump ------------------------------------------------------------------------

    let scheduled = false;
    let running = false;
    let retry = 0;                       // ms until a busy database is tried again
    let tasks = [];                      // functions, a step each
    let live = [];                       // transactions, in the order made
    let queues = new Map();              // name -> opens and deletes, first first
    let connections = new Map();         // native id -> its state
    const fresh = new Set();             // transactions active until the checkpoint

    let waiting = 0;                     // the timer of a later look, when that is what is scheduled
    const telling = new Set();           // connections whose versionchange event is among the tasks

    function turn() {
        scheduled = false;
        waiting = 0;
        try {
            N.pump(step, again);
        } catch (e) {
            again();
            throw e;
        }
    }
    function schedule(ms) {
        scheduled = true;
        const id = setTimeout_(turn, ms);
        waiting = ms > 0 ? id : 0;
    }
    function kick() {
        if (running) return;
        if (waiting) {
            clearTimeout_(waiting);
            waiting = 0;
            scheduled = false;
        }
        if (!scheduled) schedule(0);
    }
    function again() {
        running = false;
        kick();
    }

    function settle() {
        if (!fresh.size) return;
        for (const s of fresh) if (s.state === 'active') s.state = 'inactive';
        fresh.clear();
        kick();
    }
    function activate(s) {
        s.state = 'active';
        fresh.add(s);
        N.atCheckpoint();
    }

    function step() {
        running = true;
        for (const s of fresh) if (s.state === 'active') s.state = 'inactive';
        fresh.clear();
        tellChanges();
        if (tasks.length) {
            tasks.shift()();
            return true;
        }
        let waits = false;
        for (const [name, queue] of queues) {
            const op = queue[0];
            let at;
            try {
                at = op.next();
            } catch (e) {
                console.error(e);
                at = { done: true };
            }
            if (at.done) {
                N.release(name);
                queue.shift();
                if (!queue.length) queues.delete(name);
                return true;
            }
            if (at.value === GO) return true;
            waits = true;
        }
        for (const s of live) {
            const did = advance(s);
            if (did === GO) { retry = 0; return true; }
            if (did === BUSY) { waits = true; retry = Math.min(50, retry + 5); }
        }
        if (tasks.length) return true;
        running = false;
        // Another writer of the machine, or a realm that nothing can wake.
        if (waits && !scheduled && (retry || !N.wakes)) schedule(retry || 50);
        return false;
    }

    const GO = 1, WAIT = 2, BUSY = 3;

    // Version changes asked for by an open or a delete, of any realm.
    function tellChanges() {
        const list = N.changes();
        if (!list) return;
        for (let i = 0; i < list.length; i += 3) {
            const id = list[i], oldVersion = list[i + 1], newVersion = list[i + 2];
            const c = connections.get(id);
            if (!c) {
                N.told(id);
                continue;
            }
            if (telling.has(id)) continue;
            telling.add(id);
            tasks.push(() => {
                if (!c.closing) dispatch(versionEvent('versionchange', oldVersion, newVersion), c.object);
                telling.delete(id);
                N.told(id);
            });
        }
    }

    // ---- transactions -----------------------------------------------------------------------

    class IDBTransaction extends g.EventTarget {
        constructor(key, connection, names, mode, durability) {
            illegal(key);
            super();
            targets.set(this, []);
            transactions.set(this, {
                object: this, db: connection.object, connection, names, mode, durability,
                state: 'inactive', native: 0, error: null, queue: [], stores: new Map(),
                before: null, over: false, aborted: false,
            });
        }
        get objectStoreNames() {
            const s = own(transactions, this);
            return nameList(s.mode === 'versionchange' ? s.connection.schema.stores.map((r) => r.name) : s.names);
        }
        get mode() { return own(transactions, this).mode; }
        get durability() { return own(transactions, this).durability; }
        get db() { return own(transactions, this).db; }
        get error() { return own(transactions, this).error; }

        objectStore(name) {
            const s = own(transactions, this);
            if (arguments.length < 1) throw new TypeError('objectStore: a name is needed');
            name = String(name);
            if (s.state === 'finished') throw domError('InvalidStateError', 'the transaction has finished');
            const record = s.connection.schema.stores.find((r) => r.name === name);
            if (!record || (s.mode !== 'versionchange' && !s.names.includes(name))) {
                throw domError('NotFoundError', "the transaction has no object store '" + name + "'");
            }
            return shared.storeHandle(s, record);
        }
        commit() {
            const s = own(transactions, this);
            if (s.state !== 'active') throw domError('InvalidStateError', 'the transaction is not active');
            s.state = 'committing';
            kick();
        }
        abort() {
            const s = own(transactions, this);
            if (s.state === 'committing' || s.state === 'finished') {
                throw domError('InvalidStateError', 'the transaction has finished');
            }
            abort(s, null);
        }
    }
    listenable(IDBTransaction, ['abort', 'complete', 'error']);
    tag(IDBTransaction, 'IDBTransaction');

    const overlap = (a, b) => a.names.some((n) => b.names.includes(n));

    function canStart(s) {
        for (const t of live) {
            if (t === s) break;
            if (t.connection.name === s.connection.name && (t.mode !== 'readonly' || s.mode !== 'readonly') &&
                overlap(s, t)) return false;
        }
        return s.mode === 'readonly' ||
            !live.some((t) => t !== s && t.native && t.mode !== 'readonly' && t.connection.name === s.connection.name);
    }

    // One thing a transaction can do now, if there is one.
    function advance(s) {
        if (s.state === 'active' || s.state === 'finished') return WAIT;
        if (!s.native) {
            if (!canStart(s)) return WAIT;
            try {
                s.native = N.begin(s.connection.id, s.mode !== 'readonly', s.durability === 'strict');
            } catch (e) {
                abort(s, asError(e));
                return GO;
            }
            if (!s.native) return BUSY;
        }
        if (s.queue.length) perform(s, s.queue.shift());
        else commit(s);
        return GO;
    }

    const asError = (e) => (e instanceof g.DOMException ? e : domError('UnknownError', String((e && e.message) || e)));

    function perform(s, item) {
        let result, error = null;
        try {
            result = item.run(s.native);
        } catch (e) {
            error = e;
        }
        if (!item.request) {             // the store's own work: filling an index
            if (error) abort(s, asError(error));
            return;
        }
        const r = requests.get(item.request);
        r.done = true;
        r.result = error ? undefined : result;
        r.error = error ? asError(error) : null;
        const event = error ? plainEvent('error', true, true) : plainEvent('success', false, false);
        if (s.state === 'inactive') activate(s);
        const threw = dispatch(event, item.request);
        if (s.state === 'finished') return;
        if (threw) abort(s, domError('AbortError', "a handler of a request's event threw"));
        else if (error && !event.defaultPrevented) abort(s, r.error);
    }

    function leave(s) {
        s.state = 'finished';
        const i = live.indexOf(s);
        if (i !== -1) live.splice(i, 1);
        fresh.delete(s);
    }

    function commit(s) {
        s.state = 'committing';
        try {
            if (s.mode === 'versionchange') N.setSchema(s.native, shared.schemaText(s.connection.schema));
            N.commit(s.native);
        } catch (e) {
            abort(s, asError(e));
            return;
        }
        leave(s);
        tasks.push(() => {
            if (s.mode === 'versionchange') s.connection.upgrade = null;
            dispatch(plainEvent('complete', false, false), s.object);
            s.over = true;
            closeIfIdle(s.connection);
        });
    }

    function abort(s, error) {
        if (s.native) N.rollback(s.native);
        leave(s);
        s.aborted = true;
        s.error = error;
        if (s.before) shared.restoreSchema(s);
        const left = s.queue;
        s.queue = [];
        for (const item of left) {
            if (!item.request) continue;
            tasks.push(() => {
                const r = requests.get(item.request);
                r.done = true;
                r.result = undefined;
                r.error = domError('AbortError', 'the transaction was aborted');
                dispatch(plainEvent('error', true, true), item.request);
            });
        }
        tasks.push(() => {
            if (s.mode === 'versionchange') s.connection.upgrade = null;
            dispatch(plainEvent('abort', true, false), s.object);
            s.over = true;
            closeIfIdle(s.connection);
        });
        kick();
    }

    // A request of a transaction, run in its turn: `work(native)` answers its
    // result or throws its error. `request` is a cursor's own, asked again.
    function issue(s, source, work, request) {
        const r = request || new IDBRequest(construction, source, s.object);
        requests.get(r).done = false;
        s.queue.push({ request: r, run: work });
        kick();
        return r;
    }

    // ---- databases ------------------------------------------------------------------------------

    class IDBDatabase extends g.EventTarget {
        constructor(key, state) {
            illegal(key);
            super();
            targets.set(this, []);
            databases.set(this, state);
        }
        get name() { return own(databases, this).name; }
        get version() { return own(databases, this).schema.version; }
        get objectStoreNames() { return nameList(own(databases, this).schema.stores.map((r) => r.name)); }

        transaction(storeNames, mode, options) {
            const c = own(databases, this);
            if (arguments.length < 1) throw new TypeError('transaction: the names of its stores are needed');
            const many = storeNames !== null && typeof storeNames === 'object' && typeof storeNames[Symbol.iterator] === 'function';
            const names = Array.from(new Set(many ? Array.from(storeNames, String) : [String(storeNames)]));
            mode = mode === undefined ? 'readonly' : String(mode);
            if (mode !== 'readonly' && mode !== 'readwrite' && mode !== 'versionchange') {
                throw new TypeError("transaction: '" + mode + "' is not a mode");
            }
            const durability = options && options.durability !== undefined ? String(options.durability) : 'default';
            if (durability !== 'default' && durability !== 'strict' && durability !== 'relaxed') {
                throw new TypeError("transaction: '" + durability + "' is not a durability");
            }
            if (c.upgrade) throw domError('InvalidStateError', 'a version change transaction is running');
            if (c.closing) throw domError('InvalidStateError', 'the database connection is closing');
            for (const n of names) {
                if (!c.schema.stores.some((r) => r.name === n)) {
                    throw domError('NotFoundError', "there is no object store '" + n + "'");
                }
            }
            if (!names.length) throw domError('InvalidAccessError', 'a transaction needs an object store');
            if (mode === 'versionchange') throw new TypeError("transaction: 'versionchange' is not a mode to ask for");
            return beginTransaction(c, names, mode, durability).object;
        }
        close() {
            const c = own(databases, this);
            c.closing = true;
            closeIfIdle(c);
        }
        createObjectStore(name, options) {
            return shared.createStore(upgrading(own(databases, this)), String(name), options);
        }
        deleteObjectStore(name) {
            shared.deleteStore(upgrading(own(databases, this)), String(name));
        }
    }
    listenable(IDBDatabase, ['abort', 'close', 'error', 'versionchange']);
    tag(IDBDatabase, 'IDBDatabase');

    function upgrading(c) {
        const s = c.upgrade;
        if (!s) throw domError('InvalidStateError', 'only an upgradeneeded handler can change the stores');
        if (s.state !== 'active') throw domError('TransactionInactiveError', 'the transaction is not active');
        return s;
    }

    function beginTransaction(c, names, mode, durability) {
        const object = new IDBTransaction(construction, c, names, mode, durability);
        const s = transactions.get(object);
        live.push(s);
        activate(s);
        kick();
        return s;
    }

    function closeIfIdle(c) {
        if (!c.closing || c.closed || c.upgrade || live.some((s) => s.connection === c)) return;
        c.closed = true;
        connections.delete(c.id);
        N.close(c.id);
        kick();
    }

    // ---- the factory ---------------------------------------------------------------------------------

    function fail(request, error) {
        const r = requests.get(request);
        r.done = true;
        r.result = undefined;
        r.error = asError(error);
        dispatch(plainEvent('error', true, true), request);
    }

    // Every other connection hears of the change, and must close.
    function* alone(id, request, oldVersion, newVersion) {
        if (!N.announce(id, oldVersion, newVersion)) return;
        tellChanges();
        while (N.others(id, true)) yield WAIT;
        while (tasks.length) yield GO;
        if (N.others(id, false)) {
            dispatch(versionEvent('blocked', oldVersion, newVersion), request);
            yield GO;
        }
        while (N.others(id, false)) yield WAIT;
    }

    function* opening(request, name, version) {
        while (!N.become(name)) yield WAIT;
        const r = requests.get(request);
        let id = 0, schema;
        try {
            const opened = N.open(name);
            id = opened[0];
            schema = shared.readSchema(opened[1]);
        } catch (e) {
            if (id) N.close(id);
            fail(request, e);
            return;
        }
        const oldVersion = schema.version;
        if (version === undefined) version = oldVersion || 1;
        if (oldVersion > version) {
            N.close(id);
            fail(request, domError('VersionError',
                "the database '" + name + "' is at version " + oldVersion + ', above ' + version));
            return;
        }
        const c = { id, name, schema, object: null, upgrade: null, closing: false, closed: false };
        c.object = new IDBDatabase(construction, c);
        if (oldVersion < version) {
            yield* alone(id, request, oldVersion, version);
            connections.set(id, c);
            const s = transactions.get(new IDBTransaction(
                construction, c, schema.stores.map((x) => x.name), 'versionchange', 'default'));
            c.upgrade = s;
            shared.saveSchema(s);
            try {
                while (!(s.native = N.begin(id, true, false))) {
                    retry = 10;
                    yield WAIT;
                }
            } catch (e) {
                c.upgrade = null;
                c.closing = true;
                closeIfIdle(c);
                fail(request, e);
                return;
            }
            schema.version = version;
            r.done = true;
            r.result = c.object;
            r.transaction = s.object;
            live.push(s);
            activate(s);
            const threw = dispatch(versionEvent('upgradeneeded', oldVersion, version), request);
            if (threw && s.state !== 'finished') abort(s, domError('AbortError', 'the upgradeneeded handler threw'));
            yield GO;
            while (!s.over) yield WAIT;
            r.transaction = null;
            if (s.aborted || c.closing) {
                c.closing = true;
                closeIfIdle(c);
                if (s.aborted && oldVersion === 0) {
                    try { N.removeDatabase(name); } catch (e) { /* it stays, empty */ }
                }
                fail(request, domError('AbortError', 'the upgrade was aborted, or its connection closed'));
                return;
            }
        } else {
            connections.set(id, c);
        }
        r.done = true;
        r.result = c.object;
        dispatch(plainEvent('success', false, false), request);
    }

    function* deleting(request, name) {
        while (!N.become(name)) yield WAIT;
        let version = 0;
        try {
            if (N.exists(name)) {
                const opened = N.open(name);
                const id = opened[0];
                version = shared.readSchema(opened[1]).version;
                yield* alone(id, request, version, null);
                N.close(id);
                N.removeDatabase(name);
            }
        } catch (e) {
            fail(request, e);
            return;
        }
        const r = requests.get(request);
        r.done = true;
        r.result = undefined;
        dispatch(versionEvent('success', version, null), request);
    }

    function enqueue(name, make) {
        const request = new IDBOpenDBRequest(construction);
        const queue = queues.get(name);
        if (queue) queue.push(make(request));
        else queues.set(name, [make(request)]);
        kick();
        return request;
    }

    class IDBFactory {
        constructor(key) { illegal(key); }
        open(name, version) {
            if (arguments.length < 1) throw new TypeError('open: a name is needed');
            name = String(name);
            if (version !== undefined) {
                version = enforce(version, Number.MAX_SAFE_INTEGER, 'open: the version');
                if (version === 0) throw new TypeError('open: a version is 1 or more');
            }
            return enqueue(name, (request) => opening(request, name, version));
        }
        deleteDatabase(name) {
            if (arguments.length < 1) throw new TypeError('deleteDatabase: a name is needed');
            name = String(name);
            return enqueue(name, (request) => deleting(request, name));
        }
        databases() {
            return new Promise((resolve, reject) => {
                tasks.push(() => {
                    try {
                        const list = N.list(), out = [];
                        for (let i = 0; i < list.length; i += 2) {
                            const version = shared.readSchema(list[i + 1]).version;
                            if (version) out.push({ name: list[i], version });
                        }
                        resolve(out);
                    } catch (e) {
                        reject(asError(e));
                    }
                });
                kick();
            });
        }
        cmp(first, second) {
            if (arguments.length < 2) throw new TypeError('cmp: 2 arguments are needed');
            const a = shared.toKey(first), b = shared.toKey(second);
            return a < b ? -1 : a > b ? 1 : 0;
        }
    }
    tag(IDBFactory, 'IDBFactory');

    // The page is going while its realm stays: nothing of it is called again.
    Object.defineProperty(g, '__brokit_idb_reset', {
        configurable: true, writable: true,
        value() {
            tasks = [];
            live = [];
            queues = new Map();
            connections = new Map();
            fresh.clear();
            telling.clear();
            scheduled = running = false;
            waiting = retry = 0;
            N.reset();
        },
    });
    // Whether a request, transaction or open has anything left to do.
    Object.defineProperty(g, '__brokit_idb_has_pending', {
        configurable: true, writable: true,
        value: () => tasks.length > 0 || live.length > 0 || queues.size > 0,
    });
    N.onWake(kick);
    N.onSettle(settle);

    // indexeddb_store.js adds to it: storeHandle, createStore, deleteStore,
    // schemaText, readSchema, saveSchema, restoreSchema, toKey.
    const shared = N.shared = {
        construction, own, illegal, tag, domError, enforce, nameList, issue, kick, transactions, requests,
    };

    Object.assign(g, {
        DOMStringList, IDBVersionChangeEvent, IDBRequest, IDBOpenDBRequest, IDBTransaction, IDBDatabase, IDBFactory,
        indexedDB: new IDBFactory(construction),
    });
})();
