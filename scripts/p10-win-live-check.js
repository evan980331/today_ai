#!/usr/bin/env node
/**
 * P10 Windows desktop live check (manual, opt-in).
 *
 * Launches the safe local test window, then exercises the real adapter through
 * UI Automation: window enumeration, focus, find, set value, invoke, read-back
 * and a window screenshot. It only ever targets `Comet P10 Test Window` and
 * closes it afterwards.
 *
 *   node scripts/p10-win-live-check.js
 *
 * This is intentionally NOT part of `npm test`: it moves the real cursor/focus
 * on the operator's desktop and needs an interactive Windows session.
 */
const path = require('path');
const { spawn } = require('child_process');
const { WindowsDesktopDriver } = require('../src/services/computer/drivers/windowsDesktopDriver');

const TITLE = 'Comet P10 Test Window';
const SCRIPT = path.join(__dirname, 'computer-use-win.ps1');
const WINDOW_SCRIPT = path.join(__dirname, 'p10-test-window.ps1');

function sleep(ms) { return new Promise((resolve) => setTimeout(resolve, ms)); }

async function main() {
    if (process.platform !== 'win32') {
        console.log(JSON.stringify({ skipped: true, reason: 'unsupported_platform' }));
        return;
    }
    // windowsHide would also suppress the WinForms test window itself, so the
    // test window is launched visibly on purpose (it is the target under test).
    // Close any stale test window from an earlier run so "first match by title"
    // always refers to this run's window.
    try {
        execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
            "Get-Process powershell -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowTitle -like 'Comet P10 Test Window*' } | Stop-Process -Force"
        ], { timeout: 15000 });
    } catch { /* nothing to clean */ }
    const win = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-File', WINDOW_SCRIPT, '-Seconds', '120'], {
        windowsHide: false, stdio: ['ignore', 'pipe', 'pipe']
    });
    let ready = false;
    win.stdout.on('data', (chunk) => { if (String(chunk).includes('READY')) ready = true; });
    const deadline = Date.now() + 15000;
    while (!ready && Date.now() < deadline) await sleep(200);
    if (!ready) {
        win.kill();
        throw new Error('test window did not become ready');
    }
    const driver = new WindowsDesktopDriver({
        allowRealInput: true, consentToken: 'local-test-consent', scriptPath: SCRIPT, timeoutMs: 20000
    });
    const results = {};
    try {
        results.probe = await driver.probe();
        // The window becomes enumerable a moment after READY; poll briefly
        // instead of assuming a fixed startup time.
        const until = Date.now() + 12000;
        do {
            results.windows = await driver.execute({ type: 'desktop.list_windows', args: {} });
            const found = results.windows.ok === true
                && (results.windows.state.windows || []).some((w) => String(w.title).includes(TITLE));
            if (found) break;
            await sleep(500);
        } while (Date.now() < until);
        results.focus = await driver.execute({ type: 'desktop.focus_window', args: { title: TITLE } });
        results.find = await driver.execute({ type: 'desktop.uia_find', args: { title: TITLE, className: 'EDIT' } });
        results.setValue = await driver.execute({
            type: 'desktop.uia_set_value',
            args: { title: TITLE, className: 'EDIT', value: 'comet-uia', windowTitle: TITLE }
        });
        // Real mouse/keyboard path: click the edit box located via UIA bounds,
        // type with SendKeys, then invoke Save and read the label back.
        const box = results.find.state.matches[0];
        results.realClick = await driver.execute({
            type: 'desktop.click',
            args: {
                x: Math.round(box.bounds.x + box.bounds.width / 2),
                y: Math.round(box.bounds.y + box.bounds.height / 2),
                windowTitle: TITLE
            }
        });
        results.realKey = await driver.execute({
            type: 'desktop.key', args: { key: '^a', windowTitle: TITLE }
        });
        results.realType = await driver.execute({
            type: 'desktop.type', args: { text: 'comet-uia', windowTitle: TITLE }
        });
        results.invoke = await driver.execute({
            type: 'desktop.uia_invoke',
            args: { title: TITLE, name: 'Save', className: 'BUTTON', windowTitle: TITLE }
        });
        results.tree = await driver.execute({ type: 'desktop.uia_tree', args: { title: TITLE, depth: 3 } });
        results.readBack = await driver.execute({
            type: 'desktop.uia_find', args: { title: TITLE, name: 'saved' }
        });
        results.screenshot = await driver.execute({ type: 'desktop.screenshot', args: { title: TITLE } });
        results.missingFocus = await driver.execute({
            type: 'desktop.type', args: { text: 'should-not-be-typed' }
        });
    } finally {
        await driver.close();
        try { win.kill(); } catch { /* already gone */ }
    }

    const summary = {
        probe: !!(results.probe && results.probe.available === true),
        windowFound: results.windows.ok === true
            && (results.windows.state.windows || []).some((w) => String(w.title).includes(TITLE)),
        focused: results.focus.ok === true && String(results.focus.state.focused).includes(TITLE),
        foundBox: results.find.ok === true && results.find.state.count > 0
            && String(results.find.state.matches[0].className).includes('EDIT'),
        setValue: results.setValue.ok === true && results.setValue.state.value === 'comet-uia',
        invoked: results.invoke.ok === true,
        realClick: results.realClick.ok === true && results.realClick.state.focused === TITLE,
        realKey: results.realKey.ok === true,
        realType: results.realType.ok === true && results.realType.state.typed === 9,
        readBack: results.readBack.ok === true
            && (results.readBack.state.matches || []).some((m) => m.name === 'saved:comet-uia')
            && results.readBack.state.matches.some((m) => m.className.includes('STATIC')),
        screenshot: results.screenshot.ok === true && results.screenshot.data
            && Buffer.isBuffer(results.screenshot.data.artifact.buffer),
        focusGuard: results.missingFocus.ok === false && results.missingFocus.code === 'COMPUTER_FOCUS_REQUIRED'
    };
    console.log(JSON.stringify({ summary, raw: {
        focus: results.focus, find: results.find, setValue: results.setValue,
        invoke: results.invoke, readBack: results.readBack, tree: results.tree, missingFocus: results.missingFocus
    } }, null, 2));
    const failed = Object.entries(summary).filter(([, ok]) => ok !== true);
    if (failed.length) {
        console.error(`FAILED: ${failed.map(([key]) => key).join(', ')}`);
        process.exitCode = 1;
    }
}

main().catch((err) => {
    console.error(err && err.stack ? err.stack : err);
    process.exitCode = 1;
});
