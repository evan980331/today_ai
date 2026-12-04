// P3.1: HTTP dispatch boundaries between legacy paths, plan executions and P2.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { EngineDispatch } = require('../src/services/engine/engineDispatch');
const { TaskExecutionEngine } = require('../src/services/engine/taskExecutionEngine');
const { RuntimeRegistry, createFakeRuntime } = require('../src/services/engine/runtimeAdapter');

const OWNER = 'owner_dispatch';
const PROJECT = 'proj_dispatch';

function seed(db, metadata = {}) {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'Dispatch project' });
        return repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId: PROJECT, ownerId: OWNER, title: 'Dispatch task', goal: 'do the thing',
            status: 'pending', metadata: Object.assign({ prompt: 'do the thing', runtime: 'fake_runtime' }, metadata)
        });
    }, { db });
}

function dispatcherFor(db, mode, opts = {}) {
    let calls = 0;
    const engine = new TaskExecutionEngine({
        db,
        runtimes: new RuntimeRegistry([createFakeRuntime({
            handler: async () => { calls += 1; return { outcome: 'completed', result: 'ok' }; }
        })]),
        workerId: 'http_engine_worker',
        retryBackoffMs: 0
    });
    return {
        calls: () => calls,
        dispatch: new EngineDispatch({ db, engine, mode, logger: { error() {} } })
    };
}

function counts(db) {
    return {
        queue: db.prepare('SELECT COUNT(*) c FROM task_queue').get().c,
        runs: db.prepare('SELECT COUNT(*) c FROM task_runs').get().c,
        checkpoints: db.prepare('SELECT COUNT(*) c FROM agent_checkpoints').get().c,
        memories: db.prepare('SELECT COUNT(*) c FROM memory_entries').get().c
    };
}

test.describe('P3.1 dispatch boundaries', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p3disp'); });
    test.afterEach(() => ctx.cleanup());

    test('1. off mode never touches durable state', async () => {
        const task = seed(ctx.db);
        const { dispatch, calls } = dispatcherFor(ctx.db, 'off');
        const out = await dispatch.dispatch({ taskId: task.taskId, ownerId: OWNER, wait: true });
        assert.strictEqual(out.engine, false);
        assert.strictEqual(out.mode, 'off');
        assert.deepStrictEqual(counts(ctx.db), { queue: 0, runs: 0, checkpoints: 0, memories: 0 });
        assert.strictEqual(calls(), 0);
    });

    test('2. shadow mode compares but never executes or enqueues', async () => {
        const task = seed(ctx.db);
        const { dispatch, calls } = dispatcherFor(ctx.db, 'shadow');
        const out = await dispatch.dispatch({ taskId: task.taskId, ownerId: OWNER, wait: true });
        assert.strictEqual(out.mode, 'shadow');
        assert.strictEqual(out.engine, false);
        assert.strictEqual(out.comparison.engine.queueStatus, null);
        assert.deepStrictEqual(counts(ctx.db), { queue: 0, runs: 0, checkpoints: 0, memories: 0 });
        assert.strictEqual(calls(), 0);
        const events = ctx.db.prepare('SELECT event_type FROM task_events WHERE task_id = ?').all(task.taskId);
        assert.strictEqual(events.length, 1);
        assert.strictEqual(events[0].event_type, 'engine_shadow_compared');
    });

    test('3. on mode enqueues once and executes through the engine', async () => {
        const task = seed(ctx.db);
        const { dispatch, calls } = dispatcherFor(ctx.db, 'on');
        const out = await dispatch.dispatch({ taskId: task.taskId, ownerId: OWNER, wait: true });
        assert.strictEqual(out.engine, true);
        assert.strictEqual(out.executed.outcome, 'completed');
        assert.strictEqual(calls(), 1);
        const row = ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId);
        assert.strictEqual(row.status, 'completed');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM task_queue WHERE task_id = ?').get(task.taskId).status, 'completed');
    });

    test('4. a second dispatch of the same task is deduped, not executed twice', async () => {
        const task = seed(ctx.db);
        const { dispatch, calls } = dispatcherFor(ctx.db, 'on');
        dispatch.engine.submit({ taskId: task.taskId, ownerId: OWNER });
        const first = await dispatch.dispatch({ taskId: task.taskId, ownerId: OWNER, wait: false });
        const again = await dispatch.dispatch({ taskId: task.taskId, ownerId: OWNER, wait: false });
        assert.strictEqual(first.deduped, true);
        assert.strictEqual(again.deduped, true);
        assert.strictEqual(calls(), 0);

        const ran = await dispatch.engine.runOnce();
        assert.strictEqual(ran.outcome, 'completed');
        assert.strictEqual(calls(), 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs WHERE task_id = ?').get(task.taskId).c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_queue WHERE task_id = ?').get(task.taskId).c, 1);
    });

    test('5. a plan-owned task is delegated, never claimed by the engine', async () => {
        const task = seed(ctx.db, { planId: 'plan_x', executionId: 'exec_x' });
        const { dispatch, calls } = dispatcherFor(ctx.db, 'on');
        const out = await dispatch.dispatch({ taskId: task.taskId, ownerId: OWNER, wait: true });
        assert.strictEqual(out.engine, false);
        assert.strictEqual(out.delegatedTo, 'background_execution');
        assert.strictEqual(out.fallbackSafe, true);
        assert.strictEqual(calls(), 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_queue').get().c, 0);
    });

    test('6. a queue failure falls back safely without a claim', async () => {
        const task = seed(ctx.db);
        let calls = 0;
        const engine = new TaskExecutionEngine({
            db: ctx.db,
            runtimes: new RuntimeRegistry([createFakeRuntime({ handler: async () => { calls += 1; return { outcome: 'completed' }; } })]),
            workerId: 'http_engine_worker'
        });
        const dispatch = new EngineDispatch({
            db: ctx.db,
            engine,
            mode: 'on',
            queue: {
                enqueue() {
                    throw Object.assign(new Error('queue unavailable'), { code: 'QUEUE_ERROR' });
                }
            },
            logger: { error() {} }
        });
        const out = await dispatch.dispatch({ taskId: task.taskId, ownerId: OWNER, wait: true });
        assert.strictEqual(out.engine, false);
        assert.strictEqual(out.fallbackSafe, true);
        assert.strictEqual(out.error.code, 'QUEUE_ERROR');
        assert.strictEqual(calls, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs').get().c, 0);
    });

    test('7. recovery re-enqueue is idempotent while a row is active', async () => {
        const task = seed(ctx.db);
        const { dispatch } = dispatcherFor(ctx.db, 'on');
        const engine = dispatch.engine;
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        const out = await dispatch.dispatch({ taskId: task.taskId, ownerId: OWNER, wait: false });
        assert.strictEqual(out.deduped, true);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_queue WHERE task_id = ?').get(task.taskId).c, 1);
    });

    test('8. an unknown task is a 404 and never creates state', async () => {
        const { dispatch } = dispatcherFor(ctx.db, 'on');
        await assert.rejects(
            () => dispatch.dispatch({ taskId: 'task_missing', ownerId: OWNER, wait: true }),
            (err) => err.status === 404
        );
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_queue').get().c, 0);
    });
});
