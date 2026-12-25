// fs.createReadStream and createWriteStream, over the descriptor functions, a
// chunk at a time. `fs` may be given in the options, as in Node.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var ownFs = globalThis.__brokit_fs;
    var Stream = node('stream');
    var Buffer = globalThis.Buffer;

    function optionsOf(options) {
        if (options === undefined || options === null) return {};
        if (typeof options === 'string') return { encoding: options };
        if (typeof options !== 'object') throw node.badArg('options', 'one of type string or object', options);
        return Object.assign({}, options);
    }

    function place(value, name) {
        if (value === undefined || value === null) return undefined;
        if (typeof value !== 'number') throw node.badArg(name, 'of type number', value);
        if (!(value >= 0) || (value !== Infinity && Math.floor(value) !== value)) {
            throw node.outOfRange(name, '>= 0 && <= 9007199254740991', value);
        }
        return value;
    }

    // Shared by both: the descriptor, opened if none was given.
    function adopt(stream, path, o, flags) {
        stream.path = path === undefined || path === null ? undefined : ownFs.__toPath(path);
        stream.flags = o.flags === undefined ? flags : o.flags;
        stream.mode = o.mode === undefined ? 0o666 : o.mode;
        stream.fd = null;
        stream._fs = o.fs || ownFs;
        stream._handle = null;
        if (o.fd !== undefined && o.fd !== null) {
            if (typeof o.fd === 'number') {
                stream.fd = o.fd;
            } else {   // a FileHandle, which this now closes
                stream._handle = o.fd;
                stream.fd = o.fd.fd;
            }
        }
        stream.autoClose = o.autoClose !== false;
        o.autoDestroy = o.autoDestroy !== undefined ? o.autoDestroy : stream.autoClose;
    }

    function open(cb) {
        var self = this;
        if (typeof this.fd === 'number') { cb(); return; }
        this._fs.open(this.path, this.flags, this.mode, function(err, fd) {
            if (err) { cb(err); return; }
            self.fd = fd;
            cb();
            self.emit('open', fd);
            self.emit('ready');
        });
    }

    function shut(err, cb) {
        var fd = this.fd;
        if (typeof fd !== 'number' || (!this.autoClose && !this._closing)) { cb(err); return; }
        this.fd = null;
        if (this._handle) {
            this._handle.close().then(function() { cb(err); }, function(e) { cb(err || e); });
            return;
        }
        this._fs.close(fd, function(e) { cb(err || e); });
    }

    function close(cb) {
        this._closing = true;
        if (typeof cb === 'function') {
            if (this.closed) node.tick(cb);
            else this.once('close', function() { cb(); });
        }
        if (!this._writableState) {
            this.destroy();
        } else if (!this.destroyed) {
            var self = this;
            if (this.writableFinished) this.destroy();
            else if (!this._writableState.autoDestroy) this.once('finish', function() { self.destroy(); });
            if (!this.writableEnded) this.end();
        }
        return this;
    }

    // ── ReadStream ───────────────────────────────────────────────────────────

    function ReadStream(path, options) {
        if (!(this instanceof ReadStream)) return new ReadStream(path, options);
        var o = optionsOf(options);
        if (o.highWaterMark === undefined) o.highWaterMark = 64 * 1024;
        adopt(this, path, o, 'r');
        this.start = place(o.start, 'start');
        this.end = place(o.end, 'end');
        if (this.end === undefined) this.end = Infinity;
        if (this.start !== undefined && this.start > this.end) {
            throw node.outOfRange('start', '<= "end" (here: ' + this.end + ')', this.start);
        }
        this.pos = this.start;
        this.bytesRead = 0;
        delete o.read;   // (Readable's options, not the file's)
        Stream.Readable.call(this, o);
    }
    node.inherits(ReadStream, Stream.Readable);
    ReadStream.prototype._construct = open;
    ReadStream.prototype._destroy = shut;
    ReadStream.prototype.close = close;
    ReadStream.prototype._read = function(n) {
        var self = this;
        n = Math.min(n, (this.start === undefined ? this.end - this.bytesRead : this.end - this.pos) + 1);
        if (n <= 0) { this.push(null); return; }
        this._fs.read(this.fd, Buffer.allocUnsafe(n), 0, n, this.pos === undefined ? null : this.pos, function(err, got, buffer) {
            if (err) { self.destroy(err); return; }
            if (got <= 0) { self.push(null); return; }
            self.bytesRead += got;
            if (self.pos !== undefined) self.pos += got;
            self.push(got === buffer.length ? buffer : buffer.subarray(0, got));
        });
    };
    Object.defineProperty(ReadStream.prototype, 'pending', { get: function() { return this.fd === null; }, configurable: true });

    // ── WriteStream ──────────────────────────────────────────────────────────

    function WriteStream(path, options) {
        if (!(this instanceof WriteStream)) return new WriteStream(path, options);
        var o = optionsOf(options);
        o.decodeStrings = false;
        adopt(this, path, o, 'w');
        this.start = place(o.start, 'start');
        this.pos = this.start;
        this.bytesWritten = 0;
        var encoding = o.encoding;
        delete o.encoding;
        delete o.write;
        Stream.Writable.call(this, o);
        if (encoding) this.setDefaultEncoding(encoding);
    }
    node.inherits(WriteStream, Stream.Writable);
    WriteStream.prototype._construct = open;
    WriteStream.prototype._destroy = shut;
    WriteStream.prototype.close = close;
    WriteStream.prototype.destroySoon = Stream.Writable.prototype.end;
    WriteStream.prototype._write = function(data, encoding, cb) {
        var self = this;
        if (typeof data === 'string') data = Buffer.from(data, encoding);
        (function more(offset) {
            self._fs.write(self.fd, data, offset, data.length - offset, self.pos === undefined ? null : self.pos, function(err, n) {
                if (err) { cb(err); return; }
                self.bytesWritten += n;
                if (self.pos !== undefined) self.pos += n;
                if (offset + n < data.length && n > 0) more(offset + n);
                else cb();
            });
        })(0);
    };
    Object.defineProperty(WriteStream.prototype, 'pending', { get: function() { return this.fd === null; }, configurable: true });

    ownFs.ReadStream = ReadStream;
    ownFs.WriteStream = WriteStream;
    ownFs.createReadStream = function(path, options) { return new ReadStream(path, options); };
    ownFs.createWriteStream = function(path, options) { return new WriteStream(path, options); };
})();
