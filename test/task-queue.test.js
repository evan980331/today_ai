// P4-6 persistent Task Queue tests.
//
// Deterministic: fake clock (injectable now), injected worker timers driven
// manually, memory stores with DATABASE_URL removed — no real sleeps, no
// network, no DB. Covers enqueue/ordering/claim/lease/fencing, worker
// integration (priority, sequential multi-task, approval resume, backoff,
// shutdown, no-duplicate), restart recovery semantics, and the queue API.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const express = require('express');

const tasksRouter = require('../src/routes/tasks');
const { WorkspaceService, resetSharedMemoryForTests: resetWorkspaces } = require('../src/services/workspaceService');
const { TaskService, resetSharedMemoryForTests: resetTasks } = require('../src/services/taskService');
const { PlanService, resetSharedMemoryForTests: resetPlans } = require('../src/services/planService');
const { TaskExecutionService } = require('../src/services/taskExecutionService');
const { PlanExecutionService } = require('../src/services/planExecutionService');
const { PlanAgentExecutor } = require('../src/services/planAgentExecutor');
const { BackgroundExecutionService, resetSharedForTests: resetBackground } = require('../src/services/backgroundExecutionService');
const { BackgroundExecutionWorker } = require('../src/services/backgroundExecutionWorker');
const {
    TaskQueueService,
    MemoryTaskQueueStore,
    mapExecutionOutcome,
    resetSharedMemoryForTests: resetQueue
} = require('../src/services/taskQueueService');

const HEX24 = '[0-9a-f]{24}';
let tmpRoot;
let oldRoot;
let oldDbUrl;
let sequence = 0;
let server = null;
let baseUrl = null;

class FakeExecutor {
    constructor(results = []) {
        this.results = results.slice();
        this.calls = [];
        this.onExecute = null;
    }
    async executeStep(input) {
        this.calls.push(input);
        if (this.onExecute) return this.onExecute(input);
        return this.results.length
            ? this.results.shift()
            : { ok: true, code: 'AGENT_COMPLETED', finalStatus: 'completed' };
    }
}

function makeClock(start = 1700000000000) {
    let now = start;
    return { now: () => now, advance: (ms) => { now += ms; } };
}

function makeWorker(planExecution, queue, clock, options = {}) {
    const errors = [];
    const worker = new BackgroundExecutionWorker({
        plans: planExecution.plans,
        tasks: planExecution.tasks,
        workspaceService: planExecution.workspaceService,
        planExecution,
        queue,
        id: options.id || 'worker_test_q',
        now: clock.now,
        setImmediateFn: (fn) => { (options.immediates || []).push(fn); return {}; },
        setTimeoutFn: (fn, delayMs) => {
            const handle = { fn, delayMs, unref() {} };
            (options.timers || []).push(handle);
            return handle;
        },
        clearTimeoutFn: () => {},
        onError: (error) => { errors.push(error); },
        leaseMs: options.leaseMs,
        heartbeatMs: options.heartbeatMs,
        maxStepsPerLease: options.maxStepsPerLease,
        maxRunMs: options.maxRunMs
    });
    return { worker, errors };
}

async function buildContext({ results = [] } = {}) {
    const clock = makeClock();
    const workspaceService = WorkspaceService.default();
    const tasks = TaskService.default();
    const plans = PlanService.default();
    const checkpoints = {
        async getById(checkpointId, ownerId, options = {}) {
            throw Object.assign(new Error('checkpoint not found'), { status: 404, code: 'CHECKPOINT_NOT_FOUND' });
        }
    };
    const proposals = {
        async get() {
            throw Object.assign(new Error('proposal not found'), { status: 404, code: 'PROPOSAL_NOT_FOUND' });
        }
    };
    const taskExecutions = new TaskExecutionService({ tasks, workspaceService, checkpoints, proposals });
    const executor = new FakeExecutor(results);
    const planExecution = new PlanExecutionService({
        plans, tasks, taskExecutions, workspaceService, checkpoints, proposals, executor
    });
    const queueStore = new MemoryTaskQueueStore();
    const queue = new TaskQueueService({ store: queueStore, plans, tasks, now: clock.now });
    return { clock, workspaceService, tasks, plans, taskExecutions, executor, planExecution, queueStore, queue };
}

async function makeTask(ownerId = 'alice', priority = 'normal') {
    sequence += 1;
    const workspace = await WorkspaceService.default().create({
        sessionId: `p6q-${Date.now()}-${sequence}`,
        owner: ownerId
    });
    return TaskService.default().createTask({
        ownerId,
        conversationId: `conversation-p6q-${sequence}`,
        workspaceId: workspace.workspaceId,
        title: `Queue task ${sequence}`,
        goal: 'Run the plan in the background.',
        priority
    });
}

async function makeReadyPlan(ctx, task, steps = [{ title: 'Only step' }], ownerId = 'alice') {
    const plan = await ctx.plans.createPlan({ taskId: task.taskId, ownerId, steps });
    return ctx.plans.setPlanReady(plan.planId, ownerId);
}

async function startExec(ctx, plan, ownerId = 'alice') {
    const progress = await ctx.planExecution.startPlanExecution({ planId: plan.planId, ownerId });
    return progress;
}

before(async () => {
    oldRoot = process.env.WORKSPACE_ROOT;
    oldDbUrl = process.env.DATABASE_URL;
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'todayai-p6q-'));
    process.env.WORKSPACE_ROOT = tmpRoot;
    delete process.env.DATABASE_URL;
    resetWorkspaces();
    resetTasks();
    resetPlans();
    resetQueue();
    resetBackground();
    const app = express();
    app.use(express.json());
    app.use('/api', (req, res, next) => {
        const u = req.headers['x-test-user'];
        if (u) req.user = { username: String(u) };
        next();
    });
    app.use('/api', tasksRouter);
    await new Promise((resolve) => { server = app.listen(0, '127.0.0.1', resolve); });
    baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
    if (server) {
        if (server.closeAllConnections) server.closeAllConnections();
        await new Promise((resolve) => server.close(resolve));
    }
    resetWorkspaces();
    resetTasks();
    resetPlans();
    resetQueue();
    resetBackground();
    if (oldRoot === undefined) delete process.env.WORKSPACE_ROOT;
    else process.env.WORKSPACE_ROOT = oldRoot;
    if (oldDbUrl !== undefined) process.env.DATABASE_URL = oldDbUrl;
    await fs.rm(tmpRoot, { recursive: true, force: true });
});

beforeEach(async () => {
    resetWorkspaces();
    resetTasks();
    resetPlans();
    resetQueue();
    resetBackground();
    sequence = 0;
});

async function apiFetch(p, { user = 'alice', method = 'GET', body = undefined } = {}) {
    const headers = { 'Content-Type': 'application/json' };
    if (user !== null) headers['x-test-user'] = user;
    const res = await fetch(`${baseUrl}${p}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    let data = null;
    try { data = await res.json(); } catch {}
    return { status: res.status, data };
}

describe('P4-6 enqueue', () => {
    it('1 enqueue creates a queued entry with all fields', async () => {
        const ctx = await buildContext();
        const task = await makeTask('alice', 'high');
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        const entry = await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice', now: ctx.clock.now() });
        assert.equal(entry.taskId, task.taskId);
        assert.equal(entry.planId, plan.planId);
        assert.equal(entry.executionId, started.executionId);
        assert.equal(entry.ownerId, 'alice');
        assert.equal(entry.workspaceId, task.workspaceId);
        assert.equal(entry.priority, 'high');
        assert.equal(entry.queueStatus, 'queued');
        assert.equal(entry.attempt, 0);
        assert.equal(entry.workerId, null);
        assert.equal(entry.leaseExpiresAt, null);
        assert.equal(entry.claimedAt, null);
        assert.equal(entry.completedAt, null);
        assert.ok(Date.parse(entry.enqueuedAt) === ctx.clock.now());
        assert.ok(Date.parse(entry.availableAt) === ctx.clock.now());
    });
    it('2 duplicate enqueue returns the same entry without duplicating', async () => {
        const ctx = await buildContext();
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        const first = await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        const second = await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        assert.deepEqual(second, first);
        assert.equal((await ctx.queue.listQueue('alice')).length, 1);
    });
    it('3 terminal plan is rejected', async () => {
        const ctx = await buildContext();
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        await assert.rejects(
            ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: 'execution_aaaaaaaaaaaaaaaaaaaaaaaa', ownerId: 'alice' }),
            (e) => e.code === 'QUEUE_EXECUTION_MISMATCH'
        );
    });
    it('4 paused plan is rejected', async () => {
        const ctx = await buildContext();
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await ctx.planExecution.pausePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await assert.rejects(
            ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' }),
            (e) => e.code === 'QUEUE_EXECUTION_MISMATCH'
        );
    });
    it('5 waiting_approval task is rejected', async () => {
        const ctx = await buildContext();
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await ctx.tasks.updateTask(task.taskId, 'alice', { status: 'waiting_approval' });
        await assert.rejects(
            ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' }),
            (e) => e.code === 'QUEUE_EXECUTION_MISMATCH'
        );
    });
    it('6 execution mismatch is rejected', async () => {
        const ctx = await buildContext();
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        await startExec(ctx, plan);
        await assert.rejects(
            ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: 'execution_bbbbbbbbbbbbbbbbbbbbbbbb', ownerId: 'alice' }),
            (e) => e.code === 'QUEUE_EXECUTION_MISMATCH'
        );
    });
    it('7 duplicate executionId for another owner is rejected', async () => {
        const ctx = await buildContext();
        const task = await makeTask('alice');
        const plan = await makeReadyPlan(ctx, task, undefined, 'alice');
        const started = await startExec(ctx, plan, 'alice');
        await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        await assert.rejects(
            ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'bob' }),
            (e) => e.code === 'QUEUE_OWNER_MISMATCH'
        );
    });
    it('8 priority snapshots from the task', async () => {
        const ctx = await buildContext();
        for (const priority of ['low', 'normal', 'high']) {
            const task = await makeTask('alice', priority);
            const plan = await makeReadyPlan(ctx, task);
            const started = await startExec(ctx, plan);
            const entry = await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
            assert.equal(entry.priority, priority);
        }
    });
});

describe('P4-6 ordering', () => {
    async function threeQueued(ctx, priorities = ['normal', 'normal', 'high']) {
        const metas = [];
        for (const priority of priorities) {
            const task = await makeTask('alice', priority);
            const plan = await makeReadyPlan(ctx, task);
            const started = await startExec(ctx, plan);
            metas.push({ task, plan, executionId: started.executionId });
        }
        for (const m of metas) {
            await ctx.queue.enqueueExecution({ taskId: m.task.taskId, planId: m.plan.planId, executionId: m.executionId, ownerId: 'alice' });
            ctx.clock.advance(1000);
        }
        return metas;
    }
    it('9 high priority claims before normal and low', async () => {
        const ctx = await buildContext();
        const metas = await threeQueued(ctx, ['low', 'normal', 'high']);
        const first = await ctx.queue.claimNextExecution({ workerId: 'worker_a', leaseMs: 60000, now: ctx.clock.now() });
        assert.equal(first.taskId, metas[2].task.taskId);
    });
    it('10 same priority is FIFO by enqueue time', async () => {
        const ctx = await buildContext();
        const metas = await threeQueued(ctx, ['normal', 'normal', 'normal']);
        const order = [];
        for (let i = 0; i < 3; i += 1) {
            const item = await ctx.queue.claimNextExecution({ workerId: 'worker_a', leaseMs: 60000, now: ctx.clock.now() });
            order.push(item.taskId);
        }
        assert.deepEqual(order, metas.map((m) => m.task.taskId));
    });
    it('11 earlier availableAt wins within priority', async () => {
        const ctx = await buildContext();
        const metas = await threeQueued(ctx, ['normal', 'normal', 'normal']);
        // Requeue the first-claimed item far into the future; it must drop last.
        const first = await ctx.queue.claimNextExecution({ workerId: 'worker_a', leaseMs: 60000, now: ctx.clock.now() });
        assert.equal(first.taskId, metas[0].task.taskId);
        await ctx.queue.releaseExecution({ taskId: first.taskId, ownerId: 'alice', executionId: first.executionId, workerId: 'worker_a', status: 'queued', availableAt: new Date(ctx.clock.now() + 3600000).toISOString(), now: ctx.clock.now() });
        const second = await ctx.queue.claimNextExecution({ workerId: 'worker_a', leaseMs: 60000, now: ctx.clock.now() });
        assert.equal(second.taskId, metas[1].task.taskId);
    });
    it('12 taskId breaks remaining ties deterministically', async () => {
        const store = new MemoryTaskQueueStore();
        const at = new Date(1700000000000).toISOString();
        const mk = (taskId) => ({ taskId, planId: 'plan_aaaaaaaaaaaaaaaaaaaaaaaa', executionId: `execution_${taskId.slice(5)}`, ownerId: 'alice', workspaceId: 'ws_1', priority: 'normal', enqueuedAt: at, availableAt: at });
        await store.enqueue(mk('task_ffffffffffffffffffffffff'));
        await store.enqueue(mk('task_000000000000000000000000'));
        const first = await store.claimNext({ workerId: 'w', now: 1700000000000, leaseMs: 1000 });
        assert.equal(first.taskId, 'task_000000000000000000000000');
    });
    it('13 claims consume in queue order', async () => {
        const ctx = await buildContext();
        await threeQueued(ctx, ['high', 'normal', 'low']);
        const seen = [];
        for (let i = 0; i < 3; i += 1) {
            const item = await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() });
            seen.push(item.priority);
        }
        assert.deepEqual(seen, ['high', 'normal', 'low']);
        assert.equal(await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() }), null);
    });
});

describe('P4-6 claim and lease', () => {
    async function oneQueued(ctx, priority = 'normal') {
        const task = await makeTask('alice', priority);
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        return { task, plan, executionId: started.executionId };
    }
    it('14 claim sets holder, lease and attempt', async () => {
        const ctx = await buildContext();
        const { task } = await oneQueued(ctx);
        const item = await ctx.queue.claimNextExecution({ workerId: 'worker_a', leaseMs: 45000, now: ctx.clock.now() });
        assert.equal(item.taskId, task.taskId);
        assert.equal(item.queueStatus, 'claimed');
        assert.equal(item.workerId, 'worker_a');
        assert.equal(item.attempt, 1);
        assert.ok(Date.parse(item.claimedAt) === ctx.clock.now());
        assert.ok(Date.parse(item.leaseExpiresAt) === ctx.clock.now() + 45000);
    });
    it('15 empty queue claims null', async () => {
        const ctx = await buildContext();
        assert.equal(await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 1000, now: ctx.clock.now() }), null);
    });
    it('16 future availableAt is skipped', async () => {
        const ctx = await buildContext();
        const { task } = await oneQueued(ctx);
        const claimed = await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() });
        await ctx.queue.releaseExecution({ taskId: claimed.taskId, ownerId: 'alice', executionId: claimed.executionId, workerId: 'w', status: 'queued', availableAt: new Date(ctx.clock.now() + 60000).toISOString(), now: ctx.clock.now() });
        assert.equal(await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() }), null);
        ctx.clock.advance(60001);
        const again = await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() });
        assert.equal(again.taskId, task.taskId);
    });
    it('17 two workers claim different items', async () => {
        const ctx = await buildContext();
        await oneQueued(ctx);
        await oneQueued(ctx);
        const a = await ctx.queue.claimNextExecution({ workerId: 'worker_a', leaseMs: 60000, now: ctx.clock.now() });
        const b = await ctx.queue.claimNextExecution({ workerId: 'worker_b', leaseMs: 60000, now: ctx.clock.now() });
        assert.ok(a && b);
        assert.notEqual(a.taskId, b.taskId);
    });
    it('18 second claim on one item returns null', async () => {
        const ctx = await buildContext();
        await oneQueued(ctx);
        const a = await ctx.queue.claimNextExecution({ workerId: 'worker_a', leaseMs: 60000, now: ctx.clock.now() });
        assert.ok(a);
        assert.equal(await ctx.queue.claimNextExecution({ workerId: 'worker_b', leaseMs: 60000, now: ctx.clock.now() }), null);
    });
    it('19 heartbeat renews the lease', async () => {
        const ctx = await buildContext();
        const { executionId, task } = await oneQueued(ctx);
        await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 10000, now: ctx.clock.now() });
        ctx.clock.advance(9000);
        const renewed = await ctx.queue.heartbeatExecution({ taskId: task.taskId, ownerId: 'alice', executionId, workerId: 'w', leaseMs: 10000, now: ctx.clock.now() });
        assert.ok(renewed);
        assert.ok(Date.parse(renewed.leaseExpiresAt) === ctx.clock.now() + 10000);
    });
    it('20 heartbeat from another worker fails', async () => {
        const ctx = await buildContext();
        const { executionId, task } = await oneQueued(ctx);
        await ctx.queue.claimNextExecution({ workerId: 'worker_a', leaseMs: 60000, now: ctx.clock.now() });
        assert.equal(await ctx.queue.heartbeatExecution({ taskId: task.taskId, ownerId: 'alice', executionId, workerId: 'worker_b', leaseMs: 60000, now: ctx.clock.now() }), null);
    });
    it('21 heartbeat on expired lease fails', async () => {
        const ctx = await buildContext();
        const { executionId, task } = await oneQueued(ctx);
        await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 10000, now: ctx.clock.now() });
        ctx.clock.advance(10001);
        assert.equal(await ctx.queue.heartbeatExecution({ taskId: task.taskId, ownerId: 'alice', executionId, workerId: 'w', leaseMs: 10000, now: ctx.clock.now() }), null);
    });
    it('22 markRunning transitions claimed only', async () => {
        const ctx = await buildContext();
        const { executionId, task } = await oneQueued(ctx);
        assert.equal(await ctx.queue.markExecutionRunning({ taskId: task.taskId, ownerId: 'alice', executionId, workerId: 'w' }), null);
        await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() });
        const running = await ctx.queue.markExecutionRunning({ taskId: task.taskId, ownerId: 'alice', executionId, workerId: 'w' });
        assert.equal(running.queueStatus, 'running');
    });
});

describe('P4-6 release and terminal mapping', () => {
    async function claimedFixture(ctx) {
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        const item = await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() });
        return { task, plan, executionId: started.executionId, item };
    }
    const ids = (f) => ({ taskId: f.task.taskId, ownerId: 'alice', executionId: f.executionId, workerId: 'w', now: 1700000000000 });
    it('23 requeue restores availability', async () => {
        const ctx = await buildContext();
        const f = await claimedFixture(ctx);
        const out = await ctx.queue.releaseExecution({ ...ids(f), status: 'queued', now: ctx.clock.now() });
        assert.equal(out.queueStatus, 'queued');
        assert.equal(out.workerId, null);
        assert.equal(out.leaseExpiresAt, null);
        assert.ok(Date.parse(out.availableAt) === ctx.clock.now());
    });
    it('24 completed stamps completedAt', async () => {
        const ctx = await buildContext();
        const f = await claimedFixture(ctx);
        const out = await ctx.queue.releaseExecution({ ...ids(f), status: 'completed', now: ctx.clock.now() });
        assert.equal(out.queueStatus, 'completed');
        assert.ok(Date.parse(out.completedAt) === ctx.clock.now());
    });
    it('25 paused leaves the runnable queue', async () => {
        const ctx = await buildContext();
        const f = await claimedFixture(ctx);
        const out = await ctx.queue.releaseExecution({ ...ids(f), status: 'paused', now: ctx.clock.now() });
        assert.equal(out.queueStatus, 'paused');
        assert.equal(await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() }), null);
    });
    it('26 stale leaves the runnable queue', async () => {
        const ctx = await buildContext();
        const f = await claimedFixture(ctx);
        const out = await ctx.queue.releaseExecution({ ...ids(f), status: 'stale', now: ctx.clock.now() });
        assert.equal(out.queueStatus, 'stale');
        assert.equal(await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() }), null);
    });
    it('27 release to claimed or running is rejected', async () => {
        const ctx = await buildContext();
        const f = await claimedFixture(ctx);
        await assert.rejects(
            ctx.queue.releaseExecution({ ...ids(f), status: 'claimed', now: ctx.clock.now() }),
            (e) => e.code === 'QUEUE_INVALID'
        );
        await assert.rejects(
            ctx.queue.releaseExecution({ ...ids(f), status: 'bogus', now: ctx.clock.now() }),
            (e) => e.code === 'QUEUE_INVALID'
        );
    });
    it('28 stale worker release is fenced out', async () => {
        const ctx = await buildContext();
        const f = await claimedFixture(ctx);
        assert.equal(await ctx.queue.releaseExecution({ ...ids(f), workerId: 'worker_evil', status: 'completed', now: ctx.clock.now() }), null);
        const kept = await ctx.queue.getQueueEntry(f.task.taskId, 'alice');
        assert.equal(kept.queueStatus, 'claimed');
        assert.equal(kept.workerId, 'w');
    });
    it('29 mapExecutionOutcome covers the lifecycle matrix', () => {
        const { mapExecutionOutcome } = require('../src/services/taskQueueService');
        assert.equal(mapExecutionOutcome('completed', 'completed'), 'completed');
        assert.equal(mapExecutionOutcome('failed', 'running'), 'failed');
        assert.equal(mapExecutionOutcome('executing', 'failed'), 'failed');
        assert.equal(mapExecutionOutcome('cancelled', 'running'), 'cancelled');
        assert.equal(mapExecutionOutcome('executing', 'cancelled'), 'cancelled');
        assert.equal(mapExecutionOutcome('paused', 'paused'), 'paused');
        assert.equal(mapExecutionOutcome('executing', 'paused'), 'paused');
        assert.equal(mapExecutionOutcome('executing', 'waiting_approval'), 'paused');
        assert.equal(mapExecutionOutcome('executing', 'running'), null);
        assert.equal(mapExecutionOutcome('ready', 'pending'), 'stale');
        assert.equal(mapExecutionOutcome('completed', 'running'), 'stale');
    });
});

describe('P4-6 isolation and cancel', () => {
    it('30 owner isolation on get and list', async () => {
        const ctx = await buildContext();
        const task = await makeTask('alice');
        const plan = await makeReadyPlan(ctx, task, undefined, 'alice');
        const started = await startExec(ctx, plan, 'alice');
        await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        assert.equal(await ctx.queue.getQueueEntry(task.taskId, 'bob'), null);
        assert.deepEqual(await ctx.queue.listQueue('bob'), []);
        assert.equal((await ctx.queue.listQueue('alice')).length, 1);
    });
    it('31 workspace is recorded and cross-owner invisible', async () => {
        const ctx = await buildContext();
        const task = await makeTask('alice');
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        const entry = await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        assert.equal(entry.workspaceId, task.workspaceId);
        assert.equal(await ctx.queue.getQueueEntry(task.taskId, 'mallory'), null);
    });
    it('32 cancel marks cancelled; terminal cancel is idempotent', async () => {
        const ctx = await buildContext();
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        const out = await ctx.queue.cancelExecution({ taskId: task.taskId, ownerId: 'alice', now: ctx.clock.now() });
        assert.equal(out.queueStatus, 'cancelled');
        assert.ok(Date.parse(out.completedAt) === ctx.clock.now());
        assert.equal(await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() }), null);
        const again = await ctx.queue.cancelExecution({ taskId: task.taskId, ownerId: 'alice', now: ctx.clock.now() });
        assert.equal(again.queueStatus, 'cancelled');
        assert.equal(await ctx.queue.cancelExecution({ taskId: 'task_ffffffffffffffffffffffff', ownerId: 'alice', now: ctx.clock.now() }), null);
    });
    it('33 requeue returns paused entries to runnable', async () => {
        const ctx = await buildContext();
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        await ctx.queue.pauseExecution({ taskId: task.taskId, ownerId: 'alice', now: ctx.clock.now() });
        assert.equal(await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() }), null);
        const second = await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        assert.equal(second.queueStatus, 'queued');
        const claimed = await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() });
        assert.equal(claimed.taskId, task.taskId);
    });
});

describe('P4-6 restart and failure recovery', () => {
    it('34 expired lease is reclaimable after restart', async () => {
        const ctx = await buildContext();
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        const first = await ctx.queue.claimNextExecution({ workerId: 'worker_old', leaseMs: 10000, now: ctx.clock.now() });
        assert.equal(first.attempt, 1);
        ctx.clock.advance(10001);
        const second = await ctx.queue.claimNextExecution({ workerId: 'worker_new', leaseMs: 10000, now: ctx.clock.now() });
        assert.equal(second.taskId, task.taskId);
        assert.equal(second.workerId, 'worker_new');
        assert.equal(second.attempt, 2);
    });
    it('35 unexpired lease blocks a second worker', async () => {
        const ctx = await buildContext();
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        await ctx.queue.claimNextExecution({ workerId: 'worker_a', leaseMs: 60000, now: ctx.clock.now() });
        ctx.clock.advance(1000);
        assert.equal(await ctx.queue.claimNextExecution({ workerId: 'worker_b', leaseMs: 60000, now: ctx.clock.now() }), null);
    });
    it('36 infrastructure requeue uses bounded backoff availability', async () => {
        const ctx = await buildContext();
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await ctx.queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        const claimed = await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() });
        const out = await ctx.queue.requeueAfterFailure({ taskId: claimed.taskId, ownerId: 'alice', executionId: claimed.executionId, workerId: 'w', delayMs: 5000, now: ctx.clock.now() });
        assert.equal(out.queueStatus, 'queued');
        assert.ok(Date.parse(out.availableAt) === ctx.clock.now() + 5000);
        assert.equal(await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() }), null);
        ctx.clock.advance(5001);
        const again = await ctx.queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() });
        assert.equal(again.taskId, task.taskId);
        assert.equal(again.attempt, 2);
    });
});

describe('P4-6 worker integration', () => {
    function workerWithQueue(ctx, options = {}) {
        const timers = [];
        const errors = [];
        const worker = new BackgroundExecutionWorker({
            plans: ctx.plans,
            tasks: ctx.tasks,
            workspaceService: ctx.workspaceService,
            planExecution: ctx.planExecution,
            queue: new TaskQueueService({ store: new MemoryTaskQueueStore(), plans: ctx.plans, tasks: ctx.tasks, now: ctx.clock.now }),
            id: options.id || 'worker_q',
            now: ctx.clock.now,
            setImmediateFn: (fn) => { timers.push({ fn, kind: 'immediate' }); return {}; },
            setTimeoutFn: (fn, delayMs) => {
                const handle = { fn, delayMs, unref() {} };
                timers.push(handle);
                return handle;
            },
            clearTimeoutFn: () => {},
            onError: (error) => { errors.push(error); },
            ...options.workerOptions
        });
        return { worker, timers, errors, queue: worker.queue };
    }
    it('37 worker claims high priority first across queued tasks', async () => {
        const ctx = await buildContext();
        const started = [];
        for (const priority of ['normal', 'normal', 'high']) {
            const task = await makeTask('alice', priority);
            const plan = await makeReadyPlan(ctx, task);
            const progress = await startExec(ctx, plan);
            started.push({ task, plan, executionId: progress.executionId });
            ctx.clock.advance(1000);
        }
        const { worker, queue } = workerWithQueue(ctx);
        for (const s of started) {
            // Deterministic FIFO: the worker helper's queue defaults to real
            // time, so three back-to-back enqueues can land in the same
            // millisecond and the taskId tiebreak (random hex) decides order.
            // Advance the fake clock and pass it explicitly per enqueue.
            ctx.clock.advance(1000);
            await queue.enqueueExecution({ taskId: s.task.taskId, planId: s.plan.planId, executionId: s.executionId, ownerId: 'alice', now: ctx.clock.now() });
        }
        for (let i = 0; i < 3; i += 1) {
            const out = await worker.runOnce();
            assert.equal(out.started, true, `run ${i} should start an execution`);
        }
        const order = ctx.executor.calls.map((c) => c.plan.planId);
        assert.deepEqual(order, [started[2].plan.planId, started[0].plan.planId, started[1].plan.planId]);
        await worker.stop();
    });
    it('38 sequential tasks run once each, no duplicates', async () => {
        const ctx = await buildContext();
        const { worker, queue } = workerWithQueue(ctx);
        const started = [];
        for (let i = 0; i < 2; i += 1) {
            const task = await makeTask();
            const plan = await makeReadyPlan(ctx, task);
            const progress = await startExec(ctx, plan);
            started.push({ task, plan, executionId: progress.executionId });
            ctx.clock.advance(1000);
            await queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: progress.executionId, ownerId: 'alice' });
        }
        await worker.runOnce();
        await worker.runOnce();
        assert.equal(ctx.executor.calls.length, 2);
        const plans = ctx.executor.calls.map((c) => c.plan.planId).sort();
        assert.deepEqual(plans, [started[0].plan.planId, started[1].plan.planId].sort());
        const leftovers = await queue.listQueue('alice');
        assert.ok(leftovers.every((e) => e.queueStatus === 'completed'));
        await worker.stop();
    });
    it('39 approval resume requeues and the worker picks it up', async () => {
        const ctx = await buildContext();
        const { worker, queue } = workerWithQueue(ctx, { id: 'worker_resume' });
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        await ctx.planExecution.pausePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await queue.pauseExecution({ taskId: task.taskId, ownerId: 'alice', now: ctx.clock.now() });
        let entry = await queue.getQueueEntry(task.taskId, 'alice');
        assert.equal(entry.queueStatus, 'paused');
        await ctx.planExecution.resumePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        entry = await queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        assert.equal(entry.queueStatus, 'queued');
        const out = await worker.runOnce();
        assert.equal(out.started, true);
        assert.equal(ctx.executor.calls.length, 1);
        entry = await queue.getQueueEntry(task.taskId, 'alice');
        assert.equal(entry.queueStatus, 'completed');
        await worker.stop();
    });
    it('40 stale queue claim cannot execute twice', async () => {
        const ctx = await buildContext();
        const { worker, queue } = workerWithQueue(ctx, { id: 'worker_b' });
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        const stale = await queue.claimNextExecution({ workerId: 'worker_stale', leaseMs: 60000, now: ctx.clock.now() });
        assert.ok(stale);
        const out = await worker.runOnce();
        assert.equal(out.started, true);
        assert.equal(ctx.executor.calls.length, 1);
        assert.equal(await queue.heartbeatExecution({ taskId: task.taskId, ownerId: 'alice', executionId: started.executionId, workerId: 'worker_stale', leaseMs: 60000, now: ctx.clock.now() }), null);
    });
    it('41 stopped worker claims nothing', async () => {
        const ctx = await buildContext();
        const { worker, queue } = workerWithQueue(ctx);
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        await worker.stop();
        const out = await worker.runOnce();
        assert.equal(out.started, false);
        const kept = await queue.getQueueEntry(task.taskId, 'alice');
        assert.equal(kept.queueStatus, 'queued');
    });
    it('42 infrastructure failure backs off the queue entry', async () => {
        const ctx = await buildContext();
        const { worker, queue } = workerWithQueue(ctx, { id: 'worker_boom' });
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        // Infrastructure failure OUTSIDE agent semantics: the plan store
        // itself throws, so PlanExecutionService never sees it and the
        // worker must requeue with backoff instead of failing terminally.
        const realGetPlan = ctx.plans.getPlan.bind(ctx.plans);
        let calls = 0;
        ctx.plans.getPlan = async (...args) => {
            calls += 1;
            // Call 1 validates the claim; call 2 runs inside the bounded
            // execution, where a store throw means infrastructure failure.
            if (calls === 2) throw Object.assign(new Error('db gone'), { status: 500 });
            return realGetPlan(...args);
        };
        let out;
        try {
            out = await worker.runOnce();
        } finally {
            ctx.plans.getPlan = realGetPlan;
        }
        assert.equal(out.started, true);
        const entry = await queue.getQueueEntry(task.taskId, 'alice');
        assert.equal(entry.queueStatus, 'queued');
        assert.ok(Date.parse(entry.availableAt) > ctx.clock.now());
        assert.equal(entry.attempt, 1);
        ctx.clock.advance(60001);
        const again = await queue.claimNextExecution({ workerId: 'w', leaseMs: 60000, now: ctx.clock.now() });
        assert.equal(again.taskId, task.taskId);
        await worker.stop();
    });
    it('43 no duplicate agent execution across workers', async () => {        const ctx = await buildContext();
        const { worker: workerA, queue } = workerWithQueue(ctx, { id: 'worker_dup_a' });
        const workerB = new BackgroundExecutionWorker({
            plans: ctx.plans, tasks: ctx.tasks, workspaceService: ctx.workspaceService,
            planExecution: ctx.planExecution, queue,
            id: 'worker_dup_b', now: ctx.clock.now,
            setImmediateFn: () => ({}), setTimeoutFn: () => ({ unref() {} }), clearTimeoutFn: () => {},
            onError: () => {}
        });
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        // Worker A grabs only the queue claim, then worker B runs fully.
        const held = await queue.claimNextExecution({ workerId: 'worker_dup_a', leaseMs: 60000, now: ctx.clock.now() });
        assert.ok(held);
        const outB = await workerB.runOnce();
        assert.equal(outB.started, true);
        assert.equal(ctx.executor.calls.length, 1);
        // A's stale holder handle can no longer mutate or heartbeat.
        assert.equal(await queue.heartbeatExecution({ taskId: task.taskId, ownerId: 'alice', executionId: started.executionId, workerId: 'worker_dup_a', leaseMs: 60000, now: ctx.clock.now() }), null);
        const entry = await queue.getQueueEntry(task.taskId, 'alice');
        assert.equal(entry.queueStatus, 'completed');
        await workerA.stop();
        await workerB.stop();
    });
    it('48 queue heartbeat loss aborts the run without duplicating work', async () => {
        const ctx = await buildContext();
        const timers = [];
        const errors = [];
        const worker = new BackgroundExecutionWorker({
            plans: ctx.plans, tasks: ctx.tasks, workspaceService: ctx.workspaceService,
            planExecution: ctx.planExecution,
            queue: new TaskQueueService({ store: new MemoryTaskQueueStore(), plans: ctx.plans, tasks: ctx.tasks, now: ctx.clock.now }),
            id: 'worker_hbq', now: ctx.clock.now,
            setImmediateFn: (fn) => { timers.push({ fn, kind: 'immediate' }); return {}; },
            setTimeoutFn: (fn, delayMs) => { const h = { fn, delayMs, unref() {} }; timers.push(h); return h; },
            clearTimeoutFn: () => {},
            onError: (error) => { errors.push(error); }
        });
        const queue = worker.queue;
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await queue.enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        // Gate the agent call so the run is still in-flight when the
        // heartbeat fires.
        let releaseGate;
        const gate = new Promise((resolve) => { releaseGate = resolve; });
        ctx.executor.onExecute = () => gate.then(() => ({ ok: true, code: 'AGENT_COMPLETED', finalStatus: 'completed' }));
        const running = worker.runOnce();
        for (let i = 0; i < 1000 && !worker.active; i += 1) await Promise.resolve();
        assert.ok(worker.active, 'run is in-flight');
        const controller = worker.active.controller;
        // Simulate queue lease loss (e.g. reclaimed elsewhere): renewal fails.
        queue.heartbeatExecution = async () => null;
        const beat = timers.find((t) => typeof t.fn === 'function' && t.delayMs !== undefined);
        assert.ok(beat, 'heartbeat timer scheduled');
        await beat.fn();
        for (let i = 0; i < 1000 && !controller.signal.aborted; i += 1) await Promise.resolve();
        assert.equal(controller.signal.aborted, true, 'lease loss aborts the run');
        releaseGate();
        await running;
        assert.equal(ctx.executor.calls.length, 1, 'agent ran exactly once');
        const entry = await queue.getQueueEntry(task.taskId, 'alice');
        assert.ok(['queued', 'completed'].includes(entry.queueStatus), `safe end state, got ${entry.queueStatus}`);
        await worker.stop();
    });
    it('49 service cancel marks plan cancelled and queue cancelled', async () => {
        const ctx = await buildContext();
        const fakeWorker = { wake: () => true };
        const service = new BackgroundExecutionService({
            plans: ctx.plans, tasks: ctx.tasks, planExecution: ctx.planExecution,
            queue: new TaskQueueService({ store: new MemoryTaskQueueStore(), plans: ctx.plans, tasks: ctx.tasks, now: ctx.clock.now }),
            worker: fakeWorker
        });
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.ok(started.executionId);
        let entry = await service.queue.getQueueEntry(task.taskId, 'alice');
        assert.equal(entry.queueStatus, 'queued');
        await service.cancelBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        entry = await service.queue.getQueueEntry(task.taskId, 'alice');
        assert.equal(entry.queueStatus, 'cancelled');
        const stored = await ctx.plans.getPlan(plan.planId, 'alice');
        assert.equal(stored.status, 'cancelled');
    });
    it('50 service start/pause/resume drives queue lifecycle', async () => {
        const ctx = await buildContext();
        const fakeWorker = { wake: () => true };
        const service = new BackgroundExecutionService({
            plans: ctx.plans, tasks: ctx.tasks, planExecution: ctx.planExecution,
            queue: new TaskQueueService({ store: new MemoryTaskQueueStore(), plans: ctx.plans, tasks: ctx.tasks, now: ctx.clock.now }),
            worker: fakeWorker
        });
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        let entry = await service.queue.getQueueEntry(task.taskId, 'alice');
        assert.equal(entry.queueStatus, 'queued');
        assert.equal(entry.executionId, started.executionId);
        await service.pauseBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        entry = await service.queue.getQueueEntry(task.taskId, 'alice');
        assert.equal(entry.queueStatus, 'paused');
        await service.resumeBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        entry = await service.queue.getQueueEntry(task.taskId, 'alice');
        assert.equal(entry.queueStatus, 'queued');
        assert.equal(entry.executionId, started.executionId, 'no new executionId on resume');
    });
});

describe('P4-6 queue API', () => {
    // API routes serve the shared default queue service, so these tests
    // enqueue through it (same shared memory stores the other suites use).
    const sharedQueue = () => new TaskQueueService({
        plans: PlanService.default(), tasks: TaskService.default(), now: () => Date.now()
    });
    it('44 list returns ordered owner entries', async () => {
        const ctx = await buildContext();
        const metas = [];
        for (const priority of ['low', 'normal', 'high']) {
            const task = await makeTask('alice', priority);
            const plan = await makeReadyPlan(ctx, task);
            const started = await startExec(ctx, plan);
            metas.push({ task, plan, executionId: started.executionId });
        }
        const svc = { queue: sharedQueue() };
        for (const m of metas) {
            await svc.queue.enqueueExecution({ taskId: m.task.taskId, planId: m.plan.planId, executionId: m.executionId, ownerId: 'alice' });
        }
        const res = await apiFetch('/api/tasks/queue', { user: 'alice' });
        assert.equal(res.status, 200);
        assert.deepEqual(res.data.queue.map((e) => e.priority), ['high', 'normal', 'low']);
    });
    it('45 single entry fetch', async () => {
        const ctx = await buildContext();
        const task = await makeTask();
        const plan = await makeReadyPlan(ctx, task);
        const started = await startExec(ctx, plan);
        await sharedQueue().enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        const res = await apiFetch(`/api/tasks/queue/${task.taskId}`, { user: 'alice' });
        assert.equal(res.status, 200);
        assert.equal(res.data.taskId, task.taskId);
        assert.equal(res.data.queueStatus, 'queued');
    });
    it('46 cross-owner queue access is 404', async () => {
        const ctx = await buildContext();
        const task = await makeTask('alice');
        const plan = await makeReadyPlan(ctx, task, undefined, 'alice');
        const started = await startExec(ctx, plan, 'alice');
        await sharedQueue().enqueueExecution({ taskId: task.taskId, planId: plan.planId, executionId: started.executionId, ownerId: 'alice' });
        const res = await apiFetch(`/api/tasks/queue/${task.taskId}`, { user: 'bob' });
        assert.equal(res.status, 404);
        const list = await apiFetch('/api/tasks/queue', { user: 'bob' });
        assert.equal(list.status, 200);
        assert.deepEqual(list.data.queue, []);
    });
    it('47 queue API requires auth', async () => {
        const list = await apiFetch('/api/tasks/queue', { user: null });
        assert.equal(list.status, 401);
        const one = await apiFetch('/api/tasks/queue/task_aaaaaaaaaaaaaaaaaaaaaaaa', { user: null });
        assert.equal(one.status, 401);
    });
});
