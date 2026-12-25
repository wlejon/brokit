// util.getCallSites(): the frames of the stack as plain objects, by way of
// Error.prepareStackTrace, which bronze calls with V8's call sites.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var capture = Error.captureStackTrace;

    // `count` of them, of whoever called `from`.
    function sitesOf(count, from) {
        var before = Error.prepareStackTrace, limit = Error.stackTraceLimit, held = {};
        Error.prepareStackTrace = function(_, sites) { return sites; };
        Error.stackTraceLimit = count;
        try {
            capture.call(Error, held, from);
        } finally {
            Error.prepareStackTrace = before;
            Error.stackTraceLimit = limit;
        }
        return Array.isArray(held.stack) ? held.stack : [];
    }

    var util = globalThis.__brokit_modules.util;
    if (util) {
        util.getCallSites = function getCallSites(count, options) {
            if (count !== null && typeof count === 'object') { options = count; count = undefined; }
            void options;       // (the positions are already the sources' own)
            if (count === undefined) count = 8;
            if (typeof count !== 'number') throw node.badArg('frameCount', 'of type number', count);
            if (!(count >= 1 && count <= 200)) throw node.outOfRange('frameCount', '>= 1 && <= 200', count);
            return sitesOf(Math.floor(count), getCallSites).map(function(site) {
                var column = site.getColumnNumber() || 0;
                return {
                    functionName: site.getFunctionName() || '', scriptId: '0', scriptName: site.getFileName() || '',
                    lineNumber: site.getLineNumber() || 0, columnNumber: column, column: column
                };
            });
        };
    }
})();
