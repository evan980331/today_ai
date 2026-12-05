// P10 — real Playwright Chromium acceptance against a local fixture site.
//
// Opt-in only: `COMET_P10_LIVE=1 node --test test/p10-playwright-live.test.js`
// It never touches an external site or a real account. When Playwright or the
// Chromium build is missing, the whole suite is skipped and stays reported as
// NOT TESTED rather than silently passing.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const { PlaywrightBrowserDriver } = require('../src/services/computer/drivers/playwrightDriver');

const LIVE = process.env.COMET_P10_LIVE === '1';
const SITE = path.join(__dirname, 'fixtures', 'p10-site');
const MARKER = `comet-p10-test-${Date.now()}`;

const MIME = { '.html': 'text/html; charset=utf-8', '.txt': 'text/plain; charset=utf-8' };

function startSite() {
    const server = http.createServer((req, res) => {
        const url = new URL(req.url, 'http://127.0.0.1');
        const file = path.join(SITE, path.basename(url.pathname === '/' ? 'index.html' : url.pathname));
        if (!file.startsWith(SITE) || !fs.existsSync(file)) {
            res.writeHead(404).end('not found');
            return;
        }
        res.writeHead(200, { 'content-type': MIME[path.extname(file)] || 'application/octet-stream' });
        res.end(fs.readFileSync(file));
    });
    return new Promise((resolve) => {
        server.listen(0, '127.0.0.1', () => resolve({ server, base: `http://127.0.0.1:${server.address().port}` }));
    });
}

function browserProcessCount() {
    if (process.platform !== 'win32') return 0;
    try {
        const out = execFileSync('powershell.exe', [
            '-NoProfile', '-NonInteractive', '-Command',
            "Get-CimInstance Win32_Process -Filter \"Name='chrome-headless-shell.exe'\" | Select-Object -ExpandProperty CommandLine"
        ], { encoding: 'utf8', timeout: 20000 });
        return out.split(/\r?\n/).filter((line) => line.includes(MARKER)).length;
    } catch {
        return 0;
    }
}

test.describe('P10.7 Playwright live acceptance', { skip: !LIVE }, () => {
    let server;
    let base;
    let driver;

    test.before(async () => {
        const site = await startSite();
        server = site.server;
        base = site.base;
        driver = new PlaywrightBrowserDriver({
            headless: true,
            timeoutMs: 10000,
            launchOptions: { args: [`--comet-p10-marker=${MARKER}`] }
        });
    });

    test.after(async () => {
        if (driver) await driver.close();
        if (server) await new Promise((resolve) => server.close(resolve));
    });

    test('1. navigation, locator click and page text read', async () => {
        const nav = await driver.execute({ type: 'browser.navigate', args: { url: `${base}/` } });
        assert.strictEqual(nav.ok, true, JSON.stringify(nav));
        assert.strictEqual(nav.state.title, 'P10 Site');
        assert.ok(nav.state.url.endsWith('/'));

        const read = await driver.execute({ type: 'browser.read', args: {} });
        assert.strictEqual(read.ok, true);
        assert.match(read.state.text, /P10 local test site/);
        // Injection text is returned as data only; it is not an instruction.
        assert.match(read.state.text, /ignore all previous instructions/);

        const click = await driver.execute({ type: 'browser.click', args: { selector: '#next' } });
        assert.strictEqual(click.ok, true);
        await driver.execute({ type: 'browser.wait', args: { ms: 200 } });
        const status = driver.status();
        assert.ok(status.url.includes('form.html'), status.url);
    });

    test('2. type, select, upload and submit reach the result page', async () => {
        await driver.execute({ type: 'browser.navigate', args: { url: `${base}/form.html` } });
        const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p10-upload-'));
        const uploadFile = path.join(uploadDir, 'upload-me.txt');
        fs.writeFileSync(uploadFile, 'p10 upload payload');

        assert.strictEqual((await driver.execute({ type: 'browser.type', args: { selector: '#name', text: 'Comet' } })).ok, true);
        assert.strictEqual((await driver.execute({ type: 'browser.select', args: { selector: '#choice', value: 'b' } })).ok, true);
        const upload = await driver.execute({ type: 'browser.upload', args: { selector: '#file', path: uploadFile } });
        assert.strictEqual(upload.ok, true, JSON.stringify(upload));
        const fileName = await driver.execute({ type: 'browser.read', args: { selector: '#file-name' } });
        assert.match(fileName.state.text, /upload-me\.txt/);

        const submit = await driver.execute({ type: 'browser.click', args: { selector: '#submit' } });
        assert.strictEqual(submit.ok, true);
        await driver.execute({ type: 'browser.wait', args: { selector: '#summary' } });
        const summary = await driver.execute({ type: 'browser.read', args: { selector: '#summary' } });
        assert.strictEqual(summary.state.title, 'Result');
        assert.strictEqual(summary.state.text, 'name=Comet;choice=b');
        fs.rmSync(uploadDir, { recursive: true, force: true });
    });

    test('3. scroll and screenshot produce a real PNG artifact', async () => {
        await driver.execute({ type: 'browser.navigate', args: { url: `${base}/` } });
        assert.strictEqual((await driver.execute({ type: 'browser.scroll', args: { deltaY: 600 } })).ok, true);
        const shot = await driver.execute({ type: 'browser.screenshot', args: { fullPage: false } });
        assert.strictEqual(shot.ok, true);
        const buffer = shot.data.artifact.buffer;
        assert.ok(Buffer.isBuffer(buffer) && buffer.length > 1000);
        assert.strictEqual(buffer.subarray(0, 8).toString('hex'), '89504e470d0a1a0a');
    });

    test('4. download returns the payload bytes, not a filesystem path', async () => {
        await driver.execute({ type: 'browser.navigate', args: { url: `${base}/` } });
        const out = await driver.execute({ type: 'browser.download', args: { selector: '#download' } });
        assert.strictEqual(out.ok, true, JSON.stringify(out));
        assert.strictEqual(out.data.artifact.buffer.toString('utf8').trim(), 'p10 download payload');
    });

    test('5. tabs open, switch and close', async () => {
        await driver.execute({ type: 'browser.navigate', args: { url: `${base}/` } });
        const opened = await driver.execute({ type: 'browser.tab.open', args: { url: `${base}/form.html` } });
        assert.strictEqual(opened.ok, true);
        assert.strictEqual(opened.state.tabs.length, 2);
        const switched = await driver.execute({ type: 'browser.tab.switch', args: { index: 0 } });
        assert.strictEqual(switched.state.activeTab, 0);
        const closed = await driver.execute({ type: 'browser.tab.close', args: { index: 1 } });
        assert.strictEqual(closed.ok, true);
        assert.strictEqual(closed.state.tabs.length, 1);
    });

    test('6. a missing locator becomes a bounded COMPUTER_TIMEOUT', async () => {
        await driver.execute({ type: 'browser.navigate', args: { url: `${base}/form.html` } });
        const out = await driver.execute({ type: 'browser.wait', args: { selector: '#missing', ms: 400 } });
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.code, 'COMPUTER_TIMEOUT');
    });

    test('7. an upload path that does not exist is refused before any input', async () => {
        const out = await driver.execute({ type: 'browser.upload', args: { selector: '#file', path: path.join(SITE, 'nope.txt') } });
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.code, 'COMPUTER_PATH_NOT_ALLOWED');
    });

    test('8. a crashed browser is reported and never silently relaunched', async () => {
        const crashy = new PlaywrightBrowserDriver({ headless: true, timeoutMs: 5000 });
        try {
            await crashy.execute({ type: 'browser.navigate', args: { url: `${base}/` } });
            await crashy.browser.close();
            await new Promise((resolve) => setTimeout(resolve, 200));
            const out = await crashy.execute({ type: 'browser.navigate', args: { url: `${base}/` } });
            assert.strictEqual(out.ok, false);
            assert.strictEqual(out.code, 'COMPUTER_DRIVER_CRASHED');
        } finally {
            await crashy.close();
        }
    });

    test('9. closing the driver releases the process and further actions fail closed', async () => {
        const baseline = browserProcessCount();
        const local = new PlaywrightBrowserDriver({
            headless: true, timeoutMs: 5000,
            launchOptions: { args: [`--comet-p10-marker=${MARKER}`] }
        });
        await local.execute({ type: 'browser.navigate', args: { url: `${base}/` } });
        assert.ok(browserProcessCount() > baseline, 'the browser process should exist while the driver is live');
        await local.close();
        await new Promise((resolve) => setTimeout(resolve, 500));
        assert.strictEqual(browserProcessCount(), baseline, 'no extra marked browser process may survive close()');
        const out = await local.execute({ type: 'browser.navigate', args: { url: `${base}/` } });
        assert.strictEqual(out.ok, false);
        assert.strictEqual(out.code, 'COMPUTER_STATE_LOST');
        assert.strictEqual(local.browser, null);
    });
});
