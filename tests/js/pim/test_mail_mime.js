// mail: messages parsed and built, addresses, encodings, text and threads.

const mail = require('mail');
const CRLF = '\r\n';
const latin1 = (bytes) => Array.from(bytes, (b) => String.fromCharCode(b)).join('');
const binary = (text) => Uint8Array.from(text, (c) => c.charCodeAt(0));

// ---- Encoded words and addresses

assertEqual(mail.decodeWords('=?ISO-8859-1?Q?Andr=E9?= Pirard'), 'André Pirard', 'a Q word');
assertEqual(mail.decodeWords('=?utf-8?B?w6k=?= =?utf-8?B?w6k=?='), 'éé', 'no blank between two words');
assertEqual(mail.decodeWords('=?utf-8?B?4oI=?= =?utf-8?B?rA==?='), '€', 'a character split between two words');
assertEqual(mail.decodeWords('no words = here?'), 'no words = here?', 'plain text');
for (const text of ['Grüße aus Köln', '日本語の件名です、とても長いので何度も折り返されます。日本語の件名です', 'a =?x?= b', 'plain']) {
    assertEqual(mail.decodeWords(mail.encodeWords(text)), text, 'encoded and back: ' + text);
}

let list = mail.parseAddresses('"Doe, Jane" <jane@example.com>, bob@example.org (Bob), Team: a@example.com, B <b@example.com>;');
assertEqual(list.length, 3, 'two people and a group');
assertEqual(list[0].name, 'Doe, Jane', 'a quoted name');
assertEqual(list[0].address, 'jane@example.com', 'its address');
assertEqual(list[1].name, 'Bob', 'a name in a comment');
assertEqual(list[2].name, 'Team', 'a group');
assertEqual(list[2].group.length, 2, 'with two in it');
assertEqual(mail.formatAddress({ name: 'Doe, Jane', address: 'jane@example.com' }), '"Doe, Jane" <jane@example.com>', 'quoted again');

let refused = false;
try {
    mail.build({ from: 'a@example.com', to: { address: 'b@example.com>\r\nBcc: x@example.com' }, text: '' });
} catch (e) { refused = e.code === 'ERR_MAIL_ADDRESS'; }
assert(refused, 'an address cannot begin another header');

// ---- Parsing

const source = [
    'From: =?utf-8?Q?Zo=C3=AB?= <zoe@example.com>', 'To: ann@example.com', 'Subject: =?utf-8?B?SMOpbGxv?=', ' again', 'Date: Tue, 3 Mar 2026 10:00:00 +0100',
    'Message-ID: <one@example.com>', 'MIME-Version: 1.0', 'Content-Type: multipart/mixed; boundary="outer"', '',
    'preamble', '--outer', 'Content-Type: multipart/alternative; boundary=inner', '',
    '--inner', 'Content-Type: text/plain; charset=iso-8859-1', 'Content-Transfer-Encoding: quoted-printable', '', 'Caf=E9 =', 'au lait', '',
    '--inner', 'Content-Type: multipart/related; boundary=rel', '',
    '--rel', 'Content-Type: text/html; charset=utf-8', '', '<p>Caf&eacute; <b>au lait</b><img src="cid:pic@example.com"></p>',
    '--rel', 'Content-Type: image/png; name=dot.png', 'Content-Transfer-Encoding: base64', 'Content-ID: <pic@example.com>', 'Content-Disposition: inline', '', 'iVBORw0K',
    '--rel--', '--inner--',
    '--outer', 'Content-Type: application/pdf', 'Content-Transfer-Encoding: base64', "Content-Disposition: attachment; filename*0*=utf-8''r%C3%A9; filename*1=sum.pdf", '', 'JVBERg==',
    '--outer--', 'epilogue', ''
].join(CRLF);
const m = mail.parse(source);
assertEqual(m.subject, 'Héllo again', 'a folded, encoded subject');
assertEqual(m.from.name, 'Zoë', 'the sender\'s name');
assertEqual(m.date.toISOString(), '2026-03-03T09:00:00.000Z', 'the date');
assertEqual(m.text.trim(), 'Café au lait', 'the text, its soft line break gone');
assert(m.html.indexOf('<b>au lait</b>') > 0, 'the HTML');
assertEqual(m.inline.length, 1, 'one picture within');
assertEqual(m.inline[0].contentId, 'pic@example.com', 'by its id');
assertEqual(m.attachments.length, 1, 'one file');
assertEqual(m.attachments[0].filename, 'résum.pdf', 'its name out of pieces');
assertEqual(latin1(m.attachments[0].content), '%PDF', 'its bytes');

// What ends early, or lies, is read as far as it goes.
assert(mail.parse('Content-Type: multipart/mixed; boundary=x\r\n\r\n--x\r\n\r\nonly half').text.indexOf('only half') >= 0, 'a multipart without its end');
assertEqual(mail.parse(binary('Subject: caf\xe9\n\nx')).subject, 'café', '8-bit in a header');
assertEqual(mail.parse('').text, '', 'nothing at all');

// ---- Signed and encrypted, and what a server checked

const signed = mail.parse(['Content-Type: multipart/signed; protocol="application/pgp-signature"; micalg=pgp-sha256; boundary=s', '',
    '--s', 'Content-Type: text/plain', '', 'signed text', '--s', 'Content-Type: application/pgp-signature', '', 'sig', '--s--', ''].join(CRLF));
assertEqual(signed.protection.kind, 'pgp-signed', 'a PGP signature is seen');
assertEqual(latin1(signed.protection.signed), 'Content-Type: text/plain' + CRLF + CRLF + 'signed text', 'the bytes it is of, exactly');
assertEqual(mail.parse('Content-Type: application/pkcs7-mime; smime-type=enveloped-data\r\n\r\nx').protection.kind, 'smime-encrypted', 'S/MIME is seen');

// ---- Building, and back

const everything = Uint8Array.from({ length: 256 }, (_, i) => i);
const built = mail.build({
    from: 'Zoë <zoe@example.com>', to: ['ann@example.com', { name: 'Bob', address: 'bob@example.com' }], bcc: 'eve@example.com', subject: 'Prüfung: ' + 'sehr lang '.repeat(12).trim(),
    text: 'Grüße\n.\nFrom here\n' + 'x'.repeat(2000), html: '<p>Grüße <img src="cid:p1"></p>',
    attachments: [{ filename: 'p.png', content: everything, cid: 'p1' }, { filename: 'Ünï "x".bin', content: everything }]
});
const head = latin1(built.bytes);
assert(head.split(CRLF).every((l) => l.length <= 998), 'no line too long');
assert(!/[^\r]\n|\r[^\n]/.test(head), 'CRLF and nothing else ends lines');
assert(head.indexOf('eve@example.com') < 0, 'a Bcc is not in the message');
assertEqual(built.envelope.to.join(), 'ann@example.com,bob@example.com,eve@example.com', 'but in the envelope');
const back = mail.parse(built.bytes);
assertEqual(back.subject, 'Prüfung: ' + 'sehr lang '.repeat(12).trim(), 'the subject comes back');
assertEqual(back.text.replace(/\r\n/g, '\n').trimEnd(), 'Grüße\n.\nFrom here\n' + 'x'.repeat(2000), 'the text comes back');
assertEqual(back.attachments[0].filename, 'Ünï "x".bin', 'the file\'s name comes back');
assertEqual(latin1(back.attachments[0].content), latin1(everything), 'every byte comes back');
assertEqual(latin1(back.inline[0].content), latin1(everything), 'the picture\'s too');
assertEqual(back.messageId, built.messageId, 'the message\'s id');

// ---- Text

const answer = mail.reply(m, { from: 'ann@example.com', text: 'Thanks!' });
assertEqual(answer.subject, 'Re: Héllo again', 'an answer\'s subject');
assertEqual(answer.to[0].address, 'zoe@example.com', 'whom it goes to');
assertEqual(answer.references.join(), '<one@example.com>', 'what it answers');
assert(/\n\nOn \w{3}, \d+ Mar 2026 at \d\d:\d\d, Zoë wrote:\n> /.test(answer.text), 'what it says of what is quoted: ' + answer.text.slice(0, 80));
const parts = mail.splitReply(mail.parse(mail.build(answer).bytes).text);
assertEqual(parts.reply.trim(), 'Thanks!', 'what is new in it');
assert(parts.quoted.indexOf('Café au lait') > 0, 'and what is quoted');
assertEqual(mail.htmlToText('<style>p{}</style><p>One &amp; two</p><p>three<br>four</p>').replace(/\n+/g, '\n').trim(), 'One & two\nthree\nfour', 'text of HTML');

const flowed = mail.parse(mail.build({ from: 'a@example.com', to: 'b@example.com', flowed: true, text: 'word '.repeat(60).trim() + '\n\nend' }).bytes);
assertEqual(flowed.text.trim(), 'word '.repeat(60).trim() + '\n\nend', 'flowed text joined again');

const threads = mail.threads([
    { messageId: '<3@x>', inReplyTo: ['<2@x>'], references: ['<1@x>', '<2@x>'], subject: 'Re: a', date: new Date(3) },
    { messageId: '<1@x>', inReplyTo: [], references: [], subject: 'a', date: new Date(1) },
    { messageId: '<9@x>', inReplyTo: [], references: [], subject: 'b', date: new Date(9) },
    { messageId: '<2@x>', inReplyTo: ['<1@x>'], references: ['<1@x>'], subject: 'Re: a', date: new Date(2) }
]);
assertEqual(threads.length, 2, 'two conversations');
assertEqual(threads[0].message.messageId, '<9@x>', 'the newest first');
assertEqual(threads[1].children[0].children[0].message.messageId, '<3@x>', 'an answer to an answer');
