// Bytes and text for the mail and calendar modules: the transfer encodings,
// character sets as mail names them, and a buffer that grows.
//
// `kit` (globalThis.__brokit_pim) is where the files of the two modules leave
// what they share.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim || (globalThis.__brokit_pim = {});
    const encoder = new TextEncoder();
    const CR = 13, LF = 10, EQ = 61, SPACE = 32, TAB = 9;

    kit.error = function(Ctor, code, message, more) {
        const e = new Ctor(message);
        e.code = code;
        if (more) Object.assign(e, more);
        return e;
    };

    kit.utf8 = function(text) { return encoder.encode(String(text)); };

    // One character for each byte.
    kit.latin1 = function(bytes, from, to) {
        const end = to === undefined ? bytes.length : to;
        let out = '';
        for (let i = from || 0; i < end; i += 8192) {
            out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + 8192, end)));
        }
        return out;
    };

    // One byte for each character, which must be below 256.
    kit.binary = function(text) {
        const out = new Uint8Array(text.length);
        for (let i = 0; i < text.length; i++) out[i] = text.charCodeAt(i);
        return out;
    };

    kit.isAscii = function(text) {
        for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 126) return false;
        return true;
    };

    // A string's UTF-8, or the bytes of a buffer or a view.
    kit.bytesOf = function(data, what) {
        if (typeof data === 'string') return kit.utf8(data);
        if (data instanceof Uint8Array) return data;
        if (data instanceof ArrayBuffer) return new Uint8Array(data);
        if (ArrayBuffer.isView(data)) return new Uint8Array(data.buffer, data.byteOffset, data.byteLength);
        throw new TypeError((what || 'the data') + ' must be a string, an ArrayBuffer or a view of one');
    };

    kit.concat = function(list) {
        let size = 0;
        for (const part of list) size += part.length;
        const out = new Uint8Array(size);
        let at = 0;
        for (const part of list) {
            out.set(part, at);
            at += part.length;
        }
        return out;
    };

    // ── Character sets ───────────────────────────────────────────────────────

    // Names mail uses that the Encoding Standard has no label for.
    const ALIASES = {
        'cp932': 'shift_jis', 'ms932': 'shift_jis', 'cp936': 'gbk', 'ms936': 'gbk', 'cp949': 'euc-kr', 'ks_c_5601': 'euc-kr',
        'cp950': 'big5', 'x-gbk': 'gbk', 'hz-gb-2312': 'gbk', 'iso-2022-jp-1': 'iso-2022-jp', 'iso-2022-jp-2': 'iso-2022-jp',
        'iso-2022-jp-ms': 'iso-2022-jp', 'eucjp-ms': 'euc-jp', 'cp65001': 'utf-8', 'utf8mb4': 'utf-8', 'latin-1': 'windows-1252',
        'x-mac-roman': 'macintosh', 'cp1251': 'windows-1251', 'cp1252': 'windows-1252'
    };
    // Names that say nothing, or that 8-bit text cannot be in.
    const UNSAID = /^(|us-ascii|ascii|ansi_x3\.4-19\d\d|x-unknown|unknown|unknown-8bit|8bit|7bit|binary|default|none|x-user-defined)$/;

    let strict = null, western = null;

    // UTF-8 when the bytes are that, else what a western mailer meant.
    function guess(bytes) {
        strict = strict || new TextDecoder('utf-8', { fatal: true });
        try {
            return strict.decode(bytes);
        } catch (e) {
            western = western || new TextDecoder('windows-1252');
            return western.decode(bytes);
        }
    }

    // UTF-7 (RFC 2152), and with '&' and ',' IMAP's own for folder names.
    kit.decodeUtf7 = function(text, shift, slash) {
        shift = shift || '+';
        let out = '';
        for (let i = 0; i < text.length;) {
            if (text[i] !== shift) { out += text[i++]; continue; }
            let end = i + 1;
            while (end < text.length && /[A-Za-z0-9+\/,]/.test(text[end]) && (text[end] !== ',' || slash === ',')) end++;
            if (end === i + 1) {
                out += text[end] === '-' ? shift : '';
                i = end + (text[end] === '-' ? 1 : 0);
                continue;
            }
            let run = text.slice(i + 1, end);
            if (slash) run = run.split(slash).join('/');
            const units = kit.decodeBase64(kit.binary(run));
            for (let u = 0; u + 1 < units.length; u += 2) out += String.fromCharCode(units[u] << 8 | units[u + 1]);
            i = end + (text[end] === '-' ? 1 : 0);
        }
        return out;
    };

    kit.encodeMailboxName = function(name) {
        return String(name).replace(/&/g, '&-').replace(/[^\x20-\x7e]+/g, function(run) {
            const units = new Uint8Array(run.length * 2);
            for (let i = 0; i < run.length; i++) {
                units[i * 2] = run.charCodeAt(i) >> 8;
                units[i * 2 + 1] = run.charCodeAt(i) & 255;
            }
            return '&' + kit.base64(units).replace(/=+$/, '').replace(/\//g, ',') + '-';
        });
    };

    kit.decodeMailboxName = function(name) { return kit.decodeUtf7(name, '&', ','); };

    // The text of `bytes` in the character set a message names. Never throws:
    // a set nobody knows is read as `guess` reads it.
    kit.decodeText = function(bytes, charset) {
        let name = String(charset || '').trim().toLowerCase().replace(/^"|"$/g, '');
        name = ALIASES[name] || name;
        if (UNSAID.test(name)) return guess(bytes);
        if (/utf-?7/.test(name)) return kit.decodeUtf7(kit.latin1(bytes));
        let decoder;
        try {
            decoder = new TextDecoder(name);
        } catch (e) {
            return guess(bytes);
        }
        return decoder.decode(bytes);
    };

    // ── Base64 ───────────────────────────────────────────────────────────────

    const ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    const VALUE = new Int8Array(256).fill(-1);
    const SYMBOL = new Uint8Array(64);
    for (let i = 0; i < 64; i++) {
        VALUE[ALPHABET.charCodeAt(i)] = i;
        SYMBOL[i] = ALPHABET.charCodeAt(i);
    }

    // What is outside the alphabet is passed over (RFC 2045), and padding ends
    // a run, as some mailers join several.
    kit.decodeBase64 = function(bytes) {
        const out = new Uint8Array(Math.floor(bytes.length * 3 / 4) + 3);
        let n = 0, held = 0, bits = 0;
        for (let i = 0; i < bytes.length; i++) {
            const v = VALUE[bytes[i]];
            if (v >= 0) {
                held = (held << 6 | v) & 0xffffff;
                bits += 6;
                if (bits >= 8) {
                    bits -= 8;
                    out[n++] = held >> bits & 255;
                }
            } else if (bytes[i] === EQ) {
                bits = 0;
            }
        }
        return out.slice(0, n);
    };

    kit.base64 = function(bytes) { return globalThis.btoa(kit.latin1(bytes)); };

    // As a body has it: lines of 76, each ended.
    kit.base64Lines = function(bytes) {
        const symbols = Math.ceil(bytes.length / 3) * 4;
        const out = new Uint8Array(symbols + Math.ceil(symbols / 76) * 2);
        let n = 0, column = 0;
        for (let i = 0; i < bytes.length; i += 3) {
            const left = bytes.length - i;
            const group = bytes[i] << 16 | (left > 1 ? bytes[i + 1] : 0) << 8 | (left > 2 ? bytes[i + 2] : 0);
            out[n++] = SYMBOL[group >> 18];
            out[n++] = SYMBOL[group >> 12 & 63];
            out[n++] = left > 1 ? SYMBOL[group >> 6 & 63] : EQ;
            out[n++] = left > 2 ? SYMBOL[group & 63] : EQ;
            column += 4;
            if (column === 76) {
                out[n++] = CR;
                out[n++] = LF;
                column = 0;
            }
        }
        if (column) {
            out[n++] = CR;
            out[n++] = LF;
        }
        return out.subarray(0, n);
    };

    // ── Quoted-printable ─────────────────────────────────────────────────────

    function hex(c) {
        if (c >= 48 && c <= 57) return c - 48;
        if (c >= 65 && c <= 70) return c - 55;
        if (c >= 97 && c <= 102) return c - 87;
        return -1;
    }

    kit.decodeQuotedPrintable = function(bytes) {
        const out = new Uint8Array(bytes.length);
        const size = bytes.length;
        let n = 0, solid = 0;   // `solid`: the output up to the line's last byte that is no blank
        for (let i = 0; i < size; i++) {
            const c = bytes[i];
            if (c === EQ) {
                const high = i + 2 < size ? hex(bytes[i + 1]) : -1, low = high >= 0 ? hex(bytes[i + 2]) : -1;
                if (low >= 0) {
                    out[n++] = high << 4 | low;
                    solid = n;
                    i += 2;
                    continue;
                }
                let end = i + 1;
                while (end < size && (bytes[end] === SPACE || bytes[end] === TAB)) end++;
                if (end === size) { i = end; continue; }
                if (bytes[end] === CR && bytes[end + 1] === LF) { i = end + 1; solid = n; continue; }
                if (bytes[end] === LF) { i = end; solid = n; continue; }
                out[n++] = c;       // an '=' that means nothing is itself
                solid = n;
            } else if (c === LF || c === CR) {
                n = solid;          // blanks at the end of a line were added on the way
                out[n++] = c;
                solid = n;
            } else {
                out[n++] = c;
                if (c !== SPACE && c !== TAB) solid = n;
            }
        }
        return out.slice(0, n);
    };

    const HEX = '0123456789ABCDEF';

    // Text whose lines end in CRLF, as lines of at most 76.
    kit.encodeQuotedPrintable = function(bytes) {
        const lines = [];
        let line = '';
        const size = bytes.length;
        for (let i = 0; i < size; i++) {
            const c = bytes[i];
            if (c === CR && bytes[i + 1] === LF) {
                lines.push(line);
                line = '';
                i++;
                continue;
            }
            const last = i + 1 === size || (bytes[i + 1] === CR && bytes[i + 2] === LF);
            // ("From " at the start of a line is changed by what keeps mbox files.)
            const from = c === 70 && line === '' && bytes[i + 1] === 114 && bytes[i + 2] === 111 && bytes[i + 3] === 109;
            const plain = !from && ((c > 32 && c < 127 && c !== EQ) || ((c === SPACE || c === TAB) && !last));
            const symbol = plain ? String.fromCharCode(c) : '=' + HEX[c >> 4] + HEX[c & 15];
            if (line.length + symbol.length > (last ? 76 : 75)) {
                lines.push(line + '=');
                line = '';
            }
            line += symbol;
        }
        lines.push(line);
        return lines.join('\r\n');
    };

    // The x-uuencode of old mail.
    kit.decodeUuencode = function(bytes) {
        const out = [];
        let inside = false;
        for (const line of kit.latin1(bytes).split(/\r?\n/)) {
            if (!inside) {
                inside = /^begin [0-7]{3}/.test(line);
                continue;
            }
            if (/^end\s*$/.test(line)) break;
            const size = line.charCodeAt(0) - 32 & 63;
            if (!line || !size) continue;
            const row = new Uint8Array(size + 3);
            for (let i = 1, n = 0; n < size; i += 4, n += 3) {
                const at = function(k) { return i + k < line.length ? line.charCodeAt(i + k) - 32 & 63 : 0; };
                const group = at(0) << 18 | at(1) << 12 | at(2) << 6 | at(3);
                row[n] = group >> 16 & 255;
                row[n + 1] = group >> 8 & 255;
                row[n + 2] = group & 255;
            }
            out.push(row.subarray(0, size));
        }
        return kit.concat(out);
    };

    kit.decodeTransfer = function(bytes, encoding) {
        switch (encoding) {
            case 'base64': return kit.decodeBase64(bytes);
            case 'quoted-printable': return kit.decodeQuotedPrintable(bytes);
            case 'x-uuencode': case 'x-uue': case 'uuencode': return kit.decodeUuencode(bytes);
            default: return bytes;
        }
    };

    // ── Buffers ──────────────────────────────────────────────────────────────

    // Bytes that arrive at one end and are taken at the other.
    kit.ByteQueue = class ByteQueue {
        constructor() {
            this.store = new Uint8Array(16384);
            this.from = 0;
            this.to = 0;
        }
        get length() { return this.to - this.from; }
        push(bytes) {
            const need = this.length + bytes.length;
            if (this.to + bytes.length > this.store.length) {
                const next = need > this.store.length ? new Uint8Array(Math.max(need, this.store.length * 2)) : this.store;
                if (next === this.store) next.copyWithin(0, this.from, this.to);
                else next.set(this.store.subarray(this.from, this.to));
                this.store = next;
                this.to = this.length;
                this.from = 0;
            }
            this.store.set(bytes, this.to);
            this.to += bytes.length;
        }
        // The first `size` bytes, or all there are, as a copy.
        take(size) {
            const end = size === undefined ? this.to : Math.min(this.to, this.from + size);
            const out = this.store.slice(this.from, end);
            this.from = end;
            if (this.from === this.to) this.from = this.to = 0;
            return out;
        }
        // Where the next `byte` is, counted from the front; -1 without one.
        find(byte, after) {
            const at = this.store.subarray(this.from + (after || 0), this.to).indexOf(byte);
            return at < 0 ? -1 : at + (after || 0);
        }
    };

    // Lines ended by CRLF, whatever ended them.
    kit.crlf = function(text) { return String(text).replace(/\r\n|\r|\n/g, '\r\n'); };

    kit.random = function(size) {
        const bytes = globalThis.crypto.getRandomValues(new Uint8Array(size));
        let out = '';
        for (let i = 0; i < size; i++) out += HEX[bytes[i] >> 4] + HEX[bytes[i] & 15];
        return out.toLowerCase();
    };

    kit.pad = function(n, width) { return String(n).padStart(width || 2, '0'); };
})();
