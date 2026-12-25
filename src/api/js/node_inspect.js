// util.inspect and util.format, printing as Node does: the same line breaks,
// grouping of long arrays, class names, circular marks and colours.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var util = node('util');
    var kCustom = Symbol.for('nodejs.util.inspect.custom');

    var defaults = {
        showHidden: false, depth: 2, colors: false, customInspect: true, showProxy: false,
        maxArrayLength: 100, maxStringLength: 10000, breakLength: 128, compact: 3,
        sorted: false, getters: false, numericSeparator: false
    };
    var colors = {
        reset: [0, 0], bold: [1, 22], dim: [2, 22], italic: [3, 23], underline: [4, 24], blink: [5, 25],
        inverse: [7, 27], hidden: [8, 28], strikethrough: [9, 29], doubleunderline: [21, 24],
        black: [30, 39], red: [31, 39], green: [32, 39], yellow: [33, 39], blue: [34, 39], magenta: [35, 39],
        cyan: [36, 39], white: [37, 39], gray: [90, 39], grey: [90, 39], blackBright: [90, 39],
        redBright: [91, 39], greenBright: [92, 39], yellowBright: [93, 39], blueBright: [94, 39],
        magentaBright: [95, 39], cyanBright: [96, 39], whiteBright: [97, 39],
        bgBlack: [40, 49], bgRed: [41, 49], bgGreen: [42, 49], bgYellow: [43, 49], bgBlue: [44, 49],
        bgMagenta: [45, 49], bgCyan: [46, 49], bgWhite: [47, 49], bgGray: [100, 49], bgGrey: [100, 49],
        bgBlackBright: [100, 49], bgRedBright: [101, 49], bgGreenBright: [102, 49], bgYellowBright: [103, 49],
        bgBlueBright: [104, 49], bgMagentaBright: [105, 49], bgCyanBright: [106, 49], bgWhiteBright: [107, 49],
        framed: [51, 54], overlined: [53, 55]
    };
    var styles = {
        special: 'cyan', number: 'yellow', bigint: 'yellow', boolean: 'yellow', undefined: 'grey', null: 'bold',
        string: 'green', symbol: 'green', date: 'magenta', regexp: 'red', module: 'underline'
    };

    function plain(text) { return text; }
    function coloured(text, style) {
        var c = colors[styles[style]];
        return c ? '\u001b[' + c[0] + 'm' + text + '\u001b[' + c[1] + 'm' : text;
    }

    // ── Strings, numbers, keys ───────────────────────────────────────────────

    function escapeChar(ch) {
        switch (ch) {
            case '\n': return '\\n';
            case '\t': return '\\t';
            case '\r': return '\\r';
            case '\b': return '\\b';
            case '\f': return '\\f';
            case '\v': return '\\v';
            case '\\': return '\\\\';
        }
        var code = ch.charCodeAt(0);
        return code < 256 ? '\\x' + (code < 16 ? '0' : '') + code.toString(16).toUpperCase() : '\\u' + code.toString(16).toUpperCase();
    }

    function quote(text) {
        var q = text.indexOf("'") < 0 ? "'" : text.indexOf('"') < 0 ? '"' :
            text.indexOf('`') < 0 && text.indexOf('${') < 0 ? '`' : "'";
        var out = text.replace(/[\x00-\x1f\x7f-\x9f\\]/g, escapeChar);
        if (q === "'") out = out.replace(/'/g, "\\'");
        return q + out + q;
    }

    function separated(digits) { return digits.replace(/\B(?=(\d{3})+(?!\d))/g, '_'); }

    function formatNumber(paint, n, separator) {
        var text = Object.is(n, -0) ? '-0' : String(n);
        if (separator && /^-?\d+(\.\d+)?$/.test(text)) {
            var parts = text.split('.');
            text = separated(parts[0]);
            if (parts[1]) text += '.' + parts[1].replace(/(\d{3})(?=\d)/g, '$1_');
        }
        return paint(text, 'number');
    }

    function formatPrimitive(ctx, value) {
        switch (typeof value) {
            case 'string':
                var more = '';
                if (value.length > ctx.maxStringLength) {
                    var left = value.length - ctx.maxStringLength;
                    value = value.slice(0, ctx.maxStringLength);
                    more = '... ' + left + ' more character' + (left > 1 ? 's' : '');
                }
                // A long string with lines in it is shown line by line.
                if (ctx.compact !== true && value.length > 16 && value.length > ctx.breakLength - ctx.indent - 4 && value.indexOf('\n') >= 0) {
                    var lines = value.split(/(?<=\n)/);
                    return lines.map(function(line) { return ctx.paint(quote(line), 'string'); })
                        .join(' +\n' + ' '.repeat(ctx.indent + 2)) + more;
                }
                return ctx.paint(quote(value), 'string') + more;
            case 'number': return formatNumber(ctx.paint, value, ctx.numericSeparator);
            case 'bigint':
                return ctx.paint((ctx.numericSeparator ? separated(String(value)) : String(value)) + 'n', 'bigint');
            case 'boolean': return ctx.paint(String(value), 'boolean');
            case 'undefined': return ctx.paint('undefined', 'undefined');
            case 'symbol': return ctx.paint(value.toString(), 'symbol');
        }
        return ctx.paint('null', 'null');
    }

    function formatKey(ctx, key) {
        if (typeof key === 'symbol') return '[' + ctx.paint(key.toString(), 'symbol') + ']';
        if (key === '__proto__') return "['__proto__']";
        return /^[a-zA-Z_][a-zA-Z_0-9]*$/.test(key) ? ctx.paint(key, 'name') : ctx.paint(quote(key), 'string');
    }

    // ── What a value is called ───────────────────────────────────────────────

    function constructorName(value) {
        var first = true;
        for (var o = value; o; o = Object.getPrototypeOf(o)) {
            var d = Object.getOwnPropertyDescriptor(o, 'constructor');
            if (d && typeof d.value === 'function' && d.value.name !== '' && value instanceof d.value) return d.value.name;
            first = false;
        }
        return null;
    }

    function tagOf(value, name) {
        var t;
        try { t = value[Symbol.toStringTag]; } catch (e) { return ''; }
        return typeof t === 'string' && t !== '' && t !== name ? t : '';
    }

    function prefix(name, tag, fallback, size) {
        if (name === null) {
            return '[' + fallback + (size || '') + ': null prototype] ' + (tag && tag !== fallback ? '[' + tag + '] ' : '');
        }
        return name + (size || '') + ' ' + (tag ? '[' + tag + '] ' : '');
    }

    function keysOf(value, showHidden) {
        var keys;
        if (showHidden) return Object.getOwnPropertyNames(value).concat(Object.getOwnPropertySymbols(value));
        try { keys = Object.keys(value); } catch (e) { keys = []; }
        var symbols = Object.getOwnPropertySymbols(value);
        if (symbols.length) {
            keys = keys.concat(symbols.filter(function(s) { return Object.prototype.propertyIsEnumerable.call(value, s); }));
        }
        return keys;
    }

    function isIndex(key) { return typeof key === 'string' && /^(0|[1-9][0-9]*)$/.test(key) && Number(key) < 4294967295; }

    function functionBase(value, name, tag) {
        var text = Function.prototype.toString.call(value);
        if (/^class\b/.test(text)) {
            var base = Object.getPrototypeOf(value);
            var out = '[class ' + (Object.prototype.hasOwnProperty.call(value, 'name') && value.name ? value.name : '(anonymous)');
            if (name !== 'Function' && name !== null) out += ' [' + name + ']';
            if (tag && name !== tag) out += ' [' + tag + ']';
            if (base && base !== Function.prototype && base.name) out += ' extends ' + base.name;
            else if (base === null) out += ' extends [null prototype]';
            return out + ']';
        }
        // (Made by the compiler, a function may not have its source; what it
        // is called still says async or generator.)
        var type = name && /Function$/.test(name) ? name : 'Function';
        var base2 = '[' + type;
        if (name === null) base2 += ' (null prototype)';
        base2 += value.name === '' || typeof value.name !== 'string' ? ' (anonymous)' : ': ' + value.name;
        base2 += ']';
        if (name !== type && name !== null) base2 += ' ' + name;
        if (tag && name !== tag) base2 += ' [' + tag + ']';
        return base2;
    }

    function errorBase(ctx, err, keys) {
        var name = err.name !== undefined && err.name !== null ? String(err.name) : 'Error';
        var message = String(err.message);
        var head = message ? name + ': ' + message : name;
        var stack = typeof err.stack === 'string' && err.stack ? err.stack : '';
        if (!stack) stack = '[' + head + ']';
        else if (stack.indexOf(head) < 0) {
            // A name or message given after it was made.
            var at = stack.search(/^\s+at /m);
            stack = at < 0 ? (message && stack.indexOf(message) >= 0 ? stack : head + '\n' + stack) : head + '\n' + stack.slice(at);
        }
        if (stack.indexOf('\n') < 0 && stack.charAt(0) !== '[') stack = '[' + stack + ']';
        ['name', 'message', 'stack'].forEach(function(k) {
            var i = keys.indexOf(k);
            if (i >= 0 && (k === 'stack' || stack.indexOf(String(err[k])) >= 0)) keys.splice(i, 1);
        });
        if ('cause' in err && keys.indexOf('cause') < 0) keys.push('cause');
        if (Array.isArray(err.errors) && keys.indexOf('errors') < 0) keys.push('errors');
        return ctx.indent ? stack.split('\n').join('\n' + ' '.repeat(ctx.indent)) : stack;
    }

    // ── Values ───────────────────────────────────────────────────────────────

    function formatValue(ctx, value, times, typedArray) {
        if (value === null || (typeof value !== 'object' && typeof value !== 'function')) return formatPrimitive(ctx, value);
        if (ctx.customInspect) {
            var custom = value[kCustom];
            if (typeof custom === 'function' && custom !== inspect && !(value.constructor && value.constructor.prototype === value)) {
                var depth = ctx.depth === null ? null : ctx.depth - times;
                var out = custom.call(value, depth, userOptions(ctx), inspect);
                if (out !== value) {
                    if (out === null || typeof out !== 'object') return typeof out === 'string' ? out.split('\n').join('\n' + ' '.repeat(ctx.indent)) : formatPrimitive(ctx, out);
                    return formatValue(ctx, out, times);
                }
            }
        }
        if (ctx.seen.indexOf(value) >= 0) {
            var index = 1;
            if (!ctx.circular) ctx.circular = new Map([[value, 1]]);
            else if (ctx.circular.has(value)) index = ctx.circular.get(value);
            else { index = ctx.circular.size + 1; ctx.circular.set(value, index); }
            return ctx.paint('[Circular *' + index + ']', 'special');
        }
        return formatRaw(ctx, value, times, typedArray);
    }

    function formatRaw(ctx, value, times) {
        var types = util.types;
        var name = constructorName(value), tag = tagOf(value, name);
        var keys = [], braces = ['{', '}'], base = '', entries = null, isArrayLike = false;
        var shown = ctx.showHidden;

        if (Array.isArray(value)) {
            keys = keysOf(value, shown).filter(function(k) { return !isIndex(k) && k !== 'length'; });
            braces = [name !== 'Array' || tag ? prefix(name, tag, 'Array', '(' + value.length + ')') + '[' : '[', ']'];
            if (value.length === 0 && keys.length === 0) return braces[0] + ']';
            isArrayLike = true;
            entries = formatArray;
        } else if (types.isSet(value)) {
            keys = keysOf(value, shown);
            braces[0] = prefix(name, tag, 'Set', '(' + value.size + ')') + '{';
            if (value.size === 0 && keys.length === 0) return braces[0] + '}';
            entries = formatSet;
        } else if (types.isMap(value)) {
            keys = keysOf(value, shown);
            braces[0] = prefix(name, tag, 'Map', '(' + value.size + ')') + '{';
            if (value.size === 0 && keys.length === 0) return braces[0] + '}';
            entries = formatMap;
        } else if (types.isTypedArray(value)) {
            keys = keysOf(value, shown).filter(function(k) { return !isIndex(k); });
            var kind = Object.prototype.toString.call(value).slice(8, -1);
            braces = [prefix(name, tag === kind ? '' : tag, kind, '(' + value.length + ')') + '[', ']'];
            if (value.length === 0 && keys.length === 0) return braces[0] + ']';
            isArrayLike = true;
            entries = formatTyped;
        } else if (types.isMapIterator(value) || types.isSetIterator(value)) {
            // Its entries cannot be read without using them up.
            return '[' + tagOf(value, '') + '] {  }';
        } else if (typeof value === 'function') {
            keys = keysOf(value, shown);
            base = functionBase(value, name, tag);
            if (keys.length === 0) return ctx.paint(base, 'special');
            base = ctx.paint(base, 'special');
        } else if (types.isRegExp(value)) {
            keys = keysOf(value, shown);
            base = RegExp.prototype.toString.call(value);
            if (name !== 'RegExp') base = prefix(name, tag, 'RegExp') + base;
            base = ctx.paint(base, 'regexp');
            if (keys.length === 0 || tooDeep(ctx, times)) return base;
        } else if (types.isDate(value)) {
            keys = keysOf(value, shown);
            base = isNaN(value.getTime()) ? 'Invalid Date' : value.toISOString();
            if (name !== 'Date') base = prefix(name, tag, 'Date') + base;
            base = ctx.paint(base, 'date');
            if (keys.length === 0) return base;
        } else if (types.isNativeError(value)) {
            keys = keysOf(value, shown);
            base = errorBase(ctx, value, keys);
            if (keys.length === 0) return base;
        } else if (types.isAnyArrayBuffer(value)) {
            keys = keysOf(value, shown);
            braces[0] = prefix(name, tag, 'ArrayBuffer') + '{';
            entries = formatArrayBuffer;
            keys.unshift('byteLength');
        } else if (types.isDataView(value)) {
            keys = keysOf(value, shown);
            braces[0] = prefix(name, tag, 'DataView') + '{';
            keys.unshift('byteLength', 'byteOffset', 'buffer');
        } else if (types.isPromise(value)) {
            keys = keysOf(value, shown);
            braces[0] = prefix(name, tag, 'Promise') + '{';
        } else if (types.isWeakSet(value) || types.isWeakMap(value)) {
            keys = keysOf(value, shown);
            braces[0] = prefix(name, tag, 'WeakSet') + '{';
            entries = function() { return [ctx.paint('<items unknown>', 'special')]; };
        } else if (types.isBoxedPrimitive(value)) {
            keys = keysOf(value, shown);
            var inner = value.valueOf(), of = Object.prototype.toString.call(value).slice(8, -1);
            if (typeof inner === 'string') keys = keys.filter(function(k) { return !isIndex(k) && (k !== 'length' || !shown); });
            base = '[' + of + (name !== of ? name === null ? ' (null prototype)' : ' (' + name + ')' : '') + ': ' +
                formatPrimitive({ paint: plain, maxStringLength: Infinity, compact: true, indent: 0, breakLength: Infinity }, inner) + ']';
            base = ctx.paint(base, typeof inner);
            if (keys.length === 0) return base;
        } else {
            keys = keysOf(value, shown);
            if (Object.prototype.toString.call(value) === '[object Arguments]') {
                braces = ['[Arguments] [', ']'];
                keys = keys.filter(function(k) { return !isIndex(k); });
                isArrayLike = true;
                entries = formatArray;
                if (value.length === 0 && keys.length === 0) return '[Arguments] []';
            } else {
                if (name !== 'Object' || tag) braces[0] = prefix(name, tag, 'Object') + '{';
                if (keys.length === 0) return braces[0] + '}';
            }
        }

        if (tooDeep(ctx, times)) {
            var called = prefix(name, tag, Array.isArray(value) ? 'Array' : 'Object').slice(0, -1);
            return ctx.paint('[' + called + ']', 'special');
        }
        times++;
        ctx.seen.push(value);
        ctx.currentDepth = times;
        var output, indentWas = ctx.indent;
        output = entries ? entries(ctx, value, times) : [];
        for (var i = 0; i < keys.length; i++) output.push(formatProperty(ctx, value, times, keys[i], isArrayLike));
        ctx.indent = indentWas;
        ctx.seen.pop();

        if (ctx.circular && ctx.circular.has(value)) {
            var mark = ctx.paint('<ref *' + ctx.circular.get(value) + '>', 'special');
            if (ctx.compact !== true) base = base === '' ? mark : mark + ' ' + base;
            else braces[0] = mark + ' ' + braces[0];
        }
        if (ctx.sorted) {
            var order = ctx.sorted === true ? undefined : ctx.sorted;
            if (!isArrayLike) output.sort(order);
            else if (keys.length > 1) {
                var tail = output.splice(output.length - keys.length).sort(order);
                output = output.concat(tail);
            }
        }
        return reduce(ctx, output, base, braces, isArrayLike, times, value);
    }

    function tooDeep(ctx, times) { return ctx.depth !== null && times > ctx.depth; }

    function more(n) { return '... ' + n + ' more item' + (n > 1 ? 's' : ''); }

    function formatArray(ctx, value, times) {
        var out = [], most = Math.min(Math.max(0, ctx.maxArrayLength), value.length), i = 0;
        while (i < value.length && out.length < most) {
            if (Object.prototype.hasOwnProperty.call(value, i)) {
                out.push(formatProperty(ctx, value, times, String(i), true, true));
                i++;
                continue;
            }
            var from = i;
            while (i < value.length && !Object.prototype.hasOwnProperty.call(value, i)) i++;
            out.push(ctx.paint('<' + (i - from) + ' empty item' + (i - from > 1 ? 's' : '') + '>', 'undefined'));
        }
        if (i < value.length) out.push(more(value.length - i));
        return out;
    }

    function formatTyped(ctx, value) {
        var out = [], most = Math.min(Math.max(0, ctx.maxArrayLength), value.length);
        for (var i = 0; i < most; i++) out.push(formatPrimitive(ctx, value[i]));
        if (value.length > most) out.push(more(value.length - most));
        return out;
    }

    function formatSet(ctx, value, times) {
        var out = [], most = Math.min(Math.max(0, ctx.maxArrayLength), value.size), i = 0;
        ctx.indent += 2;
        value.forEach(function(v) { if (i++ < most) out.push(formatValue(ctx, v, times)); });
        if (value.size > most) out.push(more(value.size - most));
        ctx.indent -= 2;
        return out;
    }

    function formatMap(ctx, value, times) {
        var out = [], most = Math.min(Math.max(0, ctx.maxArrayLength), value.size), i = 0;
        ctx.indent += 2;
        value.forEach(function(v, k) {
            if (i++ < most) out.push(formatValue(ctx, k, times) + ' => ' + formatValue(ctx, v, times));
        });
        if (value.size > most) out.push(more(value.size - most));
        ctx.indent -= 2;
        return out;
    }

    function formatArrayBuffer(ctx, value) {
        var bytes = new Uint8Array(value), most = Math.min(Math.max(0, ctx.maxArrayLength), bytes.length), hex = [];
        for (var i = 0; i < most; i++) hex.push((bytes[i] < 16 ? '0' : '') + bytes[i].toString(16));
        var text = hex.join(' ');
        if (bytes.length > most) text += ' ... ' + (bytes.length - most) + ' more byte' + (bytes.length - most > 1 ? 's' : '');
        return [ctx.paint('[Uint8Contents]', 'special') + ': <' + text + '>'];
    }

    function formatProperty(ctx, value, times, key, inArray, element) {
        var d = Object.getOwnPropertyDescriptor(value, key) || { value: value[key], enumerable: true };
        var text, gap = ' ';
        if (d.get === undefined && d.set === undefined) {
            var step = ctx.compact !== true || inArray ? 2 : 3;
            ctx.indent += step;
            text = formatValue(ctx, d.value, times);
            if (step === 3 && ctx.breakLength < visibleLength(ctx, text)) gap = '\n' + ' '.repeat(ctx.indent);
            ctx.indent -= step;
        } else if (d.get !== undefined) {
            var label = d.set !== undefined ? 'Getter/Setter' : 'Getter';
            if (ctx.getters && (ctx.getters === true || (ctx.getters === 'get') === (d.set === undefined))) {
                try {
                    var got = d.get.call(value);
                    ctx.indent += 2;
                    text = got === null || typeof got !== 'object'
                        ? ctx.paint('[' + label + ':', 'special') + ' ' + formatPrimitive(ctx, got) + ctx.paint(']', 'special')
                        : ctx.paint('[' + label + ']', 'special') + ' ' + formatValue(ctx, got, times);
                    ctx.indent -= 2;
                } catch (e) {
                    text = ctx.paint('[' + label + ': <Inspection threw (' + (e && e.message) + ')>]', 'special');
                }
            } else {
                text = ctx.paint('[' + label + ']', 'special');
            }
        } else {
            text = ctx.paint('[Setter]', 'special');
        }
        if (element) return text;
        var shown = formatKey(ctx, key);
        if (d.enumerable === false) shown = '[' + (typeof key === 'symbol' ? shown.slice(1, -1) : key) + ']';
        return shown + ':' + gap + text;
    }

    // ── Lines ────────────────────────────────────────────────────────────────

    function strip(text) { return text.replace(/\u001b\[[0-9;]*m/g, ''); }
    function visibleLength(ctx, text) { return ctx.colors ? strip(text).length : text.length; }

    // More than six short entries go in columns.
    function group(ctx, output, value) {
        var total = 0, longest = 0, length = output.length;
        if (ctx.maxArrayLength < output.length) length--;   // (the last says how many more)
        var lengths = [];
        for (var i = 0; i < length; i++) {
            var len = visibleLength(ctx, output[i]);
            lengths.push(len);
            total += len + 2;
            if (len > longest) longest = len;
        }
        var actual = longest + 2;
        if (!(actual * 3 + ctx.indent < ctx.breakLength && (total / actual > 5 || longest <= 6))) return output;
        var bias = Math.sqrt(actual - total / output.length), biased = Math.max(actual - 3 - bias, 1);
        var columns = Math.min(
            Math.round(Math.sqrt(2.5 * biased * length) / biased),
            Math.floor((ctx.breakLength - ctx.indent) / actual), ctx.compact * 4, 15);
        if (columns <= 1) return output;
        var lines = [], widths = [];
        for (var c = 0; c < columns; c++) {
            var w = 0;
            for (var j = c; j < length; j += columns) if (lengths[j] > w) w = lengths[j];
            widths.push(w + 2);
        }
        var right = !!value && (Array.isArray(value) || ArrayBuffer.isView(value));
        for (var v = 0; right && v < output.length && v < length; v++) {
            if (typeof value[v] !== 'number' && typeof value[v] !== 'bigint') right = false;
        }
        for (var r = 0; r < length; r += columns) {
            var end = Math.min(r + columns, length), line = '', at = r;
            for (; at < end - 1; at++) {
                var pad = ' '.repeat(Math.max(0, widths[at - r] - lengths[at] - 2));
                line += right ? pad + output[at] + ', ' : output[at] + ', ' + pad;
            }
            line += right ? ' '.repeat(Math.max(0, widths[at - r] - 2 - lengths[at])) + output[at] : output[at];
            lines.push(line);
        }
        if (length < output.length) lines.push(output[length]);
        return lines;
    }

    function reduce(ctx, output, base, braces, isArrayLike, times, value) {
        if (ctx.compact !== true) {
            if (typeof ctx.compact === 'number' && ctx.compact >= 1) {
                var entries = output.length;
                if (isArrayLike && entries > 6) output = group(ctx, output, value);
                if (ctx.currentDepth - times < ctx.compact && entries === output.length) {
                    var start = output.length + ctx.indent + braces[0].length + base.length + 10;
                    var total = output.length + start;
                    for (var i = 0; i < output.length; i++) total += visibleLength(ctx, output[i]);
                    if (total <= ctx.breakLength && base.indexOf('\n') < 0 && output.join('').indexOf('\n') < 0) {
                        return (base ? base + ' ' : '') + braces[0] + ' ' + output.join(', ') + ' ' + braces[1];
                    }
                }
            }
            var line = '\n' + ' '.repeat(ctx.indent);
            return (base ? base + ' ' : '') + braces[0] + line + '  ' + output.join(',' + line + '  ') + line + braces[1];
        }
        var sum = output.length + braces[0].length;
        for (var k = 0; k < output.length; k++) sum += visibleLength(ctx, output[k]);
        if (sum + output.length <= ctx.breakLength && (base === '' || base.indexOf('\n') < 0)) {
            return braces[0] + (base ? ' ' + base : '') + ' ' + output.join(', ') + ' ' + braces[1];
        }
        var gap = '\n' + ' '.repeat(ctx.indent);
        return braces[0] + (base === '' && braces[0].length === 1 ? ' ' : (base ? ' ' + base : '') + '\n' + gap.slice(1) + '  ') +
            output.join(',' + gap + '  ') + ' ' + braces[1];
    }

    // ── inspect ──────────────────────────────────────────────────────────────

    function userOptions(ctx) {
        var out = {};
        Object.keys(defaults).forEach(function(k) { out[k] = ctx[k]; });
        out.stylize = ctx.paint;
        return out;
    }

    function inspect(value, options) {
        var ctx = Object.assign({}, defaults, { breakLength: 80 });
        if (typeof options === 'boolean') {   // inspect(value, showHidden, depth, colors)
            ctx.showHidden = options;
            if (arguments[2] !== undefined) ctx.depth = arguments[2];
            if (arguments[3] !== undefined) ctx.colors = arguments[3];
        } else if (options && typeof options === 'object') {
            Object.keys(options).forEach(function(k) {
                if (Object.prototype.hasOwnProperty.call(defaults, k) && options[k] !== undefined) ctx[k] = options[k];
            });
        }
        if (ctx.depth === Infinity) ctx.depth = null;
        if (ctx.maxArrayLength === null) ctx.maxArrayLength = Infinity;
        if (ctx.maxStringLength === null) ctx.maxStringLength = Infinity;
        ctx.paint = ctx.colors ? coloured : plain;
        ctx.seen = [];
        ctx.circular = null;
        ctx.indent = 0;
        ctx.currentDepth = 0;
        return formatValue(ctx, value, 0);
    }
    inspect.custom = kCustom;
    inspect.colors = colors;
    inspect.styles = styles;
    Object.defineProperty(inspect, 'defaultOptions', {
        get: function() { return defaults; },
        set: function(o) { Object.assign(defaults, o); }
    });

    // ── format ───────────────────────────────────────────────────────────────

    // %s of an object is its own toString where it has one.
    function toText(arg, options) {
        if (typeof arg === 'number') return formatNumber(plain, arg, false);
        if (typeof arg === 'bigint') return String(arg) + 'n';
        if (typeof arg !== 'object' || arg === null) return String(arg);
        var own = typeof arg.toString === 'function' && arg.toString !== Object.prototype.toString &&
            arg.toString !== Error.prototype.toString && !Array.isArray(arg) && !(arg instanceof Date);
        if (own || arg instanceof Error || arg instanceof Date) return String(arg);
        return inspect(arg, Object.assign({}, options, { depth: 0, colors: false, compact: 3 }));
    }

    function toNumber(arg, how) {
        if (typeof arg === 'bigint') return String(arg) + 'n';
        if (typeof arg === 'symbol') return 'NaN';
        return formatNumber(plain, how(arg), false);
    }

    function formatWithOptions(options, first) {
        var args = Array.prototype.slice.call(arguments, 1), text = '', next = 0, gap = '';
        if (typeof first === 'string') {
            if (args.length === 1) return first;
            next = 1;
            text = first.replace(/%[sdifjoOc%]/g, function(match) {
                if (match === '%%') return '%';
                if (next >= args.length) return match;   // (nothing left for it)
                var arg = args[next++];
                switch (match) {
                    case '%s': return toText(arg, options);
                    case '%d': return typeof arg === 'object' ? 'NaN' : toNumber(arg, Number);
                    case '%i': return typeof arg === 'object' ? 'NaN' : toNumber(arg, function(v) { return parseInt(v, 10); });
                    case '%f': return typeof arg === 'symbol' ? 'NaN' : formatNumber(plain, parseFloat(arg), false);
                    case '%j':
                        try {
                            return String(JSON.stringify(arg));
                        } catch (e) {
                            if (/circular|cyclic/i.test(String(e && e.message))) return '[Circular]';
                            throw e;
                        }
                    case '%o': return inspect(arg, Object.assign({}, options, { showHidden: true, showProxy: true, depth: 4 }));
                    case '%O': return inspect(arg, options);
                }
                return '';   // %c: CSS, for a browser's console
            });
            gap = ' ';
        }
        for (; next < args.length; next++) {
            text += gap + (typeof args[next] === 'string' ? args[next] : inspect(args[next], options));
            gap = ' ';
        }
        return text;
    }

    util.inspect = inspect;
    util.formatWithOptions = formatWithOptions;
    util.format = function() {
        return formatWithOptions.apply(null, [{}].concat(Array.prototype.slice.call(arguments)));
    };
    util.stripVTControlCharacters = function(text) {
        if (typeof text !== 'string') throw node.badArg('str', 'of type string', text);
        return text.replace(/[\u001b\u009b][[\]()#;?]*(?:(?:(?:(?:;[-a-zA-Z\d/#&.:=?%@~_]+)*|[a-zA-Z\d]+(?:;[-a-zA-Z\d/#&.:=?%@~_]*)*)?(?:\u0007|\u001b\\))|(?:(?:\d{1,4}(?:;\d{0,4})*)?[\dA-PR-TZcf-nq-uy=><~]))/g, '');
    };
})();
