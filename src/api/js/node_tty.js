// Node's `tty`, and the standard streams, which are its streams when they are
// a terminal and plain ones when they are a file or a pipe.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var Stream = node('stream');
    var Buffer = globalThis.Buffer;
    var info = globalThis.__brokit_stdio_info;

    function isatty(fd) {
        var i = Number.isInteger(fd) ? info(fd) : null;
        return !!i && i.tty;
    }

    // ── Output ───────────────────────────────────────────────────────────────

    // Written at once, as Node's are to a file or a terminal, so nothing is
    // lost when the program ends. A process with no such stream (a windowed
    // one) has its lines go to the console, a line at a time.
    function Output(fd) {
        Stream.Writable.call(this, { decodeStrings: false, emitClose: false, autoDestroy: false });
        this.fd = fd;
        this._isStdio = true;
        this._type = isatty(fd) ? 'tty' : 'fs';
        this.isTTY = isatty(fd);
        this._open = info(fd).open;
        this._line = '';
    }
    node.inherits(Output, Stream.Writable);

    Output.prototype._write = function(chunk, encoding, cb) {
        if (typeof chunk === 'string' && !/^utf-?8$/i.test(encoding)) chunk = Buffer.from(chunk, encoding);
        if (this._open) {
            if (globalThis.__brokit_stdio_write(this.fd, chunk)) { cb(); return; }
            var err = node.error(Error, 'EPIPE', 'EPIPE: broken pipe, write');
            err.syscall = 'write';
            cb(err);
            return;
        }
        var lines = (this._line + (typeof chunk === 'string' ? chunk : chunk.toString())).split('\n');
        this._line = lines.pop();
        for (var i = 0; i < lines.length; i++) this._say(lines[i]);
        cb();
    };
    Output.prototype._say = function(line) {
        if (this.fd === 2) console.error('%s', line);
        else console.log('%s', line);
    };
    Output.prototype._final = function(cb) {
        if (this._line) { this._say(this._line); this._line = ''; }
        cb();
    };
    Output.prototype._destroy = function(err, cb) { cb(err); };

    // What a terminal takes besides text.
    function WriteStream(fd) {
        if (!(this instanceof WriteStream)) return new WriteStream(fd);
        Output.call(this, fd);
        // 'resize', once something listens for it.
        var self = this;
        this.on('newListener', function first(event) {
            if (event !== 'resize') return;
            self.removeListener('newListener', first);
            var was = self.getWindowSize();
            globalThis.process.on('SIGWINCH', function() {
                var now = self.getWindowSize();
                if (now[0] === was[0] && now[1] === was[1]) return;
                was = now;
                self.emit('resize');
            });
        });
    }
    node.inherits(WriteStream, Output);

    Object.defineProperty(WriteStream.prototype, 'columns', { get: function() { return info(this.fd).columns; }, configurable: true });
    Object.defineProperty(WriteStream.prototype, 'rows', { get: function() { return info(this.fd).rows; }, configurable: true });
    WriteStream.prototype.getWindowSize = function() { return [this.columns, this.rows]; };
    WriteStream.prototype.cursorTo = function(x, y, cb) { return node('readline').cursorTo(this, x, y, cb); };
    WriteStream.prototype.moveCursor = function(dx, dy, cb) { return node('readline').moveCursor(this, dx, dy, cb); };
    WriteStream.prototype.clearLine = function(dir, cb) { return node('readline').clearLine(this, dir, cb); };
    WriteStream.prototype.clearScreenDown = function(cb) { return node('readline').clearScreenDown(this, cb); };
    WriteStream.prototype.getColorDepth = function(env) {
        env = env || globalThis.process.env;
        if (env.FORCE_COLOR !== undefined) {
            return { '0': 1, '1': 4, '2': 8, '3': 24, 'true': 4, '': 4 }[env.FORCE_COLOR] || 4;
        }
        if (env.NODE_DISABLE_COLORS || env.NO_COLOR || env.TERM === 'dumb') return 1;
        if (globalThis.process.platform === 'win32' || /^(truecolor|24bit)$/.test(env.COLORTERM || '')) return 24;
        if (/-256(color)?$/i.test(env.TERM || '') || env.TERM_PROGRAM === 'Apple_Terminal') return 8;
        if (/iTerm|WezTerm|vscode/.test(env.TERM_PROGRAM || '')) return 24;
        return env.CI || env.TERM ? 4 : 1;
    };
    WriteStream.prototype.hasColors = function(count, env) {
        if (count !== null && typeof count === 'object') { env = count; count = undefined; }
        return (count === undefined ? 16 : count) <= Math.pow(2, this.getColorDepth(env));
    };

    // ── Input ────────────────────────────────────────────────────────────────

    // Read on a native thread and looked for here while something reads.
    function ReadStream(fd) {
        if (!(this instanceof ReadStream)) return new ReadStream(fd);
        Stream.Readable.call(this, { highWaterMark: 65536, emitClose: false });
        this.fd = fd === undefined ? 0 : fd;
        this.isTTY = isatty(this.fd);
        this.isRaw = false;
        this._looking = false;
        this._isStdio = true;
        var self = this;
        // Paused, it no longer keeps the program going.
        this.on('pause', function() { self._stop(); });
        this.on('resume', function() { if (self._readableState.reading) self._look(); });
    }
    node.inherits(ReadStream, Stream.Readable);

    ReadStream.prototype._read = function() { this._look(); };
    ReadStream.prototype._look = function() {
        if (this._looking || this.destroyed) return;
        this._looking = true;
        globalThis.__brokit_stdin_wanted(true);
        var self = this;
        (function look() {
            if (!self._looking) return;
            var got = globalThis.__brokit_stdin_read();
            if (got === null) { setTimeout(look, 5); return; }
            self._stop();
            self.push(got === false ? null : Buffer.from(got.buffer, got.byteOffset, got.byteLength));
        })();
    };
    ReadStream.prototype._stop = function() {
        this._looking = false;
        globalThis.__brokit_stdin_wanted(false);
    };
    ReadStream.prototype._destroy = function(err, cb) {
        this._stop();
        if (this.isRaw) this.setRawMode(false);
        cb(err);
    };
    ReadStream.prototype.setRawMode = function(raw) {
        if (!this.isTTY) throw node.error(Error, 'ENOTTY', 'setRawMode ENOTTY');
        if (globalThis.__brokit_stdin_raw(!!raw)) this.isRaw = !!raw;
        return this;
    };
    ReadStream.prototype._readAllSync = function() { return globalThis.__brokit_stdin_read_all(); };
    ReadStream.prototype.ref = ReadStream.prototype.unref = function() { return this; };

    var tty = { isatty: isatty, ReadStream: ReadStream, WriteStream: WriteStream };
    Object.defineProperty(tty, '__output', { value: function(fd) { return isatty(fd) ? new WriteStream(fd) : new Output(fd); } });
    Object.defineProperty(tty, '__input', { value: function() {
        var stdin = new ReadStream(0);
        if (!stdin.isTTY) stdin.setRawMode = undefined;
        return stdin;
    } });
    globalThis.__brokit_modules['tty'] = tty;
})();
