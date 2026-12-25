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
    // an object of that text. IndexedDB (indexeddb_codec.cpp) stores what
    // describe answers, and makes the object again with revive. A kind that is
    // cloned but not stored (ImageBitmap) is { name, is(value), clone(value) }.
    var platformTypes = [];

    Object.defineProperty(globalThis, '__brokitPlatformObjects', {
        configurable: true,
        value: {
            register: function(type) {
                platformTypes.push(type);
            },
            describe: function(value) {
                for (var i = 0; i < platformTypes.length; i++) {
                    if (!platformTypes[i].write || !platformTypes[i].is(value)) continue;
                    return [platformTypes[i].name, String(platformTypes[i].write(value))];
                }
                return null;
            },
            revive: function(name, text) {
                for (var i = 0; i < platformTypes.length; i++) {
                    if (platformTypes[i].name === name && platformTypes[i].read) return platformTypes[i].read(text);
                }
                throw new globalThis.DOMException('nothing here reads a stored ' + name, 'DataCloneError');
            }
        }
    });

    // (Its `streams` is there once the streams are installed, after this.)
    var web = globalThis.__brokit_web;

    // The objects cloned so far, each with its clone.
    function Memory() {
        this.clones = new Map();
    }
    Memory.prototype.push = function(entry) {
        this.clones.set(entry.src, entry.dst);
    };

    function refuse(message) {
        throw new globalThis.DOMException(message, 'DataCloneError');
    }

    var own = Object.prototype.hasOwnProperty;
    var viewKind = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get;
    var ErrorTypes = {
        EvalError: EvalError, RangeError: RangeError, ReferenceError: ReferenceError,
        SyntaxError: SyntaxError, TypeError: TypeError, URIError: URIError
    };
    var GeometryCopies = {
        DOMPoint: 'fromPoint', DOMPointReadOnly: 'fromPoint', DOMRect: 'fromRect', DOMRectReadOnly: 'fromRect',
        DOMQuad: 'fromQuad', DOMMatrix: 'fromMatrix', DOMMatrixReadOnly: 'fromMatrix'
    };

    // The class of a global name as it was first seen here: a page that takes
    // the name away still clones its instances.
    var classes = {};
    function classOf(name) {
        if (!own.call(classes, name)) {
            var C = globalThis[name];
            if (typeof C !== 'function') return null;
            classes[name] = C;
        }
        return classes[name];
    }

    // The primitive in a Boolean, Number, String or BigInt object.
    function unboxed(value) {
        if (value instanceof Boolean) return Boolean.prototype.valueOf.call(value);
        if (value instanceof Number) return Number.prototype.valueOf.call(value);
        if (value instanceof String) return String.prototype.valueOf.call(value);
        if (value instanceof BigInt) return BigInt.prototype.valueOf.call(value);
        return undefined;
    }

    function cloneBuffer(value, seen) {
        if (value.detached) refuse('Cannot clone detached ArrayBuffer');
        var copy;
        if (value.resizable) {
            copy = new ArrayBuffer(value.byteLength, { maxByteLength: value.maxByteLength });
            new Uint8Array(copy).set(new Uint8Array(value));
        } else {
            copy = value.slice(0);
        }
        seen.clones.set(value, copy);
        return copy;
    }

    // A view: its whole buffer is cloned, and views of one buffer share the clone.
    function cloneView(value, seen) {
        var kind = viewKind.call(value);
        var buffer = value.buffer;
        if (!seen.clones.has(buffer) && buffer.detached) refuse('Cannot clone a view of a detached buffer');
        // One that a resize left out of bounds: its members throw.
        var offset = 0, length = 0, outside = false;
        try {
            if (kind && buffer.resizable) value.indexOf(0);
            offset = value.byteOffset;
            length = kind ? value.length : value.byteLength;
        } catch (e) {
            outside = true;
        }
        if (outside) refuse('Cannot clone a view that is out of bounds of its buffer');
        var bufferClone = cloneValue(buffer, seen);
        var View = kind ? classOf(kind) : DataView;
        var copy = new View(bufferClone, offset, length);
        seen.clones.set(value, copy);
        return copy;
    }

    function cloneError(value, seen) {
        var name = value.name;
        var ErrorCtor = typeof name === 'string' && own.call(ErrorTypes, name) ? ErrorTypes[name] : Error;
        var copy = own.call(value, 'message') ? new ErrorCtor(String(value.message)) : new ErrorCtor();
        seen.clones.set(value, copy);
        var stack = value.stack;
        if (typeof stack === 'string') {
            Object.defineProperty(copy, 'stack', { value: stack, writable: true, enumerable: false, configurable: true });
        }
        if (own.call(value, 'cause')) {
            var cause = cloneValue(value.cause, seen);
            Object.defineProperty(copy, 'cause', { value: cause, writable: true, enumerable: false, configurable: true });
        }
        return copy;
    }

    function cloneArray(value, seen) {
        var copy = [];
        seen.clones.set(value, copy);
        var length = value.length;
        var filled = 0;
        for (var i = 0; i < length; i++) {
            if (!(i in value)) continue;
            copy[i] = cloneValue(value[i], seen);
            filled++;
        }
        if (copy.length !== length) copy.length = length;
        // Named properties are listed after the elements.
        var keys = Object.keys(value);
        for (var k = filled; k < keys.length; k++) copy[keys[k]] = cloneValue(value[keys[k]], seen);
        return copy;
    }

    function clonePlain(value, seen) {
        var copy = {};
        seen.clones.set(value, copy);
        var keys = Object.keys(value);
        for (var i = 0; i < keys.length; i++) copy[keys[i]] = cloneValue(value[keys[i]], seen);
        return copy;
    }

    // A platform object, or null for an object of the program's own.
    function clonePlatform(value) {
        // File (checked before Blob since File extends Blob)
        var File = classOf('File');
        if (File && value instanceof File) {
            return new File([value], value.name, {
                type: value.type,
                lastModified: value.lastModified,
                webkitRelativePath: value.webkitRelativePath
            });
        }
        var Blob = classOf('Blob');
        if (Blob && value instanceof Blob) return new Blob([value], { type: value.type });

        // One that some host class registered
        for (var i = 0; i < platformTypes.length; i++) {
            var type = platformTypes[i];
            if (type.is(value)) return type.clone ? type.clone(value) : type.read(type.write(value));
        }

        // A stream goes only by transfer
        var streams = web && web.streams;
        if (streams && streams.isStream(value)) refuse('A stream cannot be cloned, only transferred.');

        // Any other instance of a global class that names itself: a Response,
        // a Node, a Promise, a WeakMap. (The program's own classes are plain.)
        var tag = value[Symbol.toStringTag];
        if (typeof tag !== 'string' || typeof globalThis[tag] !== 'function') return null;
        var Class = classOf(tag);
        if (!(value instanceof Class)) return null;
        if (own.call(GeometryCopies, tag)) return Class[GeometryCopies[tag]](value);
        refuse(tag + ' cannot be cloned.');
    }

    function cloneValue(value, seen) {
        // Primitives
        if (value === null || value === undefined) return value;
        var t = typeof value;
        if (t === 'boolean' || t === 'number' || t === 'string' || t === 'bigint') return value;
        if (t === 'symbol') refuse('Symbols cannot be cloned.');
        if (t === 'function') refuse('Functions cannot be cloned.');

        // Circular reference / transfer check
        var clones = seen.clones;
        var known = clones.get(value);
        if (known !== undefined) return known;

        if (Array.isArray(value)) return cloneArray(value, seen);
        var proto = Object.getPrototypeOf(value);
        if (proto === Object.prototype || proto === null) return clonePlain(value, seen);

        if (ArrayBuffer.isView(value)) return cloneView(value, seen);
        if (value instanceof ArrayBuffer) return cloneBuffer(value, seen);
        // Shared memory stays shared.
        if (typeof SharedArrayBuffer !== 'undefined' && value instanceof SharedArrayBuffer) return value;

        var copy;
        if (value instanceof Map) {
            copy = new Map();
            clones.set(value, copy);
            value.forEach(function(v, k) {
                copy.set(cloneValue(k, seen), cloneValue(v, seen));
            });
            return copy;
        }
        if (value instanceof Set) {
            copy = new Set();
            clones.set(value, copy);
            value.forEach(function(v) {
                copy.add(cloneValue(v, seen));
            });
            return copy;
        }

        if (value instanceof globalThis.DOMException) {
            copy = new globalThis.DOMException(value.message, value.name);
        } else if (value instanceof Error) {
            return cloneError(value, seen);
        } else if (value instanceof Date) {
            copy = new Date(value.getTime());
        } else if (value instanceof RegExp) {
            copy = new RegExp(value.source, value.flags);
        } else {
            var primitive = unboxed(value);
            copy = primitive !== undefined ? Object(primitive) : clonePlatform(value);
        }
        if (copy === null) return clonePlain(value, seen);
        clones.set(value, copy);
        return copy;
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
        var seen = new Memory();
        var toDetach = [];
        var streamTransfers = [];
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
                    cloneBuffer(item, seen);
                    toDetach.push(item);
                } else if (typeof MessagePort !== 'undefined' && item instanceof MessagePort) {
                    seen.push({ src: item, dst: item });
                } else {
                    var transfer = web && web.streams ? web.streams.transferOf(item) : null;
                    if (!transfer) throw new globalThis.DOMException('Transfer list element is not transferable', 'DataCloneError');
                    seen.push({ src: item, dst: transfer.clone });
                    streamTransfers.push(transfer);
                }
            }
        }
        // Serialize first, detach after (HTML StructuredSerializeWithTransfer):
        // a view of a transferred buffer in the payload reads its offset and
        // length from the live buffer. A clone error leaves nothing detached.
        var result = cloneValue(value, seen);
        for (var di = 0; di < toDetach.length; di++) detachArrayBuffer(toDetach[di]);
        for (var si = 0; si < streamTransfers.length; si++) streamTransfers[si].commit();
        return result;
    };
})();
