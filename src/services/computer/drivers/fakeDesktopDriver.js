/**
 * Deterministic fake desktop driver.
 *
 * Mirrors the Windows adapter's action surface without touching a real window,
 * cursor or keyboard. All P10 tests use this driver.
 */
const PNG_1X1 = require('./fakeBrowserDriver').PNG_1X1;

function createFakeDesktopDriver({
    name = 'fake_desktop', failures = {}, delayMs = 0, windows = ['Fake Window']
} = {}) {
    const state = {
        windows: windows.slice(),
        focused: windows[0] || null,
        cursor: { x: 0, y: 0 },
        clicks: [],
        keys: [],
        typed: '',
        screenshots: 0,
        closed: false,
        failuresUsed: 0,
        values: {},
        invoked: [],
        elements: [
            { name: 'Name', automationId: 'nameBox', controlType: 'Edit', enabled: true },
            { name: 'Save', automationId: 'saveButton', controlType: 'Button', enabled: true }
        ]
    };

    function snapshot() {
        return {
            windows: state.windows.slice(),
            focused: state.focused,
            cursor: { ...state.cursor }
        };
    }

    function fail(action) {
        const injected = failures[action.type] || failures['*'];
        if (!injected) return null;
        if (typeof injected.times === 'number' && state.failuresUsed >= injected.times) return null;
        state.failuresUsed += 1;
        const code = injected.code || 'COMPUTER_ACTION_FAILED';
        return {
            ok: false,
            code,
            retryable: typeof injected.retryable === 'boolean' ? injected.retryable : code === 'COMPUTER_TIMEOUT',
            state: snapshot(),
            message: injected.message || 'injected desktop failure'
        };
    }

    return {
        name,
        kind: 'desktop',
        state,
        capabilities: {
            listWindows: true, focusWindow: true, screenshot: true, windowScreenshot: true,
            move: true, click: true, drag: true, type: true, key: true, scroll: true,
            uia: true, uiaTree: true, uiaFind: true, uiaInvoke: true, uiaSetValue: true
        },
        async probe() { return { available: true, version: '1.0.0', reason: null, driver: name }; },
        status() { return snapshot(); },
        async execute(action) {
            if (state.closed) {
                return { ok: false, code: 'COMPUTER_STATE_LOST', retryable: false, state: snapshot() };
            }
            if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
            const injected = fail(action);
            if (injected) return injected;
            const args = action.args || {};

            switch (action.type) {
                case 'desktop.list_windows':
                    return { ok: true, state: { ...snapshot(), sessionId: 'fake-session' } };
                case 'desktop.uia_tree':
                    return { ok: true, state: { ...snapshot(), nodes: state.elements.slice(), truncated: false } };
                case 'desktop.uia_find': {
                    const matches = state.elements.filter((el) => (
                        (!args.name || el.name.toLowerCase().includes(String(args.name).toLowerCase()))
                        && (!args.automationId || el.automationId === args.automationId)
                        && (!args.controlType || el.controlType === args.controlType)
                    ));
                    if (!matches.length) return { ok: false, code: 'COMPUTER_ELEMENT_NOT_FOUND', retryable: false, state: snapshot() };
                    return { ok: true, state: { ...snapshot(), matches, count: matches.length } };
                }
                case 'desktop.uia_invoke': {
                    const target = state.elements.find((el) => (
                        (args.automationId && el.automationId === args.automationId)
                        || (args.name && el.name.toLowerCase() === String(args.name).toLowerCase())
                    ));
                    if (!target) return { ok: false, code: 'COMPUTER_ELEMENT_NOT_FOUND', retryable: false, state: snapshot() };
                    state.invoked.push(target.automationId);
                    return { ok: true, state: { ...snapshot(), element: target, invoked: true } };
                }
                case 'desktop.uia_set_value': {
                    const target = state.elements.find((el) => (
                        (args.automationId && el.automationId === args.automationId)
                        || (args.name && el.name.toLowerCase() === String(args.name).toLowerCase())
                    ));
                    if (!target) return { ok: false, code: 'COMPUTER_ELEMENT_NOT_FOUND', retryable: false, state: snapshot() };
                    state.values[target.automationId] = args.value;
                    return { ok: true, state: { ...snapshot(), element: target, value: args.value } };
                }
                case 'desktop.focus_window': {
                    const match = state.windows.find((w) => w.toLowerCase().includes(String(args.title).toLowerCase()));
                    if (!match) return { ok: false, code: 'COMPUTER_WINDOW_NOT_FOUND', retryable: false, state: snapshot() };
                    state.focused = match;
                    return { ok: true, state: snapshot() };
                }
                case 'desktop.screenshot': {
                    state.screenshots += 1;
                    if (args.title && !state.windows.some((w) => w.toLowerCase().includes(String(args.title).toLowerCase()))) {
                        return { ok: false, code: 'COMPUTER_WINDOW_NOT_FOUND', retryable: false, state: snapshot() };
                    }
                    return {
                        ok: true,
                        state: snapshot(),
                        data: { artifact: { buffer: Buffer.from(PNG_1X1), filename: 'desktop.png', contentType: 'image/png' } }
                    };
                }
                case 'desktop.move':
                    state.cursor = { x: args.x, y: args.y };
                    return { ok: true, state: snapshot() };
                case 'desktop.click':
                    state.clicks.push({ x: args.x, y: args.y, button: args.button || 'left' });
                    state.cursor = { x: args.x, y: args.y };
                    return { ok: true, state: snapshot() };
                case 'desktop.drag':
                    state.cursor = { x: args.toX, y: args.toY };
                    return { ok: true, state: snapshot() };
                case 'desktop.type':
                    state.typed += args.text;
                    return { ok: true, state: snapshot() };
                case 'desktop.key':
                    state.keys.push(args.key);
                    return { ok: true, state: snapshot() };
                case 'desktop.scroll':
                    return { ok: true, state: snapshot() };
                default:
                    return { ok: false, code: 'COMPUTER_ACTION_UNSUPPORTED', retryable: false, state: snapshot() };
            }
        },
        async close() { state.closed = true; },
        fork() {
            return createFakeDesktopDriver({ name, failures, delayMs, windows });
        }
    };
}

module.exports = { createFakeDesktopDriver };
