// Events: read, made, changed, and laid out in time with all that recurs,
// is left out, added or moved (RFC 5545).

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const DAY = 86400000;
    const MOST = 100000;        // occurrences in one answer

    // A moment given to a search: a Date, milliseconds, or what calendarTime takes.
    kit.moment = function(value, zone) {
        const t = typeof value === 'number' ? value : value instanceof Date ? +value : kit.calendarTime(value, zone).toUtc(zone);
        if (isNaN(t)) throw kit.error(TypeError, 'ERR_CALENDAR_TIME', 'not a time');
        return t;
    };

    function person(p) {
        const out = { name: p.param('CN'), address: p.value.trim().replace(/^mailto:/i, '') };
        if (p.name === 'ATTENDEE') {
            out.status = (p.param('PARTSTAT') || 'NEEDS-ACTION').toLowerCase();
            out.role = (p.param('ROLE') || 'REQ-PARTICIPANT').toLowerCase();
            out.kind = (p.param('CUTYPE') || 'INDIVIDUAL').toLowerCase();
            out.rsvp = p.param('RSVP').toUpperCase() === 'TRUE';
        }
        return out;
    }

    // How long an event of these properties is: { days, ms }.
    function lengthOf(c, start, zones) {
        const end = kit.parseTime(c.get('DTEND'), zones), duration = c.get('DURATION');
        if (end && start) {
            if (start.allDay) return { days: Math.max(1, Math.round((end.wall - start.wall) / DAY)), ms: 0 };
            return { days: 0, ms: Math.max(0, start.floating || end.floating ? end.wall - start.wall : end.toUtc() - start.toUtc()) };
        }
        return duration && kit.parseDuration(duration.value) || { days: start && start.allDay ? 1 : 0, ms: 0 };
    }

    function endOf(start, length) {
        if (start.floating) return new kit.CalendarTime(start.wall + length.days * DAY + length.ms, start._zone, start.allDay);
        const from = length.days ? start._zone.toUtc(start.wall + length.days * DAY) : start.toUtc();
        const utc = from + length.ms;
        return new kit.CalendarTime(start._zone.toWall(utc), start._zone, false, utc);
    }

    // An event and the changed instances of it, by one UID. `component` is the
    // VEVENT as it was read, for whatever has no name here.
    class Event {
        constructor(component, changes, calendar) {
            this.component = component;
            this.calendar = calendar || null;
            this._zones = kit.zonesOf(this.calendar);
            this.changes = (changes || []).map(function(c) { return c instanceof Event ? c : new Event(c, [], calendar); });
        }
        get uid() { return this.component.text('UID'); }
        get summary() { return this.component.text('SUMMARY'); }
        get description() { return this.component.text('DESCRIPTION'); }
        get location() { return this.component.text('LOCATION'); }
        get url() { return (this.component.get('URL') || { value: '' }).value; }
        get status() { return this.component.text('STATUS').toLowerCase() || 'confirmed'; }
        get sequence() { return +this.component.text('SEQUENCE') || 0; }
        get categories() { return [].concat.apply([], this.component.all('CATEGORIES').map(function(p) { return kit.splitText(p.value, ','); })); }
        // Whether it takes up no time for whoever is asked about being free.
        get transparent() { return this.component.text('TRANSP').toUpperCase() === 'TRANSPARENT'; }
        get start() { return kit.parseTime(this.component.get('DTSTART'), this._zones); }
        // Where it ends; of whole days the one after the last.
        get end() { return this.start && endOf(this.start, this.length); }
        get length() { return lengthOf(this.component, this.start, this._zones); }
        get allDay() { return !!this.start && this.start.allDay; }
        get recurring() { return !!(this.component.get('RRULE') || this.component.get('RDATE')); }
        get rule() {
            const p = this.component.get('RRULE');
            return p && kit.parseRule(p.value);
        }
        // Which instance a changed one is, by when it would have been.
        get instance() { return kit.parseTime(this.component.get('RECURRENCE-ID'), this._zones); }
        get created() { return this._date('CREATED'); }
        get updated() { return this._date('LAST-MODIFIED') || this._date('DTSTAMP'); }
        _date(name) {
            const t = kit.parseTime(this.component.get(name), this._zones);
            return t && t.toDate();
        }
        get organizer() {
            const p = this.component.get('ORGANIZER');
            return p && person(p);
        }
        get attendees() { return this.component.all('ATTENDEE').map(person); }
        // [{ action, before (ms before the start) or at (a Date), description }]
        get alarms() {
            return this.component.children('VALARM').map(function(a) {
                const p = a.get('TRIGGER'), out = { action: a.text('ACTION').toLowerCase(), description: a.text('DESCRIPTION') };
                const d = p && kit.parseDuration(p.value), at = p && !d ? kit.parseTime(p, null) : null;
                if (d) out.before = -(d.days * DAY + d.ms);
                if (d && p.param('RELATED').toUpperCase() === 'END') out.fromEnd = true;
                if (at) out.at = at.toDate();
                return out;
            });
        }

        // ── In time ──────────────────────────────────────────────────────────

        // Its instances that touch the time from `from` to `to`, in order:
        // [{ event, instance, start, end, changed }]. `event` has what holds of
        // that one, `instance` when the rule had it. options.zone is where whole
        // days, and times of no zone, are; cancelled ones come with `cancelled`.
        occurrences(from, to, options) {
            const o = options || {}, view = kit.zone(o.zone), S = this.start, self = this;
            if (!S) return [];
            const low = kit.moment(from, view), high = kit.moment(to, view), length = this.length;
            const zone = S.floating ? view : S._zone, utcOf = function(t) { return t.toUtc(view); };
            // An instance is named by its moment, or by its day where one side has only that.
            const keyOf = function(t) { return t.allDay || S.allDay ? 'd' + Math.floor(t.wall / DAY) : 'u' + utcOf(t); };
            const size = function(l) { return Math.abs(l.days) * DAY + Math.abs(l.ms); };

            const changed = new Map(), future = [];
            let pad = size(length) + DAY;
            for (const c of this.changes) {
                const id = c.instance;
                if (!id || !c.start) continue;
                changed.set(keyOf(id), c);
                if (c.component.get('RECURRENCE-ID').param('RANGE').toUpperCase() !== 'THISANDFUTURE') continue;
                const shift = utcOf(c.start) - utcOf(id);
                // (By the clocks, so that a move by an hour stays one all year.)
                const walls = zone.toWall(utcOf(c.start)) - zone.toWall(utcOf(id));
                future.push({ at: utcOf(id), walls: walls, event: c });
                pad = Math.max(pad, size(c.length) + Math.abs(shift) + 2 * DAY);
            }
            future.sort(function(a, b) { return a.at - b.at; });

            const out = [], left = new Set();
            const touches = function(a, b) { return a < high && (b > low || (a === b && a >= low)); };
            const add = function(event, instance, start, end, isChanged) {
                if (!touches(utcOf(start), utcOf(end))) return;
                if (event.status === 'cancelled' && !o.cancelled) return;
                if (out.length >= MOST) throw kit.error(RangeError, 'ERR_CALENDAR_MANY', 'occurrences: more than ' + MOST + '; ask for a shorter time');
                out.push({ event: event, instance: instance, start: start, end: end, changed: isChanged });
            };

            for (const p of this.component.all('EXDATE')) for (const t of kit.parseTimes(p, this._zones)) left.add(keyOf(t));

            const found = new Map();        // by moment: a rule and an RDATE may say the same
            const note = function(utc, wall, own) {
                if (utc >= high + pad || utc < low - pad || (found.has(utc) && !own)) return;
                found.set(utc, { utc: utc, wall: wall, length: own });
            };
            const rules = this.component.all('RRULE');
            for (const p of rules) {
                for (const t of kit.ruleTimes(kit.parseRule(p.value), S.wall, zone, S.allDay, low - pad)) {
                    if (t.utc >= high + pad) break;
                    note(t.utc, t.wall, null);
                    if (found.size > 2 * MOST) throw kit.error(RangeError, 'ERR_CALENDAR_MANY', 'occurrences: too many; ask for a shorter time');
                }
            }
            if (!rules.length) note(utcOf(S), S.wall, null);
            for (const p of this.component.all('RDATE')) {
                for (const t of kit.parseTimes(p, this._zones)) {
                    const utc = utcOf(t), own = t.duration || (t.end ? { days: 0, ms: t.end.toUtc(view) - utc } : null);
                    note(utc, zone.toWall(utc), own);
                }
            }
            for (const t of Array.from(found.values())) {
                const instance = new kit.CalendarTime(t.wall, S._zone, S.allDay, t.utc);
                const day = 'd' + Math.floor(t.wall / DAY);
                if (left.has('u' + t.utc) || left.has(day) || changed.has('u' + t.utc) || changed.has(day)) continue;
                let rest = null;
                for (const f of future) if (f.at < t.utc) rest = f;
                const start = rest && rest.walls ? new kit.CalendarTime(t.wall + rest.walls, S._zone, S.allDay) : instance;
                add(rest ? rest.event : self, instance, start, endOf(start, rest ? rest.event.length : t.length || length), !!rest);
            }
            // The changed ones, which may have come from anywhere.
            for (const c of changed.values()) add(c, c.instance, c.start, c.end, true);
            return out.sort(function(a, b) { return utcOf(a.start) - utcOf(b.start); });
        }

        // The first instance that begins at `after` or later, or null.
        next(after, options) {
            const zone = options && options.zone, from = kit.moment(after === undefined ? Date.now() : after, zone);
            for (const days of [40, 400, 4000, 40000]) {
                const found = this.occurrences(from, from + days * DAY, options).find(function(x) { return x.start.toUtc(zone) >= from; });
                if (found) return found;
                if (!this.component.get('RRULE') && days > 400) break;
            }
            return null;
        }

        // ── Changed ──────────────────────────────────────────────────────────
        // An event stays as it is: these answer another, one SEQUENCE on.

        // The event with some options of calendar.event() changed.
        with(options) {
            const c = this.component.clone();
            describe(c, options, this);
            c.set('SEQUENCE', this.sequence + 1);
            return new Event(c, this.changes, this.calendar);
        }

        // One instance changed, named by the `instance` of an occurrence.
        withInstance(instance, options) {
            const S = this.start, view = options.zone, key = instance.toUtc(view);
            const same = function(c) { return c.instance && c.instance.toUtc(view) === key; };
            const before = this.changes.find(same), c = (before || this).component.clone();
            for (const name of ['RRULE', 'RDATE', 'EXDATE']) c.set(name, undefined);
            c.properties = c.properties.filter(function(p) { return p.name !== 'RECURRENCE-ID'; });
            const id = S.allDay || S.floating ? instance : new kit.CalendarTime(S._zone.toWall(key), S._zone, false, key);
            if (!before) {
                c.set('DURATION', undefined);
                place(c, id, endOf(id, this.length));
            }
            describe(c, options, new Event(c, [], this.calendar));
            c.properties.push(kit.timeProperty('RECURRENCE-ID', id));
            c.set('SEQUENCE', (before || this).sequence + 1);
            return new Event(this.component, this.changes.filter(function(x) { return !same(x); }).concat(new Event(c, [], this.calendar)), this.calendar);
        }

        // One instance left out.
        withoutInstance(instance, options) {
            const S = this.start, view = options && options.zone, key = instance.toUtc(view), c = this.component.clone();
            c.properties.push(kit.timeProperty('EXDATE', S.allDay || S.floating ? instance : new kit.CalendarTime(S._zone.toWall(key), S._zone, false, key)));
            c.set('SEQUENCE', this.sequence + 1).set('DTSTAMP', now());
            return new Event(c, this.changes.filter(function(x) { return !x.instance || x.instance.toUtc(view) !== key; }), this.calendar);
        }

        toString() { return kit.buildCalendar([this]); }
    }
    kit.Event = Event;

    // ── Made ─────────────────────────────────────────────────────────────────

    const now = function() { return kit.calendarTime(new Date(), 'UTC').toValue(); };

    function place(c, start, end) {
        c.properties = c.properties.filter(function(p) { return p.name !== 'DTSTART' && p.name !== 'DTEND'; });
        c.properties.push(kit.timeProperty('DTSTART', start));
        if (end) c.properties.push(kit.timeProperty('DTEND', end));
    }

    const PARTS = { status: 'PARTSTAT', role: 'ROLE', kind: 'CUTYPE' };

    kit.personProperty = function(name, who) {
        const a = kit.mailboxes(kit.addressList(who))[0], params = {};
        if (!a) throw kit.error(TypeError, 'ERR_MAIL_ADDRESS', name.toLowerCase() + ': no address');
        if (a.name) params.CN = [a.name];
        for (const key of Object.keys(PARTS)) if (who[key]) params[PARTS[key]] = [String(who[key]).toUpperCase()];
        if (name === 'ATTENDEE') {
            if (!params.PARTSTAT) params.PARTSTAT = ['NEEDS-ACTION'];
            if (who.rsvp !== false) params.RSVP = ['TRUE'];
        }
        return new kit.Property(name, 'mailto:' + kit.wireAddress(a.address), params);
    };

    function day(t) { return t.allDay ? t : new kit.CalendarTime(Math.floor(t.wall / DAY) * DAY, null, true); }

    // Writes the options of an event into its component.
    function describe(c, o, before) {
        const texts = { summary: 'SUMMARY', description: 'DESCRIPTION', location: 'LOCATION' };
        for (const key of Object.keys(texts)) if (o[key] !== undefined) c.set(texts[key], o[key] === null ? null : kit.escapeText(o[key]));
        if (o.url !== undefined) c.set('URL', o.url);
        if (o.status !== undefined) c.set('STATUS', String(o.status).toUpperCase());
        if (o.transparent !== undefined) c.set('TRANSP', o.transparent ? 'TRANSPARENT' : 'OPAQUE');
        if (o.categories !== undefined) c.set('CATEGORIES', o.categories && o.categories.length ? o.categories.map(kit.escapeText).join(',') : null);

        const old = before && before.start, zone = o.zone !== undefined ? o.zone : old && !old.allDay ? old._zone : undefined;
        if (o.start !== undefined || o.end !== undefined || o.duration !== undefined || o.zone !== undefined) {
            let start = o.start !== undefined ? kit.calendarTime(o.start, zone) : o.zone !== undefined && !old.allDay ? old.in(o.zone) : old;
            if (o.allDay) start = day(start);
            let end = null;
            if (o.end !== undefined) end = start.allDay ? day(kit.calendarTime(o.end, zone)) : kit.calendarTime(o.end, zone);
            else if (o.duration !== undefined) {
                const d = typeof o.duration === 'number' ? { days: 0, ms: o.duration } : kit.parseDuration(o.duration);
                if (!d) throw kit.error(TypeError, 'ERR_CALENDAR_TIME', 'not a duration: ' + o.duration);
                end = endOf(start, start.allDay ? { days: d.days + Math.ceil(d.ms / DAY), ms: 0 } : d);
            } else if (old && old.allDay === start.allDay) end = endOf(start, before.length);
            if (end && end.allDay !== start.allDay) throw kit.error(TypeError, 'ERR_CALENDAR_TIME', 'the end must be a day, as the start is, or a time, as it is');
            if (end && end.toUtc(zone) < start.toUtc(zone)) throw kit.error(RangeError, 'ERR_CALENDAR_TIME', 'the end is before the start');
            c.set('DURATION', undefined);
            place(c, start, end);
        }
        const start = kit.parseTime(c.get('DTSTART'), before ? before._zones : kit.zonesOf(null));
        if (o.rule !== undefined) {
            let rule = o.rule && (typeof o.rule === 'string' ? kit.parseRule(o.rule) : kit.checkRule(o.rule));
            if (rule && rule.until) {
                // UNTIL is a day with a start that is one, and else in UTC.
                const until = rule.until;
                const own = start.allDay ? day(until) : start.floating ? until :
                    new kit.CalendarTime(until.wall + (until.allDay ? DAY - 1000 : 0), until.allDay || until.floating ? start._zone : until._zone, false).in('UTC');
                rule = Object.assign({}, rule, { until: own });
            }
            c.set('RRULE', rule ? kit.formatRule(rule) : null);
        }
        for (const [key, name] of [['except', 'EXDATE'], ['also', 'RDATE']]) {
            if (o[key] === undefined) continue;
            c.set(name, null);
            for (const v of [].concat(o[key] || [])) {
                const t = kit.calendarTime(v, start.allDay ? '' : start._zone);
                c.properties.push(kit.timeProperty(name, start.allDay ? day(t) : t));
            }
        }
        if (o.organizer !== undefined) {
            c.set('ORGANIZER', null);
            if (o.organizer) c.properties.push(kit.personProperty('ORGANIZER', o.organizer));
        }
        if (o.attendees !== undefined) {
            c.set('ATTENDEE', null);
            for (const a of [].concat(o.attendees || [])) c.properties.push(kit.personProperty('ATTENDEE', a));
        }
        if (o.alarms !== undefined) {
            c.components = c.components.filter(function(x) { return x.name !== 'VALARM'; });
            for (const a of o.alarms || []) {
                const alarm = new kit.Component('VALARM').add('ACTION', String(a.action || 'display').toUpperCase())
                    .add('DESCRIPTION', kit.escapeText(a.description || o.summary || c.text('SUMMARY') || 'Reminder'));
                if (a.at !== undefined) alarm.add('TRIGGER', kit.calendarTime(new Date(a.at), 'UTC').toValue(), { VALUE: ['DATE-TIME'] });
                else alarm.add('TRIGGER', kit.formatDuration({ days: 0, ms: -(a.before || 0) }));
                c.components.push(alarm);
            }
        }
        c.set('DTSTAMP', now()).set('LAST-MODIFIED', now());
    }

    // An event of one's own: { summary, start, end or duration, zone, allDay,
    // rule, except, also, location, description, url, organizer, attendees,
    // alarms, categories, status, transparent, uid }.
    kit.makeEvent = function(options) {
        const o = options || {};
        if (o.start === undefined) throw kit.error(TypeError, 'ERR_CALENDAR_TIME', 'an event needs a `start`');
        const c = new kit.Component('VEVENT').add('UID', kit.escapeText(o.uid || kit.random(16) + '@brokit')).add('CREATED', now()).add('SEQUENCE', 0);
        describe(c, o, null);
        return new Event(c, [], null);
    };

    // ── Files ────────────────────────────────────────────────────────────────

    // The text of a file with these events, and the zones they are in.
    kit.buildCalendar = function(events, options) {
        const o = options || {}, zones = new Map();
        const out = new kit.Component('VCALENDAR').add('VERSION', '2.0').add('PRODID', kit.escapeText(o.product || '-//brokit//calendar//EN')).add('CALSCALE', 'GREGORIAN');
        if (o.method) out.add('METHOD', String(o.method).toUpperCase());
        if (o.name) out.add('X-WR-CALNAME', kit.escapeText(o.name));
        const parts = [];
        for (const event of [].concat(events)) {
            for (const e of [event].concat(event.changes)) {
                parts.push(e.component);
                for (const p of e.component.properties) {
                    const id = p.param('TZID');
                    if (!id || zones.has(id)) continue;
                    const own = e.calendar && e.calendar.children('VTIMEZONE').find(function(z) { return z.text('TZID') === id; });
                    const zone = e._zones(id), first = e.start ? e.start.wall : Date.now();
                    const c = own || (zone.unknown ? null : kit.zoneComponent(zone, Math.max(first, 0)).set('TZID', id));
                    if (c) zones.set(id, c);
                }
            }
        }
        out.components = Array.from(zones.values()).concat(parts);
        return kit.formatComponent(out);
    };

    // What a file has: { name, method, events, component }. `component` is all
    // of it, tasks and journals too, as Component objects.
    kit.parseCalendar = function(data) {
        const out = { name: '', method: '', events: [], component: null };
        for (const calendar of kit.parseComponents(data)) {
            if (calendar.name !== 'VCALENDAR') continue;
            if (!out.component) {
                out.component = calendar;
                out.name = calendar.text('X-WR-CALNAME') || calendar.text('NAME');
                out.method = calendar.text('METHOD').toUpperCase();
            }
            const byUid = new Map();
            calendar.children('VEVENT').forEach(function(c, i) {
                const uid = c.text('UID') || 'no uid ' + i;
                if (!byUid.has(uid)) byUid.set(uid, { main: null, changes: [] });
                const entry = byUid.get(uid);
                if (c.get('RECURRENCE-ID')) entry.changes.push(c);
                // (The same event twice: the later version of it.)
                else if (!entry.main || (+c.text('SEQUENCE') || 0) >= (+entry.main.text('SEQUENCE') || 0)) entry.main = c;
            });
            for (const { main, changes } of byUid.values()) {
                if (main) out.events.push(new Event(main, changes, calendar));
                else for (const c of changes) out.events.push(new Event(c, [], calendar));
            }
        }
        if (!out.component) throw kit.error(Error, 'ERR_CALENDAR_FILE', 'not an iCalendar file');
        return out;
    };
})();
