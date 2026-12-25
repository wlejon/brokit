// Test: the URL Standard's parser, hosts, setters and searchParams; URLPattern;
// the legacy decoders that need an index.

function href(input, base) { return new URL(input, base).href; }
function fails(input, base) {
    try { new URL(input, base); } catch (e) { return e instanceof TypeError; }
    return false;
}

// ── Paths and relative references ─────────────────────────────────────────
assertEqual(href('../c?q#f', 'http://h/a/b/d'), 'http://h/a/c?q#f', 'a relative reference');
assertEqual(href('//other/x', 'https://h/a'), 'https://other/x', 'scheme-relative');
assertEqual(href('http:\\\\h\\a\\.\\b\\%2e%2e\\c'), 'http://h/a/c', 'backslashes and encoded dots');
assertEqual(href('  ht\ntp://h/a b  '), 'http://h/a%20b', 'white space');
assertEqual(href('file:///C|/a/../..'), 'file:///C:/', 'a drive letter stays');
assertEqual(href('data:text/plain,a b'), 'data:text/plain,a b', 'an opaque path');
assertEqual(href('http://h:80/'), 'http://h/', 'the default port');
assert(fails('http://h:65536/'), 'a port out of range');
assert(fails('/a'), 'relative without a base');

// ── Hosts ─────────────────────────────────────────────────────────────────
assertEqual(new URL('http://0x7f.1/').hostname, '127.0.0.1', 'IPv4 in hex, in two parts');
assertEqual(new URL('http://[1:0:0:0:0:0:0:1]/').hostname, '[1::1]', 'IPv6 compressed');
assertEqual(new URL('http://B\u00DCCHER.example/').hostname, 'xn--bcher-kva.example', 'a name in punycode');
assertEqual(new URL('http://\uFF21\u3002com/').hostname, 'a.com', 'UTS 46 mapping');
assert(fails('http://a%00b/'), 'a forbidden character');
assert(fails('http://1.2.3.256/'), 'IPv4 out of range');

// ── Setters and searchParams ──────────────────────────────────────────────
var url = new URL('http://h/p?a=1&b=2');
var params = url.searchParams;
params.append('c', 'x y');
assertEqual(url.search, '?a=1&b=2&c=x+y', 'searchParams writes to the URL');
url.search = '?z=9';
assertEqual(params.get('z'), '9', 'the URL writes to searchParams');
assertEqual(params.size, 1, 'searchParams.size');
url.port = '8080';
url.protocol = 'https';
url.hash = 'a b';
assertEqual(url.href, 'https://h:8080/p?z=9#a%20b', 'port, protocol, hash');
url.protocol = 'foo';
assertEqual(url.protocol, 'https:', 'a special scheme stays special');

// ── URLPattern ────────────────────────────────────────────────────────────
var pattern = new URLPattern({ pathname: '/books/:id(\\d+)' });
assertEqual(pattern.test('http://h/books/12'), true, 'URLPattern matches');
assertEqual(pattern.test('http://h/books/x'), false, 'URLPattern refuses');
assertEqual(pattern.exec('http://h/books/12').pathname.groups.id, '12', 'URLPattern gives the group');

// ── Decoders ──────────────────────────────────────────────────────────────
function decoded(label, bytes) { return new TextDecoder(label).decode(new Uint8Array(bytes)); }
assertEqual(decoded('shift_jis', [0x82, 0xA0]), '\u3042', 'shift_jis');
assertEqual(decoded('euc-jp', [0xA4, 0xA2]), '\u3042', 'euc-jp');
assertEqual(decoded('iso-2022-jp', [0x1B, 0x24, 0x42, 0x24, 0x22, 0x1B, 0x28, 0x42]), '\u3042', 'iso-2022-jp');
assertEqual(decoded('gbk', [0xC4, 0xE3]), '\u4F60', 'gbk');
assertEqual(decoded('gb18030', [0x81, 0x30, 0x81, 0x30]), '\u0080', 'gb18030, four bytes');
assertEqual(decoded('big5', [0xA7, 0x41]), '\u4F60', 'big5');
assertEqual(decoded('euc-kr', [0xB0, 0xA1]), '\uAC00', 'euc-kr');
assertEqual(decoded('koi8-r', [0xC1]), '\u0430', 'koi8-r');
assertEqual(decoded('x-user-defined', [0x80]), '\uF780', 'x-user-defined');
