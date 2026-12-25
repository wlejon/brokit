// Messages, built, and the `mail` module itself. Building sends nothing: it
// gives bytes, and who they are for.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const node = globalThis.__brokit_node;

    const TYPES = {
        txt: 'text/plain', html: 'text/html', htm: 'text/html', csv: 'text/csv', md: 'text/markdown', ics: 'text/calendar', vcf: 'text/vcard',
        json: 'application/json', xml: 'application/xml', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip',
        png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', svg: 'image/svg+xml',
        mp3: 'audio/mpeg', wav: 'audio/wav', ogg: 'audio/ogg', mp4: 'video/mp4', webm: 'video/webm', eml: 'message/rfc822',
        doc: 'application/msword', xls: 'application/vnd.ms-excel', ppt: 'application/vnd.ms-powerpoint',
        docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
        xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
        pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    };

    function typeOf(name) {
        const m = /\.([A-Za-z0-9]+)$/.exec(name || '');
        return m && TYPES[m[1].toLowerCase()] || 'application/octet-stream';
    }

    // Whether bytes may go as they are: ASCII, in lines short enough.
    function sevenBit(bytes) {
        let column = 0;
        for (let i = 0; i < bytes.length; i++) {
            const c = bytes[i];
            if (c > 126 || c === 0 || (c === 13 && bytes[i + 1] !== 10) || (c === 10 && bytes[i - 1] !== 13)) return false;
            column = c === 10 ? 0 : column + 1;
            if (column > 990) return false;
        }
        return true;
    }

    function chooseEncoding(type, bytes) {
        if (type.indexOf('text/') !== 0) return 'base64';
        const text = kit.latin1(bytes, 0, Math.min(bytes.length, 65536));
        if (sevenBit(bytes) && !/(^|\n)From /.test(text) && !/[ \t]\r\n/.test(text)) return '7bit';
        let odd = 0;
        for (let i = 0; i < bytes.length; i++) if (bytes[i] > 126) odd++;
        return odd * 3 > bytes.length ? 'base64' : 'quoted-printable';
    }

    const NAME = /^[!-9;-~]+$/;

    function field(name, value) {
        if (!NAME.test(name)) throw kit.error(TypeError, 'ERR_MAIL_HEADER', 'not a header field name: ' + JSON.stringify(name));
        return kit.foldHeader(name, value);
    }

    // One part and what is in it, as bytes: { type, params, headers, content,
    // children, encoding, disposition, filename, contentId, description }.
    kit.buildPart = function(spec) {
        const type = String(spec.type || (spec.children ? 'multipart/mixed' : typeOf(spec.filename))).toLowerCase();
        const params = Object.assign({}, spec.params);
        const chunks = [];
        let head = '';
        for (const [name, value] of spec.headers || []) head += field(name, value);

        if (spec.children) {
            const boundary = params.boundary || '=_' + kit.random(15);
            params.boundary = boundary;
            chunks.push(kit.utf8(head + field('Content-Type', kit.formatParams(type, params)) + '\r\n'));
            for (const child of spec.children) {
                chunks.push(kit.utf8('--' + boundary + '\r\n'));
                chunks.push(child instanceof Uint8Array ? child : kit.buildPart(child));
                chunks.push(kit.utf8('\r\n'));
            }
            chunks.push(kit.utf8('--' + boundary + '--\r\n'));
            return kit.concat(chunks);
        }

        const text = typeof spec.content === 'string';
        let bytes = kit.bytesOf(text && type.indexOf('text/') === 0 ? kit.crlf(spec.content) : spec.content === undefined ? '' : spec.content, 'a part\'s content');
        if (text && type.indexOf('text/') === 0 && !params.charset) params.charset = 'utf-8';
        if (spec.filename && !params.name) params.name = spec.filename;
        // (A message in a message may not be encoded.)
        const encoding = spec.encoding || (type === 'message/rfc822' ? (sevenBit(bytes) ? '7bit' : '8bit') : chooseEncoding(type, bytes));
        head += field('Content-Type', kit.formatParams(type, params));
        if (encoding !== '7bit') head += field('Content-Transfer-Encoding', encoding);
        if (spec.contentId) head += field('Content-ID', '<' + String(spec.contentId).replace(/[<>\s]/g, '') + '>');
        if (spec.description) head += field('Content-Description', kit.encodeWords(spec.description));
        if (spec.disposition || spec.filename) {
            head += field('Content-Disposition', kit.formatParams(spec.disposition || 'attachment', { filename: spec.filename }));
        }
        if (encoding === 'base64') bytes = kit.base64Lines(bytes);
        else if (encoding === 'quoted-printable') bytes = kit.utf8(kit.encodeQuotedPrintable(bytes));
        else if (encoding !== '7bit' && encoding !== '8bit' && encoding !== 'binary') {
            throw kit.error(TypeError, 'ERR_MAIL_ENCODING', 'no such transfer encoding: ' + encoding);
        }
        return kit.concat([kit.utf8(head + '\r\n'), bytes]);
    };

    function attachmentPart(a) {
        if (a instanceof kit.Part) {
            return { type: a.type, params: a.params, content: a.content, filename: a.filename || undefined, contentId: a.contentId || undefined,
                     disposition: a.disposition || 'attachment' };
        }
        let content = a.content, filename = a.filename;
        if (content === undefined && a.path !== undefined) {
            content = node('fs').readFileSync(a.path);
            if (filename === undefined) filename = String(a.path).replace(/^.*[\/\\]/, '');
        }
        if (content instanceof kit.Message) content = content.source;
        if (content === undefined) throw kit.error(TypeError, 'ERR_MAIL_ATTACHMENT', 'an attachment needs `content` or `path`');
        const cid = a.cid || a.contentId;
        return { type: a.type || typeOf(filename), params: a.params, content: content, filename: filename, contentId: cid,
                 disposition: a.disposition || (cid || a.inline ? 'inline' : 'attachment'), encoding: a.encoding, description: a.description };
    }

    const idList = function(value) { return Array.isArray(value) ? value.filter(Boolean) : kit.parseIds(value); };

    // { bytes, envelope: { from, to }, messageId }. The envelope has the Bcc
    // recipients; the bytes have none unless `keepBcc`.
    kit.build = function(options) {
        const o = options || {};
        const from = kit.addressList(o.from), sender = kit.addressList(o.sender);
        const lists = { To: kit.addressList(o.to), Cc: kit.addressList(o.cc), Bcc: kit.addressList(o.bcc) };
        const author = kit.mailboxes(sender.length ? sender : from)[0];
        if (!author) throw kit.error(TypeError, 'ERR_MAIL_ADDRESS', 'mail.build: `from` is missing');
        if (kit.mailboxes(from).length > 1 && !sender.length) {
            throw kit.error(TypeError, 'ERR_MAIL_ADDRESS', 'mail.build: several authors need a `sender`');
        }
        const address = kit.wireAddress(author.address);
        const messageId = kit.parseIds(o.messageId)[0] || '<' + kit.random(16) + '@' + (address.split('@')[1] || 'localhost') + '>';
        const addresses = function(list) { return list.map(kit.formatAddress).join(', '); };

        const headers = [['Date', kit.formatDate(o.date ? new Date(o.date) : new Date())], ['From', addresses(from)]];
        if (sender.length) headers.push(['Sender', addresses(sender)]);
        if (o.replyTo) headers.push(['Reply-To', addresses(kit.addressList(o.replyTo))]);
        for (const name of ['To', 'Cc', 'Bcc']) {
            if (lists[name].length && (name !== 'Bcc' || o.keepBcc)) headers.push([name, addresses(lists[name])]);
        }
        headers.push(['Subject', kit.encodeWords(o.subject || '')], ['Message-ID', messageId]);
        const answered = idList(o.inReplyTo), refs = idList(o.references);
        if (answered.length) headers.push(['In-Reply-To', answered.join(' ')]);
        if (refs.length) headers.push(['References', refs.join(' ')]);
        const extra = Array.isArray(o.headers) ? o.headers : Object.keys(o.headers || {}).map(function(k) { return [k, o.headers[k]]; });
        for (const [name, value] of extra) {
            for (const v of Array.isArray(value) ? value : [value]) headers.push([name, kit.encodeWords(v)]);
        }
        headers.push(['MIME-Version', '1.0']);

        // mixed(alternative(text, related(html, pictures), calendar), files)
        const files = (o.attachments || []).map(attachmentPart);
        const html = o.html !== undefined && o.html !== null ? String(o.html) : null;
        const pictures = html === null ? [] : files.filter(function(f) { return f.contentId; });
        const others = files.filter(function(f) { return pictures.indexOf(f) < 0; });
        const forms = [];
        const text = o.text !== undefined && o.text !== null ? String(o.text) : html !== null ? kit.htmlToText(html) : null;
        if (text !== null || (html === null && !o.calendar)) {
            forms.push(o.flowed ? { type: 'text/plain', params: { charset: 'utf-8', format: 'flowed' }, content: kit.flow(text || '') }
                : { type: 'text/plain', content: text || '' });
        }
        if (html !== null) {
            const part = { type: 'text/html', content: html };
            forms.push(pictures.length ? { type: 'multipart/related', params: { type: 'text/html' }, children: [part].concat(pictures) } : part);
        }
        if (o.calendar) {
            const method = String(o.calendar.method || 'REQUEST').toUpperCase();
            forms.push({ type: 'text/calendar', params: { charset: 'utf-8', method: method }, content: String(o.calendar.content) });
            others.push({ type: 'application/ics', filename: 'invite.ics', content: kit.utf8(kit.crlf(o.calendar.content)) });
        }
        let body = forms.length > 1 ? { type: 'multipart/alternative', children: forms } : forms[0];
        if (others.length) body = { type: 'multipart/mixed', children: [body].concat(others) };
        body.headers = headers;

        const seen = new Set(), to = [];
        for (const a of [].concat(kit.mailboxes(lists.To), kit.mailboxes(lists.Cc), kit.mailboxes(lists.Bcc))) {
            const wire = kit.wireAddress(a.address);
            if (!seen.has(wire.toLowerCase())) {
                seen.add(wire.toLowerCase());
                to.push(wire);
            }
        }
        return { bytes: kit.buildPart(body), envelope: { from: address, to: to }, messageId: messageId };
    };

    // ── Answers ──────────────────────────────────────────────────────────────

    const same = function(a, b) { return String(a.address).toLowerCase() === String(b.address).toLowerCase(); };

    // The options of an answer to `message`, for build(). `from` is who
    // answers; `all` answers everybody. `text` goes over what is quoted.
    function reply(message, options) {
        const o = options || {};
        const me = kit.mailboxes(kit.addressList(o.from));
        const notMe = function(a) { return !me.some(function(m) { return same(m, a); }); };
        const wrote = message.from || { name: '', address: '' };
        const answerTo = kit.mailboxes(message.replyTo);
        let to = answerTo.length ? answerTo : [wrote];
        // An answer to one's own mail goes to whom that went.
        if (!to.some(notMe)) to = kit.mailboxes(message.to);
        let cc = [];
        if (o.all) {
            cc = kit.mailboxes(message.to).concat(kit.mailboxes(message.cc)).filter(function(a, i, list) {
                return notMe(a) && !to.some(function(t) { return same(t, a); }) && list.findIndex(function(b) { return same(a, b); }) === i;
            });
        }
        const text = message.text.replace(/\s+$/, '');
        const when = message.date ? kit.formatDate(message.date).replace(/ (\d+:\d+):\d+ [+-]\d{4}$/, ' at $1') : 'an earlier day';
        const quoted = 'On ' + when + ', ' + (wrote.name || wrote.address) + ' wrote:\n' + text.split('\n').map(function(l) {
            return l[0] === '>' ? '>' + l : l ? '> ' + l : '>';
        }).join('\n');
        const refs = message.references.length ? message.references : message.inReplyTo;
        const out = {
            from: o.from, to: to, cc: cc, subject: /^\s*re\s*:/i.test(message.subject) ? message.subject : 'Re: ' + message.subject,
            text: (o.text === undefined ? '' : String(o.text)) + (o.quote === false ? '' : '\n\n' + quoted),
            inReplyTo: message.messageId ? [message.messageId] : [], references: refs.concat(message.messageId || [])
        };
        if (o.html !== undefined) out.html = o.html;
        return out;
    }

    // The same for passing `message` on, whole, as an attachment.
    function forward(message, options) {
        const o = options || {};
        return {
            from: o.from, to: o.to, cc: o.cc, subject: 'Fwd: ' + message.subject, text: o.text === undefined ? '' : String(o.text),
            attachments: [{ type: 'message/rfc822', content: message.source, filename: (kit.baseSubject(message.subject).replace(/[^\w .-]+/g, '_').slice(0, 60) || 'message') + '.eml' }]
        };
    }

    // ── Access tokens ────────────────────────────────────────────────────────

    // A function giving a live access token, for a client's `auth.accessToken`:
    // asked for with the refresh token the first time and as each one runs out.
    // `onRefresh({ accessToken, refreshToken, expires })` is for keeping them.
    function oauth2(options) {
        const o = options || {};
        for (const name of ['tokenUrl', 'clientId', 'refreshToken']) {
            if (!o[name]) throw kit.error(TypeError, 'ERR_MAIL_OAUTH', 'mail.oauth2: `' + name + '` is missing');
        }
        let refreshToken = o.refreshToken, token = o.accessToken || '', until = o.expires ? +new Date(o.expires) : 0, asking = null;
        async function ask() {
            const form = new URLSearchParams();
            form.set('grant_type', 'refresh_token');
            form.set('refresh_token', refreshToken);
            form.set('client_id', o.clientId);
            if (o.clientSecret) form.set('client_secret', o.clientSecret);
            if (o.scope) form.set('scope', o.scope);
            const r = await globalThis.fetch(o.tokenUrl, {
                method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body: form.toString()
            });
            let answer = {};
            try { answer = JSON.parse(await r.text()); } catch (e) { /* the status says it */ }
            if (!r.ok || !answer.access_token) {
                throw kit.error(Error, 'ERR_MAIL_OAUTH', 'mail.oauth2: no token: ' + (answer.error_description || answer.error || 'status ' + r.status));
            }
            token = answer.access_token;
            refreshToken = answer.refresh_token || refreshToken;
            until = Date.now() + (+answer.expires_in || 3600) * 1000;
            if (o.onRefresh) o.onRefresh({ accessToken: token, refreshToken: refreshToken, expires: new Date(until) });
            return token;
        }
        return function() {
            if (token && Date.now() < until - 60000) return Promise.resolve(token);
            if (!asking) asking = ask().finally(function() { asking = null; });
            return asking;
        };
    }

    // ── The module ───────────────────────────────────────────────────────────

    const mail = {
        parse: kit.parseMessage, build: kit.build, buildPart: kit.buildPart, reply: reply, forward: forward, oauth2: oauth2,
        threads: kit.threads, baseSubject: kit.baseSubject, htmlToText: function(html, options) { return kit.htmlToText(html, options); },
        splitReply: kit.splitReply, parseAddresses: kit.parseAddresses, formatAddress: kit.formatAddress, parseDate: kit.parseDate,
        decodeWords: kit.decodeWords, encodeWords: kit.encodeWords, Message: kit.Message, Part: kit.Part, MailHeaders: kit.MailHeaders
    };
    node.defer(mail, 'ImapClient', 'mail_wire mail_imap_data mail_imap');
    node.defer(mail, 'SmtpClient send', 'mail_wire mail_smtp');
    node.defer(mail, 'Pop3Client', 'mail_wire mail_pop3');
    node.defer(mail, 'JmapClient', 'mail_http mail_jmap');
    node.defer(mail, 'readMbox appendMbox Maildir', 'mail_files');
    kit.mail = mail;
    globalThis.__brokit_modules.mail = mail;
})();
