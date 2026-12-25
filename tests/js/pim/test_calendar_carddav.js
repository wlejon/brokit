// calendar's CardDAV client against a small server of this file's own, one
// that has no sync tokens: what changed is found by comparing.

const calendar = require('calendar');
const http = require('http');

const card = (uid, name, email) => calendar.card({ uid: uid, name: name, emails: [email] });
const objects = new Map([
    ['/cards/own/a.vcf', { etag: '"1"', data: String(card('a', 'Ann <A> & Co', 'ann@example.com')) }],
    ['/cards/own/b.vcf', { etag: '"2"', data: String(card('b', 'Bob', 'bob@example.com')) }]
]);
const text = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const wrap = (inner) => '<?xml version="1.0"?><multistatus xmlns="DAV:" xmlns:C="urn:ietf:params:xml:ns:carddav">' + inner + '</multistatus>';
const answer = (href, props) => '<response><href>' + href + '</href><propstat><prop>' + props + '</prop><status>HTTP/1.1 200 OK</status></propstat></response>';
let version = 2, fetched = [];

const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString(); });
    req.on('end', () => {
        const send = (status, out, headers) => { res.writeHead(status, headers || {}); res.end(out || ''); };
        const multi = (inner) => send(207, wrap(inner), { 'content-type': 'application/xml' });
        if (req.method === 'PROPFIND' && req.url === '/') {
            return multi(answer('/', '<C:addressbook-home-set><href>/cards/</href></C:addressbook-home-set>'));
        }
        if (req.method === 'PROPFIND' && req.url === '/cards/') {
            return multi(answer('/cards/', '<resourcetype><collection/></resourcetype>') +
                answer('/cards/own/', '<resourcetype><collection/><C:addressbook/></resourcetype><displayname>Mine</displayname>' +
                    '<current-user-privilege-set><privilege><read/></privilege></current-user-privilege-set>'));
        }
        if (req.method === 'PROPFIND' && req.url === '/cards/own/') {
            return multi(answer('/cards/own/', '<resourcetype><collection/></resourcetype>') +
                Array.from(objects).map(([u, o]) => answer(u, '<resourcetype/><getetag>' + o.etag + '</getetag>')).join(''));
        }
        if (req.method === 'REPORT' && /sync-collection/.test(body)) return send(403);
        if (req.method === 'REPORT') {
            let found = Array.from(objects);
            if (/multiget/.test(body)) {
                found = found.filter(([u]) => body.indexOf(u + '<') > 0);
                fetched = found.map(([u]) => u);
            } else {
                const match = /<a:text-match[^>]*>([^<]*)</.exec(body);
                if (match) found = found.filter(([, o]) => o.data.indexOf(match[1]) >= 0);
            }
            return multi(found.map(([u, o]) => answer(u, '<getetag>' + o.etag + '</getetag><C:address-data>' + text(o.data) + '</C:address-data>')).join(''));
        }
        const own = objects.get(req.url);
        if (req.method === 'PUT') {
            if (own ? req.headers['if-match'] !== own.etag : req.headers['if-none-match'] !== '*') return send(412);
            const etag = '"' + ++version + '"';
            objects.set(req.url, { etag: etag, data: body });
            return send(own ? 204 : 201, '', { etag: etag });
        }
        if (req.method === 'DELETE') {
            if (!own) return send(404);
            if (req.headers['if-match'] && req.headers['if-match'] !== own.etag) return send(412);
            objects.delete(req.url);
            return send(204);
        }
        return send(405);
    });
});

let finished = false;
const watchdog = setTimeout(() => server.close(), 30000);
(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const client = new calendar.CardDavClient({ url: base + '/' });
    const [book] = await client.addressBooks();
    assertEqual(book.name + ' ' + book.url + ' ' + book.readOnly, 'Mine ' + base + '/cards/own/ true', 'an address book');
    assertEqual((await client.cards(book)).map((c) => c.card.name).join(), 'Ann <A> & Co,Bob', 'its cards');
    const found = await client.cards(book, 'bob@');
    assertEqual(found.map((c) => c.card.uid).join(), 'b', 'those with a text');

    const first = await client.sync(book);
    assertEqual(first.reset + ' ' + first.changed.length, 'true 2', 'all there is, the first time');
    const put = await client.put(book, card('c', 'Cy', 'cy@example.com'));
    assertEqual(put.url, base + '/cards/own/c.vcf', 'where a new one goes');
    await client.put(book, card('b', 'Bob B.', 'bob@example.com'), found[0]);
    const late = await client.put(book, card('b', 'x', 'bob@example.com'), found[0]).then(() => null, (e) => e);
    assertEqual(late && late.code, 'ERR_DAV_CHANGED', 'another\'s change is not written over');
    await client.remove(base + '/cards/own/a.vcf');

    const second = await client.sync(book, first.state);
    assertEqual(second.changed.map((c) => c.card.name).sort().join(), 'Bob B.,Cy', 'what came and changed');
    assertEqual(second.removed.join(), base + '/cards/own/a.vcf', 'what went');
    assertEqual(fetched.sort().join(), '/cards/own/b.vcf,/cards/own/c.vcf', 'and nothing else was fetched');
    finished = true;
})().catch((e) => assert(false, 'failed: ' + (e && e.stack || e))).finally(() => {
    clearTimeout(watchdog);
    server.close();
});

globalThis.__test_onDone = function() { assert(finished, 'it came to its end'); };
