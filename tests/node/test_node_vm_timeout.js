// vm's `timeout`: a script that takes too long is ended, whatever it does
// about it, and the program goes on.

const vm = require('vm');

function code(fn) {
    try { fn(); return 'nothing'; } catch (e) { return e.code || e.message; }
}

assertEqual(vm.runInNewContext('a + 1', { a: 2 }, { timeout: 5000 }), 3, 'one that is done in time');
assertEqual(code(() => vm.runInThisContext('for (;;) {}', { timeout: 30 })), 'ERR_SCRIPT_EXECUTION_TIMEOUT', 'one that never ends');
assertEqual(code(() => vm.runInNewContext('while (true) { try { for (;;) {} } catch (e) {} finally { n++; } }', { n: 0 }, { timeout: 30 })),
    'ERR_SCRIPT_EXECUTION_TIMEOUT', 'one that catches everything');
assertEqual(code(() => vm.runInThisContext('throw new Error("mine")', { timeout: 5000 })), 'mine', 'its own error');

const script = new vm.Script('globalThis.count = (globalThis.count || 0) + 1; if (spin) for (;;) {} count');
const context = vm.createContext({ spin: true });
assertEqual(code(() => script.runInContext(context, { timeout: 500 })), 'ERR_SCRIPT_EXECUTION_TIMEOUT', 'a Script');
context.spin = false;
assertEqual(script.runInContext(context, { timeout: 5000 }), 2, 'its context can be used again');

assertEqual(code(() => vm.runInThisContext('1', { timeout: 0 })), 'ERR_OUT_OF_RANGE', 'a timeout of nothing');
assertEqual(code(() => vm.runInThisContext('1', { timeout: '5' })), 'ERR_INVALID_ARG_TYPE', 'a timeout that is no number');
