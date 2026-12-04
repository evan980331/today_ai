// P4: worker registry + orchestrator HTTP surface (owner comes from the session).
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const express = require('express');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const workersRouter = require('../src/routes/workerRegistry');
const { WorkerRegistry } = require('../src/services/worker/workerRegistry');
const { ModelRouter } = require('../src/services/worker/modelRouter');
const { WorkerOrchestrator } = require('../src/services/worker/workerOrchestrator');
const { ModelProfileRegistry, VramBudgetManager, HardwareProfileRegistry } = require('../src/services/memory/hardwareProfile');
const { ModelLifecycleManager } = require('../src/services/memory/modelLifecycle');
const { TaskExecutionEngine } = require('../src/services/engine/taskExecutionEngine');
const { RuntimeRegistry, createFakeRuntime } = require('../src/services/engine/runtimeAdapter');

const OWNER = 'owner_p4_api';
const PROJECT = 'proj_p4_api';
const CONFIG = {
    modelProfiles: {
        'fake:tiny': { provider: 'fake', model: 'tiny', contextLimit: 4096, capabilities: { taskTypes: ['coding'], supportsTools: true } }
    }
};

let ctx;
let server;
let baseUrl;

function seedTask() {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P4 api' });
        return repos.tasks.createRich({
            projectId: PROJECT, ownerId: OWNER, title: 'api task', goal: 'run through api',
            status: 'pending', metadata: { prompt: 'run through api', runtime: 'fake_runtime' }
        });
    }, { db: ctx.db });
}

async function call(method, path, body) {
    const res = await fetch(baseUrl + path, {
        method,
        headers: { 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: res.status, body: await res.json() };
}

test.describe('P4 worker API', () => {
    test.before(async () => {
        ctx = makeTempDb('p4api');
        const profiles = new ModelProfileRegistry({ config: CONFIG });
        const hardware = new HardwareProfileRegistry({ config: CONFIG });
        const lifecycle = new ModelLifecycleManager({
            db: ctx.db, profiles, hardware, providers: [],
            vram: new VramBudgetManager({ hardware })
        });
        const registry = new WorkerRegistry({ db: ctx.db });
        const engine = new TaskExecutionEngine({
            db: ctx.db,
            runtimes: new RuntimeRegistry([createFakeRuntime({ handler: async () => ({ outcome: 'completed', result: 'ok' }) })]),
            workerId: 'api_test',
            retryBackoffMs: 0
        });
        const orchestrator = new WorkerOrchestrator({
            db: ctx.db, workers: registry, router: new ModelRouter({ profiles, lifecycle }),
            lifecycle, engine, profiles, logger: { error() {} }
        });

        const app = express();
        app.use(express.json());
        app.use((req, res, next) => { req.user = { username: OWNER }; next(); });
        app.set('workerRegistry', registry);
        app.set('workerOrchestrator', orchestrator);
        app.use('/api/orchestrator', workersRouter);
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    test.after(async () => {
        await new Promise((resolve) => server.close(resolve));
        ctx.cleanup();
    });

    test('1. register, list, patch and disable a worker over HTTP', async () => {
        const created = await call('POST', '/api/orchestrator/workers', {
            name: 'api coder', runtime: 'fake_runtime', taskTypes: ['coding'],
            modelPolicy: { ladder: [{ provider: 'fake', model: 'tiny' }] }
        });
        assert.strictEqual(created.status, 201);
        const workerId = created.body.worker.workerId;
        assert.ok(workerId);

        const listed = await call('GET', '/api/orchestrator/workers');
        assert.strictEqual(listed.status, 200);
        assert.strictEqual(listed.body.workers.length, 1);

        const patched = await call('PATCH', `/api/orchestrator/workers/${workerId}`, { description: 'updated' });
        assert.strictEqual(patched.status, 200);
        assert.strictEqual(patched.body.worker.description, 'updated');

        const versions = await call('GET', `/api/orchestrator/workers/${workerId}/versions`);
        assert.strictEqual(versions.status, 200);
        assert.strictEqual(versions.body.versions.length, 2);

        const disabled = await call('POST', `/api/orchestrator/workers/${workerId}/disable`);
        assert.strictEqual(disabled.status, 200);
        assert.strictEqual(disabled.body.worker.status, 'disabled');
    });

    test('2. rejects unauthenticated requests', async () => {
        const app = express();
        app.use(express.json());
        app.use('/api/orchestrator', workersRouter);
        const bare = http.createServer(app);
        await new Promise((resolve) => bare.listen(0, '127.0.0.1', resolve));
        const res = await fetch(`http://127.0.0.1:${bare.address().port}/api/orchestrator/workers`);
        assert.strictEqual(res.status, 401);
        await new Promise((resolve) => bare.close(resolve));
    });

    test('3. orchestrates a task through the registry with the routed model', async () => {
        const created = await call('POST', '/api/orchestrator/workers', {
            name: 'runner', runtime: 'fake_runtime', taskTypes: ['coding'],
            modelPolicy: { ladder: [{ provider: 'fake', model: 'tiny' }] }
        });
        assert.strictEqual(created.status, 201);
        const task = seedTask();
        const out = await call('POST', `/api/orchestrator/tasks/${task.taskId}/orchestrate`, { taskType: 'coding', wait: true });
        assert.strictEqual(out.status, 200);
        assert.strictEqual(out.body.status, 'completed');
        assert.strictEqual(out.body.model.profileId, 'fake:tiny');
        assert.strictEqual(out.body.evaluation.nextAction, 'complete');
    });

    test('4. reports an unknown task as not found', async () => {
        const out = await call('POST', '/api/orchestrator/tasks/task_missing/orchestrate', { taskType: 'coding' });
        assert.strictEqual(out.status, 404);
        assert.strictEqual(out.body.code, 'NOT_FOUND');
    });
});
