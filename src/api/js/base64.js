(function() {
    if (typeof globalThis.atob !== 'undefined') return;

    var chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
    var lookup = new Int8Array(128);
    for (var k = 0; k < 128; k++) lookup[k] = -1;
    for (var i = 0; i < chars.length; i++) lookup[chars.charCodeAt(i)] = i;

    globalThis.btoa = function(str) {
        str = String(str);
        for (var i = 0; i < str.length; i++) {
            if (str.charCodeAt(i) > 255) {
                throw new DOMException(
                    "The string to be encoded contains characters outside of the Latin1 range.",
                    "InvalidCharacterError"
                );
            }
        }
        var out = '';
        var len = str.length;
        for (var i = 0; i < len; i += 3) {
            var a = str.charCodeAt(i);
            var b = (i + 1 < len) ? str.charCodeAt(i + 1) : 0;
            var c = (i + 2 < len) ? str.charCodeAt(i + 2) : 0;
            var triple = (a << 16) | (b << 8) | c;
            out += chars[(triple >> 18) & 63];
            out += chars[(triple >> 12) & 63];
            out += (i + 1 < len) ? chars[(triple >> 6) & 63] : '=';
            out += (i + 2 < len) ? chars[triple & 63] : '=';
        }
        return out;
    };

    globalThis.atob = function(str) {
        str = String(str).replace(/[\t\n\f\r ]/g, '');
        if (str.length % 4 === 1) {
            throw new DOMException(
                "The string to be decoded is not correctly encoded.",
                "InvalidCharacterError"
            );
        }
        var out = '';
        var i = 0;
        var len = str.length;
        while (i < len) {
            var c0 = str.charCodeAt(i++);
            var c1 = i < len ? str.charCodeAt(i++) : 61;
            var c2 = i < len ? str.charCodeAt(i++) : 61;
            var c3 = i < len ? str.charCodeAt(i++) : 61;
            var d0 = c0 < 128 ? lookup[c0] : -1;
            var d1 = c1 < 128 ? lookup[c1] : -1;
            var d2 = (c2 === 61 && i >= len) ? 0 : (c2 < 128 ? lookup[c2] : -1);
            var d3 = (c3 === 61 && i >= len) ? 0 : (c3 < 128 ? lookup[c3] : -1);
            if (d0 < 0 || d1 < 0 || d2 < 0 || d3 < 0 || (c2 === 61 && c3 !== 61)) {
                throw new DOMException(
                    "The string to be decoded is not correctly encoded.",
                    "InvalidCharacterError"
                );
            }
            var triple = (d0 << 18) | (d1 << 12) | (d2 << 6) | d3;
            out += String.fromCharCode((triple >> 16) & 255);
            if (c2 !== 61) out += String.fromCharCode((triple >> 8) & 255);
            if (c3 !== 61) out += String.fromCharCode(triple & 255);
        }
        return out;
    };
})();
