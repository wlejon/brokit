// An IMAP client (RFC 9051 and 3501, with IDLE, CONDSTORE, QRESYNC, MOVE,
// UIDPLUS, SPECIAL-USE, LITERAL+/-, SASL-IR and Gmail's labels where a server
// has them).
//
// One reader takes the server's lines as they come, whoever asked; commands go
// one after another. Messages are named by UID everywhere. Reading marks
// nothing as read.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const EventEmitter = globalThis.__brokit_node('events');

    const ROLES = { '\\all': 'all', '\\archive': 'archive', '\\drafts': 'drafts', '\\flagged': 'flagged', '\\junk': 'junk',
                    '\\sent': 'sent', '\\trash': 'trash', '\\important': 'important' };

    function parseStatus(text) {
        const m = /^(OK|NO|BAD|BYE|PREAUTH)\b ?(?:\[([^\] ]+)(?: ([^\]]*))?\])? ?([\s\S]*)$/i.exec(text);
        return m && { type: m[1].toUpperCase(), code: (m[2] || '').toUpperCase(), argument: m[3] || '', text: m[4] };
    }

    // About how much a piece keeps in memory.
    function weight(piece) {
        if (piece instanceof Uint8Array) return piece.length;
        let out = 1024 + (piece.source ? piece.source.length : 0);
        for (const path of Object.keys(piece.parts || {})) out += piece.parts[path].length;
        return out;
    }

    // What a run of `client` hands over in pieces, as an async iterator:
    // `start(push)` answers the promise that ends it. While more than `buffer`
    // bytes wait to be taken, the client reads no further.
    async function* pieces(client, start) {
        const queue = [], most = client.options.buffer === undefined ? 1024 * 1024 : client.options.buffer;
        let wake = null, over = false, error = null, size = 0, left = false;
        const stir = function() { if (wake) wake(); };
        start(function(piece) {
            if (left) return;
            queue.push(piece);
            size += weight(piece);
            if (size > most) client._hold();
            stir();
        }).then(function() { over = true; stir(); }, function(e) { error = e; over = true; stir(); });
        try {
            for (;;) {
                while (queue.length) {
                    const piece = queue.shift();
                    size -= weight(piece);
                    if (size <= most / 2) client._letGo();
                    yield piece;
                }
                if (over) break;
                await new Promise(function(resolve) { wake = resolve; });
                wake = null;
            }
        } finally {
            // (Of a loop that was left, the rest is read and dropped.)
            left = true;
            queue.length = 0;
            client._letGo();
        }
        if (error) throw error;
    }

    class ImapClient extends EventEmitter {
        // { host, port, security, auth, timeout, tls, allowInsecure, id, buffer }
        constructor(options) {
            super();
            this.options = Object.assign({ port: options && /^(none|starttls)$/.test(options.security) ? 143 : 993 }, options);
            this.security = kit.securityOf(this.options, [143]);
            this.capabilities = new Set();
            this.enabled = new Set();
            this.mailbox = null;        // the open one
            this.failure = null;
            this.ended = false;
            this.wire = null;
            this.current = null;
            this.tail = Promise.resolve();
            this.tags = 0;
            this.stopIdle = null;
            this.queued = 0;            // commands that wait for their turn
            this.held = null;           // a promise, while the reader is held up
            this.release = null;
        }

        // Holds the reader up, so that the server waits. Not while a command
        // waits for its turn: whoever asked for it may be the one reading.
        _hold() {
            if (this.held || this.queued || this.failure) return;
            const self = this;
            this.held = new Promise(function(resolve) { self.release = resolve; });
        }

        _letGo() {
            if (!this.held) return;
            this.held = null;
            this.wire.heard = Date.now();       // (its silence was ours)
            this.release();
        }

        has(name) { return this.capabilities.has(name.toUpperCase()); }

        // Connects and signs in; answers the client.
        async connect() {
            try {
                await this._connect();
            } catch (e) {
                this.close();
                throw e;
            }
            return this;
        }

        async _connect() {
            const o = this.options, self = this;
            this.wire = new kit.Wire(o);
            await this.wire.open(this.security === 'tls');
            const greeting = new Promise(function(resolve, reject) { self.greet = { resolve: resolve, reject: reject }; });
            this._read();
            const hello = await greeting;
            if (hello.type === 'BYE') throw this._error('connect', hello);
            if (this.security === 'starttls') {
                if (!this.capabilities.size) await this._capability();
                if (hello.type === 'PREAUTH' || !this.has('STARTTLS')) {
                    throw kit.error(Error, 'ERR_MAIL_TLS', o.host + ' does not offer STARTTLS');
                }
                await this.run(['STARTTLS'], { pause: true });
                await this.wire.upgrade();
                this.capabilities.clear();      // (what was said in the clear counts for nothing)
                this._read();
            }
            if (!this.capabilities.size) await this._capability();
            if (hello.type !== 'PREAUTH') {
                this.capabilitiesFresh = false;
                await this._authenticate();
                if (!this.capabilitiesFresh) await this._capability();
            }
            if (o.id && this.has('ID')) {
                const pairs = [].concat.apply([], Object.keys(o.id).map(function(k) { return [kit.imapString(k), kit.imapString(o.id[k])]; }));
                await this.run(['ID', '('].concat(pairs, ')'));
            }
            if (this.has('ENABLE')) {
                const wanted = this.has('QRESYNC') ? 'QRESYNC' : this.has('CONDSTORE') ? 'CONDSTORE' : '';
                if (wanted) await this.run(['ENABLE', wanted]);
            }
        }

        async _capability() { await this.run(['CAPABILITY']); }

        async _authenticate() {
            const auth = this.options.auth, self = this;
            if (!auth) throw kit.error(TypeError, 'ERR_MAIL_AUTH', '`auth` is missing');
            const offered = Array.from(this.capabilities).filter(function(c) { return c.indexOf('AUTH=') === 0; }).map(function(c) { return c.slice(5); });
            const plan = await kit.sasl(auth, offered, this.wire, this.options);
            if (!plan) {
                if (this.has('LOGINDISABLED')) throw kit.error(Error, 'ERR_MAIL_AUTH', this.options.host + ' has no way to sign in that this client knows');
                await this.run(['LOGIN', kit.imapString(auth.user), kit.imapString(auth.pass)]);
                return;
            }
            const at_once = plan.first !== null && this.has('SASL-IR');
            let first = at_once ? null : plan.first, why = '';
            try {
                await this.run(['AUTHENTICATE', plan.mechanism].concat(at_once ? plan.first || '=' : []), {
                    onContinue: function(text) {
                        why = kit.challengeText(text) || why;
                        const answer = first !== null ? first : plan.next(text);
                        first = null;
                        Promise.resolve(answer).then(function(line) { self.wire.write(line + '\r\n'); }).catch(function(e) { self.wire.fail(e); });
                    }
                });
                if (plan.finish) plan.finish();
            } catch (e) {
                if (why) e.message += ' ' + why;
                throw e;
            }
        }

        // ── Commands ─────────────────────────────────────────────────────────

        // Runs one command: `parts` are its words and { literal: bytes }, joined
        // by blanks. Answers its last line, or throws what the server refused
        // with. options.untagged(response) takes what comes meanwhile, and
        // answers true for what was meant for it.
        run(parts, options) {
            if (this.stopIdle) this.stopIdle('command');
            return this._queue(parts, options || {});
        }

        _queue(parts, options) {
            const self = this;
            this.queued++;
            this._letGo();
            const job = this.tail.then(function() {
                self.queued--;
                return self._run(parts, options);
            });
            this.tail = job.catch(function() {});
            return job;
        }

        async _run(parts, o) {
            if (this.failure) throw this.failure;
            if (!this.wire || this.ended) throw kit.error(Error, 'ERR_IMAP_CLOSED', 'the IMAP client is not connected');
            const self = this, wire = this.wire;
            const cmd = { tag: 'B' + ++this.tags, name: parts[0], untagged: o.untagged, onContinue: o.onContinue, stream: o.stream, pause: o.pause, go: null };
            const done = new Promise(function(resolve, reject) {
                cmd.resolve = resolve;
                cmd.reject = reject;
            });
            done.catch(function() {});
            this.current = cmd;
            const began = Date.now(), patience = this.options.timeout === undefined ? 60000 : this.options.timeout;
            let timer = null;
            const watch = function() {
                const quiet = self.held ? 0 : Date.now() - Math.max(began, wire.heard);
                if (quiet >= patience) wire.fail(kit.error(Error, 'ETIMEDOUT', wire.host + ' did not answer ' + cmd.name + ' in time'));
                else timer = setTimeout(watch, patience - quiet + 5);
            };
            if (patience && !o.patient) timer = setTimeout(watch, patience);
            try {
                await this._send(cmd, parts, done);
                return await done;
            } finally {
                if (timer !== null) clearTimeout(timer);
                if (this.current === cmd) this.current = null;
            }
        }

        async _send(cmd, parts, done) {
            let out = [], line = cmd.tag;
            for (const part of parts) {
                const tight = part === ')' || line[line.length - 1] === '(';
                if (!part || part.literal === undefined) {
                    line += (tight ? '' : ' ') + part;
                    continue;
                }
                const size = part.literal.length;
                const now = this.has('LITERAL+') || (this.has('LITERAL-') || this.has('IMAP4REV2')) && size <= 4096;
                out.push(kit.binary(line + (tight ? '' : ' ') + '{' + size + (now ? '+' : '') + '}\r\n'));
                if (!now) {
                    const go = new Promise(function(resolve) { cmd.go = resolve; });
                    this.wire.write(kit.concat(out));
                    out = [];
                    const refused = await Promise.race([go.then(function() { return false; }), done.then(function() { return true; }, function() { return true; })]);
                    cmd.go = null;
                    if (refused) return;
                }
                out.push(part.literal);
                line = '';
            }
            out.push(kit.binary(line + '\r\n'));
            this.wire.write(kit.concat(out));
        }

        async _read() {
            const self = this, wire = this.wire, most = this.options.maxLiteral || 512 * 1024 * 1024;
            try {
                for (;;) {
                    const response = [];
                    for (;;) {
                        const text = kit.latin1(await wire.readLine(true));
                        const m = /~?\{(\d+)\+?\}$/.exec(text);
                        if (!m) {
                            response.push(text);
                            break;
                        }
                        const before = text.slice(0, m.index);
                        if (+m[1] > most) throw kit.error(Error, 'ERR_MAIL_PROTOCOL', wire.host + ' sent a literal of ' + m[1] + ' bytes');
                        const sink = this.current && this.current.stream && /(BODY|BINARY)\[[^\]]*\](<\d+>)? $/i.test(before) ? this.current.stream : null;
                        response.push(before, await wire.readBytes(+m[1], sink && function(chunk) {
                            sink(chunk);
                            return self.held;
                        }));
                    }
                    if (this._handle(response)) return;
                    if (this.held) await this.held;
                }
            } catch (e) {
                this._lost(e);
            }
        }

        _error(name, status) {
            return kit.error(Error, status.type === 'BYE' ? 'ERR_IMAP_BYE' : 'ERR_IMAP_' + status.type, 'IMAP ' + name + ': ' + (status.text || status.code || status.type),
                { serverCode: status.code });
        }

        _lost(error) {
            if (this.failure) return;
            this.failure = error;
            this.wire.close();
            if (this.greet) this.greet.reject(error);
            if (this.current) this.current.reject(this.bye ? this._error(this.current.name, this.bye) : error);
            if (!this.ended && this.listenerCount('error')) this.emit('error', error);
            this.emit('close');
        }

        // One response. True when the reader is to stop after it.
        _handle(response) {
            const text = response[0], cmd = this.current;
            if (text[0] === '+') {
                if (cmd && cmd.go) cmd.go();
                else if (cmd && cmd.onContinue) cmd.onContinue(text.slice(2));
                return false;
            }
            const tag = text.slice(0, text.indexOf(' '));
            if (tag !== '*') {
                const status = parseStatus(text.slice(tag.length + 1));
                if (!cmd || cmd.tag !== tag || !status) return false;
                this._codes(status);
                if (status.type === 'OK') cmd.resolve(status);
                else cmd.reject(this._error(cmd.name, status));
                return !!cmd.pause && status.type === 'OK';
            }
            const r = this._untagged(text.slice(2), response.slice(1));
            const taken = cmd && cmd.untagged && cmd.untagged(r) === true;
            const box = this.mailbox;
            switch (r.type) {
                case 'EXISTS':
                    if (taken || !box) break;
                    box.exists = r.count;
                    this.emit('exists', r.count);
                    break;
                case 'EXPUNGE':
                    if (taken || !box) break;
                    box.exists--;
                    this.emit('expunge', r.count);
                    break;
                case 'VANISHED':
                    if (taken || !box) break;
                    if (!r.earlier) box.exists -= r.uids.length;
                    this.emit('vanished', r.uids);
                    break;
                case 'FETCH':
                    if (!taken) this.emit('flags', r.message);
                    break;
                case 'CAPABILITY': this._capabilities(r.words); break;
                case 'ENABLED': for (const w of r.words) this.enabled.add(w.toUpperCase()); break;
                case 'PREAUTH': case 'OK': case 'NO': case 'BAD': case 'BYE':
                    this._codes(r);
                    if (r.type === 'BYE') this.bye = r;
                    if (this.greet) {
                        this.greet.resolve(r);
                        this.greet = null;
                    }
            }
            return false;
        }

        _capabilities(words) {
            this.capabilities = new Set(words.map(function(w) { return w.toUpperCase(); }));
            this.capabilitiesFresh = true;
        }

        _codes(status) {
            if (status.code === 'CAPABILITY') this._capabilities(status.argument.split(' '));
            else if (status.code === 'ALERT') this.emit('alert', status.text);
            else if (status.code === 'HIGHESTMODSEQ' && this.mailbox) this.mailbox.highestModseq = status.argument;
        }

        _untagged(text, more) {
            const status = parseStatus(text);
            if (status) return status;
            const m = /^(?:(\d+) )?([A-Za-z0-9.-]+) ?/.exec(text);
            if (!m) return { type: '' };
            const type = m[2].toUpperCase(), tail = text.slice(m[0].length);
            if (type === 'CAPABILITY' || type === 'ENABLED') return { type: type, words: tail.trim().split(/ +/).filter(Boolean) };
            if (type === 'SEARCH') return { type: type, uids: (tail.replace(/\(.*$/, '').match(/\d+/g) || []).map(Number) };
            if (type === 'VANISHED') return { type: type, earlier: /^\(EARLIER\)/i.test(tail), uids: kit.expandSet(tail.replace(/^\(EARLIER\) */i, '')) };
            if (type === 'EXISTS' || type === 'EXPUNGE' || type === 'RECENT') return { type: type, count: +m[1] };
            const reader = new kit.ImapReader([tail].concat(more));
            if (type === 'FETCH') return { type: type, message: kit.imapMessage(+m[1], reader.value()) };
            const values = [];
            while (!reader.done) values.push(reader.value());
            return { type: type, values: values };
        }

        // At once: the command that runs, and a loop over what it brings, end
        // with ERR_IMAP_CLOSED.
        close() {
            this.ended = true;
            if (!this.wire) return;
            this.wire.close();
            this._lost(kit.error(Error, 'ERR_IMAP_CLOSED', 'the IMAP client was closed'));
            this._letGo();
        }

        async logout() {
            if (this.ended || this.failure) return;
            try {
                await this.run(['LOGOUT']);
            } catch (e) { /* it is over either way */ }
            this.close();
        }

        noop() { return this.run(['NOOP']).then(function() {}); }

        // ── Folders ──────────────────────────────────────────────────────────

        _name(path) { return kit.imapString(/^inbox$/i.test(path) ? 'INBOX' : kit.encodeMailboxName(path)); }

        // [{ path, name, delimiter, flags, role, selectable }]. `role` is what
        // the server says a folder is for ('sent', 'trash', ...), or ''.
        async folders(options) {
            const out = [], subscribed = !!(options && options.subscribed);
            const parts = [subscribed ? 'LSUB' : 'LIST', '""', '"*"'];
            if (!subscribed && this.has('SPECIAL-USE') && (this.has('LIST-EXTENDED') || this.has('IMAP4REV2'))) parts.push('RETURN', '(', 'SPECIAL-USE', ')');
            await this.run(parts, { untagged: function(r) {
                if (r.type !== 'LIST' && r.type !== 'LSUB') return false;
                const flags = (r.values[0] || []).map(String), delimiter = r.values[1] || '';
                const path = kit.decodeMailboxName(kit.imapText(r.values[2]));
                const lower = flags.map(function(f) { return f.toLowerCase(); });
                const role = lower.map(function(f) { return ROLES[f]; }).find(Boolean);
                out.push({
                    path: path, name: delimiter ? path.slice(path.lastIndexOf(delimiter) + 1) : path, delimiter: delimiter, flags: flags,
                    role: role || (/^inbox$/i.test(path) ? 'inbox' : ''), selectable: lower.indexOf('\\noselect') < 0 && lower.indexOf('\\nonexistent') < 0
                });
                return true;
            } });
            return out;
        }

        // Opens a folder: { path, exists, uidValidity, uidNext, highestModseq,
        // flags, readOnly }. With `since` ({ uidValidity, modseq, uids }) and
        // QRESYNC, `resumed` is true and `changed` and `vanished` are what
        // happened since then.
        async open(path, options) {
            const o = options || {}, since = o.since;
            const box = { path: path, exists: 0, uidValidity: 0, uidNext: 0, highestModseq: '', flags: [], permanentFlags: [], readOnly: !!o.readOnly,
                          resumed: false, changed: [], vanished: [] };
            const parts = [o.readOnly ? 'EXAMINE' : 'SELECT', this._name(path)];
            if (since && since.modseq && this.enabled.has('QRESYNC')) {
                parts.push('(', 'QRESYNC', '(', kit.numberSet(+since.uidValidity), String(BigInt(since.modseq)));
                if (since.uids) parts.push(kit.numberSet(since.uids));
                parts.push(')', ')');
                box.resumed = true;
            } else if (this.has('CONDSTORE') || this.has('QRESYNC')) parts.push('(', 'CONDSTORE', ')');
            const last = await this.run(parts, { untagged: function(r) {
                if (r.type === 'EXISTS') box.exists = r.count;
                else if (r.type === 'FLAGS') box.flags = (r.values[0] || []).map(String);
                else if (r.type === 'VANISHED') box.vanished.push.apply(box.vanished, r.uids);
                else if (r.type === 'FETCH') box.changed.push(r.message);
                else if (r.code === 'UIDVALIDITY') box.uidValidity = +r.argument;
                else if (r.code === 'UIDNEXT') box.uidNext = +r.argument;
                else if (r.code === 'HIGHESTMODSEQ') box.highestModseq = r.argument;
                else if (r.code === 'NOMODSEQ') box.highestModseq = '';
                else if (r.code === 'PERMANENTFLAGS') box.permanentFlags = r.argument.replace(/[()]/g, '').split(' ').filter(Boolean);
                else return false;
                return true;
            } });
            if (last.code === 'READ-ONLY') box.readOnly = true;
            if (since && box.uidValidity !== +since.uidValidity) box.resumed = false;
            this.mailbox = box;
            return box;
        }

        async status(path) {
            const items = ['MESSAGES', 'UIDNEXT', 'UIDVALIDITY', 'UNSEEN'].concat(this.has('CONDSTORE') || this.has('QRESYNC') ? 'HIGHESTMODSEQ' : []);
            const names = { MESSAGES: 'exists', UIDNEXT: 'uidNext', UIDVALIDITY: 'uidValidity', UNSEEN: 'unseen' };
            const out = { path: path };
            await this.run(['STATUS', this._name(path), '('].concat(items, ')'), { untagged: function(r) {
                if (r.type !== 'STATUS') return false;
                const list = r.values[1] || [];
                for (let i = 0; i + 1 < list.length; i += 2) {
                    const name = String(list[i]).toUpperCase();
                    if (name === 'HIGHESTMODSEQ') out.highestModseq = String(list[i + 1]);
                    else if (names[name]) out[names[name]] = +list[i + 1];
                }
                return true;
            } });
            return out;
        }

        async createFolder(path) { await this.run(['CREATE', this._name(path)]); }
        async renameFolder(path, to) { await this.run(['RENAME', this._name(path), this._name(to)]); }
        async deleteFolder(path) { await this.run(['DELETE', this._name(path)]); }
        async subscribe(path, on) { await this.run([on === false ? 'UNSUBSCRIBE' : 'SUBSCRIBE', this._name(path)]); }

        // ── Messages ─────────────────────────────────────────────────────────

        // The UIDs of the open folder's messages that match (kit.imapSearch).
        async search(criteria) {
            const parts = kit.imapSearch(criteria);
            const wide = parts.some(function(p) { return p.literal && p.literal.some(function(b) { return b > 127; }); });
            let uids = [];
            await this.run(['UID', 'SEARCH'].concat(wide ? ['CHARSET', 'UTF-8'] : [], parts), { untagged: function(r) {
                if (r.type === 'SEARCH') uids = uids.concat(r.uids);
                else if (r.type === 'ESEARCH') {
                    const at = r.values.findIndex(function(v) { return String(v).toUpperCase() === 'ALL'; });
                    if (at >= 0) uids = uids.concat(kit.expandSet(r.values[at + 1]));
                } else return false;
                return true;
            } });
            return uids.sort(function(a, b) { return a - b; });
        }

        // The messages of a set of UIDs, each as it comes. `want`: flags,
        // envelope, size, received (all four without a `want`), structure,
        // headers (true, or the names of some), source, parts (paths), modseq,
        // labels; `changedSince` a modseq, for those changed after it.
        fetch(uids, want) {
            const w = want || { flags: true, envelope: true, size: true, received: true };
            if (Array.isArray(uids) && !uids.length) return pieces(this, function() { return Promise.resolve(); });
            const set = kit.numberSet(uids), self = this;
            const items = ['UID'];
            const add = function(on, item) { if (on) items.push(item); };
            add(w.flags, 'FLAGS');
            add(w.envelope, 'ENVELOPE');
            add(w.size, 'RFC822.SIZE');
            add(w.received, 'INTERNALDATE');
            add(w.structure, 'BODYSTRUCTURE');
            add(w.modseq || w.changedSince !== undefined, 'MODSEQ');
            add(w.labels && this.has('X-GM-EXT-1'), 'X-GM-THRID X-GM-LABELS');
            if (Array.isArray(w.headers)) {
                for (const h of w.headers) if (!/^[!-9;-Z^-~]+$/.test(h)) throw kit.error(TypeError, 'ERR_MAIL_HEADER', 'not a header field name: ' + JSON.stringify(h));
                items.push('BODY.PEEK[HEADER.FIELDS (' + w.headers.join(' ') + ')]');
            } else add(w.headers, 'BODY.PEEK[HEADER]');
            add(w.source, 'BODY.PEEK[]');
            for (const p of w.parts || []) {
                if (!/^\d+(\.\d+)*(\.(MIME|HEADER|TEXT))?$/.test(p)) throw kit.error(TypeError, 'ERR_MAIL_PART', 'not the path of a part: ' + JSON.stringify(p));
                items.push('BODY.PEEK[' + p + ']');
            }
            const parts = ['UID', 'FETCH', set, '(' + items.join(' ') + ')'];
            if (w.changedSince !== undefined) parts.push('(', 'CHANGEDSINCE', String(BigInt(w.changedSince)), ')');
            // A change of flags that comes meanwhile is not an answer to this.
            const mine = function(m) {
                return m.uid !== undefined && (!w.source || !!m.source) && (!w.envelope || !!m.envelope) && (!w.headers || !!m.headers) &&
                    (!w.structure || !!m.structure) && (!(w.parts && w.parts.length) || !!m.parts);
            };
            return pieces(this, function(push) {
                return self.run(parts, { untagged: function(r) {
                    if (r.type !== 'FETCH' || !mine(r.message)) return false;
                    push(r.message);
                    return true;
                } });
            });
        }

        async fetchAll(uids, want) {
            const out = [];
            for await (const m of this.fetch(uids, want)) out.push(m);
            return out;
        }

        // One message whole, parsed, with its `uid` and `flags`; null when there is none.
        async message(uid) {
            const found = (await this.fetchAll(uid, { source: true, flags: true }))[0];
            if (!found) return null;
            return Object.assign(kit.parseMessage(found.source), { uid: found.uid, flags: found.flags });
        }

        // One part's content, decoded: `part` out of a message's `structure`.
        async part(uid, part) {
            const found = (await this.fetchAll(uid, { parts: [part.path] }))[0];
            if (!found) return null;
            return kit.decodeTransfer(found.parts[part.path], part.encoding);
        }

        // A message's bytes as they come, or those of one part, still encoded.
        stream(uid, path) {
            const self = this, set = kit.numberSet(uid);
            if (path && !/^\d+(\.\d+)*$/.test(path)) throw kit.error(TypeError, 'ERR_MAIL_PART', 'not the path of a part: ' + JSON.stringify(path));
            return pieces(this, function(push) {
                return self.run(['UID', 'FETCH', set, '(BODY.PEEK[' + (path || '') + '])'], { stream: push, untagged: function(r) {
                    if (r.type !== 'FETCH') return false;
                    // (A server may quote a short one instead.)
                    const whole = path ? r.message.parts && r.message.parts[path] : r.message.source;
                    if (whole && whole.length) push(whole);
                    return true;
                } });
            });
        }

        // { add, remove, set } flags ('seen', 'flagged', a keyword). With
        // `unchangedSince`, `modified` is the UIDs left as they were because
        // somebody else changed them after that.
        async setFlags(uids, change) {
            const set = kit.numberSet(uids), modified = [];
            const guard = change.unchangedSince === undefined ? [] : ['(', 'UNCHANGEDSINCE', String(BigInt(change.unchangedSince)), ')'];
            for (const [key, item] of [['set', 'FLAGS.SILENT'], ['add', '+FLAGS.SILENT'], ['remove', '-FLAGS.SILENT']]) {
                if (change[key] === undefined) continue;
                const flags = [].concat(change[key]).map(kit.imapFlag);
                const last = await this.run(['UID', 'STORE', set].concat(guard, item, '(' + flags.join(' ') + ')'));
                if (last.code === 'MODIFIED') modified.push.apply(modified, kit.expandSet(last.argument));
            }
            return { modified: modified };
        }

        // [{ from, to }], the UIDs before and after; empty from a server that does not say.
        async copy(uids, path) { return this._transfer('COPY', uids, path); }

        async _transfer(verb, uids, path) {
            let code = '';
            const take = function(r) { if (r.code === 'COPYUID') code = r.argument; };
            take(await this.run(['UID', verb, kit.numberSet(uids), this._name(path)], { untagged: function(r) {
                take(r);
                return false;
            } }));
            const words = code.split(' ');
            const from = kit.expandSet(words[1]), to = kit.expandSet(words[2]);
            return from.map(function(uid, i) { return { from: uid, to: to[i] }; });
        }

        async move(uids, path) {
            if (this.has('MOVE') || this.has('IMAP4REV2')) return this._transfer('MOVE', uids, path);
            const out = await this._transfer('COPY', uids, path);
            await this.remove(uids);
            return out;
        }

        // Deletes messages for good. False when the server can only delete all
        // that is marked: then these are marked, and still there.
        async remove(uids) {
            await this.setFlags(uids, { add: 'deleted' });
            if (!this.has('UIDPLUS') && !this.has('IMAP4REV2')) return false;
            await this.run(['UID', 'EXPUNGE', kit.numberSet(uids)]);
            return true;
        }

        // Puts a message into a folder: { uid, uidValidity }, 0 from a server
        // that does not say.
        async append(path, message, options) {
            const o = options || {}, bytes = kit.bytesOf(message.bytes || message.source || message, 'append: the message');
            const parts = ['APPEND', this._name(path)];
            if (o.flags) parts.push('(' + [].concat(o.flags).map(kit.imapFlag).join(' ') + ')');
            if (o.date) parts.push(kit.imapDateTime(new Date(o.date)));
            const last = await this.run(parts.concat({ literal: bytes }));
            const words = last.code === 'APPENDUID' ? last.argument.split(' ') : [0, 0];
            return { uidValidity: +words[0], uid: +words[1] };
        }

        // ── Waiting and catching up ──────────────────────────────────────────

        // Waits until something happens to the open folder: { reason, changes },
        // reason 'change', 'timeout', 'abort', or 'command' when another call
        // of this client ended the wait. `once: false` goes on collecting.
        async idle(options) {
            const o = options || {}, changes = [], self = this;
            const until = o.timeout === undefined ? Infinity : Date.now() + o.timeout;
            let reason = '', wake = null;
            const note = function(r) {
                const kinds = { EXISTS: 'exists', EXPUNGE: 'expunge', VANISHED: 'vanished', FETCH: 'flags' };
                if (kinds[r.type]) {
                    changes.push({ kind: kinds[r.type], count: r.count, uids: r.uids, message: r.message });
                    if (o.once !== false) end('change');
                }
                return false;
            };
            function end(why) {
                reason = reason || why;
                if (wake) wake();
            }
            const letGo = kit.onAbort(o.signal, function() { end('abort'); });
            let timer = null;
            try {
                while (!reason) {
                    const round = Math.min(until - Date.now(), this.has('IDLE') ? 28 * 60000 : o.poll || 30000);
                    if (round <= 0) {
                        end('timeout');
                        break;
                    }
                    if (!this.has('IDLE')) {
                        await this.run(['NOOP'], { untagged: note });
                        if (reason) break;
                    }
                    const over = new Promise(function(resolve) {
                        wake = resolve;
                        timer = setTimeout(resolve, round);
                    });
                    this.stopIdle = end;
                    if (this.has('IDLE')) {
                        let ready = null;
                        const listening = new Promise(function(resolve) { ready = resolve; });
                        const job = this._queue(['IDLE'], { patient: true, untagged: note, onContinue: ready });
                        const failed = job.then(function() {}, function() {});
                        await Promise.race([failed, listening.then(function() { return Promise.race([over, failed]); })]);
                        clearTimeout(timer);
                        if (!this.failure && this.current && this.current.name === 'IDLE') {
                            this.wire.write('DONE\r\n');
                            // (A connection that died unnoticed shows here.)
                            timer = setTimeout(function() {
                                self.wire.fail(kit.error(Error, 'ETIMEDOUT', self.wire.host + ' did not answer DONE in time'));
                            }, this.options.timeout || 60000);
                        }
                        await job;
                    } else await over;
                    clearTimeout(timer);
                    this.stopIdle = null;
                    wake = null;
                }
            } finally {
                clearTimeout(timer);
                this.stopIdle = null;
                letGo();
            }
            return { reason: reason, changes: changes };
        }

        // Opens a folder and tells what is new since `state`, which an earlier
        // sync gave: { reset, changed, vanished, state }. `changed` has the uid
        // and flags of every message that came or whose flags changed (of every
        // message there is, from a server without CONDSTORE); `reset` says the
        // server renumbered, or there was no state, and `changed` is everything.
        async sync(path, state, options) {
            const known = state && state.uidValidity ? state : null;
            const box = await this.open(path, { readOnly: !options || options.readOnly !== false, since: known });
            const same = !!known && box.uidValidity === +known.uidValidity;
            const all = !box.exists ? [] : null;
            let changed, vanished = [];
            const before = same ? new Set(kit.expandSet(known.uids)) : new Set();
            if (same && box.resumed) {
                changed = box.changed.filter(function(m) { return m.uid !== undefined; });
                vanished = box.vanished.filter(function(uid) { return before.has(uid); });
            } else {
                const since = same && known.modseq && box.highestModseq ? known.modseq : undefined;
                changed = all || await this.fetchAll('1:*', { flags: true, changedSince: since });
                if (same) {
                    const now = new Set(since === undefined ? changed.map(function(m) { return m.uid; }) : box.exists ? await this.search({ all: true }) : []);
                    vanished = Array.from(before).filter(function(uid) { return !now.has(uid); });
                }
            }
            for (const uid of vanished) before.delete(uid);
            for (const m of changed) before.add(m.uid);
            return {
                reset: !same, changed: changed, vanished: vanished,
                state: { uidValidity: box.uidValidity, modseq: box.highestModseq, uids: before.size ? kit.numberSet(Array.from(before)) : '' }
            };
        }
    }

    kit.mail.ImapClient = ImapClient;
})();
