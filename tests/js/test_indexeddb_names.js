// Test: IndexedDB database, store and index names are data, not SQL or paths:
// any string round-trips, and no two database names share a file.
(function() {
    'use strict';

    var stores = ['a]b', 'x] (key TEXT); DROP TABLE [rec', 'quote"inside', "single'quote", 'semi;colon', '', 'nul\0inside', 'rec'];
    var databases = ['../escape_brokit_idb', 'escape_brokit_idb', 'ESCAPE_brokit_idb', 'sub/dir_brokit_idb',
        'a:b*c?_brokit_idb', '.hidden_brokit_idb', 'long_brokit_idb_' + 'x'.repeat(300), 'long_brokit_idb_' + 'x'.repeat(301)];
    var checked = 0;
    globalThis.__test_onDone = function() { assertEqual(checked, databases.length, 'every database was read back'); };

    function readBack(name) {
        var again = indexedDB.open(name);
        again.onsuccess = function() {
            var db = again.result;
            assertEqual(db.name, name, 'the name of ' + JSON.stringify(name));
            assertEqual(db.objectStoreNames.length, stores.length, 'its stores');
            var tx = db.transaction(stores);
            stores.forEach(function(s) {
                tx.objectStore(s).getAll().onsuccess = function(e) {
                    assertEqual(e.target.result, [name + '|' + s], 'the one value in ' + JSON.stringify(s));
                };
            });
            tx.oncomplete = function() {
                checked++;
                db.close();
                if (checked === databases.length) databases.forEach(function(d) { indexedDB.deleteDatabase(d); });
            };
        };
    }

    var made = 0;
    databases.forEach(function(name) {
        indexedDB.deleteDatabase(name);
        var r = indexedDB.open(name, 1);
        r.onupgradeneeded = function() {
            stores.forEach(function(s) { r.result.createObjectStore(s).put(name + '|' + s, 1); });
        };
        r.onsuccess = function() {
            r.result.close();
            // Once all are written, so that a file two of them shared shows.
            if (++made === databases.length) databases.forEach(readBack);
        };
        r.onerror = function() { assert(false, 'open ' + JSON.stringify(name) + ': ' + r.error); };
    });
})();
