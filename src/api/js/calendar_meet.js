// Who is free when, invitations (RFC 5546, 6047), and the `calendar` module.
// An invitation or an answer is given as options for mail.build: none is sent.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const node = globalThis.__brokit_node;
    const DAY = 86400000;

    // ── Free and busy ────────────────────────────────────────────────────────

    // Spans joined where they touch: [{ start, end }] in milliseconds, in order.
    function merge(spans) {
        const out = [];
        for (const s of spans.slice().sort(function(a, b) { return a.start - b.start; })) {
            const last = out[out.length - 1];
            if (last && s.start <= last.end) last.end = Math.max(last.end, s.end);
            else if (s.end > s.start) out.push({ start: s.start, end: s.end });
        }
        return out;
    }

    const dates = function(spans) { return spans.map(function(s) { return { start: new Date(s.start), end: new Date(s.end) }; }); };

    // The VFREEBUSY periods of a parsed file, but those that say FREE.
    kit.freeBusyOf = function(calendar) {
        const out = [];
        for (const c of calendar.component.children('VFREEBUSY')) {
            for (const p of c.all('FREEBUSY')) {
                if (p.param('FBTYPE').toUpperCase() === 'FREE') continue;
                for (const t of kit.parseTimes(p, kit.zonesOf(calendar.component))) {
                    const start = t.toUtc('UTC'), d = t.duration;
                    out.push({ start: start, end: t.end ? t.end.toUtc('UTC') : start + (d ? d.days * DAY + d.ms : 0) });
                }
            }
        }
        return dates(merge(out));
    };

    // The time taken between two moments, joined: [{ start, end }] as Dates.
    // `events`: events, and spans as this answers them. Not counted is what is
    // transparent or cancelled, and with `attendee` what that address declined.
    function busy(events, from, to, options) {
        const o = options || {}, low = kit.moment(from, o.zone), high = kit.moment(to, o.zone), spans = [];
        const who = o.attendee ? String(o.attendee).toLowerCase() : '';
        for (const e of events) {
            if (!(e instanceof kit.Event)) {
                spans.push({ start: Math.max(low, +e.start), end: Math.min(high, +e.end) });
                continue;
            }
            for (const x of e.occurrences(low, high, { zone: o.zone })) {
                if (x.event.transparent) continue;
                if (who && x.event.attendees.some(function(a) { return a.address.toLowerCase() === who && a.status === 'declined'; })) continue;
                spans.push({ start: Math.max(low, x.start.toUtc(o.zone)), end: Math.min(high, x.end.toUtc(o.zone)) });
            }
        }
        return dates(merge(spans.filter(function(s) { return s.end > s.start; })));
    }

    const clock = function(text) {
        const m = /^(\d{1,2}):(\d{2})$/.exec(text);
        if (!m || +m[1] * 60 + +m[2] > 1440) throw kit.error(TypeError, 'ERR_CALENDAR_TIME', 'not an hour of the day: ' + text);
        return (+m[1] * 60 + +m[2]) * 60000;
    };
    const WEEK = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

    // The spans nobody is busy in, `duration` ms long at least. options: from,
    // to, duration, zone; hours (['09:00', '17:00']) and days (['MO', ...]) that
    // may be used, on the clocks of `zone`; between, ms to leave on both sides
    // of what is taken.
    function free(taken, options) {
        const o = options || {}, zone = kit.zone(o.zone), low = kit.moment(o.from, zone), high = kit.moment(o.to, zone);
        const least = o.duration || 1, around = o.between || 0;
        const days = o.days && o.days.map(function(d) { return String(d).slice(0, 2).toUpperCase(); });
        let open = [{ start: low, end: high }];
        if (o.hours || days) {
            open = [];
            const begin = o.hours ? clock(o.hours[0]) : 0, end = o.hours ? clock(o.hours[1]) : DAY;
            for (let day = Math.floor(zone.toWall(low) / DAY) - 1; day * DAY <= zone.toWall(high); day++) {
                if (days && days.indexOf(WEEK[((day + 4) % 7 + 7) % 7]) < 0) continue;
                // (Hours that end before they begin go past midnight.)
                const a = zone.toUtc(day * DAY + begin), b = zone.toUtc(day * DAY + end + (end <= begin ? DAY : 0));
                if (b > low && a < high) open.push({ start: Math.max(a, low), end: Math.min(b, high) });
            }
            open = merge(open);
        }
        const blocks = merge(taken.map(function(s) { return { start: +s.start - around, end: +s.end + around }; })), out = [];
        for (const span of open) {
            let at = span.start;
            for (const b of blocks) {
                if (b.end <= at) continue;
                if (b.start >= span.end) break;
                if (b.start - at >= least) out.push({ start: at, end: b.start });
                at = Math.max(at, b.end);
            }
            if (span.end - at >= least) out.push({ start: at, end: span.end });
        }
        return dates(out);
    }

    // ── Invitations ──────────────────────────────────────────────────────────

    const ZONED = { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit', hour12: false };

    // When it is, in words, on the event's own clocks.
    function when(event) {
        const start = event.start, end = event.end;
        const show = function(t) {
            const form = t.allDay ? { weekday: 'short', year: 'numeric', month: 'short', day: 'numeric' } : ZONED;
            return new globalThis.Intl.DateTimeFormat('en-GB', Object.assign({ timeZone: 'UTC' }, form)).format(new Date(t.wall));
        };
        const last = start.allDay ? end.plusDays(-1) : end;
        return show(start) + (last.wall > start.wall ? ' - ' + show(last) : '') + (start.zone ? ' (' + start.zone + ')' : '');
    }

    function letter(event, extra) {
        const lines = [event.summary, 'When: ' + when(event)];
        if (event.location) lines.push('Where: ' + event.location);
        if (event.description) lines.push('', event.description);
        return (extra ? extra + '\n\n' : '') + lines.join('\n') + '\n';
    }

    function guests(event) {
        const host = event.organizer;
        if (!host) throw kit.error(TypeError, 'ERR_CALENDAR_INVITE', 'the event has no organizer');
        const to = event.attendees.filter(function(a) { return a.address.toLowerCase() !== host.address.toLowerCase(); });
        if (!to.length) throw kit.error(TypeError, 'ERR_CALENDAR_INVITE', 'the event has no attendees');
        return { from: { name: host.name, address: host.address }, to: to.map(function(a) { return { name: a.name, address: a.address }; }) };
    }

    // The options of a mail that invites the attendees, or tells them of a change.
    function invite(event, options) {
        const o = options || {}, who = guests(event);
        return {
            from: who.from, to: o.to || who.to, subject: (event.sequence ? 'Updated invitation: ' : 'Invitation: ') + event.summary,
            text: letter(event, o.text), calendar: { method: 'REQUEST', content: kit.buildCalendar([event], { method: 'REQUEST' }) }
        };
    }

    // Of one that says it does not take place; of one instance with `instance`.
    function cancel(event, options) {
        const o = options || {}, who = guests(event);
        let off;
        if (o.instance) {
            const changed = event.withInstance(o.instance, { status: 'cancelled', zone: undefined }).changes;
            off = changed[changed.length - 1];
        } else off = new kit.Event(event.with({ status: 'cancelled' }).component, [], event.calendar);
        return {
            from: who.from, to: o.to || who.to, subject: 'Cancelled: ' + event.summary, text: letter(off, o.text || 'This event does not take place.'),
            calendar: { method: 'CANCEL', content: kit.buildCalendar([off], { method: 'CANCEL' }) }
        };
    }

    const ANSWERS = { accepted: 'Accepted', declined: 'Declined', tentative: 'Tentative' };

    // Of an answer to an invitation. options: as (the address invited), status
    // ('accepted', 'declined', 'tentative'), comment, instance.
    function reply(event, options) {
        const o = options || {}, host = event.organizer;
        const me = kit.mailboxes(kit.addressList(o.as))[0], word = ANSWERS[o.status];
        if (!host) throw kit.error(TypeError, 'ERR_CALENDAR_INVITE', 'the event has no organizer');
        if (!me) throw kit.error(TypeError, 'ERR_CALENDAR_INVITE', 'reply: `as` is missing: who answers');
        if (!word) throw kit.error(TypeError, 'ERR_CALENDAR_INVITE', 'reply: `status` is \'accepted\', \'declined\' or \'tentative\'');
        const mine = event.attendees.find(function(a) { return a.address.toLowerCase() === me.address.toLowerCase(); });
        const c = new kit.Component('VEVENT');
        for (const p of event.component.properties) {
            if (['UID', 'SEQUENCE', 'DTSTART', 'DTEND', 'DURATION', 'SUMMARY', 'LOCATION', 'ORGANIZER', 'RECURRENCE-ID'].indexOf(p.name) >= 0) c.properties.push(p);
        }
        c.add('DTSTAMP', kit.calendarTime(new Date(), 'UTC').toValue());
        c.properties.push(kit.personProperty('ATTENDEE', { name: me.name || (mine ? mine.name : ''), address: me.address, status: o.status, rsvp: false }));
        if (o.instance) c.properties.push(kit.timeProperty('RECURRENCE-ID', o.instance));
        if (o.comment) c.add('COMMENT', kit.escapeText(o.comment));
        const answer = new kit.Event(c, [], event.calendar);
        return {
            from: me, to: [{ name: host.name, address: host.address }], subject: word + ': ' + event.summary, text: letter(answer, o.comment || word + '.'),
            calendar: { method: 'REPLY', content: kit.buildCalendar([answer], { method: 'REPLY' }) }
        };
    }

    // The invitation, change, cancellation or answer a parsed mail carries: as
    // parse() gives it, with `method` and `from`, the address the mail names as
    // its sender. Null in a mail that has none.
    function fromMail(message) {
        for (const part of message.calendars) {
            let found;
            try {
                found = kit.parseCalendar(part.content);
            } catch (e) {
                continue;
            }
            found.method = found.method || (part.params.method || '').toUpperCase();
            found.from = message.from ? message.from.address : '';
            return found;
        }
        return null;
    }

    // The event as an answer changes it: the status of whoever answered. An
    // answer in another's name, to another event, or to an older version of it
    // changes nothing, and null is answered.
    function applyReply(event, answer) {
        if (answer.method !== 'REPLY') return null;
        const about = answer.events.find(function(e) { return e.uid === event.uid; });
        const who = about && about.attendees[0];
        if (!who || about.sequence < event.sequence) return null;
        const address = who.address.toLowerCase();
        if (answer.from !== undefined && answer.from.toLowerCase() !== address) return null;
        const instance = about.instance;
        const mark = function(e) {
            const c = e.component.clone();
            const p = c.all('ATTENDEE').find(function(a) { return a.value.replace(/^mailto:/i, '').toLowerCase() === address; });
            if (!p) return null;
            p.params.PARTSTAT = [who.status.toUpperCase()];
            delete p.params.RSVP;
            return c;
        };
        if (!instance) {
            const c = mark(event);
            return c && new kit.Event(c, event.changes, event.calendar);
        }
        const at = instance.toUtc(), same = function(c) { return c.instance && c.instance.toUtc() === at; };
        const base = event.changes.find(same) ? event : event.withInstance(instance, {});
        const c = mark(base.changes.find(same));
        // (An answer is no new version of the event.)
        return c && new kit.Event(base.component, base.changes.map(function(x) {
            return same(x) ? new kit.Event(c.set('SEQUENCE', event.sequence), [], event.calendar) : x;
        }), event.calendar);
    }

    // ── The module ───────────────────────────────────────────────────────────

    const calendar = {
        parse: kit.parseCalendar, build: kit.buildCalendar, event: kit.makeEvent, time: kit.calendarTime, parseRule: kit.parseRule, formatRule: kit.formatRule,
        busy: busy, free: free, freeBusyOf: kit.freeBusyOf, invite: invite, cancel: cancel, reply: reply, fromMail: fromMail, applyReply: applyReply,
        parseComponents: kit.parseComponents, formatComponent: kit.formatComponent,
        Event: kit.Event, CalendarTime: kit.CalendarTime, Component: kit.Component, Property: kit.Property
    };
    node.defer(calendar, 'parseCards buildCards card Card', 'calendar_vcard');
    node.defer(calendar, 'CalDavClient CardDavClient', 'calendar_vcard mail_http calendar_dav');
    kit.calendar = calendar;
    globalThis.__brokit_modules.calendar = calendar;
})();
