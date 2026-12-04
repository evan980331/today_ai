const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeTempDb } = require('./helpers/p15TestDb');
const { McpPlatform } = require('../src/services/mcp/platform');
const { SecretStore } = require('../src/services/mcp/secretStore');
const { WorkerRegistry } = require('../src/services/worker/workerRegistry');
const { p8RepositoriesFor } = require('../src/db/p8Repositories');
const toolRegistry = require('../src/services/tools/toolRegistry');

const OWNER = 'owner_p8_life';
const FIXTURE = path.join(__dirname, 'fixtures', 'mock-mcp-server.js');

function manifest(extra = {}) {
    return {
        servers: [{
            name: 'Lifecycle Fixture', transport: 'stdio', command: process.execPath,
            args: [FIXTURE], credentials: [], ...extra
        }]
    };
}
function wsService(root) {
    return { async getById(id, owner) { return { workspaceId: id, ownerId: owner, rootPath: root }; } };
}
function makePlatform(ctx) {
    const keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-life-key-'));
    const keyFile = path.join(keyDir, 'key');
    const platform = new McpPlatform({
        db: ctx.db,
        workspaceService: wsService(ctx.dir),
        secretStore: new SecretStore({ keyFile, env: {} })
    });
    return { platform, keyDir };
}
function install(platform, m = manifest()) {
    return platform.installer.analyze({ ownerId: OWNER, manifest: m }).then((out) => {
        const plan = out.plans[0];
        return platform.installer.install(plan.planId, {
            ownerId: OWNER, approve: true, approvalHash: plan.approvalHash
        });
    });
}

test.describe('P8.6 lifecycle, health, tools and permissions', () => {
    let ctx;
    let platform;
    let keyDir;
    let worker;
    test.beforeEach(async () => {
        ctx = makeTempDb('p8-life');
        const made = makePlatform(ctx);
        platform = made.platform;
        keyDir = made.keyDir;
        worker = new WorkerRegistry({ db: ctx.db }).register({
            ownerId: OWNER, name: 'mcp-worker', runtime: 'fake_runtime',
            taskTypes: ['*'], capabilities: ['general'], toolPermissions: ['*'],
            modelPolicy: { ladder: [{ provider: 'fake', model: 'fake-model' }] }
        });
    });
    test.afterEach(async () => {
        await platform.shutdown().catch(() => {});
        ctx.cleanup();
        try { fs.rmSync(keyDir, { recursive: true, force: true }); } catch { /* windows */ }
    });

    test('1. start discovers tools; explicit grant is required despite Worker wildcard', async () => {
        const server = await install(platform);
        const started = await platform.lifecycle.start(server.serverId, OWNER);
        assert.strictEqual(started.status, 'running');
        assert.strictEqual(started.toolCount, 3);
        const echo = started.tools.find((t) => t.name === 'echo');
        await assert.rejects(() => platform.catalog.execute({
            server: started, tool: echo, args: { text: 'no' }, context: { owner: OWNER, workerId: worker.workerId }
        }), (e) => e.code === 'MCP_PERMISSION_REQUIRED');
        platform.permissions.grant({ ownerId: OWNER, workerId: worker.workerId, serverId: server.serverId, toolName: 'echo', maxRisk: 'read' });
        assert.ok(toolRegistry.has(echo.exposedName), 'running MCP tool is registered in the native ToolRegistry');
        const out = await platform.catalog.execute({
            server: started, tool: echo, args: { text: 'yes' }, context: { owner: OWNER, workerId: worker.workerId }
        });
        assert.strictEqual(out.result.content[0].text, 'yes');
        assert.strictEqual(out.untrusted, true);
        const audit = platform.registry.audit(OWNER, { serverId: server.serverId });
        assert.ok(audit.some((a) => a.decision === 'denied' && a.reasonCode === 'MCP_PERMISSION_REQUIRED'));
        assert.ok(audit.some((a) => a.decision === 'allowed' && a.status === 'success'));
    });

    test('2. high risk needs high grant and explicit approval', async () => {
        const server = await install(platform);
        const started = await platform.lifecycle.start(server.serverId, OWNER);
        const tool = started.tools.find((t) => t.name === 'delete_everything');
        assert.strictEqual(tool.riskLevel, 'high');
        platform.permissions.grant({ ownerId: OWNER, workerId: worker.workerId, serverId: server.serverId, toolName: tool.name, maxRisk: 'high' });
        await assert.rejects(() => platform.catalog.execute({
            server: started, tool, args: {}, context: { owner: OWNER, workerId: worker.workerId }
        }), (e) => e.code === 'MCP_APPROVAL_REQUIRED');
        const out = await platform.catalog.execute({
            server: started, tool, args: {}, context: {
                owner: OWNER, workerId: worker.workerId, approval: { status: 'approved' }
            }
        });
        assert.strictEqual(out.untrusted, true);
    });

    test('3. stop unregisters tools and health is bounded', async () => {
        const server = await install(platform);
        await platform.lifecycle.start(server.serverId, OWNER);
        const health = await platform.lifecycle.health(server.serverId, OWNER);
        assert.strictEqual(health.status, 'healthy');
        assert.ok(health.latencyMs >= 0);
        await platform.lifecycle.stop(server.serverId, OWNER);
        assert.strictEqual(platform.registry.view(server.serverId, OWNER).status, 'stopped');
        assert.strictEqual(platform.runtime.has(server.serverId), false);
        assert.strictEqual(toolRegistry.list().some((t) => t.name.startsWith('mcp.')), false, 'stopped MCP tools are unregistered');
    });

    test('4. update activates a new version and rollback restores the old one', async () => {
        const server = await install(platform);
        await platform.lifecycle.start(server.serverId, OWNER);
        const planOut = await platform.installer.analyzeUpdate({
            serverId: server.serverId, ownerId: OWNER,
            manifest: manifest({ description: 'updated fixture' })
        });
        const plan = planOut.planId ? planOut : planOut.plan;
        const updated = await platform.lifecycle.update(plan.planId || planOut.planId, {
            ownerId: OWNER, approve: true, approvalHash: plan.approvalHash
        });
        assert.strictEqual(updated.version, 2);
        assert.strictEqual(updated.config.description, 'updated fixture');
        const rolled = await platform.lifecycle.rollback(server.serverId, OWNER, { version: 1, approve: true });
        assert.strictEqual(rolled.version, 1);
        assert.strictEqual(rolled.status, 'running');
    });

    test('5. interrupted status recovers to error and disables stale tools', async () => {
        const server = await install(platform);
        const repos = p8RepositoriesFor(ctx.db);
        repos.mcpTools.replaceForServer(server.serverId, OWNER, [{
            name: 'stale', exposedName: 'mcp.stale.tool', riskLevel: 'read', enabled: true, schemaHash: 'x'
        }]);
        repos.mcpServers.setStatus(server.serverId, OWNER, 'starting');
        const recovered = platform.recoverInterrupted();
        assert.strictEqual(recovered.length, 1);
        const view = platform.registry.view(server.serverId, OWNER);
        assert.strictEqual(view.status, 'error');
        assert.strictEqual(platform.catalog.list(server.serverId, OWNER)[0].enabled, false);
    });

    test('6. uninstall removes config/credentials/tools but preserves audit', async () => {
        const server = await install(platform);
        const started = await platform.lifecycle.start(server.serverId, OWNER);
        platform.credentials.set({ serverId: server.serverId, ownerId: OWNER, key: 'TOKEN', value: 'fixture-secret' });
        platform.permissions.grant({ ownerId: OWNER, workerId: worker.workerId, serverId: server.serverId, toolName: 'echo', maxRisk: 'read' });
        await platform.catalog.execute({
            server: started, tool: started.tools.find((t) => t.name === 'echo'),
            args: { text: 'audit' }, context: { owner: OWNER, workerId: worker.workerId }
        });
        await platform.lifecycle.uninstall(server.serverId, OWNER, { confirm: 'UNINSTALL' });
        assert.throws(() => platform.registry.view(server.serverId, OWNER), (e) => e.code === 'NOT_FOUND');
        assert.ok(platform.registry.audit(OWNER, { serverId: server.serverId }).length >= 1);
        assert.strictEqual(platform.runtime.has(server.serverId), false);
    });
});
