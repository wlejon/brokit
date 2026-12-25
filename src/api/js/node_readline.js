// Node's `readline` and `readline/promises`: lines from any stream, and on a
// terminal a line editor with history, completion and the usual keys.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var M = globalThis.__brokit_modules;
    var EventEmitter = node('events');
    var StringDecoder = node('string_decoder').StringDecoder;

    // ── Moving the cursor ────────────────────────────────────────────────────

    function send(stream, text, cb) {
        if (cb !== undefined) node.needFunction('callback', cb);
        if (!stream || text === '') {
            if (cb) node.tick(cb, null);
            return true;
        }
        return stream.write(text, cb);
    }
    function cursorTo(stream, x, y, cb) {
        if (typeof y === 'function') { cb = y; y = undefined; }
        if (typeof x !== 'number' || x !== x) throw node.badValue('x', 'is invalid', x);
        return send(stream, typeof y === 'number' ? '\u001b[' + (y + 1) + ';' + (x + 1) + 'H' : '\u001b[' + (x + 1) + 'G', cb);
    }
    function moveCursor(stream, dx, dy, cb) {
        var text = dx < 0 ? '\u001b[' + -dx + 'D' : dx > 0 ? '\u001b[' + dx + 'C' : '';
        text += dy < 0 ? '\u001b[' + -dy + 'A' : dy > 0 ? '\u001b[' + dy + 'B' : '';
        return send(stream, text, cb);
    }
    function clearLine(stream, dir, cb) { return send(stream, dir < 0 ? '\u001b[1K' : dir > 0 ? '\u001b[0K' : '\u001b[2K', cb); }
    function clearScreenDown(stream, cb) { return send(stream, '\u001b[0J', cb); }

    // ── Keys ─────────────────────────────────────────────────────────────────

    var named = {
        'A': 'up', 'B': 'down', 'C': 'right', 'D': 'left', 'E': 'clear', 'F': 'end', 'H': 'home', 'P': 'f1', 'Q': 'f2',
        'R': 'f3', 'S': 'f4', 'Z': 'tab', '1~': 'home', '2~': 'insert', '3~': 'delete', '4~': 'end', '5~': 'pageup',
        '6~': 'pagedown', '7~': 'home', '8~': 'end', '11~': 'f1', '12~': 'f2', '13~': 'f3', '14~': 'f4', '15~': 'f5',
        '17~': 'f6', '18~': 'f7', '19~': 'f8', '20~': 'f9', '21~': 'f10', '23~': 'f11', '24~': 'f12',
        '200~': 'paste-start', '201~': 'paste-end'
    };

    // The keys in `text`, each { sequence, name, ctrl, meta, shift }; what is
    // left over is the start of one that is not all there.
    function keysIn(text, whole) {
        var keys = [], at = 0;
        while (at < text.length) {
            var rest = text.slice(at), key = { sequence: '', name: undefined, ctrl: false, meta: false, shift: false };
            var m = /^\u001b?\u001b(?:\[\[([A-E])|[O\[](?:(\d+)(?:;(\d+))?)?([~^$A-Za-z]))/.exec(rest);
            if (m) {
                key.sequence = m[0];
                key.code = m[1] ? '[[' + m[1] : m[0].replace(/^\u001b+/, '');
                if (m[1]) {
                    key.name = 'f' + ('ABCDE'.indexOf(m[1]) + 1);
                } else {
                    var letter = m[4] === '~' || m[4] === '^' || m[4] === '$';
                    key.name = letter ? named[(m[2] || '') + '~'] : named[m[4].toUpperCase()];
                    var mods = letter ? (m[3] ? m[3] - 1 : 0) : ((m[3] || (m[2] !== '1' ? m[2] : 0) || 1) - 1);
                    if (m[4] === '^') mods |= 4;
                    if (m[4] === '$' || m[4] === 'Z') mods |= 1;
                    key.shift = !!(mods & 1);
                    key.meta = !!(mods & 10) || m[0].charAt(1) === '\u001b';
                    key.ctrl = !!(mods & 4);
                }
                if (key.name === undefined) key.name = 'undefined';
            } else if (!whole && /^\u001b+(?:[O\[][\d;\[]*)?$/.test(rest)) {
                return { keys: keys, left: rest };
            } else {
                var escaped = rest.length > 1 && rest.charAt(0) === '\u001b';
                var ch = String.fromCodePoint(rest.codePointAt(escaped ? 1 : 0));
                key.sequence = (escaped ? '\u001b' : '') + ch;
                key.meta = escaped;
                if (ch === '\r') key.name = 'return';
                else if (ch === '\n') key.name = 'enter';
                else if (ch === '\t') key.name = 'tab';
                else if (ch === '\b' || ch === '\u007f') key.name = 'backspace';
                else if (ch === '\u001b') key.name = 'escape';
                else if (ch === ' ') key.name = 'space';
                else if (ch < '\u001b') { key.name = String.fromCharCode(ch.charCodeAt(0) + 96); key.ctrl = true; }
                else if (/^[0-9a-z]$/.test(ch)) key.name = ch;
                else if (/^[A-Z]$/.test(ch)) { key.name = ch.toLowerCase(); key.shift = true; }
            }
            keys.push(key);
            at += key.sequence.length;
        }
        return { keys: keys, left: '' };
    }

    // `stream` tells its 'keypress' listeners of each key from now on.
    function emitKeypressEvents(stream) {
        if (stream._keypress) return;
        var decoder = new StringDecoder('utf8'), left = '', timer = null;
        stream._keypress = true;
        function tell(whole) {
            var found = keysIn(left, whole);
            left = found.left;
            found.keys.forEach(function(key) {
                // (An escape sequence is no text.)
                var text = key.code || key.sequence.length > 2 ? undefined : key.sequence;
                stream.emit('keypress', text, key);
            });
        }
        function ondata(chunk) {
            if (stream.listenerCount('keypress') === 0) return;
            left += typeof chunk === 'string' ? chunk : decoder.write(chunk);
            clearTimeout(timer);
            tell(false);
            // Escape by itself: nothing followed it.
            if (left) timer = setTimeout(function() { tell(true); }, 500);
        }
        if (stream.listenerCount('keypress') > 0) {
            stream.on('data', ondata);
        } else {
            stream.on('newListener', function first(event) {
                if (event !== 'keypress') return;
                stream.removeListener('newListener', first);
                stream.on('data', ondata);
            });
        }
    }

    // How many columns text takes: none for marks, two for the wide scripts.
    function width(text) {
        var n = 0;
        for (var ch of node('util').stripVTControlCharacters(text)) {
            var c = ch.codePointAt(0);
            if (c < 32 || (c >= 0x7f && c < 0xa0) || (c >= 0x300 && c <= 0x36f) || (c >= 0x200b && c <= 0x200f) || (c >= 0xfe00 && c <= 0xfe0f)) continue;
            n += (c >= 0x1100 && c <= 0x115f) || (c >= 0x2e80 && c <= 0xa4cf) || (c >= 0xac00 && c <= 0xd7a3) ||
                (c >= 0xf900 && c <= 0xfaff) || (c >= 0xfe30 && c <= 0xfe6f) || (c >= 0xff00 && c <= 0xff60) ||
                (c >= 0x1f300 && c <= 0x1faff) || (c >= 0x20000 && c <= 0x3fffd) ? 2 : 1;
        }
        return n;
    }

    // ── Interface ────────────────────────────────────────────────────────────

    function Interface(input, output, completer, terminal) {
        if (!(this instanceof Interface)) return new Interface(input, output, completer, terminal);
        var o = input && typeof input.on !== 'function' ? input : { input: input, output: output, completer: completer, terminal: terminal };
        if (!o.input || typeof o.input.on !== 'function') throw node.badArg('input', 'a stream', o.input);
        EventEmitter.call(this);
        this.input = o.input;
        this.output = o.output;
        this.terminal = o.terminal === undefined ? !!(o.output && o.output.isTTY && o.input.isTTY) : !!o.terminal;
        this.completer = o.completer;
        this.line = '';
        this.cursor = 0;
        this.history = o.history ? o.history.slice() : [];
        this.historySize = o.historySize === undefined ? 30 : o.historySize;
        this.removeHistoryDuplicates = !!o.removeHistoryDuplicates;
        this.crlfDelay = o.crlfDelay ? Math.max(100, o.crlfDelay) : 100;
        this.tabSize = o.tabSize || 8;
        this.closed = false;
        this.paused = false;
        this._prompt = o.prompt === undefined ? '> ' : String(o.prompt);
        this._question = null;
        this._at = -1;           // where in the history
        this._rows = 0;          // rows from the prompt's to the cursor's
        this._kill = '';
        this._sawReturn = 0;

        var self = this;
        this._detach = [];
        function listen(stream, event, fn) {
            stream.on(event, fn);
            self._detach.push(function() { stream.removeListener(event, fn); });
        }
        listen(o.input, 'error', function(err) { self.emit('error', err); });
        if (this.terminal) {
            emitKeypressEvents(o.input);
            listen(o.input, 'keypress', function(text, key) { self._key(text, key || {}); });
            listen(o.input, 'end', function() { self.close(); });
            if (typeof o.input.setRawMode === 'function') o.input.setRawMode(true);
            this._raw = true;
        } else {
            var decoder = new StringDecoder('utf8');
            listen(o.input, 'data', function(chunk) { self._text(typeof chunk === 'string' ? chunk : decoder.write(chunk)); });
            listen(o.input, 'end', function() {
                self._text(decoder.end());
                if (self.line !== '') { var last = self.line; self.line = ''; self._line(last); }
                self.close();
            });
        }
        if (o.signal) {
            var onabort = function() { self.close(); };
            if (o.signal.aborted) node.tick(onabort);
            else {
                o.signal.addEventListener('abort', onabort, { once: true });
                this._detach.push(function() { o.signal.removeEventListener('abort', onabort); });
            }
        }
        o.input.resume();
    }
    node.inherits(Interface, EventEmitter);

    // Not a terminal: whole lines out of what comes. '\r\n' in two pieces is
    // one end of line, if they come within crlfDelay of each other.
    Interface.prototype._text = function(text) {
        if (text === '') return;
        if (this._sawReturn && text.charAt(0) === '\n' && Date.now() - this._sawReturn <= this.crlfDelay) text = text.slice(1);
        this._sawReturn = text.charAt(text.length - 1) === '\r' ? Date.now() : 0;
        var lines = (this.line + text).split(/\r\n|\n|\r|\u2028|\u2029/);
        this.line = lines.pop();
        for (var i = 0; i < lines.length; i++) this._line(lines[i]);
    };

    Interface.prototype._line = function(line) {
        if (this._question) {
            var cb = this._question;
            this._question = null;
            this._prompt = this._savedPrompt;
            cb(line);
        } else {
            this.emit('line', line);
        }
    };

    Interface.prototype.setPrompt = function(prompt) { this._prompt = String(prompt); };
    Interface.prototype.getPrompt = function() { return this._prompt; };
    Interface.prototype.prompt = function(keepCursor) {
        if (this.closed) throw node.error(Error, 'ERR_USE_AFTER_CLOSE', 'readline was closed');
        if (this.paused) this.resume();
        if (this.terminal) {
            if (!keepCursor) this.cursor = 0;
            this._refresh();
        } else {
            this._write(this._prompt);
        }
    };
    Interface.prototype._write = function(text) { if (this.output && !this.output.destroyed) this.output.write(text); };

    Interface.prototype.question = function(query, options, cb) {
        if (typeof options === 'function') { cb = options; options = {}; }
        if (this.closed) throw node.error(Error, 'ERR_USE_AFTER_CLOSE', 'readline was closed');
        node.needFunction('cb', cb);
        if (this._question) { this.prompt(); return; }
        var self = this, signal = options && options.signal;
        if (signal) {
            if (signal.aborted) return;
            var onabort = function() { self._question = null; self._prompt = self._savedPrompt; };
            signal.addEventListener('abort', onabort, { once: true });
            var answered = cb;
            cb = function(line) { signal.removeEventListener('abort', onabort); answered(line); };
        }
        this._savedPrompt = this._prompt;
        this._prompt = String(query);
        this._question = cb;
        this.prompt();
    };
    Interface.prototype.question[Symbol.for('nodejs.util.promisify.custom')] = function(query, options) {
        return ask(this, query, options);
    };

    function ask(rl, query, options) {
        return new Promise(function(resolve, reject) {
            var signal = options && options.signal;
            if (signal) {
                if (signal.aborted) { reject(node.abortError(signal)); return; }
                signal.addEventListener('abort', function() { reject(node.abortError(signal)); }, { once: true });
            }
            rl.question(query, options || {}, resolve);
        });
    }

    Interface.prototype.pause = function() {
        if (this.paused) return this;
        this.input.pause();
        this.paused = true;
        this.emit('pause');
        return this;
    };
    Interface.prototype.resume = function() {
        if (!this.paused) return this;
        this.input.resume();
        this.paused = false;
        this.emit('resume');
        return this;
    };
    Interface.prototype.close = function() {
        if (this.closed) return;
        this.pause();
        this._detach.splice(0).forEach(function(off) { off(); });
        if (this._raw && typeof this.input.setRawMode === 'function') this.input.setRawMode(false);
        this.closed = true;
        this.emit('close');
    };
    if (Symbol.dispose) Interface.prototype[Symbol.dispose] = function() { this.close(); };
    Interface.prototype.write = function(data, key) {
        if (this.closed) throw node.error(Error, 'ERR_USE_AFTER_CLOSE', 'readline was closed');
        if (this.paused) this.resume();
        var self = this;
        if (!this.terminal) this._text(String(data));
        else if (key) this._key(data, key);
        else keysIn(String(data), true).keys.forEach(function(k) { self._key(k.sequence, k); });
    };

    Interface.prototype[Symbol.asyncIterator] = function() {
        if (!this._lines) this._lines = EventEmitter.on(this, 'line', { close: ['close'], highWaterMark: 1024 });
        var lines = this._lines, self = this;
        return {
            next: function() { return lines.next().then(function(r) { return r.done ? r : { value: r.value[0], done: false }; }); },
            return: function() { self.close(); return lines.return(); },
            [Symbol.asyncIterator]: function() { return this; }
        };
    };

    // ── The editor ───────────────────────────────────────────────────────────

    Interface.prototype._columns = function() { return (this.output && this.output.columns) || Infinity; };
    // Where text ends when it is written from the first column.
    Interface.prototype._place = function(text) {
        var columns = this._columns(), rows = 0, cols = 0;
        for (var ch of node('util').stripVTControlCharacters(text)) {
            if (ch === '\n') { rows++; cols = 0; continue; }
            var w = ch === '\t' ? this.tabSize - cols % this.tabSize : width(ch);
            if (cols + w > columns) { rows++; cols = 0; }
            cols += w;
        }
        if (cols >= columns) { rows += Math.floor(cols / columns); cols %= columns; }
        return { rows: rows, cols: cols };
    };
    Interface.prototype.getCursorPos = function() { return this._place(this._prompt + this.line.slice(0, this.cursor)); };

    Interface.prototype._refresh = function() {
        var text = this._prompt + this.line, end = this._place(text), at = this.getCursorPos(), out = this.output;
        if (this._rows > 0) moveCursor(out, 0, -this._rows);
        cursorTo(out, 0);
        clearScreenDown(out);
        this._write(text);
        if (end.cols === 0 && end.rows > 0) this._write(' ');
        cursorTo(out, at.cols);
        if (end.rows > at.rows) moveCursor(out, 0, at.rows - end.rows);
        this._rows = at.rows;
    };

    Interface.prototype._insert = function(text) {
        var atEnd = this.cursor === this.line.length;
        this.line = this.line.slice(0, this.cursor) + text + this.line.slice(this.cursor);
        this.cursor += text.length;
        if (atEnd && this.getCursorPos().cols > 0 && !/[\n\t]/.test(text) && this.getCursorPos().rows === this._rows) this._write(text);
        else this._refresh();
    };
    Interface.prototype._cut = function(from, to, keep) {
        if (from >= to) return;
        if (keep) this._kill = this.line.slice(from, to);
        this.line = this.line.slice(0, from) + this.line.slice(to);
        this.cursor = from;
        this._refresh();
    };
    Interface.prototype._move = function(to) {
        to = Math.max(0, Math.min(this.line.length, to));
        if (to !== this.cursor) { this.cursor = to; this._refresh(); }
    };
    Interface.prototype._back = function() {
        var last = this.line.slice(0, this.cursor);
        return this.cursor - (/[\udc00-\udfff]$/.test(last) && last.length > 1 ? 2 : 1);
    };
    Interface.prototype._wordLeft = function() { return this.line.slice(0, this.cursor).replace(/(?:[^\w\s]+|\w+|)\s*$/, '').length; };
    Interface.prototype._wordRight = function() { return this.cursor + /^(?:\s+|[^\w\s]+|\w+)\s*|^/.exec(this.line.slice(this.cursor))[0].length; };

    Interface.prototype._enter = function() {
        this._move(this.line.length);
        var line = this.line;
        this._write('\r\n');
        if (line.trim() !== '' && this.historySize > 0 && this.history[0] !== line) {
            if (this.removeHistoryDuplicates) this.history = this.history.filter(function(h) { return h !== line; });
            this.history.unshift(line);
            if (this.history.length > this.historySize) this.history.pop();
            this.emit('history', this.history);
        }
        this.line = '';
        this.cursor = 0;
        this._at = -1;
        this._rows = 0;
        this._line(line);
    };
    // The next older (1) or newer (-1) line that begins as this one did.
    Interface.prototype._recall = function(step) {
        if (this._at < 0) this._typed = this.line;
        var at = this._at + step;
        while (at >= 0 && at < this.history.length && this.history[at].indexOf(this._typed) !== 0) at += step;
        if (at >= this.history.length || at < -1) return;
        this._at = at;
        this.line = at < 0 ? this._typed : this.history[at];
        this.cursor = this.line.length;
        this._refresh();
    };

    Interface.prototype._complete = function(again) {
        var self = this, before = this.line.slice(0, this.cursor);
        function show(err, result) {
            if (err || !result || !result[0] || !result[0].length) return;
            var found = result[0].filter(function(c) { return c !== ''; }), part = result[1], common = found[0] || '';
            found.forEach(function(c) { while (c.indexOf(common) !== 0) common = common.slice(0, -1); });
            if (common.length > part.length && common.indexOf(part) === 0) { self._insert(common.slice(part.length)); return; }
            if (!again || found.length < 2) return;
            var most = Math.max.apply(null, found.map(width)) + 2, columns = Math.max(1, Math.floor(Math.min(self._columns(), 1000) / most));
            var text = '\r\n';
            found.forEach(function(c, i) {
                text += c + ((i + 1) % columns === 0 || i === found.length - 1 ? '\r\n' : ' '.repeat(most - width(c)));
            });
            self._write(text + '\r\n');
            self._rows = 0;
            self._refresh();
        }
        if (this.completer.length === 2) { this.completer(before, show); return; }
        Promise.resolve(this.completer(before)).then(function(r) { show(null, r); }, show);
    };

    Interface.prototype._key = function(text, key) {
        if (this.closed) return;
        var name = key.name, again = this._lastKey === 'tab';
        this._lastKey = name;
        if (key.ctrl) {
            switch (name) {
                case 'c':
                    if (this.listenerCount('SIGINT') > 0) this.emit('SIGINT');
                    else this.close();
                    return;
                case 'd':
                    if (this.cursor === 0 && this.line === '') this.close();
                    else if (this.cursor < this.line.length) this._cut(this.cursor, this.cursor + 1);
                    return;
                case 'h': this._cut(this._back(), this.cursor); return;
                case 'u': this._cut(0, this.cursor, true); return;
                case 'k': var keep = this.cursor; this._cut(keep, this.line.length, true); return;
                case 'y': this._insert(this._kill); return;
                case 'w': case 'backspace': this._cut(this._wordLeft(), this.cursor, true); return;
                case 'delete': this._cut(this.cursor, this._wordRight(), true); return;
                case 'a': this._move(0); return;
                case 'e': this._move(this.line.length); return;
                case 'b': this._move(this.cursor - 1); return;
                case 'f': this._move(this.cursor + 1); return;
                case 'left': this._move(this._wordLeft()); return;
                case 'right': this._move(this._wordRight()); return;
                case 'l': cursorTo(this.output, 0, 0); clearScreenDown(this.output); this._rows = 0; this._refresh(); return;
                case 'n': this._recall(-1); return;
                case 'p': this._recall(1); return;
                case 'j': this._enter(); return;
            }
            return;
        }
        if (key.meta && name !== 'escape') {
            if (name === 'b') this._move(this._wordLeft());
            else if (name === 'f') this._move(this._wordRight());
            else if (name === 'd') this._cut(this.cursor, this._wordRight(), true);
            else if (name === 'backspace') this._cut(this._wordLeft(), this.cursor, true);
            return;
        }
        switch (name) {
            case 'return': this._sawReturn = Date.now(); this._enter(); return;
            case 'enter':
                if (!this._sawReturn || Date.now() - this._sawReturn > this.crlfDelay) this._enter();
                this._sawReturn = 0;
                return;
            case 'backspace': if (this.cursor > 0) this._cut(this._back(), this.cursor); return;
            case 'delete': if (this.cursor < this.line.length) this._cut(this.cursor, this.cursor + 1); return;
            case 'left': this._move(this._back()); return;
            case 'right': this._move(this.cursor + (/^[\ud800-\udbff]/.test(this.line.slice(this.cursor)) ? 2 : 1)); return;
            case 'home': this._move(0); return;
            case 'end': this._move(this.line.length); return;
            case 'up': this._recall(1); return;
            case 'down': this._recall(-1); return;
            case 'tab':
                if (typeof this.completer === 'function') { this._complete(again); return; }
                break;
        }
        if (typeof text === 'string' && text !== '' && text !== '\u001b') this._insert(text);
    };

    // ── The modules ──────────────────────────────────────────────────────────

    function createInterface(input, output, completer, terminal) { return new Interface(input, output, completer, terminal); }

    class PromisesInterface extends Interface {
        question(query, options) { return ask({ question: Interface.prototype.question.bind(this) }, query, options); }
    }

    // Cursor moves gathered up and written together.
    class Readline {
        #stream; #auto; #text = '';
        constructor(stream, options) { this.#stream = stream; this.#auto = !!(options && options.autoCommit); }
        #add(fn, a, b) {
            var text = '';
            fn({ write: function(t) { text += t; return true; } }, a, b);
            if (this.#auto) this.#stream.write(text);
            else this.#text += text;
            return this;
        }
        cursorTo(x, y) { return this.#add(cursorTo, x, y); }
        moveCursor(dx, dy) { return this.#add(moveCursor, dx, dy); }
        clearLine(dir) { return this.#add(clearLine, dir); }
        clearScreenDown() { return this.#add(clearScreenDown); }
        rollback() { this.#text = ''; return this; }
        commit() {
            var stream = this.#stream, text = this.#text;
            this.#text = '';
            return new Promise(function(resolve) { stream.write(text, function() { resolve(); }); });
        }
    }

    var promises = {
        Interface: PromisesInterface, Readline: Readline,
        createInterface: function(input, output, completer, terminal) { return new PromisesInterface(input, output, completer, terminal); }
    };
    M['readline'] = {
        Interface: Interface, createInterface: createInterface, emitKeypressEvents: emitKeypressEvents,
        cursorTo: cursorTo, moveCursor: moveCursor, clearLine: clearLine, clearScreenDown: clearScreenDown,
        promises: promises
    };
    M['readline/promises'] = promises;
})();
