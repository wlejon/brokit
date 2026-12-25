// Test: permessage-deflate between WebSocket and WebSocketServer: with and
// without what earlier messages leave behind, a small window, and not at all.

const GC_STRESS = !!(process.env.BRONZE_GC_STRESS && process.env.BRONZE_GC_STRESS !== '0');

const text = 'all the same words, over and over, all the same '.repeat(GC_STRESS ? 5 : 2000);
const noise = new Uint8Array(GC_STRESS ? 200 : 100000);
for (let i = 0, s = 1; i < noise.length; i++) { s = (s * 48271) % 2147483647; noise[i] = s >> 8; }
const messages = ['short', text, text, '', noise, '\u00fc'.repeat(200), text];

function same(a, b) {
    if (typeof b === 'string') return a === b;
    const u = new Uint8Array(a);
    return u.length === b.length && u.every((v, i) => v === b[i]);
}

function run(perMessageDeflate, wanted) {
    return new Promise((resolve) => {
        const wss = new WebSocketServer({ port: 0, perMessageDeflate });
        const what = JSON.stringify(perMessageDeflate);
        let atServer = 0;
        wss.on('connection', (ws) => {
            assertEqual(ws.extensions, wanted, what + ': the server\'s extensions');
            ws.binaryType = 'arraybuffer';
            ws.onmessage = (ev) => {
                assert(same(ev.data, messages[atServer]), what + ': the server gets message ' + atServer);
                atServer++;
                ws.send(ev.data);
            };
        });
        const ws = new WebSocket('ws://127.0.0.1:' + wss.address().port + '/');
        ws.binaryType = 'arraybuffer';
        let got = 0, failure = '';
        ws.onopen = () => {
            assertEqual(ws.extensions, wanted, what + ': the client\'s extensions');
            messages.forEach((m) => ws.send(m));
        };
        ws.onmessage = (ev) => {
            assert(same(ev.data, messages[got]), what + ': message ' + got + ' comes back');
            if (++got === messages.length) ws.close(1000, 'done');
        };
        ws.onerror = (ev) => { failure = ev.message; };
        ws.onclose = (ev) => {
            assertEqual(failure, '', what + ': no error');
            assertEqual(got, messages.length, what + ': all of them');
            assertEqual(ev.code, 1000, what + ': closed as asked');
            wss.close(resolve);
        };
    });
}

let finished = false;
(async () => {
    await run({ threshold: 0 }, 'permessage-deflate');
    await run(false, '');
    if (!GC_STRESS) {
        await run(undefined, 'permessage-deflate');
        await run({ threshold: 0, serverNoContextTakeover: true, clientNoContextTakeover: true },
            'permessage-deflate; server_no_context_takeover; client_no_context_takeover');
        await run({ threshold: 0, serverMaxWindowBits: 10 }, 'permessage-deflate; server_max_window_bits=10');
    }
    finished = true;
})().catch((e) => assert(false, String(e && e.stack || e)));

const watchdog = setInterval(() => {
    if (finished) clearInterval(watchdog);
    else if (performance.now() > (GC_STRESS ? 120000 : 20000)) {
        clearInterval(watchdog);
        assert(false, 'the connections did not finish');
        process.exit(1);
    }
}, 50);
