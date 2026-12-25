// An SMTP client for handing mail in (RFC 5321, 6409, 2920, 3207, 4954, 6531).
//
// Only send() sends: connecting, signing in and verify() do not.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;

    // The body as DATA takes it: every line ended by CRLF, a dot at the start
    // of one doubled, and the lone dot after the last.
    function dataOf(bytes) {
        let extra = 5;
        for (let i = 0; i < bytes.length; i++) if (bytes[i] === 10 || bytes[i] === 13 || bytes[i] === 46) extra++;
        const out = new Uint8Array(bytes.length + extra);
        let n = 0, start = true;
        for (let i = 0; i < bytes.length; i++) {
            const c = bytes[i];
            if (c === 13 || c === 10) {
                if (c === 13 && bytes[i + 1] === 10) i++;
                out[n++] = 13;
                out[n++] = 10;
                start = true;
                continue;
            }
            if (start && c === 46) out[n++] = 46;
            out[n++] = c;
            start = false;
        }
        if (!start) {
            out[n++] = 13;
            out[n++] = 10;
        }
        out[n++] = 46;
        out[n++] = 13;
        out[n++] = 10;
        return out.subarray(0, n);
    }

    class SmtpClient {
        // { host, port, security, auth, timeout, name, tls, allowInsecure }
        constructor(options) {
            const said = options && options.security;
            this.options = Object.assign({ port: said === 'starttls' ? 587 : said === 'none' ? 25 : 465 }, options);
            this.security = kit.securityOf(this.options, [25, 587, 2525]);
            this.extensions = new Map();
            this.wire = null;
            this.tail = Promise.resolve();
        }

        async connect() {
            const o = this.options;
            this.wire = new kit.Wire(o);
            try {
                await this.wire.open(this.security === 'tls');
                this._expect(await this._reply(), 220, 'connect');
                await this._hello();
                if (this.security === 'starttls') {
                    if (!this.extensions.has('STARTTLS')) throw kit.error(Error, 'ERR_MAIL_TLS', o.host + ' does not offer STARTTLS');
                    this._expect(await this._command('STARTTLS'), 220, 'STARTTLS');
                    await this.wire.upgrade();
                    await this._hello();        // (what was said in the clear counts for nothing)
                }
                if (o.auth) await this._authenticate();
            } catch (e) {
                this.close();
                throw e;
            }
            return this;
        }

        async _hello() {
            const name = this.options.name || '[127.0.0.1]';
            if (!/^[A-Za-z0-9.:_\[\]-]+$/.test(name)) throw kit.error(TypeError, 'ERR_MAIL_HOST', '`name` is no host name');
            this.extensions = new Map();
            let r = await this._command('EHLO ' + name);
            if (r.code >= 500) {
                r = await this._command('HELO ' + name);
                r.lines.length = 1;
            }
            this._expect(r, 250, 'EHLO');
            for (const line of r.lines.slice(1)) {
                const words = line.trim().split(/[ =]+/);
                const key = words[0].toUpperCase();
                this.extensions.set(key, (this.extensions.get(key) || []).concat(words.slice(1)));
            }
        }

        async _authenticate() {
            const offered = (this.extensions.get('AUTH') || []).map(function(m) { return m.toUpperCase(); });
            const plan = await kit.sasl(this.options.auth, offered, this.wire, this.options);
            if (!plan) throw kit.error(Error, 'ERR_MAIL_AUTH', this.options.host + ' has no way to sign in that this client knows');
            // (A long first answer waits for the server's go-ahead: a command line has a limit.)
            const at_once = plan.first !== null && plan.first.length < 480;
            let r = await this._command('AUTH ' + plan.mechanism + (at_once ? ' ' + (plan.first || '=') : ''));
            let first = at_once ? null : plan.first, why = '';
            for (let turns = 0; r.code === 334 && turns < 8; turns++) {
                why = kit.challengeText(r.lines[0] || '') || why;
                r = await this._command(first !== null ? first : await plan.next(r.lines[0]));
                first = null;
            }
            if (r.code !== 235) throw this._error('AUTH', r, why);
            if (plan.finish) plan.finish();
        }

        // ── Lines ────────────────────────────────────────────────────────────

        // { code, enhanced, lines }
        async _reply() {
            const out = { code: 0, enhanced: '', lines: [] };
            for (;;) {
                const line = kit.decodeText(await this.wire.readLine(), '');
                const m = /^(\d{3})([ -]?)(.*)$/.exec(line);
                if (!m) {
                    this.wire.fail(kit.error(Error, 'ERR_MAIL_PROTOCOL', this.options.host + ' does not speak SMTP'));
                    throw this.wire.failure;
                }
                out.code = +m[1];
                out.lines.push(m[3]);
                if (out.lines.length > 1000) throw kit.error(Error, 'ERR_MAIL_PROTOCOL', this.options.host + ' answered without an end');
                if (m[2] !== '-') break;
            }
            const status = /^([245]\.\d{1,3}\.\d{1,3})\b/.exec(out.lines[0]);
            if (status) out.enhanced = status[1];
            return out;
        }

        async _command(line) {
            this.wire.write(line + '\r\n');
            return this._reply();
        }

        _error(name, r, more) {
            return kit.error(Error, 'ERR_SMTP_' + (r.code < 500 ? 'TEMPORARY' : 'REFUSED'), 'SMTP ' + name + ': ' + r.code + ' ' + r.lines.join(' ') + (more ? ' ' + more : ''),
                { responseCode: r.code, enhanced: r.enhanced });
        }

        _expect(r, code, name) {
            if (Math.floor(r.code / 100) !== Math.floor(code / 100)) throw this._error(name, r);
            return r;
        }

        // ── Sending ──────────────────────────────────────────────────────────

        // Hands a message in: what mail.build gives, or { bytes, envelope }.
        // options.envelope ({ from, to }) says who it is from and for instead.
        // Answers { accepted, rejected: [{ address, code, message }], response,
        // messageId }. Throws, and has sent nothing, when nobody was accepted;
        // with `allOrNone`, when anybody was not.
        send(message, options) {
            const self = this;
            const job = this.tail.then(function() { return self._send(message, options || {}); });
            this.tail = job.catch(function() {});
            return job;
        }

        async _send(message, o) {
            const bytes = kit.bytesOf(message.bytes || message.source || message, 'send: the message');
            const envelope = o.envelope || message.envelope;
            if (!envelope || !envelope.from && envelope.from !== '') throw kit.error(TypeError, 'ERR_MAIL_ENVELOPE', 'send: the message has no envelope: give options.envelope { from, to }');
            const from = envelope.from === '' ? '' : kit.wireAddress(kit.mailboxes(kit.addressList(envelope.from))[0].address);
            const to = kit.mailboxes(kit.addressList(envelope.to)).map(function(a) { return kit.wireAddress(a.address); });
            if (!to.length) throw kit.error(TypeError, 'ERR_MAIL_ENVELOPE', 'send: nobody to send to');

            const x = this.extensions;
            const most = x.has('SIZE') ? +x.get('SIZE')[0] || 0 : 0;
            if (most && bytes.length > most) throw kit.error(RangeError, 'ERR_SMTP_SIZE', 'send: ' + bytes.length + ' bytes, and ' + this.options.host + ' takes ' + most);
            const wide = !kit.isAscii(from + to.join(''));
            const eight = bytes.some(function(b) { return b > 127; });
            if (wide && !x.has('SMTPUTF8')) throw kit.error(Error, 'ERR_SMTP_UTF8', 'send: ' + this.options.host + ' does not take addresses that are not ASCII');
            if (eight && !x.has('8BITMIME')) throw kit.error(Error, 'ERR_SMTP_8BIT', 'send: the message is not ASCII, and ' + this.options.host + ' takes no other');

            const lines = ['MAIL FROM:<' + from + '>' + (x.has('SIZE') ? ' SIZE=' + bytes.length : '') + (eight ? ' BODY=8BITMIME' : '') + (wide ? ' SMTPUTF8' : '')];
            const notify = x.has('DSN') && o.notify ? ' NOTIFY=' + [].concat(o.notify).map(function(n) {
                if (!/^(never|success|failure|delay)$/i.test(n)) throw kit.error(TypeError, 'ERR_SMTP_NOTIFY', 'send: no such `notify`: ' + n);
                return n.toUpperCase();
            }).join(',') : '';
            for (const address of to) lines.push('RCPT TO:<' + address + '>' + notify);

            const replies = [];
            if (x.has('PIPELINING')) {
                this.wire.write(lines.join('\r\n') + '\r\n');
                for (let i = 0; i < lines.length; i++) replies.push(await this._reply());
            } else {
                for (const line of lines) {
                    replies.push(await this._command(line));
                    if (replies[0].code >= 400) break;
                }
            }
            if (replies[0].code >= 400) {
                await this._command('RSET');
                throw this._error('MAIL', replies[0]);
            }
            const accepted = [], rejected = [];
            to.forEach(function(address, i) {
                const r = replies[i + 1];
                if (r.code < 300) accepted.push(address);
                else rejected.push({ address: address, code: r.code, message: r.lines.join(' ') });
            });
            if (!accepted.length || (o.allOrNone && rejected.length)) {
                await this._command('RSET');
                throw Object.assign(this._error('RCPT', replies.find(function(r) { return r.code >= 300; })), { rejected: rejected });
            }
            // (Asked for apart from the rest, so that a refusal above leaves nothing half sent.)
            const go = await this._command('DATA');
            if (go.code !== 354) {
                if (go.code < 400) this.wire.fail(kit.error(Error, 'ERR_MAIL_PROTOCOL', this.options.host + ' answered DATA with ' + go.code));
                else await this._command('RSET');
                throw this._error('DATA', go);
            }
            this.wire.write(dataOf(bytes));
            const last = await this._reply();
            if (last.code >= 300) throw this._error('DATA', last);
            return { accepted: accepted, rejected: rejected, response: last.lines.join('\n'), messageId: message.messageId || kit.parseMessage(bytes).messageId };
        }

        // That the server answers and lets this user in. Sends nothing.
        async verify() {
            if (!this.wire) await this.connect();
            this._expect(await this._command('NOOP'), 250, 'NOOP');
            return true;
        }

        async quit() {
            await this.tail;
            try {
                if (this.wire && !this.wire.closed) await this._command('QUIT');
            } catch (e) { /* it is over either way */ }
            this.close();
        }

        close() { if (this.wire) this.wire.close(); }
    }

    // One message over a connection of its own.
    async function send(server, message, options) {
        const client = await new SmtpClient(server).connect();
        try {
            return await client.send(message, options);
        } finally {
            await client.quit();
        }
    }

    kit.mail.SmtpClient = SmtpClient;
    kit.mail.send = send;
})();
