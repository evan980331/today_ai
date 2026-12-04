const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeTempDb } = require('./helpers/p15TestDb');
const { repositoriesFor } = require('../src/db/sqliteUnitOfWork');
const { RegistryService } = require('../src/services/mcp/registryService');
const { InstallerService, approvalHashFor } = require('../src/services/mcp/installerService');
const { normalizeManifest } = require('../src/services/mcp/manifestAnalyzer');
const { WorkerRegistry } = require('../src/services/worker/workerRegistry');
const { runMigrations } = require('../src/db/sqliteMigrator');

const OWNER = 'owner_p8_mcp';
const OTHER = 'owner_p8_other';

function fixturePath() { return path.join(__dirname, 'fixtures', 'mock-mcp-server.js'); }
function manifest(extra = {}) {
    return {
        version: 1,
        servers: [{
            name: 'Fixture MCP',
            transport: 'stdio',
            command: process.execPath,
            args: [fixturePath()],
            credentials: [],
            ...extra
        }]
    };
}
function fakeWorkspaces(root, ownerId = OWNER) {
    return {
        async getById(id) {
            if (id !== 'ws_p8_fixture') throw Object.assign(new Error('not found'), { status: 404 });
            return { workspaceId: id, ownerId, rootPath: root };
        }
    };
}
function services(ctx) {
    const registry = new RegistryService({ db: ctx.db, workspaceService: fakeWorkspaces(ctx.dir) });
    const installer = new InstallerService({ db: ctx.db, workspaceService: fakeWorkspaces(ctx.dir), registry });
    return { registry, installer };
}
function install(installer, { manifest: m = manifest(), scope = { scopeType: 'owner' }, ownerId = OWNER } = {}) {
    return installer.analyze({ ownerId, manifest: m, scope }).then((out) => {
        const plan = out.plans[0];
        return installer.install(plan.planId, { ownerId, approve: true, approvalHash: plan.approvalHash });
    });
}

test.describe('P8.1 schema and migration', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p8-schema'); });
    test.afterEach(() => ctx.cleanup());

    test('1. migration 013 is additive and creates all P8 tables', () => {
        const version = ctx.db.prepare('SELECT MAX(version) v FROM schema_migrations').get();
        assert.strictEqual(version.v, 14);
        for (const table of [
            'mcp_servers', 'mcp_server_versions', 'mcp_credentials', 'mcp_tools',
            'mcp_permissions', 'mcp_tool_audit', 'mcp_health_checks', 'mcp_install_plans',
            'mcp_lifecycle_events'
        ]) {
            const row = ctx.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name = ?").get(table);
            assert.ok(row, `${table} must exist`);
        }
        assert.strictEqual(ctx.db.prepare('PRAGMA foreign_keys').get().foreign_keys, 1);
    });

    test('2. existing tasks survive when migration 013 is applied to a 001–012 DB', () => {
        const repos = repositoriesFor(ctx.db);
        const p = repos.projects.ensure({ projectId: 'proj_p8_mig0000001', name: 'P8' });
        const task = repos.tasks.createRich({ projectId: p.projectId, ownerId: OWNER, title: 'kept', goal: 'kept' });
        // Rebuild the pre-P8 state without touching core tables, then apply 013 again.
        ctx.db.exec(`
            PRAGMA foreign_keys = OFF;
            DROP TABLE mcp_tool_audit;
            DROP TABLE mcp_lifecycle_events;
            DROP TABLE mcp_health_checks;
            DROP TABLE mcp_permissions;
            DROP TABLE mcp_tools;
            DROP TABLE mcp_credentials;
            DROP TABLE mcp_server_versions;
            DROP TABLE mcp_install_plans;
            DROP TABLE mcp_servers;
            DELETE FROM schema_migrations WHERE version = 13;
            PRAGMA foreign_keys = ON;
        `);
        const applied = runMigrations(ctx.db);
        assert.ok(applied.some((m) => m.version === 13));
        assert.strictEqual(ctx.db.prepare('SELECT MAX(version) v FROM schema_migrations').get().v, 14);
        assert.strictEqual(repos.tasks.getByOwner(task.taskId, OWNER).title, 'kept');
        assert.ok(ctx.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='mcp_servers'").get());
    });
});

test.describe('P8.2 manifest analyzer and installer', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p8-installer'); });
    test.afterEach(() => ctx.cleanup());

    test('3. comet manifest normalizes transports, credentials and warnings', () => {
        const out = normalizeManifest({
            servers: [{
                name: 'Notion', transport: 'stdio', command: 'npx', args: ['-y', '@notionhq/notion-mcp-server'],
                env: { NOTION_TOKEN: '${credential:NOTION_TOKEN}' },
                credentials: [{ key: 'NOTION_TOKEN', kind: 'api_key', label: 'Notion token', required: true }]
            }]
        }, { sourceKind: 'manifest' });
        assert.strictEqual(out.servers.length, 1);
        assert.strictEqual(out.servers[0].slug, 'notion');
        assert.strictEqual(out.servers[0].env.NOTION_TOKEN, '${credential:NOTION_TOKEN}');
        assert.ok(out.warnings.some((w) => w.code === 'UNPINNED_PACKAGE'));
    });

    test('4. .mcp.json is converted, not executed', () => {
        const out = normalizeManifest({
            mcpServers: { github: { command: 'npx', args: ['-y', '@modelcontextprotocol/server-github'], env: { GITHUB_TOKEN: '${credential:GITHUB_TOKEN}' } } }
        }, { sourceKind: 'mcp_json' });
        assert.strictEqual(out.servers[0].transport, 'stdio');
        assert.ok(out.warnings.some((w) => w.code === 'MCP_JSON_CONVERTED'));
    });

    test('5. literal secrets, shell wrappers, traversal and private URLs are rejected', () => {
        assert.throws(() => normalizeManifest(manifest({ env: { TOKEN: 'ghp_abcdefghijklmnop' } })), (e) => e.code === 'MCP_MANIFEST_SECRET');
        assert.throws(() => normalizeManifest(manifest({ command: 'sh' })), (e) => e.code === 'MCP_MANIFEST_UNSAFE');
        assert.throws(() => normalizeManifest(manifest({ cwd: '../escape' })), (e) => e.code === 'MCP_MANIFEST_UNSAFE');
        assert.throws(() => normalizeManifest({
            servers: [{ name: 'remote', transport: 'streamable_http', url: 'http://10.0.0.2/mcp' }]
        }), (e) => e.code === 'MCP_URL_PRIVATE' || e.code === 'MCP_URL_INSECURE');
    });

    test('6. install creates one active version and stores no plaintext secret', async () => {
        const { registry, installer } = services(ctx);
        const out = await installer.analyze({ ownerId: OWNER, manifest: manifest() });
        assert.strictEqual(out.plans.length, 1);
        const plan = out.plans[0];
        assert.ok(plan.approvalHash);
        const analysis = await installer.analyze({ ownerId: OWNER, manifest: manifest() });
        assert.notStrictEqual(plan.planId, analysis.plans[0].planId);
        const server = installer.install(plan.planId, { ownerId: OWNER, approve: true, approvalHash: plan.approvalHash });
        assert.strictEqual(server.status, 'installed');
        assert.strictEqual(server.version, 1);
        const versions = ctx.db.prepare('SELECT * FROM mcp_server_versions WHERE server_id = ?').all(server.serverId);
        assert.strictEqual(versions.length, 1);
        assert.strictEqual(versions[0].status, 'active');
        assert.ok(!JSON.stringify(server).includes('ghp_'));
        assert.strictEqual(registry.list(OWNER).length, 1);
        assert.throws(() => registry.view(server.serverId, OTHER), (e) => e.code === 'NOT_FOUND');
    });

    test('7. plan approval requires the exact review hash and is single-use', async () => {
        const { installer } = services(ctx);
        const out = await installer.analyze({ ownerId: OWNER, manifest: manifest() });
        const plan = out.plans[0];
        assert.throws(() => installer.install(plan.planId, { ownerId: OWNER, approve: true, approvalHash: 'wrong' }), (e) => e.code === 'MCP_PLAN_HASH_MISMATCH');
        installer.install(plan.planId, { ownerId: OWNER, approve: true, approvalHash: plan.approvalHash });
        assert.throws(() => installer.install(plan.planId, { ownerId: OWNER, approve: true, approvalHash: plan.approvalHash }), (e) => e.code === 'CONFLICT');
    });

    test('8. duplicate slug is rejected per scope and workspace scope is owner-scoped', async () => {
        const repos = repositoriesFor(ctx.db);
        const project = repos.projects.ensure({ projectId: 'proj_p8_scope00001', name: 'P8 scope' });
        repos.workspaces.ensure({
            workspaceId: 'ws_p8_fixture', projectId: project.projectId, name: 'P8 ws',
            rootPath: ctx.dir, ownerId: OWNER, sessionId: 'p8-scope'
        });
        const { registry, installer } = services(ctx);
        await install(installer, { scope: { scopeType: 'workspace', workspaceId: 'ws_p8_fixture' } });
        await assert.rejects(() => installer.analyze({
            ownerId: OWNER, manifest: manifest(), scope: { scopeType: 'workspace', workspaceId: 'ws_p8_fixture' }
        }), (e) => e.code === 'CONFLICT');
        assert.strictEqual(registry.list(OWNER, { scopeType: 'workspace', workspaceId: 'ws_p8_fixture' }).length, 1);
    });

    test('9. workspace scan reads comet.integrations.json and bounded README suggestions', async () => {
        const root = fs.mkdtempSync(path.join(os.tmpdir(), 'p8-ws-'));
        fs.writeFileSync(path.join(root, 'comet.integrations.json'), JSON.stringify(manifest()));
        fs.writeFileSync(path.join(root, 'README.md'), '```bash\nnpx -y @example/mcp\n```\n');
        const registry = new RegistryService({ db: ctx.db, workspaceService: fakeWorkspaces(root) });
        const installer = new InstallerService({ db: ctx.db, workspaceService: fakeWorkspaces(root), registry });
        const found = await installer.discover({ ownerId: OWNER, workspaceId: 'ws_p8_fixture' });
        assert.strictEqual(found.sourceKind, 'manifest');
        assert.strictEqual(found.readmeSuggestions.length, 1);
        assert.strictEqual(found.readmeSuggestions[0].trusted, false);
        fs.rmSync(root, { recursive: true, force: true });
    });
});
