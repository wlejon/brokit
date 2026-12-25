// A message too big to keep, read slowly: the IMAP client holds the server up
// and keeps only a little of it. The server is this file's own, on 127.0.0.1.

const mail = require('mail');
const net = require('net');

const SIZE = 4 * 1024 * 1024;
const big = Buffer.alloc(SIZE, 'x');
const log = [];

function serve(socket) {
    let input = '';
    const say = (text) => socket.write(text + '\r\n');
    socket.on('error', () => {});
    say('* OK [CAPABILITY IMAP4rev1 SASL-IR AUTH=PLAIN] ready');
    socket.on('data', (data) => {
        input += data.toString('latin1');
        for (let at = input.indexOf('\r\n'); at >= 0; at = input.indexOf('\r\n')) {
            const [tag, ...rest] = input.slice(0, at).split(' ');
            input = input.slice(at + 2);
            const command = rest.join(' ');
            log.push(command);
            if (/^AUTHENTICATE/.test(command)) say(tag + ' OK [CAPABILITY IMAP4rev1] in');
            else if (/^UID FETCH 1 /.test(command)) {
                say('* 1 FETCH (UID 1 BODY[] {' + SIZE + '}');
                socket.write(big);
                say(')');
                say(tag + ' OK done');
            } else if (/^UID FETCH/.test(command)) {
                for (let i = 1; i <= 4; i++) say('* ' + i + ' FETCH (UID ' + i + ' FLAGS ())');
                say(tag + ' OK done');
            } else say(tag + ' OK done');
        }
    });
}

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function run(port) {
    const options = { host: '127.0.0.1', port: port, security: 'none', timeout: 1500, buffer: 65536, auth: { user: 'ann', pass: 'secret' } };
    const client = await new mail.ImapClient(options).connect();

    let got = 0, most = 0, slow = true;
    for await (const chunk of client.stream(1)) {
        got += chunk.length;
        if (!slow) continue;
        slow = false;
        for (let i = 0; i < 400 && !client.wire.paused; i++) await pause(10);
        assert(client.held && client.wire.paused, 'the reader and the socket wait');
        // (Longer than the client would wait for a server that says nothing.)
        await pause(1800);
        most = client.wire.queue.length;
    }
    assert(most > 0 && most < SIZE / 2, 'what is kept meanwhile: ' + most);
    assertEqual(got, SIZE, 'and then all of it comes');

    stage = 'leaving a loop, ' + (Date.now() - started) + ' ms in';
    for await (const chunk of client.stream(1)) {
        assert(chunk.length > 0, 'a first piece');
        break;
    }
    await client.noop();
    assertEqual(log[log.length - 1], 'NOOP', 'a loop that was left holds nothing up');

    // A command given from within the loop does not wait for the loop.
    const tight = await new mail.ImapClient({ ...options, buffer: 0 }).connect();
    const seen = [];
    stage = 'commands within a loop, ' + (Date.now() - started) + ' ms in';
    for await (const one of tight.fetch('1:4', { flags: true })) {
        seen.push(one.uid);
        await tight.setFlags(one.uid, { add: 'seen' });
    }
    assertEqual(seen.join(), '1,2,3,4', 'messages changed as they come');

    // Closing while the reader is held ends the loop.
    let ended = null, rounds = 0;
    stage = 'closing within a loop, ' + (Date.now() - started) + ' ms in';
    try {
        for await (const chunk of tight.stream(1)) {
            rounds++;
            for (let i = 0; i < 100 && !tight.held && !tight.failure; i++) await pause(10);
            tight.close();
            stage = 'round ' + rounds + ' after close(), failure ' + (tight.failure && tight.failure.code);
        }
    } catch (e) { ended = e; }
    assertEqual(ended && ended.code, 'ERR_IMAP_CLOSED', 'a closed client ends the loop');
    assert(rounds <= 3, 'and at once: ' + rounds);
    client.close();
}

let finished = false, stage = 'reading slowly';
const started = Date.now();
const server = net.createServer(serve);
const watchdog = setTimeout(() => server.close(), 60000);
(async () => {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    await run(server.address().port);
    finished = true;
})().catch((e) => assert(false, 'failed: ' + (e && e.stack || e))).finally(() => {
    clearTimeout(watchdog);
    server.close();
});

globalThis.__test_onDone = function() { assert(finished, 'it came to its end (it was at: ' + stage + ')'); };
