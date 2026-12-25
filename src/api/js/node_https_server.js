// https.Server, run after node_https.js: http's way with a connection
// (http_server.js) over the connections of tls.Server.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var tls = node('tls');
    var http = node('http');
    var https = globalThis.__brokit_modules['https'];
    var serving = http.__shared.serving;

    function Server(options, listener) {
        if (!(this instanceof Server)) return new Server(options, listener);
        if (typeof options === 'function') {
            listener = options;
            options = {};
        }
        // (A client that has sent its end still reads its answer.)
        options = Object.assign({}, options, { allowHalfOpen: true });
        if (!options.ALPNProtocols && !options.ALPNCallback) options.ALPNProtocols = ['http/1.1'];
        tls.Server.call(this, options);
        serving.setUp(this, options, listener);
        this.on('secureConnection', serving.serve);
    }
    node.inherits(Server, tls.Server);

    ['setTimeout', 'closeAllConnections', 'close'].forEach(function(name) { Server.prototype[name] = http.Server.prototype[name]; });
    Server.prototype.listen = function() {
        this._stopping = false;
        return tls.Server.prototype.listen.apply(this, arguments);
    };
    // (What the server counts are the connections below TLS.)
    Server.prototype.closeIdleConnections = function() {
        this._open.forEach(function(raw) {
            var socket = raw._over;
            if (socket && socket._http && socket._http.idle()) socket.destroy();
        });
    };

    https.Server = Server;
    https.createServer = function(options, listener) { return new Server(options, listener); };
})();
