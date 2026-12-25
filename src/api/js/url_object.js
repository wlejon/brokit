// The blob: URLs of URL.createObjectURL.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { URL } = globalThis;
    const blobs = new Map();
    let counter = 0;

    function mint(blob) {
        const url = 'blob:brokit/' + (++counter) + '-' + Date.now();
        blobs.set(url, blob);
        return url;
    }

    URL.createObjectURL = function createObjectURL(blob) {
        web.idl.needArgs(arguments, 1, 'URL.createObjectURL');
        if (web.blobSize(blob) < 0) throw new TypeError('URL.createObjectURL: the argument must be a Blob or a File');
        return mint(blob);
    };
    URL.revokeObjectURL = function revokeObjectURL(url) {
        web.idl.needArgs(arguments, 1, 'URL.revokeObjectURL');
        blobs.delete(`${url}`);
    };

    // The Blob of an object URL, or null (what fetch, image loading and such ask).
    const blobAt = (url) => blobs.get(url) || null;
    globalThis.__brokit_getBlobByURL = blobAt;
    web.objectUrls = { mint, blobAt, drop: (url) => { blobs.delete(url); } };
})();
