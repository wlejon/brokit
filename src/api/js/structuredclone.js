(function() {
    if (typeof globalThis.DOMException === 'undefined') {
        var _DOMException = function DOMException(message, name) {
            this.message = message || '';
            this.name = name || 'Error';
        };
        _DOMException.prototype = Object.create(Error.prototype);
        _DOMException.prototype.constructor = _DOMException;
        globalThis.DOMException = _DOMException;
    }

    var TypedArrayTypes = [
        'Int8Array', 'Uint8Array', 'Uint8ClampedArray',
        'Int16Array', 'Uint16Array',
        'Int32Array', 'Uint32Array',
        'Float32Array', 'Float64Array',
        'BigInt64Array', 'BigUint64Array'
    ];

    // Detach a transferred buffer once the value has been cloned (its bytes
    // already live in the clone), so views of it in the payload were still
    // readable while cloning.
    function detachArrayBuffer(ab) {
        if (typeof ab.transfer === 'function') {
            ab.transfer(0);
            return;
        }
        try {
            new Uint8Array(ab).fill(0);
        } catch (e) {}
        try {
            Object.defineProperty(ab, 'byteLength', { value: 0 });
            Object.defineProperty(ab, 'detached', { value: true });
        } catch (e) {}
    }

    // Platform objects that can be cloned and stored (FileSystemHandle). A
    // host registers a kind as { name, prototype, is(value), write(value),
    // read(text) }: write gives the text that names the object, and read makes
    // an object of that text. IndexedDB, which keeps values as JSON, stores
    // one as { STORED_KIND: name, data: text } through stringify and parse.
    var STORED_KIND = '__brokit:platform-object';
    var platformTypes = [];
    var storing = false;

    function revivePlatformObjects(value) {
        if (value === null || typeof value !== 'object') return value;
        if (typeof value[STORED_KIND] === 'string') {
            for (var i = 0; i < platformTypes.length; i++) {
                if (platformTypes[i].name === value[STORED_KIND]) return platformTypes[i].read(String(value.data));
            }
            return value;
        }
        var keys = Object.keys(value);
        for (var ki = 0; ki < keys.length; ki++) {
            var was = value[keys[ki]];
            var is = revivePlatformObjects(was);
            if (is !== was) value[keys[ki]] = is;
        }
        return value;
    }

    Object.defineProperty(globalThis, '__brokitPlatformObjects', {
        configurable: true,
        value: {
            register: function(type) {
                platformTypes.push(type);
                Object.defineProperty(type.prototype, 'toJSON', {
                    configurable: true,
                    writable: true,
                    value: function toJSON() {
                        var out = {};
                        if (storing) {
                            out[STORED_KIND] = type.name;
                            out.data = type.write(this);
                        }
                        return out;
                    }
                });
            },
            stringify: function(value) {
                storing = true;
                try {
                    return JSON.stringify(value);
                } finally {
                    storing = false;
                }
            },
            parse: function(text) {
                var value = JSON.parse(text);
                return String(text).indexOf(STORED_KIND) === -1 ? value : revivePlatformObjects(value);
            }
        }
    });

    function seenTarget(seen, src) {
        for (var i = 0; i < seen.length; i++) {
            if (seen[i].src === src) return seen[i].dst;
        }
        return null;
    }

    function cloneValue(value, seen) {
        // Primitives
        if (value === null || value === undefined) return value;
        var t = typeof value;
        if (t === 'boolean' || t === 'number' || t === 'string' || t === 'bigint') return value;

        if (t === 'symbol') {
            throw new globalThis.DOMException('Symbols cannot be cloned.', 'DataCloneError');
        }
        if (t === 'function') {
            throw new globalThis.DOMException('Functions cannot be cloned.', 'DataCloneError');
        }

        // Circular reference / transfer check
        for (var i = 0; i < seen.length; i++) {
            if (seen[i].src === value) return seen[i].dst;
        }

        // Date
        if (value instanceof Date) {
            return new Date(value.getTime());
        }

        // RegExp
        if (value instanceof RegExp) {
            return new RegExp(value.source, value.flags);
        }

        // Error types
        if (value instanceof Error) {
            var ErrorCtor = value.constructor || Error;
            try {
                var errClone = new ErrorCtor(value.message);
            } catch(e) {
                var errClone = new Error(value.message);
            }
            errClone.name = value.name;
            if (value.stack) errClone.stack = value.stack;
            if (value.cause !== undefined) errClone.cause = cloneValue(value.cause, seen);
            return errClone;
        }

        // ArrayBuffer
        if (value instanceof ArrayBuffer) {
            if (value.detached) {
                throw new globalThis.DOMException('Cannot clone detached ArrayBuffer', 'DataCloneError');
            }
            var cloned = value.slice(0);
            seen.push({ src: value, dst: cloned });
            return cloned;
        }

        // TypedArrays
        for (var ti = 0; ti < TypedArrayTypes.length; ti++) {
            var TACtor = globalThis[TypedArrayTypes[ti]];
            if (TACtor && value instanceof TACtor) {
                // A view whose buffer is cloned (or transferred) elsewhere in
                // the payload shares that buffer's clone.
                var abTarget = seenTarget(seen, value.buffer);
                if (!abTarget && value.buffer && value.buffer.detached) {
                    throw new globalThis.DOMException('Cannot clone TypedArray with detached buffer', 'DataCloneError');
                }
                var abClone = abTarget ? abTarget : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
                var taClone = abTarget ? new TACtor(abClone, value.byteOffset, value.length) : new TACtor(abClone);
                seen.push({ src: value, dst: taClone });
                return taClone;
            }
        }

        // DataView
        if (typeof DataView !== 'undefined' && value instanceof DataView) {
            var abTargetDv = seenTarget(seen, value.buffer);
            if (!abTargetDv && value.buffer && value.buffer.detached) {
                throw new globalThis.DOMException('Cannot clone DataView with detached buffer', 'DataCloneError');
            }
            var dvBuf = abTargetDv ? abTargetDv : value.buffer.slice(value.byteOffset, value.byteOffset + value.byteLength);
            var dvClone = new DataView(dvBuf, abTargetDv ? value.byteOffset : 0, value.byteLength);
            seen.push({ src: value, dst: dvClone });
            return dvClone;
        }

        // Map
        if (value instanceof Map) {
            var mapClone = new Map();
            seen.push({ src: value, dst: mapClone });
            value.forEach(function(v, k) {
                mapClone.set(cloneValue(k, seen), cloneValue(v, seen));
            });
            return mapClone;
        }

        // Set
        if (value instanceof Set) {
            var setClone = new Set();
            seen.push({ src: value, dst: setClone });
            value.forEach(function(v) {
                setClone.add(cloneValue(v, seen));
            });
            return setClone;
        }

        // WeakMap / WeakSet / Promise — not cloneable
        if (typeof WeakMap !== 'undefined' && value instanceof WeakMap) {
            throw new globalThis.DOMException('WeakMap cannot be cloned.', 'DataCloneError');
        }
        if (typeof WeakSet !== 'undefined' && value instanceof WeakSet) {
            throw new globalThis.DOMException('WeakSet cannot be cloned.', 'DataCloneError');
        }
        if (typeof Promise !== 'undefined' && value instanceof Promise) {
            throw new globalThis.DOMException('Promise cannot be cloned.', 'DataCloneError');
        }

        // Array
        if (Array.isArray(value)) {
            var arrClone = [];
            seen.push({ src: value, dst: arrClone });
            for (var ai = 0; ai < value.length; ai++) {
                arrClone.push(cloneValue(value[ai], seen));
            }
            return arrClone;
        }

        // File (checked before Blob since File extends Blob)
        if (typeof File !== 'undefined' && value instanceof File) {
            var fileClone = new File([value], value.name, {
                type: value.type,
                lastModified: value.lastModified,
                webkitRelativePath: value.webkitRelativePath
            });
            seen.push({ src: value, dst: fileClone });
            return fileClone;
        }

        // Blob
        if (typeof Blob !== 'undefined' && value instanceof Blob) {
            var blobClone = new Blob([value], { type: value.type });
            seen.push({ src: value, dst: blobClone });
            return blobClone;
        }

        // A platform object some host class registered
        for (var pi = 0; pi < platformTypes.length; pi++) {
            if (platformTypes[pi].is(value)) {
                var platformClone = platformTypes[pi].read(platformTypes[pi].write(value));
                seen.push({ src: value, dst: platformClone });
                return platformClone;
            }
        }

        // Plain object
        var objClone = {};
        seen.push({ src: value, dst: objClone });
        var keys = Object.keys(value);
        for (var ki = 0; ki < keys.length; ki++) {
            objClone[keys[ki]] = cloneValue(value[keys[ki]], seen);
        }
        return objClone;
    }

    globalThis.structuredClone = function structuredClone(value, options) {
        var transferList = [];
        if (options) {
            if (Array.isArray(options)) {
                transferList = options;
            } else if (Array.isArray(options.transfer)) {
                transferList = options.transfer;
            }
        }
        var seen = [];
        var toDetach = [];
        if (transferList.length > 0) {
            for (var ti = 0; ti < transferList.length; ti++) {
                for (var tj = ti + 1; tj < transferList.length; tj++) {
                    if (transferList[ti] === transferList[tj]) {
                        throw new globalThis.DOMException('Duplicate transferable in transfer list', 'DataCloneError');
                    }
                }
            }
            for (var i = 0; i < transferList.length; i++) {
                var item = transferList[i];
                if (item instanceof ArrayBuffer) {
                    if (item.detached) {
                        throw new globalThis.DOMException('Cannot transfer detached ArrayBuffer', 'DataCloneError');
                    }
                    seen.push({ src: item, dst: item.slice(0) });
                    toDetach.push(item);
                } else if (typeof MessagePort !== 'undefined' && item instanceof MessagePort) {
                    seen.push({ src: item, dst: item });
                } else {
                    throw new globalThis.DOMException('Transfer list element is not transferable', 'DataCloneError');
                }
            }
        }
        // Serialize first, detach after (HTML StructuredSerializeWithTransfer):
        // a view of a transferred buffer in the payload reads its offset and
        // length from the live buffer. A clone error leaves nothing detached.
        var result = cloneValue(value, seen);
        for (var di = 0; di < toDetach.length; di++) detachArrayBuffer(toDetach[di]);
        return result;
    };
})();
