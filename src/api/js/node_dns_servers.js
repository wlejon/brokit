// DNS asked of servers a program names (dns.setServers, a Resolver's): the
// messages of RFC 1035 over UDP, and over TCP for an answer that did not fit.
// The system's own resolver, for everything else, is node_dns.cpp; the records
// come out in its form, fields as text.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var net = node('net');
    var Buffer = globalThis.Buffer;

    var TYPES = { A: 1, NS: 2, CNAME: 5, SOA: 6, PTR: 12, MX: 15, TXT: 16, AAAA: 28, SRV: 33 };
    var RCODES = { 1: 'EFORMERR', 2: 'ESERVFAIL', 3: 'ENOTFOUND', 4: 'ENOTIMP', 5: 'EREFUSED' };

    // ── Messages ─────────────────────────────────────────────────────────────

    // The bytes of a question, or null for a name that cannot be one.
    function question(id, name, type) {
        if (/[^\x00-\x7f]/.test(name)) name = node('url').domainToASCII(name);
        var labels = name.replace(/\.$/, '').split('.'), size = 0;
        var parts = labels.map(function(label) {
            var bytes = Buffer.from(label, 'latin1');
            size += bytes.length + 1;
            return Buffer.concat([Buffer.from([bytes.length]), bytes]);
        });
        if (!name || size > 254 || !labels.every(function(l) { return l.length > 0 && l.length < 64; })) return null;
        var head = Buffer.alloc(12), tail = Buffer.from([0, 0, type, 0, 1]);
        head.writeUInt16BE(id, 0);
        head.writeUInt16BE(0x0100, 2);      // (whoever is asked is to find out)
        head.writeUInt16BE(1, 4);
        return Buffer.concat([head].concat(parts, tail));
    }

    // The name at `at`: [name, where it ends].
    function nameAt(bytes, at) {
        var labels = [], end = -1, jumps = 0;
        for (;;) {
            var n = bytes[at];
            if (n === undefined) throw new Error('short');
            if (n === 0) { at++; break; }
            if ((n & 0xc0) === 0xc0) {
                if (++jumps > 64) throw new Error('loop');
                if (end < 0) end = at + 2;
                at = bytes.readUInt16BE(at) & 0x3fff;
                continue;
            }
            if (n > 63 || at + 1 + n > bytes.length) throw new Error('label');
            labels.push(bytes.toString('latin1', at + 1, at + 1 + n));
            at += 1 + n;
        }
        return [labels.join('.'), end < 0 ? at : end];
    }

    function addressText(bytes) {
        if (bytes.length === 4) return Array.prototype.join.call(bytes, '.');
        var groups = [];
        for (var i = 0; i < 16; i += 2) groups.push(bytes.readUInt16BE(i).toString(16));
        // The longest run of zeroes, of two or more, is '::'.
        var best = /(?:^|:)0(?::0)+(?=:|$)/g, text = groups.join(':'), run = null, m;
        while ((m = best.exec(text)) !== null) if (!run || m[0].length > run[0].length) run = m;
        if (!run) return text;
        return text.slice(0, run.index) + '::' + text.slice(run.index + run[0].length).replace(/^:/, '');
    }

    function fields(bytes, type, at, size, ttl) {
        var one, two, stop = at + size, out;
        switch (type) {
        case 1: case 28:
            if (size !== (type === 1 ? 4 : 16)) throw new Error('address');
            return [addressText(bytes.subarray(at, stop)), String(ttl)];
        case 2: case 5: case 12: return [nameAt(bytes, at)[0]];
        case 15: return [nameAt(bytes, at + 2)[0], String(bytes.readUInt16BE(at))];
        case 33:
            return [nameAt(bytes, at + 6)[0], String(bytes.readUInt16BE(at + 4)), String(bytes.readUInt16BE(at)), String(bytes.readUInt16BE(at + 2))];
        case 16:
            out = [];
            while (at < stop) {
                out.push(bytes.toString('utf8', at + 1, Math.min(stop, at + 1 + bytes[at])));
                at += 1 + bytes[at];
            }
            return out;
        default:    // SOA
            one = nameAt(bytes, at);
            two = nameAt(bytes, one[1]);
            out = [one[0], two[0]];
            for (var i = 0; i < 5; i++) out.push(String(bytes.readUInt32BE(two[1] + i * 4)));
            return out;
        }
    }

    // { again }, { cut }, { code } or { records }; null for what is no answer
    // to `asked`.
    function read(bytes, asked, type) {
        try {
            if (bytes.length < 12 || bytes.readUInt16BE(0) !== asked.readUInt16BE(0) || !(bytes[2] & 0x80)) return null;
            if (bytes.readUInt16BE(4) !== 1 || bytes.toString('latin1', 12, asked.length).toLowerCase() !== asked.toString('latin1', 12).toLowerCase()) return null;
        } catch (e) { return null; }
        if (bytes[2] & 2) return { cut: true };
        var code = bytes[3] & 15;
        if (code) return code === 3 ? { code: 'ENOTFOUND' } : { again: RCODES[code] || 'ESERVFAIL' };
        try {
            var at = asked.length, records = [];
            for (var left = bytes.readUInt16BE(6); left > 0; left--) {
                at = nameAt(bytes, at)[1];
                var kind = bytes.readUInt16BE(at), ttl = bytes.readUInt32BE(at + 4), size = bytes.readUInt16BE(at + 8);
                at += 10;
                if (at + size > bytes.length) throw new Error('short');
                if (kind === type) records.push(fields(bytes, type, at, size, ttl));
                at += size;
            }
            return records.length ? { records: records } : { code: 'ENODATA' };
        } catch (e) {
            return { again: 'EBADRESP' };
        }
    }

    // ── Servers ──────────────────────────────────────────────────────────────

    // '1.2.3.4', '1.2.3.4:53', '::1' or '[::1]:53'
    function serverOf(text, i) {
        if (typeof text !== 'string') throw node.badArg('servers[' + i + ']', 'of type string', text);
        var m = /^\[([^\]]+)\](?::(\d+))?$/.exec(text) || (net.isIP(text) ? [text, text] : /^([^:]+):(\d+)$/.exec(text));
        var port = m && m[2] !== undefined ? Number(m[2]) : 53;
        if (!m || !net.isIP(m[1]) || port < 1 || port > 65535) {
            throw node.error(TypeError, 'ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + text);
        }
        return { address: m[1], port: port };
    }

    // `options`: timeout, of the first try in milliseconds, each next one
    // twice as long; tries, for each of the servers.
    function Servers(options) {
        options = options || {};
        this.timeout = options.timeout > 0 ? options.timeout : 2000;
        this.most = options.maxTimeout > 0 ? options.maxTimeout : Infinity;
        this.tries = options.tries > 0 ? options.tries : 4;
        this.list = null;           // null: the system's
        this.local = { 4: undefined, 6: undefined };
        this.asking = new Set();    // what gives up each question
    }
    Servers.prototype.set = function(list) {
        if (!Array.isArray(list)) throw node.badArg('servers', 'an instance of Array', list);
        this.list = list.map(serverOf);
    };
    Servers.prototype.get = function() {
        return this.list.map(function(s) {
            return s.port === 53 ? s.address : (net.isIPv6(s.address) ? '[' + s.address + ']' : s.address) + ':' + s.port;
        });
    };
    Servers.prototype.cancel = function() {
        Array.from(this.asking).forEach(function(give) { give('ECANCELLED'); });
    };

    // Over UDP, one datagram each way; done(answer) or done(null) after `ms`.
    function overUdp(self, server, asked, type, ms, done) {
        var family = net.isIP(server.address), socket = node('dgram').createSocket('udp' + family), timer;
        function finish(answer) {
            if (!done) return;
            var tell = done;
            done = null;
            clearTimeout(timer);
            socket.close();
            tell(answer);
        }
        socket.on('error', function() { finish({ again: 'ECONNREFUSED' }); });
        socket.on('message', function(bytes, from) {
            if (from.port !== server.port || (family === 4 && from.address !== server.address)) return;
            var answer = read(bytes, asked, type);
            if (answer) finish(answer);
        });
        timer = setTimeout(function() { finish(null); }, ms);
        try {
            if (self.local[family]) socket.bind(0, self.local[family]);
            socket.send(asked, server.port, server.address);
        } catch (e) {
            // (What the host's access gate refuses, no other server is asked.)
            node.tick(finish, { code: e.code || 'ECONNREFUSED' });
        }
        return function() { finish(null); };
    }

    // Over TCP, each message after its size.
    function overTcp(server, asked, type, ms, done) {
        var socket, got = Buffer.alloc(0), size = Buffer.alloc(2), timer;
        try {
            socket = net.connect({ host: server.address, port: server.port });
        } catch (e) {
            node.tick(done, { code: e.code || 'ECONNREFUSED' });
            return null;
        }
        function finish(answer) {
            if (!done) return;
            var tell = done;
            done = null;
            clearTimeout(timer);
            socket.destroy();
            tell(answer);
        }
        size.writeUInt16BE(asked.length, 0);
        socket.on('error', function() { finish({ again: 'ECONNREFUSED' }); });
        socket.on('end', function() { finish({ again: 'EOF' }); });
        socket.on('data', function(chunk) {
            got = Buffer.concat([got, chunk]);
            if (got.length < 2 || got.length < 2 + got.readUInt16BE(0)) return;
            finish(read(got.subarray(2, 2 + got.readUInt16BE(0)), asked, type) || { again: 'EBADRESP' });
        });
        timer = setTimeout(function() { finish(null); }, ms);
        socket.write(Buffer.concat([size, asked]));
        return function() { finish(null); };
    }

    // cb(code, records), as node_dns.js waits for of the system.
    Servers.prototype.ask = function(name, typeName, cb) {
        var self = this, type = TYPES[typeName], list = this.list.slice(), turn = 0, stop = null, last = 'ETIMEOUT';
        if (globalThis.__brokit_async_bind) cb = globalThis.__brokit_async_bind(cb);
        function finish(code, records) {
            if (!cb) return;
            var tell = cb;
            cb = null;
            self.asking.delete(finish);
            if (stop) stop();
            tell(code, records);
        }
        self.asking.add(finish);
        if (!list.length) { node.tick(finish, 'ECONNREFUSED'); return; }
        function next() {
            if (!cb) return;
            if (turn >= list.length * self.tries) { finish(last); return; }
            var server = list[turn % list.length], ms = Math.min(self.most, self.timeout * Math.pow(2, Math.floor(turn / list.length)));
            // (Whoever would answer in the server's place has to guess this.)
            var asked = question(node('crypto').randomBytes(2).readUInt16BE(0), name, type);
            turn++;
            if (!asked) { node.tick(finish, 'EBADNAME'); return; }
            function heard(answer) {
                stop = null;
                if (!cb) return;
                if (answer && answer.cut) { stop = overTcp(server, asked, type, ms, heard); return; }
                if (answer && answer.records) { finish(null, answer.records); return; }
                if (answer && answer.code) { finish(answer.code); return; }
                last = answer ? answer.again : 'ETIMEOUT';
                next();
            }
            stop = overUdp(self, server, asked, type, ms, heard);
        }
        next();
    };

    globalThis.__brokit_modules['__dns_servers'] = Servers;
})();
