// calendar: recurrence rules, most of them RFC 5545's own examples, and time
// zones on the days their clocks change.

const calendar = require('calendar');

function days(start, rule, count, zone) {
    const event = calendar.event({ start: start, duration: 'PT1H', zone: zone || 'America/New_York', rule: rule });
    const from = event.start.toUtc();
    return event.occurrences(from, from + 40 * 366 * 86400000).slice(0, count || 20);
}
const list = (start, rule, count) => days(start, rule, count).map((o) => o.start.toString().slice(0, 10)).join(' ');
const check = (start, rule, expected, count) => assertEqual(list(start, rule, count), expected, rule);

check('1997-09-02T09:00', 'FREQ=DAILY;COUNT=3', '1997-09-02 1997-09-03 1997-09-04');
check('1997-09-02T09:00', 'FREQ=WEEKLY;INTERVAL=2;COUNT=8;WKST=SU;BYDAY=TU,TH',
    '1997-09-02 1997-09-04 1997-09-16 1997-09-18 1997-09-30 1997-10-02 1997-10-14 1997-10-16');
check('1997-08-05T09:00', 'FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=MO', '1997-08-05 1997-08-10 1997-08-19 1997-08-24');
check('1997-08-05T09:00', 'FREQ=WEEKLY;INTERVAL=2;COUNT=4;BYDAY=TU,SU;WKST=SU', '1997-08-05 1997-08-17 1997-08-19 1997-08-31');
check('1997-09-05T09:00', 'FREQ=MONTHLY;COUNT=10;BYDAY=1FR',
    '1997-09-05 1997-10-03 1997-11-07 1997-12-05 1998-01-02 1998-02-06 1998-03-06 1998-04-03 1998-05-01 1998-06-05');
check('1997-09-22T09:00', 'FREQ=MONTHLY;COUNT=6;BYDAY=-2MO', '1997-09-22 1997-10-20 1997-11-17 1997-12-22 1998-01-19 1998-02-16');
check('1997-09-04T09:00', 'FREQ=MONTHLY;COUNT=3;BYDAY=TU,WE,TH;BYSETPOS=3', '1997-09-04 1997-10-07 1997-11-06');
check('1997-05-12T09:00', 'FREQ=YEARLY;BYWEEKNO=20;BYDAY=MO', '1997-05-12 1998-05-11 1999-05-17', 3);
check('1997-01-01T09:00', 'FREQ=YEARLY;INTERVAL=3;COUNT=10;BYYEARDAY=1,100,200',
    '1997-01-01 1997-04-10 1997-07-19 2000-01-01 2000-04-09 2000-07-18 2003-01-01 2003-04-10 2003-07-19 2006-01-01');
check('1997-05-19T09:00', 'FREQ=YEARLY;BYDAY=20MO', '1997-05-19 1998-05-18 1999-05-17', 3);
check('1996-11-05T09:00', 'FREQ=YEARLY;INTERVAL=4;BYMONTH=11;BYDAY=TU;BYMONTHDAY=2,3,4,5,6,7,8', '1996-11-05 2000-11-07 2004-11-02', 3);
check('1998-02-13T09:00', 'FREQ=MONTHLY;BYDAY=FR;BYMONTHDAY=13', '1998-02-13 1998-03-13 1998-11-13 1999-08-13', 4);
check('2026-01-31T09:00', 'FREQ=MONTHLY;COUNT=4', '2026-01-31 2026-03-31 2026-05-31 2026-07-31');
check('2026-01-31T09:00', 'FREQ=MONTHLY;COUNT=3;BYMONTHDAY=-1', '2026-01-31 2026-02-28 2026-03-31');
check('2024-02-29T09:00', 'FREQ=YEARLY;COUNT=3', '2024-02-29 2028-02-29 2032-02-29');
check('1997-12-24T09:00', 'FREQ=DAILY;UNTIL=19971226T140000Z', '1997-12-24 1997-12-25 1997-12-26');
assertEqual(days('1997-09-02T09:00', 'FREQ=MINUTELY;INTERVAL=90;COUNT=4').map((o) => o.start.toString().slice(11, 16)).join(' '), '09:00 10:30 12:00 13:30', 'every 90 minutes');

// The same whether one begins at the start or far on.
const long = calendar.event({ start: '2001-01-01T08:00', duration: 'PT30M', zone: 'Europe/Paris', rule: 'FREQ=WEEKLY;INTERVAL=3;BYDAY=MO,FR' });
const all = long.occurrences('2001-01-01', '2027-01-01', { zone: 'Europe/Paris' }).filter((o) => o.start.toString() > '2026').map((o) => o.start.toString()).join();
assertEqual(long.occurrences('2026-01-01', '2027-01-01', { zone: 'Europe/Paris' }).map((o) => o.start.toString()).join(), all, 'far on, the same instances');

// ---- Clocks

const utc = (list) => list.map((o) => new Date(o.start.toUtc()).toISOString().slice(0, 16)).join(' ');
assertEqual(utc(days('2026-03-02T09:00', 'FREQ=WEEKLY;COUNT=2')), '2026-03-02T14:00 2026-03-09T13:00', 'nine stays nine');
assertEqual(utc(days('2026-03-07T02:30', 'FREQ=DAILY;COUNT=3')), '2026-03-07T07:30 2026-03-08T07:30 2026-03-09T06:30', 'a time the clocks skip');
assertEqual(utc(days('2026-10-31T01:30', 'FREQ=DAILY;COUNT=3')), '2026-10-31T05:30 2026-11-01T05:30 2026-11-02T06:30', 'one they show twice is the first');
const hours = days('2026-11-01T00:30', 'FREQ=HOURLY;COUNT=4');
assertEqual(utc(hours), '2026-11-01T04:30 2026-11-01T05:30 2026-11-01T06:30 2026-11-01T07:30', 'every hour is an hour');
assertEqual(hours.map((o) => o.start.toString().slice(11, 16)).join(' '), '00:30 01:30 01:30 02:30', 'and the clocks show one twice');

// ---- Rules as text and as objects

assertEqual(calendar.formatRule({ freq: 'weekly', interval: 2, byDay: ['MO', 'we'], count: 5 }), 'FREQ=WEEKLY;INTERVAL=2;COUNT=5;BYDAY=MO,WE', 'written');
for (const bad of ['FREQ=OFTEN', 'FREQ=DAILY;INTERVAL=0', 'FREQ=DAILY;BYDAY=XX', 'FREQ=DAILY;BYMONTH=13']) {
    let code = '';
    try { calendar.parseRule(bad); } catch (e) { code = e.code; }
    assertEqual(code, 'ERR_CALENDAR_RULE', 'refused: ' + bad);
}
assertEqual(days('2026-01-01T09:00', 'FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30').length, 1, 'a day there never is comes to an end');
