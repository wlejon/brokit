// require('archive'): reading tar (all its dialects, plain or in gzip, bzip2,
// xz, zstd or lz4), 7z and rar version 5, and writing tar. An archive is given
// as a path or as its bytes. The readers are native (archive_js.cpp).

(function() {
    'use strict';

    var native = globalThis.__brokit_archive;
    var node = globalThis.__brokit_node;
    var Buffer = globalThis.Buffer;

    function sourceOf(source) {
        if (typeof source === 'string' || source instanceof Uint8Array || source instanceof ArrayBuffer) return source;
        if (ArrayBuffer.isView(source)) return new Uint8Array(source.buffer, source.byteOffset, source.byteLength);
        throw node.badArg('source', 'of type string or an instance of Buffer, TypedArray, DataView, or ArrayBuffer', source);
    }

    // The entry's content can be read until the next one is asked for.
    function Entry(archive, raw) {
        this.path = raw.path;
        this.type = raw.type;                                    // 'file', 'directory', 'symlink', 'link' or 'other'
        this.size = raw.size < 0 ? undefined : raw.size;         // where it is known beforehand
        this.modified = raw.modified ? new Date(raw.modified * 1000) : null;
        this.mode = raw.mode;
        this.target = raw.target;                                // of a link
        this.user = raw.user;
        this.group = raw.group;
        this.uid = raw.uid;
        this.gid = raw.gid;
        Object.defineProperty(this, '_archive', { value: archive });
    }

    // At most `most` bytes, and null at the end.
    Entry.prototype.read = function(most) {
        if (this._archive._entry !== this) throw new Error('the archive has gone on to another entry');
        var bytes = this._archive._native.read(most === undefined ? 65536 : most);
        return bytes.length ? node.buffer(bytes) : null;
    };
    // All that is left of it; an error when that is more than `limit` bytes.
    Entry.prototype.bytes = function(limit) {
        var parts = [], size = 0, part;
        while ((part = this.read(1 << 20)) !== null) {
            size += part.length;
            if (limit !== undefined && size > limit) throw new RangeError(this.path + ' is larger than ' + limit + ' bytes');
            parts.push(part);
        }
        return parts.length === 1 ? parts[0] : Buffer.concat(parts);
    };
    Entry.prototype.text = function(limit) { return this.bytes(limit).toString('utf8'); };

    // options: maxWindowBits, the largest window its compression may ask for (28).
    function Archive(source, options) {
        this._native = native.open(sourceOf(source), (options && options.maxWindowBits) || 0);
        this._entry = null;
        this.format = this._native.format();
    }
    // The next entry, or null after the last. What was not read of the one before is passed over.
    Archive.prototype.next = function() {
        this._entry = null;
        var raw = this._native.next();
        if (raw === null) return null;
        this._entry = new Entry(this, raw);
        return this._entry;
    };
    Archive.prototype[Symbol.iterator] = function() {
        var self = this;
        return {
            next: function() {
                var entry = self.next();
                return entry === null ? { value: undefined, done: true } : { value: entry, done: false };
            },
            'return': function(value) { return { value: value, done: true }; },
            [Symbol.iterator]: function() { return this; }
        };
    };

    function open(source, options) { return new Archive(source, options); }

    function list(source, options) {
        var archive = open(source, options), out = [], entry;
        while ((entry = archive.next()) !== null) out.push(entry);
        return out;
    }

    // Writes all of it below `directory`. A path that leads elsewhere is an
    // error, as is a link that does. options: overwrite (true), links (true;
    // otherwise they are left out), strip (how many of a path's first parts to
    // leave out), maxBytes, maxEntries, maxWindowBits. Answers how many
    // { files, directories, links, skipped, bytes } there were.
    function extract(source, directory, options) {
        if (typeof directory !== 'string' || !directory) throw node.badArg('directory', 'a path', directory);
        var o = options || {};
        return native.extract(sourceOf(source), directory, o.overwrite !== false, o.links !== false, o.strip || 0,
            o.maxBytes === Infinity ? undefined : o.maxBytes, o.maxEntries === Infinity ? undefined : o.maxEntries, o.maxWindowBits || 0);
    }

    // The entries as a tar file: { path, data (a string or bytes), type, mode,
    // modified (a Date or milliseconds), target, user, group, uid, gid }.
    function tar(entries) {
        var file = native.tar();
        Array.from(entries).forEach(function(e) {
            if (!e || typeof e.path !== 'string' || !e.path) throw node.badArg('entry.path', 'of type string', e && e.path);
            var type = e.type || (e.target ? 'symlink' : /\/$/.test(e.path) ? 'directory' : 'file');
            var data = typeof e.data === 'string' ? Buffer.from(e.data) : e.data === undefined || e.data === null ? undefined : sourceOf(e.data);
            file.add(e.path, type, type === 'file' ? data : undefined, e.modified ? Number(e.modified) / 1000 : 0,
                e.mode === undefined ? (type === 'directory' ? 0o755 : 0o644) : e.mode, e.target || '',
                e.user || '', e.group || '', e.uid || 0, e.gid || 0);
        });
        return node.buffer(file.finish());
    }

    globalThis.__brokit_modules['archive'] = { open: open, list: list, extract: extract, tar: tar, Archive: Archive };
})();
