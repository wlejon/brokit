// mail in files: mbox and Maildir.

const mail = require('mail');
const fs = require('fs');
const os = require('os');

const dir = os.tmpdir().replace(/\\/g, '/') + '/brokit_mail_' + Date.now() + '_' + Math.floor(Math.random() * 1e6);
fs.mkdirSync(dir, { recursive: true });
const make = (subject, text) => mail.build({ from: 'a@example.com', to: 'b@example.com', subject, text, date: 0 });

let finished = false;
(async () => {
    const file = dir + '/box';
    mail.appendMbox(file, { bytes: Buffer.from('Subject: one\r\n\r\nFrom the start\r\n>From a quote\r\n\r\nFrom: not a new one\r\n') });
    mail.appendMbox(file, make('two', 'second'));
    const found = [];
    for await (const m of mail.readMbox(file)) found.push(m);
    assertEqual(found.map((m) => m.subject).join(), 'one,two', 'both messages');
    assertEqual(found[0].text.replace(/\r/g, ''), 'From the start\n>From a quote\n\nFrom: not a new one\n', 'lines with From as they were');

    const box = new mail.Maildir(dir + '/Maildir').create();
    const id = box.add(make('three', 'third'));
    assertEqual(box.list()[0].recent, true, 'a new message');
    box.setFlags(id, ['seen', 'flagged']);
    assertEqual(box.list().map((m) => m.id === id && m.flags.join()).join('|'), 'flagged,seen', 'its flags, its id the same');
    assertEqual(box.read(id).subject, 'three', 'read');
    box.remove(id);
    assertEqual(box.list().length, 0, 'gone');
    finished = true;
})().catch((e) => assert(false, 'failed: ' + (e && e.stack || e))).finally(() => fs.rmSync(dir, { recursive: true, force: true }));

globalThis.__test_onDone = function() { assert(finished, 'it came to its end'); };
