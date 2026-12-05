/**
 * Windows desktop driver adapter.
 *
 * Real screen and input automation is **off by default**. It requires BOTH:
 *   allowRealInput: true
 *   consentToken: a non-trivial operator-supplied token
 * Anything else returns a fail-closed result and never spawns a process.
 *
 * Capability split:
 *   read  : list_windows, screenshot, uia_tree, uia_find
 *   write : focus_window, move, click, drag, type, key, scroll, uia_invoke, uia_set_value
 *
 * Real input additionally requires an explicit `windowTitle`; the PowerShell
 * script refuses to send input when the foreground window does not match it.
 * That keeps coordinate-only automation from typing into an unrelated window.
 *
 * The PowerShell script (`scripts/computer-use-win.ps1`) receives one JSON
 * command on stdin and prints one JSON result. Tests never invoke it; they use
 * the fake desktop driver or a stub execFile. See docs/p10-computer-use.md for
 * the manual acceptance checklist.
 */
const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');

const DEFAULT_SCRIPT = path.join(process.cwd(), 'scripts', 'computer-use-win.ps1');
const MIN_TOKEN_LENGTH = 8;
const MAX_OUTPUT_BYTES = 12 * 1024 * 1024;

/** Actions that physically move the cursor or send keystrokes. */
const REAL_INPUT_ACTIONS = new Set([
    'desktop.move', 'desktop.click', 'desktop.drag', 'desktop.type',
    'desktop.key', 'desktop.scroll'
]);
/** Actions that change UI state through UI Automation. */
const UIA_WRITE_ACTIONS = new Set(['desktop.uia_invoke', 'desktop.uia_set_value']);

class WindowsDesktopDriver {
    constructor({
        name = 'windows_desktop', allowRealInput = false, consentToken = null,
        scriptPath = DEFAULT_SCRIPT, timeoutMs = 15000, execFileFn = execFile, env = null
    } = {}) {
        this.name = name;
        this.kind = 'desktop';
        this.allowRealInput = allowRealInput === true;
        this.consentToken = typeof consentToken === 'string' ? consentToken : null;
        this.scriptPath = scriptPath;
        this.timeoutMs = timeoutMs;
        this.execFileFn = execFileFn;
        this.env = env;
        this.capabilities = {
            listWindows: true, focusWindow: true, screenshot: true, windowScreenshot: true,
            move: true, click: true, drag: true, type: true, key: true, scroll: true,
            uia: true, uiaTree: true, uiaFind: true, uiaInvoke: true, uiaSetValue: true
        };
    }

    /** Fail-closed consent gate: no opt-in, no process. */
    canDriveRealInput() {
        return process.platform === 'win32'
            && this.allowRealInput
            && typeof this.consentToken === 'string'
            && this.consentToken.length >= MIN_TOKEN_LENGTH;
    }

    async probe() {
        if (process.platform !== 'win32') {
            return { available: false, version: null, reason: 'unsupported_platform', driver: this.name };
        }
        if (!this.canDriveRealInput()) {
            return { available: false, version: null, reason: 'real_input_disabled', driver: this.name };
        }
        if (!fs.existsSync(this.scriptPath)) {
            return { available: false, version: null, reason: 'script_missing', driver: this.name };
        }
        return { available: true, version: '1.1.0', reason: null, driver: this.name };
    }

    /** A fresh adapter per session; the script itself is stateless. */
    fork() {
        return new WindowsDesktopDriver({
            name: this.name, allowRealInput: this.allowRealInput, consentToken: this.consentToken,
            scriptPath: this.scriptPath, timeoutMs: this.timeoutMs, execFileFn: this.execFileFn, env: this.env
        });
    }

    _run(command) {
        return new Promise((resolve) => {
            let settled = false;
            const done = (value) => { if (!settled) { settled = true; resolve(value); } };
            let child;
            try {
                child = this.execFileFn(
                    'powershell.exe',
                    ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', this.scriptPath],
                    {
                        timeout: this.timeoutMs,
                        windowsHide: true,
                        maxBuffer: MAX_OUTPUT_BYTES,
                        encoding: 'utf8',
                        env: this.env || process.env
                    },
                    (err, stdout) => {
                        if (err) {
                            const timedOut = err.killed || err.code === 'ETIMEDOUT';
                            done({
                                ok: false,
                                code: timedOut ? 'COMPUTER_TIMEOUT' : 'COMPUTER_DRIVER_FAILED',
                                retryable: timedOut, state: null,
                                message: String((err && err.message) || 'powershell failed').slice(0, 500)
                            });
                            return;
                        }
                        const text = String(stdout || '').trim();
                        if (!text) {
                            done({ ok: false, code: 'COMPUTER_DRIVER_FAILED', retryable: true, state: null, message: 'empty driver output' });
                            return;
                        }
                        try {
                            done(JSON.parse(text));
                        } catch {
                            done({ ok: false, code: 'COMPUTER_DRIVER_FAILED', retryable: false, state: null, message: 'invalid driver output' });
                        }
                    }
                );
            } catch (err) {
                done({ ok: false, code: 'COMPUTER_DRIVER_FAILED', retryable: false, state: null, message: String(err.message || 'spawn failed').slice(0, 500) });
                return;
            }
            if (child && child.stdin) {
                child.stdin.on('error', () => { /* the child may exit before reading */ });
                child.stdin.end(JSON.stringify({ consent: this.consentToken, ...command }));
            }
        });
    }

    _normalizeResult(result) {
        if (!result || typeof result !== 'object') {
            return { ok: false, code: 'COMPUTER_DRIVER_FAILED', retryable: false, state: null, message: 'invalid driver result' };
        }
        // A screenshot arrives as base64 and must become a bounded artifact
        // buffer; the raw base64 never enters a session event.
        if (result.ok && result.data && typeof result.data.base64 === 'string') {
            const buffer = Buffer.from(result.data.base64, 'base64');
            if (!buffer.length || buffer.length > 8 * 1024 * 1024) {
                return { ok: false, code: 'COMPUTER_ARTIFACT_TOO_LARGE', retryable: false, state: result.state || null };
            }
            return {
                ok: true,
                state: result.state || null,
                data: { artifact: { buffer, filename: 'desktop.png', contentType: 'image/png' } }
            };
        }
        return result;
    }

    async execute(action) {
        if (!this.canDriveRealInput()) {
            return {
                ok: false, code: 'COMPUTER_REAL_INPUT_DISABLED', retryable: false, state: null,
                message: 'Windows desktop automation requires allowRealInput and a consentToken'
            };
        }
        const args = (action && action.args) || {};
        if (REAL_INPUT_ACTIONS.has(action.type) && (typeof args.windowTitle !== 'string' || !args.windowTitle.trim())) {
            return {
                ok: false, code: 'COMPUTER_FOCUS_REQUIRED', retryable: false, state: null,
                message: `${action.type} requires windowTitle so input cannot land in an unexpected window`
            };
        }
        if (UIA_WRITE_ACTIONS.has(action.type) && (typeof args.windowTitle !== 'string' || !args.windowTitle.trim())) {
            return {
                ok: false, code: 'COMPUTER_FOCUS_REQUIRED', retryable: false, state: null,
                message: `${action.type} requires windowTitle`
            };
        }
        const result = await this._run({ action: action.type, args });
        return this._normalizeResult(result);
    }

    async close() { /* one command per process: nothing persistent to release */ }
}

module.exports = {
    WindowsDesktopDriver,
    DEFAULT_SCRIPT,
    MIN_TOKEN_LENGTH,
    REAL_INPUT_ACTIONS,
    UIA_WRITE_ACTIONS
};
