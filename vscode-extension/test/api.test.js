// VS Code extension API client contract tests (no VS Code host needed).
const test = require('node:test');
const assert = require('node:assert');
const { CoreClient, ApiError, joinUrl, parseSetCookie } = require('../src/api');

function jsonResponse(body, { status = 200, headers = {} } = {}) {
    const headerMap = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
    return {
        ok: status >= 200 && status < 300,
        status,
        headers: {
            get: (name) => headerMap.get(String(name).toLowerCase()) || null,
            getSetCookie: () => (headerMap.get('set-cookie') ? [headerMap.get('set-cookie')] : [])
        },
        text: async () => (typeof body === 'string' ? body : JSON.stringify(body)),
        json: async () => body
    };
}

test.describe('Core client', () => {
    test('1. joins base URL and path safely', () => {
        assert.strictEqual(joinUrl('http://127.0.0.1:3000/', '/api/tasks'), 'http://127.0.0.1:3000/api/tasks');
        assert.strictEqual(joinUrl('http://127.0.0.1:3000', 'api/tasks'), 'http://127.0.0.1:3000/api/tasks');
    });

    test('2. login captures the session cookie and never returns the password', async () => {
        let captured = null;
        const fetchImpl = async (url, options) => {
            captured = { url, options };
            return jsonResponse({ ok: true, username: 'owner' }, {
                headers: { 'set-cookie': 'todayai_session=abc123; Path=/; HttpOnly; SameSite=Lax' }
            });
        };
        const client = new CoreClient({ baseUrl: 'http://127.0.0.1:3000', fetchImpl });
        const out = await client.loginWithCookie('owner', 'secret-password');
        assert.strictEqual(out.cookie, 'todayai_session=abc123');
        assert.strictEqual(out.username, 'owner');
        assert.ok(!JSON.stringify(out).includes('secret-password'));
        assert.match(captured.url, /\/api\/auth\/login$/);
        assert.strictEqual(JSON.parse(captured.options.body).username, 'owner');
        assert.strictEqual(parseSetCookie(jsonResponse({}, { headers: { 'set-cookie': 'a=b; Path=/' } })), 'a=b');
    });

    test('3. authenticated calls send the cookie and parse JSON', async () => {
        let captured = null;
        const fetchImpl = async (url, options) => {
            captured = { url, options };
            return jsonResponse({ tasks: [{ taskId: 'task_1' }] });
        };
        const client = new CoreClient({ baseUrl: 'http://core', fetchImpl, cookie: 'todayai_session=xyz' });
        const res = await client.listTasks(5);
        assert.strictEqual(res.tasks[0].taskId, 'task_1');
        assert.strictEqual(captured.options.headers.cookie, 'todayai_session=xyz');
        assert.match(captured.url, /\/api\/tasks\?limit=5$/);
    });

    test('4. HTTP errors become ApiError with status/code and message', async () => {
        const fetchImpl = async () => jsonResponse({ error: '找不到此 Task', code: 'TASK_NOT_FOUND' }, { status: 404 });
        const client = new CoreClient({ baseUrl: 'http://core', fetchImpl });
        await assert.rejects(
            () => client.getSnapshot('task_missing'),
            (error) => error instanceof ApiError && error.status === 404 && error.code === 'TASK_NOT_FOUND'
        );
    });

    test('5. unreachable Core is reported as NETWORK, abort as TIMEOUT', async () => {
        const offline = new CoreClient({ baseUrl: 'http://core', fetchImpl: async () => { throw new Error('ECONNREFUSED'); } });
        await assert.rejects(() => offline.health(), (error) => error.code === 'NETWORK' && /Cannot reach/.test(error.message));

        const aborting = new CoreClient({
            baseUrl: 'http://core',
            fetchImpl: async () => { const error = new Error('aborted'); error.name = 'AbortError'; throw error; }
        });
        await assert.rejects(() => aborting.health(), (error) => error.code === 'TIMEOUT');
    });

    test('6. coding and governance endpoints use the formal routes', async () => {
        const calls = [];
        const fetchImpl = async (url, options) => {
            calls.push({ url, method: options.method || 'GET' });
            return jsonResponse({ ok: true });
        };
        const client = new CoreClient({ baseUrl: 'http://core', fetchImpl });
        await client.getSnapshot('task_1');
        await client.prepareCodingTask('task_1');
        await client.submitChanges('task_1', [{ path: 'a.txt', content: 'x' }]);
        await client.runCodingTests('task_1');
        await client.finalizeCodingTask('task_1');
        await client.taskDiff('task_1');
        await client.listHandoffs('task_1');
        await client.approveProposal('prop_1');
        await client.rejectProposal('prop_1');
        const urls = calls.map((c) => `${c.method} ${c.url}`);
        for (const expected of [
            'GET http://core/api/tasks/task_1/snapshot',
            'POST http://core/api/tasks/task_1/coding/prepare',
            'POST http://core/api/tasks/task_1/coding/changes',
            'POST http://core/api/tasks/task_1/coding/tests',
            'POST http://core/api/tasks/task_1/coding/finalize',
            'GET http://core/api/tasks/task_1/diff',
            'GET http://core/api/handoffs?taskId=task_1',
            'POST http://core/api/change-proposals/prop_1/apply',
            'POST http://core/api/change-proposals/prop_1/reject'
        ]) {
            assert.ok(urls.includes(expected), `missing ${expected}`);
        }
    });

    test('7. Stella chat, task control, workspace binding and review reads use formal routes', async () => {
        const calls = [];
        const fetchImpl = async (url, options) => {
            calls.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
            return jsonResponse({ ok: true });
        };
        const client = new CoreClient({ baseUrl: 'http://core', fetchImpl });
        await client.chat({ message: 'hi', conversationId: 'stella_aaaaaaaaaaaaaaaa', workspaceId: null });
        await client.listConversations(5);
        await client.conversationMessages('stella_aaaaaaaaaaaaaaaa', 20);
        await client.pauseTask('task_1');
        await client.resumeTask('task_1');
        await client.cancelTask('task_1');
        await client.resolveWorkspace('C:/repo', 'repo');
        await client.taskFileDiff('task_1', 'src/a.js');
        await client.artifactContent('task_1', 'art_1');
        await client.listProposals('pending');
        await client.resumeCheckpoint('checkpoint_1', { approval: 'approved' });
        await client.cancelCheckpoint('checkpoint_1');
        const urls = calls.map((c) => `${c.method} ${c.url}`);
        for (const expected of [
            'POST http://core/api/stella/chat',
            'GET http://core/api/stella/conversations?limit=5',
            'GET http://core/api/stella/conversations/stella_aaaaaaaaaaaaaaaa/messages?limit=20',
            'POST http://core/api/tasks/task_1/pause',
            'POST http://core/api/tasks/task_1/resume',
            'POST http://core/api/tasks/task_1/cancel',
            'POST http://core/api/workspaces/resolve',
            'GET http://core/api/tasks/task_1/diff/file?path=src%2Fa.js',
            'GET http://core/api/tasks/task_1/artifacts/art_1/content',
            'GET http://core/api/change-proposals?status=pending',
            'POST http://core/api/checkpoints/checkpoint_1/resume',
            'POST http://core/api/checkpoints/checkpoint_1/cancel'
        ]) {
            assert.ok(urls.includes(expected), `missing ${expected}`);
        }
        const chatCall = calls.find((c) => c.url.endsWith('/api/stella/chat'));
        assert.strictEqual(chatCall.body.message, 'hi');
        assert.strictEqual(chatCall.body.conversationId, 'stella_aaaaaaaaaaaaaaaa');
        const resolveCall = calls.find((c) => c.url.endsWith('/api/workspaces/resolve'));
        assert.strictEqual(resolveCall.body.repositoryPath, 'C:/repo');
        assert.strictEqual(resolveCall.body.name, 'repo');
    });

    test('8. MCP endpoints use the P8 routes and exact approval hash', async () => {
        const calls = [];
        const fetchImpl = async (url, options) => {
            calls.push({ url, method: options.method || 'GET', body: options.body ? JSON.parse(options.body) : null });
            return jsonResponse({ ok: true });
        };
        const client = new CoreClient({ baseUrl: 'http://core', fetchImpl });
        const serverId = `mcps_${'a'.repeat(24)}`;
        const planId = `mcpp_${'b'.repeat(24)}`;
        const hash = 'c'.repeat(64);
        await client.mcpStatus();
        await client.analyzeMcpWorkspace('ws_aaaaaaaaaaaaaaaa');
        await client.installMcpPlan(planId, hash, true);
        await client.mcpAction(serverId, 'health');
        await client.mcpUpdate(planId, hash);
        await client.addMcpCredential(serverId, { key: 'API_KEY', kind: 'api_key', value: 'secret-value' });
        await client.rotateMcpCredential(serverId, `mcpc_${'d'.repeat(24)}`, 'next-secret');
        await client.deleteMcpCredential(serverId, `mcpc_${'d'.repeat(24)}`);
        await client.grantMcpPermission({ workerId: `worker_${'e'.repeat(24)}`, serverId, toolName: 'echo', maxRisk: 'read' });
        await client.mcpAssistant('掃描');
        const urls = calls.map((c) => `${c.method} ${c.url}`);
        for (const expected of [
            'GET http://core/api/mcp/status',
            'POST http://core/api/mcp/analyze',
            `POST http://core/api/mcp/plans/${planId}/install`,
            `POST http://core/api/mcp/servers/${serverId}/health`,
            `POST http://core/api/mcp/plans/${planId}/update`,
            `POST http://core/api/mcp/servers/${serverId}/credentials`,
            `POST http://core/api/mcp/servers/${serverId}/credentials/mcpc_${'d'.repeat(24)}/rotate`,
            `DELETE http://core/api/mcp/servers/${serverId}/credentials/mcpc_${'d'.repeat(24)}`,
            'POST http://core/api/mcp/permissions',
            'POST http://core/api/mcp/assistant'
        ]) {
            assert.ok(urls.includes(expected), `missing ${expected}`);
        }
        const install = calls.find((c) => c.url.endsWith(`/plans/${planId}/install`));
        assert.deepStrictEqual(install.body, { approve: true, approvalHash: hash, start: true });
        assert.strictEqual(calls.find((c) => c.url.endsWith('/api/mcp/analyze')).body.workspaceId, 'ws_aaaaaaaaaaaaaaaa');
    });
});
