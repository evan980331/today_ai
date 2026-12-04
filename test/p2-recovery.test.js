// P2: crash recovery, queue replay, session interruption and checkpoint-aware resume.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { TaskExecutionEngine } = require('../src/services/engine/taskExecutionEngine');
const { RecoveryCoordinator } = require('../src/services/engine/recoveryCoordinator');
const { RuntimeRegistry, createFakeRuntime } = require('../src/services/engine/runtimeAdapter');
const { ResourceCoordinator } = require('../src/services/engine/resourceCoordinator');
const { SessionManager } = require('../src/services/engine/sessionManager');
const { HandoffManager } = require('../src/services/engine/handoffManager');

const OWNER = 'owner_p2_recovery';
const PROJECT = 'proj_p2_recovery';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

function seedTask(db, { goal = 'recover me' } = {}) {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P2 recovery' });
        return repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId: PROJECT, ownerId: OWNER, title: 'Recovery task', goal,
            status: 'pending',
            metadata: { prompt: goal, runtime: 'fake_runtime' }
        });
    }, { db });
}

function makeEngine(db, handler = async () => ({ outcome: 'completed', result: 'ok' })) {
    const runtimes = new RuntimeRegistry([createFakeRuntime({ handler })]);
    return new TaskExecutionEngine({ db, runtimes, workerId: 'w_recovery', leaseMs: 50, retryBackoffMs: 0 });
}

test.describe('P2 recovery', () => {
    let ctx;
    test.beforeEach(() => {
        ctx = makeTempDb('p2rec');
        withUnitOfWork((repos) => repos.projects.ensure({ projectId: PROJECT, name: 'P2 recovery' }), { db: ctx.db });
    });
    test.afterEach(() => ctx.cleanup());

    test('1. a crashed attempt is interrupted, its task blocked, its lease returned', async () => {
        const task = seedTask(ctx.db);
        const engine = makeEngine(ctx.db);
        engine.submit({ taskId: task.taskId, ownerId: OWNER });

        // Simulate a process that claimed and started an attempt, then died:
        const entry = engine.queue.claimNext({ workerId: 'dead_worker', leaseMs: 50 });
        engine.prepareAttempt(entry, { workerId: 'dead_worker' });
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'running');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM task_runs WHERE task_id = ?').get(task.taskId).status, 'running');

        const resources = new ResourceCoordinator({ db: ctx.db });
        resources.acquire({ resourceKey: 'model:x', holderId: 'dead_worker', ttlMs: 10 });
        await sleep(80); // let both the queue lease and the resource lease expire
        const recovery = new RecoveryCoordinator({ db: ctx.db, resources });
        const summary = recovery.recover();

        assert.strictEqual(summary.requeued, 1);
        assert.strictEqual(summary.interruptedRuns, 1);
        assert.strictEqual(summary.blockedTasks, 1);
        assert.ok(summary.expiredLeases >= 1);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'blocked');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM task_runs WHERE task_id = ?').get(task.taskId).status, 'failed');
        assert.strictEqual(ctx.db.prepare('SELECT failure_reason FROM task_runs WHERE task_id = ?').get(task.taskId).failure_reason,
            'interrupted_by_restart');
        const queue = ctx.db.prepare('SELECT status, lease_owner FROM task_queue WHERE task_id = ?').get(task.taskId);
        assert.strictEqual(queue.status, 'waiting');
        assert.strictEqual(queue.lease_owner, null);
        assert.strictEqual(summary.resumable.length + summary.retryable.length >= 1, true);
    });

    test('2. recovery is idempotent and safe to run on every boot', async () => {
        const task = seedTask(ctx.db);
        const engine = makeEngine(ctx.db);
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        const entry = engine.queue.claimNext({ workerId: 'dead', leaseMs: 50 });
        engine.prepareAttempt(entry, { workerId: 'dead' });

        await sleep(80);
        const recovery = new RecoveryCoordinator({ db: ctx.db });
        const first = recovery.recover();
        const second = recovery.recover();
        assert.strictEqual(first.interruptedRuns, 1);
        assert.strictEqual(second.interruptedRuns, 0);
        assert.strictEqual(second.blockedTasks, 0);
        assert.strictEqual(ctx.db.prepare("SELECT COUNT(*) c FROM task_events WHERE task_id = ? AND event_type='recovery_blocked'").get(task.taskId).c, 1);
    });

    test('3. resume schedules the queue and a new attempt completes the task', async () => {
        const task = seedTask(ctx.db, { goal: 'resume across sessions' });
        const engine = makeEngine(ctx.db);
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        const entry = engine.queue.claimNext({ workerId: 'dead', leaseMs: 50 });
        engine.prepareAttempt(entry, { workerId: 'dead' });
        await sleep(80);
        const recovery = new RecoveryCoordinator({ db: ctx.db, engine });
        recovery.recover();

        const resumed = await recovery.resume({ taskId: task.taskId, ownerId: OWNER, execute: true });
        assert.ok(resumed.checkpointId);
        assert.match(resumed.brief, /resume across sessions/);
        assert.strictEqual(resumed.executed.outcome, 'completed');

        const runs = ctx.db.prepare('SELECT attempt_number, status FROM task_runs WHERE task_id = ? ORDER BY attempt_number').all(task.taskId);
        assert.deepStrictEqual(runs.map(r => r.attempt_number), [1, 2]);
        assert.strictEqual(runs[1].status, 'completed');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'completed');
        // The new session points at the interrupted one: continuity is durable.
        const sessions = ctx.db.prepare('SELECT session_id, parent_session_id, status FROM sessions ORDER BY created_at').all();
        assert.ok(sessions.length >= 2);
        assert.ok(sessions.some(s => s.parent_session_id));
    });

    test('4. resume refuses terminal tasks and tasks without enough checkpoint state', async () => {
        const done = seedTask(ctx.db);
        withUnitOfWork((repos) => repos.tasks.updateCas({
            taskId: done.taskId, ownerId: OWNER,
            expected: { expectedStatus: 'pending' }, patch: { status: 'completed' }
        }), { db: ctx.db });
        const recovery = new RecoveryCoordinator({ db: ctx.db });
        await assert.rejects(() => recovery.resume({ taskId: done.taskId, ownerId: OWNER }), (err) => err.code === 'CONFLICT');

        const vague = seedTask(ctx.db);
        withUnitOfWork((repos) => {
            repos.agentCheckpoints.create({
                ownerId: OWNER, taskId: vague.taskId, status: 'paused', state: { taskGoal: 'only a goal' }
            });
            repos.tasks.updateCas({
                taskId: vague.taskId, ownerId: OWNER,
                expected: { expectedStatus: 'pending' }, patch: { status: 'blocked' }
            });
        }, { db: ctx.db });
        await assert.rejects(() => recovery.resume({ taskId: vague.taskId, ownerId: OWNER }), (err) => err.code === 'CONFLICT');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(vague.taskId).status, 'blocked');
    });

    test('5. sessions left active without a live run are marked interrupted', () => {
        const sessions = new SessionManager({ db: ctx.db });
        const session = sessions.create({ projectId: PROJECT });
        sessions.start(session.sessionId);
        const recovery = new RecoveryCoordinator({ db: ctx.db });
        const summary = recovery.recover();
        assert.strictEqual(summary.interruptedSessions, 1);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM sessions WHERE session_id = ?').get(session.sessionId).status, 'interrupted');
        assert.strictEqual(ctx.db.prepare('SELECT ended_reason FROM sessions WHERE session_id = ?').get(session.sessionId).ended_reason, 'process_lost');
    });

    test('6. pending handoffs are expired once their task is terminal', () => {
        const task = seedTask(ctx.db);
        const handoffs = new HandoffManager({ db: ctx.db });
        const handoff = handoffs.create({
            taskId: task.taskId,
            fromWorkerId: 'w1',
            packageData: { taskGoal: 'takeover' },
            moveTask: false
        });
        withUnitOfWork((repos) => repos.tasks.updateCas({
            taskId: task.taskId, ownerId: OWNER,
            expected: { expectedStatus: 'pending' }, patch: { status: 'failed' }
        }), { db: ctx.db });
        const summary = new RecoveryCoordinator({ db: ctx.db }).recover();
        assert.strictEqual(summary.expiredHandoffs, 1);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM handoffs WHERE handoff_id = ?').get(handoff.handoffId).status, 'expired');
    });

    test('7. a requeued task is executed after restart with no duplicate run', async () => {
        const task = seedTask(ctx.db);
        const engine = makeEngine(ctx.db);
        engine.submit({ taskId: task.taskId, ownerId: OWNER });
        const entry = engine.queue.claimNext({ workerId: 'dead', leaseMs: 50 });
        engine.prepareAttempt(entry, { workerId: 'dead' });
        await sleep(80);
        new RecoveryCoordinator({ db: ctx.db }).recover();

        // A brand new engine instance (process restart) picks the row up.
        const restarted = makeEngine(ctx.db);
        const out = await restarted.runOnce({ workerId: 'w_after_restart' });
        assert.strictEqual(out.outcome, 'completed');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_runs WHERE task_id = ? AND status = ?').get(task.taskId, 'completed').c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_queue WHERE task_id = ? AND status = ?').get(task.taskId, 'completed').c, 1);
    });
});
