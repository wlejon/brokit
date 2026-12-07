(function() {
    const defaults = {
        userAgent: 'brokit/1.0',
        language: 'en-US',
        languages: ['en-US', 'en'],
        onLine: true,
        hardwareConcurrency: 1,
        maxTouchPoints: 0,
        cookieEnabled: false,
        platform: typeof process !== 'undefined' ? process.platform : 'unknown',
        vendor: '',
        product: 'Gecko',
        productSub: '20030107'
    };
    if (typeof globalThis.navigator === 'undefined' || globalThis.navigator === null) {
        globalThis.navigator = defaults;
        return;
    }
    const nav = globalThis.navigator;
    for (const k of Object.keys(defaults)) {
        if (typeof nav[k] === 'undefined') {
            nav[k] = defaults[k];
        }
    }
})();
