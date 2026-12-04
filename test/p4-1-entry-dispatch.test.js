// P4.1: unified entry dispatch — per-entry modes, shadow safety, fallback and
// single-execution guarantees. Every test uses an isolated temp SQLite DB.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const express = require('express');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { EntryDispatch, modeFor } = require('../src/services/entry/entryDispatchService');
const { EngineDispatch } = require('../src/services/engine/engineDispatch');

const OWNER = 'owner_p41';
const PROJECT = 'proj_p41';
const WORKSPACE = 'ws_p41';

function ensureWorkspace(db) {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P4.1' });
        if (repos.workspaces.getById(WORKSPACE)) return repos.workspaces.getById(WORKSPACE);
        return repos.workspaces.create({
            workspaceId: WORKSPACE, projectId: PROJECT, name: 'P4.1 workspace',
            rootPath: 'D:\\tmp\\p41', ownerId: OWNER
        });
    }, { db });
}

function seedTask(db, { status = 'pending', metadata = {} } = {}) {
    ensureWorkspace(db);
    return withUnitOfWork((repos) => {
        return repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId: PROJECT,
            ownerId: OWNER,
            title: 'Entry dispatch',
            goal: 'run through the unified entry',
            status,
            metadata: { prompt: 'run through the unified entry', runtime: 'fake_runtime', ...metadata }
        });
    }, { db });
}

function entryFor(ctx, env) {
    return new EntryDispatch({ db: ctx.db, env, logger: { error() {} } });
}

test.describe('P4.1 unified entry dispatch', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p41'); });
    test.afterEach(() => ctx.cleanup());

    test('1. entry flags are independent and default to off', () => {
        assert.strictEqual(modeFor('chat', {}), 'off');
        assert.strictEqual(modeFor('task', {}), 'off');
        assert.strictEqual(modeFor('plan', {}), 'off');
        assert.strictEqual(modeFor('chat', { TASK_ENTRY_CHAT: 'shadow' }), 'shadow');
        assert.strictEqual(modeFor('task', { TASK_ENTRY_TASK: 'on' }), 'on');
        assert.strictEqual(modeFor('plan', { TASK_ENTRY_PLAN: 'ON' }), 'on');
        // Task keeps the P2 global flag as a compatibility alias.
        assert.strictEqual(modeFor('task', { TASK_ENGINE_DISPATCH: 'shadow' }), 'shadow');
        // Chat/plan never inherit the global task flag.
        assert.strictEqual(modeFor('chat', { TASK_ENGINE_DISPATCH: 'on' }), 'off');
        assert.strictEqual(modeFor('plan', { TASK_ENGINE_DISPATCH: 'on' }), 'off');
        assert.strictEqual(modeFor('chat', { TASK_ENTRY_CHAT: 'nonsense' }), 'off');
    });

    test('2. chat on completes through orchestrator/engine and preserves result shape', async () => {
        ensureWorkspace(ctx.db);
        const entry = entryFor(ctx, { TASK_ENTRY_CHAT: 'on' });
        const out = await entry.dispatchChat({
            ownerId: OWNER,
            projectId: PROJECT,
            prompt: 'hello unified entry',
            sessionId: crypto.randomUUID(),
            workspaceId: WORKSPACE
        });
        assert.strictEqual(out.path, 'engine');
        assert.strictEqual(out.mode, 'on');
        assert.ok(out.taskId.startsWith('task_'));
        assert.match(out.result, /fake runtime completed/);
        assert.ok(Array.isArray(out.mcpTools));
        const task = ctx.db.prepare('SELECT project_id, workspace_id, status, result_summary AS result FROM tasks WHERE task_id = ?').get(out.taskId);
        assert.strictEqual(task.project_id, PROJECT);
        assert.strictEqual(task.workspace_id, WORKSPACE);
        assert.strictEqual(task.status, 'completed');
        assert.match(task.result, /fake runtime completed/);
    });

    test('3. chat off and shadow never create a Task', async () => {
        const off = await entryFor(ctx, {}).dispatchChat({
            ownerId: OWNER, prompt: 'hi', sessionId: crypto.randomUUID(), workspaceId: WORKSPACE
        });
        assert.strictEqual(off.path, 'legacy');
        const shadow = await entryFor(ctx, { TASK_ENTRY_CHAT: 'shadow' }).dispatchChat({
            ownerId: OWNER, prompt: 'hi', sessionId: crypto.randomUUID(), workspaceId: WORKSPACE
        });
        assert.strictEqual(shadow.path, 'legacy');
        assert.strictEqual(shadow.mode, 'shadow');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs').get().c, 0);
    });

    test('4. chat without a workspace falls back safely before creating anything', async () => {
        const out = await entryFor(ctx, { TASK_ENTRY_CHAT: 'on' }).dispatchChat({
            ownerId: OWNER, prompt: 'hi', sessionId: crypto.randomUUID()
        });
        assert.strictEqual(out.path, 'legacy');
        assert.strictEqual(out.fallbackSafe, true);
        assert.strictEqual(out.reason, 'chat_workspace_required');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
    });

    test('5. task on dispatches and executes exactly once', async () => {
        const task = seedTask(ctx.db);
        const out = await entryFor(ctx, { TASK_ENTRY_TASK: 'on' }).dispatchTask({
            taskId: task.taskId, ownerId: OWNER, wait: true
        });
        assert.strictEqual(out.engine, true);
        assert.strictEqual(out.executed.outcome, 'completed');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'completed');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs WHERE task_id = ?').get(task.taskId).c, 1);
    });

    test('6. concurrent dispatch of the same task never runs twice', async () => {
        const task = seedTask(ctx.db);
        const entry = entryFor(ctx, { TASK_ENTRY_TASK: 'on' });
        const [a, b] = await Promise.all([
            entry.dispatchTask({ taskId: task.taskId, ownerId: OWNER, wait: true }),
            entry.dispatchTask({ taskId: task.taskId, ownerId: OWNER, wait: true })
        ]);
        const completed = [a, b].filter((out) => out.executed && out.executed.outcome === 'completed');
        assert.strictEqual(completed.length, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs WHERE task_id = ?').get(task.taskId).c, 1);
    });

    test('7. an already queued task is deduped without a second attempt', async () => {
        const task = seedTask(ctx.db);
        const entry = entryFor(ctx, { TASK_ENTRY_TASK: 'on' });
        entry.ensureDefaultWorker(OWNER);
        await entry.dispatchTask({ taskId: task.taskId, ownerId: OWNER, wait: false });
        const second = await entry.dispatchTask({ taskId: task.taskId, ownerId: OWNER, wait: false });
        assert.strictEqual(second.deduped, true);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_queue WHERE task_id = ?').get(task.taskId).c, 1);
    });

    test('8. task shadow compares without queueing, running or changing status', async () => {
        const task = seedTask(ctx.db);
        const out = await entryFor(ctx, { TASK_ENTRY_TASK: 'shadow' }).dispatchTask({
            taskId: task.taskId, ownerId: OWNER, wait: true
        });
        assert.strictEqual(out.engine, false);
        assert.strictEqual(out.mode, 'shadow');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_queue').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'pending');
        assert.strictEqual(ctx.db.prepare("SELECT COUNT(*) c FROM task_events WHERE event_type='entry_shadow_compared'").get().c, 1);
    });

    test('9. task off preserves the injected EngineDispatch behaviour', async () => {
        const task = seedTask(ctx.db);
        const engineDispatch = new EngineDispatch({ db: ctx.db, mode: 'off' });
        const out = await entryFor(ctx, {}).dispatchTask({
            taskId: task.taskId, ownerId: OWNER
        });
        assert.strictEqual(out.mode, 'off');
        assert.strictEqual(out.reason, 'entry_task_disabled');
        const viaInjected = await new EntryDispatch({ db: ctx.db, env: {}, engineDispatch })
            .dispatchTask({ taskId: task.taskId, ownerId: OWNER });
        assert.strictEqual(viaInjected.engine, false);
        assert.strictEqual(viaInjected.reason, 'engine_dispatch_disabled');
    });

    test('10. plan on routes and stamps the task without creating an engine queue row', async () => {
        const task = seedTask(ctx.db, { status: 'running', metadata: { prompt: 'plan work' } });
        const out = await entryFor(ctx, { TASK_ENTRY_PLAN: 'on' }).preparePlan({
            taskId: task.taskId, ownerId: OWNER, phase: 'start'
        });
        assert.strictEqual(out.path, 'background_execution');
        assert.strictEqual(out.routed, true);
        const metadata = JSON.parse(ctx.db.prepare('SELECT metadata_json FROM tasks WHERE task_id = ?').get(task.taskId).metadata_json);
        assert.ok(metadata.workerId);
        assert.ok(metadata.model);
        assert.strictEqual(metadata.runtime, 'fake_runtime');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM worker_dispatches WHERE task_id = ?').get(task.taskId).c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_queue WHERE task_id = ?').get(task.taskId).c, 0);
    });

    test('11. plan shadow is read-only; plan off is untouched', async () => {
        const task = seedTask(ctx.db, { status: 'running' });
        const off = await entryFor(ctx, {}).preparePlan({ taskId: task.taskId, ownerId: OWNER });
        assert.strictEqual(off.routed, false);
        const shadow = await entryFor(ctx, { TASK_ENTRY_PLAN: 'shadow' }).preparePlan({
            taskId: task.taskId, ownerId: OWNER, phase: 'start'
        });
        assert.strictEqual(shadow.routed, false);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM worker_dispatches').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_queue').get().c, 0);
        assert.strictEqual(ctx.db.prepare("SELECT COUNT(*) c FROM task_events WHERE event_type='entry_shadow_compared'").get().c, 1);
        const metadata = JSON.parse(ctx.db.prepare('SELECT metadata_json FROM tasks WHERE task_id = ?').get(task.taskId).metadata_json);
        assert.strictEqual(metadata.workerId || null, null);
    });

    test('12. parallel tasks on the same entry do not share runs or results', async () => {
        const a = seedTask(ctx.db);
        const b = seedTask(ctx.db);
        const entry = entryFor(ctx, { TASK_ENTRY_TASK: 'on' });
        const [ra, rb] = await Promise.all([
            entry.dispatchTask({ taskId: a.taskId, ownerId: OWNER, wait: true }),
            entry.dispatchTask({ taskId: b.taskId, ownerId: OWNER, wait: true })
        ]);
        assert.strictEqual(ra.executed.outcome, 'completed');
        assert.strictEqual(rb.executed.outcome, 'completed');
        assert.notStrictEqual(ra.executed.runId || ra.dispatch.dispatchId, rb.dispatch.dispatchId);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs WHERE task_id = ?').get(a.taskId).c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs WHERE task_id = ?').get(b.taskId).c, 1);
    });

    test('13. HTTP chat uses the injected entry and keeps the legacy response contract', async () => {
        ensureWorkspace(ctx.db);
        const entry = entryFor(ctx, { TASK_ENTRY_CHAT: 'on' });
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => { req.user = { username: OWNER }; next(); });
        app.set('entryDispatch', entry);
        app.use('/api', require('../src/routes/chat'));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        const port = server.address().port;
        try {
            const res = await fetch(`http://127.0.0.1:${port}/api/chat`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ prompt: 'hello over http', workspaceId: WORKSPACE })
            });
            assert.strictEqual(res.status, 200);
            const body = await res.json();
            assert.ok(body.sessionId);
            assert.strictEqual(body.entryPath, 'engine');
            assert.strictEqual(body.entryMode, 'on');
            assert.match(body.result, /fake runtime completed/);
            assert.ok(Array.isArray(body.mcpTools));
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });

    test('14. a non-retryable worker failure settles the task without a second attempt', async () => {
        const task = seedTask(ctx.db);
        const { TaskExecutionEngine } = require('../src/services/engine/taskExecutionEngine');
        const { RuntimeRegistry, createFakeRuntime, RuntimeError } = require('../src/services/engine/runtimeAdapter');
        const { WorkerOrchestrator } = require('../src/services/worker/workerOrchestrator');
        const engine = new TaskExecutionEngine({
            db: ctx.db,
            runtimes: new RuntimeRegistry([createFakeRuntime({
                handler: async () => { throw new RuntimeError('RUNTIME_FAILED', 'boom', { retryable: false }); }
            })]),
            workerId: 'entry_fail_worker'
        });
        const entry = new EntryDispatch({
            db: ctx.db,
            env: { TASK_ENTRY_TASK: 'on' },
            orchestrator: new WorkerOrchestrator({ db: ctx.db, engine }),
            logger: { error() {} }
        });
        const out = await entry.dispatchTask({ taskId: task.taskId, ownerId: OWNER, wait: true });
        assert.strictEqual(out.executed.outcome, 'failed');
        assert.strictEqual(out.dispatch.evaluation.nextAction, 'escalate');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'failed');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs WHERE task_id = ?').get(task.taskId).c, 1);
    });

    test('15. the unified entry and a direct orchestrator dispatch share one execution', async () => {
        const task = seedTask(ctx.db);
        const entry = entryFor(ctx, { TASK_ENTRY_TASK: 'on' });
        const orchestrator = entry._orchestratorInstance();
        const [viaEntry, viaOrchestrator] = await Promise.all([
            entry.dispatchTask({ taskId: task.taskId, ownerId: OWNER, wait: true }),
            orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'general', wait: true })
        ]);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs WHERE task_id = ?').get(task.taskId).c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'completed');
        assert.ok(viaEntry.engine === true);
        assert.ok(['completed', 'failed', 'queued'].includes(viaOrchestrator.status));
    });

    test('16. HTTP task dispatch uses the injected unified entry and keeps the response shape', async () => {
        const task = seedTask(ctx.db);
        const entry = entryFor(ctx, { TASK_ENTRY_TASK: 'on' });
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => { req.user = { username: OWNER }; next(); });
        app.set('entryDispatch', entry);
        app.use('/api', require('../src/routes/tasks'));
        const server = app.listen(0, '127.0.0.1');
        await new Promise((resolve) => server.once('listening', resolve));
        const port = server.address().port;
        try {
            const res = await fetch(`http://127.0.0.1:${port}/api/tasks/${task.taskId}/dispatch`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ wait: true })
            });
            assert.strictEqual(res.status, 200);
            const body = await res.json();
            assert.strictEqual(body.engine, true);
            assert.strictEqual(body.executed.outcome, 'completed');
            assert.strictEqual(body.path, 'orchestrator');
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });
});
