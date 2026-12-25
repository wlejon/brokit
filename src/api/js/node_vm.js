// Node's `vm`: Script, contexts, compileFunction.
//
// Code from strings needs the host's evaluator. Where the host has none (an
// executable built ahead of time) every one of these throws what eval does.
// `timeout` is not kept to: nothing can stop a script from this thread.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var contexts = new WeakMap();
    var evaluates = false;

    function needEvaluator() {
        if (evaluates) return;
        globalThis.eval('0');   // throws where code from strings is refused
        evaluates = true;
    }

    function nameOf(options) { return typeof options === 'string' ? options : (options && options.filename) || undefined; }

    function isContext(object) {
        if (object === null || typeof object !== 'object') throw node.badArg('object', 'of type object', object);
        return contexts.has(object);
    }

    function createContext(object, options) {
        if (object === undefined) object = {};
        void options;
        if (object === null || typeof object !== 'object') throw node.badArg('contextObject', 'of type object', object);
        if (contexts.has(object)) return object;
        needEvaluator();
        // The builtins are put on the object; what it had of those names is
        // the program's, and stays.
        var own = Object.getOwnPropertyDescriptors(object);
        var id = globalThis.__brokit_vm_context(object);
        Object.keys(own).concat(Object.getOwnPropertySymbols(own)).forEach(function(key) {
            var now = Object.getOwnPropertyDescriptor(object, key);
            if (now && now.configurable && now.value !== own[key].value) Object.defineProperty(object, key, own[key]);
        });
        contexts.set(object, id);
        return object;
    }

    function run(id, code, options) {
        needEvaluator();
        return globalThis.__brokit_vm_run(id, String(code), nameOf(options));
    }

    class Script {
        #code; #name;
        constructor(code, options) {
            needEvaluator();
            this.#code = String(code);
            this.#name = nameOf(options);
            this.cachedDataRejected = undefined;
            this.sourceMapURL = undefined;
            // A syntax error is this constructor's, not the first run's.
            void new Function(this.#code.replace(/^#!.*/, ''));
        }
        runInThisContext() { return run(0, this.#code, this.#name); }
        runInContext(object) {
            if (!isContext(object)) throw node.badArg('contextifiedObject', 'an vm.Context', object);
            return run(contexts.get(object), this.#code, this.#name);
        }
        runInNewContext(object, options) { return this.runInContext(createContext(object, options)); }
        createCachedData() { return globalThis.Buffer.alloc(0); }
    }

    function compileFunction(code, params, options) {
        needEvaluator();
        if (params !== undefined && !Array.isArray(params)) throw node.badArg('params', 'an instance of Array', params);
        var context = options && options.parsingContext;
        if (!context) return Function.apply(null, (params || []).concat([String(code)]));
        if (!isContext(context)) throw node.badArg('options.parsingContext', 'an vm.Context', context);
        return run(contexts.get(context), '(function(' + (params || []).join(', ') + ') {\n' + code + '\n})', options);
    }

    globalThis.__brokit_modules['vm'] = {
        Script: Script,
        createContext: createContext,
        createScript: function(code, options) { return new Script(code, options); },
        isContext: isContext,
        runInThisContext: function(code, options) { return run(0, code, options); },
        runInContext: function(code, object, options) {
            if (!isContext(object)) throw node.badArg('contextifiedObject', 'an vm.Context', object);
            return run(contexts.get(object), code, options);
        },
        runInNewContext: function(code, object, options) {
            return run(contexts.get(createContext(object)), code, options);
        },
        compileFunction: compileFunction,
        constants: { USE_MAIN_CONTEXT_DEFAULT_LOADER: Symbol('vm_dynamic_import_main_context_default') }
    };
})();
