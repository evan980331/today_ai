/**
 * ACP (Agent Client Protocol) stdio client.
 *
 * JSON-RPC 2.0, one message per line, shell:false. The client only accepts an
 * executable from an explicit allow-list and a minimal environment. It never
 * parses a command string, so a manifest cannot inject shell syntax.
 */
const { spawn } = require('child_process');
const { safeEnvironment } = require('../mcp/transports/stdioTransport');
const { redactSecrets } = require('../mcp/secretStore');

const MAX_LINE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_STDERR_BYTES = 8192;

const DEFAULT_ALLOWED = [
    'node', 'node.exe', 'npx', 'npx.cmd', 'uvx', 'uvx.exe', 'python', 'python.exe', 'python3',
    'claude', 'claude.exe', 'codex', 'codex.exe', 'gemini', 'gemini.exe',
    'cursor-agent', 'cursor-agent.exe', 'opencode', 'opencode.exe'
];

function executableName(command) {
    const text = String(command || '').replace(/\\/g, '/');
    return text.slice(text.lastIndexOf('/') + 1).toLowerCase();
}

function assertAllowedCommand(command, allowed = DEFAULT_ALLOWED) {
    const name = executableName(command);
    if (!name) throw Object.assign(new Error('ACP command is required'), { code: 'ACP_COMMAND_INVALID', status: 400 });
    const list = (allowed || []).map((x) => String(x).toLowerCase());
    if (!list.includes(name)) {
        throw Object.assign(new Error(`ACP executable is not allowed: ${name}`), { code: 'ACP_COMMAND_NOT_ALLOWED', status: 403 });
    }
    return name;
}

function acpError(code, message, status = 502) {
    return Object.assign(new Error(message), { code, status });
}

class AcpClient {
    constructor({
        command, args = [], cwd = null, env = {}, envKeys = [], timeoutMs = DEFAULT_TIMEOUT_MS,
        allowedCommands = null, spawnImpl = null, baseEnv = process.env, secrets = [], killTree = null
    } = {}) {
        assertAllowedCommand(command, allowedCommands || DEFAULT_ALLOWED);
        this.command = command;
        this.args = Array.isArray(args) ? args.slice() : [];
        this.cwd = cwd || undefined;
        const selected = {};
        for (const key of envKeys || []) {
            if (typeof key === 'string' && typeof (env || {})[key] === 'string') selected[key] = env[key];
        }
        this.env = safeEnvironment(selected, baseEnv);
        this.timeoutMs = timeoutMs;
        this.spawnImpl = spawnImpl || spawn;
        this.secrets = Array.isArray(secrets) ? secrets.slice() : [];
        this.killTree = killTree;
        this.proc = null;
        this.pending = new Map();
        this.nextId = 1;
        this.buffer = '';
        this.stderr = '';
        this.closed = false;
        this.onNotification = null;
        this.onRequest = null;
        this.onExit = null;
    }

    start() {
        if (this.proc) return this;
        this.proc = this.spawnImpl(this.command, this.args, {
            cwd: this.cwd,
            env: this.env,
            shell: false,
            windowsHide: true,
            stdio: ['pipe', 'pipe', 'pipe']
        });
        this.closed = false;
        this.proc.stdout.setEncoding('utf8');
        this.proc.stderr.setEncoding('utf8');
        this.proc.stdout.on('data', (chunk) => this._onData(chunk));
        this.proc.stderr.on('data', (chunk) => {
            this.stderr = (this.stderr + String(chunk)).slice(-MAX_STDERR_BYTES);
        });
        this.proc.once('error', (err) => {
            this._rejectAll('ACP_PROCESS_ERROR', `ACP agent failed to start: ${redactSecrets(err && err.message, this.secrets)}`);
        });
        this.proc.once('exit', (code, signal) => {
            this._rejectAll('ACP_PROCESS_EXITED', `ACP agent exited (${code === null ? signal : code})`);
            if (this.onExit) {
                try { this.onExit({ code, signal }); } catch { /* observer */ }
            }
        });
        return this;
    }

    _onData(chunk) {
        this.buffer += String(chunk);
        if (Buffer.byteLength(this.buffer, 'utf8') > MAX_LINE_BYTES && !this.buffer.includes('\n')) {
            this._rejectAll('ACP_LINE_TOO_LARGE', 'ACP agent wrote an oversized line');
            this.buffer = '';
            return;
        }
        let index;
        while ((index = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, index).trim();
            this.buffer = this.buffer.slice(index + 1);
            if (!line) continue;
            if (Buffer.byteLength(line, 'utf8') > MAX_LINE_BYTES) {
                this._rejectAll('ACP_LINE_TOO_LARGE', 'ACP agent wrote an oversized line');
                continue;
            }
            this._onLine(line);
        }
    }

    _onLine(line) {
        let msg;
        try { msg = JSON.parse(line); } catch {
            this._failAll('ACP_PROTOCOL_ERROR', 'ACP agent wrote malformed JSON');
            return;
        }
        if (!msg || msg.jsonrpc !== '2.0') {
            this._failAll('ACP_PROTOCOL_ERROR', 'ACP agent wrote a non-JSON-RPC message');
            return;
        }
        if (Object.prototype.hasOwnProperty.call(msg, 'id') && !msg.method) {
            const pending = this.pending.get(msg.id);
            if (!pending) return;
            this.pending.delete(msg.id);
            clearTimeout(pending.timer);
            if (msg.error) pending.reject(acpError(msg.error.code ? 'ACP_RPC_ERROR' : 'ACP_RPC_ERROR', String(msg.error.message || 'ACP request failed')));
            else pending.resolve(msg.result);
            return;
        }
        if (msg.method && Object.prototype.hasOwnProperty.call(msg, 'id')) {
            this._handleAgentRequest(msg);
            return;
        }
        if (msg.method) {
            if (this.onNotification) {
                try { this.onNotification(msg.method, msg.params || {}); } catch { /* observer */ }
            }
        }
    }

    _handleAgentRequest(msg) {
        const respond = (result) => this._write({ jsonrpc: '2.0', id: msg.id, result });
        const fail = (code, message) => this._write({ jsonrpc: '2.0', id: msg.id, error: { code, message } });
        if (typeof this.onRequest !== 'function') {
            fail(-32601, `method not supported: ${msg.method}`);
            return;
        }
        Promise.resolve()
            .then(() => this.onRequest(msg.method, msg.params || {}))
            .then((result) => respond(result))
            .catch((err) => fail(err && Number.isInteger(err.rpcCode) ? err.rpcCode : -32000, (err && err.message) || 'request failed'));
    }

    _write(message) {
        if (!this.proc || !this.proc.stdin || this.proc.stdin.destroyed) return false;
        try {
            this.proc.stdin.write(`${JSON.stringify(message)}\n`);
            return true;
        } catch { return false; }
    }

    request(method, params = {}, { timeoutMs = this.timeoutMs } = {}) {
        if (this.closed) return Promise.reject(acpError('ACP_CLOSED', 'ACP client is closed'));
        if (!this.proc) this.start();
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(acpError('ACP_TIMEOUT', `ACP ${method} timed out`, 504));
            }, timeoutMs);
            if (timer.unref) timer.unref();
            this.pending.set(id, { resolve, reject, timer });
            if (!this._write({ jsonrpc: '2.0', id, method, params })) {
                clearTimeout(timer);
                this.pending.delete(id);
                reject(acpError('ACP_WRITE_FAILED', 'ACP agent is not writable'));
            }
        });
    }

    notify(method, params = {}) {
        return this._write({ jsonrpc: '2.0', method, params });
    }

    respond(id, result) { return this._write({ jsonrpc: '2.0', id, result }); }

    _rejectAll(code, message) {
        for (const [id, pending] of this.pending) {
            clearTimeout(pending.timer);
            pending.reject(acpError(code, message));
            this.pending.delete(id);
        }
    }

    _failAll(code, message) {
        this._rejectAll(code, message);
    }

    async close() {
        this.closed = true;
        this._rejectAll('ACP_CLOSED', 'ACP client closed');
        const proc = this.proc;
        this.proc = null;
        if (!proc || proc.exitCode !== null) return { stopped: true };
        if (this.killTree) {
            try { await this.killTree(proc); } catch { /* fall through */ }
        }
        if (process.platform === 'win32' && Number.isInteger(proc.pid)) {
            await new Promise((resolve) => {
                let done = false;
                const finish = () => { if (!done) { done = true; resolve(); } };
                try {
                    const killer = spawn('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
                    killer.once('error', finish);
                    killer.once('close', finish);
                } catch { finish(); }
                setTimeout(finish, 3000).unref?.();
            });
            return { stopped: true };
        }
        try { proc.kill('SIGTERM'); } catch { /* gone */ }
        await new Promise((resolve) => {
            let done = false;
            const finish = () => { if (!done) { done = true; resolve(); } };
            proc.once('exit', finish);
            setTimeout(() => { try { proc.kill('SIGKILL'); } catch { /* gone */ } }, 1500).unref?.();
            setTimeout(finish, 2500).unref?.();
        });
        return { stopped: true };
    }
}

module.exports = {
    AcpClient,
    assertAllowedCommand,
    executableName,
    DEFAULT_ALLOWED,
    MAX_LINE_BYTES,
    DEFAULT_TIMEOUT_MS
};
