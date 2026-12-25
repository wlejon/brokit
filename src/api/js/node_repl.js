// Node's `repl`: lines read, run and printed, over readline and vm.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var util = node('util');
    var vm = node('vm');
    var readline = node('readline');

    class Recoverable extends SyntaxError {
        constructor(err) {
            super();
            this.err = err;
        }
    }

    // Whether the text stops in the middle: a bracket, a string of several
    // lines or a comment still open. Asked only of what would not compile.
    function unfinished(code) {
        var open = [], i = 0;
        while (i < code.length) {
            var c = code.charAt(i), two = code.substr(i, 2);
            if (open[open.length - 1] === '`') {
                if (c === '\\') i++;
                else if (c === '`') open.pop();
                else if (two === '${') { open.push('${'); i++; }
            } else if (two === '//') {
                while (i < code.length && code.charAt(i) !== '\n') i++;
            } else if (two === '/*') {
                var end = code.indexOf('*/', i + 2);
                if (end < 0) return true;
                i = end + 1;
            } else if (c === '"' || c === "'") {
                i++;
                while (i < code.length && code.charAt(i) !== c && code.charAt(i) !== '\n') i += code.charAt(i) === '\\' ? 2 : 1;
                if (i >= code.length) return /\\\n$/.test(code);
            } else if (c === '`' || c === '(' || c === '[' || c === '{') {
                open.push(c);
            } else if (c === ')' || c === ']' || c === '}') {
                var was = open.pop();
                if ({ ')': '(', ']': '[', '}': '{' }[c] !== was && !(c === '}' && was === '${')) return false;
            }
            i++;
        }
        return open.length > 0;
    }

    class REPLServer extends readline.Interface {
        constructor(prompt, stream, evaluate, useGlobal, ignoreUndefined, replMode) {
            var o = prompt !== null && typeof prompt === 'object' ? prompt
                : { prompt: prompt, stream: stream, eval: evaluate, useGlobal: useGlobal, ignoreUndefined: ignoreUndefined, replMode: replMode };
            if (o.breakEvalOnSigint && o.eval) {
                throw node.error(TypeError, 'ERR_INVALID_REPL_EVAL_CONFIG', 'Cannot specify both "breakEvalOnSigint" and "eval" for REPL');
            }
            var output = o.output || o.stream || globalThis.process.stdout;
            super({
                input: o.input || o.stream || globalThis.process.stdin, output: output, terminal: o.terminal,
                prompt: o.prompt === undefined ? '> ' : o.prompt, historySize: o.historySize,
                completer: o.completer || function(line, cb) { self.completeOnGlobal(line, cb); }
            });
            var self = this;
            this.useGlobal = !!o.useGlobal;
            this.ignoreUndefined = !!o.ignoreUndefined;
            this.useColors = o.useColors === undefined ? !!(output.isTTY && output.hasColors && output.hasColors()) : !!o.useColors;
            this.replMode = o.replMode || module.REPL_MODE_SLOPPY;
            this.eval = o.eval || this._evaluate;
            this.writer = o.writer || function(value) { return util.inspect(value, Object.assign({}, module.writer.options, { colors: self.useColors })); };
            this.commands = Object.create(null);
            this.editorMode = false;
            this.lastError = undefined;
            this._buffered = '';
            this._run = 0;
            Object.keys(standard).forEach(function(name) { self.defineCommand(name, standard[name]); });
            this.resetContext();
            this.on('line', function(line) { self._take(line); });
            this.on('SIGINT', function() {
                var was = self._buffered !== '' || self.line !== '';
                self.clearBufferedCommand();
                self.line = '';
                self.cursor = 0;
                self.output.write('\n');
                if (!was && self._asked) { self.close(); return; }
                self._asked = !was;
                if (!was) self.output.write('(To exit, press Ctrl+C again or Ctrl+D or type .exit)\n');
                self.displayPrompt();
            });
            this.on('close', function() { self.emit('exit'); });
            this.displayPrompt();
        }

        createContext() {
            if (this.useGlobal) return globalThis;
            var context = vm.createContext();
            // What a program finds global, the global object's own builtins excepted.
            ['console', 'process', 'Buffer', 'setTimeout', 'setInterval', 'setImmediate', 'clearTimeout', 'clearInterval',
             'clearImmediate', 'queueMicrotask', 'URL', 'URLSearchParams', 'TextEncoder', 'TextDecoder', 'AbortController',
             'fetch', 'structuredClone', 'performance', 'atob', 'btoa'].forEach(function(name) {
                if (globalThis[name] !== undefined) context[name] = globalThis[name];
            });
            context.global = context;
            return context;
        }
        resetContext() {
            this.context = this.createContext();
            if (!('require' in this.context)) {
                this.context.require = node('module').createRequire(node('path').join(globalThis.process.cwd(), '<repl>'));
            }
            if (!('module' in this.context)) this.context.module = { id: '<repl>', exports: {} };
            this._kept = {};
            var self = this;
            ['_', '_error'].forEach(function(name) {
                Object.defineProperty(self.context, name, { value: undefined, writable: true, configurable: true, enumerable: false });
            });
            this.emit('reset', this.context);
        }

        // The last value or error under its name, until the program gives the name a value of its own.
        _keep(name, value) {
            var there = this.context[name], kept = this._kept[name];
            if (there !== kept && !(there !== there && kept !== kept)) return;
            this.context[name] = this._kept[name] = value;
        }

        // A braces-only line is an object, unless it is no expression.
        _evaluate(code, context, file, cb) {
            var out, self = this;
            function run(text) {
                if (self.useGlobal) return vm.runInThisContext(text, { filename: file });
                return vm.runInContext(text, context, { filename: file });
            }
            try {
                if (/^\s*\{/.test(code) && !/;\s*$/.test(code)) {
                    try { out = run('(' + code.trim() + ')\n'); } catch (err) {
                        if (!err || err.name !== 'SyntaxError') throw err;   // (the context has an Error of its own)
                        out = run(code);
                    }
                } else {
                    out = run(code);
                }
            } catch (err) {
                if (err && err.name === 'SyntaxError' && unfinished(code)) err = new Recoverable(err);
                cb(err);
                return;
            }
            cb(null, out);
        }

        _take(line) {
            this._asked = false;
            var m = /^\s*\.([a-zA-Z]+)\s*(.*)$/.exec(line);
            if (m && (this._buffered === '' || m[1] === 'break' || m[1] === 'clear')) {
                if (this.commands[m[1]]) { this.commands[m[1]].action.call(this, m[2]); return; }
                this.output.write('Invalid REPL keyword\n');
                this.displayPrompt();
                return;
            }
            var self = this, code = this._buffered + line + '\n', run = ++this._run;
            if (code.trim() === '') { this.displayPrompt(); return; }
            this.eval(code, this.context, 'REPL' + run, function(err, value) {
                if (err instanceof Recoverable) {
                    self._buffered = code;
                    self.displayPrompt();
                    return;
                }
                self._buffered = '';
                if (err) {
                    self.lastError = err;
                    self._keep('_error', err);
                    self.output.write('Uncaught ' + (err instanceof Error || (err && err.stack) ? String(err.stack || err) : self.writer(err)) + '\n');
                } else {
                    if (value !== undefined || !self.ignoreUndefined) self.output.write(self.writer(value) + '\n');
                    self.last = value;
                    self._keep('_', value);
                }
                if (!self.closed) self.displayPrompt();
            });
        }

        defineCommand(name, command) {
            if (typeof command === 'function') command = { action: command };
            else if (!command || typeof command.action !== 'function') throw node.badArg('cmd.action', 'of type function', command && command.action);
            this.commands[name] = command;
        }
        displayPrompt(keepCursor) {
            if (this._buffered === '') { this.prompt(keepCursor); return; }
            var own = this.getPrompt();
            this.setPrompt('| ');
            this.prompt(keepCursor);
            this.setPrompt(own);
        }
        clearBufferedCommand() { this._buffered = ''; }

        // The names of the context, or of what stands before the last dot.
        completeOnGlobal(line, cb) {
            var m = /((?:[\w$]+\.)*)([\w$]*)$/.exec(line), names = [], self = this;
            if (/^\s*\.\w*$/.test(line)) {
                var part = line.trim().slice(1);
                cb(null, [Object.keys(this.commands).filter(function(n) { return n.indexOf(part) === 0; }).map(function(n) { return '.' + n; }), line.trim()]);
                return;
            }
            var of = this.context;
            m[1].split('.').filter(Boolean).forEach(function(name) {
                // (A getter is not run for it.)
                var d, o = of;
                while (o !== null && o !== undefined && !(d = Object.getOwnPropertyDescriptor(Object(o), name))) o = Object.getPrototypeOf(Object(o));
                of = d && 'value' in d ? d.value : undefined;
            });
            for (var o = of === undefined || of === null ? null : Object(of); o; o = Object.getPrototypeOf(o)) {
                Object.getOwnPropertyNames(o).forEach(function(n) { if (names.indexOf(n) < 0) names.push(n); });
            }
            if (m[1] === '' && !self.useGlobal) Object.getOwnPropertyNames(globalThis).forEach(function(n) { if (n.indexOf('__') !== 0 && n in self.context && names.indexOf(n) < 0) names.push(n); });
            cb(null, [names.filter(function(n) { return n.indexOf(m[2]) === 0 && /^[\w$]+$/.test(n); }).sort()
                .map(function(n) { return m[1] + n; }), m[1] + m[2]]);
        }

        // Its history kept in a file, newest line last.
        setupHistory(file, cb) {
            if (file !== null && typeof file === 'object') { cb = file.onHistoryFileLoaded || cb; file = file.filePath; }
            var self = this, fs = node('fs');
            node.needFunction('cb', cb);
            fs.promises.readFile(file, 'utf8').catch(function(err) {
                if (err.code !== 'ENOENT') throw err;
                return '';
            }).then(function(text) {
                self.history = text.split(/\r?\n/).filter(Boolean).slice(-self.historySize).reverse();
                self.on('history', function(lines) {
                    try { fs.writeFileSync(file, lines.slice().reverse().join('\n') + '\n'); } catch (err) { /* it is only the history */ }
                });
                cb(null, self);
            }).catch(function(err) { cb(err); });
        }
    }

    var standard = {
        break: { help: 'Sometimes you get stuck, this gets you out', action: function() { this.clearBufferedCommand(); this.displayPrompt(); } },
        clear: {
            help: 'Break, and also clear the local context',
            action: function() {
                this.clearBufferedCommand();
                if (!this.useGlobal) {
                    this.output.write('Clearing context...\n');
                    this.resetContext();
                }
                this.displayPrompt();
            }
        },
        exit: { help: 'Exit the REPL', action: function() { this.close(); } },
        help: {
            help: 'Print this help message',
            action: function() {
                var self = this, names = Object.keys(this.commands).sort();
                var most = Math.max.apply(null, names.map(function(n) { return n.length; }));
                names.forEach(function(n) {
                    var help = self.commands[n].help;
                    self.output.write('.' + n + (help ? ' '.repeat(most - n.length + 3) + help : '') + '\n');
                });
                this.output.write('\nPress Ctrl+C to abort current expression, Ctrl+D to exit the REPL\n');
                this.displayPrompt();
            }
        },
        load: {
            help: 'Load JS from a file into the REPL session',
            action: function(file) {
                try {
                    var text = node('fs').readFileSync(file, 'utf8');
                    this._take(text);
                } catch (err) {
                    this.output.write('Failed to load: ' + file + '\n');
                    this.displayPrompt();
                }
            }
        }
    };

    function writer(value) { return util.inspect(value, writer.options); }
    writer.options = Object.assign({}, util.inspect.defaultOptions, { showProxy: true });

    var module = {
        start: function(prompt, stream, evaluate, useGlobal, ignoreUndefined, replMode) {
            return new REPLServer(prompt, stream, evaluate, useGlobal, ignoreUndefined, replMode);
        },
        REPLServer: REPLServer, Recoverable: Recoverable, writer: writer,
        REPL_MODE_SLOPPY: Symbol('repl-sloppy'), REPL_MODE_STRICT: Symbol('repl-strict'),
        builtinModules: node('module').builtinModules.filter(function(n) { return n.charAt(0) !== '_' && n.indexOf('node:') !== 0; })
    };
    globalThis.__brokit_modules['repl'] = module;
})();
