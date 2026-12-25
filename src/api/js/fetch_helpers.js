// What fetch.cpp makes its answers with: __brokit_fetch_internals.response
// (callInternal, fetch_response.cpp) gives a Response for the parts it has.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const read = globalThis.__brokit_fetch_stream_read, wait = globalThis.__brokit_fetch_stream_wait;

    // The body the native side still receives, a stream of its chunks.
    function streamOf(id, network) {
        const next = () => new Promise((resolve) => {
            const attempt = () => {
                const result = read(id);
                if (result === null) wait(id, attempt);
                else resolve(result);
            };
            attempt();
        });
        return new globalThis.ReadableStream({
            type: 'bytes',
            async pull(controller) {
                for (;;) {
                    const { value, done, error } = await next();
                    if (!done) {
                        if (value.byteLength === 0) continue;
                        controller.enqueue(value);
                        return;
                    }
                    // Cut off: by its signal, because the host took back the
                    // grant it was made under, or because its encoding is
                    // damaged. The body errors with that.
                    if (error) throw error;
                    if (network.signal && network.signal.aborted) throw network.signal.reason;
                    controller.close();
                    if (controller.byobRequest) controller.byobRequest.respond(0);
                    return;
                }
            },
        });
    }

    // `answer`: { status, statusText, url, headers: [name, value, ...] } and
    // the body: `bytes` (an ArrayBuffer), `streamId`, or neither.
    function response({ status, statusText, url, headers, bytes, streamId }) {
        const list = [];
        for (let i = 0; i + 1 < headers.length; i += 2) list.push([headers[i], headers[i + 1]]);
        const network = { signal: null };
        return web.fetch.answer({
            status, statusText, url, headers: list, network,
            bytes: bytes === undefined ? null : new Uint8Array(bytes),
            stream: streamId === undefined ? null : streamOf(streamId, network),
        });
    }

    globalThis.__brokit_fetch_internals = { response };
})();
