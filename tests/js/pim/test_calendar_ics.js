// calendar: files read and written, instances changed and left out, free time,
// invitations by mail, and contacts.

const calendar = require('calendar');
const mail = require('mail');
const latin1 = (bytes) => Array.from(bytes, (b) => String.fromCharCode(b)).join('');
const file = (...lines) => ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//test//EN', ...lines, 'END:VCALENDAR', ''].join('\r\n');
const starts = (event, from, to, zone) => event.occurrences(from, to, { zone: zone || 'UTC' }).map((o) => o.start.toString()).join(' ');

// ---- A series with everything done to it

const parsed = calendar.parse(file('BEGIN:VEVENT', 'UID:s1@example.com', 'DTSTART;TZID=Europe/Berlin:20260302T100000', 'DTEND;TZID=Europe/Berlin:20260302T110000',
    'RRULE:FREQ=WEEKLY;COUNT=5', 'EXDATE;TZID=Europe/Berlin:20260309T100000', 'RDATE;TZID=Europe/Berlin:20260312T150000', 'SUMMARY:Long title that is folded in the mid',
    ' dle\\, with a comma\\nand a line', 'END:VEVENT',
    'BEGIN:VEVENT', 'UID:s1@example.com', 'RECURRENCE-ID:20260316T090000Z', 'DTSTART;TZID=Europe/Berlin:20260401T080000', 'DURATION:PT2H', 'SUMMARY:Moved', 'END:VEVENT'));
assertEqual(parsed.events.length, 1, 'one event with its change');
const series = parsed.events[0];
assertEqual(series.summary, 'Long title that is folded in the middle, with a comma\nand a line', 'unfolded and unescaped');
assertEqual(starts(series, '2026-03-01', '2026-05-01'), '2026-03-02T10:00:00 2026-03-12T15:00:00 2026-03-23T10:00:00 2026-03-30T10:00:00 2026-04-01T08:00:00',
    'one left out, one added, one moved');
assertEqual(series.occurrences('2026-04-01T00:00Z', '2026-04-02T00:00Z')[0].event.summary, 'Moved', 'a moved one is found where it went');
assertEqual(starts(series, '2026-03-16', '2026-03-17'), '', 'and not where it was');

const again = calendar.parse(series.toString()).events[0];
assertEqual(starts(again, '2026-03-01', '2026-05-01'), starts(series, '2026-03-01', '2026-05-01'), 'written and read again');
assert(series.toString().split('\r\n').every((l) => l.length <= 75), 'no line over 75');
assert(series.toString().indexOf('BEGIN:VTIMEZONE') > 0, 'with the zone it is in');

// A zone only the file knows.
const odd = calendar.parse(file('BEGIN:VTIMEZONE', 'TZID:Nowhere', 'BEGIN:STANDARD', 'DTSTART:19700101T000000', 'TZOFFSETFROM:+0530', 'TZOFFSETTO:+0530', 'END:STANDARD',
    'BEGIN:DAYLIGHT', 'DTSTART:20260601T000000', 'TZOFFSETFROM:+0530', 'TZOFFSETTO:+0630', 'END:DAYLIGHT', 'END:VTIMEZONE',
    'BEGIN:VEVENT', 'UID:o', 'DTSTART;TZID=Nowhere:20260531T120000', 'RRULE:FREQ=DAILY;COUNT=2', 'END:VEVENT')).events[0];
assertEqual(odd.occurrences('2026-05-01', '2026-07-01').map((o) => o.start.toDate().toISOString().slice(0, 16)).join(' '), '2026-05-31T06:30 2026-06-01T05:30', 'a zone out of the file');

// ---- Made and changed

const daily = calendar.event({ summary: 'Stand-up', start: '2026-03-02T09:00', duration: 'PT15M', zone: 'Europe/London', rule: { freq: 'daily', until: '2026-03-06' } });
assertEqual(daily.occurrences('2026-03-01', '2026-04-01').length, 5, 'until a day, that day too');
const third = daily.occurrences('2026-03-01', '2026-04-01')[2].instance;
assertEqual(starts(daily.withInstance(third, { start: '2026-03-04T11:00' }), '2026-03-04', '2026-03-05'), '2026-03-04T11:00:00', 'one changed');
assertEqual(daily.withoutInstance(third).occurrences('2026-03-01', '2026-04-01').length, 4, 'one left out');
assertEqual(daily.occurrences('2026-03-01', '2026-04-01').length, 5, 'the first as it was');
const day = calendar.event({ summary: 'Fair', start: '2026-03-02', end: '2026-03-04' });
assert(day.allDay && day.end.toString() === '2026-03-04', 'whole days');
assertEqual(day.occurrences('2026-03-03T12:00Z', '2026-03-03T13:00Z', { zone: 'UTC' }).length, 1, 'which last to the end of the last');

// ---- Free time

const busy = calendar.busy([daily, { start: new Date('2026-03-02T10:00Z'), end: new Date('2026-03-02T16:30Z') }], '2026-03-02T00:00Z', '2026-03-03T00:00Z');
assertEqual(busy.length, 2, 'two spans taken');
const free = calendar.free(busy, { from: '2026-03-02T00:00Z', to: '2026-03-03T00:00Z', duration: 30 * 60000, zone: 'Europe/London', hours: ['09:00', '17:00'], days: ['MO'] });
assertEqual(free.map((s) => s.start.toISOString().slice(11, 16) + '-' + s.end.toISOString().slice(11, 16)).join(), '09:15-10:00,16:30-17:00', 'what is left of the day');

// ---- Invitations: nothing here is sent

const meeting = calendar.event({ summary: 'Planning', start: '2026-03-02T09:00', end: '2026-03-02T10:00', zone: 'UTC', uid: 'm1@example.com',
    organizer: 'Ann <ann@example.com>', attendees: ['bob@example.com', 'cyd@example.com'] });
const invitation = mail.parse(mail.build(calendar.invite(meeting)).bytes);
assertEqual(invitation.to.map((a) => a.address).join(), 'bob@example.com,cyd@example.com', 'to those invited');
const got = calendar.fromMail(invitation);
assertEqual(got.method + ' ' + got.events[0].summary, 'REQUEST Planning', 'read out of the mail');
const answer = mail.parse(mail.build(calendar.reply(got.events[0], { as: 'bob@example.com', status: 'accepted' })).bytes);
assertEqual(answer.to[0].address, 'ann@example.com', 'the answer goes to the organizer');
const after = calendar.applyReply(meeting, calendar.fromMail(answer));
assertEqual(after.attendees.map((a) => a.status).join(), 'accepted,needs-action', 'one has accepted');
const forged = calendar.fromMail(answer);
forged.from = 'cyd@example.com';
assertEqual(calendar.applyReply(meeting, forged), null, 'nobody answers for another');
assertEqual(calendar.fromMail(mail.parse(mail.build(calendar.cancel(meeting)).bytes)).events[0].status, 'cancelled', 'cancelled');

// ---- Contacts

const card = calendar.card({ name: 'Zoë Müller', emails: [{ address: 'zoe@example.com', kinds: ['work'], preferred: true }], phones: ['+1 555 0100'], note: 'a; b, c\nd',
    addresses: [{ street: '1 Main St', city: 'Köln', kinds: ['home'] }], photo: { type: 'image/png', bytes: Uint8Array.of(0, 255, 7) } });
const read = calendar.parseCards(calendar.buildCards([card]))[0];
assertEqual([read.name, read.parts.family, read.emails[0].address, read.emails[0].kinds.join(), read.note, read.addresses[0].city].join('|'),
    'Zoë Müller|Müller|zoe@example.com|work|a; b, c\nd|Köln', 'a contact written and read');
assertEqual(latin1(read.photo.bytes), '\0\xff\x07', 'its picture');
const old = calendar.parseCards('BEGIN:VCARD\r\nVERSION:2.1\r\nN;CHARSET=ISO-8859-1;ENCODING=QUOTED-PRINTABLE:M=FCller;Zo=EB\r\nTEL;CELL;PREF:123\r\nEND:VCARD\r\n')[0];
assertEqual(old.parts.family + ' ' + old.parts.given + ' ' + old.phones[0].kinds.join() + ' ' + old.phones[0].preferred, 'Müller Zoë cell true', 'an old one');
