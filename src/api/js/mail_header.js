// Header fields: read, decoded, and written (RFC 5322, 2047, 2231, 6532).

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;

    // ── Encoded words ────────────────────────────────────────────────────────

    const WORD = /=\?([^?\s*]+)(?:\*[^?\s]*)?\?([bBqQ])\?([^?\r\n]*)\?=/g;

    function wordBytes(kind, text) {
        if (kind === 'b' || kind === 'B') return kit.decodeBase64(kit.binary(text.replace(/[^\x00-\xff]/g, '')));
        const out = [];
        for (let i = 0; i < text.length; i++) {
            const pair = text[i] === '=' ? text.slice(i + 1, i + 3) : '';
            if (/^[0-9A-Fa-f]{2}$/.test(pair)) {
                out.push(parseInt(pair, 16));
                i += 2;
            } else if (text[i] === '_') {
                out.push(32);
            } else {
                for (const b of kit.utf8(text[i])) out.push(b);
            }
        }
        return new Uint8Array(out);
    }

    // The text of a value with encoded words. Neighbours of one character set
    // are decoded together, as mailers do split a character between two.
    kit.decodeWords = function(value) {
        const text = String(value);
        if (text.indexOf('=?') < 0) return text;
        let out = '', end = 0, run = [], charset = '';
        function flush() {
            if (run.length) out += kit.decodeText(kit.concat(run), charset);
            run = [];
        }
        WORD.lastIndex = 0;
        for (let m = WORD.exec(text); m; m = WORD.exec(text)) {
            const between = text.slice(end, m.index);
            const set = m[1].toLowerCase();
            if (between.trim() || !run.length) {
                flush();
                out += between;
            } else if (set !== charset) {
                flush();
            }
            charset = set;
            run.push(wordBytes(m[2], m[3]));
            end = m.index + m[0].length;
        }
        flush();
        return out + text.slice(end);
    };

    function encodeRun(text) {
        const bytes = kit.utf8(text);
        let plain = 0;
        for (const b of bytes) if ((b >= 48 && b <= 57) || (b >= 65 && b <= 90) || (b >= 97 && b <= 122) || b === 32) plain++;
        const quoted = plain * 3 > bytes.length;
        const words = [];
        let part = '', size = 0;
        function flush() {
            if (part) words.push(quoted ? '=?utf-8?Q?' + part + '?=' : '=?utf-8?B?' + kit.base64(kit.utf8(part)) + '?=');
            part = '';
            size = 0;
        }
        for (const ch of text) {        // whole characters in each word
            const own = kit.utf8(ch);
            let symbol = ch, cost = own.length;
            if (quoted) {
                symbol = '';
                for (const b of own) {
                    const c = String.fromCharCode(b);
                    symbol += b === 32 ? '_' : /[A-Za-z0-9!*+\/-]/.test(c) ? c : '=' + kit.pad(b.toString(16).toUpperCase());
                }
                cost = symbol.length;
            }
            if (size + cost > (quoted ? 60 : 45)) flush();
            part += symbol;
            size += cost;
        }
        flush();
        return words.join(' ');
    }

    // Text as an unstructured value, or a phrase, may hold it. A line break in
    // it would begin another field, so there is none.
    kit.encodeWords = function(value) {
        const text = String(value).replace(/[\r\n\0]+/g, ' ');
        if (kit.isAscii(text) && text.indexOf('=?') < 0 && !/[\x01-\x08\x0b-\x1f]/.test(text)) return text;
        const parts = text.split(/([ \t]+)/);
        const odd = function(word) { return !kit.isAscii(word) || word.indexOf('=?') >= 0 || /[\x01-\x1f]/.test(word); };
        let out = '';
        for (let i = 0; i < parts.length; i += 2) {
            if (i) out += parts[i - 1];
            if (!odd(parts[i])) { out += parts[i]; continue; }
            // Blanks between encoded words are not text, so they go inside.
            let run = parts[i];
            while (i + 2 < parts.length && odd(parts[i + 2])) {
                run += parts[i + 1] + parts[i + 2];
                i += 2;
            }
            out += encodeRun(run);
        }
        return out;
    };

    // `name: value` in lines of at most 78 where the value has blanks to break at.
    kit.foldHeader = function(name, value) {
        let line = name + ':', out = '';
        for (const word of String(value).replace(/[\r\n]+[ \t]*/g, ' ').split(/ (?=[^ ])/)) {
            if (line.length + 1 + word.length > 78 && line !== name + ':') {
                out += line + '\r\n';
                line = ' ' + word;
            } else {
                line += ' ' + word;
            }
        }
        return out + line + '\r\n';
    };

    // ── Addresses ────────────────────────────────────────────────────────────

    // What is between text[i], an opening mark, and its close: [text, after].
    function quotedAt(text, i) {
        let out = '';
        for (i++; i < text.length && text[i] !== '"'; i++) {
            if (text[i] === '\\' && i + 1 < text.length) i++;
            out += text[i];
        }
        return [out, i + 1];
    }

    function commentAt(text, i) {
        let out = '', depth = 1;
        for (i++; i < text.length; i++) {
            if (text[i] === '\\' && i + 1 < text.length) i++;
            else if (text[i] === '(') depth++;
            else if (text[i] === ')' && --depth === 0) break;
            out += text[i];
        }
        return [out, i + 1];
    }

    const ATOM = /^[A-Za-z0-9!#$%&'*+\/=?^_`{|}~.\u0080-\uffff-]+$/;

    // [{ name, address }], groups as { name, group: [...] }.
    kit.parseAddresses = function(value) {
        const text = String(value || '').replace(/\r?\n[ \t]*/g, ' ');
        const out = [];
        let group = null, tokens = [], angle = null, comment = '', space = false;

        function flush() {
            const name = tokens.map(function(t, k) { return (k && t.space ? ' ' : '') + t.text; }).join('');
            let address = angle;
            if (address === null) {
                address = tokens.map(function(t) { return t.quoted && !ATOM.test(t.text) ? JSON.stringify(t.text) : t.text; }).join('');
            }
            const into = group ? group.group : out;
            const before = into[into.length - 1];
            if (address || name) {
                const entry = { name: kit.decodeWords(angle === null ? comment : name || comment).trim(), address: address };
                // `Last, First <a@b>` with its comma unquoted is one person.
                if (angle !== null && before && before.bare && before.address.indexOf('@') < 0) {
                    into.pop();
                    entry.name = kit.decodeWords(before.bare + ', ' + name).trim();
                }
                if (angle === null) Object.defineProperty(entry, 'bare', { value: name });
                into.push(entry);
            }
            tokens = [];
            angle = null;
            comment = '';
            space = false;
        }

        for (let i = 0; i < text.length;) {
            const c = text[i];
            if (c === ' ' || c === '\t') {
                space = true;
                i++;
            } else if (c === '"') {
                const [inner, after] = quotedAt(text, i);
                tokens.push({ text: inner, quoted: true, space: space });
                space = false;
                i = after;
            } else if (c === '(') {
                const [inner, after] = commentAt(text, i);
                comment = comment || inner;
                i = after;
            } else if (c === '<') {
                let end = i + 1, quote = false;
                while (end < text.length && (quote || text[end] !== '>')) {
                    if (text[end] === '"') quote = !quote;
                    else if (quote && text[end] === '\\') end++;
                    end++;
                }
                angle = text.slice(i + 1, end).trim().replace(/^@[^:"]*:/, '');
                if (angle.indexOf('"') < 0) angle = angle.replace(/\s+/g, '');
                i = end + 1;
            } else if (c === ',' || c === ';') {
                flush();
                if (c === ';' && group) group = null;
                i++;
            } else if (c === ':' && !group && angle === null) {
                group = { name: kit.decodeWords(tokens.map(function(t, k) { return (k && t.space ? ' ' : '') + t.text; }).join('')), group: [] };
                out.push(group);
                tokens = [];
                space = false;
                i++;
            } else {
                let end = i;
                while (end < text.length && !/[ \t"(<,;:]/.test(text[end])) {
                    if (text[end] === '[') while (end + 1 < text.length && text[end] !== ']') end++;
                    end++;
                }
                if (end === i) end++;
                const last = tokens[tokens.length - 1], piece = text.slice(i, end);
                if (last && !space && !last.quoted) last.text += piece;
                else tokens.push({ text: piece, quoted: false, space: space });
                space = false;
                i = end;
            }
        }
        flush();
        return out;
    };

    // Every mailbox, those in groups too.
    kit.mailboxes = function(list) {
        const out = [];
        for (const a of list || []) {
            if (a.group) out.push.apply(out, a.group);
            else out.push(a);
        }
        return out;
    };

    // What build() and the clients take: a string of addresses, one entry, or
    // a list of either.
    kit.addressList = function(value) {
        if (value === undefined || value === null || value === '') return [];
        if (typeof value === 'string') return kit.parseAddresses(value);
        if (Array.isArray(value)) return [].concat.apply([], value.map(kit.addressList));
        if (value.group) return [{ name: String(value.name || ''), group: kit.addressList(value.group) }];
        return [{ name: String(value.name || ''), address: String(value.address || '') }];
    };

    // The address as it goes on the wire: a domain in Punycode, and nothing
    // that would end it early.
    kit.wireAddress = function(address) {
        const text = String(address).trim();
        const at = text.lastIndexOf('@');
        const local = at < 0 ? text : text.slice(0, at);
        let domain = at < 0 ? '' : text.slice(at + 1);
        const quoted = /^"(?:[^"\\\r\n]|\\[^\r\n])*"$/.test(local);
        if (!local || (!quoted && !ATOM.test(local)) || (at >= 0 && !domain) || /[\s<>,;:"()\\\0]/.test(domain.replace(/^\[.*\]$/, ''))) {
            throw kit.error(TypeError, 'ERR_MAIL_ADDRESS', 'not a mail address: ' + JSON.stringify(text));
        }
        if (domain && !kit.isAscii(domain)) domain = new URL('http://' + domain + '/').hostname;
        return at < 0 ? local : local + '@' + domain;
    };

    kit.formatAddress = function(entry) {
        if (entry.group) {
            return kit.encodeWords(entry.name) + ': ' + entry.group.map(kit.formatAddress).join(', ') + ';';
        }
        const address = kit.wireAddress(entry.address);
        const name = String(entry.name || '').replace(/[\r\n\0]+/g, ' ').trim();
        if (!name) return address;
        if (!kit.isAscii(name) || name.indexOf('=?') >= 0) return kit.encodeWords(name) + ' <' + address + '>';
        const phrase = /^[A-Za-z0-9!#$%&'*+\/=?^_`{|}~ -]+$/.test(name) ? name : '"' + name.replace(/["\\]/g, '\\$&') + '"';
        return phrase + ' <' + address + '>';
    };

    // ── Values with parameters ───────────────────────────────────────────────

    function percentBytes(text) {
        const out = [];
        for (let i = 0; i < text.length; i++) {
            const pair = text[i] === '%' ? text.slice(i + 1, i + 3) : '';
            if (/^[0-9A-Fa-f]{2}$/.test(pair)) {
                out.push(parseInt(pair, 16));
                i += 2;
            } else {
                for (const b of kit.utf8(text[i])) out.push(b);
            }
        }
        return new Uint8Array(out);
    }

    // `text/plain; charset=utf-8` as { value, params }, with parameters in
    // pieces and in other character sets put together (RFC 2231).
    kit.parseParams = function(header) {
        const text = String(header || '').replace(/\r?\n[ \t]*/g, ' ');
        const fields = [];
        let piece = '', quoted = false, equals = -1;
        function flush() {
            fields.push({ text: piece, quoted: quoted, equals: equals });
            piece = '';
            quoted = false;
            equals = -1;
        }
        for (let i = 0; i < text.length;) {
            if (text[i] === '"' && (equals >= 0 && !piece.slice(equals + 1).trim())) {
                const [inner, after] = quotedAt(text, i);
                piece = piece.slice(0, equals + 1) + inner;
                quoted = true;
                i = after;
            } else if (text[i] === '(' && !quoted && !/\S$/.test(piece)) {
                i = commentAt(text, i)[1];
            } else if (text[i] === ';') {
                flush();
                i++;
            } else {
                if (text[i] === '=' && equals < 0) equals = piece.length;
                if (!quoted || text[i] !== ' ') piece += text[i];
                i++;
            }
        }
        flush();

        const params = {}, split = {};
        for (const field of fields.slice(1)) {
            if (field.equals < 0) continue;
            const name = field.text.slice(0, field.equals).trim().toLowerCase();
            const value = field.quoted ? field.text.slice(field.equals + 1) : field.text.slice(field.equals + 1).trim();
            const m = /^([^*]+)(?:\*(\d+))?(\*)?$/.exec(name);
            if (!m) continue;
            if (m[2] === undefined && !m[3]) {
                if (!(name in params)) params[name] = kit.decodeWords(value);
            } else {
                (split[m[1]] = split[m[1]] || []).push({ index: +(m[2] || 0), encoded: !!m[3], value: value });
            }
        }
        for (const name of Object.keys(split)) {
            let charset = '';
            const bytes = split[name].sort(function(a, b) { return a.index - b.index; }).map(function(p, k) {
                let value = p.value;
                if (k === 0 && p.encoded) {
                    const m = /^([^']*)'[^']*'([\s\S]*)$/.exec(value);
                    if (m) {
                        charset = m[1];
                        value = m[2];
                    }
                }
                return p.encoded ? percentBytes(value) : kit.utf8(value);
            });
            params[name] = kit.decodeText(kit.concat(bytes), charset);
        }
        return { value: fields[0].text.trim(), params: params };
    };

    kit.formatParams = function(value, params) {
        let out = String(value);
        for (const name of Object.keys(params || {})) {
            if (params[name] === undefined || params[name] === null) continue;
            const text = String(params[name]).replace(/[\r\n\0]+/g, ' ');
            if (kit.isAscii(text) && text.length < 65) {
                out += '; ' + name + '=' + (/^[A-Za-z0-9!#$&+.^_`|~-]+$/.test(text) ? text : '"' + text.replace(/["\\]/g, '\\$&') + '"');
                continue;
            }
            const pieces = ["utf-8''"];
            for (const ch of text) {
                let symbol = '';
                for (const b of kit.utf8(ch)) {
                    const c = String.fromCharCode(b);
                    symbol += /[A-Za-z0-9._-]/.test(c) ? c : '%' + kit.pad(b.toString(16).toUpperCase());
                }
                if (pieces[pieces.length - 1].length + symbol.length > 60) pieces.push('');
                pieces[pieces.length - 1] += symbol;
            }
            if (pieces.length === 1) out += '; ' + name + '*=' + pieces[0];
            else pieces.forEach(function(p, i) { out += '; ' + name + '*' + i + '*=' + p; });
        }
        return out;
    };

    // ── Dates and message ids ────────────────────────────────────────────────

    const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
    const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const ZONES = { ut: 0, utc: 0, gmt: 0, z: 0, est: -300, edt: -240, cst: -360, cdt: -300, mst: -420, mdt: -360, pst: -480, pdt: -420 };

    // The Date of a Date field, or null.
    kit.parseDate = function(value) {
        const text = kit.stripComments(String(value || ''));
        const m = /(\d{1,2})[ -]+([A-Za-z]{3})[A-Za-z]*[ -]+(\d{2,4})[ ,]+(\d{1,2})[:.](\d{2})(?:[:.](\d{2}))?(?:\.\d+)?\s*(?:([+-])(\d{2}):?(\d{2})|([A-Za-z]+))?/.exec(text);
        if (!m) return null;
        const month = MONTHS.indexOf(m[2].toLowerCase());
        if (month < 0) return null;
        let year = +m[3];
        if (m[3].length < 4) year += year < 50 ? 2000 : 1900;
        let offset = 0;
        if (m[7]) offset = (m[7] === '-' ? -1 : 1) * (+m[8] * 60 + +m[9]);
        else if (m[10]) offset = ZONES[m[10].toLowerCase()] || 0;
        const ms = Date.UTC(year, month, +m[1], +m[4], +m[5], +(m[6] || 0)) - offset * 60000;
        return isNaN(ms) ? null : new Date(ms);
    };

    kit.stripComments = function(text) {
        if (text.indexOf('(') < 0) return text;
        let out = '';
        for (let i = 0; i < text.length;) {
            if (text[i] === '(') i = commentAt(text, i)[1];
            else if (text[i] === '"') {
                const after = quotedAt(text, i)[1];
                out += text.slice(i, after);
                i = after;
            } else out += text[i++];
        }
        return out;
    };

    kit.formatDate = function(date, offsetMinutes) {
        const offset = offsetMinutes === undefined ? -date.getTimezoneOffset() : offsetMinutes;
        const local = new Date(date.getTime() + offset * 60000);
        const month = MONTHS[local.getUTCMonth()];
        const size = Math.abs(offset);
        return DAYS[local.getUTCDay()] + ', ' + kit.pad(local.getUTCDate()) + ' ' + month[0].toUpperCase() + month.slice(1) + ' ' +
            local.getUTCFullYear() + ' ' + kit.pad(local.getUTCHours()) + ':' + kit.pad(local.getUTCMinutes()) + ':' +
            kit.pad(local.getUTCSeconds()) + ' ' + (offset < 0 ? '-' : '+') + kit.pad(Math.floor(size / 60)) + kit.pad(size % 60);
    };

    // The ids of a References, In-Reply-To or Message-ID field, in brackets.
    kit.parseIds = function(value) {
        const text = String(value || '');
        const ids = text.match(/<[^<>\s]+>/g);
        if (ids) return ids;
        const bare = text.trim();
        return /^[^\s<>]+@[^\s<>]+$/.test(bare) ? ['<' + bare + '>'] : [];
    };

    // ── The fields of a message ──────────────────────────────────────────────

    // In order, each { name, value }: the value unfolded, not decoded.
    kit.MailHeaders = class MailHeaders {
        constructor(fields) { this.fields = fields || []; }
        // The first field of that name, or null.
        get(name) {
            const key = String(name).toLowerCase();
            for (const f of this.fields) if (f.name.toLowerCase() === key) return f.value;
            return null;
        }
        getAll(name) {
            const key = String(name).toLowerCase();
            return this.fields.filter(function(f) { return f.name.toLowerCase() === key; }).map(function(f) { return f.value; });
        }
        has(name) { return this.get(name) !== null; }
        // As text, encoded words decoded; '' without the field.
        text(name) { return kit.decodeWords(this.get(name) || '').trim(); }
        addresses(name) { return kit.parseAddresses(this.getAll(name).join(', ')); }
        params(name) { return kit.parseParams(this.get(name)); }
        *[Symbol.iterator]() {
            for (const f of this.fields) yield [f.name, f.value];
        }
    };

    const FIELD = /^([!-9;-~]+)[ \t]*:([\s\S]*)$/;

    // The fields at `from` in `bytes`, and where the body begins.
    kit.parseHeaders = function(bytes, from, to) {
        const fields = [], defects = [];
        let at = from, start = from;
        function close(end) {
            if (end <= start) return true;
            const text = kit.decodeText(bytes.subarray(start, end), '');
            const m = FIELD.exec(text.replace(/\r?\n$/, ''));
            if (!m) return false;
            fields.push({ name: m[1], value: m[2].replace(/\r?\n(?=[ \t])/g, '').trim() });
            return true;
        }
        while (at < to) {
            let end = bytes.indexOf(10, at);
            end = end < 0 || end >= to ? to : end + 1;
            const blank = end - at === 1 && bytes[at] === 10 || end - at === 2 && bytes[at] === 13 && bytes[at + 1] === 10;
            const folded = !blank && at > start && (bytes[at] === 32 || bytes[at] === 9);
            if (folded) {
                at = end;
                continue;
            }
            if (!close(at)) {
                if (fields.length || start > from) {
                    // A line that is no field: the body, its blank line lost.
                    defects.push('no blank line before the body');
                    return { headers: new kit.MailHeaders(fields), body: start, defects: defects };
                }
                if (kit.latin1(bytes, start, Math.min(start + 5, at)) !== 'From ') {
                    defects.push('no header');
                    return { headers: new kit.MailHeaders(fields), body: from, defects: defects };
                }
            }
            start = at;
            if (blank) return { headers: new kit.MailHeaders(fields), body: end, defects: defects };
            at = end;
        }
        if (!close(to)) return { headers: new kit.MailHeaders(fields), body: start, defects: ['no blank line before the body'] };
        return { headers: new kit.MailHeaders(fields), body: to, defects: defects };
    };
})();
