// The blob: URLs of URL.createObjectURL, over url_object.cpp's table of the
// whole process's.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { URL, crypto } = globalThis;
    const held = web.blobUrls();
    // The Blobs of the URLs made here: a URL gives back the very one.
    const blobs = new Map();

    function mint(blob) {
        const url = 'blob:brokit/' + crypto.randomUUID();
        web.blobUrlAdd(held, url, blob);
        blobs.set(url, blob);
        return url;
    }

    function drop(url) {
        blobs.delete(url);
        web.blobUrlDrop(url);
    }

    // The Blob of an object URL, or null (what fetch, image loading and such ask).
    function blobAt(url) {
        const blob = blobs.get(url);
        if (blob === undefined) return web.blobUrlRead(url);
        if (web.blobUrlKnown(url)) return blob;
        blobs.delete(url);   // revoked from another realm
        return null;
    }

    URL.createObjectURL = function createObjectURL(blob) {
        web.idl.needArgs(arguments, 1, 'URL.createObjectURL');
        if (web.blobSize(blob) < 0) throw new TypeError('URL.createObjectURL: the argument must be a Blob or a File');
        return mint(blob);
    };
    URL.revokeObjectURL = function revokeObjectURL(url) {
        web.idl.needArgs(arguments, 1, 'URL.revokeObjectURL');
        drop(`${url}`);
    };

    globalThis.__brokit_getBlobByURL = blobAt;
    web.objectUrls = { mint, blobAt, drop };
})();
