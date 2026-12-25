// Writes src/api/idna_tables.inc: what UTS 46 (IDNA) needs of Unicode, for
// src/api/idna.cpp. From brokit's root:
//   bronze run scripts/gen-idna-tables.js <IdnaMappingTable.txt> <UnicodeData.txt> <ArabicShaping.txt> <CompositionExclusions.txt>
// with the files of one Unicode version (unicode.org/Public/idna/<version> and
// unicode.org/Public/<version>/ucd).

const [mapFile, dataFile, shapingFile, exclusionsFile] = Bronze.args.slice(-4);
if (!exclusionsFile) throw new Error('four files are needed: see the head of this script');

const hex = (s) => parseInt(s, 16);

// The lines of a UCD file, as their fields, without comments.
function rows(file) {
    const out = [];
    for (const line of Bronze.fs.readText(file).split('\n')) {
        const hash = line.indexOf('#');
        const text = (hash < 0 ? line : line.slice(0, hash)).trim();
        if (text !== '') out.push(text.split(';').map((f) => f.trim()));
    }
    return out;
}

const version = /Version:?\s+([0-9.]+)/.exec(Bronze.fs.readText(mapFile).slice(0, 2000));

// ---- the mapping table ----------------------------------------------------

const VALID = 0, IGNORED = 1, MAPPED = 2, DISALLOWED = 3;
const STATUS = {
    valid: VALID, deviation: VALID, ignored: IGNORED, mapped: MAPPED, disallowed: DISALLOWED,
    // (up to Unicode 15.0; the URL Standard has UseSTD3ASCIIRules false)
    disallowed_STD3_valid: VALID, disallowed_STD3_mapped: MAPPED,
};

const pool = [];
const poolAt = new Map();
const mapping = [];   // [start, status, offset, length]
let expected = 0;
for (const row of rows(mapFile)) {
    const [from, to] = row[0].split('..').map(hex);
    const status = STATUS[row[1]];
    if (status === undefined) throw new Error('unknown status ' + row[1]);
    if (from !== expected) throw new Error('the mapping table has a gap before ' + row[0]);
    expected = (to === undefined ? from : to) + 1;
    let offset = 0, length = 0;
    if (status === MAPPED) {
        const key = row[2];
        const target = key === '' ? [] : key.split(/\s+/).map(hex);
        length = target.length;
        if (!poolAt.has(key)) {
            poolAt.set(key, pool.length);
            pool.push(...target);
        }
        offset = poolAt.get(key);
    }
    const last = mapping[mapping.length - 1];
    if (last && last[1] === status && status !== MAPPED) continue;
    mapping.push([from, status, offset, length]);
}
if (expected !== 0x110000) throw new Error('the mapping table ends at ' + expected.toString(16));
if (pool.length > 0xffff) throw new Error('the mapping pool is too long for 16 bits');

// ---- UnicodeData ----------------------------------------------------------

const BIDI = ['ON', 'L', 'R', 'AL', 'EN', 'ES', 'ET', 'AN', 'CS', 'NSM', 'BN'];
const ccc = [], bidi = [], marks = [], transparent = [];
const decomposition = new Map();
const classOf = new Map();

function addRange(list, from, to, value) {
    const last = list[list.length - 1];
    if (last && last[1] + 1 === from && last[2] === value) last[1] = to;
    else list.push([from, to, value]);
}

let first = -1;
for (const row of rows(dataFile)) {
    const cp = hex(row[0]);
    if (row[1].endsWith(', First>')) { first = cp; continue; }
    const from = first >= 0 ? first : cp;
    first = -1;
    if (row[3] !== '0') {
        addRange(ccc, from, cp, Number(row[3]));
        classOf.set(cp, Number(row[3]));
    }
    addRange(bidi, from, cp, Math.max(0, BIDI.indexOf(row[4])));
    if (row[2][0] === 'M') addRange(marks, from, cp, 1);
    if (row[2] === 'Mn' || row[2] === 'Me' || row[2] === 'Cf') transparent.push([from, cp]);
    if (row[5] !== '' && row[5][0] !== '<') decomposition.set(cp, row[5].split(/\s+/).map(hex));
}

const excluded = new Set();
for (const row of rows(exclusionsFile)) {
    const [from, to] = row[0].split('..').map(hex);
    for (let cp = from; cp <= (to === undefined ? from : to); ++cp) excluded.add(cp);
}
const composition = [];
for (const [cp, to] of decomposition) {
    if (to.length > 2) throw new Error('a canonical decomposition of more than two');
    // Not composed: singletons, and what is or starts with a non-starter.
    if (to.length === 2 && !excluded.has(cp) && !classOf.get(cp) && !classOf.get(to[0])) composition.push([to[0], to[1], cp]);
}
composition.sort((a, b) => a[0] - b[0] || a[1] - b[1]);

// ---- joining types --------------------------------------------------------

const JOINING = { U: 0, C: 1, D: 2, R: 3, L: 4, T: 5 };
const joiningOf = new Map();
for (const [from, to] of transparent) for (let cp = from; cp <= to; ++cp) joiningOf.set(cp, JOINING.T);
for (const row of rows(shapingFile)) {
    const type = JOINING[row[2]];
    if (type === undefined) throw new Error('unknown joining type ' + row[2]);
    joiningOf.set(hex(row[0]), type);
}
const joining = [];
for (const cp of [...joiningOf.keys()].sort((a, b) => a - b)) {
    if (joiningOf.get(cp) !== 0) addRange(joining, cp, cp, joiningOf.get(cp));
}

// ---- writing --------------------------------------------------------------

let out = `// UTS 46 (IDNA) and normalization data of Unicode ${version ? version[1] : ''}, written by
// scripts/gen-idna-tables.js. Copyright (c) Unicode, Inc.; Unicode License v3
// (https://www.unicode.org/license.txt).
`;
function table(type, name, list) {
    out += `\nstatic const ${type} ${name}[] = {\n`;
    let line = '';
    for (const item of list) {
        const text = (Array.isArray(item) ? '{' + item.join(',') + '}' : String(item)) + ',';
        if (line.length + text.length > 118) { out += line + '\n'; line = ''; }
        line += text;
    }
    out += line + '\n};\n';
}
table('IdnaMapping', 'kIdnaMapping', mapping);
table('char32_t', 'kIdnaPool', pool);
table('CodePointRange', 'kCombiningClasses', ccc);
table('CodePointRange', 'kBidiClasses', bidi);
table('CodePointRange', 'kMarks', marks);
table('CodePointRange', 'kJoiningTypes', joining);
table('Decomposition', 'kDecompositions',
    [...decomposition].sort((a, b) => a[0] - b[0]).map(([cp, to]) => [cp, to[0], to.length > 1 ? to[1] : 0]));
table('Composition', 'kCompositions', composition);
Bronze.fs.writeText('src/api/idna_tables.inc', out);
console.log('src/api/idna_tables.inc: ' + mapping.length + ' mappings, ' + bidi.length + ' bidi ranges, ' +
    composition.length + ' compositions');
