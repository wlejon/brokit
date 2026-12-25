// Times as calendars have them: on the clocks of a zone, of no zone, or whole
// days. Zones come from the system's database by name, or from a VTIMEZONE.
//
// A `wall` time is a clock's reading as milliseconds: Date.UTC of its figures.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const DAY = 86400000;

    // ── Zones ────────────────────────────────────────────────────────────────

    // { name, offset(utc), toWall(utc), toUtc(wall) }
    class Zone {
        constructor(name, offset) {
            this.name = name;
            this.offset = offset;
        }
        toWall(utc) { return utc + this.offset(utc); }
        // RFC 5545, 3.3.5: a reading the clocks show twice is the first of the
        // two; one they skip is reckoned as if they had not been changed.
        toUtc(wall) {
            const before = this.offset(wall - DAY), after = this.offset(wall + DAY);
            const a = wall - before;
            if (before === after && this.offset(a) === before) return a;
            const fits = [];
            if (this.offset(a) === before) fits.push(a);
            if (this.offset(wall - after) === after) fits.push(wall - after);
            return fits.length ? Math.min.apply(null, fits) : a;
        }
    }

    const UTC = new Zone('UTC', function() { return 0; });
    // No zone: the reading itself, wherever one is.
    const FLOATING = new Zone('', function() { return 0; });
    const cache = new Map();

    // What Windows, and so Outlook and Exchange, call zones.
    const WINDOWS = {};
    ('Dateline=Etc/GMT+12|Aleutian=America/Adak|Hawaiian=Pacific/Honolulu|Marquesas=Pacific/Marquesas|Alaskan=America/Anchorage|' +
     'Pacific=America/Los_Angeles|Pacific (Mexico)=America/Tijuana|US Mountain=America/Phoenix|Mountain (Mexico)=America/Mazatlan|Mountain=America/Denver|' +
     'Yukon=America/Whitehorse|Central America=America/Guatemala|Central=America/Chicago|Easter Island=Pacific/Easter|Central (Mexico)=America/Mexico_City|' +
     'Canada Central=America/Regina|SA Pacific=America/Bogota|Eastern (Mexico)=America/Cancun|Eastern=America/New_York|Haiti=America/Port-au-Prince|' +
     'Cuba=America/Havana|US Eastern=America/Indiana/Indianapolis|Turks And Caicos=America/Grand_Turk|Paraguay=America/Asuncion|Atlantic=America/Halifax|' +
     'Venezuela=America/Caracas|Central Brazilian=America/Cuiaba|SA Western=America/La_Paz|Pacific SA=America/Santiago|Newfoundland=America/St_Johns|' +
     'Tocantins=America/Araguaina|E. South America=America/Sao_Paulo|SA Eastern=America/Cayenne|Argentina=America/Argentina/Buenos_Aires|Greenland=America/Nuuk|' +
     'Montevideo=America/Montevideo|Magallanes=America/Punta_Arenas|Saint Pierre=America/Miquelon|Bahia=America/Bahia|Azores=Atlantic/Azores|' +
     'Cape Verde=Atlantic/Cape_Verde|GMT=Europe/London|Greenwich=Atlantic/Reykjavik|Sao Tome=Africa/Sao_Tome|Morocco=Africa/Casablanca|' +
     'W. Europe=Europe/Berlin|Central Europe=Europe/Budapest|Romance=Europe/Paris|Central European=Europe/Warsaw|W. Central Africa=Africa/Lagos|' +
     'Jordan=Asia/Amman|GTB=Europe/Bucharest|Middle East=Asia/Beirut|Egypt=Africa/Cairo|E. Europe=Europe/Chisinau|Syria=Asia/Damascus|' +
     'West Bank=Asia/Hebron|South Africa=Africa/Johannesburg|FLE=Europe/Kiev|Israel=Asia/Jerusalem|South Sudan=Africa/Juba|Kaliningrad=Europe/Kaliningrad|' +
     'Sudan=Africa/Khartoum|Libya=Africa/Tripoli|Namibia=Africa/Windhoek|Arabic=Asia/Baghdad|Turkey=Europe/Istanbul|Arab=Asia/Riyadh|Belarus=Europe/Minsk|' +
     'Russian=Europe/Moscow|E. Africa=Africa/Nairobi|Iran=Asia/Tehran|Arabian=Asia/Dubai|Astrakhan=Europe/Astrakhan|Azerbaijan=Asia/Baku|' +
     'Russia Time Zone 3=Europe/Samara|Mauritius=Indian/Mauritius|Saratov=Europe/Saratov|Georgian=Asia/Tbilisi|Volgograd=Europe/Volgograd|' +
     'Caucasus=Asia/Yerevan|Afghanistan=Asia/Kabul|West Asia=Asia/Tashkent|Ekaterinburg=Asia/Yekaterinburg|Pakistan=Asia/Karachi|Qyzylorda=Asia/Qyzylorda|' +
     'India=Asia/Kolkata|Sri Lanka=Asia/Colombo|Nepal=Asia/Kathmandu|Central Asia=Asia/Almaty|Bangladesh=Asia/Dhaka|Omsk=Asia/Omsk|Myanmar=Asia/Yangon|' +
     'SE Asia=Asia/Bangkok|Altai=Asia/Barnaul|W. Mongolia=Asia/Hovd|North Asia=Asia/Krasnoyarsk|N. Central Asia=Asia/Novosibirsk|Tomsk=Asia/Tomsk|' +
     'China=Asia/Shanghai|North Asia East=Asia/Irkutsk|Singapore=Asia/Singapore|W. Australia=Australia/Perth|Taipei=Asia/Taipei|Ulaanbaatar=Asia/Ulaanbaatar|' +
     'Aus Central W.=Australia/Eucla|Transbaikal=Asia/Chita|Tokyo=Asia/Tokyo|North Korea=Asia/Pyongyang|Korea=Asia/Seoul|Yakutsk=Asia/Yakutsk|' +
     'Cen. Australia=Australia/Adelaide|AUS Central=Australia/Darwin|E. Australia=Australia/Brisbane|AUS Eastern=Australia/Sydney|West Pacific=Pacific/Port_Moresby|' +
     'Tasmania=Australia/Hobart|Vladivostok=Asia/Vladivostok|Lord Howe=Australia/Lord_Howe|Bougainville=Pacific/Bougainville|Russia Time Zone 10=Asia/Srednekolymsk|' +
     'Magadan=Asia/Magadan|Norfolk=Pacific/Norfolk|Sakhalin=Asia/Sakhalin|Central Pacific=Pacific/Guadalcanal|Russia Time Zone 11=Asia/Kamchatka|' +
     'New Zealand=Pacific/Auckland|Fiji=Pacific/Fiji|Chatham Islands=Pacific/Chatham|Tonga=Pacific/Tongatapu|Samoa=Pacific/Apia|Line Islands=Pacific/Kiritimati'
    ).split('|').forEach(function(pair) {
        const at = pair.indexOf('=');
        WINDOWS[pair.slice(0, at).toLowerCase()] = pair.slice(at + 1);
    });

    function named(name) {
        const known = name && globalThis.__brokit_zone_resolve(name);
        if (!known) return null;
        if (known === 'UTC') return UTC;
        let zone = cache.get(known);
        if (!zone) {
            zone = new Zone(known, function(utc) { return globalThis.__brokit_zone_offset(utc, known); });
            cache.set(known, zone);
        }
        return zone;
    }

    // The zone a TZID means: a name of the database, that with something before
    // it ('/example.org/2026/Europe/Paris'), one of Windows', or null.
    function byName(id) {
        const text = String(id).trim().replace(/^"|"$/g, '');
        if (/^(utc|gmt|z|etc\/utc|\(utc\).*universal.*)$/i.test(text)) return UTC;
        const own = named(text) || named(WINDOWS[text.replace(/ standard time$/i, '').toLowerCase()]);
        if (own) return own;
        const parts = text.split('/');
        for (let i = Math.max(1, parts.length - 3); i < parts.length - 1; i++) {
            const inner = named(parts.slice(i).join('/'));
            if (inner) return inner;
        }
        return null;
    }

    // '' is no zone; undefined the machine's.
    kit.zone = function(name) {
        if (name === undefined || name === null) return named(globalThis.__brokit_zone_default()) || UTC;
        if (name instanceof Zone) return name;
        if (name === '') return FLOATING;
        const found = byName(name);
        if (!found) throw kit.error(RangeError, 'ERR_CALENDAR_ZONE', 'no such time zone: ' + JSON.stringify(String(name)));
        return found;
    };

    const offsetOf = function(p) {
        const m = p && /^([+-])(\d{2})(\d{2})(\d{2})?$/.exec(p.value.trim());
        return m ? (m[1] === '-' ? -1 : 1) * (+m[2] * 3600 + +m[3] * 60 + +(m[4] || 0)) * 1000 : 0;
    };

    // The zone a VTIMEZONE describes, for one the database does not have.
    function described(component) {
        const rules = [];
        for (const c of component.components) {
            if (c.name !== 'STANDARD' && c.name !== 'DAYLIGHT') continue;
            const start = kit.parseTime(c.get('DTSTART'), null), rule = c.get('RRULE');
            if (!start) continue;
            rules.push({
                start: start.wall, from: offsetOf(c.get('TZOFFSETFROM')), to: offsetOf(c.get('TZOFFSETTO')), rule: rule ? kit.parseRule(rule.value) : null,
                dates: [].concat.apply([], c.all('RDATE').map(function(p) { return kit.parseTimes(p, null).map(function(t) { return t.wall; }); }))
            });
        }
        if (!rules.length) return null;
        let changes = [], until = -Infinity;
        function reckon(utc) {
            until = utc + 3 * 366 * DAY;
            changes = [];
            for (const r of rules) {
                const zone = new Zone('', function() { return r.from; });
                const add = function(wall) { changes.push({ at: wall - r.from, to: r.to, from: r.from }); };
                add(r.start);
                r.dates.forEach(add);
                if (!r.rule) continue;
                for (const t of kit.ruleTimes(r.rule, r.start, zone, false)) {
                    if (t.utc > until) break;
                    if (t.wall !== r.start) add(t.wall);
                }
            }
            changes.sort(function(a, b) { return a.at - b.at; });
        }
        return new Zone(component.text('TZID'), function(utc) {
            if (utc > until) reckon(utc);
            let low = 0, high = changes.length;
            while (low < high) {
                const mid = low + high >> 1;
                if (changes[mid].at <= utc) low = mid + 1;
                else high = mid;
            }
            return low ? changes[low - 1].to : changes[0].from;
        });
    }

    // The zones of a file, by TZID. One nobody knows has no zone, and `unknown`.
    kit.zonesOf = function(calendar) {
        const found = new Map();
        const own = new Map(calendar ? calendar.children('VTIMEZONE').map(function(c) { return [c.text('TZID'), c]; }) : []);
        return function(id) {
            if (!found.has(id)) {
                const c = own.get(id), location = c && c.text('X-LIC-LOCATION');
                let zone = byName(id) || (location ? byName(location) : null) || (c ? described(c) : null);
                if (!zone) {
                    zone = new Zone(id, function() { return 0; });
                    zone.unknown = true;
                }
                found.set(id, zone);
            }
            return found.get(id);
        };
    };

    // ── Times ────────────────────────────────────────────────────────────────

    // A moment on a calendar: `wall`, its `zone` ('' for none), and `allDay`.
    class CalendarTime {
        // `utc`: the moment, where it is known better than the clocks show it
        // (in the hour they show twice).
        constructor(wall, zone, allDay, utc) {
            this.wall = wall;
            this._zone = allDay ? FLOATING : zone;
            this.allDay = !!allDay;
            this._utc = this.floating ? undefined : utc;
        }
        get zone() { return this._zone.name; }
        get floating() { return this._zone === FLOATING || !!this._zone.unknown; }
        // Milliseconds since 1970; one of no zone is of `zone`, else the machine's.
        toUtc(zone) { return this._utc !== undefined ? this._utc : (this.floating ? kit.zone(zone) : this._zone).toUtc(this.wall); }
        toDate(zone) { return new Date(this.toUtc(zone)); }
        // The same moment on another zone's clocks.
        in(zone) {
            const z = kit.zone(zone), utc = this.toUtc(zone);
            return new CalendarTime(z.toWall(utc), z, false, utc);
        }
        plusDays(days) { return new CalendarTime(this.wall + days * DAY, this._zone, this.allDay); }
        // '2026-03-01', '2026-03-01T09:00:00', with Z for UTC.
        toString() {
            const text = new Date(this.wall).toISOString();
            return this.allDay ? text.slice(0, 10) : text.slice(0, 19) + (this._zone === UTC ? 'Z' : '');
        }
        toJSON() { return this.toString() + (this.allDay || this._zone === UTC || !this.zone ? '' : '[' + this.zone + ']'); }
        // As a property's value: 20260301T090000
        toValue() { return this.toString().replace(/[-:]/g, ''); }
    }
    kit.CalendarTime = CalendarTime;

    // A time out of a Date, milliseconds, or text ('2026-03-01', a whole day;
    // '2026-03-01T09:00', on the clocks of `zone`; with Z or an offset, a
    // moment, shown in `zone`). `zone` undefined is the machine's.
    kit.calendarTime = function(value, zone) {
        if (value instanceof CalendarTime) return value;
        if (value instanceof Date || typeof value === 'number') {
            const z = kit.zone(zone);
            if (isNaN(+value)) throw kit.error(TypeError, 'ERR_CALENDAR_TIME', 'not a date');
            const moment = Math.floor(+value / 1000) * 1000;
            return new CalendarTime(z.toWall(moment), z, false, moment);
        }
        const m = /^(\d{4})-?(\d{2})-?(\d{2})(?:[T ](\d{2}):?(\d{2})(?::?(\d{2}))?(?:\.\d+)?(Z|[+-]\d{2}:?\d{2})?)?(?:\[([^\]]+)\])?$/i.exec(String(value).trim());
        const wall = m ? Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), Math.min(59, +(m[6] || 0))) : NaN;
        if (isNaN(wall) || new Date(wall).getUTCDate() !== +m[3]) throw kit.error(TypeError, 'ERR_CALENDAR_TIME', 'not a time: ' + JSON.stringify(String(value)));
        if (m[4] === undefined) return new CalendarTime(wall, FLOATING, true);
        if (m[8]) zone = m[8];
        if (!m[7]) return new CalendarTime(wall, kit.zone(zone), false);
        if (/z/i.test(m[7]) && zone === undefined) return new CalendarTime(wall, UTC, false);
        const o = /([+-])(\d{2}):?(\d{2})/.exec(m[7]), z = kit.zone(zone);
        const utc = wall - (o ? (o[1] === '-' ? -1 : 1) * (+o[2] * 60 + +o[3]) * 60000 : 0);
        return new CalendarTime(z.toWall(utc), z, false, utc);
    };

    function parseOne(text, zone) {
        const m = /^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2})?(Z)?)?$/i.exec(text.trim());
        if (!m) return null;
        const wall = Date.UTC(+m[1], +m[2] - 1, +m[3], +(m[4] || 0), +(m[5] || 0), Math.min(59, +(m[6] || 0)));
        return m[4] === undefined ? new CalendarTime(wall, FLOATING, true) : new CalendarTime(wall, m[7] ? UTC : zone, false);
    }

    const zoneOf = function(p, zones) {
        const id = p.param('TZID');
        return id && zones ? zones(id) : FLOATING;
    };

    // The time of a DTSTART and its like, or null. `zones`: kit.zonesOf().
    kit.parseTime = function(p, zones) { return p ? parseOne(p.value, zoneOf(p, zones)) : null; };

    // Those of an RDATE or EXDATE, a period as its beginning with `end` or `duration`.
    kit.parseTimes = function(p, zones) {
        const zone = zoneOf(p, zones), out = [];
        for (const piece of p.value.split(',')) {
            const [first, second] = piece.split('/');
            const t = parseOne(first, zone);
            if (!t) continue;
            if (second) {
                if (/^[+-]?P/i.test(second)) t.duration = kit.parseDuration(second);
                else t.end = parseOne(second, zone);
            }
            out.push(t);
        }
        return out;
    };

    // The property `name` for a time, its zone in a TZID.
    kit.timeProperty = function(name, time) {
        const params = time.allDay ? { VALUE: ['DATE'] } : time.zone && time._zone !== UTC ? { TZID: [time.zone] } : {};
        return new kit.Property(name, time.toValue(), params);
    };

    // ── Durations ────────────────────────────────────────────────────────────

    // { days, ms }: days are counted on the calendar, the rest by the clock.
    kit.parseDuration = function(text) {
        const m = /^([+-])?P(?:(\d+)W)?(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$/i.exec(String(text).trim());
        if (!m) return null;
        const sign = m[1] === '-' ? -1 : 1, n = function(i) { return +(m[i] || 0); };
        return { days: sign * (n(2) * 7 + n(3)) + 0, ms: sign * (n(4) * 3600 + n(5) * 60 + n(6)) * 1000 + 0 };
    };

    kit.formatDuration = function(d) {
        const days = Math.abs(d.days || 0), s = Math.round(Math.abs(d.ms || 0) / 1000);
        const time = (s >= 3600 ? Math.floor(s / 3600) + 'H' : '') + (s % 3600 >= 60 ? Math.floor(s % 3600 / 60) + 'M' : '') + (s % 60 ? s % 60 + 'S' : '');
        const minus = (d.days || 0) < 0 || (d.ms || 0) < 0;
        return (minus ? '-' : '') + 'P' + (days ? days + 'D' : '') + (time ? 'T' + time : days ? '' : 'T0S');
    };

    // ── Writing a zone ───────────────────────────────────────────────────────

    // Where the zone's clocks change between two moments: [{ at, from, to }].
    kit.zoneChanges = function(zone, from, to) {
        const out = [], step = 7 * DAY;
        let before = zone.offset(from);
        for (let t = from; t < to; t += step) {
            const after = zone.offset(t + step);
            if (after === before) continue;
            let low = t, high = t + step;
            while (high - low > 1000) {
                const mid = Math.floor((low + high) / 2000) * 1000;
                if (zone.offset(mid) === before) low = mid;
                else high = mid;
            }
            out.push({ at: Math.floor(high / 1000) * 1000, from: before, to: after });
            before = after;
        }
        return out;
    };

    const offsetText = function(ms) {
        const s = Math.round(Math.abs(ms) / 1000);
        return (ms < 0 ? '-' : '+') + kit.pad(Math.floor(s / 3600)) + kit.pad(Math.floor(s % 3600 / 60)) + (s % 60 ? kit.pad(s % 60) : '');
    };
    const WEEK = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];

    // The yearly rule some changes follow, or ''.
    function yearly(changes) {
        const days = changes.map(function(c) { return new Date(c.at + c.from); });
        const first = days[0], last = function(d) { return new Date(d.getTime() + 7 * DAY).getUTCMonth() !== d.getUTCMonth(); };
        const alike = days.every(function(d, i) {
            return d.getUTCFullYear() === first.getUTCFullYear() + i && d.getUTCMonth() === first.getUTCMonth() && d.getUTCDay() === first.getUTCDay() &&
                d.getTime() % DAY === first.getTime() % DAY && changes[i].from === changes[0].from && changes[i].to === changes[0].to;
        });
        if (!alike || days.length < 5) return '';
        const week = Math.ceil(first.getUTCDate() / 7);
        const nth = days.every(last) ? '-1' : days.every(function(d) { return Math.ceil(d.getUTCDate() / 7) === week; }) ? String(week) : '';
        return nth && 'FREQ=YEARLY;BYMONTH=' + (first.getUTCMonth() + 1) + ';BYDAY=' + nth + WEEK[first.getUTCDay()];
    }

    // A VTIMEZONE for a zone from the year of `from` on: with rules where its
    // changes follow some, else each change of the next twenty years.
    kit.zoneComponent = function(zone, from) {
        const out = new kit.Component('VTIMEZONE').add('TZID', zone.name);
        const begin = Date.UTC(new Date(from).getUTCFullYear(), 0, 1), usual = zone.offset(begin);
        const wall = function(ms) { return new Date(ms).toISOString().slice(0, 19).replace(/[-:]/g, ''); };
        const add = function(c, rule) {
            out.components.push(new kit.Component(c.to > c.from ? 'DAYLIGHT' : 'STANDARD').add('DTSTART', wall(c.at + c.from))
                .add('TZOFFSETFROM', offsetText(c.from)).add('TZOFFSETTO', offsetText(c.to)).set('RRULE', rule || undefined));
        };
        add({ at: begin - usual, from: usual, to: usual });
        const changes = kit.zoneChanges(zone, begin, begin + 7 * 366 * DAY);
        const up = changes.filter(function(c) { return c.to > c.from; }), down = changes.filter(function(c) { return c.to <= c.from; });
        const rules = up.length && down.length ? [yearly(up), yearly(down)] : ['', ''];
        if (rules[0] && rules[1]) {
            add(up[0], rules[0]);
            add(down[0], rules[1]);
        } else {
            for (const c of changes.length ? kit.zoneChanges(zone, begin, begin + 20 * 366 * DAY) : []) add(c);
        }
        return out;
    };
})();
