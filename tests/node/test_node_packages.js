// What npm packages ask of Node besides its better known calls: call sites
// (depd, under Express), fs.glob, and what undici's fetch looks for.

const fs = require('fs');
const net = require('net');
const path = require('path');
const util = require('util');

let finished = false;
const alive = net.createServer().listen(0, '127.0.0.1');
globalThis.__test_onDone = () => assert(finished, 'every part of the test ran');

// ── Call sites, as depd asks for them ──
function sites() {
    const before = Error.prepareStackTrace, held = {};
    Error.prepareStackTrace = (_, stack) => stack;
    Error.captureStackTrace(held);
    const stack = held.stack;
    Error.prepareStackTrace = before;
    return stack;
}
function caller() { const found = sites(); return found; }
const stack = caller();
assert(Array.isArray(stack) && stack.length >= 2, 'an array of call sites');
assertEqual([stack[0].getFunctionName(), stack[1].getFunctionName()], ['sites', 'caller'], 'whose they are');
assert(stack[0].getLineNumber() > 0 && typeof stack[0].getFileName() === 'string' && !stack[0].isEval(), 'and where');
const plain = {};
Error.captureStackTrace(plain);
assertEqual(typeof plain.stack, 'string', 'text again without the hook');
function where() { const [first] = util.getCallSites(1); return first; }
assertEqual(where().functionName, 'where', 'util.getCallSites');

const { performance } = require('perf_hooks');
assertEqual(typeof performance.markResourceTiming, 'function', 'markResourceTiming');
const url = URL.createObjectURL(new Blob(['x']));
assertEqual(require('buffer').resolveObjectURL(url).size, 1, 'resolveObjectURL');
assertEqual(require('buffer').resolveObjectURL('blob:none'), undefined, 'of none');

// ── glob ──
const dir = 'glob_scratch';
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(path.join(dir, 'a', 'b'), { recursive: true });
for (const name of ['one.js', 'two.ts', 'a/three.js', 'a/b/four.js', 'a/b/five.txt']) fs.writeFileSync(path.join(dir, name), '');
const shown = (list) => list.map((n) => n.split(path.sep).join('/')).sort();
assertEqual(shown(fs.globSync('**/*.js', { cwd: dir })), ['a/b/four.js', 'a/three.js', 'one.js'], 'globSync');
assertEqual(shown(fs.globSync(['*.{js,ts}', 'a/b/*'], { cwd: dir, exclude: ['**/*.txt'] })), ['a/b/four.js', 'one.js', 'two.ts'], 'several, and exclude');
assertEqual(shown(fs.globSync(dir + '/a/*.js')), [dir + '/a/three.js'], 'from here');
assertEqual(fs.globSync('*.js', { cwd: dir, withFileTypes: true })[0].isFile(), true, 'withFileTypes');

(async () => {
    try {
        const found = [];
        for await (const name of fs.promises.glob('a/**/*.js', { cwd: dir })) found.push(name);
        assertEqual(shown(found), ['a/b/four.js', 'a/three.js'], 'promises.glob');
        assertEqual((await util.promisify(fs.glob)('*.ts', { cwd: dir })).length, 1, 'glob');
    } catch (e) {
        assert(false, 'threw: ' + (e && e.stack || e));
    }
    fs.rmSync(dir, { recursive: true, force: true });
    finished = true;
    alive.close();
})();
