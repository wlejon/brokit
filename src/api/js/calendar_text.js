// The lines iCalendar and vCard share: `NAME;PARAM=value:value`, folded, in
// components (RFC 5545, 6350, 6868, and vCard 2.1's own ways).

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;

    // One line: { group, name, params, value }. `params` has each parameter in
    // capitals with a list of its values; `value` is as it is written.
    kit.Property = class Property {
        constructor(name, value, params, group) {
            this.name = name;
            this.value = value;
            this.params = params || {};
            this.group = group || '';
        }
        param(name) {
            const v = this.params[name.toUpperCase()];
            return v && v.length ? v[0] : '';
        }
        // As text: the escapes of a TEXT value undone.
        get text() { return kit.unescapeText(this.value); }
    };

    // BEGIN:name ... END:name
    kit.Component = class Component {
        constructor(name) {
            this.name = name;
            this.properties = [];
            this.components = [];
        }
        // The first property of that name, or null.
        get(name) {
            const key = name.toUpperCase();
            return this.properties.find(function(p) { return p.name === key; }) || null;
        }
        all(name) {
            const key = name.toUpperCase();
            return this.properties.filter(function(p) { return p.name === key; });
        }
        text(name) {
            const p = this.get(name);
            return p ? p.text : '';
        }
        children(name) {
            const key = name.toUpperCase();
            return this.components.filter(function(c) { return c.name === key; });
        }
        add(name, value, params) {
            this.properties.push(new kit.Property(name.toUpperCase(), String(value), params));
            return this;
        }
        // In place of every property of that name; none for an undefined value.
        set(name, value, params) {
            const key = name.toUpperCase();
            this.properties = this.properties.filter(function(p) { return p.name !== key; });
            return value === undefined || value === null ? this : this.add(name, value, params);
        }
        clone() {
            const out = new Component(this.name);
            out.properties = this.properties.map(function(p) { return new kit.Property(p.name, p.value, Object.assign({}, p.params), p.group); });
            out.components = this.components.map(function(c) { return c.clone(); });
            return out;
        }
    };

    kit.escapeText = function(text) {
        return String(text).replace(/\\/g, '\\\\').replace(/\r\n|\r|\n/g, '\\n').replace(/[;,]/g, '\\$&').replace(/[\x00-\x08\x0b-\x1f]/g, '');
    };

    kit.unescapeText = function(value) {
        return value.indexOf('\\') < 0 ? value : value.replace(/\\([\s\S])/g, function(whole, c) { return c === 'n' || c === 'N' ? '\n' : c; });
    };

    // A value split at `mark`, where that is not escaped; the pieces unescaped.
    kit.splitText = function(value, mark) {
        const out = [];
        let from = 0;
        for (let i = 0; i <= value.length; i++) {
            if (i < value.length && value[i] === '\\') { i++; continue; }
            if (i >= value.length || value[i] === mark) {
                out.push(kit.unescapeText(value.slice(from, i)));
                from = i + 1;
            }
        }
        return out;
    };

    // ── Reading ──────────────────────────────────────────────────────────────

    function parseLine(line) {
        const m = /^(?:([A-Za-z0-9-]+)\.)?([A-Za-z0-9_\/-]+)/.exec(line);
        if (!m) return null;
        const params = {};
        let i = m[0].length;
        while (line[i] === ';') {
            let end = i + 1;
            while (end < line.length && !/[=;:]/.test(line[end])) end++;
            const name = line.slice(i + 1, end).trim().toUpperCase();
            const values = [];
            i = end;
            if (line[i] === '=') {
                do {
                    i++;
                    let value;
                    if (line[i] === '"') {
                        const close = line.indexOf('"', i + 1);
                        if (close < 0) return null;
                        value = line.slice(i + 1, close);
                        i = close + 1;
                    } else {
                        const from = i;
                        while (i < line.length && !/[,;:]/.test(line[i])) i++;
                        value = line.slice(from, i);
                    }
                    values.push(value.replace(/\^([n'^])/g, function(whole, c) { return c === 'n' ? '\n' : c === '\'' ? '"' : '^'; }));
                } while (line[i] === ',');
                (params[name] = params[name] || []).push.apply(params[name], values);
            } else if (name) {
                // (vCard 2.1: TEL;HOME;VOICE:...)
                if (/^(QUOTED-PRINTABLE|BASE64|B)$/.test(name)) params.ENCODING = [name];
                else (params.TYPE = params.TYPE || []).push(name.toLowerCase());
            }
        }
        if (line[i] !== ':') return null;
        return new kit.Property(m[2].toUpperCase(), line.slice(i + 1), params, m[1]);
    }

    // The components of a file, those within others in their `components`.
    // What cannot be read is passed over.
    kit.parseComponents = function(data) {
        const bytes = typeof data === 'string' ? kit.utf8(data) : kit.bytesOf(data, 'the file');
        // Unfolded as bytes: old programs fold in the middle of a character.
        const raw = kit.latin1(bytes).replace(/^\xef\xbb\xbf/, '').replace(/(?:\r\n|\n|\r)[ \t]/g, '');
        const lines = raw.split(/\r\n|\n|\r/);
        const roots = [], open = [];
        for (let i = 0; i < lines.length; i++) {
            let line = lines[i];
            if (!line) continue;
            // (Quoted-printable has line breaks of its own.)
            if (/^[^:]*;(?:ENCODING=)?QUOTED-PRINTABLE[;:]/i.test(line)) {
                while (/=$/.test(line) && i + 1 < lines.length) line = line.slice(0, -1) + lines[++i];
            }
            const p = parseLine(/[\x80-\xff]/.test(line) ? kit.decodeText(kit.binary(line), '') : line);
            if (!p) continue;
            if (/^QUOTED-PRINTABLE$/i.test(p.param('ENCODING'))) {
                const text = kit.decodeText(kit.decodeQuotedPrintable(kit.utf8(p.value)), p.param('CHARSET'));
                // (Of a list of fields each is escaped apart from its marks.)
                p.value = text.replace(/\r\n|\r|\n/g, '\\n');
                delete p.params.ENCODING;
                delete p.params.CHARSET;
            }
            if (p.name === 'BEGIN') {
                const c = new kit.Component(p.value.trim().toUpperCase());
                if (open.length) open[open.length - 1].components.push(c);
                else roots.push(c);
                open.push(c);
            } else if (p.name === 'END') {
                const at = open.map(function(c) { return c.name; }).lastIndexOf(p.value.trim().toUpperCase());
                if (at >= 0) open.length = at;
            } else if (open.length) {
                open[open.length - 1].properties.push(p);
            }
        }
        return roots;
    };

    // ── Writing ──────────────────────────────────────────────────────────────

    // Lines of at most 75 bytes, never broken within a character.
    kit.foldLine = function(line) {
        if (line.length <= 75 && kit.isAscii(line)) return line + '\r\n';
        let out = '', size = 0;
        for (const ch of line) {
            const code = ch.codePointAt(0);
            const own = code < 0x80 ? 1 : code < 0x800 ? 2 : code < 0x10000 ? 3 : 4;
            if (size + own > 75) {
                out += '\r\n ';
                size = 1;
            }
            out += ch;
            size += own;
        }
        return out + '\r\n';
    };

    function formatParam(value) {
        const text = String(value).replace(/\^/g, '^^').replace(/\r\n|\r|\n/g, '^n').replace(/"/g, '^\'').replace(/[\x00-\x08\x0a-\x1f]/g, '');
        return /[,;:]/.test(text) || text === '' ? '"' + text + '"' : text;
    }

    kit.formatProperty = function(p) {
        if (!/^[A-Z0-9_\/-]+$/i.test(p.name)) throw kit.error(TypeError, 'ERR_CALENDAR_NAME', 'not the name of a property: ' + JSON.stringify(p.name));
        let line = (p.group ? p.group + '.' : '') + p.name;
        for (const name of Object.keys(p.params)) {
            const values = [].concat(p.params[name]).filter(function(v) { return v !== undefined && v !== null; });
            if (values.length) line += ';' + name + '=' + values.map(formatParam).join(',');
        }
        // (A line break here would begin another property.)
        return kit.foldLine(line + ':' + String(p.value).replace(/\r\n|\r|\n/g, '\\n'));
    };

    kit.formatComponent = function(c) {
        let out = 'BEGIN:' + c.name + '\r\n';
        for (const p of c.properties) out += kit.formatProperty(p);
        for (const inner of c.components) out += kit.formatComponent(inner);
        return out + 'END:' + c.name + '\r\n';
    };
})();
