// Webview message allowlist and field validation.
const test = require('node:test');
const assert = require('node:assert');
const { validateMessage, ALLOWED } = require('../src/messages');

const TASK = `task_${'a'.repeat(24)}`;
const PROP = `prop_${'b'.repeat(32)}`;
const WS = `ws_${'c'.repeat(16)}`;
const CP = `checkpoint_${'d'.repeat(24)}`;
const ART = `art_${'e'.repeat(24)}`;
const MCP_SERVER = `mcps_${'a'.repeat(24)}`;
const MCP_PLAN = `mcpp_${'b'.repeat(24)}`;
const MCP_CRED = `mcpc_${'c'.repeat(24)}`;
const MCP_PERM = `mcpm_${'d'.repeat(24)}`;
const HASH = 'a'.repeat(64);

test.describe('webview messages', () => {
    test('1. every allowlisted type has at least one valid sample', () => {
        const samples = {
            ready: { type: 'ready' },
            refresh: { type: 'refresh' },
            connect: { type: 'connect', coreUrl: 'http://127.0.0.1:3000', username: 'owner', password: 'secret' },
            logout: { type: 'logout' },
            setCoreUrl: { type: 'setCoreUrl', coreUrl: 'http://localhost:3000/' },
            'chat/send': { type: 'chat/send', text: '建立任務：修正 README' },
            'chat/new': { type: 'chat/new' },
            'chat/select': { type: 'chat/select', conversationId: `stella_${'f'.repeat(16)}` },
            'chat/worker': { type: 'chat/worker', mode: 'manual', workerId: `worker_${'a'.repeat(24)}` },
            'task/select': { type: 'task/select', taskId: TASK },
            'task/filter': { type: 'task/filter', filter: 'running' },
            'task/search': { type: 'task/search', query: 'beta' },
            'task/action': { type: 'task/action', taskId: TASK, action: 'pause' },
            'proposal/decide': { type: 'proposal/decide', proposalId: PROP, decision: 'approve' },
            'proposal/diff': { type: 'proposal/diff', proposalId: PROP },
            'diff/open': { type: 'diff/open', taskId: TASK, path: 'README.md' },
            'artifact/open': { type: 'artifact/open', taskId: TASK, artifactId: ART },
            'workspace/switch': { type: 'workspace/switch', workspaceId: WS },
            'workspace/bind': { type: 'workspace/bind' },
            'checkpoint/action': { type: 'checkpoint/action', checkpointId: CP, action: 'resume' },
            'memory/search': { type: 'memory/search', query: 'install' },
            'settings/update': { type: 'settings/update', patch: { taskLimit: 30, autoBindRepository: false } },
            'knowledge/refresh': { type: 'knowledge/refresh' },
            'knowledge/search': { type: 'knowledge/search', query: 'deploy' },
            'knowledge/select': { type: 'knowledge/select', sourceId: `kbs_${'1'.repeat(24)}` },
            'knowledge/reindex': { type: 'knowledge/reindex', sourceId: `kbs_${'1'.repeat(24)}` },
            'knowledge/remove': { type: 'knowledge/remove', sourceId: `kbs_${'1'.repeat(24)}` },
            'knowledge/importPath': { type: 'knowledge/importPath', path: 'docs/guide.md' },
            'knowledge/addNote': { type: 'knowledge/addNote', title: 'Runbook', content: '# Deploy' },
            'sync/refresh': { type: 'sync/refresh' },
            'sync/run': { type: 'sync/run' },
            'sync/retry': { type: 'sync/retry' },
            'sync/resolve': { type: 'sync/resolve', conflictId: `sync_conflict_${'a'.repeat(24)}`, resolution: 'local_wins' },
            'backup/create': { type: 'backup/create' },
            'backup/verify': { type: 'backup/verify', name: 'todayai-backup-test.db' },
            'backup/restore': { type: 'backup/restore', name: 'todayai-backup-test.db' },
            'mcp/refresh': { type: 'mcp/refresh' },
            'mcp/select': { type: 'mcp/select', serverId: MCP_SERVER },
            'mcp/analyze': { type: 'mcp/analyze' },
            'mcp/install': { type: 'mcp/install', planId: MCP_PLAN, approvalHash: HASH },
            'mcp/updateInstall': { type: 'mcp/updateInstall', planId: MCP_PLAN, approvalHash: HASH },
            'mcp/action': { type: 'mcp/action', serverId: MCP_SERVER, action: 'start' },
            'mcp/credential': { type: 'mcp/credential', serverId: MCP_SERVER },
            'mcp/oauth': { type: 'mcp/oauth', serverId: MCP_SERVER },
            'mcp/permission': { type: 'mcp/permission', serverId: MCP_SERVER },
            'mcp/assistant': { type: 'mcp/assistant', text: '掃描並安裝' },
            'mcp/update': { type: 'mcp/update', serverId: MCP_SERVER },
            'mcp/credential-remove': { type: 'mcp/credential-remove', serverId: MCP_SERVER, credentialId: MCP_CRED },
            'voice/refresh': { type: 'voice/refresh' },
            'voice/transcribe': { type: 'voice/transcribe', audioBase64: 'ZmFrZQ==', mimeType: 'audio/webm', mode: 'dictate' },
            'voice/config': { type: 'voice/config', provider: 'fake', model: 'fake-model', mode: 'dictate', storeTranscript: false },
            'voice/credential': { type: 'voice/credential', apiKey: 'tls_sk_test12345' },
            'permission/decide': { type: 'permission/decide', requestId: 'perm_0123456789abcdef01234567', decision: 'approve', remember: false },
            'worker/probe': { type: 'worker/probe', workerId: 'worker_0123456789abcdef01234567' },
            'worker/refresh': { type: 'worker/refresh' },
            'mcp/permission-revoke': { type: 'mcp/permission-revoke', permissionId: MCP_PERM },
            'computer/refresh': { type: 'computer/refresh' },
            'computer/select': { type: 'computer/select', sessionId: `csess_${'a'.repeat(24)}` },
            'computer/control': { type: 'computer/control', sessionId: `csess_${'a'.repeat(24)}`, action: 'pause' },
            'computer/decide': { type: 'computer/decide', actionId: `cact_${'b'.repeat(24)}`, decision: 'approve' },
            'computer/killswitch': { type: 'computer/killswitch', engaged: true, reason: 'operator' },
            'computer/artifact': { type: 'computer/artifact', artifactId: `cart_${'c'.repeat(24)}` },
            'usage/refresh': { type: 'usage/refresh' },
            'usage/provider': { type: 'usage/provider', providerId: 'freebuff', enabled: true }
        };
        for (const type of ALLOWED) {
            assert.ok(samples[type], `missing sample for ${type}`);
            assert.ok(validateMessage(samples[type]), `sample rejected for ${type}`);
        }
    });

    test('2. unknown types and malformed objects are rejected', () => {
        assert.strictEqual(validateMessage(null), null);
        assert.strictEqual(validateMessage({ type: 'execute' }), null);
        assert.strictEqual(validateMessage({ type: 'ready', extra: 'x' }).extra, undefined);
        assert.strictEqual(validateMessage({ type: 'connect', coreUrl: 'file:///etc', username: 'x', password: 'y' }), null);
    });

    test('3. ids, actions, limits and URLs are validated', () => {
        assert.strictEqual(validateMessage({ type: 'task/action', taskId: 'task_short', action: 'pause' }), null);
        assert.strictEqual(validateMessage({ type: 'task/action', taskId: TASK, action: 'rm' }), null);
        assert.strictEqual(validateMessage({ type: 'proposal/decide', proposalId: PROP, decision: 'maybe' }), null);
        assert.strictEqual(validateMessage({ type: 'artifact/open', taskId: TASK, artifactId: 'art_1' }), null);
        assert.strictEqual(validateMessage({ type: 'settings/update', patch: { refreshIntervalSeconds: -1 } }), null);
        assert.strictEqual(validateMessage({ type: 'settings/update', patch: {} }), null);
        assert.strictEqual(validateMessage({ type: 'chat/send', text: 'x'.repeat(8001) }), null);
        assert.strictEqual(validateMessage({ type: 'memory/search', query: '   ' }), null);
        assert.strictEqual(validateMessage({ type: 'mcp/action', serverId: MCP_SERVER, action: 'execute' }), null);
        assert.strictEqual(validateMessage({ type: 'mcp/install', planId: MCP_PLAN, approvalHash: 'bad' }), null);
        assert.strictEqual(validateMessage({ type: 'mcp/credential-remove', serverId: MCP_SERVER, credentialId: 'mcpc_1' }), null);
    });

    test('4. sanitized output never echoes unknown fields or trims text', () => {
        const out = validateMessage({ type: 'chat/send', text: '  hello  ', ownerId: 'attacker' });
        assert.deepStrictEqual(out, { type: 'chat/send', text: 'hello' });
        assert.strictEqual(out.ownerId, undefined);
    });
});
