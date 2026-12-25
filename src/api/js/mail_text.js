// What a message says: format=flowed, HTML as plain text, a reply without the
// mail it quotes, and messages put into threads.

(function() {
    'use strict';

    const kit = globalThis.__brokit_pim;

    // ── format=flowed (RFC 3676) ─────────────────────────────────────────────

    kit.unflow = function(text, deleteSpace) {
        const out = [];
        let open = null;    // { depth, text } of a paragraph that goes on
        for (const line of text.split('\n')) {
            let depth = 0;
            while (line[depth] === '>') depth++;
            let rest = line.slice(depth);
            if (rest[0] === ' ') rest = rest.slice(1);
            const signature = rest === '-- ';
            if (open && (open.depth !== depth || signature)) {
                out.push(open);
                open = null;
            }
            const flows = !signature && rest[rest.length - 1] === ' ';
            const piece = flows && deleteSpace ? rest.slice(0, -1) : rest;
            if (open) open.text += piece;
            else open = { depth: depth, text: piece };
            if (!flows) {
                out.push(open);
                open = null;
            }
        }
        if (open) out.push(open);
        return out.map(function(p) { return (p.depth ? '>'.repeat(p.depth) + ' ' : '') + p.text; }).join('\n');
    };

    kit.flow = function(text) {
        const out = [];
        for (const line of String(text).split(/\r\n|\r|\n/)) {
            const quote = /^>+/.exec(line);
            const marks = quote ? quote[0] : '';
            let rest = marks ? line.slice(marks.length).replace(/^ /, '') : line;
            if (rest !== '-- ') rest = rest.replace(/ +$/, '');
            const stuff = marks || /^( |From |>)/.test(rest) ? ' ' : '';
            const most = 72 - marks.length;
            while (rest.length > most) {
                let at = rest.lastIndexOf(' ', most - 1);
                if (at <= 0) at = rest.indexOf(' ', most);
                if (at < 0) break;
                out.push(marks + (marks || /^( |From |>)/.test(rest) ? ' ' : '') + rest.slice(0, at + 1));
                rest = rest.slice(at + 1);
            }
            out.push(marks + (stuff && (marks || /^( |From |>)/.test(rest)) ? ' ' : '') + rest);
        }
        return out.join('\r\n');
    };

    // ── HTML as text ─────────────────────────────────────────────────────────

    const ENTITIES = {
        amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0', copy: '©', reg: '®', trade: '™', hellip: '…', mdash: '—',
        ndash: '–', lsquo: '‘', rsquo: '’', sbquo: '‚', ldquo: '“', rdquo: '”', bdquo: '„', laquo: '«', raquo: '»', lsaquo: '‹',
        rsaquo: '›', bull: '•', middot: '·', deg: '°', plusmn: '±', times: '×', divide: '÷', frac12: '½', frac14: '¼', frac34: '¾',
        euro: '€', pound: '£', yen: '¥', cent: '¢', sect: '§', para: '¶', dagger: '†', larr: '←', uarr: '↑', rarr: '→', darr: '↓',
        harr: '↔', check: '✓', hearts: '♥', zwnj: '\u200c', zwj: '\u200d', shy: '\u00ad', ensp: '\u2002', emsp: '\u2003',
        thinsp: '\u2009', iexcl: '¡', iquest: '¿', ordm: 'º', ordf: 'ª', szlig: 'ß', aelig: 'æ', AElig: 'Æ', oslash: 'ø', Oslash: 'Ø',
        aring: 'å', Aring: 'Å', oelig: 'œ', OElig: 'Œ', eth: 'ð', ETH: 'Ð', thorn: 'þ', THORN: 'Þ', ccedil: 'ç', Ccedil: 'Ç',
        ntilde: 'ñ', Ntilde: 'Ñ', atilde: 'ã', Atilde: 'Ã', otilde: 'õ', Otilde: 'Õ', yacute: 'ý', Yacute: 'Ý', scaron: 'š', Scaron: 'Š'
    };
    for (const letter of 'aeiouAEIOU') {
        for (const [name, mark] of [['grave', '\u0300'], ['acute', '\u0301'], ['circ', '\u0302'], ['uml', '\u0308']]) {
            ENTITIES[letter + name] = (letter + mark).normalize('NFC');
        }
    }
    const WINDOWS = '€\u0081‚ƒ„…†‡ˆ‰Š‹Œ\u008dŽ\u008f\u0090‘’“”•–—˜™š›œ\u009džŸ';

    kit.decodeEntities = function(text) {
        if (text.indexOf('&') < 0) return text;
        return text.replace(/&(?:#(\d{1,7})|#[xX]([0-9a-fA-F]{1,6})|([A-Za-z][A-Za-z0-9]{1,10}));?/g, function(whole, dec, hex, name) {
            if (name) return Object.prototype.hasOwnProperty.call(ENTITIES, name) ? ENTITIES[name] : whole;
            const code = dec ? parseInt(dec, 10) : parseInt(hex, 16);
            if (code >= 128 && code < 160) return WINDOWS[code - 128];
            return code === 0 || code > 0x10ffff || (code >= 0xd800 && code < 0xe000) ? '\ufffd' : String.fromCodePoint(code);
        });
    };

    const words = function(text) { return new Set(text.split(' ')); };
    const VOID = words('area base br col embed hr img input link meta source track wbr');
    const SKIP = words('head script style title template noscript svg math object select textarea audio video iframe');
    const BLOCK = words('address article aside blockquote center dd details div dl dt fieldset figcaption figure footer form ' +
        'header hr li main nav ol p pre section summary table tbody tfoot thead tr ul h1 h2 h3 h4 h5 h6');
    const SPACED = words('p blockquote ul ol pre table h1 h2 h3 h4 h5 h6 dl');
    const TAG = /^<(\/?)([A-Za-z][A-Za-z0-9:-]*)((?:[^>"']|"[^"]*"|'[^']*')*)>/;
    // A tag that ends an open one of the same kind (its closing tag may be left out).
    const CLOSES = { li: 'li', p: 'p', tr: 'tr', td: 'td', th: 'td', dt: 'dd', dd: 'dd', option: 'option' };

    function attributesOf(text) {
        const out = {};
        const find = /([^\s"'>\/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
        for (let m = find.exec(text); m; m = find.exec(text)) {
            const name = m[1].toLowerCase();
            if (!(name in out)) out[name] = kit.decodeEntities(m[2] !== undefined ? m[2] : m[3] !== undefined ? m[3] : m[4] || '');
        }
        return out;
    }

    // Text no reader of the message sees: a preheader, or words meant for
    // whatever reads it in place of a person.
    function hidden(a) {
        if ('hidden' in a) return true;
        const style = (a.style || '').toLowerCase().replace(/\s+/g, '');
        return /(^|;)(display:none|visibility:hidden|mso-hide:all|font-size:0(px|pt|em|%)?(;|!|$)|opacity:0(\.0+)?(;|!|$)|max-height:0(px)?(;|!|$))/.test(style);
    }

    // Where the mail that is answered begins: 'one' for an element that is it,
    // 'rest' where everything after is too.
    function quoteMark(tag, a) {
        const names = ' ' + (a['class'] || '') + ' ' + (a.id || '') + ' ';
        if (/ (divRplyFwdMsg|x_divRplyFwdMsg|appendonsend|x_appendonsend) /.test(names)) return 'rest';
        if (/ (gmail_quote|gmail_quote_container|gmail_attr|yahoo_quoted|protonmail_quote|moz-cite-prefix|tutanota_quote|zmail_extra|WordSection1Quote) /.test(names)) return 'one';
        return tag === 'blockquote' && ((a.type || '').toLowerCase() === 'cite' || 'cite' in a) ? 'one' : '';
    }

    // options: links (default true) writes where a link goes after its text;
    // skipQuotes leaves out the mail that is answered, as mailers mark it.
    kit.htmlToText = function(html, options) {
        const o = options || {};
        const stack = [];           // { tag, skip, pre, list, item, href, start }
        let out = [], line = '', gap = 0, skip = 0, pre = 0, quote = 0, cells = 0;

        function top() { return stack[stack.length - 1]; }
        function prefix() {
            const marks = quote ? '>'.repeat(quote) + ' ' : '';
            let depth = 0;
            for (const e of stack) if (e.list) depth++;
            return marks + '  '.repeat(Math.max(0, depth - 1));
        }
        function breakLine(blank) {
            if (line.trim()) {
                while (gap-- > 0 && out.length) out.push(quote ? '>'.repeat(quote) : '');
                out.push(prefix() + line.replace(/[ \t]+$/, ''));
                gap = 0;
            }
            line = '';
            cells = 0;
            if (blank && out.length) gap = Math.max(gap, 1);
        }
        function write(text) {
            if (pre) {
                const rows = text.split('\n');
                rows.forEach(function(row, i) {
                    if (i) {
                        if (line) breakLine();
                        else if (out.length) gap = Math.min(gap + 1, 2);
                    }
                    line += row;
                });
                return;
            }
            const flat = text.replace(/[ \t\r\n\f]+/g, ' ');
            line += line === '' || line[line.length - 1] === ' ' ? flat.replace(/^ /, '') : flat;
        }
        function open(tag, a, selfClosed) {
            const closes = CLOSES[tag];
            if (closes) {
                // Not past the list or the table it is in.
                for (let i = stack.length - 1; i >= 0; i--) {
                    const t = stack[i].tag;
                    if (CLOSES[t] === closes) { while (stack.length > i) close(); break; }
                    if (t === 'ul' || t === 'ol' || t === 'table' || t === 'td' || t === 'th' || t === 'div' || t === 'blockquote') break;
                }
            }
            if (!skip) {
                if (tag === 'br') {
                    if (line.trim()) breakLine();
                    else if (out.length) gap = Math.min(gap + 1, 2);
                } else if (tag === 'hr') {
                    breakLine();
                    line = '----------';
                    breakLine();
                } else if (tag === 'img') {
                    if (a.alt && a.alt.trim() && !hidden(a)) write('[' + a.alt.trim() + ']');
                } else if (BLOCK.has(tag)) {
                    breakLine(SPACED.has(tag) && !(tag === 'ul' || tag === 'ol') || (tag === 'ul' || tag === 'ol') && !stack.some(function(e) { return e.list; }));
                } else if (tag === 'td' || tag === 'th') {
                    if (cells++ && line.trim()) line = line.replace(/ +$/, '') + '\t';
                }
            }
            if (VOID.has(tag) || selfClosed) return true;
            const e = { tag: tag, skip: false, pre: tag === 'pre', list: tag === 'ul' || tag === 'ol' ? { ordered: tag === 'ol', next: parseInt(a.start, 10) || 1 } : null, quoted: false, href: '', at: 0 };
            const mark = o.skipQuotes && !skip ? quoteMark(tag, a) : '';
            if (mark === 'rest') return false;
            if (SKIP.has(tag) || hidden(a) || mark) {
                e.skip = true;
                skip++;
            }
            if (e.pre) pre++;
            if (!skip) {
                if (tag === 'blockquote') {
                    e.quoted = true;
                    quote++;
                }
                if (tag === 'li') {
                    let list = null;
                    for (const s of stack) if (s.list) list = s.list;
                    line = list && list.ordered ? list.next++ + '. ' : '* ';
                }
                if (tag === 'a' && a.href && o.links !== false) {
                    e.href = a.href.trim();
                    e.at = line.length;
                }
            }
            stack.push(e);
            return true;
        }
        function close() {
            const e = stack.pop();
            if (!skip) {
                if (e.href && /^(https?|mailto|tel|ftp):/i.test(e.href)) {
                    const shown = line.slice(Math.min(e.at, line.length)).trim();
                    const bare = e.href.replace(/^(https?:\/\/|mailto:|tel:)/i, '').replace(/\/$/, '');
                    if (!shown || shown.replace(/^https?:\/\//i, '').replace(/\/$/, '') !== bare) {
                        line = line.replace(/ +$/, '') + (shown ? ' ' : '') + '<' + e.href + '>';
                    }
                }
                if (BLOCK.has(e.tag)) breakLine(SPACED.has(e.tag) && e.tag !== 'ul' && e.tag !== 'ol');
                if ((e.tag === 'ul' || e.tag === 'ol') && !stack.some(function(s) { return s.list; })) gap = 1;
            }
            if (e.quoted) quote--;
            if (e.pre) pre--;
            if (e.skip) skip--;
        }

        const text = String(html);
        const size = text.length;
        for (let i = 0; i < size;) {
            const next = text.indexOf('<', i);
            if (next < 0 || next > i) {
                if (!skip) write(kit.decodeEntities(text.slice(i, next < 0 ? size : next)));
                if (next < 0) break;
                i = next;
            }
            if (text.startsWith('<!--', i)) {
                const end = text.indexOf('-->', i + 4);
                i = end < 0 ? size : end + 3;
                continue;
            }
            const near = text.indexOf('>', i);
            // (A '>' in a quoted attribute is not the tag's.)
            const m = TAG.exec(text.slice(i, near + 1)) || (near < 0 ? null : TAG.exec(text.slice(i, i + 4000)));
            if (!m) {
                if (/^<[!?]/.test(text.slice(i, i + 2))) {
                    const end = text.indexOf('>', i);
                    i = end < 0 ? size : end + 1;
                } else {
                    if (!skip) write('<');
                    i++;
                }
                continue;
            }
            i += m[0].length;
            const tag = m[2].toLowerCase();
            if (m[1]) {
                for (let k = stack.length - 1; k >= 0; k--) {
                    if (stack[k].tag === tag) {
                        while (stack.length > k) close();
                        break;
                    }
                }
                continue;
            }
            if (!open(tag, attributesOf(m[3]), /\/\s*$/.test(m[3]) && tag.indexOf(':') >= 0)) break;
            if (tag === 'script' || tag === 'style' || tag === 'title' || tag === 'textarea') {
                const end = text.toLowerCase().indexOf('</' + tag, i);
                i = end < 0 ? size : end;
            }
        }
        breakLine();
        return out.join('\n').replace(/\u00ad|\u200b|\u2060|\ufeff/g, '').replace(/\u00a0/g, ' ').replace(/[ \t]+$/gm, '');
    };

    // ── Quoted mail ──────────────────────────────────────────────────────────

    // The line a mailer puts over what it quotes, in the languages mail is
    // most written in; it may be broken into two or three.
    const WROTE = new RegExp('^(?:' + [
        'On\\b.{6,}\\bwrote', 'Am\\b.{6,}\\bschrieb.*', 'Le\\b.{6,}\\ba écrit', 'El\\b.{6,}\\bescribió', 'Il\\b.{6,}\\bha scritto',
        'Em\\b.{6,}\\bescreveu', 'A\\b.{6,}\\bescreveu', 'Op\\b.{6,}\\bschreef.*', 'Den\\b.{6,}\\bskrev.*', 'Den\\b.{6,}\\bkirjoitti',
        'W dniu\\b.{6,}\\b(?:pisze|napisał\\(a\\)|napisał|napisała)', 'Dne\\b.{6,}\\bnapsal\\(?a?\\)?', '.{6,}(?:пишет|написал\\(а\\)|написал|написала)',
        '.{6,}のメール', '.{6,}写道', '.{6,}寫道', '.{6,}님이 작성', '.{6,}<[^<>@\\s]+@[^<>\\s]+>.{0,20}(?:wrote|schrieb|a écrit|skrev)?'
    ].join('|') + ')\\s*[:：]\\s*$');
    const DIVIDER = /^\s*(?:-{2,}\s*(?:Original (?:Message|Appointment)|Forwarded message|Ursprüngliche Nachricht|Message d'origine|Mensaje original|Messaggio originale|Mensagem original|Oorspronkelijk bericht|Weitergeleitete Nachricht|Message transféré)\s*-{2,}|_{20,}|Begin forwarded message:)\s*$/i;
    const FIELD = /^\s*\*?(From|Sent|To|Cc|Subject|Date|Von|Gesendet|An|Betreff|Datum|De|Envoyé|À|Objet|Enviado( el)?|Para|Asunto|Da|Inviato|A|Oggetto|Van|Verzonden|Aan|Onderwerp)\s?\*?:\*?\s/i;

    // { reply, quoted, signature }: what was written, and what a mailer or a
    // habit put after it. Text among the quotes was written too, so a reply
    // between the lines keeps the lines it answers.
    kit.splitReply = function(text) {
        const lines = String(text).replace(/\r\n?/g, '\n').split('\n');
        const isQuote = function(l) { return /^\s?>/.test(l); };
        const blank = function(l) { return !l.trim(); };
        let end = lines.length;

        // An original under a divider, or under its own header.
        for (let i = 0; i < lines.length; i++) {
            if (isQuote(lines[i])) continue;
            let cut = DIVIDER.test(lines[i]) && !/^_+$/.test(lines[i].trim());
            if (!cut && (FIELD.test(lines[i]) || /^\s*_{20,}\s*$/.test(lines[i]))) {
                let fields = 0;
                for (let k = i; k < Math.min(lines.length, i + 9); k++) if (FIELD.test(lines[k])) fields++;
                cut = fields >= 3;
            }
            if (cut) {
                end = i;
                break;
            }
        }
        // The quote at the end, and the line over it.
        let last = end;
        while (last > 0 && blank(lines[last - 1])) last--;
        let from = last;
        while (from > 0 && (isQuote(lines[from - 1]) || blank(lines[from - 1]))) from--;
        while (from < last && !isQuote(lines[from])) from++;
        if (from < last) end = from;
        let above = end;
        while (above > 0 && blank(lines[above - 1])) above--;
        for (let size = 1; size <= 3 && size <= above; size++) {
            const joined = lines.slice(above - size, above).map(function(l) { return l.trim(); }).join(' ');
            // (With nothing quoted under it, the line has to be sure of itself.)
            if (WROTE.test(joined) && (end < lines.length || /\d/.test(joined))) {
                end = above - size;
                break;
            }
        }
        // One in the middle that begins "On ... wrote:" with no '>' after it.
        for (let i = 0; i < end; i++) {
            for (let size = 1; size <= 2 && i + size <= end; size++) {
                const joined = lines.slice(i, i + size).map(function(l) { return l.trim(); }).join(' ');
                if (WROTE.test(joined) && /\d/.test(joined) && /^(On|Am|Le|El|Il|Em|Op|Den)\b/.test(joined)) {
                    let k = i + size;
                    while (k < end && blank(lines[k])) k++;
                    if (k < end && !isQuote(lines[k])) end = i;
                }
            }
        }
        let sign = end;
        for (let i = end - 1; i >= Math.max(0, end - 25); i--) {
            if (/^-- ?$/.test(lines[i])) {
                sign = i;
                break;
            }
        }
        if (sign === end) {
            let k = end;
            while (k > 0 && blank(lines[k - 1])) k--;
            if (k > 0 && /^(Sent from my |Sent from Outlook|Get Outlook for |Von meinem .+ gesendet|Envoyé de mon )/.test(lines[k - 1].trim())) sign = k - 1;
        }
        const join = function(a, b) { return lines.slice(a, b).join('\n').replace(/^\s*\n|\s+$/g, ''); };
        return { reply: join(0, sign), signature: join(sign, end), quoted: join(end, lines.length) };
    };

    // ── Threads ──────────────────────────────────────────────────────────────

    const PREFIX = /^\s*(?:(?:re|aw|sv|vs|antw|r|rif|res|odp|ynt|fwd?|wg|tr|rv|enc|vb|doorst|回复|答复|转发|回覆|轉寄)(?:\s*\[\d+\]|\s*\(\d+\))?\s*[:：]\s*|\[[^\]]{1,40}\]\s*(?=\S))/i;

    // The subject without its Re: and Fwd: and a list's [name].
    kit.baseSubject = function(subject) {
        let text = String(subject || '').replace(/\s+/g, ' ').trim();
        for (let next = text.replace(PREFIX, ''); next !== text; next = text.replace(PREFIX, '')) text = next.trim();
        return text.replace(/\s*\(fwd\)\s*$/i, '').trim();
    };

    const idsOf = function(value) { return Array.isArray(value) ? value : kit.parseIds(value); };

    // [{ message, children, subject }], each conversation one tree, those with
    // the newest mail first. Takes anything with messageId, inReplyTo,
    // references, subject and date: messages, and what a client's fetch gives.
    // `message` is null for one that is missing but answered by two or more.
    kit.threads = function(messages, options) {
        const known = new Map();
        const at = function(id) {
            if (!known.has(id)) known.set(id, { message: null, parent: null, children: [] });
            return known.get(id);
        };
        const under = function(node, above) {
            for (let p = node; p; p = p.parent) if (p === above) return true;
            return false;
        };
        const link = function(parent, child) {
            if (child.parent || under(parent, child)) return;
            child.parent = parent;
            parent.children.push(child);
        };
        const all = [];
        for (const m of messages) {
            const id = idsOf(m.messageId)[0];
            let node = id ? at(id) : { message: null, parent: null, children: [] };
            if (node.message) node = { message: null, parent: null, children: [] };   // the same id twice
            node.message = m;
            all.push(node);
            const refs = idsOf(m.references);
            const answered = idsOf(m.inReplyTo)[0];
            if (answered && refs.indexOf(answered) < 0) refs.length ? refs.push(answered) : refs.unshift(answered);
            let before = null;
            for (const ref of refs) {
                const r = at(ref);
                if (before && r !== before) link(before, r);
                before = r;
            }
            if (before && before !== node && !under(before, node)) {
                // What the message says of itself outranks what others said of it.
                if (node.parent) node.parent.children.splice(node.parent.children.indexOf(node), 1);
                node.parent = null;
                link(before, node);
            }
        }
        const roots = new Set();
        for (const node of all) {
            let root = node;
            while (root.parent) root = root.parent;
            roots.add(root);
        }
        const time = function(m) { return m && m.date ? +new Date(m.date) || 0 : 0; };
        const tidy = function(node) {
            node.children = [].concat.apply([], node.children.map(tidy));
            if (!node.message && node.children.length < 2) return node.children;
            node.children.sort(function(a, b) { return first(a) - first(b); });
            return [node];
        };
        const first = function(node) { return node.message ? time(node.message) : Math.min.apply(null, node.children.map(first)); };
        const newest = function(node) { return Math.max.apply(null, [time(node.message)].concat(node.children.map(newest))); };
        const top = function(node) { return node.message || top(node.children[0]); };
        let trees = [].concat.apply([], Array.from(roots).map(tidy));

        // Answers whose mailer said nothing of what they answer go by subject.
        if (!options || options.bySubject !== false) {
            const bySubject = new Map();
            trees.sort(function(a, b) { return first(a) - first(b); });
            trees = trees.filter(function(tree) {
                const m = top(tree), subject = kit.baseSubject(m.subject).toLowerCase();
                if (!subject) return true;
                const other = bySubject.get(subject);
                const lost = tree.message && !idsOf(m.references).length && !idsOf(m.inReplyTo).length &&
                    kit.baseSubject(m.subject) !== String(m.subject || '').replace(/\s+/g, ' ').trim();
                if (other && lost) {
                    other.children.push(tree);
                    return false;
                }
                if (!other) bySubject.set(subject, tree);
                return true;
            });
        }
        const plain = function(node) {
            return { message: node.message, subject: kit.baseSubject(top(node).subject), children: node.children.map(plain) };
        };
        return trees.sort(function(a, b) { return newest(b) - newest(a); }).map(plain);
    };
})();
