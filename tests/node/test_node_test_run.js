// node:test's run(), over files written here, and mock.module().

const fs = require('fs');
const net = require('net');
const path = require('path');
const { run, mock } = require('node:test');

let finished = false;
// (The runner waits for sockets, not for timers: so do the files' processes.)
const alive = net.createServer().listen(0, '127.0.0.1');
globalThis.__test_onDone = () => assert(finished, 'every part of the test ran');

const dir = path.resolve('test_run_scratch');
fs.rmSync(dir, { recursive: true, force: true });
fs.mkdirSync(dir);
function program(name, text) {
    const file = path.join(dir, name);
    fs.writeFileSync(file, `
        const test = require('node:test');
        const alive = require('net').createServer().listen(0, '127.0.0.1');
        test.after(() => alive.close());
        ${text}`);
    return file;
}
const good = program('a.test.js', `
    test('adds', () => {});
    test.describe('group', () => { test.it('inner', () => {}); test.it('other', () => {}); });`);
const bad = program('b.test.js', `
    test('breaks', () => { throw new TypeError('on purpose'); });`);
const here = path.join(dir, 'here.js');
fs.writeFileSync(here, `require('node:test')('in this process', () => {});`);

async function outcome(options) {
    const passed = [], failed = [];
    let summary = null;
    for await (const { type, data } of run(options)) {
        if (type === 'test:pass') passed.push(data.name);
        if (type === 'test:fail') failed.push(data);
        if (type === 'test:summary' && !data.file) summary = data;
    }
    return { passed, failed, summary };
}

(async () => {
    try {
        const all = await outcome({ files: [bad, good], concurrency: 2 });
        assertEqual(all.passed, ['adds', 'inner', 'other', 'group'], 'what passed, in order');
        assertEqual(all.failed.map((f) => f.name), ['breaks'], 'what failed');
        const error = all.failed[0].details.error;
        const cause = error.cause || error;
        assertEqual([cause.name, cause.message], ['TypeError', 'on purpose'], 'and why');
        assertEqual([all.summary.success, all.summary.counts.tests, all.summary.counts.pass, all.summary.counts.fail], [false, 4, 3, 1], 'the summary');

        const some = await outcome({ files: [good], testNamePatterns: ['group inner'] });
        assertEqual(some.passed, ['inner', 'group'], 'testNamePatterns');

        const near = await outcome({ files: [here], isolation: 'none' });
        assertEqual([near.passed, near.summary.success], [['in this process'], true], 'without a process of its own');

        const real = require('os');
        const mocked = mock.module('node:os', { namedExports: { platform: () => 'nowhere' } });
        assertEqual(require('os').platform(), 'nowhere', 'mock.module');
        mocked.restore();
        assert(require('os') === real, 'and restored');
    } catch (e) {
        assert(false, 'threw: ' + (e && e.stack || e));
    }
    finished = true;
    fs.rmSync(dir, { recursive: true, force: true });
    alive.close();
})();
