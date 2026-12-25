// require() of files and packages, what a module knows of itself, and the
// loader's hooks.

const path = require('path');
const fs = require('fs');
const Module = require('module');

function thrown(fn) { try { fn(); } catch (e) { return e; } return null; }

const main = require('./fixtures/loader/main.js');
const dir = path.dirname(main.resolved);
const from = Module.createRequire(path.join(dir, 'x.js'));

// ── Packages ──
assertEqual([main.plain.name, main.plain.version], ['plain', '1.2.3'], 'a package by its name, and its main without an extension');
assertEqual([main.plain.parent, main.plain.loaded, main.plain.main], [path.join(dir, 'main.js'), false, false], 'module.parent, loaded and require.main');
assertEqual(from('plain'), main.plain, 'one instance');
assertEqual(from('mapped'), { kind: 'cjs', own: 1 }, 'exports by condition, by pattern, and of itself');
assertEqual(thrown(() => from('mapped/hidden')).code, 'ERR_PACKAGE_PATH_NOT_EXPORTED', 'what a package keeps to itself');
assertEqual(thrown(() => from('mapped/index.cjs')).code, 'ERR_PACKAGE_PATH_NOT_EXPORTED', 'and what it does not name');
assertEqual(thrown(() => from('absent')).code, 'MODULE_NOT_FOUND', 'no such package');
assertEqual(thrown(() => from('node:absent')).code, 'ERR_UNKNOWN_BUILTIN_MODULE', 'no such module of Node\'s');

// ── require's members ──
assertEqual([main.resolved, main.cached, main.self], [path.join(dir, 'part.js'), true, true], 'require.resolve, require.cache, module');
assertEqual(main.paths[0], path.join(dir, 'node_modules'), 'require.resolve.paths');
assertEqual(require.resolve('fs'), 'fs', 'a built-in module resolves to its name');
assertEqual(require.resolve('./part', { paths: [dir] }), main.resolved, 'require.resolve from elsewhere');
assertEqual(main.again().run, 1, 'run once');
assertEqual(main.again().run, 1, 'and kept');
delete require.cache[main.resolved];
assertEqual(main.again().run, 2, 'and run again once it is out of the cache');
assert(Object.keys(require.cache).includes(main.resolved), 'the cache lists files');
require.cache[main.resolved].exports = 'replaced';
assertEqual(main.again(), 'replaced', 'exports put in the cache');
delete require.cache[main.resolved];

// ── Module ──
const made = new Module(path.join(dir, 'made.js'));
made.filename = made.id;
made._compile('exports.sum = require("./part").value + 1; exports.at = __filename;', made.id);
assertEqual(made.exports, { sum: 'part1', at: made.id }, '_compile');
assert(!(made.id in require.cache), 'which caches nothing');
assertEqual(Module._nodeModulePaths(dir)[0], path.join(dir, 'node_modules'), '_nodeModulePaths');
assertEqual(Module.findPackageJSON('plain', path.join(dir, 'x.js')), path.join(dir, 'node_modules', 'plain', 'package.json'), 'findPackageJSON');
const map = new Module.SourceMap({ version: 3, sources: ['a.ts'], names: ['n'], mappings: 'AAAA;AACA,IAAIA' });
assertEqual(map.findEntry(1, 5), { generatedLine: 1, generatedColumn: 4, originalSource: 'a.ts', originalLine: 1, originalColumn: 4, name: 'n' }, 'SourceMap');
assertEqual(Module.enableCompileCache().status, Module.constants.compileCacheStatus.DISABLED, 'enableCompileCache');

// ── A package out of the gate's reach is not there ──
__test_setAccessPolicy({ fsDenyUnder: [path.join(dir, 'node_modules')] });
assertEqual(thrown(() => from('plain')).code, 'MODULE_NOT_FOUND', 'a package that may not be read');
assertEqual(thrown(() => from('./node_modules/plain/lib/entry.js')).code, 'EACCES', 'and its file by path, though it was loaded before');
__test_clearAccessPolicy();

// ── ES modules, on a host that compiles while it runs ──
if (globalThis.__test_useEvaluator) {
    __test_useEvaluator(true);
    const esm = from('./esm.mjs');
    assertEqual([esm.default, esm.four], ['the default', 4], 'require() of an ES module');
    assertEqual(from('./esm.mjs') === esm, true, 'one instance of it');
    __test_useEvaluator(false);
}

// ── Hooks, last: from here on every require() comes by them ──
const seen = [];
const hook = Module.registerHooks({
    resolve(specifier, context, next) {
        if (specifier === 'made:up') return { url: 'made:up', format: 'commonjs', shortCircuit: true };
        const at = next(specifier, context);
        seen.push(at.format);
        return at;
    },
    load(url, context, next) {
        if (url === 'made:up') return { format: 'commonjs', source: 'exports.from = "a hook";', shortCircuit: true };
        const got = next(url, context);
        if (url.endsWith('/part.js')) return { format: 'commonjs', source: String(got.source).replace("'part'", "'changed'") };
        return got;
    }
});
assertEqual(from('made:up').from, 'a hook', 'a module that is no file');
delete require.cache[main.resolved];
assertEqual(from('./part').value, 'changed', 'a file\'s text changed as it is loaded');
assertEqual(from('fs') === fs, true, 'a built-in module by way of hooks');
assertEqual(from('plain'), main.plain, 'one loaded before');
assertEqual(seen, ['commonjs', 'builtin', 'commonjs'], 'what each was resolved to');
hook.deregister();
delete require.cache[main.resolved];
assertEqual(from('./part').value, 'part', 'deregister');

Module.register('./hooks.js', require('url').pathToFileURL(path.join(dir, 'x.js')), { data: { suffix: '!' } });
assertEqual(from('given:words'), 'words!', 'Module.register');
const promised = Module.registerHooks({ load: async (url, context, next) => next(url, context) });
delete require.cache[main.resolved];
assertEqual(thrown(() => from('./part')).code, 'ERR_FEATURE_UNAVAILABLE_ON_PLATFORM', 'a hook that answers later');
promised.deregister();

// ── And the older ways ──
const compile = Module._extensions['.js'];
Module._extensions['.js'] = (module, filename) => {
    const before = module._compile;
    module._compile = function(code, name) {
        module._compile = before;
        module._compile(code.replace("'part'", "'by extension'"), name);
    };
    compile(module, filename);
};
delete require.cache[main.resolved];
assertEqual(from('./part').value, 'by extension', "Module._extensions['.js']");
Module._extensions['.js'] = compile;

const load = Module._load;
Module._load = function(request, parent, isMain) {
    return request === 'stand-in' ? { asked: path.basename(parent.filename) } : load.call(this, request, parent, isMain);
};
assertEqual(from('stand-in'), { asked: 'x.js' }, 'Module._load');
Module._load = load;
