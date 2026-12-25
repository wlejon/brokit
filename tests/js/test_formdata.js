// Test: FormData

// --- Constructor ---
assert(typeof FormData === 'function', 'FormData exists');

var fd = new FormData();
assert(fd !== null, 'FormData constructor works');

// --- append / get / has ---
fd.append('name', 'Alice');
assertEqual(fd.get('name'), 'Alice', 'get returns appended value');
assert(fd.has('name'), 'has returns true for existing key');
assert(!fd.has('missing'), 'has returns false for missing key');

// Append duplicate key
fd.append('name', 'Bob');
assertEqual(fd.get('name'), 'Alice', 'get returns first value');
assertEqual(fd.getAll('name').length, 2, 'getAll returns all values');
assertEqual(fd.getAll('name')[0], 'Alice', 'getAll[0]');
assertEqual(fd.getAll('name')[1], 'Bob', 'getAll[1]');

// --- set ---
fd.set('name', 'Charlie');
assertEqual(fd.get('name'), 'Charlie', 'set replaces value');
assertEqual(fd.getAll('name').length, 1, 'set removes duplicates');

// set on new key
fd.set('age', '30');
assertEqual(fd.get('age'), '30', 'set adds new key');

// --- delete ---
fd.delete('age');
assert(!fd.has('age'), 'delete removes key');
assertEqual(fd.get('age'), null, 'get returns null for deleted key');
assertEqual(fd.getAll('age').length, 0, 'getAll returns empty for deleted key');

// delete removes all entries with that name
var fd2 = new FormData();
fd2.append('x', '1');
fd2.append('x', '2');
fd2.append('x', '3');
fd2.delete('x');
assertEqual(fd2.getAll('x').length, 0, 'delete removes all entries with name');

// --- Value coercion ---
var fd3 = new FormData();
fd3.append('num', 42);
assertEqual(fd3.get('num'), '42', 'non-string value coerced to string');
fd3.append('bool', true);
assertEqual(fd3.get('bool'), 'true', 'boolean coerced to string');
fd3.append('undef', undefined);
assertEqual(fd3.get('undef'), 'undefined', 'undefined coerced to string');
fd3.append('nil', null);
assertEqual(fd3.get('nil'), 'null', 'null coerced to string');

// --- Blob append ---
var blob = new Blob(['hello'], { type: 'text/plain' });
var fd4 = new FormData();
fd4.append('file', blob);
var val = fd4.get('file');
assert(val instanceof File, 'Blob wrapped as File');
assertEqual(val.name, 'blob', 'default filename for Blob');
assertEqual(val.type, 'text/plain', 'File preserves Blob type');
assertEqual(val.size, 5, 'File preserves Blob size');

// Blob with custom filename
fd4.append('file2', blob, 'custom.txt');
var val2 = fd4.get('file2');
assert(val2 instanceof File, 'Blob with filename is File');
assertEqual(val2.name, 'custom.txt', 'custom filename');

// --- File append ---
var file = new File(['content'], 'test.txt', { type: 'text/plain' });
var fd5 = new FormData();
fd5.append('doc', file);
var got = fd5.get('doc');
assert(got instanceof File, 'File stays as File');
assertEqual(got.name, 'test.txt', 'File name preserved');

// File with overridden filename
fd5.append('doc2', file, 'renamed.txt');
assertEqual(fd5.get('doc2').name, 'renamed.txt', 'File filename overridden');

// --- set with Blob ---
var fd6 = new FormData();
fd6.set('pic', new Blob(['img'], { type: 'image/png' }), 'photo.png');
var pic = fd6.get('pic');
assert(pic instanceof File, 'set wraps Blob as File');
assertEqual(pic.name, 'photo.png', 'set filename');

// --- entries iterator ---
var fd7 = new FormData();
fd7.append('a', '1');
fd7.append('b', '2');
fd7.append('c', '3');

var entries = [];
var iter = fd7.entries();
var next;
while (!(next = iter.next()).done) {
    entries.push(next.value);
}
assertEqual(entries.length, 3, 'entries iterator count');
assertEqual(entries[0][0], 'a', 'entries[0] key');
assertEqual(entries[0][1], '1', 'entries[0] value');
assertEqual(entries[1][0], 'b', 'entries[1] key');
assertEqual(entries[2][0], 'c', 'entries[2] key');

// --- keys iterator ---
var keys = [];
var kiter = fd7.keys();
while (!(next = kiter.next()).done) {
    keys.push(next.value);
}
assertEqual(keys.length, 3, 'keys count');
assertEqual(keys[0], 'a', 'keys[0]');
assertEqual(keys[1], 'b', 'keys[1]');
assertEqual(keys[2], 'c', 'keys[2]');

// --- values iterator ---
var values = [];
var viter = fd7.values();
while (!(next = viter.next()).done) {
    values.push(next.value);
}
assertEqual(values.length, 3, 'values count');
assertEqual(values[0], '1', 'values[0]');
assertEqual(values[1], '2', 'values[1]');
assertEqual(values[2], '3', 'values[2]');

// --- Symbol.iterator (same as entries) ---
var iterEntries = [];
for (var pair of fd7) {
    iterEntries.push(pair);
}
assertEqual(iterEntries.length, 3, 'for-of count');
assertEqual(iterEntries[0][0], 'a', 'for-of [0] key');
assertEqual(iterEntries[0][1], '1', 'for-of [0] value');

// --- forEach ---
var forEachKeys = [];
var forEachValues = [];
fd7.forEach(function(value, key) {
    forEachKeys.push(key);
    forEachValues.push(value);
});
assertEqual(forEachKeys.length, 3, 'forEach count');
assertEqual(forEachKeys[0], 'a', 'forEach key[0]');
assertEqual(forEachValues[0], '1', 'forEach value[0]');

// --- forEach thisArg ---
var obj = { items: [] };
fd7.forEach(function(value, key) {
    this.items.push(key + '=' + value);
}, obj);
assertEqual(obj.items.length, 3, 'forEach thisArg count');
assertEqual(obj.items[0], 'a=1', 'forEach thisArg item[0]');

// --- Empty FormData ---
var empty = new FormData();
assert(!empty.has('anything'), 'empty has returns false');
assertEqual(empty.get('anything'), null, 'empty get returns null');
assertEqual(empty.getAll('anything').length, 0, 'empty getAll returns empty');
var emptyIter = empty.entries();
assert(emptyIter.next().done, 'empty entries done immediately');

// --- Name coercion ---
var fd8 = new FormData();
fd8.append(123, 'numeric key');
assertEqual(fd8.get('123'), 'numeric key', 'numeric key coerced to string');
assert(fd8.has('123'), 'has with coerced key');

// --- set preserves order ---
var fd9 = new FormData();
fd9.append('a', '1');
fd9.append('b', '2');
fd9.append('a', '3');
fd9.append('c', '4');
fd9.set('a', '5');
var order = [];
fd9.forEach(function(v, k) { order.push(k + '=' + v); });
assertEqual(order.length, 3, 'set preserves order count');
assertEqual(order[0], 'a=5', 'set replaces first occurrence');
assertEqual(order[1], 'b=2', 'set keeps other entries');
assertEqual(order[2], 'c=4', 'set removes later duplicates');

// --- Of a form: a stand-in for one, with what FormData asks of it ---
var form = {
    tagName: 'FORM', listeners: [],
    dispatchEvent: function(e) { this.listeners.forEach(function(fn) { fn(e); }); return true; }
};
function control(tagName, fields) { return Object.assign({ tagName: tagName, form: form }, fields); }
var group = { tagName: 'OPTGROUP', disabled: true };
var go = control('BUTTON', { type: 'submit', name: 'go', value: 'one' });
var picture = control('INPUT', { type: 'image', name: 'at', compareDocumentPosition: function(c) { return c === go ? 4 : 2; } });
form.elements = [
    control('INPUT', { type: 'text', name: 'text', value: 't' }),
    control('INPUT', { type: 'text', name: 'off', value: 'x', matches: function(s) { return s === ':disabled'; } }),
    control('SELECT', { name: 'pick', options: [
        { tagName: 'OPTION', selected: true, value: 'no', parentNode: group },
        { tagName: 'OPTION', selected: true, value: 'yes' }
    ] }),
    go
];
function listed(data) { return Array.from(data).map(function(e) { return e.join('='); }).join('&'); }
assertEqual(listed(new FormData(form)), 'text=t&pick=yes', 'the entries of a form');
assertEqual(listed(new FormData(form, go)), 'text=t&pick=yes&go=one', 'with the button that submits it');
assertEqual(listed(new FormData(form, picture)), 'text=t&pick=yes&at.x=0&at.y=0', 'or an image button, in its place');
picture[Symbol.for('brokit.clickPoint')] = function() { return { x: 3, y: 4 }; };
assertEqual(listed(new FormData(form, picture)), 'text=t&pick=yes&at.x=3&at.y=4', 'where it was clicked');

function directed(tagName, type, rtl) {
    return control(tagName, {
        type: type, name: 'say', value: 'v',
        getAttribute: function(name) { return name === 'dirname' ? 'way' : null; },
        matches: function(s) { return s === ':dir(rtl)' && rtl; }
    });
}
var plain = form.elements;
form.elements = [
    control('INPUT', { type: 'hidden', name: '_CharSet_', value: 'x' }),
    control('INPUT', { type: 'text', name: '_charset_', value: 'mine' }),
    directed('TEXTAREA', 'textarea', true), directed('INPUT', 'text', false), directed('INPUT', 'number', true)
];
assertEqual(listed(new FormData(form)), '_CharSet_=UTF-8&_charset_=mine&say=v&way=rtl&say=v&way=ltr&say=v',
    'the encoding, and the direction of a text');
form.elements = plain;

var HostEvent = globalThis.FormDataEvent;
globalThis.FormDataEvent = function(type, init) { this.type = type; this.formData = init.formData; this.bubbles = init.bubbles; };
var heardEvent = null, again = null;
form.listeners.push(function(e) {
    heardEvent = e;
    e.formData.append('more', '1');
    try { new FormData(form); } catch (err) { again = err; }
});
var changed = new FormData(form);
assertEqual(heardEvent && [heardEvent.type, heardEvent.bubbles], ['formdata', true], 'the form hears formdata');
assertEqual(changed.get('more'), '1', 'whose listeners may change the entries');
assert(heardEvent.formData !== changed, 'in a FormData of their own');
heardEvent.formData.append('late', '1');
assert(!changed.has('late'), 'and not later on');
assertEqual(again && again.name, 'InvalidStateError', 'nor ask for them again meanwhile');
form.listeners.length = 0;
assertEqual(listed(new FormData(form)), 'text=t&pick=yes', 'and it can be asked again afterwards');
globalThis.FormDataEvent = HostEvent;
