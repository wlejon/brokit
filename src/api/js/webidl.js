// What Web IDL asks of every class, for the web classes written here: left on
// __brokit_web.idl (web_natives.h) for the files that run after this one.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const IteratorPrototype = Object.getPrototypeOf(Object.getPrototypeOf([][Symbol.iterator]()));

    function enumerable(object, skip) {
        for (const key of Object.getOwnPropertyNames(object)) {
            if (skip.includes(key)) continue;
            const d = Object.getOwnPropertyDescriptor(object, key);
            if (!d.enumerable && d.configurable) Object.defineProperty(object, key, { ...d, enumerable: true });
        }
    }

    // Makes a class an interface: its members enumerable, its name what
    // Object.prototype.toString says; and, unless `hidden`, a global.
    function expose(Class, { hidden = false } = {}) {
        enumerable(Class.prototype, ['constructor']);
        enumerable(Class, ['prototype', 'name', 'length']);
        Object.defineProperty(Class.prototype, Symbol.toStringTag, { value: Class.name, configurable: true });
        if (!hidden) {
            Object.defineProperty(globalThis, Class.name, { value: Class, writable: true, enumerable: false, configurable: true });
        }
        return Class;
    }

    function constants(Class, values) {
        for (const [name, value] of Object.entries(values)) {
            Object.defineProperty(Class, name, { value, enumerable: true });
            Object.defineProperty(Class.prototype, name, { value, enumerable: true });
        }
    }

    // An iterable<name, value> declaration. `pairs(this)` gives the live list
    // of [name, value], throwing for what is no instance.
    function iterable(Class, pairs) {
        const state = new WeakMap();
        const proto = Object.create(IteratorPrototype);
        Object.defineProperty(proto, 'next', {
            value: {
                next() {
                    const it = state.get(this);
                    if (!it) throw new TypeError(`${Class.name} Iterator.next: not an iterator of ${Class.name}`);
                    const list = pairs(it.target);
                    if (it.at >= list.length) return { value: undefined, done: true };
                    const [name, value] = list[it.at++];
                    return { value: it.kind === 'key' ? name : it.kind === 'value' ? value : [name, value], done: false };
                },
            }.next,
            writable: true, enumerable: true, configurable: true,
        });
        Object.defineProperty(proto, Symbol.toStringTag, { value: Class.name + ' Iterator', configurable: true });
        const make = (target, kind) => {
            pairs(target);
            const it = Object.create(proto);
            state.set(it, { target, kind, at: 0 });
            return it;
        };
        const members = {
            entries() { return make(this, 'both'); },
            keys() { return make(this, 'key'); },
            values() { return make(this, 'value'); },
            forEach(callback, thisArg = undefined) {
                pairs(this);
                needArgs(arguments, 1, `${Class.name}.forEach`);
                if (typeof callback !== 'function') throw new TypeError(`${Class.name}.forEach: the callback is not a function`);
                for (let i = 0; i < pairs(this).length; ++i) {
                    const [name, value] = pairs(this)[i];
                    callback.call(thisArg, value, name, this);
                }
            },
        };
        for (const name of Object.keys(members)) {
            Object.defineProperty(Class.prototype, name,
                { value: members[name], writable: true, enumerable: true, configurable: true });
        }
        Object.defineProperty(Class.prototype, Symbol.iterator,
            { value: Class.prototype.entries, writable: true, enumerable: false, configurable: true });
    }

    function needArgs(args, count, what) {
        if (args.length < count) {
            throw new TypeError(`${what}: ${count} argument${count === 1 ? '' : 's'} needed, and ${args.length} given`);
        }
    }

    // USVString: a lone surrogate is U+FFFD. (A template throws for a symbol.)
    const usv = (value) => `${value}`.toWellFormed();

    // ByteString.
    function byteString(value, what) {
        const s = `${value}`;
        for (let i = 0; i < s.length; ++i) {
            if (s.charCodeAt(i) > 255) throw new TypeError(`${what}: a character of '${s}' is not a byte`);
        }
        return s;
    }

    // A dictionary argument: undefined and null are an empty one.
    function dictionary(value, what) {
        if (value === undefined || value === null) return {};
        if (typeof value !== 'object' && typeof value !== 'function') throw new TypeError(`${what}: the options are not an object`);
        return value;
    }

    // `(sequence<sequence<T>> or record<K, V>)` as a list of pairs; `key` and
    // `value` convert.
    function pairsOf(init, what, key, value) {
        const pairs = [];
        const method = init[Symbol.iterator];
        if (method !== undefined && method !== null) {
            if (typeof method !== 'function') throw new TypeError(`${what}: not iterable`);
            for (const item of { [Symbol.iterator]: () => method.call(init) }) {
                if ((typeof item !== 'object' && typeof item !== 'function') || item === null || typeof item[Symbol.iterator] !== 'function') {
                    throw new TypeError(`${what}: an item is not a sequence`);
                }
                const pair = [...item];
                if (pair.length !== 2) throw new TypeError(`${what}: an item has ${pair.length} values, not a name and a value`);
                pairs.push([key(pair[0]), value(pair[1])]);
            }
            return pairs;
        }
        const at = new Map();
        for (const name of Reflect.ownKeys(init)) {
            const d = Reflect.getOwnPropertyDescriptor(init, name);
            if (!d || !d.enumerable) continue;
            const k = key(name), v = value(init[name]);
            if (at.has(k)) { pairs[at.get(k)][1] = v; continue; }
            at.set(k, pairs.length);
            pairs.push([k, v]);
        }
        return pairs;
    }

    const bufferLength = Object.getOwnPropertyDescriptor(ArrayBuffer.prototype, 'byteLength').get;
    const sharedLength = typeof SharedArrayBuffer === 'function'
        ? Object.getOwnPropertyDescriptor(SharedArrayBuffer.prototype, 'byteLength').get : null;
    const answers = (getter, value) => {
        try { getter.call(value); return true; } catch { return false; }
    };
    const isObject = (value) => value !== null && typeof value === 'object';
    const isArrayBuffer = (value) => isObject(value) && answers(bufferLength, value);
    const isSharedBuffer = (value) => isObject(value) && sharedLength !== null && answers(sharedLength, value);
    const isBufferSource = (value) => ArrayBuffer.isView(value) || isArrayBuffer(value);

    // A copy of a buffer source's bytes.
    function bytesOf(source) {
        const view = ArrayBuffer.isView(source)
            ? new Uint8Array(source.buffer, source.byteOffset, source.byteLength) : new Uint8Array(source);
        return new Uint8Array(view);
    }

    web.idl = {
        expose, constants, iterable, needArgs, usv, byteString, dictionary, pairsOf,
        isArrayBuffer, isSharedBuffer, isBufferSource, bytesOf,
    };
})();
