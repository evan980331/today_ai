const test = require('node:test');
const assert = require('node:assert');
const {
    ComputerDriverRegistry, createDefaultComputerDriverRegistry
} = require('../src/services/computer/driverRegistry');
const { createFakeBrowserDriver } = require('../src/services/computer/drivers/fakeBrowserDriver');
const { createFakeDesktopDriver } = require('../src/services/computer/drivers/fakeDesktopDriver');
const { PlaywrightBrowserDriver } = require('../src/services/computer/drivers/playwrightDriver');
const { WindowsDesktopDriver } = require('../src/services/computer/drivers/windowsDesktopDriver');

test.describe('P10.1 driver registry and adapters', () => {
    test('1. registry validates, lists and rejects duplicates', () => {
        const registry = createDefaultComputerDriverRegistry();
        const names = registry.list().map((d) => d.name);
        assert.ok(names.includes('fake_browser'));
        assert.ok(names.includes('fake_desktop'));
        assert.ok(names.includes('playwright_chromium'));
        assert.ok(names.includes('windows_desktop'));
        assert.throws(() => registry.register(createFakeBrowserDriver()), (err) => err.code === 'COMPUTER_DRIVER_DUPLICATE');
        assert.throws(() => registry.get('nope'), (err) => err.code === 'COMPUTER_DRIVER_NOT_FOUND' && err.status === 404);
        assert.throws(() => registry.register({ name: 'Bad Name', kind: 'browser', execute() {} }), (err) => err.code === 'COMPUTER_DRIVER_INVALID');
        assert.throws(() => registry.register({ name: 'no_exec', kind: 'browser' }), (err) => err.code === 'COMPUTER_DRIVER_INVALID');
    });

    test('2. health reports fake drivers ready and real drivers unavailable without opt-in', async () => {
        const registry = createDefaultComputerDriverRegistry();
        const health = await registry.health();
        const byName = Object.fromEntries(health.map((row) => [row.driver, row]));
        assert.strictEqual(byName.fake_browser.available, true);
        assert.strictEqual(byName.fake_desktop.available, true);
        assert.strictEqual(byName.windows_desktop.available, false);
        assert.ok(['real_input_disabled', 'unsupported_platform'].includes(byName.windows_desktop.reason));
        if (!PlaywrightBrowserDriver.isInstalled()) {
            assert.strictEqual(byName.playwright_chromium.available, false);
            assert.strictEqual(byName.playwright_chromium.reason, 'playwright_not_installed');
        }
        assert.strictEqual(registry.get('fake_browser').builtin, true);
    });

    test('3. playwright driver never launches without the package and reports the reason', async () => {
        const driver = new PlaywrightBrowserDriver();
        const probe = await driver.probe();
        if (PlaywrightBrowserDriver.isInstalled()) return;
        assert.strictEqual(probe.available, false);
        assert.strictEqual(probe.reason, 'playwright_not_installed');
        const out = await driver.execute({ type: 'browser.navigate', args: { url: 'https://example.test/' } });
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.code, 'DRIVER_NOT_AVAILABLE');
    });

    test('4. fake browser performs navigation, typing, tabs and a screenshot artifact', async () => {
        const driver = createFakeBrowserDriver({ startUrl: 'https://example.test/' });
        assert.deepStrictEqual(await driver.probe(), { available: true, version: '1.0.0', reason: null, driver: 'fake_browser' });
        const nav = await driver.execute({ type: 'browser.navigate', args: { url: 'https://example.test/login' } });
        assert.strictEqual(nav.ok, true);
        assert.strictEqual(nav.state.url, 'https://example.test/login');
        await driver.execute({ type: 'browser.type', args: { selector: '#user', text: 'alice' } });
        assert.strictEqual(driver.state.typed['#user'], 'alice');
        const opened = await driver.execute({ type: 'browser.tab.open', args: { url: 'https://example.test/second' } });
        assert.strictEqual(opened.state.tabs.length, 2);
        const shot = await driver.execute({ type: 'browser.screenshot', args: {} });
        assert.strictEqual(shot.ok, true);
        assert.ok(Buffer.isBuffer(shot.data.artifact.buffer));
        assert.ok(shot.data.artifact.buffer.length > 10);
        assert.strictEqual(shot.data.artifact.contentType, 'image/png');
    });

    test('5. fake desktop focuses windows and rejects an unknown window', async () => {
        const driver = createFakeDesktopDriver({ windows: ['Editor', 'Terminal'] });
        const ok = await driver.execute({ type: 'desktop.focus_window', args: { title: 'term' } });
        assert.strictEqual(ok.ok, true);
        assert.strictEqual(ok.state.focused, 'Terminal');
        const missing = await driver.execute({ type: 'desktop.focus_window', args: { title: 'Photoshop' } });
        assert.strictEqual(missing.ok, false);
        assert.strictEqual(missing.code, 'COMPUTER_WINDOW_NOT_FOUND');
        await driver.execute({ type: 'desktop.click', args: { x: 10, y: 20 } });
        assert.deepStrictEqual(driver.state.cursor, { x: 10, y: 20 });
    });

    test('6. injected driver faults are deterministic and bounded', async () => {
        const driver = createFakeBrowserDriver({ failures: { 'browser.scroll': { code: 'COMPUTER_TIMEOUT', retryable: true, times: 1 } } });
        const first = await driver.execute({ type: 'browser.scroll', args: {} });
        assert.strictEqual(first.ok, false);
        assert.strictEqual(first.code, 'COMPUTER_TIMEOUT');
        assert.strictEqual(first.retryable, true);
        const second = await driver.execute({ type: 'browser.scroll', args: {} });
        assert.strictEqual(second.ok, true);
    });

    test('7. windows desktop fails closed without explicit real-input consent', async () => {
        const driver = new WindowsDesktopDriver({ allowRealInput: false });
        assert.strictEqual(driver.canDriveRealInput(), false);
        const out = await driver.execute({ type: 'desktop.click', args: { x: 1, y: 1 } });
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.code, 'COMPUTER_REAL_INPUT_DISABLED');
        const shortToken = new WindowsDesktopDriver({ allowRealInput: true, consentToken: 'short' });
        assert.strictEqual(shortToken.canDriveRealInput(), false);
        assert.strictEqual((await shortToken.probe()).available, false);
    });

    test('8. a custom driver can be registered in place of the defaults', async () => {
        const custom = createFakeBrowserDriver({ name: 'custom_browser' });
        const registry = new ComputerDriverRegistry({ drivers: [custom] });
        assert.deepStrictEqual(registry.list().map((d) => d.name), ['custom_browser']);
        assert.strictEqual((await registry.probe('custom_browser')).available, true);
    });
});
