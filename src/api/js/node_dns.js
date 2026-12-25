// Node's `dns` and `dns/promises`, over the system's own resolver
// (node_dns.cpp), or for setServers() and a Resolver's, over questions of our
// own to the servers named (node_dns_servers.js). lookup() is always the
// system's.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var M = globalThis.__brokit_modules;
    var net = node('net');
    var custom = Symbol.for('nodejs.util.promisify.custom');
    var order = 'verbatim';

    // ── Asking ───────────────────────────────────────────────────────────────

    // cb(code, records) when the question `id` is answered.
    function wait(id, cb) {
        var delay = 1;
        if (globalThis.__brokit_async_bind) cb = globalThis.__brokit_async_bind(cb);
        (function look() {
            setTimeout(function() {
                var answer = globalThis.__brokit_dns_answer(id);
                if (answer === null) { delay = Math.min(delay * 2, 16); look(); }
                else if (typeof answer === 'string') cb(answer);
                else cb(null, answer);
            }, delay);
        })();
    }

    function failure(syscall, code, hostname) {
        var err = node.error(Error, code, syscall + ' ' + code + (hostname ? ' ' + hostname : ''));
        err.errno = code === 'ENOTFOUND' && syscall === 'getaddrinfo' ? -3008 : undefined;
        err.syscall = syscall;
        if (hostname) err.hostname = hostname;
        return err;
    }

    // ── lookup ───────────────────────────────────────────────────────────────

    function lookup(hostname, options, cb) {
        if (typeof options === 'function') { cb = options; options = {}; }
        else if (typeof options === 'number') options = { family: options };
        options = options || {};
        node.needFunction('callback', cb);
        if (hostname !== undefined && hostname !== null && hostname !== '' && typeof hostname !== 'string') {
            throw node.badArg('hostname', 'of type string', hostname);
        }
        var family = options.family === 'IPv4' ? 4 : options.family === 'IPv6' ? 6 : options.family || 0;
        if (family !== 0 && family !== 4 && family !== 6) throw node.badValue('family', 'must be one of: 0, 4, 6', family);
        var sort = options.order || (options.verbatim === false ? 'ipv4first' : order);

        function done(list) {
            if (sort !== 'verbatim') {
                var first = sort === 'ipv4first' ? 4 : 6;
                list = list.filter(function(a) { return a.family === first; }).concat(list.filter(function(a) { return a.family !== first; }));
            }
            if (options.all) cb(null, list);
            else cb(null, list[0].address, list[0].family);
        }
        if (!hostname) {
            node.tick(function() { if (options.all) cb(null, []); else cb(null, null, family === 6 ? 6 : 4); });
            return {};
        }
        var literal = net.isIP(hostname);
        if (literal) {
            node.tick(done, [{ address: hostname, family: literal }]);
            return {};
        }
        wait(globalThis.__brokit_dns_lookup(hostname, family), function(code, records) {
            if (code) cb(failure('getaddrinfo', code, hostname));
            else done(records.map(function(r) { return { address: r[0], family: Number(r[1]) }; }));
        });
        return { hostname: hostname, family: family };
    }

    function lookupService(address, port, cb) {
        if (!net.isIP(address)) throw node.badValue('address', 'is invalid', address);
        if (!(port >= 0 && port < 65536)) {
            throw node.error(RangeError, 'ERR_SOCKET_BAD_PORT', 'Port should be >= 0 and < 65536. Received ' + String(port) + '.');
        }
        node.needFunction('callback', cb);
        wait(globalThis.__brokit_dns_service(address, Number(port)), function(code, records) {
            if (code) cb(failure('getnameinfo', code, address));
            else cb(null, records[0][0], records[0][1]);
        });
    }

    // ── Records ──────────────────────────────────────────────────────────────

    function first(r) { return r[0]; }
    // What each type's records are, from their fields.
    var shapes = {
        A: first, AAAA: first, NS: first, CNAME: first, PTR: first,
        TXT: function(r) { return r; },
        MX: function(r) { return { exchange: r[0], priority: Number(r[1]) }; },
        SRV: function(r) { return { name: r[0], port: Number(r[1]), priority: Number(r[2]), weight: Number(r[3]) }; },
        SOA: function(r) {
            return {
                nsname: r[0], hostmaster: r[1], serial: Number(r[2]), refresh: Number(r[3]), retry: Number(r[4]),
                expire: Number(r[5]), minttl: Number(r[6])
            };
        }
    };

    // Whose questions they are: the module's own, or a Resolver's.
    function Asker(options) {
        this.options = options;
        this.servers = null;        // a Servers, once there is something to tell it
        this.asking = new Set();    // the questions the system has
    }
    Asker.prototype.own = function() { return this.servers || (this.servers = new (node('__dns_servers'))(this.options)); };
    // cb(code, records)
    Asker.prototype.pose = function(hostname, type, cb) {
        var asking = this.asking;
        if (this.servers && this.servers.list) { this.servers.ask(hostname, type, cb); return; }
        function give(code, records) {
            if (!asking.delete(give)) return;       // (cancelled)
            cb(code, records);
        }
        asking.add(give);
        wait(globalThis.__brokit_dns_query(hostname, type), give);
    };
    Asker.prototype.cancel = function() {
        if (this.servers) this.servers.cancel();
        Array.from(this.asking).forEach(function(give) { node.tick(give, 'ECANCELLED'); });
    };
    Asker.prototype.getServers = function() {
        return this.servers && this.servers.list ? this.servers.get() : globalThis.__brokit_dns_servers();
    };

    // resolve() and its like, for `asker`.
    function resolversOf(asker) {

    function ask(type, hostname, options, cb) {
        if (typeof options === 'function') { cb = options; options = {}; }
        if (typeof hostname !== 'string') throw node.badArg('name', 'of type string', hostname);
        node.needFunction('callback', cb);
        var syscall = 'query' + type.charAt(0) + type.slice(1).toLowerCase();
        asker.pose(hostname, type, function(code, records) {
            if (code) { cb(failure(syscall, code, hostname)); return; }
            if (options && options.ttl && (type === 'A' || type === 'AAAA')) {
                cb(null, records.map(function(r) { return { address: r[0], ttl: Number(r[1]) }; }));
                return;
            }
            var list = records.map(shapes[type]);
            cb(null, type === 'SOA' ? list[0] : list);
        });
    }

    function resolve(hostname, type, cb) {
        if (typeof type === 'function') { cb = type; type = 'A'; }
        type = type === undefined ? 'A' : type;
        if (type === 'ANY') { resolvers.resolveAny(hostname, cb); return; }
        if (!shapes[type]) throw node.badValue('rrtype', 'is invalid', type);
        ask(type, hostname, {}, cb);
    }

    var resolvers = {
        resolve: resolve,
        resolve4: function(name, options, cb) { ask('A', name, options, cb); },
        resolve6: function(name, options, cb) { ask('AAAA', name, options, cb); },
        resolveNs: function(name, cb) { ask('NS', name, cb); },
        resolveCname: function(name, cb) { ask('CNAME', name, cb); },
        resolvePtr: function(name, cb) { ask('PTR', name, cb); },
        resolveMx: function(name, cb) { ask('MX', name, cb); },
        resolveTxt: function(name, cb) { ask('TXT', name, cb); },
        resolveSrv: function(name, cb) { ask('SRV', name, cb); },
        resolveSoa: function(name, cb) { ask('SOA', name, cb); },
        resolveAny: function(name, cb) {
            node.needFunction('callback', cb);
            var types = Object.keys(shapes), out = [], left = types.length, problem = null;
            types.forEach(function(type) {
                ask(type, name, { ttl: true }, function(err, records) {
                    if (err) problem = err.code === 'ENODATA' && problem ? problem : err;
                    else [].concat(records).forEach(function(r) {
                        if (type === 'TXT') out.push({ type: type, entries: r });
                        else if (typeof r === 'string') out.push({ type: type, value: r });
                        else out.push(Object.assign({ type: type }, r));
                    });
                    if (--left) return;
                    if (out.length) cb(null, out);
                    else cb(failure('queryAny', problem.code, name));
                });
            });
        },
        reverse: function(ip, cb) {
            node.needFunction('callback', cb);
            if (!net.isIP(ip)) throw node.error(Error, 'EINVAL', 'getHostByAddr EINVAL ' + ip);
            ask('PTR', reverseName(ip), function(err, names) {
                if (err) cb(failure('getHostByAddr', err.code, ip));
                else cb(null, names);
            });
        }
    };
    return resolvers;

    }

    // The name an address is asked for by: 4.3.2.1.in-addr.arpa.
    function reverseName(ip) {
        if (net.isIPv4(ip)) return ip.split('.').reverse().join('.') + '.in-addr.arpa';
        var halves = ip.replace(/%.*$/, '').split('::').map(function(half) {
            return half ? half.split(':').reduce(function(out, group) {
                if (group.indexOf('.') < 0) return out.concat(group);
                var b = group.split('.').map(Number);
                return out.concat((b[0] * 256 + b[1]).toString(16), (b[2] * 256 + b[3]).toString(16));
            }, []) : [];
        });
        var groups = halves[0];
        if (halves.length > 1) {
            while (groups.length + halves[1].length < 8) groups.push('0');
            groups = groups.concat(halves[1]);
        }
        return groups.map(function(g) { return ('0000' + g).slice(-4); }).join('').split('').reverse().join('.') + '.ip6.arpa';
    }

    var ours = new Asker(), resolvers = resolversOf(ours);
    function getServers() { return ours.getServers(); }
    function setServers(list) { ours.own().set(list); }

    // ── As promises ──────────────────────────────────────────────────────────

    function promised(fn) {
        return function() {
            var args = Array.prototype.slice.call(arguments);
            return new Promise(function(resolve, reject) {
                fn.apply(null, args.concat(function(err, value) { if (err) reject(err); else resolve(value); }));
            });
        };
    }
    function lookupPromise(hostname, options) {
        return new Promise(function(resolve, reject) {
            lookup(hostname, options || {}, function(err, address, family) {
                if (err) reject(err);
                else resolve(Array.isArray(address) ? address : { address: address, family: family });
            });
        });
    }
    function lookupServicePromise(address, port) {
        return new Promise(function(resolve, reject) {
            lookupService(address, port, function(err, hostname, service) {
                if (err) reject(err);
                else resolve({ hostname: hostname, service: service });
            });
        });
    }
    Object.defineProperty(lookup, custom, { value: lookupPromise });
    Object.defineProperty(lookupService, custom, { value: lookupServicePromise });

    // (`timeout` and `tries` are for servers of its own: the system has its way.)
    function resolverClass(asPromise) {
        function Resolver(options) {
            if (!(this instanceof Resolver)) return new Resolver(options);
            var asker = new Asker(options), own = resolversOf(asker);
            Object.defineProperty(this, '_asker', { value: asker });
            Object.defineProperty(this, '_ways', { value: own });
        }
        Object.keys(resolvers).forEach(function(name) {
            Resolver.prototype[name] = function() {
                return (asPromise ? promised(this._ways[name]) : this._ways[name]).apply(null, arguments);
            };
        });
        Resolver.prototype.getServers = function() { return this._asker.getServers(); };
        Resolver.prototype.setServers = function(list) { this._asker.own().set(list); };
        Resolver.prototype.cancel = function() { this._asker.cancel(); };
        // (Where questions to servers of its own are asked from.)
        Resolver.prototype.setLocalAddress = function(ipv4, ipv6) {
            var local = this._asker.own().local;
            [ipv4, ipv6].forEach(function(address) {
                if (address === undefined) return;
                var family = net.isIP(address);
                if (!family) throw node.error(TypeError, 'ERR_INVALID_IP_ADDRESS', 'Invalid IP address: ' + address);
                local[family] = address;
            });
        };
        return Resolver;
    }

    var codes = {
        ADDRCONFIG: 1024, V4MAPPED: 2048, ALL: 256,
        NODATA: 'ENODATA', FORMERR: 'EFORMERR', SERVFAIL: 'ESERVFAIL', NOTFOUND: 'ENOTFOUND', NOTIMP: 'ENOTIMP',
        REFUSED: 'EREFUSED', BADQUERY: 'EBADQUERY', BADNAME: 'EBADNAME', BADFAMILY: 'EBADFAMILY', BADRESP: 'EBADRESP',
        CONNREFUSED: 'ECONNREFUSED', TIMEOUT: 'ETIMEOUT', EOF: 'EOF', FILE: 'EFILE', NOMEM: 'ENOMEM',
        DESTRUCTION: 'EDESTRUCTION', BADSTR: 'EBADSTR', BADFLAGS: 'EBADFLAGS', NONAME: 'ENONAME', BADHINTS: 'EBADHINTS',
        NOTINITIALIZED: 'ENOTINITIALIZED', CANCELLED: 'ECANCELLED'
    };
    var common = {
        getServers: getServers, setServers: setServers,
        getDefaultResultOrder: function() { return order; },
        setDefaultResultOrder: function(value) {
            if (['verbatim', 'ipv4first', 'ipv6first'].indexOf(value) < 0) {
                throw node.badValue('dnsOrder', "must be one of: 'verbatim', 'ipv4first', 'ipv6first'", value);
            }
            order = value;
        }
    };

    var promises = Object.assign({ lookup: lookupPromise, lookupService: lookupServicePromise }, common, codes);
    Object.keys(resolvers).forEach(function(name) { promises[name] = promised(resolvers[name]); });
    promises.Resolver = resolverClass(true);

    M['dns/promises'] = promises;
    M['dns'] = Object.assign({ lookup: lookup, lookupService: lookupService, Resolver: resolverClass(false), promises: promises },
        resolvers, common, codes);
})();
