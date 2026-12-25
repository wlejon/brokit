const plain = require('plain');

exports.plain = plain;
exports.resolved = require.resolve('./part');
exports.paths = require.resolve.paths('plain');
exports.cached = require.cache[__filename] === module;
exports.self = module instanceof require('module');
exports.again = () => require('./part');
