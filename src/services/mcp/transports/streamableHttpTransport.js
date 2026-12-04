/**
 * MCP Streamable HTTP transport.
 *
 * POST JSON-RPC; accepts JSON or text/event-stream responses. The session id
 * returned by the server is echoed on later requests. URL/header policy is
 * enforced by the manifest analyzer and lifecycle service.
 */
const { rpcError, safeRpcMessage, PROTOCOL_VERSION, CLIENT_INFO, summarizeResult } = require('../protocol');

const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const DEFAULT_TIMEOUT_MS = 15000;

function parseSse(text, id) {
    const events = String(text).split(/\r?\n\r?\n/);
    for (const block of events) {
        const data = block.split(/\r?\n/)
            .filter((line) => line.startsWith('data:'))
            .map((line) => line.slice(5).trimStart())
            .join('\n');
        if (!data) continue;
        try {
            const message = JSON.parse(data);
            if (message && String(message.id) === String(id)) return message;
        } catch { /* skip non-JSON event */ }
    }
    return null;
}

class StreamableHttpTransport {
    constructor({ url, headers = {}, timeoutMs = DEFAULT_TIMEOUT_MS, fetchImpl = null } = {}) {
        if (typeof url !== 'string' || !url) throw rpcError('MCP_TRANSPORT_INVALID', 'streamable_http url is required');
        this.url = url;
        this.headers = { ...headers };
        this.timeoutMs = timeoutMs;
        this.fetchImpl = fetchImpl || globalThis.fetch;
        this.sessionId = null;
        this.nextId = 1;
        this.closed = false;
    }

    async _post(payload, { timeoutMs = this.timeoutMs } = {}) {
        if (typeof this.fetchImpl !== 'function') throw rpcError('MCP_TRANSPORT_UNAVAILABLE', 'fetch is unavailable');
        if (this.closed) throw rpcError('MCP_NOT_RUNNING', 'MCP server is stopped');
        const headers = {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...this.headers
        };
        if (this.sessionId) headers['mcp-session-id'] = this.sessionId;
        let res;
        try {
            res = await this.fetchImpl(this.url, {
                method: 'POST',
                headers,
                body: JSON.stringify(payload),
                signal: AbortSignal.timeout(Math.max(100, Number(timeoutMs) || this.timeoutMs)),
                redirect: 'error'
            });
        } catch (error) {
            const name = error && error.name;
            throw rpcError(name === 'TimeoutError' || name === 'AbortError' ? 'MCP_TIMEOUT' : 'MCP_HTTP_ERROR',
                name === 'TimeoutError' || name === 'AbortError' ? 'MCP HTTP request timed out' : 'MCP HTTP request failed');
        }
        const sid = res.headers.get('mcp-session-id');
        if (sid) this.sessionId = sid.slice(0, 200);
        if (res.status === 202 || res.status === 204) return null;
        if (!res.ok) throw rpcError('MCP_HTTP_STATUS', `MCP endpoint returned HTTP ${res.status}`);
        const type = String(res.headers.get('content-type') || '').toLowerCase();
        const text = await res.text();
        if (Buffer.byteLength(text, 'utf8') > MAX_RESPONSE_BYTES) throw rpcError('MCP_RESULT_TOO_LARGE', 'MCP HTTP response is too large');
        if (type.includes('text/event-stream')) {
            const message = parseSse(text, payload.id);
            if (!message) throw rpcError('MCP_PROTOCOL_INVALID', 'MCP SSE response did not contain the matching request');
            return message;
        }
        try { return JSON.parse(text); }
        catch { throw rpcError('MCP_PROTOCOL_INVALID', 'MCP endpoint returned invalid JSON'); }
    }

    async request(method, params = {}, { timeoutMs = this.timeoutMs } = {}) {
        const id = this.nextId++;
        const message = await this._post({ jsonrpc: '2.0', id, method, params }, { timeoutMs });
        if (!message || message.jsonrpc !== '2.0') throw rpcError('MCP_PROTOCOL_INVALID', 'MCP response is not JSON-RPC 2.0');
        if (message.error) throw rpcError('MCP_RPC_ERROR', safeRpcMessage(message.error));
        return message.result;
    }

    async notify(method, params = {}) {
        await this._post({ jsonrpc: '2.0', method, params });
    }

    async initialize() {
        const result = await this.request('initialize', {
            protocolVersion: PROTOCOL_VERSION, capabilities: {}, clientInfo: CLIENT_INFO
        });
        await this.notify('notifications/initialized');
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
        return summarizeResult(await this.request('tools/call', { name, arguments: args || {} }, { timeoutMs: Math.max(this.timeoutMs, 60000) }));
    }

    async ping({ timeoutMs = this.timeoutMs } = {}) { return this.request('ping', {}, { timeoutMs }); }

    async close() {
        this.closed = true;
        try {
            await this._post({ jsonrpc: '2.0', method: 'notifications/cancelled', params: {} });
        } catch { /* best effort */ }
        return { stopped: true };
    }
}

module.exports = { StreamableHttpTransport, parseSse, MAX_RESPONSE_BYTES };
