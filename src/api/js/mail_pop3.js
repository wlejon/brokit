// A POP3 client (RFC 1939, 2449, 2595, 5034), for servers that have no IMAP.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;

    class Pop3Client {
        // { host, port, security, auth, timeout, tls, allowInsecure }
        constructor(options) {
            this.options = Object.assign({ port: options && /^(none|starttls)$/.test(options.security) ? 110 : 995 }, options);
            this.security = kit.securityOf(this.options, [110]);
            this.wire = null;
            this.tail = Promise.resolve();
        }

        async connect() {
            this.wire = new kit.Wire(this.options);
            try {
                await this.wire.open(this.security === 'tls');
                await this._status('connect');
                if (this.security === 'starttls') {
                    await this._say('STLS');
                    await this.wire.upgrade();
                }
                await this._authenticate();
            } catch (e) {
                this.close();
                throw e;
            }
            return this;
        }

        async _authenticate() {
            const auth = this.options.auth || {};
            let offered = [];
            try {
                const sasl = (await this._lines('CAPA')).find(function(l) { return /^SASL /i.test(l); });
                if (sasl) offered = sasl.toUpperCase().split(' ').slice(1);
            } catch (e) {
                if (this.wire.failure) throw e;     // (else a server without CAPA)
            }
            const plan = auth.accessToken || offered.some(function(m) { return m === 'PLAIN' || /^SCRAM-SHA-(1|256)$/.test(m); }) ? await kit.sasl(auth, offered, this.wire, this.options) : null;
            if (!plan) {
                if (!this.wire.isPrivate && !this.options.allowInsecure) {
                    throw kit.error(Error, 'ERR_MAIL_INSECURE', 'not signing in to ' + this.options.host + ' without TLS');
                }
                const user = String(auth.user || ''), pass = String(auth.pass === undefined ? '' : auth.pass);
                if (/[\r\n\0]/.test(user + pass)) throw kit.error(TypeError, 'ERR_MAIL_AUTH', 'the name or the password has a line break');
                await this._say('USER ' + user);
                await this._say('PASS ' + pass, 'PASS');
                return;
            }
            this.wire.write('AUTH ' + plan.mechanism + '\r\n');
            let first = plan.first;
            for (let turns = 0; turns < 8; turns++) {
                const line = kit.latin1(await this.wire.readLine());
                if (line[0] !== '+' || /^\+OK/i.test(line)) {
                    if (line[0] === '+') {
                        if (plan.finish) plan.finish();
                        return;
                    }
                    throw kit.error(Error, 'ERR_POP3', 'POP3 AUTH: ' + line);
                }
                this.wire.write((first !== null ? first : await plan.next(line.slice(2))) + '\r\n');
                first = null;
            }
            throw kit.error(Error, 'ERR_POP3', 'POP3 AUTH: no end to it');
        }

        async _status(name) {
            const line = kit.latin1(await this.wire.readLine());
            if (!/^\+OK/i.test(line)) throw kit.error(Error, 'ERR_POP3', 'POP3 ' + name + ': ' + line.replace(/^-ERR ?/i, ''));
            return line.slice(4);
        }

        async _say(line, name) {
            this.wire.write(line + '\r\n');
            return this._status(name || line.split(' ')[0]);
        }

        // The lines after an answer, to the lone dot; bytes with `raw`.
        async _lines(command, raw) {
            await this._say(command);
            const out = [];
            for (;;) {
                let line = await this.wire.readLine();
                if (line[0] === 46) {
                    if (line.length === 1) return out;
                    line = line.subarray(1);
                }
                out.push(raw ? line : kit.latin1(line));
            }
        }

        _queue(run) {
            const job = this.tail.then(run);
            this.tail = job.catch(function() {});
            return job;
        }

        // [{ number, size, id }]. The number is this session's; the id lasts.
        list() {
            const self = this;
            return this._queue(async function() {
                const out = (await self._lines('LIST')).map(function(l) {
                    const w = l.trim().split(/\s+/);
                    return { number: +w[0], size: +w[1], id: '' };
                });
                try {
                    const ids = new Map((await self._lines('UIDL')).map(function(l) { return [+l.split(' ')[0], l.split(' ').slice(1).join(' ')]; }));
                    for (const m of out) m.id = ids.get(m.number) || '';
                } catch (e) {
                    if (self.wire.failure) throw e;
                }
                return out;
            });
        }

        // A message, parsed; with `lines`, its header and that much of the body.
        message(number, lines) {
            const self = this;
            if (!(Math.floor(number) === number && number > 0)) throw kit.error(TypeError, 'ERR_MAIL_SET', 'not the number of a message: ' + number);
            return this._queue(async function() {
                const got = await self._lines(lines === undefined ? 'RETR ' + number : 'TOP ' + number + ' ' + (lines >>> 0), true);
                const end = new Uint8Array([13, 10]), chunks = [];
                for (const line of got) chunks.push(line, end);
                return kit.parseMessage(kit.concat(chunks));
            });
        }

        // Marks a message; the server deletes it at quit(), and not without one.
        remove(number) {
            const self = this;
            return this._queue(function() { return self._say('DELE ' + (number >>> 0)); }).then(function() {});
        }

        async quit() {
            await this.tail;
            await this._say('QUIT');
            this.close();
        }

        close() { if (this.wire) this.wire.close(); }
    }

    kit.mail.Pop3Client = Pop3Client;
})();
