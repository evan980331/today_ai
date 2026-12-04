// P2: SQLite execution queue — dedupe, priority, leases, retries, dependencies.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { ExecutionQueue } = require('../src/services/engine/executionQueue');

const OWNER = 'owner_p2_queue';
const PROJECT = 'proj_p2_queue';

function seedTask(db, { goal = 'queued goal', status = 'pending' } = {}) {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P2 queue' });
        return repos.tasks.createRich({
            taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
            projectId: PROJECT,
            ownerId: OWNER,
            title: 'Queue task',
            goal,
            status,
            metadata: { prompt: goal, runtime: 'fake_runtime' }
        });
    }, { db });
}

function count(db, sql, ...params) {
    return db.prepare(sql).get(...params).c;
}

test.describe('P2 execution queue', () => {
    let ctx;
    let queue;
    test.beforeEach(() => {
        ctx = makeTempDb('p2q');
        queue = new ExecutionQueue({ db: ctx.db, defaultLeaseMs: 1000 });
    });
    test.afterEach(() => ctx.cleanup());

    test('1. enqueue is idempotent while a row is active', () => {
        const task = seedTask(ctx.db);
        const first = queue.enqueue({ taskId: task.taskId, ownerId: OWNER });
        const second = queue.enqueue({ taskId: task.taskId, ownerId: OWNER });
        assert.strictEqual(first.created, true);
        assert.strictEqual(second.created, false);
        assert.strictEqual(second.entry.queueId, first.entry.queueId);
        assert.strictEqual(count(ctx.db, 'SELECT COUNT(*) c FROM task_queue'), 1);
        // Audit + outbox are part of the same transaction.
        assert.strictEqual(count(ctx.db, "SELECT COUNT(*) c FROM task_events WHERE event_type='task_queued'"), 1);
        assert.strictEqual(count(ctx.db, 'SELECT COUNT(*) c FROM sync_outbox'), 1);
    });

    test('2. higher priority wins, ties are FIFO', () => {
        const low = seedTask(ctx.db, { goal: 'low' });
        const high = seedTask(ctx.db, { goal: 'high' });
        queue.enqueue({ taskId: low.taskId, ownerId: OWNER, priority: 1 });
        queue.enqueue({ taskId: high.taskId, ownerId: OWNER, priority: 10 });
        const claimed = queue.claimNext({ workerId: 'w1' });
        assert.strictEqual(claimed.taskId, high.taskId);
        assert.strictEqual(claimed.priority, 10);
        assert.strictEqual(claimed.status, 'leased');
        assert.strictEqual(claimed.attempts, 1);
    });

    test('3. a leased row cannot be claimed by a second worker', () => {
        const task = seedTask(ctx.db);
        queue.enqueue({ taskId: task.taskId, ownerId: OWNER });
        const a = queue.claimNext({ workerId: 'w1' });
        const b = queue.claimNext({ workerId: 'w2' });
        assert.ok(a);
        assert.strictEqual(b, null);
        assert.strictEqual(count(ctx.db, "SELECT COUNT(*) c FROM task_events WHERE event_type='task_leased'"), 1);
    });

    test('4. an expired lease is returned to waiting and can be reclaimed', () => {
        const task = seedTask(ctx.db);
        queue.enqueue({ taskId: task.taskId, ownerId: OWNER });
        const claimed = queue.claimNext({ workerId: 'dead', leaseMs: 50 });
        assert.ok(claimed);

        const later = new Date(Date.now() + 60000);
        const requeued = queue.reapExpired({ now: later });
        assert.strictEqual(requeued.length, 1);
        assert.strictEqual(requeued[0].status, 'waiting');
        assert.strictEqual(requeued[0].leaseOwner, null);

        const reclaimed = queue.claimNext({ workerId: 'alive', now: later });
        assert.strictEqual(reclaimed.queueId, claimed.queueId);
        assert.strictEqual(reclaimed.attempts, 2);
        assert.strictEqual(count(ctx.db, "SELECT COUNT(*) c FROM task_events WHERE event_type='queue_lease_reclaimed'"), 1);
    });

    test('5. attempts past max_attempts become terminal failures', () => {
        const task = seedTask(ctx.db);
        queue.enqueue({ taskId: task.taskId, ownerId: OWNER, maxAttempts: 1 });
        const claimed = queue.claimNext({ workerId: 'w1' });
        const failed = queue.fail(claimed.queueId, { error: 'boom', retryable: true });
        assert.strictEqual(failed.status, 'failed');
        assert.strictEqual(failed.attempts, 1);
        assert.strictEqual(queue.claimNext({ workerId: 'w1' }), null);
        assert.strictEqual(count(ctx.db, "SELECT COUNT(*) c FROM task_events WHERE event_type='task_queue_failed'"), 1);
    });

    test('6. a retryable failure returns to waiting with backoff and a retry event', () => {
        const task = seedTask(ctx.db);
        queue.enqueue({ taskId: task.taskId, ownerId: OWNER, maxAttempts: 3 });
        const claimed = queue.claimNext({ workerId: 'w1' });
        const retry = queue.fail(claimed.queueId, { error: 'flaky', retryable: true, backoffMs: 5000 });
        assert.strictEqual(retry.status, 'waiting');
        assert.ok(new Date(retry.availableAt).getTime() > Date.now());
        assert.strictEqual(count(ctx.db, "SELECT COUNT(*) c FROM task_events WHERE event_type='task_retry_scheduled'"), 1);
        // Not dispatchable before available_at.
        assert.strictEqual(queue.claimNext({ workerId: 'w1' }), null);
    });

    test('7. dependency gate blocks execution until the parent completes', () => {
        const parent = seedTask(ctx.db, { goal: 'parent' });
        const child = seedTask(ctx.db, { goal: 'child' });
        ctx.db.prepare('INSERT INTO task_dependencies (task_id, depends_on_task_id) VALUES (?, ?)')
            .run(child.taskId, parent.taskId);
        queue.enqueue({ taskId: parent.taskId, ownerId: OWNER });
        queue.enqueue({ taskId: child.taskId, ownerId: OWNER, priority: 100 });

        const first = queue.claimNext({ workerId: 'w1' });
        assert.strictEqual(first.taskId, parent.taskId, 'child must wait for its parent');
        queue.complete(first.queueId, { workerId: 'w1' });

        ctx.db.prepare(`UPDATE tasks SET status='completed' WHERE task_id = ?`).run(parent.taskId);
        const second = queue.claimNext({ workerId: 'w1' });
        assert.strictEqual(second.taskId, child.taskId);
    });

    test('8. cancel is terminal and cannot be claimed afterwards', () => {
        const task = seedTask(ctx.db);
        queue.enqueue({ taskId: task.taskId, ownerId: OWNER });
        const entry = queue.enqueue({ taskId: task.taskId, ownerId: OWNER }).entry;
        const cancelled = queue.cancel(entry.queueId, { reason: 'user_cancelled' });
        assert.strictEqual(cancelled.status, 'cancelled');
        assert.strictEqual(queue.claimNext({ workerId: 'w1' }), null);
        assert.strictEqual(count(ctx.db, "SELECT COUNT(*) c FROM task_events WHERE event_type='task_queue_cancelled'"), 1);
    });

    test('9. queue survives a new queue instance (no in-memory state)', () => {
        const task = seedTask(ctx.db);
        queue.enqueue({ taskId: task.taskId, ownerId: OWNER });
        const reopened = new ExecutionQueue({ db: ctx.db });
        const claimed = reopened.claimNext({ workerId: 'w_after_restart' });
        assert.strictEqual(claimed.taskId, task.taskId);
        assert.strictEqual(reopened.stats().leased, 1);
    });

    test('10. queue rejects unknown tasks and missing owners', () => {
        assert.throws(() => queue.enqueue({ taskId: 'task_missing', ownerId: OWNER }), (err) => err.code === 'NOT_FOUND');
        const task = seedTask(ctx.db);
        assert.throws(() => queue.enqueue({ taskId: task.taskId, ownerId: 'other' }), (err) => err.code === 'NOT_FOUND');
        assert.throws(() => queue.enqueue({ taskId: task.taskId }), (err) => err.code === 'VALIDATION_ERROR');
    });
});
