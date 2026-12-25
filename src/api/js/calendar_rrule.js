// Recurrence rules (RFC 5545, 3.3.10).
//
// Rules by the day or longer count on the clocks of the event's zone, so that
// nine o'clock stays nine o'clock; rules by the hour or shorter count time as
// it passes, so that every hour is an hour, on the days the clocks change too.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const DAY = 86400000;
    const WEEK = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
    const FREQUENCIES = ['SECONDLY', 'MINUTELY', 'HOURLY', 'DAILY', 'WEEKLY', 'MONTHLY', 'YEARLY'];
    // name in the object: [name in the text, least, most, whether from the end too]
    const LISTS = {
        bySecond: ['BYSECOND', 0, 60], byMinute: ['BYMINUTE', 0, 59], byHour: ['BYHOUR', 0, 23], byMonthDay: ['BYMONTHDAY', 1, 31, true],
        byYearDay: ['BYYEARDAY', 1, 366, true], byWeekNo: ['BYWEEKNO', 1, 53, true], byMonth: ['BYMONTH', 1, 12], bySetPos: ['BYSETPOS', 1, 366, true]
    };

    const bad = function(what) { return kit.error(RangeError, 'ERR_CALENDAR_RULE', 'a recurrence rule: ' + what); };

    // What is said about a rule, checked: { freq, interval, count, until,
    // byDay: ['MO', '-1FR'], byMonth: [3], ..., weekStart }.
    kit.checkRule = function(given) {
        const freq = String(given.freq || '').toUpperCase();
        if (FREQUENCIES.indexOf(freq) < 0) throw bad('no such FREQ: ' + given.freq);
        const out = { freq: freq, interval: given.interval === undefined ? 1 : +given.interval };
        if (!(out.interval >= 1) || Math.floor(out.interval) !== out.interval) throw bad('INTERVAL is ' + given.interval);
        if (given.count !== undefined) {
            out.count = +given.count;
            if (!(out.count >= 1) || Math.floor(out.count) !== out.count) throw bad('COUNT is ' + given.count);
        }
        if (given.until !== undefined) {
            const moment = given.until instanceof Date || /(Z|[+-]\d{2}:\d{2})$/i.test(String(given.until));
            out.until = kit.calendarTime(given.until, moment ? 'UTC' : '');
        }
        if (given.byDay !== undefined) {
            out.byDay = [].concat(given.byDay).map(function(d) {
                const m = /^([+-]?\d{1,2})?(SU|MO|TU|WE|TH|FR|SA)$/i.exec(String(d).trim());
                if (!m || +m[1] === 0 || Math.abs(+(m[1] || 1)) > 53) throw bad('BYDAY has ' + d);
                return (m[1] ? String(+m[1]) : '') + m[2].toUpperCase();
            });
        }
        for (const key of Object.keys(LISTS)) {
            if (given[key] === undefined) continue;
            const [name, least, most, both] = LISTS[key];
            out[key] = [].concat(given[key]).map(function(v) {
                const n = +v, size = both ? Math.abs(n) : n;
                if (String(v).trim() === '' || Math.floor(n) !== n || size < least || size > most) throw bad(name + ' has ' + v);
                return n;
            });
        }
        const start = String(given.weekStart || 'MO').toUpperCase();
        if (WEEK.indexOf(start) < 0) throw bad('WKST is ' + given.weekStart);
        out.weekStart = start;
        return out;
    };

    kit.parseRule = function(text) {
        const given = {};
        for (const piece of String(text).trim().replace(/^RRULE:/i, '').split(';')) {
            if (!piece.trim()) continue;
            const at = piece.indexOf('='), name = piece.slice(0, at).trim().toUpperCase(), value = piece.slice(at + 1).trim();
            const key = Object.keys(LISTS).find(function(k) { return LISTS[k][0] === name; });
            if (key) given[key] = value.split(',');
            else if (name === 'FREQ') given.freq = value;
            else if (name === 'INTERVAL') given.interval = value;
            else if (name === 'COUNT') given.count = value;
            else if (name === 'BYDAY') given.byDay = value.split(',');
            else if (name === 'WKST') given.weekStart = value;
            else if (name === 'UNTIL') given.until = value;
            else if (name === 'RSCALE' && !/^gregorian$/i.test(value)) throw bad('the calendar ' + value + ' is not supported');
        }
        return kit.checkRule(given);
    };

    kit.formatRule = function(given) {
        const r = kit.checkRule(given);
        let out = 'FREQ=' + r.freq + (r.interval > 1 ? ';INTERVAL=' + r.interval : '');
        if (r.count !== undefined) out += ';COUNT=' + r.count;
        if (r.until !== undefined) out += ';UNTIL=' + (r.until.allDay || r.until.floating ? r.until : r.until.in('UTC')).toValue();
        for (const key of ['byMonth', 'byWeekNo', 'byYearDay', 'byMonthDay']) if (r[key]) out += ';' + LISTS[key][0] + '=' + r[key].join(',');
        if (r.byDay) out += ';BYDAY=' + r.byDay.join(',');
        for (const key of ['byHour', 'byMinute', 'bySecond', 'bySetPos']) if (r[key]) out += ';' + LISTS[key][0] + '=' + r[key].join(',');
        return out + (r.weekStart === 'MO' ? '' : ';WKST=' + r.weekStart);
    };

    // ── Days ─────────────────────────────────────────────────────────────────

    const mod = function(a, b) { return (a % b + b) % b; };
    const dayOf = function(year, month, date) { return Math.floor(Date.UTC(year, month, date) / DAY); };    // days since 1970
    const weekday = function(day) { return mod(day + 4, 7); };

    // Every day of a month, or of a year's months: { day, date, month, ... }.
    function daysOf(year, month, out) {
        const first = dayOf(year, month, 1), size = dayOf(year, month + 1, 1) - first;
        for (let i = 0; i < size; i++) out.push({ day: first + i, date: i + 1, month: month, year: year, size: size });
        return out;
    }

    // The day week 1 of a year begins on: the first with four days in the year.
    function firstWeek(year, start) {
        const first = dayOf(year, 0, 1), into = mod(weekday(first) - start, 7);
        return into <= 3 ? first - into : first + 7 - into;
    }

    function inWeeks(d, list, start) {
        let from = firstWeek(d.year + 1, start), next = 0;
        if (d.day >= from) next = firstWeek(d.year + 2, start);
        else {
            next = from;
            from = firstWeek(d.year, start);
            if (d.day < from) {
                next = from;
                from = firstWeek(d.year - 1, start);
            }
        }
        const week = Math.floor((d.day - from) / 7) + 1, weeks = (next - from) / 7;
        return list.indexOf(week) >= 0 || list.indexOf(week - weeks - 1) >= 0;
    }

    // A rule made ready: whether a day is one of its days.
    function dayTest(rule, start) {
        const byDay = rule.byDay && rule.byDay.map(function(text) {
            return { nth: parseInt(text, 10) || 0, day: WEEK.indexOf(text.slice(-2)) };
        });
        const weekStart = WEEK.indexOf(rule.weekStart), yearly = rule.freq === 'YEARLY';
        const counted = yearly && !rule.byWeekNo || rule.freq === 'MONTHLY';
        // What the rule leaves open is as in the start.
        const open = !rule.byDay && !rule.byMonthDay && !rule.byYearDay;
        const months = rule.byMonth || (yearly && open && !rule.byWeekNo ? [start.getUTCMonth() + 1] : null);
        const dates = rule.byMonthDay || (open && !rule.byWeekNo && (yearly || rule.freq === 'MONTHLY') ? [start.getUTCDate()] : null);
        const days = byDay || (open && (rule.byWeekNo && yearly || rule.freq === 'WEEKLY') ? [{ nth: 0, day: start.getUTCDay() }] : null);
        return function(d) {
            if (months && months.indexOf(d.month + 1) < 0) return false;
            if (dates && dates.indexOf(d.date) < 0 && dates.indexOf(d.date - d.size - 1) < 0) return false;
            if (yearly && rule.byWeekNo && !inWeeks(d, rule.byWeekNo, weekStart)) return false;
            const whole = rule.byYearDay || (yearly && byDay && !rule.byMonth) ? dayOf(d.year, 0, 1) : 0;
            const size = whole ? dayOf(d.year + 1, 0, 1) - whole : 0;
            if (rule.byYearDay) {
                const n = d.day - whole + 1;
                if (rule.byYearDay.indexOf(n) < 0 && rule.byYearDay.indexOf(n - size - 1) < 0) return false;
            }
            if (!days) return true;
            const own = weekday(d.day);
            return days.some(function(b) {
                if (b.day !== own) return false;
                if (!b.nth || !counted) return true;
                // Counted in the month, or in the year where no month is said.
                const at = yearly && !rule.byMonth ? d.day - whole : d.date - 1;
                const all = yearly && !rule.byMonth ? size : d.size;
                return b.nth > 0 ? Math.floor(at / 7) + 1 === b.nth : Math.floor((all - 1 - at) / 7) + 1 === -b.nth;
            });
        };
    }

    const facts = function(day) {
        const t = new Date(day * DAY), year = t.getUTCFullYear(), month = t.getUTCMonth();
        return { day: day, date: t.getUTCDate(), month: month, year: year, size: new Date(Date.UTC(year, month + 1, 0)).getUTCDate() };
    };

    const sorted = function(list) { return Array.from(new Set(list)).sort(function(a, b) { return a - b; }); };

    function positions(times, list) {
        if (!list) return times;
        return sorted(list.map(function(n) { return n > 0 ? n - 1 : times.length + n; }).filter(function(i) { return i >= 0 && i < times.length; }))
            .map(function(i) { return times[i]; });
    }

    // Each period of a rule by the day or longer: its times on the wall.
    function* longPeriods(rule, start, from) {
        const test = dayTest(rule, new Date(start));
        const day0 = Math.floor(start / DAY), t = new Date(start);
        const hours = rule.byHour || [t.getUTCHours()], minutes = rule.byMinute || [t.getUTCMinutes()], seconds = rule.bySecond || [t.getUTCSeconds()];
        let clock = [];
        for (const h of hours) for (const m of minutes) for (const s of seconds) clock.push((h * 3600 + m * 60 + Math.min(s, 59)) * 1000);
        clock = sorted(clock);
        const n = rule.interval, near = from === undefined ? day0 : Math.max(day0, Math.floor(from / DAY) - 1);
        const year0 = t.getUTCFullYear(), month0 = year0 * 12 + t.getUTCMonth();
        const week0 = day0 - mod(weekday(day0) - WEEK.indexOf(rule.weekStart), 7);
        const goal = new Date(near * DAY);
        const size = { DAILY: 1, WEEKLY: 7 }[rule.freq];
        let k = size ? Math.floor((near - (rule.freq === 'WEEKLY' ? week0 : day0)) / (size * n)) :
            Math.floor((rule.freq === 'MONTHLY' ? goal.getUTCFullYear() * 12 + goal.getUTCMonth() - month0 : goal.getUTCFullYear() - year0) / n);
        for (k = Math.max(0, k); ; k++) {
            let days = [], at;
            if (rule.freq === 'DAILY') {
                at = day0 + k * n;
                days.push(facts(at));
            } else if (rule.freq === 'WEEKLY') {
                at = week0 + k * n * 7;
                for (let i = 0; i < 7; i++) days.push(facts(at + i));
            } else if (rule.freq === 'MONTHLY') {
                const month = month0 + k * n;
                daysOf(Math.floor(month / 12), month % 12, days);
                at = days[0].day;
            } else {
                for (let m = 0; m < 12; m++) if (!rule.byMonth || rule.byMonth.indexOf(m + 1) >= 0) daysOf(year0 + k * n, m, days);
                at = dayOf(year0 + k * n, 0, 1);
            }
            const times = [];
            for (const d of days) if (test(d)) for (const c of clock) times.push(d.day * DAY + c);
            yield { at: at * DAY, times: positions(times, rule.bySetPos) };
        }
    }

    // Each period of a rule by the hour or shorter: its moments in UTC.
    function* shortPeriods(rule, startUtc, zone, fromUtc) {
        const unit = { HOURLY: 3600000, MINUTELY: 60000, SECONDLY: 1000 }[rule.freq], step = unit * rule.interval;
        const test = dayTest(rule, new Date(zone.toWall(startUtc)));
        const own = new Date(startUtc);
        const minutes = rule.freq === 'HOURLY' ? sorted(rule.byMinute || [new Date(zone.toWall(startUtc)).getUTCMinutes()]) : null;
        const seconds = rule.freq === 'SECONDLY' ? null : sorted(rule.bySecond || [own.getUTCSeconds()]);
        let k = fromUtc === undefined ? 0 : Math.max(0, Math.floor((fromUtc - startUtc) / step) - 1);
        let day = NaN, fits = false;
        // The period after `utc`, which nothing before that can be of.
        const jump = function(utc) { k = Math.max(k + 1, Math.ceil((utc - startUtc) / step)); };
        for (;;) {
            const utc = startUtc + k * step, wall = zone.toWall(utc), today = Math.floor(wall / DAY);
            if (today !== day) {
                day = today;
                fits = test(facts(day));
            }
            const into = mod(wall, DAY), hour = Math.floor(into / 3600000), minute = Math.floor(into / 60000) % 60;
            let left = 0;       // to where the next day, hour or minute begins
            if (!fits) left = Math.max(1, zone.toUtc((today + 1) * DAY) - utc);
            else if (rule.byHour && rule.byHour.indexOf(hour) < 0) left = 3600000 - into % 3600000;
            else if (rule.freq !== 'HOURLY' && rule.byMinute && rule.byMinute.indexOf(minute) < 0) left = 60000 - into % 60000;
            if (left) {
                jump(utc + left);
                yield { at: wall, times: [] };
                continue;
            }
            const base = utc - mod(wall, unit), times = [];
            if (rule.freq === 'SECONDLY') {
                if (!rule.bySecond || rule.bySecond.indexOf(new Date(wall).getUTCSeconds()) >= 0) times.push(utc);
            } else if (rule.freq === 'MINUTELY') for (const s of seconds) times.push(base + Math.min(s, 59) * 1000);
            else for (const m of minutes) for (const s of seconds) times.push(base + (m * 60 + Math.min(s, 59)) * 1000);
            yield { at: wall, times: positions(times, rule.bySetPos) };
            k++;
        }
    }

    // The times of a rule in order, each { wall, utc }, without an end unless
    // the rule has one. The start is the first, and counted, whatever the rule
    // says. From `from` (UTC), a rule without COUNT begins near it.
    kit.ruleTimes = function*(given, start, zone, allDay, from) {
        const rule = allDay ? Object.assign({}, given, { byHour: undefined, byMinute: undefined, bySecond: undefined }) : given;
        const short = FREQUENCIES.indexOf(rule.freq) < 3, first = zone.toUtc(start), until = rule.until;
        const within = function(wall, utc) {
            if (!until) return true;
            if (until.allDay) return Math.floor(wall / DAY) * DAY <= until.wall;
            return until.floating || allDay ? wall <= until.wall : utc <= until.toUtc();
        };
        if (!within(start, first)) return;
        yield { wall: start, utc: first };
        let left = rule.count === undefined ? Infinity : rule.count - 1, last = first;
        const near = rule.count === undefined ? from : undefined;
        const wallFrom = near === undefined ? undefined : zone.toWall(near) - DAY;
        const periods = short ? shortPeriods(rule, first, zone, near === undefined ? undefined : near - DAY) : longPeriods(rule, start, wallFrom);
        let empty = null;
        for (const period of periods) {
            // (A rule may name a day there never is.)
            if (empty === null || period.times.length) empty = period.at;
            if (period.at - empty > 800 * 366 * DAY || period.at > 250000000000000) return;
            if (period.at > start && !period.times.length && !within(period.at, zone.toUtc(period.at))) return;
            for (const t of period.times) {
                const utc = short ? t : zone.toUtc(t), wall = short ? zone.toWall(t) : t;
                if (utc <= last || (!short && wall <= start)) continue;
                if (left <= 0 || !within(wall, utc)) return;
                left--;
                last = utc;
                yield { wall: wall, utc: utc };
            }
        }
    };
})();
