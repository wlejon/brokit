// What IMAP's lines say (RFC 9051, 3501): responses taken apart, envelopes and
// body structures, sets of numbers, and searches written.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const text8 = function(s) { return /[\x80-\xff]/.test(s) ? kit.decodeText(kit.binary(s), '') : s; };

    // A string (quoted or literal) as text.
    kit.imapText = function(v) { return v === null || v === undefined ? '' : v instanceof Uint8Array ? kit.decodeText(v, '') : String(v); };

    // Reads `pieces`, the text of a response with its literals between:
    // ['* 1 FETCH (BODY[] ', Uint8Array, ')'].
    kit.ImapReader = class ImapReader {
        constructor(pieces) {
            this.pieces = pieces;
            this.piece = 0;
            this.at = 0;
        }
        get text() { return typeof this.pieces[this.piece] === 'string' ? this.pieces[this.piece] : ''; }
        peek() { return this.text[this.at]; }
        blanks() { while (this.peek() === ' ') this.at++; }
        // Whether there is anything more.
        get done() {
            this.blanks();
            return this.at >= this.text.length && this.piece >= this.pieces.length - 1;
        }
        rest() { return this.text.slice(this.at); }

        // An atom, with what is in its brackets: BODY[HEADER.FIELDS (TO CC)]<0>.
        atom() {
            const text = this.text;
            let end = this.at;
            while (end < text.length && !/[ ()"]/.test(text[end])) {
                if (text[end] === '[') {
                    const close = text.indexOf(']', end);
                    end = close < 0 ? text.length : close;
                    if (close < 0) break;
                }
                end++;
            }
            const out = text.slice(this.at, end);
            this.at = end;
            return out;
        }

        // A list as an array, a literal as its bytes, NIL as null, the rest as strings.
        value() {
            this.blanks();
            if (this.at >= this.text.length && this.pieces[this.piece + 1] instanceof Uint8Array) {
                const literal = this.pieces[this.piece + 1];
                this.piece += 2;
                this.at = 0;
                return literal;
            }
            const c = this.peek();
            if (c === '(') {
                const out = [];
                this.at++;
                for (;;) {
                    this.blanks();
                    if (this.peek() === ')') {
                        this.at++;
                        return out;
                    }
                    if (this.done) throw kit.error(Error, 'ERR_MAIL_PROTOCOL', 'a list without an end in the server\'s answer');
                    out.push(this.value());
                }
            }
            if (c === '"') {
                let out = '';
                for (this.at++; this.at < this.text.length && this.peek() !== '"'; this.at++) {
                    if (this.peek() === '\\') this.at++;
                    out += this.peek();
                }
                this.at++;
                return text8(out);
            }
            const atom = this.atom();
            if (atom === '') {
                this.at++;      // (what fits nowhere is passed over)
                return '';
            }
            return atom.toUpperCase() === 'NIL' ? null : atom;
        }
    };

    // ── Envelopes and structures ─────────────────────────────────────────────

    function addresses(list) {
        const out = [];
        let group = null;
        for (const a of Array.isArray(list) ? list : []) {
            const name = kit.decodeWords(kit.imapText(a[0])), mailbox = kit.imapText(a[2]);
            if (a[3] === null) {
                if (a[2] === null) group = null;
                else out.push(group = { name: kit.decodeWords(mailbox), group: [] });
                continue;
            }
            (group ? group.group : out).push({ name: name, address: mailbox + '@' + kit.imapText(a[3]) });
        }
        return out;
    }

    kit.imapEnvelope = function(v) {
        if (!Array.isArray(v)) return null;
        return {
            date: kit.parseDate(kit.imapText(v[0])), subject: kit.decodeWords(kit.imapText(v[1])).trim(),
            from: kit.mailboxes(addresses(v[2]))[0] || null, sender: kit.mailboxes(addresses(v[3]))[0] || null, replyTo: addresses(v[4]),
            to: addresses(v[5]), cc: addresses(v[6]), bcc: addresses(v[7]),
            inReplyTo: kit.parseIds(kit.imapText(v[8])), messageId: kit.parseIds(kit.imapText(v[9]))[0] || ''
        };
    };

    // ('charset' 'utf-8' 'name*0*' ...) read as a header's parameters are.
    function parameters(v) {
        let header = 'x';
        for (let i = 0; Array.isArray(v) && i + 1 < v.length; i += 2) {
            header += '; ' + kit.imapText(v[i]) + '="' + kit.imapText(v[i + 1]).replace(/["\\]/g, '\\$&') + '"';
        }
        return kit.parseParams(header).params;
    }

    // The parts of a message: { path, type, params, size, encoding, filename,
    // disposition, contentId, children }. `path` is what fetch takes for one.
    kit.imapStructure = function(v, path) {
        if (!Array.isArray(v)) return null;
        const lower = function(x) { return kit.imapText(x).toLowerCase(); };
        const place = function(out, d) {
            out.disposition = Array.isArray(d) ? lower(d[0]) : '';
            const own = Array.isArray(d) ? parameters(d[1]) : {};
            out.filename = own.filename || out.params.name || '';
        };
        if (Array.isArray(v[0])) {
            const children = [];
            let i = 0;
            for (; Array.isArray(v[i]); i++) children.push(kit.imapStructure(v[i], (path ? path + '.' : '') + (i + 1)));
            const out = { path: path || '', type: 'multipart/' + lower(v[i]), params: parameters(v[i + 1]), size: 0, encoding: '', contentId: '', children: children };
            place(out, v[i + 2]);
            return out;
        }
        const out = {
            path: path || '1', type: lower(v[0]) + '/' + lower(v[1]), params: parameters(v[2]), size: +v[6] || 0, encoding: lower(v[5]),
            contentId: kit.imapText(v[3]).replace(/^<|>$/g, ''), children: []
        };
        let next = 7;
        if (out.type === 'message/rfc822' || out.type === 'message/global') {
            const inner = kit.imapStructure(v[8], out.path);
            out.envelope = kit.imapEnvelope(v[7]);
            if (inner) {
                if (!inner.children.length) inner.path = out.path + '.1';
                out.message = inner;
            }
            next = 10;
        } else if (out.type.indexOf('text/') === 0) {
            next = 8;
        }
        place(out, v[next + 1]);
        return out;
    };

    // One FETCH response's items as a message.
    kit.imapMessage = function(seq, items) {
        const out = { seq: seq };
        for (let i = 0; i + 1 < items.length; i += 2) {
            const name = String(items[i]).toUpperCase(), v = items[i + 1];
            if (name === 'UID') out.uid = +v;
            else if (name === 'FLAGS') out.flags = (v || []).map(String);
            else if (name === 'RFC822.SIZE') out.size = +v;
            else if (name === 'INTERNALDATE') out.received = kit.parseDate(kit.imapText(v));
            else if (name === 'MODSEQ') out.modseq = String(v[0]);
            else if (name === 'ENVELOPE') out.envelope = kit.imapEnvelope(v);
            else if (name === 'BODYSTRUCTURE' || name === 'BODY') out.structure = kit.imapStructure(v);
            else if (name === 'EMAILID') out.emailId = String(v[0]);
            else if (name === 'THREADID') out.threadId = v ? String(v[0]) : '';
            else if (name === 'X-GM-MSGID') out.emailId = String(v);
            else if (name === 'X-GM-THRID') out.threadId = String(v);
            else if (name === 'X-GM-LABELS') out.labels = (v || []).map(function(l) { return kit.decodeMailboxName(kit.imapText(l)); });
            else {
                const m = /^(?:BODY|BINARY)\[(.*)\](?:<\d+>)?$/.exec(name);
                if (!m) continue;
                const bytes = v === null ? new Uint8Array(0) : v instanceof Uint8Array ? v : kit.utf8(v);
                if (m[1] === '') out.source = bytes;
                else if (m[1].indexOf('HEADER') === 0) out.headers = kit.parseHeaders(bytes, 0, bytes.length).headers;
                else (out.parts = out.parts || {})[m[1]] = bytes;
            }
        }
        return out;
    };

    // ── Sets of numbers ──────────────────────────────────────────────────────

    // '1:3,7' of a number, a list of them, or what is such a set already.
    kit.numberSet = function(value) {
        if (typeof value === 'string') {
            if (!/^(\d+|\*)(:(\d+|\*))?(,(\d+|\*)(:(\d+|\*))?)*$/.test(value)) throw kit.error(TypeError, 'ERR_MAIL_SET', 'not a set of messages: ' + JSON.stringify(value));
            return value;
        }
        const list = Array.from(typeof value === 'number' ? [value] : value).map(function(m) { return typeof m === 'object' && m ? m.uid : +m; });
        for (const n of list) if (!(n >= 1 && n <= 4294967295 && Math.floor(n) === n)) throw kit.error(TypeError, 'ERR_MAIL_SET', 'not the number of a message: ' + n);
        if (!list.length) throw kit.error(TypeError, 'ERR_MAIL_SET', 'no messages given');
        list.sort(function(a, b) { return a - b; });
        const out = [];
        for (let i = 0; i < list.length;) {
            let k = i;
            while (k + 1 < list.length && list[k + 1] <= list[k] + 1) k++;
            out.push(list[k] === list[i] ? String(list[i]) : list[i] + ':' + list[k]);
            i = k + 1;
        }
        return out.join(',');
    };

    kit.expandSet = function(text) {
        const out = [];
        for (const part of String(text || '').split(',')) {
            const m = /^(\d+)(?::(\d+))?$/.exec(part);
            if (!m) continue;
            const a = +m[1], b = m[2] === undefined ? a : +m[2];
            const low = Math.min(a, b), high = Math.max(a, b);
            if (out.length + high - low > 5000000) throw kit.error(RangeError, 'ERR_MAIL_PROTOCOL', 'a set of too many messages');
            for (let n = low; n <= high; n++) out.push(n);
        }
        return out;
    };

    // ── What is sent ─────────────────────────────────────────────────────────

    // A string as an argument: quoted, or as { literal } where it cannot be.
    kit.imapString = function(value) {
        const text = String(value);
        if (/^[\x20-\x7e]*$/.test(text) && text.length < 1000) return '"' + text.replace(/["\\]/g, '\\$&') + '"';
        return { literal: kit.utf8(text) };
    };

    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    // A day, by this machine's calendar or as '2026-03-01' says it.
    function day(value) {
        const m = typeof value === 'string' && /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
        const d = m ? new Date(+m[1], +m[2] - 1, +m[3]) : new Date(value);
        if (isNaN(+d)) throw kit.error(TypeError, 'ERR_MAIL_SEARCH', 'not a date: ' + String(value));
        return d.getDate() + '-' + MONTHS[d.getMonth()] + '-' + d.getFullYear();
    }
    kit.imapDateTime = function(date) {
        const t = kit.formatDate(date).slice(5).split(' ');     // '01 Mar 2026 10:00:00 +0100'
        return '"' + t[0] + '-' + t[1] + '-' + t[2] + ' ' + t[3] + ' ' + t[4] + '"';
    };

    const FLAGS = { seen: 'SEEN', answered: 'ANSWERED', flagged: 'FLAGGED', deleted: 'DELETED', draft: 'DRAFT' };
    const TEXTS = { from: 'FROM', to: 'TO', cc: 'CC', bcc: 'BCC', subject: 'SUBJECT', text: 'TEXT', body: 'BODY', gmail: 'X-GM-RAW' };
    const DATES = { since: 'SINCE', before: 'BEFORE', on: 'ON', sentSince: 'SENTSINCE', sentBefore: 'SENTBEFORE', sentOn: 'SENTON' };
    const NUMBERS = { larger: 'LARGER', smaller: 'SMALLER', older: 'OLDER', younger: 'YOUNGER', modseq: 'MODSEQ' };

    // A search as the parts of a command. Every key has to hold:
    // { unseen: true, from: 'ann', since: date, or: [{...}, {...}], not: {...} }
    kit.imapSearch = function(criteria) {
        const out = [];
        const number = function(name, v) {
            if (!/^\d+$/.test(String(v))) throw kit.error(TypeError, 'ERR_MAIL_SEARCH', '`' + name + '` must be a whole number');
            return String(v);
        };
        for (const key of Object.keys(criteria || {})) {
            const v = criteria[key];
            if (v === undefined || v === null) continue;
            const un = /^un(.)(.*)$/.exec(key);
            const flag = FLAGS[key] || un && FLAGS[un[1] + un[2]];
            if (flag) out.push((!!un === !!v ? 'UN' : '') + flag);
            else if (TEXTS[key]) for (const one of Array.isArray(v) ? v : [v]) out.push(TEXTS[key], kit.imapString(one));
            else if (DATES[key]) out.push(DATES[key], day(v));
            else if (NUMBERS[key]) out.push(NUMBERS[key], number(key, v));
            else if (key === 'all') out.push('ALL');
            else if (key === 'uid') out.push('UID', kit.numberSet(v));
            else if (key === 'seq') out.push(kit.numberSet(v));
            else if (key === 'keyword' || key === 'unkeyword') out.push(key.toUpperCase(), kit.imapFlag(v));
            else if (key === 'header') for (const name of Object.keys(v)) out.push('HEADER', kit.imapString(name), kit.imapString(v[name]));
            else if (key === 'not') out.push('NOT', '(', kit.imapSearch(v), ')');
            else if (key === 'or') {
                const list = v.map(kit.imapSearch);
                if (list.length < 2) throw kit.error(TypeError, 'ERR_MAIL_SEARCH', '`or` needs two searches or more');
                for (let i = 0; i < list.length - 1; i++) out.push('OR', '(', list[i], ')');
                out.push('(', list[list.length - 1], ')');
            } else throw kit.error(TypeError, 'ERR_MAIL_SEARCH', 'no such search key: ' + key);
        }
        return [].concat.apply([], out.length ? out : ['ALL']);
    };

    // A flag's name: 'seen' and '\\Seen' are the system's, others keywords.
    kit.imapFlag = function(name) {
        const text = String(name);
        const known = text.replace(/^\\/, '').toLowerCase();
        if (FLAGS[known]) return '\\' + known[0].toUpperCase() + known.slice(1);
        if (!/^\\?[!#$&'+,\-.\/0-9:;<=>?@A-Z^_`a-z|~]+$/.test(text)) throw kit.error(TypeError, 'ERR_MAIL_FLAG', 'not a flag: ' + JSON.stringify(text));
        return text;
    };
})();
