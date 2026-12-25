// The events process has from outside the program: 'uncaughtException',
// 'unhandledRejection' and signals. process.js reads this module the first
// time something listens for one of them.
//
// A host with a page's events (`error` and `unhandledrejection` on its global)
// has them heard there. On any other, what a callback of brokit's threw comes
// through reportError, which is defined here, and rejections through the
// runtime's hook (process_events.cpp).

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var process = globalThis.process;
    var web = typeof globalThis.addEventListener === 'function' && typeof globalThis.reportError === 'function';
    var capture = null, first = null, busy = false, wired = false;
    var watched = Object.create(null);

    // Whether the program took the error.
    function caught(err, origin) {
        if (first && first(err)) return true;   // (node_domain.js)
        if (busy) return false;                 // one thrown by who was told of the last
        busy = true;
        try {
            if (process.listenerCount('uncaughtExceptionMonitor') > 0) process.emit('uncaughtExceptionMonitor', err, origin);
            if (capture) { capture(err); return true; }
            if (process.listenerCount('uncaughtException') === 0) return false;
            process.emit('uncaughtException', err, origin);
            return true;
        } finally {
            busy = false;
        }
    }

    // undefined, if the program took it; else what to print.
    function rejected(promise, reason) {
        if (process.listenerCount('unhandledRejection') > 0) {
            try { process.emit('unhandledRejection', reason, promise); } catch (err) { globalThis.reportError(err); }
            return undefined;
        }
        var inspect = node('util').inspect;
        var err = reason instanceof Error ? reason : node.error(Error, 'ERR_UNHANDLED_REJECTION',
            'This error originated either by throwing inside of an async function without a catch block, or by rejecting ' +
            'a promise which was not handled with .catch(). The promise rejected with the reason "' + inspect(reason) + '".');
        return caught(err, 'unhandledRejection') ? undefined : inspect(reason);
    }

    function onError(event) {
        // (A resource that did not load has an 'error' event with no error.)
        if ('error' in event && event.error !== undefined && event.error !== null && caught(event.error, 'uncaughtException')) {
            event.preventDefault();
        }
    }
    function onRejected(event) {
        if (rejected(event.promise, event.reason) === undefined) event.preventDefault();
    }
    function onCaughtLate(event) { process.emit('rejectionHandled', event.promise); }

    function wire() {
        if (wired) return;
        wired = true;
        if (web) {
            globalThis.addEventListener('error', onError);
            globalThis.addEventListener('unhandledrejection', onRejected);
            globalThis.addEventListener('rejectionhandled', onCaughtLate);
            return;
        }
        if (typeof globalThis.reportError !== 'function') {
            Object.defineProperty(globalThis, 'reportError', {
                value: function reportError(err) {
                    try {
                        if (caught(err, 'uncaughtException')) return;
                    } catch (worse) {
                        err = worse;
                    }
                    console.error(err);
                }, writable: true, configurable: true, enumerable: false
            });
        }
        globalThis.__brokit_process_rejected = rejected;
        globalThis.__brokit_process_caught_late = function(promise) {
            try { process.emit('rejectionHandled', promise); } catch (err) { globalThis.reportError(err); }
        };
        globalThis.__brokit_rejections_watch(true);
    }

    globalThis.__brokit_process_signal = function(name, number) {
        try {
            process.emit(name, name, number);
        } catch (err) {
            if (typeof globalThis.reportError === 'function') globalThis.reportError(err);
            else console.error(err);
        }
    };

    // Something listens for `name` now, or nothing does any more.
    function system(name, on) {
        if (!/^SIG/.test(name)) {
            if (on) wire();
            return;
        }
        if (on && (name === 'SIGKILL' || name === 'SIGSTOP')) {
            var err = node.error(Error, 'EINVAL', 'uv_signal_start EINVAL');
            err.syscall = 'uv_signal_start';
            throw err;
        }
        if (!on && !watched[name]) return;
        var number = node('os').constants.signals[name];
        if (number === undefined) return;
        // (Signals are given out where sockets are looked at.)
        if (on && typeof globalThis.__brokit_net_tick !== 'function') void globalThis.__brokit_modules.net;
        watched[name] = globalThis.__brokit_signal_watch(number, on) && on;
    }
    system.first = function(fn) { first = fn; wire(); };
    // The page these were for has gone.
    system.reset = function() {
        capture = first = null;
        wired = false;
        Object.keys(watched).forEach(function(name) { if (watched[name]) system(name, false); });
    };

    function member(name, value) {
        Object.defineProperty(process, name, { value: value, writable: true, configurable: true, enumerable: true });
    }
    member('setUncaughtExceptionCaptureCallback', function(fn) {
        if (fn === null) { capture = null; return; }
        if (typeof fn !== 'function') throw node.badArg('fn', 'of type function or null', fn);
        if (capture) {
            throw node.error(Error, 'ERR_UNCAUGHT_EXCEPTION_CAPTURE_ALREADY_SET',
                '`process.setupUncaughtExceptionCapture()` was called while a capture callback was already active');
        }
        capture = fn;
        wire();
    });
    member('hasUncaughtExceptionCaptureCallback', function() { return capture !== null; });

    globalThis.__brokit_modules['__process_events'] = system;
})();
