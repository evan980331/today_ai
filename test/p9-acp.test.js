const test = require('node:test');
const assert = require('node:assert');
const path = require('path');
const { createAcpRuntime, normalizeUpdate, toolKindToRisk } = require('../src/services/acp/acpRuntime');

const FIXTURE = path.join(__dirname, 'fixtures', 'mock-acp-agent.js');

function runtime(mode = 'normal', extra = {}) {
    return createAcpRuntime({
        config: {
            command: process.execPath,
            args: [FIXTURE],
            env: { ...process.env, MOCK_ACP_MODE: mode },
            envKeys: ['MOCK_ACP_MODE'],
            cwd: process.cwd(),
            startupTimeoutMs: 5000
        },
        ...extra
    });
}

test.describe('P9.3 ACP stdio adapter', () => {
    test('1. normalizeUpdate maps ACP updates to canonical runtime events', () => {
        assert.deepStrictEqual(normalizeUpdate({
            sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'hello' }
        }), [{ type: 'text.delta', content: 'hello', messageId: null }]);
        assert.strictEqual(toolKindToRisk('edit'), 'write');
        assert.strictEqual(toolKindToRisk('execute'), 'high');
        const tool = normalizeUpdate({ sessionUpdate: 'tool_call', toolCall: { toolCallId: 'c1', title: 'edit', kind: 'edit' } });
        assert.strictEqual(tool[0].type, 'tool.started');
        assert.strictEqual(tool[0].risk, 'write');
        assert.deepStrictEqual(normalizeUpdate({ sessionUpdate: 'unknown' }), []);
    });

    test('2. probe negotiates protocol version 1 with the mock agent', async () => {
        const probe = await runtime().probe();
        assert.strictEqual(probe.available, true, probe.reason);
        assert.strictEqual(probe.protocolVersion, 1);
        assert.strictEqual(probe.agent.name, 'mock-acp');
    });

    test('3. prompt streams text and returns end_turn', async () => {
        const events = [];
        const out = await runtime().run({ prompt: 'say hello', onEvent: (event) => events.push(event) });
        assert.strictEqual(out.outcome, 'completed');
        assert.strictEqual(out.result, 'Hello world');
        assert.ok(events.some((event) => event.type === 'agent.connected'));
        assert.ok(events.some((event) => event.type === 'text.delta' && event.content === 'Hello '));
        assert.ok(events.some((event) => event.type === 'agent.disconnected'));
    });

    test('4. tool permission is brokered; denial is visible to the agent', async () => {
        const events = [];
        let asked = null;
        const out = await runtime('tool').run({
            prompt: 'edit a file',
            onEvent: (event) => events.push(event),
            permissionHandler: async (request) => { asked = request; return { allow: false }; }
        });
        assert.strictEqual(out.outcome, 'completed');
        assert.ok(asked);
        assert.strictEqual(asked.toolName, 'write file');
        assert.strictEqual(asked.risk, 'write');
        assert.ok(events.some((event) => event.type === 'tool.completed' && event.isError === true));
    });

    test('5. abort sends session/cancel and never reports completion', async () => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(), 250);
        const out = await runtime('cancel').run({ prompt: 'wait', signal: controller.signal });
        assert.strictEqual(out.outcome, 'aborted');
        assert.strictEqual(out.error.code, 'ABORTED');
    });

    test('6. agent crash is classified, not thrown', async () => {
        const probe = await runtime('crash').probe();
        assert.strictEqual(probe.available, false);
    });

    test('7. a slow turn hits the timeout and is classified retryable', async () => {
        const out = await runtime('slow').run({ prompt: 'slow', timeoutMs: 400 });
        assert.strictEqual(out.outcome, 'timeout');
        assert.strictEqual(out.error.retryable, true);
    });
});
