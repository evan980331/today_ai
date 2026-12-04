const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const http = require('http');
const { StdioTransport } = require('../src/services/mcp/transports/stdioTransport');
const { StreamableHttpTransport } = require('../src/services/mcp/transports/streamableHttpTransport');

const FIXTURE = path.join(__dirname, 'fixtures', 'mock-mcp-server.js');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function stdio(mode = 'normal', timeoutMs = 1000) {
    return new StdioTransport({
        command: process.execPath,
        args: [FIXTURE, `--mode=${mode}`],
        timeoutMs,
        baseEnv: process.env
    });
}

test.describe('P8.4 stdio transport', () => {
    test('1. initialize, paginated tools/list and tools/call', async () => {
        const t = stdio();
        try {
            const init = await t.initialize();
            assert.strictEqual(init.serverInfo.name, 'comet-p8-fixture');
            const tools = await t.listTools();
            assert.deepStrictEqual(tools.map((x) => x.name), ['echo', 'write_note', 'delete_everything']);
            const result = await t.callTool('echo', { text: 'hello' });
            assert.strictEqual(result.content[0].text, 'hello');
        } finally { await t.close(); }
    });

    test('2. request timeout is explicit and does not hang close', async () => {
        const t = stdio('hang', 500);
        try {
            await t.initialize();
            await assert.rejects(() => t.request('tools/call', { name: 'echo', arguments: {} }, { timeoutMs: 80 }), (e) => e.code === 'MCP_TIMEOUT');
        } finally { await t.close(); }
    });

    test('3. process crash rejects pending calls with a sanitized code', async () => {
        const t = stdio('crash', 1000);
        try {
            await t.initialize();
            await assert.rejects(() => t.request('tools/call', { name: 'echo', arguments: {} }, { timeoutMs: 2000 }), (e) => e.code === 'MCP_PROCESS_EXITED');
        } finally { await t.close(); }
    });

    test('4. oversized result is rejected at the tool boundary', async () => {
        const t = stdio('normal', 4000);
        try {
            await t.initialize();
            await assert.rejects(() => t.callTool('huge', {}), (e) => e.code === 'MCP_RESULT_TOO_LARGE');
        } finally { await t.close(); }
    });
});

test.describe('P8.5 streamable HTTP transport', () => {
    let server;
    let base;
    test.before(async () => {
        server = http.createServer((req, res) => {
            let body = '';
            req.on('data', (c) => { body += c; });
            req.on('end', () => {
                let msg = {};
                try { msg = JSON.parse(body); } catch { /* malformed */ }
                if (req.method !== 'POST') { res.statusCode = 405; res.end(); return; }
                if (req.headers['mcp-session-id'] === undefined) res.setHeader('mcp-session-id', 'session-test');
                res.setHeader('content-type', 'application/json');
                if (msg.method === 'initialize') {
                    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2025-06-18', serverInfo: { name: 'http-fixture' } } }));
                } else if (msg.method === 'notifications/initialized') {
                    res.statusCode = 202; res.end();
                } else if (msg.method === 'tools/list') {
                    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { tools: [{ name: 'remote_echo', annotations: { readOnlyHint: true } }] } }));
                } else if (msg.method === 'tools/call') {
                    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: 'http-ok' }] } }));
                } else if (msg.method === 'ping') {
                    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
                } else {
                    res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32601, message: 'nope' } }));
                }
            });
        });
        await new Promise((r) => server.listen(0, '127.0.0.1', r));
        base = `http://127.0.0.1:${server.address().port}/mcp`;
    });
    test.after(() => new Promise((r) => server.close(r)));

    test('5. JSON responses, session id and tool call', async () => {
        const t = new StreamableHttpTransport({ url: base, timeoutMs: 1000 });
        const init = await t.initialize();
        assert.strictEqual(init.serverInfo.name, 'http-fixture');
        assert.strictEqual(t.sessionId, 'session-test');
        const tools = await t.listTools();
        assert.deepStrictEqual(tools.map((x) => x.name), ['remote_echo']);
        const result = await t.callTool('remote_echo', {});
        assert.strictEqual(result.content[0].text, 'http-ok');
        await t.close();
    });
});
