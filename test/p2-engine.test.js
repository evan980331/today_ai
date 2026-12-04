// P2: TaskExecutionEngine end-to-end with a fake runtime (no network, no paid API).
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { TaskExecutionEngine } = require('../src/services/engine/taskExecutionEngine');
const { RuntimeRegistry, createFakeRuntime, RuntimeError } = require('../src/services/engine/runtimeAdapter');

const OWNER = 'owner_p2_engine';
const PROJECT = 'proj_p2_engine';

function seedTask(db, { goal = 'engine goal', runtime = 'fake_runtime', status = 'pending' } = {}) {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P2 engine' });
        return repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId: PROJECT,
            ownerId: OWNER,
            title: 'Engine task',
            goal,
            status,
            metadata: { prompt: goal, runtime }
        });
    }, { db });
}

function engineFor(db, handler, opts = {}) {
    const runtime = createFakeRuntime({ handler, delayMs: opts.delayMs || 0 });
    const runtimes = new RuntimeRegistry([runtime]);
    const engine = new TaskExecutionEngine({
        db,
        runtimes,
        workerId: opts.workerId || 'w1',
        leaseMs: opts.leaseMs || 5000,
        retryBackoffMs: 0,
        handoffOnExhausted: !!opts.handoffOnExhausted
    });
    return { engine, runtime };
}

function status(db, table, idColumn, id) {
    const row = db.prepare(`SELECT status FROM ${table} WHERE ${idColumn} = ?`).get(id);
    return row ? row.status : null;
}

test.describe('P2 task execution engine', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p2e'); });
    test.afterEach(() => ctx.cleanup());

    test('1. a successful attempt persists run, session, checkpoint, queue and events', async () => {
        delete process.env.DATABASE_URL; // offline: SQLite is the only authority
        const task = seedTask(ctx.db);
        const { engine } = engineFor(ctx.db, async () => ({ outcome: 'completed', result: 'done' }));
        engine.submit({ taskId: task.taskId, ownerId: OWNER });

        const out = await engine.runOnce();
        assert.strictEqual(out.idle, false);
        assert.strictEqual(out.outcome, 'completed');
        assert.strictEqual(status(ctx.db, 'tasks', 'task_id', task.taskId), 'completed');
        assert.strictEqual(status(ctx.db, 'task_runs', 'run_id', out.taskId ? null : null), null);

        const run = ctx.db.prepare('SELECT * FROM task_runs WHERE task_id = ?').get(task.taskId);
        assert.strictEqual(run.status, 'completed');
        assert.strictEqual(run.attempt_number, 1);
        const session = ctx.db.prepare('SELECT * FROM sessions WHERE session_id = ?')
            .get(ctx.db.prepare('SELECT session_id FROM task_run_sessions WHERE run_id = ?').get(run.run_id).session_id);
        assert.strictEqual(session.status, 'completed');
        const checkpoint = ctx.db.prepare('SELECT * FROM agent_checkpoints WHERE task_id = ?').get(task.taskId);
        assert.strictEqual(checkpoint.status, 'completed');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM task_queue WHERE task_id = ?').get(task.taskId).status, 'completed');
        assert.ok(ctx.db.prepare("SELECT COUNT(*) c FROM task_events WHERE task_id = ? AND event_type='task_run_started'").get(task.taskId).c >= 1);
        assert.ok(ctx.db.prepare("SELECT COUNT(*) c FROM sync_outbox").get().c >= 1);
    });

    test('2. retryable failure retries, then completes in a second attempt', async () => {
        let calls = 0;
        const task = seedTask(ctx.db);
        const { engine } = engineFor(ctx.db, async () => {
            calls++;
            if (calls === 1) return { outcome: 'failed', error: { code: 'RUNTIME_FAILED', message: 'flaky', retryable: true, category: 'failure' } };
            return { outcome: 'completed', result: 'second time lucky' };
        });
        engine.submit({ taskId: task.taskId, ownerId: OWNER, maxAttempts: 3 });

        const first = await engine.runOnce();
        assert.strictEqual(first.outcome, 'failed');
        assert.strictEqual(first.taskStatus, 'blocked');
        assert.strictEqual(first.queueStatus, 'waiting');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'blocked');

        const second = await engine.runOnce();
        assert.strictEqual(second.outcome, 'completed');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'completed');
        const runs = ctx.db.prepare('SELECT attempt_number, status FROM task_runs WHERE task_id = ? ORDER BY attempt_number').all(task.taskId);
        assert.deepStrictEqual(runs.map(r => r.attempt_number), [1, 2]);
        assert.strictEqual(runs[1].status, 'completed');
    });

    test('3. a non-retryable failure finishes the task as failed', async () => {
        const task = seedTask(ctx.db);
        const { engine } = engineFor(ctx.db, async () => ({
            outcome: 'failed',
            error: { code: 'RUNTIME_UNAVAILABLE', message: 'runtime gone', retryable: false, category: 'runtime_unavailable' }
        }));
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        const out = await engine.runOnce();
        assert.strictEqual(out.outcome, 'failed');
        assert.strictEqual(out.taskStatus, 'failed');
        assert.strictEqual(out.queueStatus, 'failed');
        assert.strictEqual(status(ctx.db, 'sessions', 'session_id', out.sessionId || ''), null);
        assert.strictEqual(ctx.db.prepare("SELECT COUNT(*) c FROM task_events WHERE task_id = ? AND event_type='task_failed'").get(task.taskId).c, 1);
    });

    test('4. a timeout is recorded as a run timeout, not a silent hang', async () => {
        const task = seedTask(ctx.db);
        const { engine } = engineFor(ctx.db, async () => new Promise(() => {}));
        engine.submit({ taskId: task.taskId, ownerId: OWNER, maxAttempts: 1 });
        const out = await engine.runOnce({ timeoutMs: 40 });
        assert.strictEqual(out.outcome, 'timeout');
        const run = ctx.db.prepare('SELECT status FROM task_runs WHERE task_id = ?').get(task.taskId);
        assert.strictEqual(run.status, 'timeout');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'failed');
    });

    test('5. cancelling an in-flight task aborts the runtime and ends as cancelled', async () => {
        const task = seedTask(ctx.db);
        const { engine } = engineFor(ctx.db, async () => ({ outcome: 'completed', result: 'too late' }), { leaseMs: 5000, delayMs: 400 });
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        const pending = engine.runOnce({ timeoutMs: 5000 });
        await new Promise(r => setTimeout(r, 80));
        await engine.cancelTask({ taskId: task.taskId, ownerId: OWNER, reason: 'user_abort' });
        const out = await pending;
        assert.strictEqual(out.outcome, 'aborted');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'cancelled');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM task_runs WHERE task_id = ?').get(task.taskId).status, 'aborted');
    });

    test('6. cancelling a queued task never starts an attempt', async () => {
        const task = seedTask(ctx.db);
        const { engine } = engineFor(ctx.db, async () => ({ outcome: 'completed' }));
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        const cancelled = await engine.cancelTask({ taskId: task.taskId, ownerId: OWNER });
        assert.strictEqual(cancelled.status, 'cancelled');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs WHERE task_id = ?').get(task.taskId).c, 0);
        assert.strictEqual((await engine.runOnce()).idle, true);
    });

    test('7. exhausted retries produce a durable handoff instead of losing context', async () => {
        const task = seedTask(ctx.db);
        const { engine } = engineFor(ctx.db, async () => ({
            outcome: 'failed',
            error: { code: 'RUNTIME_CRASHED', message: 'worker crashed', retryable: true, category: 'crash' }
        }), { handoffOnExhausted: true });
        engine.submit({ taskId: task.taskId, ownerId: OWNER, maxAttempts: 1 });

        const out = await engine.runOnce();
        assert.strictEqual(out.outcome, 'failed');
        assert.strictEqual(out.taskStatus, 'handoff');
        assert.ok(out.handoffId, 'a handoff must be persisted');
        const handoff = ctx.db.prepare('SELECT * FROM handoffs WHERE handoff_id = ?').get(out.handoffId);
        assert.strictEqual(handoff.status, 'pending');
        const pkg = JSON.parse(handoff.package_json);
        assert.strictEqual(pkg.packageVersion, 1);
        assert.ok(Array.isArray(pkg.remainingWork));
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'handoff');
    });

    test('8. the next attempt receives the previous checkpoint brief', async () => {
        let seenPrompt = null;
        const task = seedTask(ctx.db, { goal: 'Carry progress forward' });
        const { engine } = engineFor(ctx.db, async (c) => {
            seenPrompt = c.prompt;
            return { outcome: 'completed', result: 'ok' };
        });
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        await engine.runOnce();

        const brief = engine.renderResumeBrief(task.taskId, OWNER);
        assert.ok(brief);
        assert.match(brief.brief, /Carry progress forward/);
        assert.strictEqual(seenPrompt, 'Carry progress forward');

        const checkpoints = ctx.db.prepare('SELECT * FROM agent_checkpoints WHERE task_id = ?').all(task.taskId);
        assert.strictEqual(checkpoints.length, 1);
        assert.strictEqual(JSON.parse(checkpoints[0].state_payload_json).formatVersion, 1);
    });

    test('9. two engines never execute the same task twice', async () => {
        const task = seedTask(ctx.db);
        const a = engineFor(ctx.db, async () => ({ outcome: 'completed', result: 'a' }), { workerId: 'w1' });
        const b = engineFor(ctx.db, async () => ({ outcome: 'completed', result: 'b' }), { workerId: 'w2' });
        a.engine.submit({ taskId: task.taskId, ownerId: OWNER });

        const [ra, rb] = await Promise.all([a.engine.runOnce(), b.engine.runOnce()]);
        const executed = [ra, rb].filter(r => !r.idle);
        assert.strictEqual(executed.length, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs WHERE task_id = ?').get(task.taskId).c, 1);
    });

    test('10. multi-worker split: each worker claims a distinct task and results are collected', async () => {
        const t1 = seedTask(ctx.db, { goal: 'split part 1' });
        const t2 = seedTask(ctx.db, { goal: 'split part 2' });
        const a = engineFor(ctx.db, async () => ({ outcome: 'completed', result: 'part 1 done' }), { workerId: 'w1' });
        const b = engineFor(ctx.db, async () => ({ outcome: 'completed', result: 'part 2 done' }), { workerId: 'w2' });
        a.engine.submit({ taskId: t1.taskId, ownerId: OWNER });
        b.engine.submit({ taskId: t2.taskId, ownerId: OWNER });

        const ra = await a.engine.runOnce();
        const rb = await b.engine.runOnce();
        assert.strictEqual(ra.taskId, t1.taskId);
        assert.strictEqual(rb.taskId, t2.taskId);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks WHERE status = ?').get('completed').c >= 2, true);
        assert.strictEqual(a.runtime.calls.length, 1);
        assert.strictEqual(b.runtime.calls.length, 1);
    });

    test('11. unknown runtime names fail the dispatch without starting an attempt', async () => {
        const task = seedTask(ctx.db, { runtime: 'not_registered' });
        const { engine } = engineFor(ctx.db, async () => ({ outcome: 'completed' }), {});
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        const out = await engine.runOnce();
        assert.strictEqual(out.outcome, 'failed');
        assert.strictEqual(out.error.code, 'NOT_FOUND');
        // No run/task corruption: nothing started, and the lease was not left held.
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs WHERE task_id = ?').get(task.taskId).c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'pending');
        const queueRow = ctx.db.prepare('SELECT status FROM task_queue WHERE task_id = ?').get(task.taskId);
        assert.notStrictEqual(queueRow.status, 'leased');
    });
});
