const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { makeTempDb } = require('./helpers/p15TestDb');
const { McpPlatform } = require('../src/services/mcp/platform');
const { SecretStore } = require('../src/services/mcp/secretStore');
const { WorkerRegistry } = require('../src/services/worker/workerRegistry');
const { createMcpRouter } = require('../src/routes/mcp');

const OWNER = 'owner_p8_api';
const OTHER = 'owner_p8_api_other';
const FIXTURE = path.join(__dirname, 'fixtures', 'mock-mcp-server.js');

function manifest() {
    return {
        servers: [{
            name: 'API Fixture', transport: 'stdio', command: process.execPath,
            args: [FIXTURE], credentials: []
        }]
    };
}
function fakeWorkspaces(root) {
    return { async getById(id, owner) { return { workspaceId: id, ownerId: owner, rootPath: root }; } };
}
async function request(base, method, url, body = undefined, owner = OWNER) {
    const headers = {};
    if (owner) headers['x-owner'] = owner;
    if (body !== undefined) headers['content-type'] = 'application/json';
    const res = await fetch(`${base}${url}`, {
        method, headers, body: body === undefined ? undefined : JSON.stringify(body)
    });
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    return { status: res.status, body: json };
}

test.describe('P8.7 API', () => {
    let ctx;
    let platform;
    let keyDir;
    let server;
    let base;
    test.before(async () => {
        ctx = makeTempDb('p8-api');
        keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-api-key-'));
        platform = new McpPlatform({
            db: ctx.db, workspaceService: fakeWorkspaces(ctx.dir),
            secretStore: new SecretStore({ keyFile: path.join(keyDir, 'key'), env: {} })
        });
        const app = express();
        app.use(express.json({ limit: '100kb' }));
        app.use((req, res, next) => {
            req.user = { username: req.headers['x-owner'] || OWNER };
            next();
        });
        app.use('/api', createMcpRouter({ platform }));
        app.use((err, req, res, next) => { res.status(err.status || 500).json({ error: err.message }); });
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
        const worker = new WorkerRegistry({ db: ctx.db }).register({
            ownerId: OWNER, name: 'api-worker', runtime: 'fake_runtime',
            taskTypes: ['*'], capabilities: ['general'], toolPermissions: ['*'],
            modelPolicy: { ladder: [{ provider: 'fake', model: 'fake-model' }] }
        });
        platform.apiWorker = worker;
    });
    test.after(async () => {
        await platform.shutdown().catch(() => {});
        await new Promise((resolve) => server.close(resolve));
        ctx.cleanup();
        try { fs.rmSync(keyDir, { recursive: true, force: true }); } catch { /* windows */ }
    });

    test('1. analyze requires exact hash; install is owner scoped and secret-free', async () => {
        const analyzed = await request(base, 'POST', '/api/mcp/analyze', { manifest: manifest() });
        assert.strictEqual(analyzed.status, 200);
        assert.strictEqual(analyzed.body.plans.length, 1);
        const plan = analyzed.body.plans[0];
        const bad = await request(base, 'POST', `/api/mcp/plans/${plan.planId}/install`, {
            approve: true, approvalHash: 'bad'
        });
        assert.strictEqual(bad.status, 409);
        const installed = await request(base, 'POST', `/api/mcp/plans/${plan.planId}/install`, {
            approve: true, approvalHash: plan.approvalHash
        });
        assert.strictEqual(installed.status, 201);
        assert.strictEqual(installed.body.server.name, 'API Fixture');
        assert.ok(!JSON.stringify(installed.body).includes('Bearer '));
        const other = await request(base, 'GET', `/api/mcp/servers/${installed.body.server.serverId}`, undefined, OTHER);
        assert.strictEqual(other.status, 404);
        const status = await request(base, 'GET', '/api/mcp/status');
        assert.strictEqual(status.status, 200);
        assert.strictEqual(status.body.counts.installed, 1);
    });

    test('2. credential value is write-only', async () => {
        const list = await request(base, 'GET', '/api/mcp/servers');
        const serverId = list.body.servers[0].serverId;
        const created = await request(base, 'POST', `/api/mcp/servers/${serverId}/credentials`, {
            key: 'API_KEY', kind: 'api_key', value: 'super-secret-value'
        });
        assert.strictEqual(created.status, 201);
        assert.ok(!JSON.stringify(created.body).includes('super-secret-value'));
        const creds = await request(base, 'GET', `/api/mcp/servers/${serverId}/credentials`);
        assert.ok(!JSON.stringify(creds.body).includes('super-secret-value'));
        assert.strictEqual(creds.body.credentials[0].key, 'API_KEY');
        assert.match(creds.body.credentials[0].fingerprint, /^[0-9a-f]{16}$/);
    });

    test('3. tool call is denied without a grant, allowed after grant, and audited', async () => {
        const list = await request(base, 'GET', '/api/mcp/servers');
        const serverId = list.body.servers[0].serverId;
        const started = await request(base, 'POST', `/api/mcp/servers/${serverId}/start`, {});
        assert.strictEqual(started.status, 200);
        const tools = await request(base, 'GET', `/api/mcp/servers/${serverId}/tools`);
        const echo = tools.body.tools.find((t) => t.name === 'echo');
        const denied = await request(base, 'POST', `/api/mcp/tools/${echo.toolId}/call`, {
            workerId: platform.apiWorker.workerId, args: { text: 'x' }
        });
        assert.strictEqual(denied.status, 403);
        assert.strictEqual(denied.body.code, 'MCP_PERMISSION_REQUIRED');
        const granted = await request(base, 'POST', '/api/mcp/permissions', {
            workerId: platform.apiWorker.workerId, serverId, toolName: 'echo', maxRisk: 'read'
        });
        assert.strictEqual(granted.status, 201);
        const allowed = await request(base, 'POST', `/api/mcp/tools/${echo.toolId}/call`, {
            workerId: platform.apiWorker.workerId, args: { text: 'x' }
        });
        assert.strictEqual(allowed.status, 200);
        assert.strictEqual(allowed.body.result.content[0].text, 'x');
        const audit = await request(base, 'GET', '/api/mcp/audit');
        assert.ok(audit.body.audit.some((a) => a.decision === 'denied'));
        assert.ok(audit.body.audit.some((a) => a.decision === 'allowed'));
    });

    test('4. natural-language assistant is deterministic and does not execute', async () => {
        const out = await request(base, 'POST', '/api/mcp/assistant', {
            text: '我想安裝 API Fixture，請幫我掃描並顯示風險'
        });
        assert.strictEqual(out.status, 200);
        assert.strictEqual(out.body.intent, 'install');
        assert.strictEqual(out.body.suggestedAction.requiresApproval, true);
        assert.ok(out.body.server);
    });

    test('5. uninstall requires explicit confirmation', async () => {
        const list = await request(base, 'GET', '/api/mcp/servers');
        const serverId = list.body.servers[0].serverId;
        const bad = await request(base, 'DELETE', `/api/mcp/servers/${serverId}`, {});
        assert.strictEqual(bad.status, 400);
        const ok = await request(base, 'DELETE', `/api/mcp/servers/${serverId}`, { confirm: 'UNINSTALL' });
        assert.strictEqual(ok.status, 200);
        assert.strictEqual(ok.body.uninstalled, true);
    });
});
