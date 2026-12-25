// The connection under the IMAP, SMTP and POP3 clients: lines and bytes over a
// socket of the `net` module, or of the `tls` module, whose TLS is the one curl
// brings. And signing in (SASL), which none of them does in the clear.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const node = globalThis.__brokit_node;
    const MOST_LINE = 16 * 1024 * 1024, MOST_WAITING = 1024 * 1024;

    const loopback = function(host) { return /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i.test(host); };

    // options: host, port, secure (TLS from the start), servername, tls (more
    // of tls.connect's options), timeout (ms without a byte, while waiting).
    kit.Wire = class Wire {
        constructor(options) {
            this.host = String(options.host || '');
            this.port = options.port;
            this.servername = options.servername || this.host;
            this.extra = options.tls && typeof options.tls === 'object' ? options.tls : {};
            this.timeout = options.timeout === undefined ? 60000 : options.timeout;
            this.secure = false;
            this.socket = null;
            this.failure = null;
            this.closed = false;
            this.queue = new kit.ByteQueue();
            this.waiting = null;
            this.paused = false;
            this.handlers = {};
            this.heard = 0;             // when the last byte came
            if (!this.host) throw kit.error(TypeError, 'ERR_MAIL_HOST', 'the server\'s `host` is missing');
        }

        // Whether a password may be sent: over TLS, or to this machine.
        get isPrivate() { return this.secure || loopback(this.host); }

        open(secure) {
            const self = this;
            return this._attach(function() {
                return secure ? node('tls').connect(self._tlsOptions({ host: self.host, port: self.port }))
                    : node('net').connect({ host: self.host, port: self.port });
            }, secure ? 'secureConnect' : 'connect', secure);
        }

        // STARTTLS: the connection goes on inside TLS. What came after the
        // server's word for it was sent in the clear, by anybody: refused.
        upgrade() {
            if (this.queue.length) {
                this.fail(kit.error(Error, 'ERR_MAIL_TLS', 'the server sent more in the clear after agreeing to TLS'));
                return Promise.reject(this.failure);
            }
            const plain = this.socket, self = this;
            for (const name of Object.keys(this.handlers)) plain.removeListener(name, this.handlers[name]);
            return this._attach(function() { return node('tls').connect(self._tlsOptions({ socket: plain })); }, 'secureConnect', true);
        }

        _tlsOptions(o) {
            // (An address has no name to ask for.)
            if (!node('net').isIP(this.servername)) o.servername = this.servername;
            return Object.assign(o, this.extra);
        }

        _attach(make, ready, secure) {
            const self = this;
            return new Promise(function(resolve, reject) {
                let timer = null, done = false;
                function settle(error) {
                    if (done) return;
                    done = true;
                    if (timer !== null) clearTimeout(timer);
                    if (error) {
                        self.fail(error);
                        reject(error);
                    } else resolve();
                }
                if (self.timeout) {
                    timer = setTimeout(function() { settle(kit.error(Error, 'ETIMEDOUT', 'no connection to ' + self.host + ':' + self.port + ' in time')); }, self.timeout);
                }
                let socket;
                try {
                    socket = make();
                } catch (e) {
                    settle(e);
                    return;
                }
                self.socket = socket;
                self.handlers = {
                    error: function(e) {
                        settle(e);
                        self.fail(e);
                    },
                    data: function(chunk) {
                        if (self.closed) return;
                        self.heard = Date.now();
                        self.queue.push(chunk);
                        // What nobody has taken yet waits with the server.
                        if (self.queue.length > MOST_WAITING && !self.waiting) {
                            self.paused = true;
                            socket.pause();
                        }
                        self._wake();
                    },
                    close: function() {
                        self.closed = true;
                        settle(self.failure || kit.error(Error, 'ECONNRESET', self.host + ' closed the connection'));
                        self._wake();
                    }
                };
                self.handlers[ready] = function() {
                    self.secure = !!secure;
                    settle(null);
                };
                for (const name of Object.keys(self.handlers)) socket.on(name, self.handlers[name]);
            });
        }

        fail(error) {
            if (!this.failure) this.failure = error;
            this.closed = true;
            if (this.socket) this.socket.destroy();
            this._wake();
        }

        // What has come and was not taken is dropped; whoever waits is told.
        close() {
            this.closed = true;
            this.queue = new kit.ByteQueue();
            if (this.socket) this.socket.destroy();
            this._wake();
        }

        _wake() {
            const w = this.waiting;
            if (!w) return;
            this.waiting = null;
            if (w.timer !== null) clearTimeout(w.timer);
            w.resolve();
        }

        // Until more has come. Throws once nothing more will.
        async _more(patient) {
            if (this.failure) throw this.failure;
            if (this.closed) throw kit.error(Error, 'ECONNRESET', this.host + ' closed the connection');
            const self = this;
            await new Promise(function(resolve) {
                const w = self.waiting = { resolve: resolve, timer: null };
                if (self.timeout && !patient) {
                    w.timer = setTimeout(function() { self.fail(kit.error(Error, 'ETIMEDOUT', self.host + ' did not answer in time')); }, self.timeout);
                }
                if (self.paused) {
                    self.paused = false;
                    self.socket.resume();
                }
            });
        }

        // A line without its end. `patient`: it may take for ever.
        async readLine(patient) {
            let seen = 0;
            for (;;) {
                const at = this.queue.find(10, seen);
                if (at >= 0) {
                    const line = this.queue.take(at + 1);
                    return line.subarray(0, at > 0 && line[at - 1] === 13 ? at - 1 : at);
                }
                seen = this.queue.length;
                if (seen > MOST_LINE) {
                    this.fail(kit.error(Error, 'ERR_MAIL_PROTOCOL', this.host + ' sent a line without an end'));
                }
                await this._more(patient);
            }
        }

        // Exactly `size` bytes, given to `sink` as they come (the next once what
        // it answers is settled), or answered whole.
        async readBytes(size, sink) {
            const kept = [];
            for (let left = size; left > 0;) {
                if (!this.queue.length) {
                    await this._more();
                    continue;
                }
                const chunk = this.queue.take(sink ? Math.min(left, 65536) : left);
                left -= chunk.length;
                if (sink) {
                    const wait = sink(chunk);
                    if (wait) await wait;
                } else kept.push(chunk);
            }
            return kept.length === 1 ? kept[0] : kit.concat(kept);
        }

        write(data) {
            if (this.failure) throw this.failure;
            if (this.closed) throw kit.error(Error, 'ECONNRESET', 'the connection to ' + this.host + ' is closed');
            this.socket.write(typeof data === 'string' ? kit.utf8(data) : data);
        }
    };

    // How a connection is kept private: 'tls' from its start, 'starttls', or
    // 'none'. Said, or else by the port: `plain` are those that begin without.
    kit.securityOf = function(options, plain) {
        const said = options.security;
        if (said === undefined) return plain.indexOf(options.port) >= 0 ? 'starttls' : 'tls';
        if (said !== 'tls' && said !== 'starttls' && said !== 'none') {
            throw kit.error(TypeError, 'ERR_MAIL_SECURITY', '`security` is \'tls\', \'starttls\' or \'none\'');
        }
        return said;
    };

    // ── Signing in ───────────────────────────────────────────────────────────

    // Text as SCRAM hashes it (the part of SASLprep that changes any).
    const prepared = function(text) { return text.replace(/[\u00a0\u1680\u2000-\u200b\u202f\u205f\u3000]/g, ' ').replace(/[\u00ad\ufe00-\ufe0f\u2060\ufeff]/g, '').normalize('NFKC'); };

    // SCRAM (RFC 5802, 7677): the password is proved and never sent, and the
    // server has to prove that it knows it too.
    function scram(user, pass, hash, nonce) {
        const subtle = globalThis.crypto.subtle;
        const mine = nonce || kit.base64(kit.binary(kit.random(18)));
        const first = 'n=' + prepared(user).replace(/=/g, '=3D').replace(/,/g, '=2C') + ',r=' + mine;
        const refuse = function(why) { return kit.error(Error, 'ERR_MAIL_AUTH', 'SCRAM: ' + why); };
        const hmac = async function(key, text) {
            const k = await subtle.importKey('raw', key, { name: 'HMAC', hash: hash }, false, ['sign']);
            return new Uint8Array(await subtle.sign('HMAC', k, kit.utf8(text)));
        };
        const fields = function(line) {
            const out = {};
            for (const part of kit.latin1(kit.decodeBase64(kit.binary(line))).split(',')) out[part[0]] = part.slice(2);
            return out;
        };
        let expected = null, proved = false;
        return {
            mechanism: 'SCRAM-' + hash, first: kit.base64(kit.utf8('n,,' + first)),
            next: async function(line) {
                const said = fields(line);
                if (said.e || said.m) throw refuse(said.e || 'the server asks for an extension');
                if (expected !== null) {
                    if (said.v !== expected) throw refuse('the server does not know the password itself');
                    proved = true;
                    return '';
                }
                const turns = +said.i;
                if (!said.r || said.r.indexOf(mine) !== 0 || said.r.length === mine.length || !said.s) throw refuse('the server\'s answer does not fit');
                // (Fewer would make the password easy to guess for whoever plays the server.)
                if (!(turns >= 4096 && turns <= 10000000)) throw refuse('the server asks for ' + said.i + ' iterations');
                const base = await subtle.importKey('raw', kit.utf8(prepared(pass)), 'PBKDF2', false, ['deriveBits']);
                const salted = new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: hash, salt: kit.decodeBase64(kit.binary(said.s)), iterations: turns },
                    base, hash === 'SHA-1' ? 160 : 256));
                const last = 'c=biws,r=' + said.r;
                const all = first + ',' + kit.latin1(kit.decodeBase64(kit.binary(line))) + ',' + last;
                const key = await hmac(salted, 'Client Key');
                const signature = await hmac(new Uint8Array(await subtle.digest(hash, key)), all);
                expected = kit.base64(await hmac(await hmac(salted, 'Server Key'), all));
                return kit.base64(kit.utf8(last + ',p=' + kit.base64(key.map(function(b, i) { return b ^ signature[i]; }))));
            },
            finish: function() { if (!proved) throw refuse('the server let the user in without a proof'); }
        };
    }
    kit.scram = scram;

    // auth: { user, pass }, an app password being one, or { user, accessToken },
    // the token or a function giving it (mail.oauth2). `offered` is the names of
    // the mechanisms the server has. Answers { mechanism, first, next, finish }:
    // what is sent first (null when the server is to speak before), what to each
    // challenge after it (or a promise of it), and, where there is one, the check
    // of the server once it says yes.
    kit.sasl = async function(auth, offered, wire, options) {
        const user = String(auth.user || '');
        if (!wire.isPrivate && !options.allowInsecure) {
            throw kit.error(Error, 'ERR_MAIL_INSECURE', 'not signing in to ' + wire.host + ' without TLS');
        }
        if (/[\0\r\n\x01]/.test(user)) throw kit.error(TypeError, 'ERR_MAIL_AUTH', 'the user name has a control character');
        const has = function(name) { return offered.indexOf(name) >= 0; };
        const encode = function(text) { return kit.base64(kit.utf8(text)); };
        if (auth.accessToken) {
            const token = String(typeof auth.accessToken === 'function' ? await auth.accessToken() : auth.accessToken);
            if (/[\0\r\n\x01]/.test(token)) throw kit.error(TypeError, 'ERR_MAIL_AUTH', 'the access token has a control character');
            // (A refused token is answered with a challenge that says why, and wants an empty line.)
            if (has('OAUTHBEARER') && !has('XOAUTH2')) {
                const name = user.replace(/=/g, '=3D').replace(/,/g, '=2C');
                return { mechanism: 'OAUTHBEARER', next: function() { return 'AQ=='; },
                         first: encode('n,a=' + name + ',\x01host=' + wire.host + '\x01port=' + wire.port + '\x01auth=Bearer ' + token + '\x01\x01') };
            }
            return { mechanism: 'XOAUTH2', first: encode('user=' + user + '\x01auth=Bearer ' + token + '\x01\x01'), next: function() { return ''; } };
        }
        if (auth.pass === undefined) throw kit.error(TypeError, 'ERR_MAIL_AUTH', '`auth` needs `pass` or `accessToken`');
        const pass = String(auth.pass);
        if (/\0/.test(pass)) throw kit.error(TypeError, 'ERR_MAIL_AUTH', 'the password has a NUL');
        for (const hash of ['SHA-256', 'SHA-1']) if (has('SCRAM-' + hash)) return scram(user, pass, hash);
        if (has('PLAIN')) return { mechanism: 'PLAIN', first: encode('\0' + user + '\0' + pass), next: function() { return '*'; } };
        if (has('LOGIN')) {
            const answers = [encode(user), encode(pass)];
            return { mechanism: 'LOGIN', first: null, next: function() { return answers.length ? answers.shift() : '*'; } };
        }
        return null;
    };

    // What a refused token's challenge says.
    kit.challengeText = function(line) {
        try {
            const said = kit.latin1(kit.decodeBase64(kit.binary(line)));
            return said[0] === '{' ? said : '';
        } catch (e) {
            return '';
        }
    };

    // An abort signal that ends the connection; answers what lets go of it.
    kit.onAbort = function(signal, run) {
        if (!signal) return function() {};
        if (signal.aborted) {
            run();
            return function() {};
        }
        signal.addEventListener('abort', run);
        return function() { signal.removeEventListener('abort', run); };
    };
})();
