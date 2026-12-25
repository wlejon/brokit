// Node's `punycode`: RFC 3492, with the interface of the package of that name.

(function() {
    'use strict';

    var MAX = 0x7FFFFFFF, BASE = 36, TMIN = 1, TMAX = 26, SKEW = 38, DAMP = 700, BIAS = 72, FIRST = 128;

    function fail(message) { throw new RangeError(message); }

    // What `fn` makes of each label, an e-mail address's local part left alone.
    function eachLabel(domain, fn) {
        var at = domain.lastIndexOf('@') + 1;
        return domain.slice(0, at) + domain.slice(at).replace(/[\x2E\u3002\uFF0E\uFF61]/g, '.').split('.').map(fn).join('.');
    }

    function ucs2decode(text) {
        var out = [];
        for (var i = 0; i < text.length; i++) {
            var c = text.charCodeAt(i);
            if (c >= 0xD800 && c <= 0xDBFF && i + 1 < text.length) {
                var low = text.charCodeAt(i + 1);
                if ((low & 0xFC00) === 0xDC00) { out.push(((c & 0x3FF) << 10) + (low & 0x3FF) + 0x10000); i++; continue; }
            }
            out.push(c);
        }
        return out;
    }
    function ucs2encode(points) { return points.map(function(p) { return String.fromCodePoint(p); }).join(''); }

    function adapt(delta, points, first) {
        var k = 0;
        delta = first ? Math.floor(delta / DAMP) : delta >> 1;
        delta += Math.floor(delta / points);
        for (; delta > ((BASE - TMIN) * TMAX) >> 1; k += BASE) delta = Math.floor(delta / (BASE - TMIN));
        return Math.floor(k + (BASE - TMIN + 1) * delta / (delta + SKEW));
    }
    function threshold(k, bias) { return k <= bias ? TMIN : k >= bias + TMAX ? TMAX : k - bias; }

    function digitOf(c) {
        if (c >= 48 && c < 58) return 26 + (c - 48);
        if (c >= 65 && c < 91) return c - 65;
        if (c >= 97 && c < 123) return c - 97;
        return BASE;
    }
    function charOf(digit) { return String.fromCharCode(digit < 26 ? digit + 97 : digit + 22); }

    function decode(input) {
        var out = [], n = FIRST, i = 0, bias = BIAS, basic = Math.max(input.lastIndexOf('-'), 0);
        for (var j = 0; j < basic; j++) {
            if (input.charCodeAt(j) >= 0x80) fail('Illegal input >= 0x80 (not a basic code point)');
            out.push(input.charCodeAt(j));
        }
        for (var at = basic > 0 ? basic + 1 : 0; at < input.length;) {
            var before = i;
            for (var w = 1, k = BASE;; k += BASE) {
                if (at >= input.length) fail('Invalid input');
                var digit = digitOf(input.charCodeAt(at++));
                if (digit >= BASE) fail('Invalid input');
                if (digit > Math.floor((MAX - i) / w)) fail('Overflow: input needs wider integers to process');
                i += digit * w;
                var t = threshold(k, bias);
                if (digit < t) break;
                if (w > Math.floor(MAX / (BASE - t))) fail('Overflow: input needs wider integers to process');
                w *= BASE - t;
            }
            var size = out.length + 1;
            bias = adapt(i - before, size, before === 0);
            if (Math.floor(i / size) > MAX - n) fail('Overflow: input needs wider integers to process');
            n += Math.floor(i / size);
            i %= size;
            out.splice(i++, 0, n);
        }
        return ucs2encode(out);
    }

    function encode(input) {
        var points = ucs2decode(input), n = FIRST, delta = 0, bias = BIAS;
        var out = points.filter(function(p) { return p < 0x80; }).map(function(p) { return String.fromCharCode(p); });
        var basic = out.length, handled = basic;
        if (basic) out.push('-');
        while (handled < points.length) {
            var next = MAX;
            points.forEach(function(p) { if (p >= n && p < next) next = p; });
            if (next - n > Math.floor((MAX - delta) / (handled + 1))) fail('Overflow: input needs wider integers to process');
            delta += (next - n) * (handled + 1);
            n = next;
            for (var i = 0; i < points.length; i++) {
                if (points[i] < n && ++delta > MAX) fail('Overflow: input needs wider integers to process');
                if (points[i] !== n) continue;
                var q = delta;
                for (var k = BASE;; k += BASE) {
                    var t = threshold(k, bias);
                    if (q < t) break;
                    out.push(charOf(t + (q - t) % (BASE - t)));
                    q = Math.floor((q - t) / (BASE - t));
                }
                out.push(charOf(q));
                bias = adapt(delta, handled + 1, handled === basic);
                delta = 0;
                handled++;
            }
            delta++;
            n++;
        }
        return out.join('');
    }

    globalThis.__brokit_modules['punycode'] = {
        version: '2.3.1',
        ucs2: { decode: ucs2decode, encode: ucs2encode },
        decode: decode,
        encode: encode,
        toASCII: function(input) {
            return eachLabel(input, function(label) { return /[^\0-\x7F]/.test(label) ? 'xn--' + encode(label) : label; });
        },
        toUnicode: function(input) {
            return eachLabel(input, function(label) { return /^xn--/.test(label) ? decode(label.slice(4).toLowerCase()) : label; });
        }
    };
})();
