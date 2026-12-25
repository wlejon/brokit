// CalDAV and CardDAV clients (RFC 4918, 4791, 6352, 6578, 6764).

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const DAV = 'DAV:', CAL = 'urn:ietf:params:xml:ns:caldav', CARD = 'urn:ietf:params:xml:ns:carddav';
    const ICAL = 'http://apple.com/ns/ical/', CS = 'http://calendarserver.org/ns/';

    // ── XML ──────────────────────────────────────────────────────────────────

    const NAMED = { lt: '<', gt: '>', amp: '&', quot: '"', apos: '\'' };
    const decode = function(text) {
        return text.replace(/&(?:#x([0-9a-f]+)|#(\d+)|(\w+));/gi, function(whole, hex, dec, name) {
            const code = hex ? parseInt(hex, 16) : dec ? +dec : -1;
            return code >= 0 && code <= 0x10ffff ? String.fromCodePoint(code) : NAMED[name] || whole;
        });
    };
    const escape = function(text) { return String(text).replace(/[&<>"]/g, function(c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]; }); };

    // An element: its namespace, name, attributes, elements within, and text.
    class Element {
        constructor(space, name, attributes) {
            this.space = space;
            this.name = name;
            this.attributes = attributes;
            this.children = [];
            this.text = '';
        }
        all(space, name) { return this.children.filter(function(c) { return c.space === space && c.name === name; }); }
        // Down a path of names of one namespace, or null.
        find(space, path) {
            let at = this;
            for (const name of path.split('/')) {
                at = at && at.children.find(function(c) { return c.space === space && c.name === name; });
            }
            return at || null;
        }
    }

    // The document's element. No entities but XML's own, and nothing is loaded.
    function parseXml(text) {
        const root = new Element('', '', {}), open = [{ element: root, spaces: { xml: 'http://www.w3.org/XML/1998/namespace', '': '' } }];
        const token = /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<!\[CDATA\[([\s\S]*?)\]\]>|<!DOCTYPE[^>]*>|<\/([^\s>]+)\s*>|<([^\s\/>!?]+)((?:\s+[^\s=\/>]+\s*=\s*(?:"[^"]*"|'[^']*'))*)\s*(\/?)>|([^<]+)/g;
        for (let m = token.exec(text); m; m = token.exec(text)) {
            const top = open[open.length - 1];
            if (m[1] !== undefined) top.element.text += m[1];
            else if (m[6] !== undefined) top.element.text += decode(m[6]);
            else if (m[2] !== undefined) {
                if (open.length > 1) open.pop();
            } else if (m[3] !== undefined) {
                const attributes = {}, spaces = Object.assign({}, top.spaces);
                for (const a of m[4].match(/[^\s=]+\s*=\s*(?:"[^"]*"|'[^']*')/g) || []) {
                    const at = a.indexOf('='), name = a.slice(0, at).trim(), value = decode(a.slice(at + 1).trim().slice(1, -1));
                    if (name === 'xmlns') spaces[''] = value;
                    else if (name.indexOf('xmlns:') === 0) spaces[name.slice(6)] = value;
                    else attributes[name] = value;
                }
                const colon = m[3].indexOf(':'), prefix = colon < 0 ? '' : m[3].slice(0, colon);
                const element = new Element(spaces[prefix] || '', m[3].slice(colon + 1), attributes);
                top.element.children.push(element);
                if (!m[5]) open.push({ element: element, spaces: spaces });
            }
        }
        if (open.length !== 1 || root.children.length !== 1) throw kit.error(Error, 'ERR_DAV', 'the server\'s answer is not XML');
        return root.children[0];
    }
    kit.parseXml = parseXml;

    const PREFIXES = 'xmlns:d="DAV:" xmlns:c="' + CAL + '" xmlns:a="' + CARD + '" xmlns:i="' + ICAL + '" xmlns:s="' + CS + '"';
    const body = function(name, inner) { return '<?xml version="1.0" encoding="utf-8"?>\n<' + name + ' ' + PREFIXES + '>' + inner + '</' + name + '>'; };

    // [{ url, status, props }] and the sync token of a multistatus; `props` is
    // the d:prop of what was found.
    function multistatus(r) {
        const root = parseXml(r.text), out = { items: [], token: '' };
        if (root.space !== DAV || root.name !== 'multistatus') throw kit.error(Error, 'ERR_DAV', r.url + ' did not answer as a DAV server');
        const token = root.find(DAV, 'sync-token');
        if (token) out.token = token.text.trim();
        const code = function(e) { return e ? +(/\s(\d{3})\b/.exec(e.text) || [0, 0])[1] : 0; };
        for (const response of root.all(DAV, 'response')) {
            const props = new Element(DAV, 'prop', {});
            for (const stat of response.all(DAV, 'propstat')) {
                const status = code(stat.find(DAV, 'status')), prop = stat.find(DAV, 'prop');
                if (prop && (!status || status === 200)) props.children.push.apply(props.children, prop.children);
            }
            for (const href of response.all(DAV, 'href')) {
                out.items.push({ url: new URL(href.text.trim(), r.url).href, status: code(response.find(DAV, 'status')), props: props });
            }
        }
        return out;
    }

    const textOf = function(props, space, name) {
        const e = props.find(space, name);
        return e ? e.text.trim() : '';
    };

    // ── What the two share ───────────────────────────────────────────────────

    class DavClient {
        // { url or host, auth, allowInsecure, trust }. `url` may be the server's,
        // or a calendar's own.
        constructor(options, kind) {
            const o = options || {};
            if (!o.url && !o.host) throw kit.error(TypeError, 'ERR_MAIL_HOST', 'the server\'s `url` or `host` is missing');
            this.url = o.url || 'https://' + o.host + '/';
            this.http = new kit.HttpSession(Object.assign({}, o, { url: this.url }));
            this.kind = kind;
            this.home = '';
        }

        async _ask(method, url, inner, depth) {
            const r = await this.http.ask(method, url, { headers: { 'content-type': 'application/xml; charset=utf-8', depth: String(depth) }, body: inner });
            return multistatus(r);
        }

        _properties(url, names, depth) {
            return this._ask('PROPFIND', url, body('d:propfind', '<d:prop>' + names.map(function(n) { return '<' + n + '/>'; }).join('') + '</d:prop>'), depth || 0);
        }

        // Where the user's calendars (or address books) are.
        async discover() {
            if (this.home) return this.home;
            const k = this.kind, set = (k.prefix === 'c' ? 'calendar' : 'addressbook') + '-home-set';
            const names = ['d:current-user-principal', k.prefix + ':' + set];
            let failure = null, found = null, principal = '';
            for (const url of [this.url, new URL('/.well-known/' + k.service, this.url).href]) {
                try {
                    found = (await this._properties(url, names)).items[0];
                } catch (e) {
                    if (e.status === 401 || !e.status && e.code !== 'ERR_DAV') throw e;
                    failure = failure || e;
                    continue;
                }
                if (!found) continue;
                const home = found.props.find(k.space, set);
                const at = found.props.find(DAV, 'current-user-principal');
                const href = (home && home.find(DAV, 'href')) || null;
                if (href) return this.home = new URL(href.text.trim(), found.url).href;
                if (at && at.find(DAV, 'href')) {
                    principal = new URL(at.find(DAV, 'href').text.trim(), found.url).href;
                    break;
                }
            }
            if (!principal) throw failure || kit.error(Error, 'ERR_DAV', this.url + ' names nobody as signed in');
            const item = (await this._properties(principal, [k.prefix + ':' + set])).items[0];
            const home = item && item.props.find(k.space, set), href = home && home.find(DAV, 'href');
            if (!href) throw kit.error(Error, 'ERR_DAV', principal + ' has no ' + set);
            return this.home = new URL(href.text.trim(), item.url).href;
        }

        async _collections(names) {
            const home = await this.discover(), k = this.kind;
            const all = await this._properties(home, ['d:resourcetype', 'd:displayname', 'd:sync-token', 's:getctag', 'd:current-user-privilege-set'].concat(names), 1);
            return all.items.filter(function(i) { return i.props.find(DAV, 'resourcetype') && i.props.find(DAV, 'resourcetype').find(k.space, k.type); }).map(function(i) {
                const rights = i.props.find(DAV, 'current-user-privilege-set');
                const may = rights ? rights.all(DAV, 'privilege').some(function(p) { return p.find(DAV, 'write') || p.find(DAV, 'all') || p.find(DAV, 'write-content'); }) : true;
                return { url: i.url, name: textOf(i.props, DAV, 'displayname'), token: textOf(i.props, DAV, 'sync-token'), tag: textOf(i.props, CS, 'getctag'),
                         readOnly: !may, props: i.props };
            });
        }

        // [{ url, etag, data }] of what a REPORT found.
        _objects(found) {
            const k = this.kind;
            return found.items.filter(function(i) { return i.props.find(k.space, k.data); }).map(function(i) {
                return { url: i.url, etag: textOf(i.props, DAV, 'getetag'), data: i.props.find(k.space, k.data).text };
            });
        }

        async _multiget(collection, urls) {
            const k = this.kind, out = [];
            for (let i = 0; i < urls.length; i += 50) {
                const inner = '<d:prop><d:getetag/><' + k.prefix + ':' + k.data + '/></d:prop>' +
                    urls.slice(i, i + 50).map(function(u) { return '<d:href>' + escape(new URL(u).pathname) + '</d:href>'; }).join('');
                out.push.apply(out, this._objects(await this._ask('REPORT', collection, body(k.prefix + ':' + k.type + '-multiget', inner), 1)));
            }
            return out;
        }

        // What came, changed and went in a collection since `state`, which an
        // earlier sync gave: { reset, changed, removed (urls), state }. With
        // `reset`, `changed` is all there is.
        async sync(collection, state) {
            const url = collection.url || collection, etags = Object.assign({}, state && state.etags);
            let token = state && state.token || '', reset = !state, now = null, removed = [];
            const ask = async function(self) {
                const seen = new Map();
                for (let turn = 0; turn < 1000; turn++) {
                    const found = await self._ask('REPORT', url, body('d:sync-collection', '<d:sync-token>' + escape(token) + '</d:sync-token>' +
                        '<d:sync-level>1</d:sync-level><d:prop><d:getetag/></d:prop>'), 0);
                    let more = false;
                    for (const i of found.items) {
                        // (507 is for the collection: there is more to ask for.)
                        if (i.status === 507) more = true;
                        else if (i.status === 404) seen.set(i.url, null);
                        else if (textOf(i.props, DAV, 'getetag')) seen.set(i.url, textOf(i.props, DAV, 'getetag'));
                    }
                    if (!more || found.token === token) {
                        token = found.token;
                        return seen;
                    }
                    token = found.token;
                }
                throw kit.error(Error, 'ERR_DAV', url + ' has no end of changes');
            };
            const useToken = !state || !!token;
            if (useToken) {
                try {
                    now = await ask(this);
                } catch (e) {
                    if (e.status === undefined || e.status === 401) throw e;
                    // An old token is asked for anew without one; no answer to that is a server without.
                    if (token) {
                        token = '';
                        reset = true;
                        try {
                            now = await ask(this);
                        } catch (e2) {
                            if (e2.status === undefined) throw e2;
                            token = '';
                        }
                    }
                }
            }
            if (now && !reset) {
                for (const [u, etag] of now) if (etag === null) { if (u in etags) removed.push(u); delete etags[u]; }
            } else {
                if (!now) {
                    now = new Map();
                    for (const i of (await this._properties(url, ['d:getetag', 'd:resourcetype'], 1)).items) {
                        const type = i.props.find(DAV, 'resourcetype');
                        if (!(type && type.find(DAV, 'collection')) && textOf(i.props, DAV, 'getetag')) now.set(i.url, textOf(i.props, DAV, 'getetag'));
                    }
                }
                removed = Object.keys(etags).filter(function(u) { return !now.get(u); });
                for (const u of removed) delete etags[u];
            }
            const wanted = Array.from(now.keys()).filter(function(u) { return now.get(u) && (!state || etags[u] !== now.get(u)); });
            const changed = await this._multiget(url, wanted);
            for (const c of changed) etags[c.url] = c.etag || now.get(c.url);
            return { reset: !state, changed: this._read(changed), removed: removed, state: { token: token, etags: etags } };
        }

        async _put(url, text, options) {
            const o = options || {}, headers = { 'content-type': this.kind.mime + '; charset=utf-8' };
            // Nothing is written over that one has not seen.
            if (o.etag) headers['if-match'] = o.etag;
            else if (!o.overwrite) headers['if-none-match'] = '*';
            const r = await this.http.request('PUT', url, { headers: headers, body: text });
            if (r.status === 412) throw kit.error(Error, 'ERR_DAV_CHANGED', url + ' was changed by somebody else, or is there already', { status: 412 });
            if (r.status < 200 || r.status > 299) throw kit.error(Error, 'ERR_HTTP_STATUS', 'PUT ' + url + ' was answered with ' + r.status, { status: r.status });
            return { url: r.url, etag: r.headers.get('etag') || '' };
        }

        _place(collection, uid) {
            const base = collection.url || collection;
            return new URL(encodeURIComponent(uid.replace(/[^\w.@-]/g, '_')) + this.kind.ending, base.replace(/\/?$/, '/')).href;
        }

        async remove(item) {
            const r = await this.http.request('DELETE', item.url || item, item.etag ? { headers: { 'if-match': item.etag } } : {});
            if (r.status === 412) throw kit.error(Error, 'ERR_DAV_CHANGED', r.url + ' was changed by somebody else', { status: 412 });
            if (r.status !== 404 && (r.status < 200 || r.status > 299)) throw kit.error(Error, 'ERR_HTTP_STATUS', 'DELETE ' + r.url + ' was answered with ' + r.status, { status: r.status });
        }
    }

    // ── Calendars ────────────────────────────────────────────────────────────

    const stamp = function(value) { return kit.calendarTime(new Date(kit.moment(value)), 'UTC').toValue(); };

    class CalDavClient extends DavClient {
        constructor(options) { super(options, { space: CAL, prefix: 'c', type: 'calendar', data: 'calendar-data', service: 'caldav', mime: 'text/calendar', ending: '.ics' }); }

        _read(objects) {
            return objects.map(function(o) {
                let events = [];
                try {
                    events = kit.parseCalendar(o.data).events;
                } catch (e) { /* `data` has what it is */ }
                return { url: o.url, etag: o.etag, events: events, data: o.data };
            });
        }

        // [{ url, name, color, kinds: ['VEVENT', ...], readOnly, token, tag }]
        async calendars() {
            return (await this._collections(['i:calendar-color', 'c:supported-calendar-component-set'])).map(function(c) {
                const kinds = c.props.find(CAL, 'supported-calendar-component-set');
                return { url: c.url, name: c.name, color: textOf(c.props, ICAL, 'calendar-color'), readOnly: c.readOnly, token: c.token, tag: c.tag,
                         kinds: kinds ? kinds.all(CAL, 'comp').map(function(e) { return e.attributes.name; }) : ['VEVENT'] };
            });
        }

        // The objects with an event between two moments, or all of them without
        // any: [{ url, etag, events, data }]. The events come whole: lay them
        // out with their occurrences().
        async events(calendar, from, to) {
            const range = from === undefined ? '' : '<c:time-range start="' + stamp(from) + '"' + (to === undefined ? '' : ' end="' + stamp(to) + '"') + '/>';
            const inner = '<d:prop><d:getetag/><c:calendar-data/></d:prop><c:filter><c:comp-filter name="VCALENDAR"><c:comp-filter name="VEVENT">' + range +
                '</c:comp-filter></c:comp-filter></c:filter>';
            return this._read(this._objects(await this._ask('REPORT', calendar.url || calendar, body('c:calendar-query', inner), 1)));
        }

        // Writes an event: a new one, or with `item` ({ url, etag }) over that
        // version of it. Answers { url, etag }. (A server may write to those
        // invited by itself: that is the calendar's to say, not this client's.)
        put(calendar, event, item) {
            return this._put(item ? item.url : this._place(calendar, event.uid), kit.buildCalendar([event]), item);
        }

        // The time taken in a calendar, as the server reckons it.
        async busy(calendar, from, to) {
            const r = await this.http.ask('REPORT', calendar.url || calendar, {
                headers: { 'content-type': 'application/xml; charset=utf-8', depth: '1' },
                body: body('c:free-busy-query', '<c:time-range start="' + stamp(from) + '" end="' + stamp(to) + '"/>')
            });
            return kit.freeBusyOf(kit.parseCalendar(r.bytes));
        }
    }

    // ── Address books ────────────────────────────────────────────────────────

    class CardDavClient extends DavClient {
        constructor(options) { super(options, { space: CARD, prefix: 'a', type: 'addressbook', data: 'address-data', service: 'carddav', mime: 'text/vcard', ending: '.vcf' }); }

        _read(objects) {
            return objects.map(function(o) { return { url: o.url, etag: o.etag, card: kit.parseCards(o.data)[0] || null, data: o.data }; });
        }

        async addressBooks() {
            return (await this._collections([])).map(function(c) { return { url: c.url, name: c.name, readOnly: c.readOnly, token: c.token, tag: c.tag }; });
        }

        // The cards where a name, address or number has `text`, or all:
        // [{ url, etag, card, data }]
        async cards(book, text) {
            const match = text === undefined ? ['<a:prop-filter name="UID"/>', '<a:prop-filter name="FN"/>'] : ['FN', 'EMAIL', 'TEL', 'NICKNAME', 'ORG'].map(function(name) {
                return '<a:prop-filter name="' + name + '"><a:text-match collation="i;unicode-casemap" match-type="contains">' + escape(text) + '</a:text-match></a:prop-filter>';
            });
            const inner = '<d:prop><d:getetag/><a:address-data/></d:prop><a:filter test="anyof">' + match.join('') + '</a:filter>';
            return this._read(this._objects(await this._ask('REPORT', book.url || book, body('a:addressbook-query', inner), 1)));
        }

        put(book, card, item) {
            return this._put(item ? item.url : this._place(book, card.uid), String(card), item);
        }
    }

    kit.calendar.CalDavClient = CalDavClient;
    kit.calendar.CardDavClient = CardDavClient;
})();
