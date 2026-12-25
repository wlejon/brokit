// mail's IMAP and SMTP clients against small servers of this file's own, on
// 127.0.0.1. No other server is asked for anything.

const mail = require('mail');
const net = require('net');

const TEXT = ['one', 'two', 'three'].map((word, i) => 'From: a@example.com\r\nSubject: ' + word + '\r\nMessage-ID: <' + (i + 1) + '@example.com>\r\n\r\nbody ' + word + '\r\n');
const log = [];

// ---- An IMAP server with one folder

function imapServer(socket) {
    let input = '', literal = -1, line = '', idle = '';
    const say = (text) => socket.write(Buffer.from(text + '\r\n', 'latin1'));
    const CAPS = 'IMAP4rev1 SASL-IR AUTH=PLAIN IDLE UIDPLUS MOVE CONDSTORE QRESYNC ENABLE LITERAL+ SPECIAL-USE';
    socket.on('error', () => {});
    say('* OK [CAPABILITY ' + CAPS + '] ready');
    socket.on('data', (data) => {
        input += data.toString('latin1');
        for (;;) {
            if (literal >= 0) {
                if (input.length < literal) return;
                line += input.slice(0, literal);
                input = input.slice(literal);
                literal = -1;
            }
            const at = input.indexOf('\r\n');
            if (at < 0) return;
            line += input.slice(0, at);
            input = input.slice(at + 2);
            const more = /\{(\d+)\+\}$/.exec(line);
            if (more) {
                literal = +more[1];
                line += '\n';
                continue;
            }
            const whole = line;
            line = '';
            run(whole);
        }
    });
    function run(text) {
        if (text === 'DONE') { say(idle + ' OK done'); return; }
        log.push(text.replace(/^\S+ /, ''));
        const [tag, ...rest] = text.split(' '), ok = (more) => say(tag + ' OK ' + (more || 'done'));
        const command = rest.join(' ');
        if (command === 'AUTHENTICATE PLAIN ' + Buffer.from('\0ann\0secret').toString('base64')) ok('[CAPABILITY ' + CAPS + '] in');
        else if (/^AUTHENTICATE/.test(command)) say(tag + ' NO [AUTHENTICATIONFAILED] wrong');
        else if (/^ENABLE/.test(command)) { say('* ENABLED QRESYNC'); ok(); }
        else if (/^LIST/.test(command)) {
            say('* LIST (\\HasNoChildren) "/" INBOX');
            say('* LIST (\\HasNoChildren \\Sent) "/" "Entw&APw-rfe/Sent"');
            ok();
        } else if (/^(SELECT|EXAMINE)/.test(command)) {
            say('* 3 EXISTS');
            say('* FLAGS (\\Seen \\Deleted)');
            say('* OK [UIDVALIDITY 77] ok');
            say('* OK [UIDNEXT 14] ok');
            say('* OK [HIGHESTMODSEQ 500] ok');
            if (/QRESYNC/.test(command)) {
                say('* VANISHED (EARLIER) 5');
                say('* 2 FETCH (UID 12 FLAGS (\\Flagged) MODSEQ (499))');
            }
            ok(/^EXAMINE/.test(command) ? '[READ-ONLY] open' : '[READ-WRITE] open');
        } else if (/^UID SEARCH/.test(command)) { say('* SEARCH 13 11'); ok(); }
        else if (/^UID FETCH/.test(command)) {
            const one = /BODY\.PEEK\[\]/.test(command);
            for (let i = 0; i < 3; i++) {
                if (one && command.indexOf(' ' + (11 + i) + ' ') < 0) continue;
                const body = one ? ' BODY[] {' + TEXT[i].length + '}\r\n' + TEXT[i] : '';
                const envelope = /ENVELOPE/.test(command) ? ' ENVELOPE ("Tue, 3 Mar 2026 10:00:00 +0000" "=?utf-8?Q?=C3=A9?= ' + (i + 1) + '" ((NIL NIL "a" "example.com")) NIL NIL NIL NIL NIL NIL "<' + (i + 1) + '@example.com>")' : '';
                say('* ' + (i + 1) + ' FETCH (UID ' + (11 + i) + ' FLAGS (\\Seen)' + envelope + body + ')');
            }
            ok();
        } else if (/^UID STORE/.test(command)) ok('[MODIFIED 12] some were changed');
        else if (/^UID MOVE/.test(command)) { say('* OK [COPYUID 77 11,13 4:5] moved'); say('* 1 EXPUNGE'); ok(); }
        else if (/^APPEND/.test(command)) ok('[APPENDUID 77 14] kept');
        else if (command === 'IDLE') {
            idle = tag;
            say('+ idling');
            setTimeout(() => say('* 4 EXISTS'), 20);
        } else if (command === 'LOGOUT') { say('* BYE bye'); ok(); socket.end(); }
        else say(tag + ' BAD ' + command);
    }
}

// ---- An SMTP server that keeps what it is given

const received = [];
function smtpServer(socket) {
    let input = '', data = false, mailFrom = '', to = [];
    const say = (text) => socket.write(text + '\r\n');
    socket.on('error', () => {});
    say('220 test ready');
    socket.on('data', (chunk) => {
        input += chunk.toString('latin1');
        for (;;) {
            if (data) {
                const end = input.indexOf('\r\n.\r\n');
                if (end < 0) return;
                received.push({ from: mailFrom, to: to, text: input.slice(0, end + 2) });
                input = input.slice(end + 5);
                data = false;
                say('250 2.0.0 taken');
                continue;
            }
            const at = input.indexOf('\r\n');
            if (at < 0) return;
            const line = input.slice(0, at);
            input = input.slice(at + 2);
            if (/^EHLO/.test(line)) say('250-test\r\n250-PIPELINING\r\n250-SIZE 100000\r\n250-8BITMIME\r\n250-ENHANCEDSTATUSCODES\r\n250 AUTH PLAIN LOGIN');
            else if (/^AUTH PLAIN /.test(line)) say(Buffer.from(line.slice(11), 'base64').toString() === '\0ann\0secret' ? '235 2.7.0 in' : '535 5.7.8 wrong');
            else if (/^MAIL FROM/.test(line)) { mailFrom = line; to = []; say('250 ok'); }
            else if (/^RCPT TO:<gone@/.test(line)) say('550 5.1.1 nobody there');
            else if (/^RCPT TO/.test(line)) { to.push(line.slice(8)); say('250 ok'); }
            else if (line === 'DATA') { data = true; say('354 go on'); }
            else if (line === 'QUIT') { say('221 bye'); socket.end(); }
            else say('250 ok');
        }
    });
}

const listen = (server) => new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server.address().port)));
const failure = (promise) => promise.then(() => null, (e) => e);

async function imap(port) {
    const options = { host: '127.0.0.1', port: port, security: 'none', timeout: 5000 };
    const wrong = await failure(new mail.ImapClient({ ...options, auth: { user: 'ann', pass: 'nope' } }).connect());
    assertEqual(wrong && wrong.serverCode, 'AUTHENTICATIONFAILED', 'a wrong password is said so');

    const client = await new mail.ImapClient({ ...options, auth: { user: 'ann', pass: 'secret' } }).connect();
    const folders = await client.folders();
    assertEqual(folders[1].path, 'Entwürfe/Sent', 'a folder\'s name in modified UTF-7');
    assertEqual(folders[1].role, 'sent', 'and what it is for');

    const box = await client.open('INBOX');
    assertEqual(box.exists + ' ' + box.uidValidity + ' ' + box.highestModseq, '3 77 500', 'the open folder');
    assertEqual((await client.search({ unseen: true, subject: 'x "y"', or: [{ from: 'a' }, { from: 'b' }] })).join(), '11,13', 'found, in order');
    assertEqual(log[log.length - 1], 'UID SEARCH UNSEEN SUBJECT "x \\"y\\"" OR (FROM "a") (FROM "b")', 'as it was asked');

    const seen = [];
    for await (const one of client.fetch([11, 12, 13])) seen.push(one.uid + ':' + one.envelope.subject);
    assertEqual(seen.join(), '11:é 1,12:é 2,13:é 3', 'messages one after another');
    const message = await client.message(12);
    assertEqual(message.subject + '|' + message.text.trim(), 'two|body two', 'one message whole');
    let bytes = 0;
    for await (const chunk of client.stream(13)) bytes += chunk.length;
    assertEqual(bytes, TEXT[2].length, 'and one as it comes');

    assertEqual((await client.setFlags([11, 12], { add: 'seen', unchangedSince: '500' })).modified.join(), '12', 'one somebody else changed');
    assertEqual(JSON.stringify(await client.move([11, 13], 'Old')), '[{"from":11,"to":4},{"from":13,"to":5}]', 'moved');
    assertEqual((await client.append('Drafts', TEXT[0], { flags: ['draft'] })).uid, 14, 'put into a folder');
    assert(log[log.length - 1].endsWith(TEXT[0]), 'every byte of it');

    const waited = await client.idle({ timeout: 5000 });
    assertEqual(waited.reason + ' ' + waited.changes[0].count, 'change 4', 'waiting ends when mail comes');
    const waiting = client.idle({ timeout: 5000, once: false });
    await client.search({ all: true });
    assertEqual((await waiting).reason, 'command', 'and when there is something else to do');

    const sync = await client.sync('INBOX', { uidValidity: 77, modseq: '400', uids: '5,11:13' });
    assertEqual(sync.vanished.join() + ' ' + sync.changed.map((c) => c.uid).join() + ' ' + sync.state.uids, '5 12 11:13', 'what changed since');
    await client.logout();
}

async function smtp(port) {
    const options = { host: '127.0.0.1', port: port, security: 'none', timeout: 5000, auth: { user: 'ann', pass: 'secret' } };
    const message = mail.build({ from: 'ann@example.com', to: ['bob@example.com', 'gone@example.com'], bcc: 'eve@example.com', subject: 'dots', text: '.\n..two\nend' });
    const client = await new mail.SmtpClient(options).connect();
    await client.verify();
    assertEqual(received.length, 0, 'nothing is sent before it is asked for');
    const sent = await client.send(message);
    assertEqual(sent.accepted.join(), 'bob@example.com,eve@example.com', 'who gets it');
    assertEqual(sent.rejected[0].address + ' ' + sent.rejected[0].code, 'gone@example.com 550', 'who does not');
    assert(received[0].text.indexOf('\r\n..\r\n...two\r\nend') > 0, 'dots at the start of lines are doubled');
    const none = await failure(client.send(message, { envelope: { from: 'ann@example.com', to: 'gone@example.com' } }));
    assertEqual(none && none.code, 'ERR_SMTP_REFUSED', 'nobody to get it is an error');
    await client.quit();
    assertEqual(received.length, 1, 'one was sent');

    await mail.send(options, message);
    assertEqual(received.length, 2, 'and one more over its own connection');
}

let finished = false;
const servers = [net.createServer(imapServer), net.createServer(smtpServer)];
const stop = () => servers.forEach((s) => s.close());
const watchdog = setTimeout(stop, 20000);
(async () => {
    const [a, b] = await Promise.all(servers.map(listen));
    await imap(a);
    await smtp(b);
    // A password does not go to another machine in the clear; nothing is connected to for this.
    const session = await failure(new mail.JmapClient({ url: 'http://mail.example.com/jmap', auth: { user: 'a', pass: 'b' } }).connect());
    assertEqual(session && session.code, 'ERR_MAIL_INSECURE', 'no password without TLS');
    finished = true;
})().catch((e) => assert(false, 'failed: ' + (e && e.stack || e))).finally(() => {
    clearTimeout(watchdog);
    stop();
});

globalThis.__test_onDone = function() { assert(finished, 'it came to its end'); };
