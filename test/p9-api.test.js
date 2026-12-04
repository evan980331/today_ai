const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const express = require('express');
const { makeTempDb } = require('./helpers/p15TestDb');
const { repositoriesFor } = require('../src/db/sqliteUnitOfWork');
const { WorkerRegistry } = require('../src/services/worker/workerRegistry');
const { WorkerDriverRegistry } = require('../src/services/worker/driverRegistry');
const { PermissionBroker } = require('../src/services/permissions/broker');
const { VoiceService } = require('../src/services/voice/voiceService');
const { SecretStore } = require('../src/services/mcp/secretStore');
const { RepoBootstrapService } = require('../src/services/repo/bootstrapService');
const { ProjectConfigService } = require('../src/services/repo/projectConfigService');
const { PackageVerifier } = require('../src/services/extensions/packageVerifier');
const { CanonicalEventStream } = require('../src/services/events/canonicalEventStream');
const { createP9WorkersRouter } = require('../src/routes/p9Workers');
const { createVoiceRouter } = require('../src/routes/voice');
const { createReposRouter } = require('../src/routes/repos');
const { createExtensionsRouter } = require('../src/routes/extensions');
const { createWorkerEventsRouter } = require('../src/routes/workerEvents');

const OWNER = 'owner_p9_api';
const POLICY = { ladder: [{ provider: 'local', model: 'test-model' }], fallback: 'deny' };

async function request(base, method, url, { body, owner = OWNER, contentType = 'application/json', raw = null } = {}) {
    const headers = {};
    if (owner) headers['x-owner'] = owner;
    if (raw) {
        headers['content-type'] = contentType;
    } else if (body !== undefined) {
        headers['content-type'] = 'application/json';
    }
    const res = await fetch(`${base}${url}`, {
        method, headers,
        body: raw || (body === undefined ? undefined : JSON.stringify(body))
    });
    const text = await res.text();
    let json;
    try { json = JSON.parse(text); } catch { json = { raw: text }; }
    return { status: res.status, body: json };
}

test.describe('P9.7 API surface', () => {
    let ctx;
    let root;
    let keyDir;
    let server;
    let base;
    let worker;
    let task;
    let stream;
    let bootstraps;

    test.before(async () => {
        ctx = makeTempDb('p9-api');
        root = fs.mkdtempSync(path.join(os.tmpdir(), 'p9-api-ws-'));
        keyDir = fs.mkdtempSync(path.join(os.tmpdir(), 'p9-api-key-'));
        const repos = repositoriesFor(ctx.db);
        const project = repos.projects.ensure({ projectId: 'proj_p9_api_0001', name: 'P9 API' });
        repos.workspaces.ensure({ workspaceId: 'ws_p9_api', projectId: project.projectId, name: 'P9 API', rootPath: root, ownerId: OWNER });
        task = repos.tasks.createRich({ projectId: project.projectId, workspaceId: 'ws_p9_api', ownerId: OWNER, title: 'api task', goal: 'api' });

        const workers = new WorkerRegistry({ db: ctx.db });
        worker = workers.register({
            ownerId: OWNER, name: 'api-driver-worker', runtime: 'fake_runtime',
            modelPolicy: POLICY, toolPermissions: ['write_file'], taskTypes: ['general']
        });
        const drivers = new WorkerDriverRegistry({ db: ctx.db });
        const permissions = new PermissionBroker({ db: ctx.db, workers });
        const voice = new VoiceService({
            db: ctx.db,
            secretStore: new SecretStore({ keyFile: path.join(keyDir, 'key'), env: {} })
        });
        const workspaces = { async getById(id, owner) { return { workspaceId: id, ownerId: owner, rootPath: root }; } };
        bootstraps = new RepoBootstrapService({ db: ctx.db, workspaces });
        const projectConfig = new ProjectConfigService({ db: ctx.db, workspaces });
        const verifier = new PackageVerifier({ db: ctx.db });
        const events = new CanonicalEventStream({ db: ctx.db, logger: null });
        stream = events.open({ ownerId: OWNER, taskId: task.taskId });
        events.append({ streamId: stream.streamId, type: 'run.started', data: { ok: true } });
        events.append({ streamId: stream.streamId, type: 'log', data: { message: 'hello' } });

        const app = express();
        app.use(express.json({ limit: '100kb' }));
        app.use((req, res, next) => { req.user = { username: req.headers['x-owner'] || null }; next(); });
        app.use('/api/orchestrator', createP9WorkersRouter({ drivers, workers, permissions }));
        app.use('/api/orchestrator', createWorkerEventsRouter({ events }));
        app.use('/api', createVoiceRouter({ voice }));
        app.use('/api', createReposRouter({ bootstraps, projectConfig }));
        app.use('/api', createExtensionsRouter({ verifier }));
        app.use((err, req, res, next) => { res.status(err.status || 500).json({ error: err.message, code: err.code }); });
        server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
    });

    test.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        ctx.cleanup();
        fs.rmSync(root, { recursive: true, force: true });
        fs.rmSync(keyDir, { recursive: true, force: true });
    });

    test('1. drivers and probes are owner scoped', async () => {
        const denied = await request(base, 'GET', '/api/orchestrator/drivers', { owner: null });
        assert.strictEqual(denied.status, 401);
        const listed = await request(base, 'GET', '/api/orchestrator/drivers');
        assert.strictEqual(listed.status, 200);
        assert.ok(listed.body.bindings.some((binding) => binding.workerId === worker.workerId));
        const probed = await request(base, 'POST', `/api/orchestrator/workers/${worker.workerId}/probe`, { body: {} });
        assert.strictEqual(probed.status, 200);
        assert.strictEqual(probed.body.probe.available, true);
        const health = await request(base, 'GET', `/api/orchestrator/workers/${worker.workerId}/health`);
        assert.strictEqual(health.status, 200);
        assert.strictEqual(health.body.health[0].status, 'ready');
        const foreign = await request(base, 'POST', `/api/orchestrator/workers/${worker.workerId}/probe`, { body: {}, owner: 'someone_else' });
        assert.strictEqual(foreign.status, 404);
    });

    test('2. canonical events are replayed through JSON for non-SSE clients', async () => {
        const out = await request(base, 'GET', `/api/orchestrator/tasks/${task.taskId}/events?since=1`);
        assert.strictEqual(out.status, 200);
        assert.strictEqual(out.body.events.length, 1);
        assert.strictEqual(out.body.events[0].type, 'log');
        const foreign = await request(base, 'GET', `/api/orchestrator/tasks/${task.taskId}/events`, { owner: 'someone_else' });
        assert.strictEqual(foreign.status, 200);
        assert.strictEqual(foreign.body.events.length, 0);
    });

    test('3. permission pending list and decide endpoint', async () => {
        const auth = new PermissionBroker({ db: ctx.db, workers: new WorkerRegistry({ db: ctx.db }) });
        const decision = await auth.authorize({ ownerId: OWNER, workerId: worker.workerId, toolName: 'write_file', riskLevel: 'write', taskId: task.taskId });
        assert.strictEqual(decision.pending, true);
        const pending = await request(base, 'GET', '/api/orchestrator/permissions?status=pending');
        assert.strictEqual(pending.status, 200);
        assert.ok(pending.body.requests.some((row) => row.requestId === decision.requestId));
        const approved = await request(base, 'POST', `/api/orchestrator/permissions/${decision.requestId}/approve`, { body: { remember: false } });
        assert.strictEqual(approved.status, 200);
        assert.strictEqual(approved.body.request.status, 'approved');
    });

    test('4. voice status, config and raw audio transcription', async () => {
        const status = await request(base, 'GET', '/api/voice/status');
        assert.strictEqual(status.status, 200);
        assert.strictEqual(status.body.provider, 'fake');
        const configured = await request(base, 'PUT', '/api/voice/config', { body: { provider: 'fake', model: 'fake-model', mode: 'dictate' } });
        assert.strictEqual(configured.status, 200);
        const out = await request(base, 'POST', '/api/voice/transcribe', {
            raw: Buffer.from('fake audio bytes'), contentType: 'audio/webm'
        });
        assert.strictEqual(out.status, 200);
        assert.strictEqual(out.body.transcript, 'fake transcript');
        const bad = await request(base, 'POST', '/api/voice/transcribe', { raw: Buffer.from('x'), contentType: 'text/plain' });
        assert.strictEqual(bad.status, 400);
        const unauthorized = await request(base, 'GET', '/api/voice/status', { owner: null });
        assert.strictEqual(unauthorized.status, 401);
    });

    test('5. repo templates, plan/apply hash and config layers', async () => {
        const templates = await request(base, 'GET', '/api/repos/templates');
        assert.strictEqual(templates.status, 200);
        assert.ok(templates.body.templates.some((tpl) => tpl.id === 'agent-ready'));
        const planned = await request(base, 'POST', '/api/repos/bootstrap/plan', {
            body: { workspaceId: 'ws_p9_api', templateId: 'node-service', variables: { projectName: 'API' } }
        });
        assert.strictEqual(planned.status, 201);
        const plan = planned.body.plan;
        const refused = await request(base, 'POST', `/api/repos/bootstraps/${plan.bootstrapId}/apply`, { body: { approvalHash: 'bad' } });
        assert.strictEqual(refused.status, 409);
        const applied = await request(base, 'POST', `/api/repos/bootstraps/${plan.bootstrapId}/apply`, { body: { approvalHash: plan.planHash } });
        assert.strictEqual(applied.status, 200);
        assert.strictEqual(applied.body.bootstrap.status, 'applied');
        const saved = await request(base, 'POST', '/api/repos/config', { body: { workspaceId: 'ws_p9_api', config: { version: 1, voice: { mode: 'task' } } } });
        assert.strictEqual(saved.status, 201);
        const effective = await request(base, 'GET', '/api/repos/config?workspaceId=ws_p9_api');
        assert.strictEqual(effective.status, 200);
        assert.strictEqual(effective.body.config.voice.mode, 'task');
    });

    test('6. extension compatibility and unsigned package verification', async () => {
        const compat = await request(base, 'GET', '/api/extensions/compatibility?version=0.7.0');
        assert.strictEqual(compat.status, 200);
        assert.strictEqual(compat.body.result.status, 'current');
        const old = await request(base, 'GET', '/api/extensions/compatibility?version=0.5.1');
        assert.strictEqual(old.body.result.compatible, false);
        const verified = await request(base, 'POST', '/api/extensions/verify-package', {
            body: { publisher: 'acme', name: 'comet-tools', version: '0.1.0', digest: 'b'.repeat(64) }
        });
        assert.strictEqual(verified.status, 201);
        assert.strictEqual(verified.body.package.status, 'unsigned');
        assert.strictEqual(verified.body.package.trusted, false);
    });
});
