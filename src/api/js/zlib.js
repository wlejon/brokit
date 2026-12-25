// Node-compatible `zlib` module: gzip, zlib and raw DEFLATE, Brotli and
// Zstandard, and xz, bzip2 and lz4, which Node has not got; each as a function that answers at once (*Sync), one with a
// callback, and a Transform. The codecs are native (__brokit_zlib, zlib.cpp),
// and all of them work on this thread; the callback forms in a later
// microtask.

(function() {
    'use strict';

    var native = globalThis.__brokit_zlib;
    var node = globalThis.__brokit_node;
    var Transform = node('stream').Transform;
    var Buffer = globalThis.Buffer;
    var MAX_OUTPUT = 0x7FFFFFC0;

    var constants = {
        Z_NO_FLUSH: 0, Z_PARTIAL_FLUSH: 1, Z_SYNC_FLUSH: 2, Z_FULL_FLUSH: 3, Z_FINISH: 4, Z_BLOCK: 5,
        Z_OK: 0, Z_STREAM_END: 1, Z_NEED_DICT: 2, Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3,
        Z_MEM_ERROR: -4, Z_BUF_ERROR: -5, Z_VERSION_ERROR: -6,
        Z_NO_COMPRESSION: 0, Z_BEST_SPEED: 1, Z_BEST_COMPRESSION: 9, Z_DEFAULT_COMPRESSION: -1,
        Z_FILTERED: 1, Z_HUFFMAN_ONLY: 2, Z_RLE: 3, Z_FIXED: 4, Z_DEFAULT_STRATEGY: 0, ZLIB_VERNUM: 4880,
        DEFLATE: 1, INFLATE: 2, GZIP: 3, GUNZIP: 4, DEFLATERAW: 5, INFLATERAW: 6, UNZIP: 7,
        BROTLI_DECODE: 8, BROTLI_ENCODE: 9, ZSTD_COMPRESS: 10, ZSTD_DECOMPRESS: 11,
        Z_MIN_WINDOWBITS: 8, Z_MAX_WINDOWBITS: 15, Z_DEFAULT_WINDOWBITS: 15,
        Z_MIN_CHUNK: 64, Z_MAX_CHUNK: Infinity, Z_DEFAULT_CHUNK: 16384,
        Z_MIN_MEMLEVEL: 1, Z_MAX_MEMLEVEL: 9, Z_DEFAULT_MEMLEVEL: 8,
        Z_MIN_LEVEL: -1, Z_MAX_LEVEL: 9, Z_DEFAULT_LEVEL: -1,

        BROTLI_OPERATION_PROCESS: 0, BROTLI_OPERATION_FLUSH: 1, BROTLI_OPERATION_FINISH: 2,
        BROTLI_OPERATION_EMIT_METADATA: 3,
        BROTLI_PARAM_MODE: 0, BROTLI_MODE_GENERIC: 0, BROTLI_MODE_TEXT: 1, BROTLI_MODE_FONT: 2,
        BROTLI_DEFAULT_MODE: 0,
        BROTLI_PARAM_QUALITY: 1, BROTLI_MIN_QUALITY: 0, BROTLI_MAX_QUALITY: 11, BROTLI_DEFAULT_QUALITY: 11,
        BROTLI_PARAM_LGWIN: 2, BROTLI_MIN_WINDOW_BITS: 10, BROTLI_MAX_WINDOW_BITS: 24,
        BROTLI_LARGE_MAX_WINDOW_BITS: 30, BROTLI_DEFAULT_WINDOW: 22,
        BROTLI_PARAM_LGBLOCK: 3, BROTLI_MIN_INPUT_BLOCK_BITS: 16, BROTLI_MAX_INPUT_BLOCK_BITS: 24,
        BROTLI_PARAM_DISABLE_LITERAL_CONTEXT_MODELING: 4, BROTLI_PARAM_SIZE_HINT: 5,
        BROTLI_PARAM_LARGE_WINDOW: 6, BROTLI_PARAM_NPOSTFIX: 7, BROTLI_PARAM_NDIRECT: 8,
        BROTLI_DECODER_RESULT_ERROR: 0, BROTLI_DECODER_RESULT_SUCCESS: 1,
        BROTLI_DECODER_RESULT_NEEDS_MORE_INPUT: 2, BROTLI_DECODER_RESULT_NEEDS_MORE_OUTPUT: 3,
        BROTLI_DECODER_PARAM_DISABLE_RING_BUFFER_REALLOCATION: 0, BROTLI_DECODER_PARAM_LARGE_WINDOW: 1,

        ZSTD_e_continue: 0, ZSTD_e_flush: 1, ZSTD_e_end: 2,
        ZSTD_fast: 1, ZSTD_dfast: 2, ZSTD_greedy: 3, ZSTD_lazy: 4, ZSTD_lazy2: 5, ZSTD_btlazy2: 6,
        ZSTD_btopt: 7, ZSTD_btultra: 8, ZSTD_btultra2: 9,
        ZSTD_c_compressionLevel: 100, ZSTD_c_windowLog: 101, ZSTD_c_hashLog: 102, ZSTD_c_chainLog: 103,
        ZSTD_c_searchLog: 104, ZSTD_c_minMatch: 105, ZSTD_c_targetLength: 106, ZSTD_c_strategy: 107,
        ZSTD_c_enableLongDistanceMatching: 160, ZSTD_c_ldmHashLog: 161, ZSTD_c_ldmMinMatch: 162,
        ZSTD_c_ldmBucketSizeLog: 163, ZSTD_c_ldmHashRateLog: 164,
        ZSTD_c_contentSizeFlag: 200, ZSTD_c_checksumFlag: 201, ZSTD_c_dictIDFlag: 202,
        ZSTD_c_nbWorkers: 400, ZSTD_c_jobSize: 401, ZSTD_c_overlapLog: 402,
        ZSTD_d_windowLogMax: 100, ZSTD_CLEVEL_DEFAULT: 3
    };
    Object.freeze(constants);

    var codes = {
        Z_OK: 0, Z_STREAM_END: 1, Z_NEED_DICT: 2, Z_ERRNO: -1, Z_STREAM_ERROR: -2, Z_DATA_ERROR: -3,
        Z_MEM_ERROR: -4, Z_BUF_ERROR: -5, Z_VERSION_ERROR: -6,
        '0': 'Z_OK', '1': 'Z_STREAM_END', '2': 'Z_NEED_DICT', '-1': 'Z_ERRNO', '-2': 'Z_STREAM_ERROR',
        '-3': 'Z_DATA_ERROR', '-4': 'Z_MEM_ERROR', '-5': 'Z_BUF_ERROR', '-6': 'Z_VERSION_ERROR'
    };
    Object.freeze(codes);

    // What each class is: its format, and whether it compresses.
    var KINDS = {
        Gzip: ['gzip', true], Gunzip: ['gzip', false],
        Deflate: ['deflate', true], Inflate: ['deflate', false],
        DeflateRaw: ['deflate-raw', true], InflateRaw: ['deflate-raw', false],
        Unzip: ['unzip', false],
        BrotliCompress: ['brotli', true], BrotliDecompress: ['brotli', false],
        ZstdCompress: ['zstd', true], ZstdDecompress: ['zstd', false],
        // brokit's own
        XzCompress: ['xz', true], XzDecompress: ['xz', false],
        Bzip2Compress: ['bzip2', true], Bzip2Decompress: ['bzip2', false],
        Lz4Compress: ['lz4', true], Lz4Decompress: ['lz4', false]
    };

    // Those whose options are `level` and the like, as DEFLATE's are: the least level and the most.
    var LEVELS = { xz: [0, 9], bzip2: [1, 9], lz4: [1, 12] };

    function coded(error, code) {
        error.code = code;
        return error;
    }

    function toBytes(data, encoding) {
        if (typeof data === 'string') return Buffer.from(data, encoding || 'utf8');
        if (data instanceof Uint8Array) return data;
        if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        if (data instanceof ArrayBuffer) return new Uint8Array(data);
        throw coded(new TypeError('The "buffer" argument must be of type string or an instance of Buffer, ' +
            'TypedArray, DataView, or ArrayBuffer'), 'ERR_INVALID_ARG_TYPE');
    }

    function toBuffer(u8) { return Buffer.from(u8.buffer, u8.byteOffset, u8.byteLength); }

    function whole(options, name, low, high) {
        var v = options[name];
        if (v === undefined || v === null) return undefined;
        if (typeof v !== 'number') {
            throw coded(new TypeError('The "options.' + name + '" property must be of type number'), 'ERR_INVALID_ARG_TYPE');
        }
        if (!(v >= low && v <= high)) {
            throw coded(new RangeError('The value of "options.' + name + '" is out of range. It must be >= ' + low +
                ' and <= ' + high + '. Received ' + v), 'ERR_OUT_OF_RANGE');
        }
        return v;
    }

    function parameter(options, key, low, high) {
        var v = options.params ? options.params[key] : undefined;
        if (v === undefined) return undefined;
        if (typeof v === 'boolean') v = v ? 1 : 0;
        if (typeof v !== 'number' || !(v >= low && v <= high)) {
            throw coded(new RangeError('Setting parameter ' + key + ' to ' + v + ' failed'), 'ERR_ZLIB_INITIALIZATION_FAILED');
        }
        return v;
    }

    function createCodec(kind, options) {
        var format = KINDS[kind][0], compress = KINDS[kind][1];
        var level, windowBits, mode, checksum, size, dictionary, memLevel, strategy;
        if (options.dictionary !== undefined && options.dictionary !== null) dictionary = toBytes(options.dictionary);
        if (format === 'brotli') {
            if (compress) {
                level = parameter(options, constants.BROTLI_PARAM_QUALITY, 0, 11);
                windowBits = parameter(options, constants.BROTLI_PARAM_LGWIN, 10, 24);
                mode = parameter(options, constants.BROTLI_PARAM_MODE, 0, 2);
                size = parameter(options, constants.BROTLI_PARAM_SIZE_HINT, 0, 0xffffffff);
                if (!size) size = undefined;
            }
            dictionary = undefined;
        } else if (format === 'zstd') {
            if (compress) {
                level = parameter(options, constants.ZSTD_c_compressionLevel, -131072, 22);
                if (level === 0) level = undefined;
                windowBits = parameter(options, constants.ZSTD_c_windowLog, 0, 31);
                checksum = parameter(options, constants.ZSTD_c_checksumFlag, 0, 1);
                size = options.pledgedSrcSize;
            } else {
                windowBits = parameter(options, constants.ZSTD_d_windowLogMax, 0, 31);
            }
        } else if (LEVELS[format]) {
            if (compress) level = whole(options, 'level', LEVELS[format][0], LEVELS[format][1]);
            if (format === 'xz') windowBits = whole(options, 'windowBits', 12, compress ? 30 : 32);
            size = options.pledgedSrcSize;
        } else {
            level = whole(options, 'level', -1, 10);   // (10, brokit's own: the smallest, and slow)
            if (level === -1) level = undefined;
            // (0, for a decoder, is whatever the data says.)
            var fromData = !compress && kind !== 'InflateRaw' && options.windowBits === 0;
            windowBits = fromData ? undefined : whole(options, 'windowBits', kind === 'Gzip' ? 9 : 8, 15);
            memLevel = whole(options, 'memLevel', 1, 9);
            strategy = whole(options, 'strategy', 0, 4);
            size = options.pledgedSrcSize;
            if (format === 'gzip') dictionary = undefined;   // (which has none)
        }
        return native.create(format, compress, level, windowBits, mode, !!checksum, size, dictionary, memLevel, strategy);
    }

    // Runs the codec, with errors as Node has them.
    function run(codec, bytes, op, limit) {
        var out;
        try {
            out = codec.run(bytes, op, limit);
        } catch (e) {
            var short = /data is cut short$/.test(e.message);
            var code = short ? 'Z_BUF_ERROR' : e.message === 'Missing dictionary' ? 'Z_NEED_DICT' : 'Z_DATA_ERROR';
            var error = coded(new Error(short ? 'unexpected end of file' : e.message), code);
            error.errno = constants[code];
            throw error;
        }
        if (out === undefined) {
            throw coded(new RangeError('Cannot create a Buffer larger than ' + limit + ' bytes'), 'ERR_BUFFER_TOO_LARGE');
        }
        return toBuffer(out);
    }

    function outputLimit(options) {
        var limit = whole(options, 'maxOutputLength', 1, Infinity);
        return limit === undefined ? MAX_OUTPUT : Math.min(limit, MAX_OUTPUT);
    }

    // The last operation: a decoder told to end with a flush takes data that is cut short.
    function lastOperation(kind, options) {
        var f = options.finishFlush;
        if (f === undefined || f === null) return 2;
        var finish = /^(?:gzip|deflate|deflate-raw|unzip)$/.test(KINDS[kind][0]) ? constants.Z_FINISH : 2;
        return f === finish ? 2 : 1;
    }

    function once(kind, data, options) {
        options = options || {};
        var bytes = toBytes(data), limit = outputLimit(options);
        var sized = options;
        if (KINDS[kind][1] && options.pledgedSrcSize === undefined) {
            sized = Object.assign({}, options, { pledgedSrcSize: bytes.length });
        }
        var out = run(createCodec(kind, sized), bytes, lastOperation(kind, options), limit);
        return options.info ? { buffer: out, engine: new classes[kind](options) } : out;
    }

    function later(fn) { Promise.resolve().then(fn); }

    // ── The streams ──────────────────────────────────────────────────────────

    // Transforms. A flush() goes the way of what is written, in its turn, as
    // this empty chunk.
    var FLUSH = Buffer.alloc(0);

    function ZlibBase(kind, options) {
        options = options || {};
        var codec = createCodec(kind, options), limit = outputLimit(options);
        // (The options are zlib's and the stream's: of the latter, these.)
        Transform.call(this, {
            highWaterMark: options.highWaterMark, readableHighWaterMark: options.readableHighWaterMark,
            writableHighWaterMark: options.writableHighWaterMark, emitClose: options.emitClose,
            autoDestroy: options.autoDestroy, signal: options.signal
        });
        this._options = options;
        this._kind = kind;
        this._codec = codec;
        this._limit = limit;
        this.bytesWritten = 0;
    }
    node.inherits(ZlibBase, Transform);

    ZlibBase.prototype._run = function(bytes, op, cb) {
        var out;
        try {
            out = run(this._codec, bytes, op, this._limit);
        } catch (e) {
            cb(e);
            return;
        }
        this.bytesWritten += bytes.length;
        cb(null, out.length ? out : undefined);
    };
    ZlibBase.prototype._transform = function(chunk, encoding, cb) { this._run(chunk, chunk === FLUSH ? 1 : 0, cb); };
    ZlibBase.prototype._flush = function(cb) { this._run(new Uint8Array(0), lastOperation(this._kind, this._options), cb); };

    ZlibBase.prototype.flush = function(kind, cb) {
        if (typeof kind === 'function') cb = kind;
        if (this.writableEnded || this.destroyed) {
            if (cb) node.tick(cb);
            return;
        }
        this.write(FLUSH, cb);
    };
    ZlibBase.prototype.reset = function() { this._codec = createCodec(this._kind, this._options); };

    ZlibBase.prototype._destroy = function(error, cb) {
        this._codec = null;
        cb(error);
    };
    ZlibBase.prototype.close = function(cb) {
        if (cb) {
            if (this.closed) node.tick(cb);
            else this.once('close', cb);
        }
        this.destroy();
    };

    // ── The module ───────────────────────────────────────────────────────────

    var zlib = { constants: constants, codes: codes };
    var classes = {};

    Object.keys(KINDS).forEach(function(kind) {
        function Codec(options) {
            if (!(this instanceof Codec)) return new Codec(options);
            ZlibBase.call(this, kind, options);
        }
        node.inherits(Codec, ZlibBase);
        classes[kind] = Codec;
        zlib[kind] = Codec;
        zlib['create' + kind] = function(options) { return new Codec(options); };

        var name = kind.charAt(0).toLowerCase() + kind.slice(1);
        zlib[name + 'Sync'] = function(data, options) { return once(kind, data, options); };
        zlib[name] = function(data, options, callback) {
            if (typeof options === 'function') { callback = options; options = {}; }
            if (typeof callback !== 'function') {
                throw coded(new TypeError('The "callback" argument must be of type function'), 'ERR_INVALID_ARG_TYPE');
            }
            var bytes = toBytes(data);
            later(function() {
                var out, error = null;
                try { out = once(kind, bytes, options); } catch (e) { error = e; }
                // (Out of the promise's reach, so that what the callback throws is its own.)
                queueMicrotask(function() { error ? callback(error) : callback(null, out); });
            });
        };
    });

    zlib.crc32 = function(data, value) {
        if (value !== undefined && typeof value !== 'number') {
            throw coded(new TypeError('The "value" argument must be of type number'), 'ERR_INVALID_ARG_TYPE');
        }
        return native.crc32(toBytes(data), value || 0);
    };

    // brokit's own: a dictionary for zstdCompress and zstdDecompress, made from
    // `samples` (bytes or strings, some hundreds of them) of what they will be
    // given. options: size, the most bytes of it (112640), and id (made up from
    // the content).
    zlib.zstdTrainDictionary = function(samples, options) {
        var all = Array.from(samples, function(s) { return toBytes(s); });
        var size = whole(options || {}, 'size', 768, 0x7fffffff), id = whole(options || {}, 'id', 0, 0xffffffff);
        var sizes = new Uint32Array(all.map(function(s) { return s.length; }));
        return toBuffer(native.trainDictionary(Buffer.concat(all), sizes, size === undefined ? 112640 : size, id || 0));
    };

    zlib.default = zlib;
    globalThis.__brokit_modules = globalThis.__brokit_modules || {};
    globalThis.__brokit_modules['zlib'] = zlib;
})();
