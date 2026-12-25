// Writes src/api/encoding_tables.inc: the labels and indexes of the Encoding
// Standard, for src/api/text_codec.cpp. From brokit's root:
//   bronze run scripts/gen-encoding-tables.js <wpt>/encoding <iconv-lite>/encodings/tables
// web-platform-tests has the standard's own labels and its indexes but
// gb18030's; that one is built from iconv-lite's GBK tables and the places
// where the standard differs from them, and checked to be whole.

const [wpt, iconv] = Bronze.args.slice(-2);
if (!iconv) throw new Error('two folders are needed: see the head of this script');

// The order of TextEncoding (src/api/text_codec.h).
const NAMES = [
    'UTF-8',
    'IBM866', 'ISO-8859-2', 'ISO-8859-3', 'ISO-8859-4', 'ISO-8859-5', 'ISO-8859-6', 'ISO-8859-7', 'ISO-8859-8',
    'ISO-8859-8-I', 'ISO-8859-10', 'ISO-8859-13', 'ISO-8859-14', 'ISO-8859-15', 'ISO-8859-16', 'KOI8-R', 'KOI8-U',
    'macintosh', 'windows-874', 'windows-1250', 'windows-1251', 'windows-1252', 'windows-1253', 'windows-1254',
    'windows-1255', 'windows-1256', 'windows-1257', 'windows-1258', 'x-mac-cyrillic',
    'GBK', 'gb18030', 'Big5', 'EUC-JP', 'ISO-2022-JP', 'Shift_JIS', 'EUC-KR',
    'replacement', 'UTF-16BE', 'UTF-16LE', 'x-user-defined',
];
const FIRST_SINGLE = NAMES.indexOf('IBM866'), LAST_SINGLE = NAMES.indexOf('x-mac-cyrillic');

const read = (path) => Bronze.fs.readText(wpt + '/' + path);
function between(text, open, close, from) {
    const a = text.indexOf(open, from), b = text.indexOf(close, a);
    if (a < 0 || b < 0) throw new Error('no ' + open + ' ... ' + close);
    return text.slice(a, b + close.length);
}

let out = `// The labels and indexes of the Encoding Standard (https://encoding.spec.whatwg.org),
// written by scripts/gen-encoding-tables.js. An index is code points by
// pointer, 0 where there is none.
`;
function table(type, name, list, size) {
    out += `\nstatic const ${type} ${name}[${size || list.length}] = {\n`;
    for (let k = 0; k < list.length; k += 24) out += list.slice(k, k + 24).map((v) => v || 0).join(',') + ',\n';
    out += '};\n';
}

// ---- labels ---------------------------------------------------------------

const encodings = read('resources/encodings.js');
const groups = JSON.parse(encodings.slice(encodings.indexOf('['), encodings.lastIndexOf(']') + 1));
const labels = [], seen = new Set();
for (const group of groups) {
    for (const { name, labels: list } of group.encodings) {
        const at = NAMES.indexOf(name);
        if (at < 0) throw new Error('unknown encoding ' + name);
        seen.add(name);
        for (const label of list) labels.push([label, at]);
    }
}
if (seen.size !== NAMES.length) throw new Error('an encoding has no labels: ' + NAMES.filter((n) => !seen.has(n)));
labels.sort((a, b) => (a[0] < b[0] ? -1 : 1));
out += '\nstatic const EncodingLabel kEncodingLabels[] = {\n';
for (const [label, at] of labels) out += `{"${label}",${at}},\n`;
out += '};\n\nstatic const char* const kEncodingNames[] = {\n';
for (const name of NAMES) out += `"${name}",\n`;
out += '};\n';

// ---- the single-byte indexes ----------------------------------------------

const singles = read('resources/single-byte-decoder.js');
const indexOf = (name) => {
    const at = singles.indexOf(`"${name === 'ISO-8859-8-I' ? 'ISO-8859-8' : name}":`);
    if (at < 0) throw new Error('no index of ' + name);
    const list = JSON.parse(between(singles, '[', ']', at));
    if (list.length !== 128) throw new Error(name + ' has ' + list.length + ' entries');
    return list;
};
out += `\nstatic const uint16_t kSingleByte[${LAST_SINGLE - FIRST_SINGLE + 1}][128] = {\n`;
for (let k = FIRST_SINGLE; k <= LAST_SINGLE; ++k) out += '{' + indexOf(NAMES[k]).map((v) => v || 0).join(',') + '},\n';
out += '};\n';

// ---- the multi-byte indexes -----------------------------------------------

function index(path, name) {
    const text = read(path);
    return JSON.parse(between(text, '[', ']', text.indexOf('var ' + name)));
}
table('uint32_t', 'kBig5', index('legacy-mb-tchinese/big5/big5_index.js', 'big5'));
table('uint16_t', 'kEucKr', index('legacy-mb-korean/euc-kr/euckr_index.js', 'euckr'));
table('uint16_t', 'kJis0208', index('legacy-mb-japanese/euc-jp/jis0208_index.js', 'jis0208'));
table('uint16_t', 'kJis0212', index('legacy-mb-japanese/euc-jp/jis0212_index.js', 'jis0212'));

const GB_SIZE = 126 * 190;
const gb = new Array(GB_SIZE).fill(0);
const pointerOf = (code) => {
    const trail = code & 255;
    return ((code >> 8) - 0x81) * 190 + trail - (trail < 0x7f ? 0x40 : 0x41);
};
for (const file of ['cp936.json', 'gbk-added.json']) {
    for (const [start, ...parts] of JSON.parse(Bronze.fs.readText(iconv + '/' + file))) {
        if (start.length !== 4) continue;   // (one byte, or four)
        let code = parseInt(start, 16), last = 0;
        const put = (cp) => { gb[pointerOf(code++)] = cp; last = cp; };
        for (const part of parts) {
            if (typeof part === 'number') for (let k = 0; k < part; ++k) put(last + 1);
            else for (let k = 0; k < part.length; ++k) put(part.charCodeAt(k));
        }
    }
}
// A3A0, and what GB18030-2022 took out of the private use area.
const GB_DIFFERENCES = [
    [0xa3a0, 0x3000],
    [0xa6d9, 0xfe10], [0xa6da, 0xfe12], [0xa6db, 0xfe11], [0xa6dc, 0xfe13], [0xa6dd, 0xfe14], [0xa6de, 0xfe15],
    [0xa6df, 0xfe16], [0xa6ec, 0xfe17], [0xa6ed, 0xfe18], [0xa6f3, 0xfe19],
    [0xfe59, 0x9fb4], [0xfe61, 0x9fb5], [0xfe66, 0x9fb6], [0xfe67, 0x9fb7], [0xfe6d, 0x9fb8], [0xfe7e, 0x9fb9],
    [0xfe90, 0x9fba], [0xfea0, 0x9fbb],
];
for (const [code, cp] of GB_DIFFERENCES) gb[pointerOf(code)] = cp;
const holes = gb.map((cp, pointer) => (cp ? -1 : pointer)).filter((pointer) => pointer >= 0);
if (gb.length !== GB_SIZE || holes.length) throw new Error('the gb18030 index has holes at pointers ' + holes.slice(0, 20));
const twice = new Map();
gb.forEach((cp, pointer) => twice.set(cp, (twice.get(cp) || 0) + 1));
const doubles = [...twice].filter(([cp, n]) => n > 1 && cp !== 0x3000).map(([cp]) => cp.toString(16));
if (doubles.length) throw new Error('the gb18030 index has code points twice: ' + doubles.slice(0, 20));
table('uint16_t', 'kGb18030', gb);

const ranges = [];
for (const m of read('legacy-mb-schinese/gb18030/resources/ranges.js').matchAll(/\[\s*(\d+)\s*,\s*"\\u\{?([0-9A-Fa-f]+)\}?"\s*\]/g)) {
    ranges.push([Number(m[1]), parseInt(m[2], 16)]);
}
if (ranges.length !== 207) throw new Error('gb18030 has ' + ranges.length + ' ranges');
out += '\nstatic const Gb18030Range kGb18030Ranges[] = {\n' + ranges.map((r) => `{${r[0]},${r[1]}},\n`).join('') + '};\n';

Bronze.fs.writeText('src/api/encoding_tables.inc', out);
console.log('src/api/encoding_tables.inc: ' + labels.length + ' labels, ' + NAMES.length + ' encodings');
