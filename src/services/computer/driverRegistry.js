/**
 * P10 Computer Driver Registry.
 *
 * Drivers are pluggable adapters behind one interface:
 *   { name, kind: 'browser'|'desktop', capabilities, probe(), execute(action), close() }
 *
 * The registry only owns registration and health; it never executes an action on
 * its own and never decides permissions. Built-in fake drivers are reserved and
 * cannot be replaced by a later registration.
 */
const { createFakeBrowserDriver } = require('./drivers/fakeBrowserDriver');
const { createFakeDesktopDriver } = require('./drivers/fakeDesktopDriver');
const { PlaywrightBrowserDriver } = require('./drivers/playwrightDriver');
const { WindowsDesktopDriver } = require('./drivers/windowsDesktopDriver');

const KINDS = ['browser', 'desktop'];
const NAME_RE = /^[a-z][a-z0-9_]{1,63}$/;

function driverError(code, message, status = 400) {
    return Object.assign(new Error(message), { status, code });
}

class ComputerDriverRegistry {
    constructor({ drivers = [] } = {}) {
        this.drivers = new Map();
        for (const driver of drivers) this.register(driver);
    }

    register(driver) {
        if (!driver || typeof driver.name !== 'string' || !NAME_RE.test(driver.name)) {
            throw driverError('COMPUTER_DRIVER_INVALID', 'driver requires a valid name');
        }
        if (!KINDS.includes(driver.kind)) {
            throw driverError('COMPUTER_DRIVER_INVALID', `${driver.name} requires kind browser or desktop`);
        }
        if (typeof driver.execute !== 'function') {
            throw driverError('COMPUTER_DRIVER_INVALID', `${driver.name} requires execute()`);
        }
        if (this.drivers.has(driver.name)) {
            throw driverError('COMPUTER_DRIVER_DUPLICATE', `driver ${driver.name} is already registered`, 409);
        }
        this.drivers.set(driver.name, driver);
        return driver;
    }

    get(name) {
        const driver = this.drivers.get(name);
        if (!driver) throw driverError('COMPUTER_DRIVER_NOT_FOUND', `driver ${name} is not registered`, 404);
        return driver;
    }

    has(name) { return this.drivers.has(name); }

    /**
     * A session should never share a live browser/window handle with another
     * session. A driver that knows how to fork returns a fresh instance; a plain
     * adapter is used as-is.
     */
    instanceFor(name, options = {}) {
        const driver = this.get(name);
        if (typeof driver.fork === 'function') return driver.fork(options);
        return driver;
    }

    list() {
        return Array.from(this.drivers.values()).map((driver) => ({
            name: driver.name,
            kind: driver.kind,
            capabilities: driver.capabilities || {},
            builtin: driver.builtin === true
        }));
    }

    async probe(name) {
        const driver = this.get(name);
        if (typeof driver.probe !== 'function') {
            return { driver: name, available: true, reason: null, version: null };
        }
        try {
            const out = await driver.probe();
            return { driver: name, kind: driver.kind, ...out };
        } catch (err) {
            return { driver: name, kind: driver.kind, available: false, reason: (err && err.code) || 'probe_failed', version: null };
        }
    }

    async health() {
        const out = [];
        for (const driver of this.drivers.values()) {
            out.push(await this.probe(driver.name));
        }
        return out;
    }
}

/**
 * Default registry: fake drivers are always present (tests/dry runs). Real
 * adapters are registered but report unavailable until their opt-in is met, so
 * listing never implies a capability the host does not have.
 */
function createDefaultComputerDriverRegistry({
    browser = null, desktop = null, includePlaywright = true, includeWindows = true,
    playwrightOptions = {}, windowsOptions = {}
} = {}) {
    const fakeBrowser = createFakeBrowserDriver();
    fakeBrowser.builtin = true;
    const fakeDesktop = createFakeDesktopDriver();
    fakeDesktop.builtin = true;
    const drivers = [browser || fakeBrowser, desktop || fakeDesktop];
    if (includePlaywright && !browser) {
        const pw = new PlaywrightBrowserDriver(playwrightOptions);
        pw.builtin = true;
        drivers.push(pw);
    }
    if (includeWindows && !desktop) {
        const win = new WindowsDesktopDriver(windowsOptions);
        win.builtin = true;
        drivers.push(win);
    }
    return new ComputerDriverRegistry({ drivers });
}

module.exports = {
    ComputerDriverRegistry,
    createDefaultComputerDriverRegistry,
    KINDS,
    driverError
};
