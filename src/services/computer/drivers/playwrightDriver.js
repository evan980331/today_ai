/**
 * Optional Playwright browser driver.
 *
 * Playwright is NOT a required dependency of this project. `require('playwright')`
 * happens lazily on probe/init only; when it is absent, health reports
 * `playwright_not_installed` and no browser is downloaded or launched.
 *
 * Manual opt-in:
 *   npm i -D playwright
 *   npx playwright install chromium
 *
 * Isolation: every session gets its own driver instance (`fork()`), its own
 * browser process, its own context and (optionally) its own downloads directory.
 * Nothing is shared between two sessions.
 *
 * Failure semantics: a crashed browser is NOT silently relaunched. The driver
 * reports COMPUTER_DRIVER_CRASHED and the session fails, so a half-finished plan
 * can never continue on a fresh, empty page.
 */
const fs = require('fs');

function driverResult(code, message, { retryable = false, state = null } = {}) {
    return { ok: false, code, retryable, state, message };
}

function requirePlaywright() {
    try {
        // eslint-disable-next-line global-require, import/no-unresolved
        return require('playwright');
    } catch (err) {
        const error = new Error('playwright is not installed');
        error.code = 'PLAYWRIGHT_NOT_INSTALLED';
        throw error;
    }
}

class PlaywrightBrowserDriver {
    constructor({
        name = 'playwright_chromium', headless = true, launchOptions = {},
        contextOptions = {}, timeoutMs = 15000, downloadsPath = null
    } = {}) {
        this.name = name;
        this.kind = 'browser';
        this.headless = headless;
        this.launchOptions = launchOptions;
        this.contextOptions = contextOptions;
        this.timeoutMs = timeoutMs;
        this.downloadsPath = downloadsPath;
        this.capabilities = {
            navigate: true, click: true, type: true, select: true, scroll: true,
            screenshot: true, tabs: true, download: true, upload: true, a11ySnapshot: true
        };
        this.browser = null;
        this.context = null;
        this.page = null;
        this.closed = false;
        this.crashed = false;
    }

    static isInstalled() {
        try { requirePlaywright(); return true; } catch { return false; }
    }

    async probe() {
        if (!PlaywrightBrowserDriver.isInstalled()) {
            return { available: false, version: null, reason: 'playwright_not_installed', driver: this.name };
        }
        try {
            const pw = requirePlaywright();
            return { available: true, version: (pw && pw.version) || null, reason: null, driver: this.name };
        } catch (err) {
            return { available: false, version: null, reason: 'playwright_unavailable', driver: this.name };
        }
    }

    /** A fresh browser process + context for one session. */
    fork(options = {}) {
        return new PlaywrightBrowserDriver({
            name: this.name, headless: this.headless, launchOptions: this.launchOptions,
            contextOptions: this.contextOptions, timeoutMs: this.timeoutMs,
            downloadsPath: options.downloadsPath || this.downloadsPath
        });
    }

    async init() {
        if (this.browser) return;
        if (this.closed) throw Object.assign(new Error('driver is closed'), { code: 'PLAYWRIGHT_CLOSED' });
        const pw = requirePlaywright();
        this.browser = await pw.chromium.launch({ headless: this.headless, ...this.launchOptions });
        this.browser.on('disconnected', () => {
            this.crashed = true;
            this.page = null;
            this.context = null;
            this.browser = null;
        });
        const contextOptions = { acceptDownloads: true, ...this.contextOptions };
        if (this.downloadsPath) contextOptions.downloadsPath = this.downloadsPath;
        this.context = await this.browser.newContext(contextOptions);
        this.page = await this.context.newPage();
        this.page.setDefaultTimeout(this.timeoutMs);
    }

    _pages() { return this.context ? this.context.pages() : []; }

    status() {
        return {
            url: this.page ? this.page.url() : null,
            title: this.lastTitle || null,
            tabs: this._pages().map((page) => page.url()),
            activeTab: this.page ? this._pages().indexOf(this.page) : 0
        };
    }

    async execute(action) {
        if (this.closed) {
            return driverResult('COMPUTER_STATE_LOST', 'driver is closed', { retryable: false, state: null });
        }
        if (this.crashed) {
            return driverResult('COMPUTER_DRIVER_CRASHED', 'browser process is gone', { retryable: false, state: null });
        }
        try {
            await this.init();
        } catch (err) {
            if (err && err.code === 'PLAYWRIGHT_CLOSED') {
                return driverResult('COMPUTER_STATE_LOST', err.message, { retryable: false });
            }
            return driverResult(
                err && err.code === 'PLAYWRIGHT_NOT_INSTALLED' ? 'DRIVER_NOT_AVAILABLE' : 'COMPUTER_DRIVER_UNAVAILABLE',
                (err && err.message) || 'browser unavailable',
                { retryable: false }
            );
        }
        const args = action.args || {};
        const locator = () => {
            if (args.selector) return this.page.locator(args.selector);
            if (args.role) return this.page.getByRole(args.role, args.name ? { name: args.name } : undefined);
            if (args.text) return this.page.getByText(args.text);
            throw Object.assign(new Error('action requires a selector, role or text'), { code: 'COMPUTER_LOCATOR_MISSING' });
        };
        try {
            switch (action.type) {
                case 'browser.navigate': {
                    const response = await this.page.goto(args.url, { waitUntil: 'domcontentloaded' });
                    const title = await this.page.title();
                    this.lastTitle = title;
                    return {
                        ok: true,
                        state: { ...this.status(), title, httpStatus: response ? response.status() : null }
                    };
                }
                case 'browser.click': {
                    const target = locator();
                    const nth = Number.isInteger(args.index) ? target.nth(args.index) : target;
                    await nth.click({ button: args.button || 'left' });
                    return { ok: true, state: this.status() };
                }
                case 'browser.type':
                    await locator().fill(String(args.text));
                    if (args.submit) await this.page.keyboard.press('Enter');
                    return { ok: true, state: this.status() };
                case 'browser.select':
                    await this.page.locator(args.selector).selectOption(String(args.value));
                    return { ok: true, state: this.status() };
                case 'browser.scroll': {
                    if (args.selector) {
                        await this.page.locator(args.selector).scrollIntoViewIfNeeded({ timeout: this.timeoutMs });
                    } else if (typeof args.x === 'number' && typeof args.y === 'number') {
                        await this.page.mouse.move(args.x, args.y);
                        await this.page.mouse.wheel(args.deltaX || 0, args.deltaY || 0);
                    } else {
                        await this.page.mouse.wheel(args.deltaX || 0, args.deltaY || 0);
                    }
                    return { ok: true, state: this.status() };
                }
                case 'browser.wait':
                    if (args.selector) await this.page.locator(args.selector).waitFor({ timeout: args.ms || this.timeoutMs });
                    else await this.page.waitForTimeout(Math.min(args.ms || 1000, 30000));
                    return { ok: true, state: this.status() };
                case 'browser.key':
                    await this.page.keyboard.press(String(args.key));
                    return { ok: true, state: this.status() };
                case 'browser.read': {
                    const limit = Math.min(Number.isInteger(args.maxChars) ? args.maxChars : 4000, 8000);
                    const title = await this.page.title();
                    this.lastTitle = title;
                    const text = args.selector
                        ? await this.page.locator(args.selector).innerText({ timeout: this.timeoutMs })
                        : await this.page.locator('body').innerText({ timeout: this.timeoutMs });
                    return {
                        ok: true,
                        state: { ...this.status(), title, text: String(text || '').slice(0, limit) },
                        data: { text: String(text || '').slice(0, limit) }
                    };
                }
                case 'browser.screenshot': {
                    const buffer = await this.page.screenshot({ fullPage: args.fullPage === true });
                    return {
                        ok: true, state: this.status(),
                        data: { artifact: { buffer, filename: 'screenshot.png', contentType: 'image/png' } }
                    };
                }
                case 'browser.download': {
                    if (args.url) {
                        // Direct URL download through the browser context (no page
                        // navigation). The body never touches the filesystem here; the
                        // artifact store owns the only write.
                        const response = await this.context.request.get(args.url, { timeout: this.timeoutMs });
                        if (!response.ok()) {
                            return driverResult('COMPUTER_ACTION_FAILED', `download failed with ${response.status()}`, { state: this.status() });
                        }
                        const buffer = Buffer.from(await response.body());
                        return {
                            ok: true, state: this.status(),
                            data: { artifact: { buffer, filename: args.filename || 'download.bin' } }
                        };
                    }
                    const [download] = await Promise.all([
                        this.page.waitForEvent('download', { timeout: this.timeoutMs }),
                        locator().click()
                    ]);
                    const suggested = download.suggestedFilename();
                    const filePath = await download.path();
                    const buffer = fs.readFileSync(filePath);
                    return {
                        ok: true, state: this.status(),
                        data: { artifact: { buffer, filename: args.filename || suggested || 'download.bin' } }
                    };
                }
                case 'browser.upload': {
                    if (typeof args.path !== 'string' || !args.path) {
                        return driverResult('COMPUTER_ACTION_FIELD_REQUIRED', 'upload requires a path', { state: this.status() });
                    }
                    let stat;
                    try { stat = fs.statSync(args.path); } catch {
                        return driverResult('COMPUTER_PATH_NOT_ALLOWED', 'upload file does not exist', { state: this.status() });
                    }
                    if (!stat.isFile()) {
                        return driverResult('COMPUTER_PATH_NOT_ALLOWED', 'upload path is not a file', { state: this.status() });
                    }
                    await this.page.locator(args.selector).setInputFiles(args.path);
                    return { ok: true, state: this.status() };
                }
                case 'browser.tab.open': {
                    this.page = await this.context.newPage();
                    await this.page.goto(args.url, { waitUntil: 'domcontentloaded' });
                    return { ok: true, state: this.status() };
                }
                case 'browser.tab.close': {
                    const pages = this._pages();
                    const index = Number.isInteger(args.index) ? args.index : pages.indexOf(this.page);
                    if (!pages[index]) {
                        return driverResult('COMPUTER_ACTION_FAILED', 'tab index out of range', { state: this.status() });
                    }
                    if (pages.length <= 1) {
                        return driverResult('COMPUTER_ACTION_FAILED', 'cannot close the last tab', { state: this.status() });
                    }
                    await pages[index].close();
                    this.page = this._pages()[0] || null;
                    return { ok: true, state: this.status() };
                }
                case 'browser.tab.switch': {
                    const pages = this._pages();
                    const index = Number.isInteger(args.index) ? args.index : 0;
                    if (!pages[index]) return driverResult('COMPUTER_ACTION_FAILED', 'tab index out of range', { state: this.status() });
                    this.page = pages[index];
                    await this.page.bringToFront();
                    return { ok: true, state: this.status() };
                }
                default:
                    return driverResult('COMPUTER_ACTION_UNSUPPORTED', `${action.type} is not supported by Playwright`, { state: this.status() });
            }
        } catch (err) {
            if (this.crashed) {
                return driverResult('COMPUTER_DRIVER_CRASHED', 'browser process is gone', { retryable: false });
            }
            const code = err && err.name === 'TimeoutError' ? 'COMPUTER_TIMEOUT' : 'COMPUTER_ACTION_FAILED';
            return driverResult(code, (err && err.message) || 'playwright action failed', {
                retryable: code === 'COMPUTER_TIMEOUT', state: this.status()
            });
        }
    }

    async close() {
        this.closed = true;
        const context = this.context;
        const browser = this.browser;
        this.page = null;
        this.context = null;
        this.browser = null;
        this.crashed = false;
        try { if (context) await context.close(); } catch { /* already closed */ }
        try { if (browser) await browser.close(); } catch { /* already closed */ }
    }
}

module.exports = { PlaywrightBrowserDriver, requirePlaywright };
