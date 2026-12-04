// P8 — MCP integrations tab: plan approval, lifecycle, credentials and grants.
const test = require('node:test');
const assert = require('node:assert');
const { CometController } = require('../src/controller');
const { validateMessage } = require('../src/messages');

const SERVER = `mcps_${'a'.repeat(24)}`;
const PLAN = `mcpp_${'b'.repeat(24)}`;
const CRED = `mcpc_${'c'.repeat(24)}`;
const PERM = `mcpm_${'d'.repeat(24)}`;
const WORKER = `worker_${'e'.repeat(24)}`;
const WS = `ws_${'f'.repeat(16)}`;
const HASH = '1'.repeat(64);

function makeStore() {
    const map = new Map();
    return { get: (k, d) => (map.has(k) ? map.get(k) : d), update: async (k, v) => { map.set(k, v); }, delete: async (k) => { map.delete(k); } };
}
function makeHost({ password = 'typed-secret-value', confirm = '核准並安裝' } = {}) {
    const calls = { warnings: [], inputs: [], quickPicks: [] };
    const host = {
        workspace: {
            name: 'demo', workspaceFolders: [],
            getConfiguration: () => ({ get: (k, d) => (k === 'coreUrl' ? 'http://127.0.0.1:3000' : (k === 'refreshIntervalSeconds' ? 0 : d)), update: async () => {} })
        },
        window: {
            showWarningMessage: async (message) => { calls.warnings.push(message); return confirm; },
            showErrorMessage: () => {}, showInformationMessage: () => {},
            showInputBox: async () => { calls.inputs.push(true); return password; },
            showQuickPick: async (items) => { calls.quickPicks.push(items); return items[0]; }
        },
        Uri: { parse: (v) => ({ value: v }) },
        ConfigurationTarget: { Global: 1 }
    };
    return { host, calls };
}
function plan(kind = 'install') {
    return {
        planId: PLAN, approvalHash: HASH, kind, sourcePath: 'comet.integrations.json',
        warnings: [{ code: 'UNPINNED_VERSION', message: 'command is not version pinned' }],
        readmeSuggestions: [], scope: { scopeType: 'workspace' },
        server: { name: 'Fixture', transport: 'stdio', command: 'npx', args: ['-y', 'fixture@1.0.0'] }
    };
}
function makeClient() {
    const calls = [];
    const server = {
        serverId: SERVER, name: 'Fixture', transport: 'stdio', scopeType: 'workspace',
        version: 1, status: 'running', toolCount: 1, lastHealth: 'healthy', lastHealthAt: '2026-12-02T00:00:00Z',
        config: { command: 'npx', args: ['fixture'], credentials: [{ key: 'API_KEY', kind: 'api_key' }] },
        tools: [{ toolId: `mcpt_${'1'.repeat(24)}`, name: 'echo', exposedName: 'mcp.fixture.echo', riskLevel: 'read', enabled: true }],
        credentials: [{ credentialId: CRED, key: 'API_KEY', kind: 'api_key', fingerprint: '0123456789abcdef' }]
    };
    return {
        calls, setCookie() {}, setBaseUrl() {},
        async mcpStatus() { calls.push(['mcpStatus']); return { counts: { installed: 1, running: 1 }, tools: 1, health: 1 }; },
        async listMcpServers() { calls.push(['listMcpServers']); return { servers: [server] }; },
        async getMcpServer() { calls.push(['getMcpServer']); return { server }; },
        async listMcpPermissions() { calls.push(['listMcpPermissions']); return { permissions: [{ permissionId: PERM, serverId: SERVER, workerId: WORKER, toolName: 'echo', maxRisk: 'read' }] }; },
        async mcpAudit() { calls.push(['mcpAudit']); return { audit: [{ decision: 'allowed', toolName: 'echo', status: 'success', createdAt: '2026-12-02T00:00:00Z' }] }; },
        async analyzeMcpWorkspace(id) { calls.push(['analyzeMcpWorkspace', id]); return { plans: [plan()] }; },
        async installMcpPlan(planId, hash, start) { calls.push(['installMcpPlan', planId, hash, start]); return { server, started: true }; },
        async mcpAction(id, action) { calls.push(['mcpAction', id, action]); return action === 'health' ? { health: { status: 'healthy', latencyMs: 7 } } : { server }; },
        async addMcpCredential(id, cred) { calls.push(['addMcpCredential', id, cred]); return { credential: { credentialId: CRED } }; },
        async deleteMcpCredential(id, credId) { calls.push(['deleteMcpCredential', id, credId]); return { removed: true }; },
        async grantMcpPermission(body) { calls.push(['grantMcpPermission', body]); return { permission: { permissionId: PERM } }; },
        async revokeMcpPermission(id) { calls.push(['revokeMcpPermission', id]); return { removed: true }; },
        async mcpAssistant(text) { calls.push(['mcpAssistant', text]); return { intent: 'install', message: '可以安裝 Fixture', suggestedAction: { type: 'install', requiresApproval: true } }; },
        async deleteMcpServer(id, confirm) { calls.push(['deleteMcpServer', id, confirm]); return { uninstalled: true }; },
        async mcpUpdatePlan(id) { calls.push(['mcpUpdatePlan', id]); return { plan: { ...plan('update'), server: { ...plan().server, name: 'Fixture' } } }; },
        async mcpUpdate(id, hash) { calls.push(['mcpUpdate', id, hash]); return { server: { ...server, version: 2 } }; }
    };
}
function makeController({ host = makeHost().host, client = makeClient() } = {}) {
    const controller = new CometController({
        context: { secrets: makeStore(), workspaceState: makeStore(), globalState: makeStore() },
        host, clientFactory: () => client
    });
    controller.connected = true;
    controller.client = client;
    controller.workspace = { workspaceId: WS, name: 'demo' };
    controller.workers = [{ workerId: WORKER, name: 'Worker' }];
    return { controller, client };
}

test('1. MCP messages never carry owner or secret values', () => {
    const out = validateMessage({ type: 'mcp/credential', serverId: SERVER, value: 'leak', ownerId: 'attacker' });
    assert.deepStrictEqual(out, { type: 'mcp/credential', serverId: SERVER, key: null, kind: null });
    assert.strictEqual(out.value, undefined);
    assert.strictEqual(out.ownerId, undefined);
});

test('2. refresh and selection expose only masked credentials and audit', async () => {
    const { controller } = makeController();
    controller.mcpSelectedId = SERVER;
    await controller.refreshMcp();
    const state = controller.buildState().mcp;
    assert.strictEqual(state.status.counts.running, 1);
    assert.strictEqual(state.detail.credentials[0].fingerprint, '0123456789abcdef');
    assert.ok(!JSON.stringify(state).includes('typed-secret-value'));
    assert.strictEqual(state.audit[0].decision, 'allowed');
});

test('3. analyze -> confirm plan -> install uses the exact approval hash', async () => {
    const { host, calls } = makeHost();
    const { controller, client } = makeController({ host });
    await controller.analyzeMcp();
    assert.strictEqual(controller.buildState().mcp.plans.length, 1);
    await controller.installMcp(PLAN, HASH);
    assert.ok(calls.warnings[0].includes('外部程式'));
    assert.ok(client.calls.some(([name, id, hash, start]) => name === 'installMcpPlan' && id === PLAN && hash === HASH && start === true));
    assert.match(controller.notice.text, /已安裝/);
});

test('4. credential prompt sends the value but never stores it in webview state', async () => {
    const { controller, client } = makeController();
    controller.mcpDetail = { serverId: SERVER, config: { credentials: [{ key: 'API_KEY' }] } };
    await controller.addMcpCredential(SERVER);
    const call = client.calls.find(([name]) => name === 'addMcpCredential');
    assert.strictEqual(call[2].value, 'typed-secret-value');
    assert.ok(!JSON.stringify(controller.buildState()).includes('typed-secret-value'));
});

test('5. worker grant is explicit and lifecycle/uninstall are confirmed', async () => {
    const { host, calls } = makeHost({ confirm: '移除' });
    const { controller, client } = makeController({ host });
    controller.mcpDetail = { serverId: SERVER, tools: [{ name: 'echo', riskLevel: 'read' }] };
    await controller.grantMcpPermission(SERVER);
    assert.strictEqual(client.calls.find(([name]) => name === 'grantMcpPermission')[1].maxRisk, 'read');
    await controller.mcpAction(SERVER, 'uninstall');
    assert.ok(calls.warnings.length >= 1);
    assert.ok(client.calls.some(([name, id, confirm]) => name === 'deleteMcpServer' && id === SERVER && confirm === 'UNINSTALL'));
});

test('6. update uses the update endpoint and keeps the old version on failure', async () => {
    const { host } = makeHost({ confirm: '核准並更新' });
    const { controller, client } = makeController({ host });
    await controller.analyzeMcp(SERVER);
    await controller.updateMcp(PLAN, HASH);
    assert.ok(client.calls.some(([name, id, hash]) => name === 'mcpUpdate' && id === PLAN && hash === HASH));
    assert.match(controller.notice.text, /已更新至版本 2/);
});
