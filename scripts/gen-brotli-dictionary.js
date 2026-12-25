// Writes src/compress/brotli_dictionary.inc, the static dictionary of Brotli
// (RFC 7932, appendix A), from a copy of it. From brokit's root:
//   bronze run scripts/gen-brotli-dictionary.js <file>
// where <file> is google/brotli's c/common/dictionary_inc.h (the bytes as
// decimal numbers) or its c/common/dictionary.bin (the bytes themselves).

const SIZE = 122784, CRC = 0x5136cb04;

const file = Bronze.args[Bronze.args.length - 1];
let bytes;
if (/\.(h|inc|c)$/i.test(file)) {
    const text = Bronze.fs.readText(file);
    const from = text.indexOf('{'), to = text.lastIndexOf('}');
    if (from < 0 || to < from) throw new Error(file + ' has no { list of bytes }');
    // A number may be cut by nothing but white space and commas.
    const numbers = text.slice(from + 1, to).split(',').map((n) => n.trim()).filter((n) => n !== '');
    bytes = numbers.map((n) => {
        const v = Number(n);
        if (!(v >= 0 && v <= 255 && Math.floor(v) === v)) throw new Error('not a byte: ' + n);
        return v;
    });
} else {
    bytes = Array.from(new Uint8Array(Bronze.fs.readBytes(file)));
}
if (bytes.length !== SIZE) throw new Error(file + ' has ' + bytes.length + ' bytes, and the dictionary ' + SIZE);

let crc = 0xffffffff;
for (const b of bytes) {
    crc ^= b;
    for (let k = 0; k < 8; ++k) crc = (crc >>> 1) ^ (crc & 1 ? 0xedb88320 : 0);
}
crc = (crc ^ 0xffffffff) >>> 0;
if (crc !== CRC) throw new Error(file + ' is not the dictionary: its CRC-32 is 0x' + crc.toString(16));

let out = `// The static dictionary of Brotli (RFC 7932, appendix A), written by
// scripts/gen-brotli-dictionary.js. Copyright (c) 2009, 2010, 2013-2016 by the
// Brotli Authors; MIT licence (https://github.com/google/brotli/blob/master/LICENSE).
`;
for (let k = 0; k < SIZE; k += 32) out += bytes.slice(k, k + 32).join(',') + ',\n';
Bronze.fs.writeText('src/compress/brotli_dictionary.inc', out);
console.log('src/compress/brotli_dictionary.inc: ' + SIZE + ' bytes');
