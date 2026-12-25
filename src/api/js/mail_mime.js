// Messages, parsed: the tree of parts as it is in the bytes, and over it what a
// reader wants of a message (its text, its attachments, who vouches for it).
//
// Nothing is copied or decoded before it is asked for, and nothing damaged is
// refused: what is wrong with a message is listed in `defects`.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const MOST_DEPTH = 50, MOST_PARTS = 10000;

    // Where the lines `--boundary` are between `from` and `to`:
    // [{ at, after, last }], `at` before the line break that belongs to them.
    function delimiters(bytes, from, to, boundary) {
        const mark = kit.utf8('--' + boundary);
        const out = [];
        for (let at = from; at < to;) {
            let end = bytes.indexOf(10, at);
            end = end < 0 || end >= to ? to : end + 1;
            if (end - at >= mark.length && bytes[at] === 45 && bytes[at + 1] === 45) {
                let k = 2;
                while (k < mark.length && bytes[at + k] === mark[k]) k++;
                if (k === mark.length) {
                    const rest = kit.latin1(bytes, at + k, end).trim();
                    if (rest === '' || rest === '--') {
                        let before = at;
                        if (before > from && bytes[before - 1] === 10) before--;
                        if (before > from && bytes[before - 1] === 13) before--;
                        out.push({ at: before, after: end, last: rest === '--' });
                        if (rest === '--') break;
                    }
                }
            }
            at = end;
        }
        return out;
    }

    class Part {
        constructor(source, from, to, options) {
            const o = options || {};
            const head = kit.parseHeaders(source, from, to);
            const type = kit.parseParams(head.headers.get('content-type') || o.type || 'text/plain');
            const place = kit.parseParams(head.headers.get('content-disposition'));
            this.headers = head.headers;
            this.parent = o.parent || null;
            this.path = o.path || '';           // as IMAP numbers parts: '1.2'; '' for a message
            this.type = /^[^\s\/]+\/[^\s\/]+$/.test(type.value) ? type.value.toLowerCase() : 'text/plain';
            this.params = type.params;
            this.charset = (type.params.charset || '').toLowerCase();
            this.encoding = kit.stripComments(head.headers.get('content-transfer-encoding') || '7bit').trim().toLowerCase();
            this.disposition = place.value.toLowerCase();    // 'inline', 'attachment' or ''
            this.filename = String(place.params.filename || type.params.name || '').replace(/^.*[\/\\]/, '').replace(/[\0-\x1f]/g, '');
            this.contentId = (head.headers.get('content-id') || '').trim().replace(/^<|>$/g, '');
            this.description = head.headers.text('content-description');
            this.children = [];
            this.defects = head.defects;
            this._source = source;
            this._from = from;
            this._body = head.body;
            this._to = to;
            this._count = o.count || { parts: 0 };
            this._depth = o.depth || 0;
            this._content = null;
            this._split();
        }

        // The part whole, header and body, and its body, as they were sent.
        get source() { return this._source.subarray(this._from, this._to); }
        get raw() { return this._source.subarray(this._body, this._to); }
        // The body with its transfer encoding taken off.
        get content() {
            if (!this._content) this._content = kit.decodeTransfer(this.raw, this.encoding);
            return this._content;
        }
        get size() { return this.content.length; }
        // A text part's text: format=flowed put back into paragraphs, lines ended by \n.
        get text() { return this._ownText(); }
        // (The same of a message that is its own only part, whose `text` is more.)
        _ownText() {
            if (this.type.indexOf('text/') !== 0) return null;
            let charset = this.charset;
            if (!charset && this.type === 'text/html') {
                const m = /<meta[^>]+charset\s*=\s*["']?([\w:.-]+)/i.exec(kit.latin1(this.content, 0, Math.min(2048, this.content.length)));
                if (m) charset = m[1];
            }
            const text = kit.decodeText(this.content, charset).replace(/\r\n?/g, '\n');
            return (this.params.format || '').toLowerCase() === 'flowed' && this.type === 'text/plain'
                ? kit.unflow(text, (this.params.delsp || '').toLowerCase() === 'yes') : text;
        }
        // This part and every one under it, in order.
        *walk() {
            yield this;
            for (const child of this.children) yield* child.walk();
        }

        _child(source, from, to, type, index) {
            if (++this._count.parts > MOST_PARTS) return false;
            this.children.push(new Part(source, from, to, {
                parent: this, type: type, count: this._count, depth: this._depth + 1,
                path: (this.path ? this.path + '.' : '') + index
            }));
            return true;
        }

        _split() {
            if (this.type === 'message/rfc822' || this.type === 'message/global') {
                if (this._depth < MOST_DEPTH) {
                    const inner = this.content;
                    this.message = new Message(inner, { parent: this, count: this._count, depth: this._depth + 1, path: this.path });
                }
                return;
            }
            if (this.type.indexOf('multipart/') !== 0) return;
            const boundary = this.params.boundary;
            const marks = boundary ? delimiters(this._source, this._body, this._to, boundary) : [];
            if (!marks.length || this._depth >= MOST_DEPTH) {
                this.defects.push(!boundary ? 'a multipart without a boundary' : 'the boundary is nowhere');
                this.type = 'text/plain';
                return;
            }
            const type = this.type === 'multipart/digest' ? 'message/rfc822' : 'text/plain';
            for (let i = 0; i < marks.length && !marks[i].last; i++) {
                const end = i + 1 < marks.length ? marks[i + 1].at : this._to;
                if (!this._child(this._source, marks[i].after, Math.max(marks[i].after, end), type, i + 1)) break;
            }
            if (!marks[marks.length - 1].last) this.defects.push('the last boundary is missing');
        }
    }

    class Message extends Part {
        constructor(source, options) {
            super(source, 0, source.length, options);
            this._found = null;
        }

        get subject() { return this.headers.text('subject'); }
        get from() { return kit.mailboxes(this.headers.addresses('from'))[0] || null; }
        get sender() { return kit.mailboxes(this.headers.addresses('sender'))[0] || null; }
        get replyTo() { return this.headers.addresses('reply-to'); }
        get to() { return this.headers.addresses('to'); }
        get cc() { return this.headers.addresses('cc'); }
        get bcc() { return this.headers.addresses('bcc'); }
        get date() { return kit.parseDate(this.headers.get('date')); }
        get messageId() { return kit.parseIds(this.headers.get('message-id'))[0] || ''; }
        get inReplyTo() { return kit.parseIds(this.headers.get('in-reply-to')); }
        get references() { return kit.parseIds(this.headers.get('references')); }

        // The message as plain text: its own, or its HTML's.
        get text() {
            return this._bodies().shown.map(function(p) { return p.type === 'text/html' ? kit.htmlToText(p._ownText()) : p._ownText(); }).join('\n');
        }
        // Its HTML, or null.
        get html() {
            const b = this._bodies();
            return b.html.length ? b.html.map(function(p) { return p._ownText(); }).join('\n') : null;
        }
        // What the sender wrote in this message: no quoted mail, no signature.
        get reply() {
            return kit.splitReply(this._bodies().shown.map(function(p) {
                return p.type === 'text/html' ? kit.htmlToText(p._ownText(), { skipQuotes: true }) : p._ownText();
            }).join('\n')).reply;
        }
        // Parts that are files; `inline` are the ones the HTML shows (cid:).
        get attachments() { return this._bodies().files.slice(); }
        get inline() { return this._bodies().inline.slice(); }
        // text/calendar parts, for calendar.fromMail.
        get calendars() { return this._bodies().calendars.slice(); }

        // The text, HTML, pictures and files, gone through once.
        _bodies() {
            if (this._found) return this._found;
            const found = this._found = { shown: [], html: [], inline: [], files: [], calendars: [] };
            // Answers the parts that make up the text, in order.
            const visit = function(part, related) {
                if (part.type.indexOf('multipart/') === 0 && part.children.length) {
                    if (part.type === 'multipart/alternative') {
                        // The same thing in several forms, the last of a kind the best.
                        const mark = found.html.length;
                        let plain = null, other = null;
                        for (const child of part.children) {
                            if (child.type === 'text/html' && child.disposition !== 'attachment') found.html.length = mark;
                            const shown = visit(child, related);
                            if (!shown.length) continue;
                            if (shown.every(function(p) { return p.type === 'text/plain'; })) plain = shown;
                            else other = shown;
                        }
                        return plain || other || [];
                    }
                    if (part.type === 'multipart/encrypted') {
                        found.files.push.apply(found.files, part.children.filter(function(c) { return c.type !== 'application/pgp-encrypted'; }));
                        return [];
                    }
                    const inRelated = part.type === 'multipart/related';
                    return [].concat.apply([], part.children.map(function(child) { return visit(child, inRelated || related); }));
                }
                const attached = part.disposition === 'attachment';
                if (part.type === 'text/calendar' || part.type === 'application/ics') found.calendars.push(part);
                if (!attached && !part.filename && (part.type === 'text/plain' || part.type === 'text/html')) {
                    if (part.type === 'text/html') found.html.push(part);
                    return [part];
                }
                if (part.type === 'text/calendar' && !part.filename && !attached) return [];
                if (part.contentId && !attached && (related || part.disposition === 'inline')) found.inline.push(part);
                else found.files.push(part);
                return [];
            };
            found.shown = visit(this, false);
            // A picture nothing shows is a file.
            if (found.inline.length) {
                const html = found.html.map(function(p) { return p._ownText(); }).join('\n');
                const shown = function(p) {
                    return html.indexOf('cid:' + p.contentId) >= 0 || html.indexOf('cid:' + encodeURIComponent(p.contentId)) >= 0;
                };
                found.files.push.apply(found.files, found.inline.filter(function(p) { return !shown(p); }));
                found.inline = found.inline.filter(shown);
            }
            return found;
        }

        // How the message is signed or encrypted, or null: { kind, part, ... }.
        // It is told, not checked: that takes the keys. For a signed message
        // `signed` is the bytes the signature is over and `signature` its part.
        get protection() {
            for (const part of this.walk()) {
                const protocol = (part.params.protocol || '').toLowerCase();
                if (part.type === 'multipart/signed' && part.children.length > 1) {
                    const pgp = protocol.indexOf('pgp') >= 0 || part.children[1].type === 'application/pgp-signature';
                    return {
                        kind: pgp ? 'pgp-signed' : 'smime-signed', part: part, hash: (part.params.micalg || '').toLowerCase(),
                        signed: part.children[0].source, signature: part.children[1]
                    };
                }
                if (part.type === 'multipart/encrypted') {
                    return { kind: 'pgp-encrypted', part: part, data: part.children[1] || part };
                }
                if (/^application\/(x-)?pkcs7-mime$/.test(part.type)) {
                    const what = (part.params['smime-type'] || '').toLowerCase();
                    // (Without a type, a .p7m is an encrypted one more often than not.)
                    const kind = what === 'signed-data' ? 'smime-signed' : what === 'certs-only' ? 'smime-certificates' :
                        what === 'compressed-data' ? 'smime-compressed' : 'smime-encrypted';
                    return { kind: kind, part: part, data: part };
                }
                if (part.type === 'text/plain') {
                    const m = /^-----BEGIN PGP (SIGNED )?MESSAGE-----/m.exec(kit.latin1(part.content));
                    if (m) return { kind: m[1] ? 'pgp-signed' : 'pgp-encrypted', part: part, data: part, inline: true };
                }
            }
            return null;
        }

        // What the servers the message went through found: see readAuthentication.
        authentication(server) { return readAuthentication(this.headers, server); }

        // A list's or a sender's ways out: { http, mailto, oneClick }, or null.
        get unsubscribe() {
            const value = this.headers.get('list-unsubscribe');
            if (!value) return null;
            const links = (value.match(/<[^>]*>/g) || []).map(function(l) { return l.slice(1, -1).trim(); });
            return {
                http: links.find(function(l) { return /^https?:/i.test(l); }) || null,
                mailto: links.find(function(l) { return /^mailto:/i.test(l); }) || null,
                oneClick: /one-click/i.test(this.headers.get('list-unsubscribe-post') || '')
            };
        }
        get listId() {
            const m = /<([^<>]+)>\s*$/.exec(this.headers.get('list-id') || '');
            return m ? m[1] : '';
        }
        // Whether a machine sent it, so that no machine should answer.
        get automatic() {
            const auto = kit.stripComments(this.headers.get('auto-submitted') || '').trim().toLowerCase();
            return (auto !== '' && auto !== 'no') || /^(bulk|junk|list|auto_reply)$/i.test((this.headers.get('precedence') || '').trim()) ||
                this.headers.has('list-id') || this.headers.has('x-auto-response-suppress') || this.type === 'multipart/report';
        }

        // A bounce or a receipt: { kind, fields, recipients, original }, or null.
        get report() {
            if (this.type !== 'multipart/report') return null;
            const status = this.children.find(function(c) { return /^message\/(global-)?(delivery-status|disposition-notification)$/.test(c.type); });
            if (!status) return null;
            const groups = kit.latin1(status.content).split(/\r?\n[ \t]*\r?\n/).filter(function(g) { return g.trim(); }).map(function(g) {
                const bytes = kit.binary(g.trim() + '\r\n');
                const fields = {};
                for (const [name, value] of kit.parseHeaders(bytes, 0, bytes.length).headers) fields[name.toLowerCase()] = value;
                return fields;
            });
            const plain = function(value) { return String(value || '').replace(/^[^;]*;\s*/, ''); };
            const last = this.children[this.children.length - 1];
            let original = last.message || null;
            if (!original && /rfc822-headers$/.test(last.type)) original = new Message(last.content);
            return {
                kind: status.type.replace(/^message\/(global-)?/, ''),
                fields: groups[0] || {},
                recipients: groups.slice(1).map(function(g) {
                    return {
                        address: plain(g['final-recipient'] || g['original-recipient']), action: (g.action || '').toLowerCase(),
                        status: g.status || '', diagnostic: plain(g['diagnostic-code']), fields: g
                    };
                }),
                original: original
            };
        }
    }

    // ── What servers found ───────────────────────────────────────────────────

    // `mx.example.com 1; spf=pass smtp.mailfrom=a@b; dkim=fail (why) reason="x"`
    function parseResults(value) {
        const parts = [];
        let piece = '', quote = false;
        for (const c of kit.stripComments(value)) {
            if (c === '"') quote = !quote;
            if (c === ';' && !quote) {
                parts.push(piece);
                piece = '';
            } else piece += c;
        }
        parts.push(piece);
        const head = parts[0].trim().split(/\s+/);
        const results = [];
        for (const part of parts.slice(1)) {
            const pairs = [];
            const find = /([A-Za-z0-9._\/-]+)\s*=\s*("(?:[^"\\]|\\.)*"|[^\s;]+)/g;
            for (let m = find.exec(part); m; m = find.exec(part)) {
                pairs.push([m[1].toLowerCase(), m[2].replace(/^"([\s\S]*)"$/, '$1').replace(/\\(.)/g, '$1')]);
            }
            if (!pairs.length) continue;
            const properties = {};
            let reason = '';
            for (const [name, v] of pairs.slice(1)) {
                if (name === 'reason') reason = v;
                else properties[name] = v;
            }
            results.push({ method: pairs[0][0].replace(/\/.*/, ''), result: pairs[0][1].toLowerCase(), reason: reason, properties: properties });
        }
        return { server: head[0].toLowerCase(), results: results };
    }

    function parseTags(value) {
        const tags = {};
        for (const part of kit.stripComments(value).split(';')) {
            const at = part.indexOf('=');
            if (at > 0) tags[part.slice(0, at).trim().toLowerCase()] = part.slice(at + 1).replace(/\s+/g, '');
        }
        return tags;
    }

    // Authentication-Results, DKIM-Signature and the ARC sets. Anybody can write
    // such a field into a message, and only the reader's own mail server's is to
    // be believed: `server` is the name that one signs its results with, and
    // `spf`, `dkim`, `dmarc` are 'none' unless it was given and found something.
    function readAuthentication(headers, server) {
        const all = headers.getAll('authentication-results').map(parseResults);
        const own = server ? all.filter(function(a) { return a.server === String(server).toLowerCase(); }) : [];
        const verdict = function(method) {
            const found = [];
            for (const a of own) for (const r of a.results) if (r.method === method) found.push(r.result);
            return found.indexOf('pass') >= 0 ? 'pass' : found[0] || 'none';
        };
        const signatures = headers.getAll('dkim-signature').map(function(v) {
            const t = parseTags(v);
            return {
                domain: t.d || '', selector: t.s || '', algorithm: t.a || '', identity: t.i || '',
                signed: (t.h || '').toLowerCase().split(':').filter(Boolean),
                time: t.t ? new Date(+t.t * 1000) : null, expires: t.x ? new Date(+t.x * 1000) : null, tags: t
            };
        });
        const arc = {};
        const set = function(i) { return arc[i] = arc[i] || { instance: i, chain: '', domain: '', results: [] }; };
        for (const v of headers.getAll('arc-seal')) {
            const t = parseTags(v);
            if (+t.i) Object.assign(set(+t.i), { chain: (t.cv || '').toLowerCase(), domain: t.d || '' });
        }
        for (const v of headers.getAll('arc-authentication-results')) {
            const m = /^\s*i\s*=\s*(\d+)\s*;([\s\S]*)$/.exec(v);
            if (m) Object.assign(set(+m[1]), parseResults(m[2]));
        }
        return {
            spf: verdict('spf'), dkim: verdict('dkim'), dmarc: verdict('dmarc'), arc: verdict('arc'),
            results: all, signatures: signatures,
            arcSets: Object.keys(arc).map(Number).sort(function(a, b) { return a - b; }).map(function(i) { return arc[i]; })
        };
    }

    kit.Part = Part;
    kit.Message = Message;

    // A message from its bytes, or from text that is one.
    kit.parseMessage = function(data) { return new Message(kit.bytesOf(data, 'mail.parse: the message')); };
})();
