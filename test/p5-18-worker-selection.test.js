// P5.18 — Worker selection, Auto dispatch and the Tasks overview read model.
//
// These tests use the real Worker Registry, Orchestrator, Model Router, engine
// and SQLite store with the Fake Runtime. No model, network or Ollama call is
// made: the goal is the *routing contract* (who is chosen, what is recorded,
// what is refused), not inference quality.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const stellaRouter = require('../src/routes/stella');
const tasksRouter = require('../src/routes/tasks');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { WorkerRegistry } = require('../src/services/worker/workerRegistry');
const { WorkerOrchestrator } = require('../src/services/worker/workerOrchestrator');
const { ModelRouter } = require('../src/services/worker/modelRouter');
const { ModelProfileRegistry, VramBudgetManager, HardwareProfileRegistry } = require('../src/services/memory/hardwareProfile');
const { ModelLifecycleManager } = require('../src/services/memory/modelLifecycle');
const { TaskExecutionEngine } = require('../src/services/engine/taskExecutionEngine');
const { RuntimeRegistry, createFakeRuntime } = require('../src/services/engine/runtimeAdapter');
const { EntryDispatch } = require('../src/services/entry/entryDispatchService');
const { StellaChatService } = require('../src/services/stella/stellaChatService');
const { TaskService } = require('../src/services/taskService');
const { SqliteTaskStore, SqliteWorkspaceStore } = require('../src/services/sqliteStorageAdapters');
const { WorkspaceService } = require('../src/services/workspaceService');
const { WorkspaceRepoService } = require('../src/services/workspaceRepoService');
const { buildTaskOverview, buildTaskSnapshot } = require('../src/services/gateway/gatewayStatus');

const OWNER = 'owner_p518_workers';
const OTHER = 'owner_p518_other';
const PROJECT = 'proj_p518_workers';

const CONFIG = {
    hardwareProfiles: {
        'fake-gpu': { vramTotalMiB: 8192, reservedMiB: 512, safetyMarginMiB: 256 }
    },
    modelProfiles: {
        'fake:general': {
            provider: 'fake', model: 'general', contextLimit: 32000,
            capabilities: { taskTypes: ['general', 'coding'], supportsTools: true }
        }
    }
};

const LADDER = { ladder: [{ provider: 'fake', model: 'general' }] };

function seedTask(db, { ownerId = OWNER, metadata = {}, goal = 'do work' } = {}) {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P5.18' });
        return repos.tasks.createRich({
            projectId: PROJECT,
            ownerId,
            workspaceId: null,
            title: goal.slice(0, 60),
            goal,
            status: 'pending',
            metadata: Object.assign({ prompt: goal, runtime: 'fake_runtime', taskType: 'general' }, metadata)
        });
    }, { db });
}

function setup(ctx) {
    const profiles = new ModelProfileRegistry({ config: CONFIG });
    const hardware = new HardwareProfileRegistry({ config: CONFIG });
    const lifecycle = new ModelLifecycleManager({
        db: ctx.db, profiles, hardware, providers: [],
        vram: new VramBudgetManager({ hardware })
    });
    const router = new ModelRouter({ profiles, lifecycle });
    const engine = new TaskExecutionEngine({
        db: ctx.db,
        runtimes: new RuntimeRegistry([createFakeRuntime({ handler: async () => ({ outcome: 'completed', result: 'ok' }) })]),
        workerId: 'orch_p518',
        retryBackoffMs: 0
    });
    const workers = new WorkerRegistry({ db: ctx.db });
    const alpha = workers.register({
        ownerId: OWNER, name: 'alpha coder', runtime: 'fake_runtime',
        taskTypes: ['*'], capabilities: ['general', 'coding'], toolPermissions: ['*'],
        modelPolicy: LADDER
    });
    const beta = workers.register({
        ownerId: OWNER, name: 'beta generalist', runtime: 'fake_runtime',
        taskTypes: ['general'], capabilities: ['general'], toolPermissions: ['*'],
        modelPolicy: LADDER
    });
    const disabled = workers.register({
        ownerId: OWNER, name: 'retired worker', runtime: 'fake_runtime',
        taskTypes: ['*'], capabilities: ['general'], toolPermissions: ['*'],
        modelPolicy: LADDER, status: 'disabled'
    });
    const orchestrator = new WorkerOrchestrator({
        db: ctx.db, workers, router, lifecycle, engine, profiles,
        logger: { error() {} }
    });
    return { profiles, hardware, lifecycle, router, engine, workers, alpha, beta, disabled, orchestrator };
}

function dispatchRows(db, taskId) {
    return db.prepare('SELECT * FROM worker_dispatches WHERE task_id = ? ORDER BY created_at ASC').all(taskId);
}

test.describe('P5.18 explicit worker selection', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p518w'); });
    test.afterEach(() => ctx.cleanup());

    test('1. a named worker is returned only when it is enabled, owned and compatible', () => {
        const { workers, alpha, beta, disabled } = setup(ctx);
        assert.strictEqual(workers.findForTask(OWNER, { workerId: alpha.workerId }).workerId, alpha.workerId);
        assert.strictEqual(workers.findForTask(OWNER, { workerId: beta.workerId, taskType: 'general' }).workerId, beta.workerId);

        assert.throws(
            () => workers.findForTask(OWNER, { workerId: 'worker_ffffffffffffffffffffffff' }),
            (e) => e.status === 404 && e.code === 'WORKER_NOT_FOUND'
        );
        assert.throws(
            () => workers.findForTask(OTHER, { workerId: alpha.workerId }),
            (e) => e.status === 404 && e.code === 'WORKER_NOT_FOUND',
            'another owner cannot select the worker'
        );
        assert.throws(
            () => workers.findForTask(OWNER, { workerId: disabled.workerId }),
            (e) => e.status === 409 && e.code === 'WORKER_DISABLED'
        );
        assert.throws(
            () => workers.findForTask(OWNER, { workerId: beta.workerId, taskType: 'coding' }),
            (e) => e.status === 409 && e.code === 'WORKER_TASK_TYPE_NOT_ALLOWED'
        );
        assert.throws(
            () => workers.findForTask(OWNER, { workerId: beta.workerId, requiredCapabilities: ['coding'] }),
            (e) => e.status === 409 && e.code === 'WORKER_CAPABILITY_MISSING'
        );
    });

    test('2. auto selection is unchanged when no worker is named', () => {
        const { workers, beta } = setup(ctx);
        const picked = workers.findForTask(OWNER, { taskType: 'general' });
        assert.strictEqual(picked.workerId, beta.workerId, 'the exact task-type match wins over the wildcard');
    });

    test('3. the orchestrator runs the named worker and still routes the model', async () => {
        const { orchestrator, alpha, beta } = setup(ctx);
        const task = seedTask(ctx.db);
        const out = await orchestrator.dispatch({
            taskId: task.taskId, ownerId: OWNER, taskType: 'general', workerId: beta.workerId
        });
        assert.strictEqual(out.status, 'completed');
        assert.strictEqual(out.workerId, beta.workerId);
        assert.deepStrictEqual(out.selection, { mode: 'manual', requestedWorkerId: beta.workerId });
        assert.strictEqual(out.model.profileId, 'fake:general');

        const rows = dispatchRows(ctx.db, task.taskId);
        assert.strictEqual(rows.length, 1);
        assert.strictEqual(rows[0].worker_id, beta.workerId);
        assert.strictEqual(rows[0].model, 'general');
        const reason = JSON.parse(rows[0].reason_json);
        assert.deepStrictEqual(reason.selection, { mode: 'manual', requestedWorkerId: beta.workerId });
        assert.notStrictEqual(rows[0].worker_id, alpha.workerId);
    });

    test('4. an invalid named worker is refused before any dispatch row or task change', async () => {
        const { orchestrator, disabled } = setup(ctx);
        const task = seedTask(ctx.db);
        await assert.rejects(
            () => orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'general', workerId: disabled.workerId }),
            (e) => e.status === 409 && e.code === 'WORKER_DISABLED'
        );
        assert.strictEqual(dispatchRows(ctx.db, task.taskId).length, 0);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'pending');
    });

    test('5. EntryDispatch reuses the Task stored choice and never creates a default worker for it', async () => {
        const { orchestrator, beta } = setup(ctx);
        const task = seedTask(ctx.db, {
            metadata: { workerSelection: { mode: 'manual', workerId: beta.workerId, workerName: 'beta generalist' } }
        });
        const entry = new EntryDispatch({
            db: ctx.db, orchestration: null,
            workers: orchestrator.workers, orchestrator,
            env: { TASK_ENTRY_TASK: 'on' }, autoProvisionWorker: true,
            logger: { error() {} }
        });
        const out = await entry.dispatchTask({ taskId: task.taskId, ownerId: OWNER, wait: true });
        assert.strictEqual(out.status, 'completed');
        assert.strictEqual(out.workerId, beta.workerId);
        assert.deepStrictEqual(out.workerSelection, { mode: 'manual', requestedWorkerId: beta.workerId });
        assert.strictEqual(ctx.db.prepare("SELECT COUNT(*) c FROM workers WHERE name = 'Today AI Default'").get().c, 0);
        assert.strictEqual(dispatchRows(ctx.db, task.taskId)[0].worker_id, beta.workerId);
    });

    test('6. Auto dispatch still provisions the built-in worker when none exists', async () => {
        const task = seedTask(ctx.db);
        const entry = new EntryDispatch({
            db: ctx.db, env: { TASK_ENTRY_TASK: 'on' }, logger: { error() {} }
        });
        const out = await entry.dispatchTask({ taskId: task.taskId, ownerId: OWNER, wait: true });
        assert.strictEqual(out.status, 'completed');
        assert.strictEqual(ctx.db.prepare("SELECT COUNT(*) c FROM workers WHERE name = 'Today AI Default'").get().c, 1);
        const row = dispatchRows(ctx.db, task.taskId)[0];
        assert.deepStrictEqual(JSON.parse(row.reason_json).selection, { mode: 'auto', requestedWorkerId: null });
    });
});

test.describe('P5.18 Stella Chat worker choice and Auto dispatch', () => {
    let ctx;
    let root;
    let previousRoot;
    let workspaceId;
    let chat;
    let dispatches;
    let tasks;
    let workers;
    let alpha;
    let beta;
    let disabled;

    test.beforeEach(async () => {
        ctx = makeTempDb('p518chat');
        root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-p518-')));
        previousRoot = process.env.WORKSPACE_ROOT;
        process.env.WORKSPACE_ROOT = root;
        const repoService = new WorkspaceRepoService({ db: ctx.db, logger: { warn() {} } });
        workspaceId = (await repoService.provisionProject({ ownerId: OWNER, name: 'P5.18 Project' })).workspaceId;
        const wsService = new WorkspaceService(new SqliteWorkspaceStore(ctx.db));
        tasks = new TaskService(new SqliteTaskStore(ctx.db), wsService);
        ({ workers, alpha, beta, disabled } = setup(ctx));
        dispatches = [];
        chat = new StellaChatService({
            db: ctx.db,
            workspaces: wsService,
            tasks,
            workers,
            dispatch: {
                dispatchTask: async (input) => {
                    dispatches.push(input);
                    return { status: 'queued', workerId: input.workerId || alpha.workerId };
                }
            },
            logger: { warn() {} }
        });
    });

    test.afterEach(() => {
        if (previousRoot === undefined) delete process.env.WORKSPACE_ROOT;
        else process.env.WORKSPACE_ROOT = previousRoot;
        ctx.cleanup();
        try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
    });

    test('7. Auto mode creates the task and dispatches it in one step', async () => {
        const out = await chat.chat({
            ownerId: OWNER, message: '建立任務：整理 README', workspaceId, workerMode: 'auto'
        });
        assert.strictEqual(out.reply.intent, 'create_task');
        assert.match(out.reply.text, /派遣模式：Auto/);
        assert.strictEqual(dispatches.length, 1);
        assert.strictEqual(dispatches[0].workerId, null);
        assert.strictEqual(dispatches[0].wait, false);
        assert.ok(out.reply.actions.some((a) => a.type === 'open_task'));
        assert.ok(!out.reply.actions.some((a) => a.type === 'dispatch_task'), 'no manual dispatch step in Auto mode');
        const task = await tasks.getTask(dispatches[0].taskId, OWNER);
        assert.deepStrictEqual(task.metadata.workerSelection, { mode: 'auto', workerId: null, workerName: null });
    });

    test('8. a named worker is validated, stored and used for the dispatch', async () => {
        const out = await chat.chat({
            ownerId: OWNER, message: '建立任務：修正登入', workspaceId,
            workerMode: 'manual', workerId: beta.workerId
        });
        assert.match(out.reply.text, /指定 Worker「beta generalist」/);
        assert.strictEqual(dispatches.length, 1);
        assert.strictEqual(dispatches[0].workerId, beta.workerId);
        const task = await tasks.getTask(dispatches[0].taskId, OWNER);
        assert.strictEqual(task.metadata.workerSelection.mode, 'manual');
        assert.strictEqual(task.metadata.workerSelection.workerId, beta.workerId);
        assert.strictEqual(task.metadata.workerSelection.workerName, 'beta generalist');
    });

    test('9. an unknown or disabled worker is explained and creates no Task', async () => {
        const before = ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c;
        const missing = await chat.chat({
            ownerId: OWNER, message: '建立任務：不會成立', workspaceId,
            workerMode: 'manual', workerId: 'worker_ffffffffffffffffffffffff'
        });
        assert.strictEqual(missing.reply.intent, 'create_task');
        assert.match(missing.reply.text, /無法使用指定的 Worker/);
        assert.match(missing.reply.text, /WORKER_NOT_FOUND/);
        assert.strictEqual(dispatches.length, 0);

        const retired = await chat.chat({
            ownerId: OWNER, message: '建立任務：也不會成立', workspaceId,
            workerMode: 'manual', workerId: disabled.workerId
        });
        assert.match(retired.reply.text, /WORKER_DISABLED/);
        assert.strictEqual(dispatches.length, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, before);
    });

    test('10. manual mode without a workerId is refused instead of falling back to Auto', async () => {
        const out = await chat.chat({
            ownerId: OWNER, message: '建立任務：沒有指定', workspaceId, workerMode: 'manual', workerId: null
        });
        assert.match(out.reply.text, /STELLA_WORKER_REQUIRED/);
        assert.strictEqual(dispatches.length, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
    });

    test('11. a dispatch failure keeps the task and reports an actionable reason', async () => {
        chat.dispatch = {
            dispatchTask: async () => ({ status: 'blocked', reason: 'no_eligible_model' })
        };
        const out = await chat.chat({ ownerId: OWNER, message: '建立任務：被政策擋下', workspaceId });
        assert.match(out.reply.text, /派遣未完成/);
        assert.ok(out.reply.actions.some((a) => a.type === 'dispatch_task'), 'the user can retry the dispatch');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 1);
    });
});

async function startApp(db, stella) {
    const app = express();
    app.use(express.json());
    app.use((req, res, next) => { req.user = { username: OWNER }; next(); });
    app.set('sqliteDb', db);
    app.set('stellaChatService', stella);
    app.use('/api', stellaRouter);
    app.use('/api', tasksRouter);
    const server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const call = async (method, p, body) => {
        const res = await fetch(`http://127.0.0.1:${port}${p}`, {
            method,
            headers: {
                accept: 'application/json',
                ...(body ? { 'content-type': 'application/json' } : {})
            },
            body: body ? JSON.stringify(body) : undefined
        });
        return { status: res.status, body: await res.json().catch(() => null) };
    };
    return { server, call };
}

test.describe('P5.18 Tasks overview read model', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p518overview'); });
    test.afterEach(() => ctx.cleanup());

    test('12. pending, dispatched and running tasks are distinguishable', async () => {
        const { orchestrator, beta, workers } = setup(ctx);
        const pending = seedTask(ctx.db, { goal: 'never dispatched' });
        const queued = seedTask(ctx.db, { goal: 'dispatched' });
        const done = seedTask(ctx.db, { goal: 'finished' });

        const out = await orchestrator.dispatch({
            taskId: queued.taskId, ownerId: OWNER, taskType: 'general', workerId: beta.workerId
        });
        assert.strictEqual(out.status, 'completed');
        ctx.db.prepare("UPDATE tasks SET status = 'running' WHERE task_id = ?").run(done.taskId);

        const overview = buildTaskOverview({ db: ctx.db, ownerId: OWNER, limit: 20 });
        const byId = new Map(overview.tasks.map((t) => [t.taskId, t]));

        const p = byId.get(pending.taskId);
        assert.strictEqual(p.status, 'pending');
        assert.strictEqual(p.worker, null);
        assert.strictEqual(p.dispatch, null);
        assert.deepStrictEqual(p.selection, { mode: 'auto', workerId: null });

        const q = byId.get(queued.taskId);
        assert.strictEqual(q.worker.workerId, beta.workerId);
        assert.strictEqual(q.worker.name, 'beta generalist');
        assert.strictEqual(q.model, 'general');
        assert.strictEqual(q.dispatch.status, 'completed');
        assert.deepStrictEqual(q.selection, { mode: 'manual', requestedWorkerId: beta.workerId });

        assert.strictEqual(byId.get(done.taskId).status, 'running');
        assert.strictEqual(workers.list(OWNER).length, 3);
        assert.strictEqual(overview.tasks.length, 3);
    });

    test('13. the overview is owner-scoped and the snapshot exposes selection + worker name', async () => {
        const { orchestrator, beta } = setup(ctx);
        const task = seedTask(ctx.db);
        await orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'general' });
        assert.strictEqual(buildTaskOverview({ db: ctx.db, ownerId: OTHER }).tasks.length, 0);
        const snapshot = buildTaskSnapshot({ db: ctx.db, taskId: task.taskId, ownerId: OWNER });
        assert.strictEqual(snapshot.workerId, beta.workerId);
        assert.strictEqual(snapshot.workerName, 'beta generalist');
        assert.deepStrictEqual(snapshot.workerSelection, { mode: 'auto', requestedWorkerId: null });
    });

    test('15. GET /api/tasks/overview returns stages data and validates limit', async () => {
        const { orchestrator, beta } = setup(ctx);
        const task = seedTask(ctx.db);
        await orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'general', workerId: beta.workerId });
        const { server, call } = await startApp(ctx.db, null);
        try {
            const out = await call('GET', '/api/tasks/overview?limit=10');
            assert.strictEqual(out.status, 200, JSON.stringify(out.body));
            const row = out.body.tasks.find((t) => t.taskId === task.taskId);
            assert.strictEqual(row.worker.name, 'beta generalist');
            assert.deepStrictEqual(row.selection, { mode: 'manual', requestedWorkerId: beta.workerId });
            assert.strictEqual((await call('GET', '/api/tasks/overview?limit=0')).status, 400);
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    test('16. POST /api/stella/chat carries workerMode/workerId and refuses manual without an id', async () => {
        setup(ctx);
        const wsService = new WorkspaceService(new SqliteWorkspaceStore(ctx.db));
        const tasks = new TaskService(new SqliteTaskStore(ctx.db), wsService);
        const workspaces = new WorkspaceRepoService({ db: ctx.db, logger: { warn() {} } });
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-p518-http-')));
        const previousRoot = process.env.WORKSPACE_ROOT;
        process.env.WORKSPACE_ROOT = root;
        const calls = [];
        const chat = new StellaChatService({
            db: ctx.db,
            workspaces: wsService,
            tasks,
            dispatch: { dispatchTask: async (input) => { calls.push(input); return { status: 'scheduled' }; } },
            logger: { warn() {} }
        });
        const { server, call } = await startApp(ctx.db, chat);
        try {
            const workspaceId = (await workspaces.provisionProject({ ownerId: OWNER, name: 'HTTP' })).workspaceId;
            const missing = await call('POST', '/api/stella/chat', {
                message: '建立任務：沒有 Worker', workspaceId, workerMode: 'manual'
            });
            assert.strictEqual(missing.status, 400);
            assert.strictEqual(missing.body.code, 'STELLA_WORKER_REQUIRED');
            assert.strictEqual(calls.length, 0);

            const worker = ctx.db.prepare("SELECT worker_id FROM workers WHERE name = 'beta generalist'").get();
            const ok = await call('POST', '/api/stella/chat', {
                message: '建立任務：指定 Worker', workspaceId, workerMode: 'manual', workerId: worker.worker_id
            });
            assert.strictEqual(ok.status, 200, JSON.stringify(ok.body));
            assert.match(ok.body.reply.text, /指定 Worker「beta generalist」/);
            assert.strictEqual(calls.length, 1);
            assert.strictEqual(calls[0].workerId, worker.worker_id);
        } finally {
            await new Promise((resolve) => server.close(resolve));
            if (previousRoot === undefined) delete process.env.WORKSPACE_ROOT;
            else process.env.WORKSPACE_ROOT = previousRoot;
            try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
        }
    });

    test('14. Task creation rejects non-object metadata but accepts a bounded object', async () => {
        const wsService = new WorkspaceService(new SqliteWorkspaceStore(ctx.db));
        const tasks = new TaskService(new SqliteTaskStore(ctx.db), wsService);
        const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'comet-p518-meta-')));
        const previousRoot = process.env.WORKSPACE_ROOT;
        process.env.WORKSPACE_ROOT = root;
        try {
            const workspaceId = (await new WorkspaceRepoService({ db: ctx.db }).provisionProject({ ownerId: OWNER, name: 'Meta' })).workspaceId;
            await assert.rejects(
                () => tasks.createTask({
                    ownerId: OWNER, conversationId: 'conversation-meta', workspaceId,
                    title: 'x', goal: 'y', metadata: ['nope']
                }),
                (e) => e.status === 400 && e.code === 'TASK_INVALID'
            );
            const task = await tasks.createTask({
                ownerId: OWNER, conversationId: 'conversation-meta', workspaceId,
                title: 'x', goal: 'y',
                metadata: { workerSelection: { mode: 'auto', workerId: null, workerName: null } }
            });
            assert.strictEqual(task.metadata.workerSelection.mode, 'auto');
            assert.strictEqual((await tasks.getTask(task.taskId, OWNER)).metadata.workerSelection.mode, 'auto');
        } finally {
            if (previousRoot === undefined) delete process.env.WORKSPACE_ROOT;
            else process.env.WORKSPACE_ROOT = previousRoot;
            try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
        }
    });
});
