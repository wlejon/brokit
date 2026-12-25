// TextEncoder and TextDecoder (the Encoding Standard). The decoders are in
// text_codec.cpp.
(function() {
    'use strict';

    const web = globalThis.__brokit_web;
    const { expose, usv, dictionary, isBufferSource, isSharedBuffer, needArgs } = web.idl;
    const viewKind = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(Uint8Array.prototype), Symbol.toStringTag).get;

    class TextEncoder {
        #brand;
        get encoding() { return this.#brand, 'utf-8'; }
        encode(input = '') {
            this.#brand;
            return web.encode(`${input}`);
        }
        encodeInto(source, destination) {
            this.#brand;
            needArgs(arguments, 2, 'TextEncoder.encodeInto');
            source = `${source}`;
            if (viewKind.call(destination) !== 'Uint8Array') {
                throw new TypeError('TextEncoder.encodeInto: the destination is not a Uint8Array');
            }
            return web.encodeInto(source, destination);
        }
    }

    const NONE = new Uint8Array(0);

    class TextDecoder {
        #encoding;
        #name;
        #fatal;
        #ignoreBOM;
        #stream = null;     // the decoder of chunks
        #more = false;      // the last chunk had more to follow

        constructor(label = 'utf-8', options = undefined) {
            label = `${label}`;
            options = dictionary(options, 'TextDecoder');
            this.#fatal = !!options.fatal;
            this.#ignoreBOM = !!options.ignoreBOM;
            const found = web.encodingOf(label);
            if (!found || found[1] === 'replacement') throw new RangeError(`TextDecoder: '${label}' is no encoding's label`);
            this.#encoding = found[0];
            this.#name = found[1].toLowerCase();
        }
        get encoding() { return this.#name; }
        get fatal() { return this.#fatal; }
        get ignoreBOM() { return this.#ignoreBOM; }
        decode(input = undefined, options = undefined) {
            this.#name;
            // (null is taken for no input, as Node takes it.)
            if (input === undefined || input === null) input = NONE;
            else if (!isBufferSource(input) && !isSharedBuffer(input)) {
                throw new TypeError('TextDecoder.decode: the input is not an ArrayBuffer or a view of one');
            }
            const more = !!dictionary(options, 'TextDecoder.decode').stream;
            if (this.#encoding === 0 && !more && !this.#more) return web.decodeUtf8(input, this.#fatal, this.#ignoreBOM);
            this.#stream ??= web.decodeStream(this.#encoding, this.#fatal, this.#ignoreBOM);
            this.#more = more;
            return this.#stream(input, more);
        }
    }

    expose(TextEncoder);
    expose(TextDecoder);
})();
