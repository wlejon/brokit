// calendar's CalDAV client against a small server of this file's own.

const calendar = require('calendar');
const http = require('http');

const event = calendar.event({ summary: 'Tea & cake', start: '2026-03-02T15:00', duration: 'PT1H', zone: 'UTC', uid: 'tea@example.com' });
const objects = new Map([['/cal/home/a.ics', { etag: '"1"', data: event.toString() }]]);
const text = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;');
const wrap = (inner) => '<?xml version="1.0"?><D:multistatus xmlns:D="DAV:" xmlns:C="urn:ietf:params:xml:ns:caldav">' + inner + '</D:multistatus>';
const answer = (href, props) => '<D:response><D:href>' + href + '</D:href><D:propstat><D:prop>' + props + '</D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>';
let deleted = [], version = 1;

const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c.toString(); });
    req.on('end', () => {
        const send = (status, out, headers) => { res.writeHead(status, headers || {}); res.end(out || ''); };
        const multi = (inner) => send(207, wrap(inner), { 'content-type': 'application/xml' });
        if (req.headers.authorization !== 'Basic ' + Buffer.from('ann:secret').toString('base64')) return send(401);
        if (req.url === '/.well-known/caldav') return send(301, '', { location: '/dav/' });
        if (req.method === 'PROPFIND' && req.url === '/') return send(404);
        if (req.method === 'PROPFIND' && req.url === '/dav/') return multi(answer('/dav/', '<D:current-user-principal><D:href>/me/</D:href></D:current-user-principal>'));
        if (req.method === 'PROPFIND' && req.url === '/me/') return multi(answer('/me/', '<C:calendar-home-set><D:href>/cal/</D:href></C:calendar-home-set>'));
        if (req.method === 'PROPFIND' && req.url === '/cal/') {
            return multi(answer('/cal/', '<D:resourcetype><D:collection/></D:resourcetype>') +
                answer('/cal/home/', '<D:resourcetype><D:collection/><C:calendar/></D:resourcetype><D:displayname>Home &amp; garden</D:displayname>'));
        }
        if (req.method === 'REPORT' && /sync-collection/.test(body)) {
            const fresh = /<d:sync-token><\/d:sync-token>/.test(body);
            return multi(Array.from(objects).filter(([, o]) => fresh || o.since === version).map(([u, o]) => answer(u, '<D:getetag>' + text(o.etag) + '</D:getetag>')).join('') +
                (fresh ? [] : deleted).map((u) => '<D:response><D:href>' + u + '</D:href><D:status>HTTP/1.1 404 Not Found</D:status></D:response>').join('') +
                '<D:sync-token>t' + version + '</D:sync-token>');
        }
        if (req.method === 'REPORT') {
            return multi(Array.from(objects).filter(([u]) => !/multiget/.test(body) || body.indexOf(u) > 0)
                .map(([u, o]) => answer(u, '<D:getetag>' + text(o.etag) + '</D:getetag><C:calendar-data>' + text(o.data) + '</C:calendar-data>')).join(''));
        }
        const own = objects.get(req.url);
        if (req.method === 'PUT') {
            if (own ? req.headers['if-match'] !== own.etag : req.headers['if-none-match'] !== '*') return send(412);
            version++;
            const etag = '"' + version + '0"';
            objects.set(req.url, { etag: etag, data: body, since: version });
            return send(201, '', { etag: etag });
        }
        if (req.method === 'DELETE') {
            if (!own || (req.headers['if-match'] && req.headers['if-match'] !== own.etag)) return send(own ? 412 : 404);
            objects.delete(req.url);
            deleted = [req.url];
            version++;
            return send(204);
        }
        return send(405);
    });
});

let finished = false;
const watchdog = setTimeout(() => server.close(), 20000);
(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const base = 'http://127.0.0.1:' + server.address().port;
    const client = new calendar.CalDavClient({ url: base + '/', auth: { user: 'ann', pass: 'secret' } });
    const calendars = await client.calendars();
    assertEqual(calendars.map((c) => c.name).join(), 'Home & garden', 'found through .well-known and a redirect');
    const home = calendars[0];
    const found = await client.events(home, '2026-03-01', '2026-04-01');
    assertEqual(found[0].events[0].summary, 'Tea & cake', 'an event');

    const first = await client.sync(home);
    assertEqual(first.reset + ' ' + first.changed.length, 'true 1', 'all there is, the first time');
    const made = await client.put(home, calendar.event({ summary: 'New', start: '2026-03-05', uid: 'new@example.com' }));
    assertEqual(made.url, base + '/cal/home/new%40example.com.ics', 'where a new one goes');
    const second = await client.sync(home, first.state);
    assertEqual(second.changed.map((c) => c.events[0].summary).join(), 'New', 'only what came since');

    const late = await client.put(home, event.with({ summary: 'x' }), { url: found[0].url, etag: '"0"' }).then(() => null, (e) => e);
    assertEqual(late && late.code, 'ERR_DAV_CHANGED', 'another\'s change is not written over');
    await client.remove(found[0]);
    const third = await client.sync(home, second.state);
    assertEqual(third.removed.join(), found[0].url, 'what went');

    const away = await client.events('http://localhost.example.com/cal/').then(() => null, (e) => e);
    assertEqual(away && away.code, 'ERR_HTTP_HOST', 'the password goes to no other host');
    finished = true;
})().catch((e) => assert(false, 'failed: ' + (e && e.stack || e))).finally(() => {
    clearTimeout(watchdog);
    server.close();
});

globalThis.__test_onDone = function() { assert(finished, 'it came to its end'); };
