/**
 * MCP stdio transport (newline-delimited JSON-RPC 2.0).
 *
 * Security boundary:
 * - `shell: false`, executable + args array only; no string command line.
 * - minimal environment: the parent's full env is never inherited. Only
 *   safe OS/runtime keys and explicitly resolved credentials are passed.
 * - bounded output line (2 MiB), bounded stderr ring, per-request timeout.
 * - close() terminates only the process tree started by this transport.
 *
 * This file is the ONLY new spawn allow-list entry in build-check.
 */
const { spawn } = require('child_process');
const { rpcError, safeRpcMessage } = require('../protocol');
const { redactSecrets } = require('../secretStore');

const MAX_LINE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;
const MAX_STDERR_BYTES = 8192;

function safeEnvironment(extra = {}, base = process.env) {
    const out = {};
    const allowed = process.platform === 'win32'
        ? ['PATH', 'PATHEXT', 'SystemRoot', 'SystemDrive', 'ComSpec', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOME', 'NUMBER_OF_PROCESSORS', 'PROCESSOR_ARCHITECTURE']
        : ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'SHELL', 'USER', 'LOGNAME'];
    for (const key of allowed) {
        if (base && typeof base[key] === 'string' && base[key]) out[key] = base[key];
    }
    for (const [key, value] of Object.entries(extra || {})) {
        if (typeof value === 'string') out[key] = value;
    }
    return out;
}

class StdioTransport {
    constructor({
        command, args = [], cwd = null, env = {}, timeoutMs = DEFAULT_TIMEOUT_MS,
        spawnImpl = null, baseEnv = process.env, maxLineBytes = MAX_LINE_BYTES,
        secrets = [], killTree = null
    } = {}) {
        if (typeof command !== 'string' || !command.trim()) throw rpcError('MCP_TRANSPORT_INVALID', 'stdio command is required');
        this.command = command;
        this.args = Array.isArray(args) ? args.slice() : [];
        this.cwd = cwd;
        this.env = safeEnvironment(env, baseEnv);
        this.timeoutMs = timeoutMs;
        this.spawnImpl = spawnImpl || spawn;
        this.maxLineBytes = maxLineBytes;
        this.secrets = Array.isArray(secrets) ? secrets.slice() : [];
        this.killTree = killTree;
        this.proc = null;
        this.buffer = '';
        this.stderr = '';
        this.pending = new Map();
        this.nextId = 1;
        this.closed = false;
    }

    _errorFromStderr() {
        const text = redactSecrets(this.stderr, this.secrets).trim();
        return text ? `: ${text.slice(-500)}` : '';
    }

    start() {
        if (this.proc) return this;
        this.proc = this.spawnImpl(this.command, this.args, {
            cwd: this.cwd || undefined,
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
        this.proc.once('error', (error) => this._failAll('MCP_PROCESS_ERROR', `MCP server failed to start: ${redactSecrets(error && error.message, this.secrets)}`));
        this.proc.once('exit', (code, signal) => {
            const detail = `MCP server exited (${code === null ? signal || 'unknown' : code})${this._errorFromStderr()}`;
            this._failAll('MCP_PROCESS_EXITED', redactSecrets(detail, this.secrets));
        });
        return this;
    }

    _onData(chunk) {
        this.buffer += String(chunk);
        if (Buffer.byteLength(this.buffer, 'utf8') > this.maxLineBytes) {
            this._failAll('MCP_OUTPUT_TOO_LARGE', 'MCP server output exceeded the line limit');
            this.close().catch(() => {});
            return;
        }
        let idx;
        while ((idx = this.buffer.indexOf('\n')) >= 0) {
            const line = this.buffer.slice(0, idx).replace(/\r$/, '');
            this.buffer = this.buffer.slice(idx + 1);
            if (!line.trim()) continue;
            let msg;
            try { msg = JSON.parse(line); }
            catch {
                this._failAll('MCP_PROTOCOL_INVALID', 'MCP server returned invalid JSON');
                this.close().catch(() => {});
                return;
            }
            this._onMessage(msg);
        }
    }

    _onMessage(msg) {
        if (!msg || msg.jsonrpc !== '2.0') return;
        if (msg.id === undefined || msg.id === null) return; // notifications
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        this.pending.delete(msg.id);
        clearTimeout(pending.timer);
        if (msg.error) {
            pending.reject(rpcError('MCP_RPC_ERROR', safeRpcMessage(msg.error)));
        } else {
            pending.resolve(msg.result);
        }
    }

    _failAll(code, message) {
        const error = rpcError(code, redactSecrets(message, this.secrets));
        for (const pending of this.pending.values()) {
            clearTimeout(pending.timer);
            pending.reject(error);
        }
        this.pending.clear();
    }

    _send(payload) {
        if (!this.proc || this.proc.exitCode !== null || this.closed) {
            throw rpcError('MCP_NOT_RUNNING', 'MCP server is not running');
        }
        this.proc.stdin.write(`${JSON.stringify(payload)}\n`);
    }

    request(method, params = {}, { timeoutMs = this.timeoutMs } = {}) {
        this.start();
        const id = this.nextId++;
        return new Promise((resolve, reject) => {
            const timer = setTimeout(() => {
                this.pending.delete(id);
                reject(rpcError('MCP_TIMEOUT', `MCP ${method} timed out after ${timeoutMs}ms`));
            }, Math.max(100, Number(timeoutMs) || this.timeoutMs));
            if (timer.unref) timer.unref();
            this.pending.set(id, { resolve, reject, timer, method });
            try {
                this._send({ jsonrpc: '2.0', id, method, params });
            } catch (error) {
                this.pending.delete(id);
                clearTimeout(timer);
                reject(error);
            }
        });
    }

    notify(method, params = {}) {
        this.start();
        this._send({ jsonrpc: '2.0', method, params });
    }

    async initialize() {
        const result = await this.request('initialize', {
            protocolVersion: require('../protocol').PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: require('../protocol').CLIENT_INFO
        });
        this.notify('notifications/initialized');
        return result;
    }

    async listTools() {
        const tools = [];
        let cursor;
        for (let page = 0; page < 20; page += 1) {
            const result = await this.request('tools/list', cursor ? { cursor } : {});
            if (Array.isArray(result && result.tools)) tools.push(...result.tools);
            cursor = result && result.nextCursor;
            if (!cursor) break;
        }
        return tools;
    }

    async callTool(name, args = {}) {
        const result = await this.request('tools/call', { name, arguments: args || {} }, { timeoutMs: Math.max(this.timeoutMs, 60000) });
        return require('../protocol').summarizeResult(result);
    }

    async ping({ timeoutMs = this.timeoutMs } = {}) { return this.request('ping', {}, { timeoutMs }); }

    async close() {
        this.closed = true;
        this._failAll('MCP_STOPPED', 'MCP server stopped');
        const proc = this.proc;
        this.proc = null;
        if (!proc) return { stopped: true };
        if (proc.exitCode !== null) return { stopped: true };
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
        try { proc.kill('SIGTERM'); } catch { /* already gone */ }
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

module.exports = { StdioTransport, safeEnvironment, MAX_LINE_BYTES };
