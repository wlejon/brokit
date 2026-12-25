// Mail in files: mbox and Maildir. (An .eml file is a message's bytes: read
// it with fs and give it to mail.parse.)

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;
    const node = globalThis.__brokit_node;

    // The line that begins a message in an mbox: "From " and a sender, a
    // weekday, a month, a time and a year.
    const BEGIN = /^From .*\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)\b.*\d{1,2}:\d{2}.*\d{4}|^From \S+\s*$/;

    // One '>' taken off lines of '>From ', '>>From ' (mboxrd); without `deep`,
    // off '>From ' alone (mboxo).
    function unquote(bytes, deep) {
        const text = kit.latin1(bytes);
        if (text.indexOf('>From ') < 0) return bytes;
        return kit.binary(deep ? text.replace(/^>(>*From )/gm, '$1') : text.replace(/^>From /gm, 'From '));
    }

    // Every message of an mbox file, one after another, each parsed when it is
    // yielded: a mailbox of any size, one message at a time in memory.
    // `format`: 'mboxrd' (default) or 'mboxo'. `raw` yields the bytes.
    async function* readMbox(path, options) {
        const o = options || {}, fs = node('fs');
        const fd = fs.openSync(path, 'r'), chunk = new Uint8Array(1 << 18);
        const queue = new kit.ByteQueue();
        let lines = [], open = false, blank = true;
        const finish = function() {
            const bytes = unquote(kit.concat(lines), o.format !== 'mboxo');
            lines = [];
            // (The blank line before the next "From " is the file's.)
            const end = bytes.length - (bytes[bytes.length - 1] === 10 ? bytes[bytes.length - 2] === 13 ? 2 : 1 : 0);
            const body = open && end >= 1 && bytes[end - 1] === 10 ? bytes.slice(0, end) : bytes;
            return o.raw ? body : kit.parseMessage(body);
        };
        try {
            for (let ended = false; !ended;) {
                const n = fs.readSync(fd, chunk, 0, chunk.length, null);
                if (n > 0) queue.push(chunk.subarray(0, n));
                else ended = true;
                for (;;) {
                    const at = queue.find(10);
                    if (at < 0 && !(ended && queue.length)) break;
                    const line = queue.take(at < 0 ? undefined : at + 1);
                    if (blank && line[0] === 70 && line[4] === 32 && BEGIN.test(kit.latin1(line))) {
                        if (open) yield finish();
                        open = true;
                        blank = false;
                        continue;
                    }
                    if (!open) {
                        if (line.length > 2) throw kit.error(Error, 'ERR_MAIL_MBOX', path + ' is not an mbox file');
                        continue;
                    }
                    blank = line.length === 1 || (line.length === 2 && line[0] === 13);
                    lines.push(line);
                }
            }
            if (open) yield finish();
        } finally {
            fs.closeSync(fd);
        }
    }

    const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
    const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

    // Adds a message (mboxrd): what mail.build gives, a parsed one, or bytes.
    function appendMbox(path, message, options) {
        const bytes = kit.bytesOf(message.bytes || message.source || message, 'appendMbox: the message');
        const o = options || {}, d = new Date(o.date || Date.now());
        const parsed = o.from === undefined ? kit.parseMessage(bytes).from : null;
        const from = String(o.from || parsed && parsed.address || 'MAILER-DAEMON').replace(/\s+/g, '-');
        const line = 'From ' + from + ' ' + DAYS[d.getUTCDay()] + ' ' + MONTHS[d.getUTCMonth()] + ' ' + String(d.getUTCDate()).padStart(2) + ' ' +
            kit.pad(d.getUTCHours()) + ':' + kit.pad(d.getUTCMinutes()) + ':' + kit.pad(d.getUTCSeconds()) + ' ' + d.getUTCFullYear() + '\n';
        const body = kit.latin1(bytes).replace(/\r\n/g, '\n').replace(/^(>*From )/gm, '>$1');
        node('fs').appendFileSync(path, kit.binary(line + body + (body[body.length - 1] === '\n' ? '' : '\n') + '\n'));
    }

    // ── Maildir ──────────────────────────────────────────────────────────────

    const LETTERS = { D: 'draft', F: 'flagged', P: 'passed', R: 'answered', S: 'seen', T: 'deleted' };

    // A folder of files, one a message, whose names carry the flags. Where a
    // file name cannot have ':' the flags follow ';', as other programs do it.
    class Maildir {
        constructor(path, options) {
            this.path = String(path).replace(/[\/\\]+$/, '');
            const windows = globalThis.process && globalThis.process.platform === 'win32';
            this.separator = options && options.separator || (windows ? ';' : ':');
        }

        // Makes the three folders where they are not there.
        create() {
            for (const d of ['tmp', 'new', 'cur']) node('fs').mkdirSync(this.path + '/' + d, { recursive: true });
            return this;
        }

        // [{ id, flags, recent, file }]. The id stays when the flags change.
        list() {
            const out = [];
            for (const dir of ['new', 'cur']) {
                for (const name of node('fs').readdirSync(this.path + '/' + dir)) {
                    if (name[0] === '.') continue;
                    const m = /^(.*?)(?:[:;!]2,([A-Za-z]*))?$/.exec(name);
                    out.push({
                        id: m[1], flags: (m[2] || '').split('').map(function(c) { return LETTERS[c] || c; }).filter(Boolean),
                        recent: dir === 'new', file: this.path + '/' + dir + '/' + name
                    });
                }
            }
            return out.sort(function(a, b) { return a.id < b.id ? -1 : a.id > b.id ? 1 : 0; });
        }

        _find(id) {
            const found = this.list().find(function(m) { return m.id === id; });
            if (!found) throw kit.error(Error, 'ENOENT', 'no message ' + JSON.stringify(id) + ' in ' + this.path);
            return found;
        }

        read(id) {
            const m = this._find(id);
            return Object.assign(kit.parseMessage(new Uint8Array(node('fs').readFileSync(m.file))), { id: m.id, flags: m.flags });
        }

        // Written whole beside the others first, then put among them, so that no
        // reader sees half of one. Answers its id.
        add(message, options) {
            const fs = node('fs'), flags = options && options.flags;
            const bytes = kit.bytesOf(message.bytes || message.source || message, 'Maildir.add: the message');
            const id = Math.floor(Date.now() / 1000) + '.R' + kit.random(8) + '.brokit';
            fs.writeFileSync(this.path + '/tmp/' + id, bytes);
            fs.renameSync(this.path + '/tmp/' + id, this.path + (flags ? '/cur/' + id + this._info(flags) : '/new/' + id));
            return id;
        }

        _info(flags) {
            const letters = Object.keys(LETTERS).filter(function(l) { return flags.indexOf(LETTERS[l]) >= 0; });
            for (const f of flags) if (/^[a-z]$/.test(f)) letters.push(f);
            return this.separator + '2,' + letters.sort().join('');
        }

        // The flags a message is to have, in place of those it has.
        setFlags(id, flags) {
            const m = this._find(id);
            node('fs').renameSync(m.file, this.path + '/cur/' + id + this._info(flags));
        }

        remove(id) { node('fs').rmSync(this._find(id).file); }
    }

    kit.mail.readMbox = readMbox;
    kit.mail.appendMbox = appendMbox;
    kit.mail.Maildir = Maildir;
})();
