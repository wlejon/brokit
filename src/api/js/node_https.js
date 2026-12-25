// Node's `https`: http's client over tls sockets. Serving it is not supported
// (see node_tls.js).

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var http = node('http');
    var tls = node('tls');

    function Agent(options) {
        if (!(this instanceof Agent)) return new Agent(options);
        http.Agent.call(this, options);
        this.defaultPort = 443;
        this.protocol = 'https:';
    }
    node.inherits(Agent, http.Agent);

    Agent.prototype.createConnection = function(options) {
        var o = Object.assign({ ALPNProtocols: ['http/1.1'] }, options);
        if (!o.servername) delete o.servername;
        return tls.connect(o);
    };
    // Connections made under different terms are not each other's.
    Agent.prototype.getName = function(options) {
        options = options || {};
        return http.Agent.prototype.getName.call(this, options) + ['ca', 'cert', 'key', 'passphrase', 'servername', 'rejectUnauthorized']
            .map(function(name) { return ':' + (options[name] === undefined ? '' : String(options[name])); }).join('');
    };

    var globalAgent = new Agent({ keepAlive: true, scheduling: 'lifo', timeout: 5000 });

    http.__shared.agents.push(globalAgent);

    function request() {
        var args = Array.prototype.slice.call(arguments), input = args[0], own = { _defaultAgent: https.globalAgent };
        var url = typeof input === 'string' || (input && input.searchParams && input.href);
        var at = url ? 1 : 0;
        var options = args[at] !== null && typeof args[at] === 'object' ? args[at] : undefined;
        var cb = args.filter(function(a) { return typeof a === 'function'; })[0];
        options = Object.assign(own, options);
        return url ? new http.ClientRequest(input, options, cb) : new http.ClientRequest(options, cb);
    }

    function Server(options, listener) { return tls.createServer(options, listener); }

    var https = {
        Agent: Agent, globalAgent: globalAgent, request: request,
        get: function() {
            var req = request.apply(null, arguments);
            req.end();
            return req;
        },
        Server: Server, createServer: Server
    };
    globalThis.__brokit_modules['https'] = https;
})();
