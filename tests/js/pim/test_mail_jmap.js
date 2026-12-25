// mail's JMAP client against a small server of this file's own.

const mail = require('mail');
const http = require('http');

const blobs = new Map([['b1', Buffer.from('From: a@example.com\r\nSubject: one\r\nMessage-ID: <1@example.com>\r\n\r\nbody one\r\n')]]);
const emails = new Map([['e1', {
    id: 'e1', blobId: 'b1', threadId: 't1', mailboxIds: { in: true }, keywords: { $seen: true }, size: 80, receivedAt: '2026-03-03T10:00:00Z',
    messageId: ['1@example.com'], from: [{ name: 'Ann', email: 'a@example.com' }], to: [{ name: null, email: 'b@example.com' }], subject: 'one', preview: 'body one'
}]]);
const submissions = [];
let state = 1, made = 0;
const history = [];     // [state, kind, id]
const changed = (kind, id) => { state++; history.push([state, kind, id]); };

const methods = {
    'Mailbox/get': () => ({ list: [
        { id: 'in', name: 'Inbox', role: 'inbox', totalEmails: emails.size, unreadEmails: 0 }, { id: 'out', name: 'Sent', role: 'sent', totalEmails: 0, unreadEmails: 0 }
    ] }),
    'Email/query': (a) => {
        const ids = Array.from(emails.values()).filter((e) => !a.filter || e.mailboxIds[a.filter.inMailbox]).map((e) => e.id);
        return { ids: ids, total: ids.length };
    },
    'Email/get': (a, before) => {
        const ids = a.ids || (a['#ids'].path === '/ids' ? before[a['#ids'].resultOf].ids : []);
        return { state: String(state), list: ids.map((id) => emails.get(id)).filter(Boolean) };
    },
    'Email/changes': (a) => {
        // One at a time, so that there is more to ask for.
        const next = history.find((h) => h[0] > Number(a.sinceState));
        const out = { created: [], updated: [], destroyed: [], newState: next ? String(next[0]) : a.sinceState, hasMoreChanges: !!next && next[0] < state };
        if (next) out[next[1]].push(next[2]);
        return out;
    },
    'Email/set': (a) => {
        const out = { notUpdated: {}, notDestroyed: {} };
        for (const id of Object.keys(a.update || {})) {
            const e = emails.get(id);
            if (!e) { out.notUpdated[id] = { type: 'notFound' }; continue; }
            for (const [path, value] of Object.entries(a.update[id])) {
                const [name, key] = path.split('/');
                if (key === undefined) e[name] = value;
                else if (value === null) delete e[name][key];
                else e[name][key] = value;
            }
            changed('updated', id);
        }
        for (const id of a.destroy || []) { emails.delete(id); changed('destroyed', id); }
        return out;
    },
    'Email/import': (a) => {
        const id = 'e' + (10 + ++made), m = a.emails.m;
        emails.set(id, { id: id, blobId: m.blobId, mailboxIds: m.mailboxIds, keywords: m.keywords });
        changed('created', id);
        return { created: { m: { id: id } } };
    },
    'Identity/get': () => ({ list: [{ id: 'i1', email: 'ann@example.com' }] }),
    'EmailSubmission/set': (a) => {
        submissions.push(a.create.s);
        return { created: { s: { id: 's' + submissions.length } } };
    }
};

const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
        const body = Buffer.concat(chunks);
        const send = (status, out, type) => { res.writeHead(status, { 'content-type': type || 'application/json' }); res.end(out); };
        const json = (value) => send(200, JSON.stringify(value));
        if (req.headers.authorization !== 'Bearer token') return send(401, '');
        if (req.url === '/session') {
            return json({ apiUrl: '/api', downloadUrl: '/download/{accountId}/{blobId}?type={type}&name={name}', uploadUrl: '/upload/{accountId}/',
                primaryAccounts: { 'urn:ietf:params:jmap:mail': 'A1' }, accounts: { A1: {} } });
        }
        if (req.url === '/upload/A1/') {
            const id = 'b' + (blobs.size + 1);
            blobs.set(id, body);
            return json({ blobId: id });
        }
        const wanted = /^\/download\/A1\/(\w+)\?/.exec(req.url);
        if (wanted) return send(200, blobs.get(wanted[1]), 'message/rfc822');
        if (req.url !== '/api') return send(404, '');
        const before = {};
        json({ methodResponses: JSON.parse(body.toString()).methodCalls.map(([name, args, id]) => {
            if (args.accountId !== 'A1' || !methods[name]) return ['error', { type: 'unknownMethod', description: name }, id];
            before[id] = methods[name](args, before);
            return [name, before[id], id];
        }) });
    });
});

let finished = false;
const watchdog = setTimeout(() => server.close(), 30000);
const failure = (promise) => promise.then(() => null, (e) => e);
(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const url = 'http://127.0.0.1:' + server.address().port + '/session';
    const wrong = await failure(new mail.JmapClient({ url: url, auth: { accessToken: 'old' } }).connect());
    assertEqual(wrong && wrong.status, 401, 'an old token');

    const client = await new mail.JmapClient({ url: url, auth: { accessToken: async () => 'token' } }).connect();
    const folders = await client.folders();
    assertEqual(folders.map((f) => f.role).join(), 'inbox,sent', 'folders');
    const found = await client.query({ inMailbox: 'in' });
    assertEqual(found.total + ' ' + found.messages[0].subject + ' ' + found.messages[0].messageId, '1 one <1@example.com>', 'a list, in one round trip');
    const whole = await client.message('e1');
    assertEqual(whole.text.trim() + ' ' + whole.flags.join(), 'body one $seen', 'one whole');

    const start = (await client.changes()).state;
    await client.setFlags('e1', { add: 'flagged', remove: 'seen' });
    assertEqual(Object.keys(emails.get('e1').keywords).join(), '$flagged', 'flags');
    await client.move('e1', 'out');
    assertEqual(Object.keys(emails.get('e1').mailboxIds).join(), 'out', 'moved');
    const none = await failure(client.setFlags('nobody', { add: 'seen' }));
    assertEqual(none && none.type, 'notFound', 'one that is not there');

    const message = mail.build({ from: 'ann@example.com', to: 'bob@example.com', bcc: 'eve@example.com', subject: 'é', text: 'hello' });
    const id = await client.append('in', message, { flags: ['draft'] });
    assertEqual(blobs.get(emails.get(id).blobId).length, message.bytes.length, 'every byte is there');
    assertEqual(submissions.length, 0, 'nothing is sent before it is asked for');
    await client.send(message);
    assertEqual(submissions.length + ' ' + submissions[0].envelope.rcptTo.map((r) => r.email).join(), '1 bob@example.com,eve@example.com', 'sent once, to all it is for');
    const other = await failure(client.send(mail.build({ from: 'eve@example.com', to: 'bob@example.com', text: '' })));
    assert(other && submissions.length === 1, 'not in another\'s name');

    await client.remove(id);
    const since = await client.changes(start);
    assertEqual(since.updated.join() + ' ' + since.created.length + ' ' + since.destroyed.join(), 'e1,e1 2 ' + id, 'what changed, over several answers');
    assertEqual(since.state, String(state), 'up to now');
    finished = true;
})().catch((e) => assert(false, 'failed: ' + (e && e.stack || e))).finally(() => {
    clearTimeout(watchdog);
    server.close();
});

globalThis.__test_onDone = function() { assert(finished, 'it came to its end'); };
