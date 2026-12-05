/**
 * Deterministic fake browser driver.
 *
 * Used by the whole P10 test suite and by dry runs: no network, no Chromium, no
 * install. Faults are injectable by action type so timeout/retry/crash recovery
 * can be tested without any real side effect.
 */
const PNG_1X1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==',
    'base64'
);

const FAILURE_CODES = new Set([
    'COMPUTER_TIMEOUT', 'COMPUTER_DRIVER_CRASHED', 'COMPUTER_ACTION_FAILED',
    'COMPUTER_SELECTOR_NOT_FOUND', 'COMPUTER_STATE_LOST'
]);

function createFakeBrowserDriver({
    name = 'fake_browser', failures = {}, delayMs = 0, startUrl = 'https://example.test/'
} = {}) {
    const state = {
        url: startUrl,
        title: 'Fake page',
        tabs: [{ url: startUrl, title: 'Fake page' }],
        activeTab: 0,
        typed: {},
        clicks: [],
        keys: [],
        screenshots: 0,
        downloads: 0,
        closed: false
    };

    async function pause() {
        if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
    }

    function fail(action) {
        const injected = failures[action.type] || failures['*'];
        if (!injected || state.failuresUsed > 0) return null;
        if (injected.times === 0) return null;
        state.failuresUsed = (state.failuresUsed || 0) + 1;
        if (typeof injected.times === 'number' && state.failuresUsed > injected.times) return null;
        const code = injected.code || 'COMPUTER_ACTION_FAILED';
        return {
            ok: false,
            code: FAILURE_CODES.has(code) ? code : 'COMPUTER_ACTION_FAILED',
            retryable: typeof injected.retryable === 'boolean' ? injected.retryable : code === 'COMPUTER_TIMEOUT',
            state: snapshot(),
            message: injected.message || 'injected driver failure'
        };
    }

    function snapshot() {
        return {
            url: state.url,
            title: state.title,
            tabs: state.tabs.map((tab) => ({ ...tab })),
            activeTab: state.activeTab
        };
    }

    return {
        name,
        kind: 'browser',
        state,
        capabilities: {
            navigate: true, click: true, type: true, select: true, scroll: true,
            screenshot: true, tabs: true, download: true, upload: true
        },
        async probe() {
            return { available: true, version: '1.0.0', reason: null, driver: name };
        },
        status() { return snapshot(); },
        async execute(action) {
            if (state.closed) {
                return { ok: false, code: 'COMPUTER_STATE_LOST', retryable: false, state: snapshot(), message: 'driver is closed' };
            }
            await pause();
            const injected = fail(action);
            if (injected) return injected;
            const args = action.args || {};

            switch (action.type) {
                case 'browser.navigate': {
                    state.url = args.url;
                    state.title = `Fake ${args.url}`;
                    state.tabs[state.activeTab] = { url: args.url, title: state.title };
                    return { ok: true, state: snapshot() };
                }
                case 'browser.click': {
                    state.clicks.push({ selector: args.selector || null, name: args.name || null });
                    return { ok: true, state: snapshot() };
                }
                case 'browser.type': {
                    state.typed[args.selector || args.name || 'default'] = args.text;
                    return { ok: true, state: snapshot() };
                }
                case 'browser.select':
                    state.typed[args.selector] = args.value;
                    return { ok: true, state: snapshot() };
                case 'browser.scroll':
                    return { ok: true, state: snapshot() };
                case 'browser.wait':
                    return { ok: true, state: snapshot() };
                case 'browser.key':
                    state.keys.push(args.key);
                    return { ok: true, state: snapshot() };
                case 'browser.read': {
                    const text = state.readText || `Fake page at ${state.url}`;
                    return { ok: true, state: { ...snapshot(), text }, data: { text } };
                }
                case 'browser.tab.open': {
                    state.tabs.push({ url: args.url, title: `Fake ${args.url}` });
                    state.activeTab = state.tabs.length - 1;
                    state.url = args.url;
                    return { ok: true, state: snapshot() };
                }
                case 'browser.tab.close': {
                    const index = Number.isInteger(args.index) ? args.index : state.activeTab;
                    if (state.tabs.length <= 1 || index < 0 || index >= state.tabs.length) {
                        return { ok: false, code: 'COMPUTER_ACTION_FAILED', retryable: false, state: snapshot() };
                    }
                    state.tabs.splice(index, 1);
                    state.activeTab = Math.max(0, Math.min(state.activeTab, state.tabs.length - 1));
                    state.url = state.tabs[state.activeTab].url;
                    return { ok: true, state: snapshot() };
                }
                case 'browser.tab.switch': {
                    const index = Number.isInteger(args.index) ? args.index : 0;
                    if (index < 0 || index >= state.tabs.length) {
                        return { ok: false, code: 'COMPUTER_ACTION_FAILED', retryable: false, state: snapshot() };
                    }
                    state.activeTab = index;
                    state.url = state.tabs[index].url;
                    return { ok: true, state: snapshot() };
                }
                case 'browser.screenshot': {
                    state.screenshots += 1;
                    return {
                        ok: true,
                        state: snapshot(),
                        data: { artifact: { buffer: Buffer.from(PNG_1X1), filename: 'screenshot.png', contentType: 'image/png' } }
                    };
                }
                case 'browser.download': {
                    state.downloads += 1;
                    const body = Buffer.from(`fake download from ${state.url}\n`, 'utf8');
                    return {
                        ok: true,
                        state: snapshot(),
                        data: {
                            artifact: {
                                buffer: body,
                                filename: args.filename || 'download.txt',
                                contentType: 'text/plain'
                            }
                        }
                    };
                }
                case 'browser.upload': {
                    return { ok: true, state: snapshot() };
                }
                default:
                    return { ok: false, code: 'COMPUTER_ACTION_UNSUPPORTED', retryable: false, state: snapshot() };
            }
        },
        async close() { state.closed = true; },
        /** A fresh instance for one session; the registry keeps only a template. */
        fork() {
            return createFakeBrowserDriver({ name, failures, delayMs, startUrl });
        }
    };
}

module.exports = { createFakeBrowserDriver, PNG_1X1 };
