// Contacts: vCard 2.1, 3.0 and 4.0 read, 3.0 and 4.0 written (RFC 2426, 6350).

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const IMAGES = { jpeg: 'image/jpeg', jpg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp' };

    // ['home', 'cell'], without what is no kind.
    const kindsOf = function(p) {
        return [].concat.apply([], (p.params.TYPE || []).map(function(t) { return t.toLowerCase().split(','); }))
            .filter(function(t) { return t && t !== 'pref' && t !== 'internet'; });
    };
    const preferred = function(p) { return p.param('PREF') === '1' || (p.params.TYPE || []).some(function(t) { return /(^|,)pref(,|$)/i.test(t); }); };

    // One contact. `component` has all of it, for what has no name here.
    class Card {
        constructor(component) { this.component = component; }
        get uid() { return this.component.text('UID'); }
        get version() { return this.component.text('VERSION'); }
        get name() {
            const n = this.parts;
            return this.component.text('FN') || [n.prefix, n.given, n.middle, n.family, n.suffix].filter(Boolean).join(' ') || this.organization;
        }
        get parts() {
            const p = this.component.get('N'), v = p ? kit.splitText(p.value, ';') : [];
            return { family: v[0] || '', given: v[1] || '', middle: v[2] || '', prefix: v[3] || '', suffix: v[4] || '' };
        }
        get nicknames() { return this._list('NICKNAME'); }
        get categories() { return this._list('CATEGORIES'); }
        _list(name) { return [].concat.apply([], this.component.all(name).map(function(p) { return kit.splitText(p.value, ','); })).filter(Boolean); }
        get organization() {
            const p = this.component.get('ORG');
            return p ? kit.splitText(p.value, ';').filter(Boolean).join(', ') : '';
        }
        get title() { return this.component.text('TITLE'); }
        get note() { return this.component.text('NOTE'); }
        // '1985-04-12', '--04-12' without the year, or as it is written.
        get birthday() {
            const v = this.component.text('BDAY').trim(), m = /^(\d{4}|--)-?(\d{2})-?(\d{2})/.exec(v);
            return m ? (m[1] === '--' ? '--' : m[1] + '-') + m[2] + '-' + m[3] : v;
        }
        // [{ address, kinds, preferred, label }], the preferred first
        get emails() { return this._values('EMAIL', 'address'); }
        get phones() { return this._values('TEL', 'number'); }
        get urls() { return this._values('URL', 'url'); }
        _values(name, key) {
            const self = this;
            return this.component.all(name).map(function(p) {
                const label = p.group && self.component.all('X-ABLABEL').find(function(l) { return l.group.toLowerCase() === p.group.toLowerCase(); });
                return { [key]: p.text.trim().replace(/^(mailto|tel):/i, ''), kinds: kindsOf(p), preferred: preferred(p),
                         label: label ? label.text.replace(/^_\$!<(.*)>!\$_$/, '$1') : '' };
            }).sort(function(a, b) { return b.preferred - a.preferred; });
        }
        // [{ street, city, region, code, country, box, extra, kinds, preferred }]
        get addresses() {
            return this.component.all('ADR').map(function(p) {
                const v = kit.splitText(p.value, ';');
                return { box: v[0] || '', extra: v[1] || '', street: v[2] || '', city: v[3] || '', region: v[4] || '', code: v[5] || '', country: v[6] || '',
                         kinds: kindsOf(p), preferred: preferred(p) };
            });
        }
        // { type, bytes } of a picture within, { url } of one elsewhere, or null
        get photo() {
            const p = this.component.get('PHOTO');
            if (!p) return null;
            const data = /^data:([^;,]*)((?:;[^,]*)?),([\s\S]*)$/i.exec(p.value);
            if (data) {
                const bytes = /;base64/i.test(data[2]) ? kit.decodeBase64(kit.binary(data[3].replace(/[^\x00-\x7f]/g, ''))) : kit.utf8(decodeURIComponent(data[3]));
                return { type: data[1], bytes: bytes };
            }
            if (/^(b|base64)$/i.test(p.param('ENCODING'))) {
                return { type: IMAGES[p.param('TYPE').toLowerCase()] || 'image/jpeg', bytes: kit.decodeBase64(kit.binary(p.value.replace(/[^\x00-\x7f]/g, ''))) };
            }
            return { url: p.value };
        }
        // The people of a group: 'urn:uuid:...' or 'mailto:...'.
        get members() { return this.component.all('MEMBER').concat(this.component.all('X-ADDRESSBOOKSERVER-MEMBER')).map(function(p) { return p.value; }); }
        get isGroup() { return /^group$/i.test(this.component.text('KIND') || this.component.text('X-ADDRESSBOOKSERVER-KIND')); }

        // The contact with some options of calendar.card() changed.
        with(options) {
            const c = this.component.clone();
            describe(c, options);
            return new Card(c);
        }
        toString() { return kit.formatComponent(this.component); }
    }

    function typed(c, name, list, key) {
        const v4 = c.text('VERSION') === '4.0';
        c.set(name, null);
        for (const item of [].concat(list || [])) {
            const v = typeof item === 'string' ? { [key]: item } : item, types = [].concat(v.kinds || []);
            const params = {};
            if (v.preferred && !v4) types.push('pref');
            if (types.length) params.TYPE = types;
            if (v.preferred && v4) params.PREF = ['1'];
            const value = name === 'ADR' ? [v.box, v.extra, v.street, v.city, v.region, v.code, v.country].map(function(x) { return kit.escapeText(x || ''); }).join(';')
                : name === 'URL' ? String(v[key]) : kit.escapeText(v[key]);
            c.properties.push(new kit.Property(name, value, params));
        }
    }

    function describe(c, o) {
        const v4 = c.text('VERSION') === '4.0';
        if (o.parts) {
            const n = o.parts;
            c.set('N', [n.family, n.given, n.middle, n.prefix, n.suffix].map(function(x) { return kit.escapeText(x || ''); }).join(';'));
        }
        if (o.name !== undefined) c.set('FN', kit.escapeText(o.name));
        else if (!c.get('FN')) c.set('FN', kit.escapeText(new Card(c).name || (o.emails && kit.mailboxes(kit.addressList(o.emails))[0] || {}).address || ''));
        if (!c.get('N')) {
            // (3.0 wants one. The last word is taken for the family's.)
            const words = c.text('FN').split(' ');
            c.set('N', [words.length > 1 ? words.pop() : '', words.join(' '), '', '', ''].map(kit.escapeText).join(';'));
        }
        const texts = { title: 'TITLE', note: 'NOTE', birthday: 'BDAY' };
        for (const key of Object.keys(texts)) if (o[key] !== undefined) c.set(texts[key], o[key] ? kit.escapeText(o[key]) : null);
        if (o.organization !== undefined) c.set('ORG', o.organization ? [].concat(o.organization).map(kit.escapeText).join(';') : null);
        if (o.nicknames !== undefined) c.set('NICKNAME', o.nicknames && o.nicknames.length ? [].concat(o.nicknames).map(kit.escapeText).join(',') : null);
        if (o.categories !== undefined) c.set('CATEGORIES', o.categories && o.categories.length ? [].concat(o.categories).map(kit.escapeText).join(',') : null);
        if (o.emails !== undefined) typed(c, 'EMAIL', o.emails, 'address');
        if (o.phones !== undefined) typed(c, 'TEL', o.phones, 'number');
        if (o.urls !== undefined) typed(c, 'URL', o.urls, 'url');
        if (o.addresses !== undefined) typed(c, 'ADR', o.addresses, 'street');
        if (o.photo !== undefined) {
            c.set('PHOTO', null);
            if (o.photo) {
                const text = o.photo.url ? '' : kit.base64(kit.bytesOf(o.photo.bytes, 'the photo')), type = o.photo.type || 'image/jpeg';
                if (o.photo.url) c.add('PHOTO', o.photo.url, { VALUE: ['uri'] });
                else if (v4) c.add('PHOTO', 'data:' + type + ';base64,' + text);
                else c.add('PHOTO', text, { ENCODING: ['b'], TYPE: [type.replace(/^image\//, '').toUpperCase()] });
            }
        }
        c.set('REV', new Date().toISOString().slice(0, 19).replace(/[-:]/g, '') + 'Z');
    }

    // A contact of one's own: { name, parts, emails, phones, addresses, urls,
    // organization, title, note, birthday, nicknames, categories, photo, uid,
    // version ('3.0', or '4.0') }.
    kit.makeCard = function(options) {
        const o = options || {};
        const c = new kit.Component('VCARD').add('VERSION', o.version === '4.0' ? '4.0' : '3.0').add('UID', kit.escapeText(o.uid || kit.random(16)));
        describe(c, o);
        return new Card(c);
    };

    kit.parseCards = function(data) {
        return kit.parseComponents(data).filter(function(c) { return c.name === 'VCARD'; }).map(function(c) { return new Card(c); });
    };

    kit.Card = Card;
    kit.calendar.Card = Card;
    kit.calendar.card = kit.makeCard;
    kit.calendar.parseCards = kit.parseCards;
    kit.calendar.buildCards = function(cards) { return [].concat(cards).map(String).join(''); };
})();
