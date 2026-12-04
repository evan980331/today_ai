#!/usr/bin/env node
// Deterministic ACP agent for P9 tests. NDJSON JSON-RPC 2.0 over stdio only.
// MOCK_ACP_MODE: normal | tool | cancel | crash | slow | bad-permission
const readline = require('readline');

const MODE = process.env.MOCK_ACP_MODE || 'normal';
const rl = readline.createInterface({ input: process.stdin });

function send(message) {
    process.stdout.write(`${JSON.stringify(message)}\n`);
}
function result(id, value) { send({ jsonrpc: '2.0', id, result: value }); }
function error(id, code, message) { send({ jsonrpc: '2.0', id, error: { code, message } }); }
function notify(method, params) { send({ jsonrpc: '2.0', method, params }); }

let nextRequestId = 1000;
let activePromptId = null;
const pending = new Map();

rl.on('line', (line) => {
    if (!line.trim()) return;
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id !== undefined && (msg.result || msg.error)) {
        const entry = pending.get(msg.id);
        if (entry) { pending.delete(msg.id); entry(msg); }
        return;
    }
    if (msg.method === 'initialize') {
        if (MODE === 'crash') process.exit(3);
        result(msg.id, {
            protocolVersion: 1,
            agentInfo: { name: 'mock-acp', version: '0.1.0' },
            agentCapabilities: { streaming: true }
        });
        return;
    }
    if (msg.method === 'session/new') {
        result(msg.id, { sessionId: 'sess_mock_1' });
        return;
    }
    if (msg.method === 'session/cancel') {
        if (activePromptId !== null) {
            result(activePromptId, { stopReason: 'cancelled' });
            activePromptId = null;
        }
        return;
    }
    if (msg.method === 'session/prompt') {
        if (MODE === 'crash') process.exit(4);
        activePromptId = msg.id;
        if (MODE === 'slow') { setTimeout(() => finish(msg.id), 5000); return; }
        const sessionId = msg.params && msg.params.sessionId;
        notify('session/update', {
            sessionId,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Hello ' } }
        });
        if (MODE === 'tool' || MODE === 'bad-permission') {
            notify('session/update', {
                sessionId,
                update: {
                    sessionUpdate: 'tool_call',
                    toolCall: { toolCallId: 'call_1', title: 'write file', kind: 'edit', status: 'pending' }
                }
            });
            const id = nextRequestId++;
            pending.set(id, (reply) => {
                if (MODE === 'bad-permission') {
                    notify('session/update', { sessionId, update: { sessionUpdate: 'plan', entries: [{ content: 'denied', status: 'failed' }] } });
                    result(msg.id, { stopReason: 'cancelled' });
                    return;
                }
                const outcome = reply.result && reply.result.outcome;
                notify('session/update', {
                    sessionId,
                    update: { sessionUpdate: 'tool_call_update', toolCallId: 'call_1', status: outcome && outcome.outcome === 'selected' ? 'completed' : 'failed', kind: 'edit' }
                });
                finish(msg.id);
            });
            send({
                jsonrpc: '2.0', id,
                method: 'session/request_permission',
                params: {
                    sessionId,
                    toolCall: { toolCallId: 'call_1', title: 'write file', kind: 'edit' },
                    options: [
                        { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
                        { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' }
                    ]
                }
            });
            return;
        }
        if (MODE === 'cancel') {
            notify('session/update', {
                sessionId,
                update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cancel me' } }
            });
            return; // wait for session/cancel; the client closes after abort
        }
        finish(msg.id);
        return;
    }
    if (msg.id !== undefined) error(msg.id, -32601, 'method not found');
});

function finish(id) {
    activePromptId = null;
    send({
        jsonrpc: '2.0', method: 'session/update',
        params: { sessionId: 'sess_mock_1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'world' } } }
    });
    result(id, { stopReason: 'end_turn' });
}
