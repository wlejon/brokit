// net.BlockList and net.SocketAddress: addresses as numbers, IPv4 of 32 bits
// and IPv6 of 128.

(function() {
    'use strict';

    var node = globalThis.__brokit_node;
    var net = node('net');

    function number4(text) {
        return text.split('.').reduce(function(n, part) { return n * BigInt(256) + BigInt(part); }, BigInt(0));
    }
    function number6(text) {
        text = text.replace(/%.*$/, '');
        var tail = /^(.*:)(\d+\.\d+\.\d+\.\d+)$/.exec(text);
        if (tail) {
            var low = number4(tail[2]);
            text = tail[1] + (low >> BigInt(16)).toString(16) + ':' + (low & BigInt(0xffff)).toString(16);
        }
        var halves = text.split('::').map(function(h) { return h === '' ? [] : h.split(':'); });
        var groups = halves.length === 1 ? halves[0]
            : halves[0].concat(new Array(8 - halves[0].length - halves[1].length).fill('0'), halves[1]);
        return groups.reduce(function(n, g) { return (n << BigInt(16)) + BigInt('0x' + g); }, BigInt(0));
    }
    // An address in the shortest way of writing it.
    function text6(n) {
        if ((n >> BigInt(32)) === BigInt(0xffff)) {
            return '::ffff:' + [24, 16, 8, 0].map(function(by) { return String((n >> BigInt(by)) & BigInt(255)); }).join('.');
        }
        var groups = [], best = -1, most = 1;
        for (var i = 7; i >= 0; i--) groups.push(((n >> BigInt(16 * i)) & BigInt(0xffff)).toString(16));
        for (var from = 0; from < 8; from++) {
            var to = from;
            while (to < 8 && groups[to] === '0') to++;
            if (to - from > most) { best = from; most = to - from; }
        }
        if (best < 0) return groups.join(':');
        return groups.slice(0, best).join(':') + '::' + groups.slice(best + most).join(':');
    }
    var MAPPED = BigInt(0xffff) << BigInt(32);

    // ── SocketAddress ────────────────────────────────────────────────────────

    function familyOf(name, family) {
        if (typeof family !== 'string') {
            if (family === 4) return 'ipv4';
            if (family === 6) return 'ipv6';
            throw node.badArg(name, 'of type string', family);
        }
        family = family.toLowerCase();
        if (family !== 'ipv4' && family !== 'ipv6') throw node.badValue(name, "must be one of: 'ipv4', 'ipv6'", family);
        return family;
    }
    function badAddress() { return node.error(Error, 'ERR_INVALID_ADDRESS', 'Invalid address'); }

    class SocketAddress {
        #address; #port; #family; #flowlabel; #number;
        constructor(options) {
            if (options !== undefined && (options === null || typeof options !== 'object')) throw node.badArg('options', 'of type object', options);
            var o = options || {}, family = familyOf('options.family', o.family === undefined ? 'ipv4' : o.family);
            var address = o.address === undefined ? (family === 'ipv4' ? '127.0.0.1' : '::') : o.address;
            var port = o.port === undefined ? 0 : o.port, flow = o.flowlabel === undefined ? 0 : o.flowlabel;
            if (typeof address !== 'string') throw node.badArg('options.address', 'of type string', address);
            if (!Number.isInteger(+port) || +port < 0 || +port > 65535) {
                throw node.error(RangeError, 'ERR_SOCKET_BAD_PORT', 'options.port should be >= 0 and < 65536. Received ' + String(port) + '.');
            }
            if (!Number.isInteger(flow) || flow < 0 || flow > 0xfffff) throw node.outOfRange('options.flowlabel', '>= 0 && <= 1048575', flow);
            if (family === 'ipv4' ? !net.isIPv4(address) : !net.isIPv6(address)) throw badAddress();
            this.#family = family;
            this.#number = family === 'ipv4' ? number4(address) : number6(address);
            this.#address = family === 'ipv4' ? address : text6(this.#number);
            this.#port = +port;
            this.#flowlabel = flow;
        }
        get address() { return this.#address; }
        get port() { return this.#port; }
        get family() { return this.#family; }
        get flowlabel() { return this.#flowlabel; }
        toJSON() { return { address: this.#address, port: this.#port, family: this.#family, flowlabel: this.#flowlabel }; }
        static isSocketAddress(value) { return value !== null && typeof value === 'object' && #number in value; }
        static parse(input) {
            if (typeof input !== 'string') throw node.badArg('input', 'of type string', input);
            var m = /^\[([^\]]+)\](?::(\d+))?$/.exec(input) || /^([^:]+)(?::(\d+))?$/.exec(input);
            if (!m || (m[2] !== undefined && +m[2] > 65535)) return undefined;
            var family = net.isIP(m[1]);
            if (!family || (input.charAt(0) === '[') !== (family === 6)) return undefined;
            return new SocketAddress({ address: m[1], port: m[2] === undefined ? 0 : +m[2], family: family === 4 ? 'ipv4' : 'ipv6' });
        }
    }

    // Each address as { family, number }, whether text or a SocketAddress.
    function place(name, value, family) {
        if (typeof value === 'string') {
            value = new SocketAddress({ address: value, family: familyOf('family', family === undefined ? 'ipv4' : family) });
        } else if (!SocketAddress.isSocketAddress(value)) {
            throw node.badArg(name, 'of type string or an instance of SocketAddress', value);
        }
        return { family: value.family, number: value.family === 'ipv4' ? number4(value.address) : number6(value.address), text: value.address };
    }

    // ── BlockList ────────────────────────────────────────────────────────────

    class BlockList {
        // Newest first: { family, from, to, text }
        #rules = [];
        addAddress(address, family) {
            var a = place('address', address, family);
            this.#rules.unshift({ family: a.family, from: a.number, to: a.number, text: 'Address: ' + this.#name(a.family) + ' ' + a.text });
        }
        addRange(start, end, family) {
            var a = place('start', start, family), b = place('end', end, family);
            if (a.family !== b.family || a.number > b.number) throw node.badValue('start', 'must come before end', a.text);
            this.#rules.unshift({ family: a.family, from: a.number, to: b.number, text: 'Range: ' + this.#name(a.family) + ' ' + a.text + '-' + b.text });
        }
        addSubnet(network, prefix, family) {
            var a = place('network', network, family), bits = a.family === 'ipv4' ? 32 : 128;
            if (typeof prefix !== 'number') throw node.badArg('prefix', 'of type number', prefix);
            if (!Number.isInteger(prefix) || prefix < 0 || prefix > bits) throw node.outOfRange('prefix', '>= 0 && <= ' + bits, prefix);
            var rest = BigInt(bits - prefix), from = (a.number >> rest) << rest;
            this.#rules.unshift({
                family: a.family, from: from, to: from + (BigInt(1) << rest) - BigInt(1),
                text: 'Subnet: ' + this.#name(a.family) + ' ' + a.text + '/' + prefix
            });
        }
        #name(family) { return family === 'ipv4' ? 'IPv4' : 'IPv6'; }
        check(address, family) {
            var a;
            try {
                a = place('address', address, family);
            } catch (err) {
                if (err.code === 'ERR_INVALID_ADDRESS') return false;
                throw err;
            }
            // An IPv4 address written as IPv6 is the IPv4 one, and the other way.
            var four = a.family === 'ipv4' ? a.number : (a.number >> BigInt(32)) === BigInt(0xffff) ? a.number - MAPPED : null;
            var six = a.family === 'ipv6' ? a.number : a.number + MAPPED;
            return this.#rules.some(function(r) {
                var n = r.family === 'ipv4' ? four : six;
                return n !== null && n >= r.from && n <= r.to;
            });
        }
        get rules() { return this.#rules.map(function(r) { return r.text; }); }
        toJSON() { return this.rules; }
        fromJSON(rules) {
            if (typeof rules === 'string') rules = JSON.parse(rules);
            if (!Array.isArray(rules)) throw node.badArg('data', 'an instance of Array', rules);
            var self = this;
            rules.slice().reverse().forEach(function(rule) {
                var m = /^(Address|Range|Subnet): (IPv[46]) ([^\s\/-]+)(?:[-\/](\S+))?$/.exec(rule);
                if (!m) throw node.badValue('data', 'has a rule that is none', rule);
                if (m[1] === 'Address') self.addAddress(m[3], m[2]);
                else if (m[1] === 'Range') self.addRange(m[3], m[4], m[2]);
                else self.addSubnet(m[3], +m[4], m[2]);
            });
        }
        static isBlockList(value) { return value !== null && typeof value === 'object' && #rules in value; }
    }

    net.SocketAddress = SocketAddress;
    net.BlockList = BlockList;
})();
