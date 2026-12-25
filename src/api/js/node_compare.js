// util.types, and the deep comparisons util.isDeepStrictEqual and assert share.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var util = node('util');
    var has = Object.prototype.hasOwnProperty;

    function tag(v) { return Object.prototype.toString.call(v).slice(8, -1); }
    function tagged(name) { return function(v) { return v !== null && typeof v === 'object' && tag(v) === name; }; }
    function kindOf(name) {
        var C = globalThis[name];
        return typeof C === 'function' ? function(v) { return v instanceof C; } : function() { return false; };
    }
    function isObject(v) { return v !== null && typeof v === 'object'; }

    var types = {
        isDate: tagged('Date'),
        isRegExp: tagged('RegExp'),
        isMap: tagged('Map'),
        isSet: tagged('Set'),
        isWeakMap: tagged('WeakMap'),
        isWeakSet: tagged('WeakSet'),
        isArrayBuffer: tagged('ArrayBuffer'),
        isSharedArrayBuffer: tagged('SharedArrayBuffer'),
        isAnyArrayBuffer: function(v) { return types.isArrayBuffer(v) || types.isSharedArrayBuffer(v); },
        isDataView: function(v) { return ArrayBuffer.isView(v) && tag(v) === 'DataView'; },
        isTypedArray: function(v) { return ArrayBuffer.isView(v) && tag(v) !== 'DataView'; },
        isArrayBufferView: function(v) { return ArrayBuffer.isView(v); },
        isPromise: function(v) { return isObject(v) && (v instanceof Promise || tag(v) === 'Promise'); },
        isNativeError: function(v) { return isObject(v) && (v instanceof Error || tag(v) === 'Error'); },
        isMapIterator: tagged('Map Iterator'),
        isSetIterator: tagged('Set Iterator'),
        isGeneratorObject: function(v) { return isObject(v) && /Generator$/.test(tag(v)); },
        isAsyncFunction: function(v) { return typeof v === 'function' && /^Async/.test(tag(v)); },
        isGeneratorFunction: function(v) { return typeof v === 'function' && /GeneratorFunction$/.test(tag(v)); },
        isArgumentsObject: tagged('Arguments'),
        isStringObject: tagged('String'),
        isNumberObject: tagged('Number'),
        isBooleanObject: tagged('Boolean'),
        isBigIntObject: function(v) { return isObject(v) && tag(v) === 'BigInt' && typeof v.valueOf() === 'bigint'; },
        isSymbolObject: function(v) { return isObject(v) && tag(v) === 'Symbol' && typeof v.valueOf() === 'symbol'; },
        isBoxedPrimitive: function(v) {
            return types.isStringObject(v) || types.isNumberObject(v) || types.isBooleanObject(v) ||
                types.isBigIntObject(v) || types.isSymbolObject(v);
        },
        // A Proxy cannot be told from what it stands for.
        isProxy: function() { return false; },
        isExternal: function() { return false; },
        isModuleNamespaceObject: tagged('Module'),
        isCryptoKey: kindOf('CryptoKey'),
        isKeyObject: function(v) { return isObject(v) && !!v.constructor && /KeyObject$/.test(String(v.constructor.name)); }
    };
    ['Uint8Array', 'Uint8ClampedArray', 'Uint16Array', 'Uint32Array', 'Int8Array', 'Int16Array', 'Int32Array',
        'Float16Array', 'Float32Array', 'Float64Array', 'BigInt64Array', 'BigUint64Array'].forEach(function(name) {
        types['is' + name] = function(v) { return ArrayBuffer.isView(v) && tag(v) === name; };
    });

    // ── Deep comparison ──────────────────────────────────────────────────────

    function keysOf(v, strict) {
        var keys = Object.keys(v);
        if (!strict) return keys;
        return keys.concat(Object.getOwnPropertySymbols(v).filter(function(s) {
            return Object.prototype.propertyIsEnumerable.call(v, s);
        }));
    }

    function bytes(v) {
        return v instanceof ArrayBuffer ? new Uint8Array(v)
            : ArrayBuffer.isView(v) ? new Uint8Array(v.buffer, v.byteOffset, v.byteLength) : new Uint8Array(v);
    }

    function sameBytes(a, b) {
        var x = bytes(a), y = bytes(b);
        if (x.length !== y.length) return false;
        for (var i = 0; i < x.length; i++) if (x[i] !== y[i]) return false;
        return true;
    }

    // `mode`: 'strict' (Object.is, prototypes), 'loose' (==), or 'partial'
    // (strict, where b need only be part of a).
    function equal(a, b, mode, memo) {
        var strict = mode !== 'loose';
        if (a === b) return a !== 0 || !strict || Object.is(a, b);
        if (strict) {
            if (typeof a !== 'object') return typeof a === 'number' && a !== a && b !== b;
            if (typeof b !== 'object' || a === null || b === null) return false;
            if (Object.getPrototypeOf(a) !== Object.getPrototypeOf(b)) return false;
        } else {
            if (a === null || typeof a !== 'object') {
                return (b === null || typeof b !== 'object') && (a == b || (a !== a && b !== b));   // eslint-disable-line eqeqeq
            }
            if (b === null || typeof b !== 'object') return false;
        }
        var kind = tag(a);
        if (kind !== tag(b) || Array.isArray(a) !== Array.isArray(b)) return false;
        var partial = mode === 'partial';
        var keysA, keysB;

        if (Array.isArray(a)) {
            if (partial ? a.length < b.length : a.length !== b.length) return false;
            if (partial) return partOfArray(a, b, memo);
        } else if (types.isDate(a)) {
            if (Date.prototype.getTime.call(a) !== Date.prototype.getTime.call(b) && !(isNaN(a) && isNaN(b))) return false;
        } else if (types.isRegExp(a)) {
            if (a.source !== b.source || a.flags !== b.flags || a.lastIndex !== b.lastIndex) return false;
        } else if (types.isNativeError(a)) {
            if (a.message !== b.message || a.name !== b.name) return false;
            if (('cause' in a) !== ('cause' in b) || ('cause' in a && !recurse(a, b, a.cause, b.cause, mode, memo))) return false;
            if (Array.isArray(a.errors) && !recurse(a, b, a.errors, b.errors, mode, memo)) return false;
        } else if (ArrayBuffer.isView(a)) {
            if (kind === 'Float32Array' || kind === 'Float64Array') {
                if (a.length !== b.length) return false;
                for (var f = 0; f < a.length; f++) if (strict ? !Object.is(a[f], b[f]) : a[f] !== b[f] && (a[f] === a[f] || b[f] === b[f])) return false;
            } else if (!sameBytes(a, b)) {
                return false;
            }
            return ownBeyondIndex(a, b, mode, memo);
        } else if (types.isAnyArrayBuffer(a)) {
            if (!sameBytes(a, b)) return false;
        } else if (types.isBoxedPrimitive(a)) {
            if (!Object.is(a.valueOf(), b.valueOf())) return false;
        } else if (types.isWeakMap(a) || types.isWeakSet(a) || types.isPromise(a)) {
            return false;   // (their contents cannot be seen)
        } else if ((types.isMap(a) || types.isSet(a)) && (partial ? a.size < b.size : a.size !== b.size)) {
            return false;
        }

        keysA = keysOf(a, strict);
        keysB = keysOf(b, strict);
        if (!partial && keysA.length !== keysB.length) return false;
        for (var i = 0; i < keysB.length; i++) {
            if (!Object.prototype.propertyIsEnumerable.call(a, keysB[i])) return false;
        }

        // Two that hold each other are equal if everything else is.
        if (!memo) memo = { a: new Map(), b: new Map(), at: 0 };
        var seenA = memo.a.get(a), seenB = memo.b.get(b);
        if (seenA !== undefined && seenB !== undefined) return seenA === seenB;
        memo.at++;
        memo.a.set(a, memo.at);
        memo.b.set(b, memo.at);
        var same = inside(a, b, keysB, mode, memo);
        memo.a.delete(a);
        memo.b.delete(b);
        return same;
    }

    function recurse(a, b, x, y, mode, memo) {
        if (!memo) memo = { a: new Map(), b: new Map(), at: 0 };
        if (memo.a.has(a) && memo.b.has(b)) return equal(x, y, mode, memo);
        memo.at++;
        memo.a.set(a, memo.at);
        memo.b.set(b, memo.at);
        var same = equal(x, y, mode, memo);
        memo.a.delete(a);
        memo.b.delete(b);
        return same;
    }

    function ownBeyondIndex(a, b, mode, memo) {
        function own(v) { return Object.keys(v).filter(function(k) { return !/^\d+$/.test(k); }); }
        var ka = own(a), kb = own(b);
        return ka.length === kb.length && kb.every(function(k) { return has.call(a, k) && equal(a[k], b[k], mode, memo); });
    }

    function partOfArray(a, b, memo) {
        var at = 0;
        for (var i = 0; i < b.length; i++) {
            while (at < a.length && !equal(a[at], b[i], 'partial', memo)) at++;
            if (at++ >= a.length) return false;
        }
        return true;
    }

    function inside(a, b, keys, mode, memo) {
        var i;
        if (types.isSet(a)) {
            var left = Array.from(a), loose = [];
            b.forEach(function(v) {
                if (a.has(v)) left.splice(left.indexOf(v) < 0 ? left.findIndex(function(x) { return x !== x; }) : left.indexOf(v), 1);
                else loose.push(v);
            });
            for (i = 0; i < loose.length; i++) {
                if (mode !== 'loose' && !isObject(loose[i])) return false;
                var found = left.findIndex(function(x) { return equal(x, loose[i], mode, memo); });
                if (found < 0) return false;
                left.splice(found, 1);
            }
        } else if (types.isMap(a)) {
            var entries = Array.from(a), rest = Array.from(b);
            for (i = 0; i < rest.length; i++) {
                var key = rest[i][0], value = rest[i][1], at = -1;
                if (a.has(key)) {
                    if (!equal(a.get(key), value, mode, memo)) return false;
                    at = entries.findIndex(function(e) { return e[0] === key || (e[0] !== e[0] && key !== key); });
                } else {
                    if (mode !== 'loose' && !isObject(key)) return false;
                    at = entries.findIndex(function(e) { return equal(e[0], key, mode, memo) && equal(e[1], value, mode, memo); });
                    if (at < 0) return false;
                }
                entries.splice(at, 1);
            }
        }
        for (i = 0; i < keys.length; i++) {
            if (!equal(a[keys[i]], b[keys[i]], mode, memo)) return false;
        }
        return true;
    }

    util.types = types;
    util.isDeepStrictEqual = function(a, b) { return equal(a, b, 'strict'); };
    globalThis.__brokit_deep_equal = equal;
})();
