// mail's POP3 client, and SCRAM sign-in, against a small server of this
// file's own on 127.0.0.1.

const mail = require('mail');
const net = require('net');

const subtle = crypto.subtle;
const bytes = (text) => new TextEncoder().encode(text);
const base64 = (data) => Buffer.from(data).toString('base64');
const plain = (text) => Buffer.from(text, 'base64').toString('latin1');

async function hmac(key, text, hash) {
    const k = await subtle.importKey('raw', key, { name: 'HMAC', hash: hash }, false, ['sign']);
    return new Uint8Array(await subtle.sign('HMAC', k, bytes(text)));
}

// What a server keeps of a password.
async function kept(password, hash) {
    const salt = bytes('some salt');
    const base = await subtle.importKey('raw', bytes(password), 'PBKDF2', false, ['deriveBits']);
    const salted = new Uint8Array(await subtle.deriveBits({ name: 'PBKDF2', hash: hash, salt: salt, iterations: 4096 }, base, hash === 'SHA-1' ? 160 : 256));
    return { salt: base64(salt), stored: new Uint8Array(await subtle.digest(hash, await hmac(salted, 'Client Key', hash))), server: await hmac(salted, 'Server Key', hash) };
}

const MESSAGES = ['From: a@example.com\r\nSubject: one\r\n\r\nfirst\r\n.dot\r\nlast\r\n', 'From: b@example.com\r\nSubject: two\r\n\r\nsecond\r\n'];
const log = [];
let offers = '', lies = false, deleted = [];

function serve(socket) {
    let input = '', busy = Promise.resolve(), waiting = null, marked = [];
    const say = (text) => socket.write(text + '\r\n');
    const ask = (text) => new Promise((resolve) => { waiting = resolve; say('+ ' + text); });
    socket.on('error', () => {});
    say('+OK ready');
    socket.on('data', (data) => {
        input += data.toString('latin1');
        for (let at = input.indexOf('\r\n'); at >= 0; at = input.indexOf('\r\n')) {
            const line = input.slice(0, at);
            input = input.slice(at + 2);
            if (waiting) {
                const answer = waiting;
                waiting = null;
                answer(line);
            } else busy = busy.then(() => run(line));
        }
    });

    async function scram(hash) {
        const user = await kept('secret', hash);
        const first = plain(await ask('')).replace(/^n,,/, '');
        const nonce = /r=(.*)$/.exec(first)[1] + 'more';
        const own = 'r=' + nonce + ',s=' + user.salt + ',i=4096';
        const last = plain(await ask(base64(own)));
        const without = last.replace(/,p=.*$/, ''), all = first + ',' + own + ',' + without;
        const signature = await hmac(user.stored, all, hash);
        const key = Buffer.from(/p=(.*)$/.exec(last)[1], 'base64').map((b, i) => b ^ signature[i]);
        if (base64(await subtle.digest(hash, new Uint8Array(key))) !== base64(user.stored)) return say('-ERR wrong');
        await ask(base64('v=' + base64(lies ? user.stored : await hmac(user.server, all, hash))));
        say('+OK in');
    }

    function run(line) {
        log.push(line);
        const many = (lines) => say(['+OK'].concat(lines, '.').join('\r\n'));
        const [command, a, b] = line.split(' ');
        const text = MESSAGES[a - 1];
        const stuffed = (t) => t.replace(/\r\n$/, '').split('\r\n').map((l) => (l[0] === '.' ? '.' + l : l));
        if (command === 'CAPA') return many(['UIDL', 'TOP'].concat(offers ? ['SASL ' + offers] : []));
        if (command === 'AUTH') return scram(a.replace('SCRAM-', ''));
        if (command === 'USER') return say('+OK');
        if (command === 'PASS') return say(a === 'secret' ? '+OK in' : '-ERR wrong');
        if (command === 'LIST') return many(MESSAGES.map((m, i) => (i + 1) + ' ' + m.length));
        if (command === 'UIDL') return many(MESSAGES.map((m, i) => (i + 1) + ' id' + (i + 1)));
        if (command === 'RETR' && text) return many(stuffed(text));
        if (command === 'TOP' && text) return many(stuffed(text).slice(0, stuffed(text).indexOf('') + 1 + Number(b)));
        if (command === 'DELE' && text) { marked.push(Number(a)); return say('+OK'); }
        if (command === 'QUIT') { deleted = marked; say('+OK bye'); return socket.end(); }
        return say('-ERR ' + command);
    }
}

const failure = (promise) => promise.then(() => null, (e) => e);

// The examples of RFC 5802 and RFC 7677.
async function vectors() {
    const kit = globalThis.__brokit_pim;
    for (const [hash, nonce, server, proof, sign] of [
        ['SHA-1', 'fyko+d2lbbFgONRv9qkxdawL', 'r=fyko+d2lbbFgONRv9qkxdawL3rfcNHYJY1ZVvWVs7j,s=QSXCR+Q6sek8bf92,i=4096',
            'c=biws,r=fyko+d2lbbFgONRv9qkxdawL3rfcNHYJY1ZVvWVs7j,p=v0X8v3Bz2T0CJGbJQyF0X+HI4Ts=', 'v=rmF9pqV8S7suAoZWja4dJRkFsKQ='],
        ['SHA-256', 'rOprNGfwEbeRWgbNEkqO', 'r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,s=W22ZaJ0SNY7soEsUEjb6gQ==,i=4096',
            'c=biws,r=rOprNGfwEbeRWgbNEkqO%hvYDpWUa2RaTCAfuxFIlj)hNlF$k0,p=dHzbZapWIk4jUhN+Ute9ytag9zjfMHgsqmmiz7AndVQ=',
            'v=6rriTRBi23WpRR/wtup+mMhUZUn/dB5nLTJRsjl95G4=']
    ]) {
        const plan = kit.scram('user', 'pencil', hash, nonce);
        assertEqual(plain(plan.first), 'n,,n=user,r=' + nonce, hash + ': first');
        assertEqual(plain(await plan.next(base64(server))), proof, hash + ': the proof');
        let early = null;
        try { plan.finish(); } catch (e) { early = e; }
        assert(early, hash + ': no yes before the server has proved itself');
        await plan.next(base64(sign));
        plan.finish();
    }
}

async function pop3(port) {
    const options = { host: '127.0.0.1', port: port, security: 'none', timeout: 10000, auth: { user: 'ann', pass: 'secret' } };
    const client = await new mail.Pop3Client(options).connect();
    const list = await client.list();
    assertEqual(JSON.stringify(list), JSON.stringify(MESSAGES.map((m, i) => ({ number: i + 1, size: m.length, id: 'id' + (i + 1) }))), 'the messages there are');
    const first = await client.message(1);
    assertEqual(first.subject + '|' + first.text.trim(), 'one|first\n.dot\nlast', 'one of them, its dots as they were');
    assertEqual((await client.message(1, 1)).text.trim(), 'first', 'and the beginning of it');
    const none = await failure(client.message(9));
    assertEqual(none && none.code, 'ERR_POP3', 'one there is not');
    await client.remove(2);
    assertEqual(deleted.length, 0, 'nothing is deleted before the end');
    await client.quit();
    assertEqual(deleted.join(), '2', 'and then it is');

    const wrong = await failure(new mail.Pop3Client({ ...options, auth: { user: 'ann', pass: 'nope' } }).connect());
    assertEqual(wrong && wrong.code, 'ERR_POP3', 'a wrong password');

    for (const hash of ['SHA-256', 'SHA-1']) {
        offers = 'PLAIN SCRAM-' + hash;
        log.length = 0;
        const other = await new mail.Pop3Client(options).connect();
        assertEqual(log.join(), 'CAPA,AUTH SCRAM-' + hash, 'the password is proved and not sent, where that can be');
        await other.quit();
    }
    const refused = await failure(new mail.Pop3Client({ ...options, auth: { user: 'ann', pass: 'nope' } }).connect());
    assertEqual(refused && refused.code, 'ERR_POP3', 'a wrong password proved');
    lies = true;
    const liar = await failure(new mail.Pop3Client(options).connect());
    assertEqual(liar && liar.code, 'ERR_MAIL_AUTH', 'a server that does not know the password itself');
}

let finished = false;
const server = net.createServer(serve);
const watchdog = setTimeout(() => server.close(), 30000);
(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await pop3(server.address().port);
    await vectors();
    finished = true;
})().catch((e) => assert(false, 'failed: ' + (e && e.stack || e))).finally(() => {
    clearTimeout(watchdog);
    server.close();
});

globalThis.__test_onDone = function() { assert(finished, 'it came to its end'); };
