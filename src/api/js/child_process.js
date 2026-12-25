// Node's child_process over the natives of child_process.cpp (__brokit_cp_*).
// exec and execFile run on top of spawn, so only the *Sync calls hold up the
// thread. The classes are made at the first spawn: they stand on `events` and
// `stream`, which are installed after this.
//
// Where it is not Node's: output that nobody reads is let go once its stream
// is full, and does not hold the child up; stdin.write() answers with how many
// bytes went, or -1; maxBuffer cuts output short and is not an error; the
// output of the *Sync calls is text unless `encoding` is 'buffer' or null.

(function() {
    'use strict';

    var custom = Symbol.for('nodejs.util.promisify.custom');

    // How long both pipes may stay open and silent after the child's exit. A
    // grandchild that has one of them can hold it for ever; what the child
    // itself wrote is still being read, and restarts the clock.
    var EOF_GRACE_MS = 2000;
    var PIPE_BYTES = 1024 * 1024;

    // How many children keep a bare pump loop going, as __brokit_net_has_pending
    // and its like do.
    var liveChildren = 0;
    globalThis.__brokit_cp_has_pending = function() { return liveChildren > 0; };
    // The page's children were ended with it (resetPageState); their objects
    // never finish.
    globalThis.__brokit_cp_reset = function() { liveChildren = 0; };

    function onWindows() { return globalThis.process && globalThis.process.platform === 'win32'; }

    function report(e) {
        // A listener's own error is the program's, as any is.
        if (typeof globalThis.reportError === 'function') { globalThis.reportError(e); return; }
        try { console.error('child_process: a listener threw:', e); } catch (e2) { /* no console */ }
    }

    function asBuffer(bytes) {
        var B = globalThis.Buffer;
        if (!B || !(bytes instanceof Uint8Array) || B.isBuffer(bytes)) return bytes;
        return B.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    }

    // (file, args?, options?, callback?), as each of the calls takes them.
    function argumentsOf(file, args, options, callback) {
        if (typeof file !== 'string') file = file === undefined || file === null ? '' : String(file);
        if (file === '') {
            var e = new TypeError("The argument 'file' cannot be empty");
            e.code = 'ERR_INVALID_ARG_VALUE';
            throw e;
        }
        if (typeof args === 'function') { callback = args; args = options = undefined; }
        else if (args && !Array.isArray(args)) { callback = typeof options === 'function' ? options : callback; options = args; args = []; }
        if (typeof options === 'function') { callback = options; options = undefined; }
        options = Object.assign({}, options);
        if (options.shell) options.shell = true;   // (the system's; which one cannot be said)
        if (options.cwd && typeof options.cwd === 'object') options.cwd = globalThis.__brokit_node('url').fileURLToPath(options.cwd);
        return { file: file, args: (args || []).map(String), options: options, callback: callback };
    }

    // ── What becomes of each of the three streams ────────────────────────────

    // 'pipe', 'ignore', 'inherit', or a function that is given the bytes.
    function kindsOf(stdio) {
        if (stdio === undefined || stdio === null) stdio = 'pipe';
        if (typeof stdio === 'string') stdio = [stdio, stdio, stdio];
        var kinds = [];
        for (var i = 0; i < 3 || i < stdio.length; i++) kinds.push(kindOf(stdio[i], i));
        return kinds.slice(0, 3);
    }

    function kindOf(entry, i) {
        var process = globalThis.process;
        if (entry === undefined || entry === null) return i < 3 ? 'pipe' : 'ignore';
        if (entry === 'pipe' || entry === 'overlapped') return 'pipe';
        if (entry === 'ignore' || entry === 'inherit') return entry;
        if (entry === i) return 'inherit';
        if (typeof entry === 'number') {
            if (entry === 1 || entry === 2) return printer(entry);
            return function(bytes) { globalThis.__brokit_fs.writeSync(entry, bytes); };
        }
        if (typeof entry === 'object' && process) {
            if (i === 0 && typeof entry.write !== 'function') return 'inherit';
            if (typeof entry.fd === 'number' && entry.fd <= 2 && entry._isStdio) return entry.fd === i ? 'inherit' : printer(entry.fd);
            if (typeof entry.write === 'function') return function(bytes) { entry.write(bytes); };
        }
        var e = new TypeError("The argument 'stdio' is invalid. Received " + String(entry));
        e.code = entry === 'ipc' ? 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM' : 'ERR_INVALID_ARG_VALUE';
        throw e;
    }

    function printer(fd) {
        return function(bytes) { globalThis.process[fd === 1 ? 'stdout' : 'stderr'].write(asBuffer(bytes)); };
    }

    // ── The classes ──────────────────────────────────────────────────────────

    var made = null;

    function classes() {
        if (made) return made;
        var node = globalThis.__brokit_node;
        var EventEmitter = node('events'), stream = node('stream');
        var Readable = stream.Readable, Writable = stream.Writable;

        // stdout and stderr. When one is full it is not read from the pipe
        // until there is room, and the child waits in its write.
        function Output(child, options) {
            var most = typeof options.highWaterMark === 'number' ? options.highWaterMark : PIPE_BYTES;
            Readable.call(this, { highWaterMark: Math.max(1, Math.min(Math.floor(most), PIPE_BYTES)) });
            this._child = child;
            this._full = false;
            var encoding = options.encoding;
            if (encoding && encoding !== 'buffer') this.setEncoding(globalThis.Buffer.isEncoding(encoding) ? encoding : 'utf8');
        }
        node.inherits(Output, Readable);
        Output.prototype._read = function() {
            if (!this._full) return;
            this._full = false;
            this._child._soon();
        };
        Output.prototype._give = function(bytes) {
            if (!this.destroyed && !this.push(asBuffer(bytes))) this._full = true;
        };
        // (No one has asked for what it has, in any of the ways there are.)
        Output.prototype._unread = function() {
            var state = this._readableState;
            return state.flowing === null && !state.readableListening && !state.dataEmitted;
        };

        // stdin. A write waits until the pipe has taken it all.
        function Input(child) {
            Writable.call(this);
            this._child = child;
            this._sent = 0;
            this._broken = this._shut = false;
        }
        node.inherits(Input, Writable);
        Input.prototype._write = function(chunk, encoding, cb) {
            var n = -1;
            try { n = globalThis.__brokit_cp_childWrite(this._child._id, chunk); } catch (e) { /* the child is gone */ }
            if (n > 0) this._sent += n;
            this._broken = n < chunk.length;
            // An error only for one who listens: a child that ends without
            // reading all it is given is an everyday thing.
            if (this._broken && this.listenerCount('error') > 0) {
                var e = node.error(Error, 'EPIPE', 'write EPIPE');
                e.syscall = 'write';
                cb(e);
                return;
            }
            cb();
        };
        Input.prototype.write = function(chunk, encoding, cb) {
            if (chunk instanceof ArrayBuffer) chunk = new Uint8Array(chunk);
            if (this.writableEnded || this.destroyed) {
                if (this.listenerCount('error') > 0) {
                    Writable.prototype.write.call(this, chunk, encoding, cb);
                } else {
                    var done = typeof encoding === 'function' ? encoding : cb;
                    if (typeof done === 'function') node.tick(done, node.error(Error, 'ERR_STREAM_WRITE_AFTER_END', 'write after end'));
                }
                return -1;
            }
            var before = this._sent, room = Writable.prototype.write.call(this, chunk, encoding, cb);
            if (this._broken) return -1;
            return this._sent > before ? this._sent - before : room;
        };
        Input.prototype._closePipe = function() {
            if (this._shut) return;
            this._shut = true;
            try { globalThis.__brokit_cp_childCloseStdin(this._child._id); } catch (e) { /* already gone */ }
        };
        Input.prototype._final = function(cb) { this._closePipe(); cb(); };
        Input.prototype._destroy = function(err, cb) { this._closePipe(); cb(err); };

        // Emits; what a listener throws is told, and the child is still seen to.
        function emit(child, type, a, b) {
            if (type === 'error' && child.listenerCount('error') === 0) { report(a); return; }
            try { child.emit(type, a, b); } catch (e) { report(e); }
        }

        function ChildProcess() {
            EventEmitter.call(this);
            this._id = -1;
            this.pid = undefined;
            this.killed = false;
            this.exitCode = null;
            this.signal = null;       // brokit's name for it, beside Node's
            this.signalCode = null;
            this.spawnfile = null;
            this.spawnargs = [];
            this.stdin = this.stdout = this.stderr = null;
            this.stdio = [null, null, null];
            this.connected = false;
            this._ports = [];
            this._timer = null;
            this._exited = this._over = this._closed = false;
            this._counted = this._unrefed = false;
            this._exitAt = 0;
            this._killedBy = null;
        }
        node.inherits(ChildProcess, EventEmitter);

        ChildProcess.prototype._start = function(file, args, options, kinds, piped) {
            var self = this, failure = null, handle = null;
            this.spawnfile = file;
            this.spawnargs = [file].concat(args);
            try {
                handle = globalThis.__brokit_cp_spawnAsync(file, args, Object.assign({}, options, { stdio: piped ? 'pipe' : 'ignore' }));
            } catch (e) {
                // It could not be started: the 'error' event. One that may
                // not be is refused, here and now.
                failure = startFailure(e, file, args);
                if (!failure) throw e;
            }
            if (piped) this._open(options, kinds);
            if (failure) {
                node.tick(function() { self._fail(failure); });
                return;
            }
            this._id = handle.id;
            this.pid = handle.pid;
            if (piped && !this.stdin) globalThis.__brokit_cp_childCloseStdin(this._id);
            this._pend(true);
            this._tick = function() { self._poll(); };
            this._timer = setTimeout(this._tick, piped ? 8 : 100);
            node.tick(function() { emit(self, 'spawn'); });
            if (options.signal) this._obey(options.signal);
        };

        ChildProcess.prototype._open = function(options, kinds) {
            var self = this;
            if (kinds[0] === 'pipe') this.stdin = new Input(this);
            for (var i = 1; i < 3; i++) {
                var kind = kinds[i], port = { bit: i, stream: null, sink: null, eof: false };
                if (kind === 'pipe') {
                    port.stream = new Output(this, options);
                    port.stream.on('close', function() { self._maybeClose(); });
                } else if (kind !== 'ignore') {
                    port.sink = kind === 'inherit' ? printer(i) : kind;
                }
                this._ports.push(port);
            }
            this.stdout = this._ports[0].stream;
            this.stderr = this._ports[1].stream;
            this.stdio = [this.stdin, this.stdout, this.stderr];
        };

        ChildProcess.prototype._fail = function(failure) {
            this._exited = true;
            this.exitCode = failure.errno;
            this._endPorts();
            try { this.emit('error', failure); } finally { this._maybeClose(); }
        };

        ChildProcess.prototype._obey = function(signal) {
            var self = this;
            function abort() {
                self.kill();
                emit(self, 'error', node.abortError(signal));
            }
            if (signal.aborted) { node.tick(abort); return; }
            signal.addEventListener('abort', abort, { once: true });
            this.once('exit', function() { signal.removeEventListener('abort', abort); });
        };

        ChildProcess.prototype._pend = function(on) {
            on = on && !this._unrefed;
            if (on === this._counted) return;
            this._counted = on;
            liveChildren = Math.max(0, liveChildren + (on ? 1 : -1));
        };
        ChildProcess.prototype.ref = function() { this._unrefed = false; this._pend(this._id >= 0 && !this._over); };
        ChildProcess.prototype.unref = function() { this._unrefed = true; this._pend(false); };

        // A stream has room again.
        ChildProcess.prototype._soon = function() {
            if (this._over || this._timer === null) return;   // (over, or in _poll as it is)
            clearTimeout(this._timer);
            this._timer = setTimeout(this._tick, 0);
        };

        // What the pipes have, given to the streams; whether there was any.
        ChildProcess.prototype._read = function() {
            var want = 0, got = false;
            this._ports.forEach(function(port) {
                if (port.stream && port.stream._full && port.stream._unread()) {
                    port.stream._full = false;
                    port.stream.resume();      // nobody reads it: it is let go
                }
                if (!port.eof && !(port.stream && port.stream._full && !port.stream.destroyed)) want |= port.bit;
            });
            if (!want) return false;
            var r = globalThis.__brokit_cp_childRead(this._id, want);
            this._ports.forEach(function(port) {
                if (!(want & port.bit)) return;
                var bytes = port.bit === 1 ? r.stdout : r.stderr;
                try {
                    if (bytes) {
                        got = true;
                        if (port.stream) port.stream._give(bytes);
                        else if (port.sink) port.sink(bytes);
                    }
                } catch (e) {
                    report(e);
                }
                if (port.bit === 1 ? r.stdoutEof : r.stderrEof) endPort(port);
            });
            return got;
        };

        function endPort(port) {
            if (port.eof) return;
            port.eof = true;
            if (!port.stream || port.stream.destroyed) return;
            try { port.stream.push(null); } catch (e) { report(e); }
        }

        // After the exit: whatever pipe is open ends, and what no one reads
        // is let go, so that 'close' can come.
        ChildProcess.prototype._endPorts = function() {
            this._ports.forEach(endPort);
            this._letGo();
        };
        ChildProcess.prototype._letGo = function() {
            this._ports.forEach(function(port) {
                if (port.stream && !port.stream.destroyed && port.stream._unread()) port.stream.resume();
            });
            if (this.stdin && !this.stdin.destroyed) this.stdin.destroy();
        };

        ChildProcess.prototype._poll = function() {
            if (this._over) return;
            this._timer = null;
            var got = false, exit = null;
            try {
                got = this._read();
                if (!this._exited) exit = globalThis.__brokit_cp_childPoll(this._id);
            } catch (e) {
                this._finish();     // the native side has let go of it
                return;
            }
            if (exit !== null) {
                this._exited = true;
                this.exitCode = exit.exitCode;
                this.signal = exit.signal;
                // (Windows has no signals: one that was killed ends with 1.)
                if (this._killedBy && exit.signal === null && exit.exitCode === 1 && onWindows()) this.signal = this._killedBy;
                this.signalCode = this.signal;
                this._exitAt = Date.now();
                // Killed because the host took back the grant it ran under:
                // the refusal (a PermissionRevoked) comes first.
                if (exit.revoked) emit(this, 'error', exit.revoked);
                emit(this, 'exit', this.exitCode, this.signal);
                this._letGo();
            }
            if (this._exited) {
                var held = this._ports.some(function(port) { return !port.eof && port.stream && port.stream._full; });
                if (got || held) this._exitAt = Date.now();
                this._pend(!held);    // one that waits for its reader keeps nothing going
                if (this._ports.every(function(port) { return port.eof; }) || Date.now() - this._exitAt > EOF_GRACE_MS) {
                    this._finish();
                    return;
                }
            }
            this._timer = setTimeout(this._tick, got ? 4 : this._ports.length ? 25 : 100);
        };

        ChildProcess.prototype._finish = function() {
            if (this._over) return;
            this._over = true;
            this._pend(false);
            if (this._timer !== null) { clearTimeout(this._timer); this._timer = null; }
            this._endPorts();
            if (this._ports.length) {
                try { globalThis.__brokit_cp_childRelease(this._id); } catch (e) { /* already gone */ }
            }
            this._exited = true;
            this._maybeClose();
        };

        // 'close' is the last there is: the child gone, and its streams.
        ChildProcess.prototype._maybeClose = function() {
            if (this._closed || !this._exited) return;
            if (this._ports.some(function(port) { return !port.eof || (port.stream && !port.stream._readableState.closeEmitted); })) return;
            this._closed = true;
            emit(this, 'close', this.exitCode, this.signal);
        };

        ChildProcess.prototype.kill = function(signal) {
            var gone = this._id < 0 || this._exited;
            if (signal === 0) return !gone;
            if (signal === undefined || signal === null) signal = 'SIGTERM';
            if (typeof signal !== 'number' && !/^SIG[A-Z0-9]+$/.test(signal)) {
                throw node.error(TypeError, 'ERR_UNKNOWN_SIGNAL', 'Unknown signal: ' + signal);
            }
            if (gone || !globalThis.__brokit_cp_childKill(this._id, signal)) return false;
            this.killed = true;
            this._killedBy = typeof signal === 'string' ? signal : 'SIGTERM';
            return true;
        };
        if (Symbol.dispose) ChildProcess.prototype[Symbol.dispose] = function() { if (!this._exited) this.kill(); };

        made = { ChildProcess: ChildProcess };
        return made;
    }

    function codeOf(text) {
        return /error (2|3|267)$|No such file|Not a directory/.test(text) ? 'ENOENT'
            : /error 5$|Permission denied/.test(text) ? 'EACCES' : 'UNKNOWN';
    }

    // The error of a program that could not be started, null for any other.
    function startFailure(e, file, args) {
        var text = String(e && e.message);
        if (text.indexOf('spawn failed') !== 0) return null;
        var code = codeOf(text);
        return noted(new Error('spawn ' + file + ' ' + code), code, 'spawn ' + file, file, args);
    }

    function noted(e, code, syscall, file, args) {
        e.errno = code === 'ENOENT' ? -2 : code === 'EACCES' ? -13 : -1;
        e.code = code;
        e.syscall = syscall;
        e.path = file;
        e.spawnargs = args;
        return e;
    }

    // ── spawn ────────────────────────────────────────────────────────────────
    // options: cwd, env (the whole environment, not additions), shell,
    // detached, signal, timeout and killSignal as Node has them; stdio, whose
    // array form may hold 'pipe', 'ignore', 'inherit', a descriptor or a
    // stream; encoding, for strings from stdout and stderr; highWaterMark, the
    // most a pipe holds in bytes (8 MB) before the child waits; stdoutFile and
    // stderrFile, files that take the output, and stdio is then 'ignore'
    // unless it is given ('pipe' has the output instead of the files).

    // 'ipc' in stdio is a channel to the child, which has to be brokit's too
    // (node_ipc.js).

    function spawn(file, args, options) {
        var a = argumentsOf(file, args, options), stdio = a.options.stdio;
        if (Array.isArray(stdio) && stdio.indexOf('ipc') >= 0) return globalThis.__brokit_node('__ipc').spawn(a.file, a.args, a.options);
        if ((stdio === undefined || stdio === null) && (a.options.stdoutFile || a.options.stderrFile)) stdio = 'ignore';
        var kinds = kindsOf(stdio);
        // The native side has pipes for all three or for none; with none, the
        // child has this process's own, but on Windows.
        var piped = kinds.some(function(kind) { return kind !== 'ignore' && kind !== 'inherit'; }) ||
            (onWindows() && (kinds[1] === 'inherit' || kinds[2] === 'inherit'));
        var child = new (classes().ChildProcess)();
        child._start(a.file, a.args, a.options, kinds, piped);
        if (a.options.timeout > 0 && child.pid !== undefined) {
            var timer = setTimeout(function() { child.kill(a.options.killSignal); }, a.options.timeout);
            child.once('exit', function() { clearTimeout(timer); });
        }
        return child;
    }

    // ── exec and execFile ────────────────────────────────────────────────────
    // With a callback, (error, stdout, stderr) and the child is returned;
    // without, a promise of { stdout, stderr } that has the child as `child`.

    function collect(file, args, options, callback, label, shell) {
        var encoding = options.encoding === null || options.encoding === 'buffer' ? null : (options.encoding || 'utf8');
        var maxBuffer = typeof options.maxBuffer === 'number' ? options.maxBuffer : PIPE_BYTES;
        var timeout = typeof options.timeout === 'number' ? options.timeout : 0;
        var settle = callback, promise = null, settled = false, timedOut = false, timer = null, child;
        if (!callback) {
            promise = new Promise(function(resolve, reject) {
                settle = function(err, stdout, stderr) {
                    if (err) reject(err);
                    else resolve({ stdout: stdout, stderr: stderr });
                };
            });
        }

        // One stream's output, as far as maxBuffer lets it.
        function gather(stream) {
            var parts = [], length = 0;
            stream.on('data', function(chunk) {
                if (maxBuffer > 0 && length + chunk.length > maxBuffer) chunk = chunk.slice(0, maxBuffer - length);
                if (!chunk.length) return;
                length += chunk.length;
                parts.push(chunk);
            });
            return function() { return encoding !== null ? parts.join('') : globalThis.Buffer.concat(parts); };
        }
        function empty() { return encoding !== null ? '' : globalThis.Buffer.alloc(0); }

        function finish(err, stdout, stderr) {
            if (settled) return;
            settled = true;
            if (timer !== null) clearTimeout(timer);
            if (err) {
                err.cmd = label;
                err.stdout = stdout;
                err.stderr = stderr;
            }
            settle(err, stdout, stderr);
        }

        try {
            child = spawn(file, args, Object.assign({}, options, {
                stdio: 'pipe', shell: shell, encoding: encoding, timeout: 0,
                highWaterMark: maxBuffer > 0 ? Math.max(maxBuffer, 64 * 1024) : undefined
            }));
        } catch (e) {
            // (Not before this function has returned.)
            setTimeout(function() { finish(e, empty(), empty()); }, 0);
            return promise;
        }
        var stdout = gather(child.stdout), stderr = gather(child.stderr);
        if (timeout > 0) {
            timer = setTimeout(function() {
                timedOut = true;
                child.kill(options.killSignal || 'SIGKILL');
            }, timeout);
        }
        child.on('error', function(e) { finish(e, stdout(), stderr()); });
        child.on('close', function(code, signal) {
            var out = stdout(), err = stderr(), failure = null;
            if (timedOut) {
                failure = new Error('Command timed out: ' + label);
                failure.code = 'ETIMEDOUT';
                failure.killed = true;
            } else if (code !== 0) {
                failure = new Error('Command failed: ' + label + (err.length ? '\n' + err : ''));
                failure.code = code;
                failure.killed = child.killed;
            }
            if (failure) failure.signal = signal || null;
            finish(failure, out, err);
        });
        if (!promise) return child;
        promise.child = child;
        return promise;
    }

    // A command line, which a shell reads: quoting what goes into it is the
    // caller's affair, and execFile is for what a user chose.
    function exec(command, options, callback) {
        var a = argumentsOf(command, options, callback);
        return collect(a.file, [], a.options, a.callback, command, true);
    }

    // A program and its arguments, just as they are, with no shell between.
    function execFile(file, args, options, callback) {
        var a = argumentsOf(file, args, options, callback);
        return collect(a.file, a.args, a.options, a.callback, [a.file].concat(a.args).join(' '), !!a.options.shell);
    }

    exec[custom] = function(command, options) { return exec(command, options); };
    execFile[custom] = function(file, args, options) { return execFile(file, args, options); };

    // ── The ones that wait ───────────────────────────────────────────────────

    // Prints what was to go to this process's own output, which leaves null.
    function deliver(result, stdio) {
        if (stdio === undefined || stdio === null || stdio === 'pipe') return result;
        var kinds = kindsOf(stdio);
        ['stdout', 'stderr'].forEach(function(name, i) {
            var kind = kinds[i + 1], data = result[name];
            if (kind === 'pipe') return;
            result[name] = null;
            if (kind === 'ignore' || !data || !data.length) return;
            (kind === 'inherit' ? printer(i + 1) : kind)(data);
        });
        return result;
    }

    function spawnSync(file, args, options) {
        var a = argumentsOf(file, args, options);
        var r = globalThis.__brokit_cp_spawnSync(a.file, a.args, a.options), late = r.timedOut;
        delete r.timedOut;
        r.stdout = asBuffer(r.stdout);
        r.stderr = asBuffer(r.stderr);
        if (r.error) {
            var missing = r.error.message === 'Failed to create process';
            var code = missing ? 'ENOENT' : codeOf(r.error.message);
            r.error = noted(code === 'UNKNOWN' ? r.error : new Error('spawnSync ' + a.file + ' ' + code), code,
                'spawnSync ' + a.file, a.file, a.args);
            r.status = null;
        } else if (late) {
            r.error = noted(new Error('spawnSync ' + a.file + ' ETIMEDOUT'), 'ETIMEDOUT', 'spawnSync ' + a.file, a.file, a.args);
        }
        deliver(r, a.options.stdio);
        r.output = [null, r.stdout, r.stderr];
        return r;
    }

    function syncFailure(label, r) {
        var text = r.stderr && r.stderr.length ? '\n' + r.stderr : '';
        var e = new Error('Command failed: ' + label + text);
        e.code = 'ERR_CHILD_PROCESS';
        return e;
    }

    // stdout, or the error with all there is to tell.
    function outcome(r, failure) {
        if (!failure) return r.stdout;
        failure.status = r.status;
        failure.signal = r.signal;
        failure.stdout = r.stdout;
        failure.stderr = r.stderr;
        failure.output = [null, r.stdout, r.stderr];
        throw failure;
    }

    function execFileSync(file, args, options) {
        var r = spawnSync(file, args, options);
        return outcome(r, r.error || (r.status !== 0 ? syncFailure(String(file), r) : null));
    }

    function execSync(command, options) {
        var a = argumentsOf(command, options), failure = null;
        var r = globalThis.__brokit_cp_exec(a.file, a.options);
        r.stdout = asBuffer(r.stdout);
        r.stderr = asBuffer(r.stderr);
        r.status = r.exitCode >= 0 && !r.timedOut ? r.exitCode : null;
        r.signal = r.timedOut ? 'SIGKILL' : null;
        deliver(r, a.options.stdio);
        if (r.error) {
            failure = new Error('execSync: ' + r.error);
        } else if (r.timedOut) {
            failure = new Error('Command timed out: ' + command);
            failure.code = 'ETIMEDOUT';
            failure.killed = true;
        } else if (r.exitCode !== 0) {
            failure = syncFailure(command, r);
        }
        return outcome(r, failure);
    }

    // ── The module ───────────────────────────────────────────────────────────

    globalThis.__brokit_child_process = {
        execSync: execSync, exec: exec, execFileSync: execFileSync, execFile: execFile, spawn: spawn, spawnSync: spawnSync,
        fork: function fork(modulePath, args, options) { return globalThis.__brokit_node('__ipc').fork(modulePath, args, options); },
        get ChildProcess() { return classes().ChildProcess; }
    };
})();
