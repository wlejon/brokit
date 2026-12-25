// The frames of a stack as objects: util.getCallSites(), and for a program
// that sets Error.prepareStackTrace, what it is called with by
// Error.captureStackTrace(). (The stack of a new Error is text either way.)

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var capture = Error.captureStackTrace;

    // From a line of a stack: 'at name (file:1:2)', 'at file:1:2'.
    function CallSite(line) {
        var text = line.replace(/^\s*at /, '');
        var m = /^(.*) \((.*?):(\d+)(?::(\d+))?\)$/.exec(text) || /^()(.*?):(\d+)(?::(\d+))?$/.exec(text);
        var name = m ? m[1] || '' : text.replace(/ \(.*$/, '');
        Object.defineProperty(this, '_at', { value: {
            text: text, async: /^async /.test(name), makes: /^(?:async )?new /.test(name),
            name: name.replace(/^async /, '').replace(/^new /, '') || null,
            file: m ? m[2] : null, line: m ? Number(m[3]) : null, column: m && m[4] ? Number(m[4]) : m ? 1 : null
        } });
    }
    function answers(names, get) {
        names.split(' ').forEach(function(name) { CallSite.prototype[name] = function() { return get(this._at); }; });
    }
    answers('getFunctionName', function(at) { return at.name; });
    answers('getFileName getScriptNameOrSourceURL', function(at) { return at.file; });
    answers('getLineNumber', function(at) { return at.line; });
    answers('getColumnNumber', function(at) { return at.column; });
    answers('isAsync', function(at) { return at.async; });
    answers('isConstructor', function(at) { return at.makes; });
    answers('isNative', function(at) { return at.file === null; });
    answers('isToplevel', function(at) { return !at.makes; });
    answers('isEval isPromiseAll', function() { return false; });
    answers('getThis getFunction getEvalOrigin', function() { return undefined; });
    answers('getTypeName getMethodName getPromiseIndex', function() { return null; });
    answers('toString', function(at) { return at.text; });

    // Of whoever called `from`.
    function sitesOf(object, from) {
        capture.call(Error, object, from);
        return String(object.stack || '').split('\n').filter(function(line) { return /^\s*at /.test(line); })
            .map(function(line) { return new CallSite(line); });
    }

    Object.defineProperty(Error, 'prepareStackTrace', { value: undefined, writable: true, configurable: true, enumerable: false });
    Error.captureStackTrace = function captureStackTrace(object, from) {
        var prepare = Error.prepareStackTrace;
        if (typeof from !== 'function') from = captureStackTrace;
        if (typeof prepare !== 'function') { capture.call(Error, object, from); return; }
        var stack = prepare.call(Error, object, sitesOf(object, from));
        Object.defineProperty(object, 'stack', { value: stack, writable: true, configurable: true, enumerable: false });
    };

    var util = globalThis.__brokit_modules.util;
    if (util) {
        util.getCallSites = function getCallSites(count, options) {
            if (count !== null && typeof count === 'object') { options = count; count = undefined; }
            void options;       // (the positions are already the sources' own)
            if (count === undefined) count = 8;
            if (typeof count !== 'number') throw node.badArg('frameCount', 'of type number', count);
            if (!(count >= 1 && count <= 200)) throw node.outOfRange('frameCount', '>= 1 && <= 200', count);
            var limit = Error.stackTraceLimit;
            Error.stackTraceLimit = count;
            try {
                return sitesOf({}, getCallSites).slice(0, count).map(function(site) {
                    var at = site._at;
                    return { functionName: at.name || '', scriptId: '0', scriptName: at.file || '', lineNumber: at.line || 0, columnNumber: at.column || 0, column: at.column || 0 };
                });
            } finally {
                Error.stackTraceLimit = limit;
            }
        };
    }
})();
