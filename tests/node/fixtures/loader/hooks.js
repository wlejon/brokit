let suffix = '';

exports.initialize = (data) => { suffix = data.suffix; };
exports.load = (url, context, next) => (url === 'given:words'
    ? { format: 'commonjs', source: `module.exports = 'words${suffix}';`, shortCircuit: true } : next(url, context));
exports.resolve = (specifier, context, next) => (specifier === 'given:words' ? { url: specifier, shortCircuit: true } : next(specifier, context));
