// P2.1: feature-flagged engine dispatch, shadow comparison, dedupe and fallback.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const express = require('express');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { EngineDispatch, modeFromEnv } = require('../src/services/engine/engineDispatch');
const { TaskExecutionEngine } = require('../src/services/engine/taskExecutionEngine');
const { RuntimeRegistry, createFakeRuntime } = require('../src/services/engine/runtimeAdapter');

const OWNER = 'owner_p21';
const PROJECT = 'proj_p21';

function seedTask(db, { status = 'pending' } = {}) {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P2.1' });
        return repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId: PROJECT, ownerId: OWNER, title: 'Dispatch', goal: 'dispatch me',
            status, metadata: { prompt: 'dispatch me', runtime: 'fake_runtime' }
        });
    }, { db });
}

function engineFor(db) {
    return new TaskExecutionEngine({
        db,
        runtimes: new RuntimeRegistry([createFakeRuntime({ handler: async () => ({ outcome: 'completed', result: 'ok' }) })]),
        workerId: 'w21'
    });
}

test.describe('P2.1 engine dispatch', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p21'); });
    test.afterEach(() => ctx.cleanup());

    test('1. mode parsing defaults to off and rejects unknown values', () => {
        assert.strictEqual(modeFromEnv({}), 'off');
        assert.strictEqual(modeFromEnv({ TASK_ENGINE_DISPATCH: 'shadow' }), 'shadow');
        assert.strictEqual(modeFromEnv({ TASK_ENGINE_DISPATCH: 'ON' }), 'on');
        assert.strictEqual(modeFromEnv({ TASK_ENGINE_DISPATCH: 'nonsense' }), 'off');
    });

    test('2. off mode reports the legacy path and never queues', async () => {
        const task = seedTask(ctx.db);
        const dispatcher = new EngineDispatch({ db: ctx.db, engine: engineFor(ctx.db), mode: 'off' });
        const out = await dispatcher.dispatch({ taskId: task.taskId, ownerId: OWNER });
        assert.strictEqual(out.engine, false);
        assert.strictEqual(out.reason, 'engine_dispatch_disabled');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_queue').get().c, 0);
    });

    test('3. shadow mode compares without executing or queueing', async () => {
        const task = seedTask(ctx.db);
        const dispatcher = new EngineDispatch({ db: ctx.db, engine: engineFor(ctx.db), mode: 'shadow' });
        const out = await dispatcher.dispatch({ taskId: task.taskId, ownerId: OWNER });
        assert.strictEqual(out.mode, 'shadow');
        assert.strictEqual(out.engine, false);
        assert.strictEqual(out.comparison.legacy.status, 'pending');
        assert.ok(out.comparison.engine.nextStates.includes('running'));
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_queue').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs').get().c, 0);
        assert.strictEqual(ctx.db.prepare("SELECT COUNT(*) c FROM task_events WHERE event_type='engine_shadow_compared'").get().c, 1);
    });

    test('4. on mode queues and executes when wait is requested', async () => {
        const task = seedTask(ctx.db);
        const dispatcher = new EngineDispatch({ db: ctx.db, engine: engineFor(ctx.db), mode: 'on' });
        const out = await dispatcher.dispatch({ taskId: task.taskId, ownerId: OWNER, wait: true });
        assert.strictEqual(out.engine, true);
        assert.strictEqual(out.executed.outcome, 'completed');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'completed');
    });

    test('5. dispatch is deduped: a second call never starts another attempt', async () => {
        const task = seedTask(ctx.db);
        const dispatcher = new EngineDispatch({ db: ctx.db, engine: engineFor(ctx.db), mode: 'on' });
        await dispatcher.dispatch({ taskId: task.taskId, ownerId: OWNER });
        const second = await dispatcher.dispatch({ taskId: task.taskId, ownerId: OWNER });
        assert.strictEqual(second.deduped, true);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_queue WHERE task_id = ?').get(task.taskId).c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs WHERE task_id = ?').get(task.taskId).c, 0);
    });

    test('6. terminal tasks are refused instead of re-run', async () => {
        const task = seedTask(ctx.db, { status: 'completed' });
        const dispatcher = new EngineDispatch({ db: ctx.db, engine: engineFor(ctx.db), mode: 'on' });
        await assert.rejects(() => dispatcher.dispatch({ taskId: task.taskId, ownerId: OWNER }), (e) => e.code === 'CONFLICT');
    });

    test('7. a queue failure exposes a safe legacy fallback (nothing claimed)', async () => {
        const task = seedTask(ctx.db);
        const failingQueue = { enqueue: () => { throw Object.assign(new Error('queue down'), { code: 'DATABASE_ERROR' }); } };
        const dispatcher = new EngineDispatch({
            db: ctx.db, engine: engineFor(ctx.db), mode: 'on', queue: failingQueue
        });
        const out = await dispatcher.dispatch({ taskId: task.taskId, ownerId: OWNER });
        assert.strictEqual(out.engine, false);
        assert.strictEqual(out.fallbackSafe, true);
        assert.strictEqual(out.error.code, 'DATABASE_ERROR');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs').get().c, 0);
    });

    test('8. the HTTP route honours the injected dispatcher and flag', async () => {
        const task = seedTask(ctx.db);
        const dispatcher = new EngineDispatch({ db: ctx.db, engine: engineFor(ctx.db), mode: 'on' });
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => { req.user = { username: OWNER }; next(); });
        app.set('engineDispatch', dispatcher);
        const router = require('../src/routes/tasks');
        app.use('/api', router);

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
        } finally {
            await new Promise((resolve) => server.close(resolve));
        }
    });
});
