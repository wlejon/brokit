// Node's `console` module: the Console class, and the global console with the
// methods of it that the host's own has not got. Also `constants`, the old
// name for the numbers of os and fs.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var M = globalThis.__brokit_modules;
    var util = node('util');

    // ── table ────────────────────────────────────────────────────────────────

    function width(text) {
        var n = 0;
        for (var ch of util.stripVTControlCharacters(text)) {
            var c = ch.codePointAt(0);
            if ((c >= 0x300 && c <= 0x36F) || c === 0x200D || (c >= 0xFE00 && c <= 0xFE0F)) continue;
            n += (c >= 0x1100 && c <= 0x115F) || (c >= 0x2E80 && c <= 0xA4CF) || (c >= 0xAC00 && c <= 0xD7A3) ||
                (c >= 0xF900 && c <= 0xFAFF) || (c >= 0xFE30 && c <= 0xFE6F) || (c >= 0xFF00 && c <= 0xFF60) ||
                (c >= 0x1F300 && c <= 0x1FAFF) || (c >= 0x20000 && c <= 0x3FFFD) ? 2 : 1;
        }
        return n;
    }

    function draw(head, columns) {
        var rows = Math.max.apply(null, columns.map(function(c) { return c.length; }));
        var widths = head.map(function(title, i) {
            return columns[i].reduce(function(most, cell) { return Math.max(most, width(cell || '')); }, width(title)) + 2;
        });
        function rule(left, middle, right) {
            return left + widths.map(function(w) { return '\u2500'.repeat(w); }).join(middle) + right + '\n';
        }
        function row(cells) {
            return '\u2502' + cells.map(function(cell, i) {
                return ' ' + cell + ' '.repeat(widths[i] - width(cell) - 1);
            }).join('\u2502') + '\u2502\n';
        }
        var out = rule('\u250C', '\u252C', '\u2510') + row(head) + rule('\u251C', '\u253C', '\u2524');
        for (var r = 0; r < rows; r++) out += row(columns.map(function(c) { return c[r] === undefined ? '' : c[r]; }));
        return out + rule('\u2514', '\u2534', '\u2518').slice(0, -1);
    }

    // The text of console.table(data, properties); null when it is no table.
    function table(data, properties, options) {
        if (data === null || typeof data !== 'object') return null;
        function show(v) {
            return util.inspect(v, Object.assign({ maxArrayLength: 3, breakLength: Infinity }, options, {
                depth: v !== null && typeof v === 'object' && !Array.isArray(v) && Object.keys(v).length > 2 ? -1 : 0
            }));
        }
        var index = [], keys = [], cells = Object.create(null), values = [], anyValue = false;
        var title = '(index)', entries;
        if (data instanceof Map) {
            title = '(iteration index)';
            entries = Array.from(data);
            return draw([title, 'Key', 'Values'], [entries.map(function(e, i) { return String(i); }),
                entries.map(function(e) { return show(e[0]); }), entries.map(function(e) { return show(e[1]); })]);
        }
        if (data instanceof Set || Object.prototype.toString.call(data).slice(-9) === 'Iterator]') {
            title = '(iteration index)';
            entries = Array.from(data).map(function(v, i) { return [String(i), v]; });
        } else {
            entries = Object.keys(data).map(function(k) { return [k, data[k]]; });
        }
        entries.forEach(function(entry, r) {
            var item = entry[1];
            index.push(entry[0]);
            if (item === null || (typeof item !== 'object' && typeof item !== 'function')) {
                values[r] = show(item);
                anyValue = true;
                return;
            }
            (properties || Object.keys(item)).forEach(function(k) {
                if (!cells[k]) { cells[k] = []; keys.push(k); }
                if (Object.prototype.hasOwnProperty.call(item, k)) cells[k][r] = show(item[k]);
            });
        });
        // (Every column as long as there are rows.)
        var columns = [index].concat(keys.map(function(k) { cells[k].length = index.length; return cells[k]; }));
        var head = [title].concat(keys);
        if (anyValue) { values.length = index.length; head.push('Values'); columns.push(values); }
        return draw(head, columns.map(function(c) { return Array.from(c); }));
    }

    function elapsed(ms) {
        if (ms < 1000) return ms.toFixed(3).replace(/\.?0+$/, '') + 'ms';
        if (ms < 60000) return (ms / 1000).toFixed(3) + 's';
        var minutes = Math.floor(ms / 60000), hours = Math.floor(minutes / 60);
        var seconds = ((ms % 60000) / 1000).toFixed(3);
        return hours ? hours + ':' + ('0' + minutes % 60).slice(-2) + ':' + ('0' + Math.floor(ms % 60000 / 1000)).slice(-2) + ' (h:mm:ss)'
            : minutes + ':' + (seconds < 10 ? '0' : '') + seconds + ' (m:ss.mmm)';
    }

    // ── The methods, over out(text) and err(text) ────────────────────────────

    // `state`: { indent, step, options(isError) }. Each takes the console as
    // `this`, but works when taken off it too.
    function methods(out, err, state) {
        var counts = Object.create(null), timers = Object.create(null);
        function format(args, isError) { return util.formatWithOptions.apply(null, [state.options(isError)].concat(Array.prototype.slice.call(args))); }
        function print(to, text) {
            if (state.indent) text = state.indent + text.replace(/\n/g, '\n' + state.indent);
            to(text);
        }
        function label(name) { return name === undefined ? 'default' : String(name); }
        function warn(text) { print(err, 'Warning: ' + text); }
        var c = {
            log: function() { print(out, format(arguments, false)); },
            warn: function() { print(err, format(arguments, true)); },
            error: function() { print(err, format(arguments, true)); },
            dir: function(value, options) {
                print(out, util.inspect(value, Object.assign({ customInspect: false }, state.options(false), options)));
            },
            trace: function() {
                var e = { name: 'Trace', message: format(arguments, true) };
                var stack = String(new Error().stack || '').split('\n').filter(function(line) { return /^\s+at /.test(line); }).slice(1);
                print(err, ['Trace' + (e.message ? ': ' + e.message : '')].concat(stack).join('\n'));
            },
            assert: function(value) {
                if (value) return;
                var rest = Array.prototype.slice.call(arguments, 1);
                if (typeof rest[0] === 'string') rest[0] = 'Assertion failed: ' + rest[0];
                else rest.unshift('Assertion failed');
                print(err, format(rest, true));
            },
            group: function() {
                if (arguments.length) c.log.apply(null, arguments);
                state.indent += state.step;
            },
            groupEnd: function() { state.indent = state.indent.slice(0, Math.max(0, state.indent.length - state.step.length)); },
            table: function(data, properties) {
                if (properties !== undefined && !Array.isArray(properties)) throw node.badArg('properties', 'an instance of Array', properties);
                var text = table(data, properties, state.options(false));
                if (text === null) c.log(data);
                else print(out, text);
            },
            count: function(name) {
                name = label(name);
                counts[name] = (counts[name] || 0) + 1;
                c.log(name + ': ' + counts[name]);
            },
            countReset: function(name) {
                name = label(name);
                if (!counts[name]) warn("Count for '" + name + "' does not exist");
                else delete counts[name];
            },
            time: function(name) {
                name = label(name);
                if (name in timers) warn("Label '" + name + "' already exists for console.time()");
                else timers[name] = performance.now();
            },
            timeEnd: function(name) { if (tell('timeEnd', name, [])) delete timers[label(name)]; },
            timeLog: function(name) { tell('timeLog', name, Array.prototype.slice.call(arguments, 1)); },
            clear: function() {}
        };
        function tell(which, name, rest) {
            name = label(name);
            if (!(name in timers)) { warn("No such label '" + name + "' for console." + which + '()'); return false; }
            c.log.apply(null, ['%s: %s', name, elapsed(performance.now() - timers[name])].concat(rest));
            return true;
        }
        c.info = c.debug = c.dirxml = c.log;
        c.groupCollapsed = c.group;
        c.profile = c.profileEnd = c.timeStamp = function() {};
        return c;
    }

    // ── Console ──────────────────────────────────────────────────────────────

    function Console(stdout, stderr, ignoreErrors) {
        if (!new.target) return new Console(stdout, stderr, ignoreErrors);
        var options = stdout && typeof stdout.write !== 'function' ? stdout : { stdout: stdout, stderr: stderr, ignoreErrors: ignoreErrors };
        var to = options.stdout, toErr = options.stderr || to, quiet = options.ignoreErrors !== false;
        [['stdout', to], ['stderr', toErr]].forEach(function(entry) {
            if (!entry[1] || typeof entry[1].write !== 'function') {
                throw node.error(TypeError, 'ERR_CONSOLE_WRITABLE_STREAM', 'Console expects a writable stream instance for ' + entry[0]);
            }
        });
        function writer(stream) {
            return function(text) {
                function nop() {}
                if (quiet && stream.once) stream.once('error', nop);
                try {
                    stream.write(text + '\n');
                } catch (e) {
                    if (!quiet) throw e;
                } finally {
                    if (quiet && stream.removeListener) stream.removeListener('error', nop);
                }
            };
        }
        function colors(stream) {
            if (options.colorMode === true || options.colorMode === false) return options.colorMode;
            return !!stream.isTTY && (typeof stream.getColorDepth !== 'function' || stream.getColorDepth() > 2);
        }
        var state = {
            indent: '', step: ' '.repeat(options.groupIndentation === undefined ? 2 : options.groupIndentation),
            options: function(isError) { return Object.assign({ colors: colors(isError ? toErr : to) }, options.inspectOptions); }
        };
        Object.assign(this, methods(writer(to), writer(toErr), state));
        this._stdout = to;
        this._stderr = toErr;
    }

    // ── The global one ───────────────────────────────────────────────────────

    var global = globalThis.console;
    (function() {
        var log = global.log, error = global.error;
        var state = { indent: '', step: '  ', options: function() { return {}; } };
        var all = methods(function(text) { log.call(global, text); }, function(text) { error.call(global, text); }, state);
        function put(name) { Object.defineProperty(global, name, { value: all[name], writable: true, configurable: true, enumerable: true }); }

        var group = all.group, indented = false;
        all.group = all.groupCollapsed = function() {
            // What the host prints itself is not indented: from the first
            // group on, all of it goes through here.
            if (!indented) {
                indented = true;
                ['log', 'info', 'debug', 'warn', 'error'].forEach(put);
            }
            group.apply(null, arguments);
        };
        Object.keys(all).forEach(function(name) {
            var own = Object.getOwnPropertyDescriptor(global, name);
            if (!own || own.get) put(name);
        });
        if (!global.Console) Object.defineProperty(global, 'Console', { value: Console, writable: true, configurable: true });
    })();
    M['console'] = global;

    // ── constants ────────────────────────────────────────────────────────────

    var os = node('os').constants || {};
    M['constants'] = Object.assign({}, os.errno, os.priority, os.signals, node('fs').constants);
})();
