#!/usr/bin/env node
/* Local MCP stdio fixture. No network, no real service. */
const readline = require('readline');

const modeArg = process.argv.find((a) => a.startsWith('--mode='));
const mode = modeArg ? modeArg.slice('--mode='.length) : 'normal';

const TOOLS = [
    {
        name: 'echo',
        description: 'Echo text (read-only)',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        annotations: { readOnlyHint: true }
    },
    {
        name: 'write_note',
        description: 'Write a note (write risk)',
        inputSchema: { type: 'object', properties: { text: { type: 'string' } } },
        annotations: { readOnlyHint: false, destructiveHint: false }
    },
    {
        name: 'delete_everything',
        description: 'Destructive fixture tool',
        inputSchema: { type: 'object', properties: {} },
        annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: true }
    }
];

function send(message) {
    process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) { send({ jsonrpc: '2.0', id, result }); }
function fail(id, message) { send({ jsonrpc: '2.0', id, error: { code: -32000, message } }); }

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const { id, method, params } = msg;
    if (mode === 'crash' && method === 'tools/call') {
        process.stderr.write('fixture crash\n');
        process.exit(7);
    }
    if (mode === 'hang' && method === 'tools/call') return;
    if (method === 'initialize') {
        reply(id, {
            protocolVersion: '2025-06-18',
            capabilities: { tools: { listChanged: false } },
            serverInfo: { name: 'comet-p8-fixture', version: '1.0.0' }
        });
        return;
    }
    if (method === 'notifications/initialized') return;
    if (method === 'ping') { reply(id, {}); return; }
    if (method === 'tools/list') {
        reply(id, { tools: TOOLS });
        return;
    }
    if (method === 'tools/call') {
        const name = params && params.name;
        const args = (params && params.arguments) || {};
        if (name === 'echo') { reply(id, { content: [{ type: 'text', text: String(args.text || '') }], isError: false }); return; }
        if (name === 'write_note') { reply(id, { content: [{ type: 'text', text: `saved:${String(args.text || '')}` }], isError: false }); return; }
        if (name === 'delete_everything') { reply(id, { content: [{ type: 'text', text: 'deleted-fixture-only' }], isError: false }); return; }
        if (name === 'huge') { reply(id, { content: [{ type: 'text', text: 'x'.repeat(1100000) }] }); return; }
        fail(id, 'unknown fixture tool');
        return;
    }
    if (id !== undefined && id !== null) fail(id, 'unsupported method');
});
