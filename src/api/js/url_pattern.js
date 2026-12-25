// URLPattern (the URL Pattern Standard): its tokenizer, its pattern parser, the
// regular expressions and pattern strings made of the parts, its constructor
// string parser, and the class.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { expose, usv, dictionary } = web.idl;

    const COMPONENTS = ['protocol', 'username', 'password', 'hostname', 'port', 'pathname', 'search', 'hash'];
    const SPECIAL = { http: '80', https: '443', ws: '80', wss: '443', ftp: '21', file: '' };
    const isSpecial = (protocol) => Object.hasOwn(SPECIAL, protocol);
    const fail = (why) => { throw new TypeError(`URLPattern: ${why}`); };

    // ---- tokens --------------------------------------------------------------

    const NAME_START = /^[$_\p{ID_Start}]$/u, NAME_PART = /^[$_\u200C\u200D\p{ID_Continue}]$/u;
    const isAscii = (c) => c.codePointAt(0) < 0x80;

    // `input` is an array of code points. A strict tokenizer throws at what is
    // not a pattern; a lenient one gives an 'invalid-char' there.
    function tokenize(input, strict) {
        const tokens = [];
        let at = 0;
        const add = (type, start, end, from = start, to = end) => {
            tokens.push({ type, index: start, value: input.slice(from, to).join('') });
            at = end;
        };
        const invalid = (next, start, why) => {
            if (strict) fail(`${why} at ${start} of '${input.join('')}'`);
            add('invalid-char', start, next);
        };
        while (at < input.length) {
            const start = at, c = input[at];
            if (c === '*') add('asterisk', start, start + 1);
            else if (c === '+' || c === '?') add('other-modifier', start, start + 1);
            else if (c === '\\') {
                if (start === input.length - 1) invalid(start + 1, start, 'nothing after a backslash');
                else add('escaped-char', start, start + 2, start + 1);
            } else if (c === '{') add('open', start, start + 1);
            else if (c === '}') add('close', start, start + 1);
            else if (c === ':') {
                let end = start + 1;
                while (end < input.length && (end === start + 1 ? NAME_START : NAME_PART).test(input[end])) ++end;
                if (end === start + 1) invalid(end, start, 'no name after a colon');
                else add('name', start, end, start + 1);
            } else if (c === '(') {
                const first = start + 1;
                let depth = 1, p = first, wrong = '';
                while (p < input.length) {
                    if (!isAscii(input[p])) { wrong = 'a regular expression that is not ASCII'; break; }
                    if (p === first && input[p] === '?') { wrong = 'a regular expression that starts with ?'; break; }
                    if (input[p] === '\\') {
                        if (p === input.length - 1) { wrong = 'nothing after a backslash'; break; }
                        if (!isAscii(input[p + 1])) { wrong = 'a regular expression that is not ASCII'; break; }
                        p += 2;
                        continue;
                    }
                    if (input[p] === ')') {
                        if (--depth === 0) { ++p; break; }
                    } else if (input[p] === '(') {
                        ++depth;
                        if (p === input.length - 1) { wrong = 'an open group'; break; }
                        if (input[p + 1] !== '?') { wrong = 'a capturing group'; break; }
                    }
                    ++p;
                }
                if (!wrong && depth !== 0) wrong = 'an open group';
                if (!wrong && p - first - 1 === 0) wrong = 'an empty group';
                if (wrong) invalid(first, start, wrong);
                else add('regexp', start, p, first, p - 1);
            } else add('char', start, start + 1);
        }
        tokens.push({ type: 'end', index: input.length, value: '' });
        return tokens;
    }

    // ---- parts ---------------------------------------------------------------

    const escapeRegExp = (s) => s.replace(/[.+*?^${}()[\]|/\\]/g, '\\$&');
    const escapePattern = (s) => s.replace(/[+*?:{}()\\]/g, '\\$&');
    const wildcard = (options) => `[^${escapeRegExp(options.delimiter)}]+?`;

    // A pattern as parts: { type, name, prefix, value, suffix, modifier }.
    function parsePattern(input, options, encode) {
        const tokens = tokenize([...input], true), segment = wildcard(options);
        const parts = [], names = new Set();
        let at = 0, pending = '', number = 0;

        const take = (type) => (tokens[at].type === type ? tokens[at++] : null);
        const need = (type) => take(type) || fail(`${tokens[at].type} where ${type} was expected in '${input}'`);
        const takeMatcher = (name) => take('regexp') || (name ? null : take('asterisk'));
        const takeModifier = () => (take('other-modifier') || take('asterisk') || { value: '' }).value;
        const takeText = () => {
            let text = '';
            for (let t; (t = take('char') || take('escaped-char'));) text += t.value;
            return text;
        };
        const flush = () => {
            if (pending === '') return;
            const value = encode(pending);
            pending = '';
            parts.push({ type: 'fixed-text', name: '', prefix: '', value, suffix: '', modifier: '' });
        };
        const add = (prefix, name, matcher, suffix, modifier) => {
            if (!name && !matcher && !modifier) { pending += prefix; return; }
            flush();
            if (!name && !matcher) {
                if (prefix !== '') {
                    parts.push({ type: 'fixed-text', name: '', prefix: '', value: encode(prefix), suffix: '', modifier });
                }
                return;
            }
            let value = !matcher ? segment : matcher.type === 'asterisk' ? '.*' : matcher.value, type = 'regexp';
            if (value === segment) { type = 'segment-wildcard'; value = ''; }
            else if (value === '.*') { type = 'full-wildcard'; value = ''; }
            const key = name ? name.value : String(number++);
            if (names.has(key)) fail(`the name '${key}' twice in '${input}'`);
            names.add(key);
            parts.push({ type, name: key, prefix: encode(prefix), value, suffix: encode(suffix), modifier });
        };

        while (at < tokens.length) {
            const char = take('char'), name = take('name'), matcher = takeMatcher(name);
            if (name || matcher) {
                let prefix = char ? char.value : '';
                if (prefix !== '' && prefix !== options.prefix) { pending += prefix; prefix = ''; }
                flush();
                add(prefix, name, matcher, '', takeModifier());
                continue;
            }
            const fixed = char || take('escaped-char');
            if (fixed) { pending += fixed.value; continue; }
            if (take('open')) {
                const prefix = takeText(), inner = take('name'), innerMatcher = takeMatcher(inner), suffix = takeText();
                need('close');
                add(prefix, inner, innerMatcher, suffix, takeModifier());
                continue;
            }
            flush();
            need('end');
        }
        return parts;
    }

    function regExpOf(parts, options) {
        const segment = wildcard(options), names = [];
        let out = '^';
        for (const { type, name, prefix, value, suffix, modifier } of parts) {
            if (type === 'fixed-text') {
                out += modifier === '' ? escapeRegExp(value) : `(?:${escapeRegExp(value)})${modifier}`;
                continue;
            }
            names.push(name);
            const inner = type === 'segment-wildcard' ? segment : type === 'full-wildcard' ? '.*' : value;
            const once = modifier === '' || modifier === '?';
            if (prefix === '' && suffix === '') {
                out += once ? `(${inner})${modifier}` : `((?:${inner})${modifier})`;
                continue;
            }
            const before = escapeRegExp(prefix), after = escapeRegExp(suffix);
            if (once) out += `(?:${before}(${inner})${after})${modifier}`;
            else out += `(?:${before}((?:${inner})(?:${after}${before}(?:${inner}))*)${after})${modifier === '*' ? '?' : ''}`;
        }
        return { source: out + '$', names };
    }

    function patternOf(parts, options) {
        const segment = wildcard(options);
        let out = '';
        parts.forEach((part, i) => {
            const { type, name, prefix, value, suffix, modifier } = part;
            if (type === 'fixed-text') {
                out += modifier === '' ? escapePattern(value) : `{${escapePattern(value)}}${modifier}`;
                return;
            }
            const last = i > 0 ? parts[i - 1] : null, next = parts[i + 1] || null;
            const custom = !/^[0-9]/.test(name);
            let grouped = suffix !== '' || (prefix !== '' && prefix !== options.prefix);
            if (!grouped && custom && type === 'segment-wildcard' && modifier === '' && next && next.prefix === '' && next.suffix === '') {
                grouped = next.type === 'fixed-text' ? NAME_PART.test([...next.value][0] || '') : /^[0-9]/.test(next.name);
            }
            if (!grouped && prefix === '' && last && last.type === 'fixed-text' && options.prefix !== '' &&
                last.value.endsWith(options.prefix)) grouped = true;
            if (grouped) out += '{';
            out += escapePattern(prefix);
            if (custom) out += ':' + name;
            if (type === 'regexp') {
                out += `(${value})`;
            } else if (type === 'segment-wildcard') {
                if (!custom) out += `(${segment})`;
                else if (suffix !== '' && NAME_PART.test([...suffix][0])) out += '\\';
            } else if (!custom && (!last || last.type === 'fixed-text' || last.modifier !== '' || grouped || prefix !== '')) {
                out += '*';
            } else {
                out += '(.*)';
            }
            out += escapePattern(suffix) + (grouped ? '}' : '') + modifier;
        });
        return out;
    }

    function compile(input, encode, { delimiter = '', prefix = '', ignoreCase = false } = {}) {
        const options = { delimiter, prefix };
        const parts = parsePattern(input, options, encode), { source, names } = regExpOf(parts, options);
        let regexp;
        try {
            regexp = new RegExp(source, ignoreCase ? 'vi' : 'v');
        } catch (e) {
            fail(`'${input}': ${e.message}`);
        }
        return { pattern: patternOf(parts, options), regexp, names, custom: parts.some((p) => p.type === 'regexp') };
    }

    // ---- canonical parts -----------------------------------------------------

    function canonical(kind, value, protocol) {
        const out = web.urlCanonical(kind, value, protocol);
        return out === null ? fail(`'${value}' is no ${kind}`) : out;
    }
    const encoder = (kind) => (value) => canonical(kind, value);
    function encodeIPv6(value) {
        if (!/^[0-9A-Fa-f[\]:]*$/.test(value)) fail(`'${value}' is no IPv6 address`);
        return value.toLowerCase();
    }
    const matchesSpecial = (component) => Object.keys(SPECIAL).some((scheme) => component.regexp.test(scheme));
    const isIPv6 = (value) => value.length >= 2 && (value[0] === '[' || value.startsWith('{[') || value.startsWith('\\['));

    // ---- constructor strings -------------------------------------------------

    function parseConstructorString(input) {
        const points = [...input], tokens = tokenize(points, false), result = {};
        let at = 0, step = 1, start = 0, groups = 0, brackets = 0, special = false, state = 'init';

        const token = (i) => tokens[Math.min(i, tokens.length - 1)];
        const is = (i, value) => {
            const t = token(i);
            return t.value === value && (t.type === 'char' || t.type === 'escaped-char' || t.type === 'invalid-char');
        };
        const isSearch = () => {
            if (is(at, '?')) return true;
            if (tokens[at].value !== '?' || tokens[at].type !== 'other-modifier') return false;
            return at === 0 || !['name', 'regexp', 'close', 'asterisk'].includes(token(at - 1).type);
        };
        const text = () => points.slice(token(start).index, tokens[at].index).join('');
        const change = (to, skip) => {
            if (state !== 'init' && state !== 'authority') result[state] = text();
            if (state !== 'init' && to !== 'done') {
                const from = ['protocol', 'authority', 'username', 'password', 'hostname', 'port', 'pathname'].indexOf(state);
                if (from >= 0 && from < 4 && ['port', 'pathname', 'search', 'hash'].includes(to)) result.hostname ??= '';
                if (from >= 0 && from < 6 && (to === 'search' || to === 'hash')) result.pathname ??= special ? '/' : '';
                if (from >= 0 && to === 'hash') result.search ??= '';
            }
            state = to;
            at += skip;
            start = at;
            step = 0;
        };
        const rewind = (to) => { at = start; step = 0; state = to; };

        for (; at < tokens.length; at += step) {
            step = 1;
            if (tokens[at].type === 'end') {
                if (state === 'init') {
                    rewind('init');
                    if (is(at, '#')) change('hash', 1);
                    else if (isSearch()) change('search', 1);
                    else change('pathname', 0);
                    continue;
                }
                if (state === 'authority') { rewind('hostname'); continue; }
                change('done', 0);
                break;
            }
            if (tokens[at].type === 'open') { ++groups; continue; }
            if (groups > 0) {
                if (tokens[at].type !== 'close') continue;
                --groups;
            }
            const next = () => {   // what may follow a host, a port and a path
                if (state !== 'pathname' && is(at, '/')) change('pathname', 0);
                else if (isSearch()) change('search', 1);
                else if (is(at, '#')) change('hash', 1);
            };
            switch (state) {
                case 'init':
                    if (is(at, ':')) rewind('protocol');
                    break;
                case 'protocol':
                    if (is(at, ':')) {
                        special = matchesSpecial(compile(text(), encoder('protocol')));
                        if (is(at + 1, '/') && is(at + 2, '/')) change('authority', 3);
                        else change(special ? 'authority' : 'pathname', 1);
                    }
                    break;
                case 'authority':
                    if (is(at, '@')) rewind('username');
                    else if (is(at, '/') || isSearch() || is(at, '#')) rewind('hostname');
                    break;
                case 'username':
                    if (is(at, ':')) change('password', 1);
                    else if (is(at, '@')) change('hostname', 1);
                    break;
                case 'password':
                    if (is(at, '@')) change('hostname', 1);
                    break;
                case 'hostname':
                    if (is(at, '[')) ++brackets;
                    else if (is(at, ']')) --brackets;
                    else if (is(at, ':') && brackets === 0) change('port', 1);
                    else next();
                    break;
                case 'port':
                case 'pathname':
                    next();
                    break;
                case 'search':
                    if (is(at, '#')) change('hash', 1);
                    break;
            }
        }
        if (result.hostname !== undefined) result.port ??= '';
        return result;
    }

    // ---- URLPatternInit ------------------------------------------------------

    function readInit(value, what) {
        const init = {};
        dictionary(value, what);
        for (const key of ['baseURL', ...COMPONENTS]) if (value[key] !== undefined) init[key] = usv(value[key]);
        return init;
    }

    function isAbsolutePathname(path, asPattern) {
        return path[0] === '/' || (asPattern && (path.startsWith('\\/') || path.startsWith('{/')));
    }

    function urlParts(url, base) {
        const lines = web.urlParse(url, base);
        if (lines === null) return null;
        const [href, , protocol, username, password, , hostname, port, pathname, search, hash] = lines.split('\n');
        return {
            protocol: protocol.slice(0, -1), username, password, hostname, port, pathname,
            search: search.slice(1), hash: hash.slice(1),
            // (An opaque path is all there is after the scheme.)
            opaque: pathname[0] !== '/' && !href.startsWith(protocol + '//'),
        };
    }

    function processInit(init, asPattern) {
        const out = {};
        if (!asPattern) for (const key of COMPONENTS) out[key] = '';
        const has = (...keys) => keys.some((key) => init[key] !== undefined);
        const inherited = (value) => (asPattern ? escapePattern(value) : value);
        let base = null;
        if (has('baseURL')) {
            base = urlParts(init.baseURL) || fail(`the base URL '${init.baseURL}' is no URL`);
            if (!has('protocol')) out.protocol = inherited(base.protocol);
            if (!asPattern && !has('protocol', 'hostname', 'port', 'username')) out.username = base.username;
            if (!asPattern && !has('protocol', 'hostname', 'port', 'username', 'password')) out.password = base.password;
            if (!has('protocol', 'hostname')) out.hostname = inherited(base.hostname);
            if (!has('protocol', 'hostname', 'port')) out.port = base.port;
            if (!has('protocol', 'hostname', 'port', 'pathname')) out.pathname = inherited(base.pathname);
            if (!has('protocol', 'hostname', 'port', 'pathname', 'search')) out.search = inherited(base.search);
            if (!has('protocol', 'hostname', 'port', 'pathname', 'search', 'hash')) out.hash = inherited(base.hash);
        }
        const encode = (kind, value) => (asPattern ? value : canonical(kind, value));
        if (has('protocol')) out.protocol = encode('protocol', init.protocol.replace(/:$/, ''));
        for (const key of ['username', 'password']) if (has(key)) out[key] = encode(key, init[key]);
        if (has('hostname')) {
            out.hostname = asPattern ? init.hostname : isIPv6(init.hostname) ? encodeIPv6(init.hostname) : canonical('hostname', init.hostname);
        }
        if (has('port')) out.port = asPattern ? init.port : canonical('port', init.port, out.protocol);
        if (has('pathname')) {
            out.pathname = init.pathname;
            if (base && !base.opaque && !isAbsolutePathname(out.pathname, asPattern)) {
                const from = inherited(base.pathname), slash = from.lastIndexOf('/');
                if (slash >= 0) out.pathname = from.slice(0, slash + 1) + out.pathname;
            }
            if (!asPattern) {
                out.pathname = canonical(out.protocol === '' || isSpecial(out.protocol) ? 'pathname' : 'opaque-pathname', out.pathname);
            }
        }
        if (has('search')) out.search = encode('search', init.search.replace(/^\?/, ''));
        if (has('hash')) out.hash = encode('hash', init.hash.replace(/^#/, ''));
        return out;
    }

    // ---- the class -----------------------------------------------------------

    const isDictionary = (value) => value === null || typeof value === 'object' || typeof value === 'function';

    class URLPattern {
        #components = {};

        constructor(input = {}, baseURL = undefined, options = undefined) {
            if (baseURL !== undefined && isDictionary(baseURL)) { options = baseURL; baseURL = undefined; }
            const ignoreCase = !!dictionary(options, 'URLPattern').ignoreCase;
            let init;
            if (isDictionary(input)) {
                init = readInit(input || {}, 'URLPattern');
                if (baseURL !== undefined) fail('a base URL beside an object, which has its own');
            } else {
                init = parseConstructorString(usv(input));
                if (baseURL !== undefined) init.baseURL = usv(baseURL);
                else if (init.protocol === undefined) fail(`'${input}' is relative, and has no base URL`);
            }
            const parts = processInit(init, true);
            for (const key of COMPONENTS) parts[key] ??= '*';
            if (isSpecial(parts.protocol) && SPECIAL[parts.protocol] === parts.port) parts.port = '';

            const c = this.#components;
            c.protocol = compile(parts.protocol, encoder('protocol'));
            c.username = compile(parts.username, encoder('username'));
            c.password = compile(parts.password, encoder('password'));
            c.hostname = compile(parts.hostname, isIPv6(parts.hostname) ? encodeIPv6 : encoder('hostname'), { delimiter: '.' });
            c.port = compile(parts.port, encoder('port'));
            c.pathname = matchesSpecial(c.protocol)
                ? compile(parts.pathname, encoder('pathname'), { delimiter: '/', prefix: '/', ignoreCase })
                : compile(parts.pathname, encoder('opaque-pathname'), { ignoreCase });
            c.search = compile(parts.search, encoder('search'), { ignoreCase });
            c.hash = compile(parts.hash, encoder('hash'), { ignoreCase });
        }

        #match(input, baseURL) {
            const components = this.#components;
            const inputs = [];
            let parts;
            if (isDictionary(input)) {
                const init = readInit(input || {}, 'URLPattern');
                if (baseURL !== undefined) fail('a base URL beside an object, which has its own');
                inputs.push(init);
                try {
                    parts = processInit(init, false);
                } catch {
                    return null;
                }
            } else {
                input = usv(input);
                inputs.push(input);
                if (baseURL !== undefined) inputs.push(baseURL = usv(baseURL));
                parts = urlParts(input, baseURL);
                if (!parts) return null;
            }
            const result = { inputs };
            for (const key of COMPONENTS) {
                const { regexp, names } = components[key], found = regexp.exec(parts[key]);
                if (!found) return null;
                const groups = {};
                names.forEach((name, i) => { groups[name] = found[i + 1]; });
                result[key] = { input: parts[key], groups };
            }
            return result;
        }
        test(input = {}, baseURL = undefined) { return this.#match(input, baseURL) !== null; }
        exec(input = {}, baseURL = undefined) { return this.#match(input, baseURL); }

        get protocol() { return this.#components.protocol.pattern; }
        get username() { return this.#components.username.pattern; }
        get password() { return this.#components.password.pattern; }
        get hostname() { return this.#components.hostname.pattern; }
        get port() { return this.#components.port.pattern; }
        get pathname() { return this.#components.pathname.pattern; }
        get search() { return this.#components.search.pattern; }
        get hash() { return this.#components.hash.pattern; }
        get hasRegExpGroups() { return COMPONENTS.some((key) => this.#components[key].custom); }
    }

    expose(URLPattern);
})();
