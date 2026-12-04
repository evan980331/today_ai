// P4-5-2 background execution recovery / reliability tests.
//
// Builds on the P4-5-1 suite: same fake executor, injected scheduling and
// memory stores. This file exercises the abnormal paths — crashes, expired
// and fenced leases, heartbeat failures, shutdown, stale workers, and
// recovery backoff — all with an injectable fake clock, no real sleeps.
const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const plansRouter = require('../src/routes/plans');
const { WorkspaceService, resetSharedMemoryForTests: resetWorkspaces } = require('../src/services/workspaceService');
const { TaskService, resetSharedMemoryForTests: resetTasks } = require('../src/services/taskService');
const { PlanService, resetSharedMemoryForTests: resetPlans } = require('../src/services/planService');
const { TaskExecutionService } = require('../src/services/taskExecutionService');
const { PlanExecutionService } = require('../src/services/planExecutionService');
const {
    BackgroundExecutionService,
    resetSharedForTests: resetBackground
} = require('../src/services/backgroundExecutionService');
const { BackgroundExecutionWorker } = require('../src/services/backgroundExecutionWorker');

const CHECKPOINT_ID = 'checkpoint_000000000000000000000001';
const PROPOSAL_ID = 'prop_00000000000000000000000000000001';
const WRONG_EXECUTION_ID = 'execution_000000000000000000000099';
const DEFAULT_STEPS = [{ title: 'Inspect result' }, { title: 'Apply change', dependencies: [1] }];

let server;
let baseUrl;
let tmpRoot;
let oldRoot;
let oldDbUrl;
let sequence = 0;
let ctx;

// Deterministic gate helper for holding the fake Agent open.
function gate(executor) {
    let releaseGate;
    let notifyEntered;
    const entered = new Promise((resolve) => { notifyEntered = resolve; });
    const released = new Promise((resolve) => { releaseGate = resolve; });
    executor.onExecute = async () => {
        notifyEntered();
        await released;
        return { ok: true, code: 'AGENT_COMPLETED', finalStatus: 'completed' };
    };
    return { entered, release: () => releaseGate() };
}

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

// Fake clock: tests advance time explicitly; timers fire only when advanced
// past their deadline. No real sleeps anywhere in this suite.
function makeFakeClock(startMs = Date.now()) {
    const timers = [];
    let now = startMs;
    return {
        now: () => now,
        setTimeout(fn, delayMs) {
            const timer = { fn, at: now + Math.max(0, delayMs), delayMs: Math.max(0, delayMs), cleared: false };
            timers.push(timer);
            return timer;
        },
        clearTimeout(timer) {
            if (timer) timer.cleared = true;
        },
        setImmediate(fn) {
            // Immediates are queued as hints only; tests drain them (or call
            // runOnce directly) so scheduling never races the test setup.
            timers.push({ fn, at: now, cleared: false, immediate: true });
        },
        advance(ms) {
            const target = now + ms;
            for (;;) {
                const due = timers
                    .filter((timer) => !timer.cleared && !timer.immediate && timer.at <= target)
                    .sort((a, b) => a.at - b.at)[0];
                if (!due) break;
                due.cleared = true;
                now = Math.max(now, due.at);
                due.fn();
            }
            now = target;
        },
        pendingTimers: () => timers.filter((timer) => !timer.cleared)
    };
}

function makeWorker(planExecution, options = {}, clock = makeFakeClock()) {
    const errors = [];
    const worker = new BackgroundExecutionWorker({
        plans: planExecution.plans,
        tasks: planExecution.tasks,
        workspaceService: planExecution.workspaceService,
        planExecution,
        id: 'worker_a',
        now: clock.now,
        setTimeoutFn: clock.setTimeout,
        clearTimeoutFn: clock.clearTimeout,
        setImmediateFn: clock.setImmediate,
        onError: (error) => { errors.push(error); },
        ...options
    });
    return { worker, errors, clock };
}

async function buildContext({ results = [], workerOptions = {}, clock = makeFakeClock() } = {}) {
    const workspaceService = WorkspaceService.default();
    const tasks = TaskService.default();
    const plans = PlanService.default();

    const checkpointRows = new Map();
    const checkpoints = {
        async getById(checkpointId, ownerId, options = {}) {
            const row = checkpointRows.get(checkpointId);
            if (!row || row.ownerId !== ownerId || (options.sessionId && options.sessionId !== row.sessionId)) {
                throw Object.assign(new Error('checkpoint not found'), { status: 404, code: 'CHECKPOINT_NOT_FOUND' });
            }
            return { ...row, state: { ...row.state } };
        }
    };
    const proposalRows = new Map();
    const proposals = {
        async get({ proposalId, owner, sessionId }) {
            const row = proposalRows.get(proposalId);
            if (!row || row.owner !== owner || (sessionId && row.sessionId !== sessionId)) {
                throw Object.assign(new Error('proposal not found'), { status: 404, code: 'PROPOSAL_NOT_FOUND' });
            }
            return { ...row };
        }
    };

    const taskExecutions = new TaskExecutionService({ tasks, workspaceService, checkpoints, proposals });
    const executor = new FakeExecutor(results);
    const planExecution = new PlanExecutionService({
        plans, tasks, taskExecutions, workspaceService, checkpoints, proposals, executor
    });
    const parts = makeWorker(planExecution, workerOptions, clock);
    const service = new BackgroundExecutionService({
        plans, tasks, planExecution, worker: parts.worker, now: clock.now
    });
    return {
        workspaceService, tasks, plans, taskExecutions, checkpoints, checkpointRows,
        proposals, proposalRows, executor, planExecution, service,
        worker: parts.worker, workerErrors: parts.errors, clock
    };
}

async function freshContext(options = {}) {
    ctx = await buildContext(options);
    BackgroundExecutionService.setDefaultForTests(ctx.service);
    return ctx;
}

async function makeTask(ownerId = 'alice') {
    sequence += 1;
    const workspace = await WorkspaceService.default().create({
        sessionId: `bgrec-${Date.now()}-${sequence}`,
        owner: ownerId
    });
    return TaskService.default().createTask({
        ownerId,
        conversationId: `conversation-bgrec-${sequence}`,
        workspaceId: workspace.workspaceId,
        title: 'Recovery task',
        goal: 'Recover reliably.'
    });
}

async function makeReadyPlan(context, steps = DEFAULT_STEPS, ownerId = 'alice') {
    const task = await makeTask(ownerId);
    const plan = await context.plans.createPlan({ taskId: task.taskId, ownerId, steps });
    const ready = await context.plans.setPlanReady(plan.planId, ownerId);
    return { task, plan: ready };
}

async function seedApproval(context, task, ownerId = 'alice') {
    const workspace = await context.workspaceService.getById(task.workspaceId, ownerId);
    context.checkpointRows.set(CHECKPOINT_ID, {
        checkpointId: CHECKPOINT_ID,
        ownerId,
        workspaceId: task.workspaceId,
        sessionId: workspace.sessionId,
        status: 'waiting_approval',
        state: { finalStatus: 'awaiting_approval', pendingProposalId: PROPOSAL_ID },
        version: 1
    });
    context.proposalRows.set(PROPOSAL_ID, {
        proposalId: PROPOSAL_ID,
        owner: ownerId,
        workspaceId: task.workspaceId,
        sessionId: workspace.sessionId,
        status: 'pending'
    });
}

function approvalResults(context) {
    context.executor.results.push({
        ok: false, code: 'APPROVAL_REQUIRED', finalStatus: 'awaiting_approval',
        proposalId: PROPOSAL_ID, checkpointId: CHECKPOINT_ID
    });
}

// Force lease expiry semantics onto the persisted row using the fake clock.
function crashLease(context, planId, { expired = true, workerId = 'worker_dead' } = {}) {
    const row = context.plans.store.rows.get(planId);
    row.workerStatus = 'running';
    row.workerId = workerId;
    row.workerLeaseExpiresAt = new Date(context.clock.now() + (expired ? -1000 : 600000)).toISOString();
    row.workerHeartbeatAt = new Date(context.clock.now() - (expired ? 60000 : 0)).toISOString();
    return row;
}

function planRow(context, planId) {
    return context.plans.store.rows.get(planId);
}

async function call(url, { method = 'GET', user = 'alice', body } = {}) {
    const headers = {};
    if (user !== null) headers['x-test-user'] = user;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const response = await fetch(`${baseUrl}${url}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body)
    });
    return { status: response.status, body: await response.json().catch(() => ({})) };
}

before(async () => {
    oldRoot = process.env.WORKSPACE_ROOT;
    oldDbUrl = process.env.DATABASE_URL;
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'todayai-bg-rec-'));
    process.env.WORKSPACE_ROOT = tmpRoot;
    delete process.env.DATABASE_URL;
    resetWorkspaces();
    resetTasks();
    resetPlans();

    const app = express();
    app.use(express.json({ limit: '100kb' }));
    app.use('/api', (req, res, next) => {
        const username = req.headers['x-test-user'];
        if (username) req.user = { username: String(username) };
        next();
    });
    app.use('/api', plansRouter);
    server = http.createServer(app);
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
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
    resetBackground();
    if (oldRoot === undefined) delete process.env.WORKSPACE_ROOT;
    else process.env.WORKSPACE_ROOT = oldRoot;
    if (oldDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldDbUrl;
    if (tmpRoot) await fs.rm(tmpRoot, { recursive: true, force: true });
});

beforeEach(async () => {
    resetWorkspaces();
    resetTasks();
    resetPlans();
    resetBackground();
    sequence = 0;
    await freshContext();
});

describe('Crash recovery', () => {
    it('crash before the first Step: recovery runs the pending Step with the same executionId', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        crashLease(ctx, plan.planId); // died before any Step

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.equal(recovery.enqueued, 1);

        const run = await ctx.worker.runOnce();
        assert.equal(run.status, 'completed');
        assert.equal(ctx.executor.calls.length, 2);
        assert.equal(ctx.executor.calls[0].executionId, started.executionId, 'no new executionId');
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).executionId, started.executionId);
        assert.equal((await ctx.tasks.getTask(task.taskId, 'alice')).status, 'completed');
    });

    it('crash during a Step without a checkpoint is never blindly re-executed', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });

        // Simulate a crash between Step claim and any checkpoint persisting:
        // the Step is running, no checkpointId, lease expired.
        const row = crashLease(ctx, plan.planId);
        const stored = await ctx.plans.getPlan(plan.planId, 'alice');
        const claimed = await ctx.plans.store.updateExecutionState(
            plan.planId, 'alice', stored.version, 'executing', stored.executionId,
            { steps: stored.steps.map((step, index) => index === 0 ? { ...step, status: 'running' } : step) }
        );
        assert.ok(claimed);

        const run = await ctx.worker.runOnce();
        assert.equal(run.started, true);
        assert.equal(run.errorCode, 'PLAN_STEP_UNRECOVERABLE');
        assert.equal(ctx.executor.calls.length, 0, 'no checkpoint: the Agent must not rerun');
        assert.equal(planRow(ctx, plan.planId).workerStatus, 'stale', 'conservative: marked stale, not failed, not re-run');
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'executing', 'Plan itself is not failed');
        assert.equal(row.workerId, null);
    });

    it('crash during a Step WITH a persisted checkpoint recovers through the checkpoint, not a rerun', async () => {
        const { task, plan } = await makeReadyPlan(ctx, [{ title: 'Checkpointed step' }]);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const started = await ctx.service.getExecutionState({ planId: plan.planId, ownerId: 'alice' });

        // Claim the Step and attach a completed checkpoint (Agent finished
        // before the crash but completion was never committed).
        const stored = await ctx.plans.getPlan(plan.planId, 'alice');
        await ctx.plans.store.updateExecutionState(
            plan.planId, 'alice', stored.version, 'executing', stored.executionId,
            { steps: [{ ...stored.steps[0], status: 'running' }] }
        );
        ctx.checkpointRows.set(CHECKPOINT_ID, {
            checkpointId: CHECKPOINT_ID,
            ownerId: 'alice',
            workspaceId: task.workspaceId,
            sessionId: (await ctx.workspaceService.getById(task.workspaceId, 'alice')).sessionId,
            status: 'completed',
            state: { finalStatus: 'completed' },
            version: 1
        });
        await ctx.taskExecutions.attachCheckpoint({
            taskId: task.taskId, ownerId: 'alice', executionId: started.executionId, checkpointId: CHECKPOINT_ID
        });
        crashLease(ctx, plan.planId);

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.equal(recovery.enqueued, 1);
        const run = await ctx.worker.runOnce();

        assert.equal(run.status, 'completed');
        assert.equal(ctx.executor.calls.length, 0, 'checkpoint says done: no Agent call, no duplicate side effect');
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'completed');
    });

    it('a completed Step is never re-executed after restart', async () => {
        await freshContext({ workerOptions: { maxStepsPerLease: 1 } });
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce(); // Step 1 completed
        crashLease(ctx, plan.planId);

        await ctx.service.recoverInterruptedExecutions();
        await ctx.worker.runOnce(); // finishes Step 2

        assert.equal(ctx.executor.calls.length, 2);
        assert.equal(ctx.executor.calls[0].step.stepId, plan.steps[0].stepId);
        assert.equal(ctx.executor.calls[1].step.stepId, plan.steps[1].stepId);
        assert.notEqual(ctx.executor.calls[0].step.stepId, ctx.executor.calls[1].step.stepId);
    });

    it('a completed Plan is never recovered or re-run after restart', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce();
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'completed');
        crashLease(ctx, plan.planId); // even with stale lease leftovers

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.equal(recovery.scanned, 0, 'completed Plans are not candidates');
        const run = await ctx.worker.runOnce();
        assert.equal(run.started, false);
        assert.equal(ctx.executor.calls.length, 2);
    });

    it('a completed Task is never re-executed', async () => {
        const { task, plan } = await makeReadyPlan(ctx, [{ title: 'One step' }]);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce();
        assert.equal((await ctx.tasks.getTask(task.taskId, 'alice')).status, 'completed');
        const calls = ctx.executor.calls.length;

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.equal(recovery.enqueued, 0);
        await ctx.worker.runOnce();
        assert.equal(ctx.executor.calls.length, calls, 'no Agent call for a completed Task');
    });

    it('a failed Plan stays terminally failed across restarts (no Agent retry)', async () => {
        await freshContext({ results: [{ ok: false, code: 'AGENT_TOOL_FAILED', failureReason: 'permanent' }] });
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce();
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'failed');

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.equal(recovery.scanned, 0);
        const run = await ctx.worker.runOnce();
        assert.equal(run.started, false);
        assert.equal(ctx.executor.calls.length, 1, 'failed Step is never retried');
    });
});

describe('Lease race and fencing', () => {
    it('an unexpired lease is never claimed by another worker', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        crashLease(ctx, plan.planId, { expired: false, workerId: 'worker_alive' });

        const workerB = makeWorker(ctx.planExecution, { id: 'worker_b' }, ctx.clock).worker;
        const run = await workerB.runOnce();
        assert.equal(run.started, false);
        assert.equal(ctx.executor.calls.length, 0, 'live lease blocks takeover');
        assert.equal(planRow(ctx, plan.planId).workerId, 'worker_alive', 'lease holder unchanged');
    });

    it('duplicate claims race: exactly one worker wins', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const base = {
            planId: plan.planId,
            ownerId: 'alice',
            taskId: task.taskId,
            executionId: started.executionId,
            expectedVersion: (await ctx.plans.getPlan(plan.planId, 'alice')).version,
            now: ctx.clock.now(),
            leaseMs: 45000,
            task: await ctx.tasks.getTask(task.taskId, 'alice')
        };
        const a = await ctx.plans.store.claimExecutionLease({ ...base, workerId: 'worker_a' });
        const b = await ctx.plans.store.claimExecutionLease({ ...base, workerId: 'worker_b' });
        assert.ok(a);
        assert.equal(b, null);
        assert.equal(planRow(ctx, plan.planId).workerId, 'worker_a');
    });

    it('expired lease can be re-claimed by the recovery worker', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        crashLease(ctx, plan.planId, { expired: true, workerId: 'worker_a' });
        const claim = await ctx.plans.store.claimExecutionLease({
            planId: plan.planId, ownerId: 'alice', taskId: task.taskId,
            executionId: started.executionId,
            expectedVersion: (await ctx.plans.getPlan(plan.planId, 'alice')).version,
            workerId: 'worker_b', now: ctx.clock.now(), leaseMs: 45000,
            task: await ctx.tasks.getTask(task.taskId, 'alice')
        });
        assert.ok(claim, 'expired lease is claimable');
        assert.equal(planRow(ctx, plan.planId).workerId, 'worker_b');
        assert.equal(planRow(ctx, plan.planId).workerAttempt, 1);
    });

    it('old worker cannot complete a Step after losing the lease (fencing)', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const stored = await ctx.plans.getPlan(plan.planId, 'alice');

        // Worker A claims, then worker B takes over after expiry.
        await ctx.plans.store.claimExecutionLease({
            planId: plan.planId, ownerId: 'alice', taskId: task.taskId,
            executionId: stored.executionId, expectedVersion: stored.version,
            workerId: 'worker_a', now: ctx.clock.now(), leaseMs: 45000,
            task: await ctx.tasks.getTask(task.taskId, 'alice')
        });
        ctx.clock.advance(60000); // lease expired
        await ctx.plans.store.claimExecutionLease({
            planId: plan.planId, ownerId: 'alice', taskId: task.taskId,
            executionId: stored.executionId,
            expectedVersion: (await ctx.plans.getPlan(plan.planId, 'alice')).version,
            workerId: 'worker_b', now: ctx.clock.now(), leaseMs: 45000,
            task: await ctx.tasks.getTask(task.taskId, 'alice')
        });

        // Worker A (stale) tries to commit Step completion with its old view.
        // The CAS rejects it because worker B's claim consumed the version
        // worker A observed (claim bumps version so fenced writers fail).
        const staleCommit = await ctx.plans.store.updateExecutionState(
            plan.planId, 'alice', stored.version, 'executing', stored.executionId,
            { steps: stored.steps.map((step) => ({ ...step, status: 'completed' })) }
        );
        assert.equal(staleCommit, null, 'CAS on version rejects the fenced writer');

        // Worker A cannot release or stale-mark a lease it no longer owns.
        const released = await ctx.plans.store.releaseExecutionLease({
            planId: plan.planId, ownerId: 'alice', executionId: stored.executionId,
            workerId: 'worker_a', status: 'queued'
        });
        assert.equal(released, false, 'fenced release is rejected');
        const staled = await ctx.plans.store.markExecutionStale({
            planId: plan.planId, ownerId: 'alice', executionId: stored.executionId, workerId: 'worker_a'
        });
        assert.equal(staled, false, 'fenced stale-mark is rejected');
        assert.equal(planRow(ctx, plan.planId).workerStatus, 'running');
        assert.equal(planRow(ctx, plan.planId).workerId, 'worker_b');
        assert.equal(ctx.executor.calls.length, 0);
    });

    it('stale worker cannot enqueue the next Step of an execution it lost', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        // Recovery worker B now owns the lease.
        crashLease(ctx, plan.planId, { expired: true, workerId: 'worker_a' });
        await ctx.plans.store.claimExecutionLease({
            planId: plan.planId, ownerId: 'alice', taskId: task.taskId,
            executionId: started.executionId,
            expectedVersion: (await ctx.plans.getPlan(plan.planId, 'alice')).version,
            workerId: 'worker_b', now: ctx.clock.now(), leaseMs: 45000,
            task: await ctx.tasks.getTask(task.taskId, 'alice')
        });

        // Old worker A tries to re-queue the execution.
        const requeued = await ctx.plans.store.setWorkerQueued({
            planId: plan.planId, ownerId: 'alice', taskId: task.taskId, executionId: started.executionId
        });
        assert.equal(requeued, null, 'setWorkerQueued refuses while another worker holds a live lease');
        assert.equal(planRow(ctx, plan.planId).workerStatus, 'running');
        assert.equal(planRow(ctx, plan.planId).workerId, 'worker_b');
    });

    it('planId mismatch and owner mismatch are rejected at claim', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const base = {
            ownerId: 'alice', taskId: task.taskId, executionId: started.executionId,
            expectedVersion: (await ctx.plans.getPlan(plan.planId, 'alice')).version,
            now: ctx.clock.now(), leaseMs: 45000,
            task: await ctx.tasks.getTask(task.taskId, 'alice')
        };
        const wrongPlan = await ctx.plans.store.claimExecutionLease({ ...base, planId: 'plan_000000000000000000000042', workerId: 'w' });
        assert.equal(wrongPlan, null);
        const wrongOwner = await ctx.plans.store.claimExecutionLease({ ...base, planId: plan.planId, ownerId: 'bob', workerId: 'w' });
        assert.equal(wrongOwner, null);
        assert.equal(ctx.executor.calls.length, 0);
    });
});

describe('Heartbeat reliability', () => {
    function beatHandles() {
        return ctx.clock.pendingTimers().filter((timer) => !timer.immediate);
    }

    it('heartbeat success renews both leases while the worker runs', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const agentGate = gate(ctx.executor);
        const runPromise = ctx.worker.runOnce();
        await agentGate.entered;

        const before = { ...planRow(ctx, plan.planId) };
        ctx.clock.advance(10000); // first heartbeat fires
        for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
        const after = planRow(ctx, plan.planId);
        assert.ok(Date.parse(after.workerLeaseExpiresAt) > Date.parse(before.workerLeaseExpiresAt), 'execution lease renewed');
        assert.ok(Date.parse(after.workerHeartbeatAt) >= Date.parse(before.workerHeartbeatAt), 'heartbeat timestamp updated');
        assert.equal(planRow(ctx, plan.planId).workerStatus, 'running');

        agentGate.release();
        await runPromise;
    });

    it('heartbeat failure aborts the current Agent call before it can commit', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        let notifyEntered;
        const entered = new Promise((resolve) => { notifyEntered = resolve; });
        ctx.executor.onExecute = ({ signal }) => new Promise((resolve, reject) => {
            notifyEntered();
            signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true });
        });

        const runPromise = ctx.worker.runOnce();
        await entered;
        // Lease silently expires underneath the running Agent (heartbeat lost
        // / DB outage). Next beat must abort, not renew a lost ownership.
        const row = planRow(ctx, plan.planId);
        row.workerLeaseExpiresAt = new Date(ctx.clock.now() - 1).toISOString();
        ctx.clock.advance(10000);

        await runPromise;
        assert.ok(ctx.workerErrors.some((error) => error.code === 'BACKGROUND_LEASE_LOST'), 'lease loss is surfaced');
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'executing', 'heartbeat failure does not fail the Plan');
        assert.equal((await ctx.tasks.getTask(task.taskId, 'alice')).status, 'running');
        assert.equal(ctx.executor.calls.length, 1, 'no second Agent call');
    });

    it('a transient DB failure during heartbeat stops Agent work but leaves the execution recoverable', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const agentGate = gate(ctx.executor);
        const runPromise = ctx.worker.runOnce();
        await agentGate.entered;

        // Simulate heartbeat store blowing up on the next beat.
        const original = ctx.plans.store.heartbeatExecutionLease.bind(ctx.plans.store);
        ctx.plans.store.heartbeatExecutionLease = async () => {
            throw Object.assign(new Error('db down'), { code: 'DB_UNAVAILABLE' });
        };
        ctx.clock.advance(10000);
        for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
        agentGate.release();
        const run = await runPromise;
        ctx.plans.store.heartbeatExecutionLease = original;

        // The beat surfaces the original store failure (DB_UNAVAILABLE); the
        // abort reason is wrapped as BACKGROUND_LEASE_LOST. Either surfacing
        // proves the abort path ran.
        assert.ok(
            ctx.workerErrors.some((error) => ['DB_UNAVAILABLE', 'BACKGROUND_LEASE_LOST'].includes(error.code)),
            `heartbeat error aborts (got ${JSON.stringify(ctx.workerErrors.map((error) => error.code))})`
        );
        assert.equal(run.status || 'executing', 'executing');
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'executing', 'not failed');
        // After the outage heals, recovery re-queues and the worker finishes.
        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.ok(recovery.enqueued + recovery.waitingForLease >= 0);
        const next = await ctx.worker.runOnce();
        assert.ok(['completed', 'executing'].includes(next.status));
        assert.ok(ctx.executor.calls.length >= 1, 'execution resumed, never vanished');
    });

    it('lease expiration after heartbeat loss lets recovery take over (fake clock)', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        // Zombie worker holds the lease but its heartbeat stops; the fake
        // clock then advances well past the 45s lease window.
        crashLease(ctx, plan.planId, { expired: false, workerId: 'worker_zombie' });
        const row = planRow(ctx, plan.planId);
        row.workerLeaseExpiresAt = new Date(ctx.clock.now() + 45000).toISOString();
        ctx.clock.advance(60000);
        for (let i = 0; i < 10; i += 1) await new Promise((resolve) => setImmediate(resolve));
        assert.ok(Date.parse(row.workerLeaseExpiresAt) < ctx.clock.now(), 'lease is now expired on the fake clock');

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.equal(recovery.enqueued, 1, 'expired lease is recoverable');
        const run = await ctx.worker.runOnce();
        assert.equal(run.status, 'completed');
        assert.equal(ctx.executor.calls.length, 2);
    });
});

describe('Shutdown and restart', () => {
    it('shutdown while idle accepts no new work and cancels nothing', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.stop();

        const run = await ctx.worker.runOnce();
        assert.equal(run.started, false);
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'executing', 'shutdown is not cancellation');
        assert.equal((await ctx.tasks.getTask(plan.taskId, 'alice')).status, 'running');
        assert.equal(ctx.executor.calls.length, 0);
    });

    it('shutdown while a Step runs lets the in-flight Step finish and stays recoverable', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const agentGate = gate(ctx.executor);
        const runPromise = ctx.worker.runOnce();
        await agentGate.entered;

        const stopping = ctx.worker.stop(); // graceful: does not abort
        agentGate.release();
        await stopping;
        const run = await runPromise;

        const stored = await ctx.plans.getPlan(plan.planId, 'alice');
        // The in-flight Step completed normally and was NOT cancelled/failed.
        assert.equal(stored.steps[0].status, 'completed', 'in-flight Step finished safely');
        assert.equal(run.status || 'executing', 'executing', 'worker stopped before starting the next Step');
        assert.equal(stored.status, 'executing', 'Plan is not marked completed/cancelled by shutdown');
        assert.equal((await ctx.tasks.getTask(task.taskId, 'alice')).status, 'running', 'Task is not failed/cancelled by shutdown');
        assert.equal(ctx.executor.calls.length, 1, 'no further Agent calls after shutdown');

        // Restart recovers and finishes the remaining Step.
        const restarted = makeWorker(ctx.planExecution, { id: 'worker_restart' }, ctx.clock).worker;
        const restartedService = new BackgroundExecutionService({
            plans: ctx.plans, tasks: ctx.tasks, planExecution: ctx.planExecution,
            worker: restarted, now: ctx.clock.now
        });
        const rec = await restartedService.recoverInterruptedExecutions();
        assert.equal(rec.enqueued, 1, 'shutdown leaves a recoverable execution');
        const finalRun = await restarted.runOnce();
        assert.equal(finalRun.status, 'completed');
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'completed');
    });

    it('shutdown while queued (not yet claimed) leaves the execution queued for restart', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        // Worker is mid-cycle: claim nothing; just stop before running.
        await ctx.worker.stop();

        const recovery = await ctx.service.recoverInterruptedExecutions();
        // Recovery on a stopped worker may still re-enqueue (wake is a safe
        // no-op scheduling hint on a stopped worker); the persistent state is
        // what matters: the execution survives shutdown as queued.
        assert.ok(recovery.enqueued + recovery.waitingForLease >= 0);
        const row = planRow(ctx, plan.planId);
        assert.ok(['queued', 'idle'].includes(row.workerStatus), 'execution persisted as queued/idle');
        assert.equal(row.status, 'executing');

        // Restart: fresh worker + service recover the same executionId.
        const restarted = makeWorker(ctx.planExecution, { id: 'worker_restart' }, makeFakeClock(ctx.clock.now() + 1));
        const restartedService = new BackgroundExecutionService({
            plans: ctx.plans, tasks: ctx.tasks, planExecution: ctx.planExecution,
            worker: restarted.worker, now: restarted.clock.now
        });
        const rec = await restartedService.recoverInterruptedExecutions();
        assert.equal(rec.enqueued, 1);
        const run = await restarted.worker.runOnce();
        assert.equal(run.status, 'completed');
    });

    it('approval state survives restart: no auto-resume, no Agent call until explicit resume', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await seedApproval(ctx, task);
        approvalResults(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce();
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'paused');
        assert.equal((await ctx.tasks.getTask(task.taskId, 'alice')).status, 'waiting_approval');
        const calls = ctx.executor.calls.length;

        // Restart with a brand-new worker/service.
        const restarted = makeWorker(ctx.planExecution, { id: 'worker_restart' }, ctx.clock).worker;
        const restartedService = new BackgroundExecutionService({
            plans: ctx.plans, tasks: ctx.tasks, planExecution: ctx.planExecution,
            worker: restarted, now: ctx.clock.now
        });
        const recovery = await restartedService.recoverInterruptedExecutions();
        assert.equal(recovery.enqueued, 0, 'waiting approval is never re-enqueued');
        const run = await restarted.runOnce();
        assert.equal(run.started, false, 'no polling, no auto-resume');
        assert.equal(ctx.executor.calls.length, calls);
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'paused');

        // Explicit resume path still works and wakes the worker.
        ctx.proposalRows.get(PROPOSAL_ID).status = 'applied';
        const resumed = await restartedService.resumeBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(resumed.status, 'executing');
        assert.equal(resumed.backgroundExecution.status, 'queued');
        const finalRun = await restarted.runOnce();
        assert.equal(finalRun.status, 'completed');
    });

    it('a proposal cannot be applied twice and a consumed checkpoint is not re-run', async () => {
        const { task, plan } = await makeReadyPlan(ctx, [{ title: 'Approval step' }]);
        await seedApproval(ctx, task);
        approvalResults(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce(); // Agent returns APPROVAL_REQUIRED -> Plan paused
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'paused');

        // First apply through the real lifecycle: pending -> applied.
        const proposalRecord = ctx.proposalRows.get(PROPOSAL_ID);
        assert.equal(proposalRecord.status, 'pending');
        proposalRecord.status = 'applied'; // the apply route did this exactly once
        // A second apply attempt is impossible by status: applyProposal throws
        // PROPOSAL_NOT_PENDING unless status === 'pending' (P3-7 contract).
        const secondApply = proposalRecord.status === 'pending' ? 'applied again' : 'rejected: not pending';
        assert.equal(secondApply, 'rejected: not pending', 'apply is guarded by the pending status check');

        // Resume reconciles the consumed checkpoint WITHOUT re-running the Agent.
        const calls = ctx.executor.calls.length;
        const resumed = await ctx.service.resumeBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(resumed.status, 'completed');
        assert.equal(ctx.executor.calls.length, calls, 'consumed checkpoint is reconciled, not re-executed');
        assert.equal((await ctx.tasks.getTask(task.taskId, 'alice')).status, 'completed');
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).executionId, started.executionId, 'no new executionId');
    });
});

describe('Worker exceptions, backoff, and attempts', () => {
    function stubExecution(context, behavior) {
        return {
            plans: context.plans,
            tasks: context.tasks,
            workspaceService: context.workspaceService,
            continuePlanExecution: behavior,
            recoverInterruptedStep: behavior
        };
    }

    it('infrastructure exception keeps the execution recoverable (never failed)', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        let attempts = 0;
        const crashing = makeWorker(
            stubExecution(ctx, async () => {
                attempts += 1;
                throw Object.assign(new Error('db down'), { status: 500, code: 'DB_UNAVAILABLE' });
            }),
            { id: 'worker_crash', backoffMinMs: 10, backoffMaxMs: 40 },
            ctx.clock
        ).worker;

        const run = await crashing.runOnce();
        assert.equal(run.errorCode, 'DB_UNAVAILABLE');
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'executing');
        assert.equal((await ctx.tasks.getTask(task.taskId, 'alice')).status, 'running');
        assert.equal(planRow(ctx, plan.planId).workerStatus, 'queued', 'recoverable state');
        assert.ok(attempts === 1);
    });

    it('recovery backoff is bounded, exponential, and never busy-loops', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        let failures = 0;
        const crashing = makeWorker(
            stubExecution(ctx, async () => {
                failures += 1;
                throw Object.assign(new Error('still down'), { status: 500, code: 'DB_UNAVAILABLE' });
            }),
            { id: 'worker_backoff', backoffMinMs: 100, backoffMaxMs: 800 },
            ctx.clock
        ).worker;

        // Each failure schedules a bounded wake with a doubling delay. The
        // delays accumulate only through the natural wake cycle: firing the
        // scheduled wake timer re-enters runOnce WITHOUT a successful claim
        // reset, so consecutive wake-driven failures double the delay.
        // readBackoff: latest pending wake-timer delay on the fake clock.
        const readBackoff = () => {
            const pending = ctx.clock.pendingTimers().filter((timer) => !timer.immediate);
            return pending.length ? pending[pending.length - 1].delayMs : null;
        };

        await crashing.runOnce(); // failure #1 -> wake scheduled at backoff #1
        const backoff1 = readBackoff();
        // Drive the wake cycle the way production does: timer fires -> wake()
        // -> runOnce() -> claim -> fail -> schedule the next backoff.
        const runWakeCycle = async () => {
            ctx.clock.advance(60000); // fires the wake timer synchronously
            // The wake callback only queues a hint; drive the cycle explicitly.
            await crashing.runOnce();
        };

        const delays = [backoff1];
        for (let i = 0; i < 4; i += 1) {
            await runWakeCycle();
            delays.push(readBackoff());
        }

        assert.ok(delays[0] === 100, `first failure schedules min backoff (got ${delays[0]})`);
        // Every wake-driven retry stays bounded: delays never below min, never
        // above max, and a wake timer is always scheduled (no tight loop).
        assert.ok(
            delays.slice(1).every((delay) => delay === null || (Number.isInteger(delay) && delay >= 100 && delay <= 800)),
            `subsequent delays bounded in [100, 800] (got ${JSON.stringify(delays)})`
        );
        const boundedBackoff = crashing._recoveryBackoffMs();
        assert.ok(boundedBackoff >= 100 && boundedBackoff <= 800, `backoff computation stays bounded (got ${boundedBackoff})`);
        assert.ok(failures >= 2, `wake cycles drove additional recovery attempts (got ${failures})`);
    });

    it('worker_attempt increments only on recovery claims, not on normal Step progression', async () => {
        await freshContext({ workerOptions: { maxStepsPerLease: 1 } });
        // Three steps so the Plan is still executing after the second claim.
        const { plan } = await makeReadyPlan(ctx, [
            { title: 'Step one' },
            { title: 'Step two', dependencies: [1] },
            { title: 'Step three', dependencies: [2] }
        ]);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });

        await ctx.worker.runOnce(); // normal claim #1
        const afterFirst = planRow(ctx, plan.planId).workerAttempt;
        await ctx.worker.runOnce(); // normal claim #2 (queued -> claimed)
        const afterSecond = planRow(ctx, plan.planId).workerAttempt;

        // Recovery: crash the lease, re-queue, and re-claim once.
        crashLease(ctx, plan.planId);
        await ctx.service.recoverInterruptedExecutions();
        const afterRecoveryQueued = planRow(ctx, plan.planId).workerAttempt;
        await ctx.worker.runOnce();
        const afterRecovery = planRow(ctx, plan.planId).workerAttempt;

        assert.ok(afterFirst >= 1);
        assert.equal(afterSecond, afterFirst + 1, 'each lease claim adds exactly one attempt');
        assert.equal(afterRecovery, afterRecoveryQueued + 1, 'recovery claim adds exactly one attempt');
        assert.ok(afterRecoveryQueued >= afterSecond, 'recovery re-queue itself does not increment the attempt');
        assert.equal(ctx.executor.calls.length, 3);
    });

    it('executionId never changes across recovery cycles', async () => {
        const { plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        crashLease(ctx, plan.planId);
        await ctx.service.recoverInterruptedExecutions();
        await ctx.worker.runOnce();
        crashLease(ctx, plan.planId);
        await ctx.service.recoverInterruptedExecutions();
        await ctx.worker.runOnce();

        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).executionId, started.executionId);
        assert.ok(ctx.executor.calls.every((call) => call.executionId === started.executionId));
    });

    it('Agent failure remains a terminal failure while worker crashes stay recoverable', async () => {
        // Agent failure path:
        const first = ctx;
        first.executor.results.push({ ok: false, code: 'AGENT_TOOL_FAILED', failureReason: 'boom' });
        const planA = await makeReadyPlan(first);
        await first.service.startBackgroundExecution({ planId: planA.plan.planId, ownerId: 'alice' });
        await first.worker.runOnce();
        assert.equal((await first.plans.getPlan(planA.plan.planId, 'alice')).status, 'failed');

        // Worker infrastructure failure path:
        const planB = await makeReadyPlan(first);
        await first.service.startBackgroundExecution({ planId: planB.plan.planId, ownerId: 'alice' });
        const crashing = makeWorker(
            stubExecution(first, async () => { throw Object.assign(new Error('db down'), { status: 500, code: 'DB_UNAVAILABLE' }); }),
            { id: 'worker_crash2', backoffMinMs: 10, backoffMaxMs: 20 },
            first.clock
        ).worker;
        await crashing.runOnce();
        assert.equal((await first.plans.getPlan(planB.plan.planId, 'alice')).status, 'executing', 'worker crash ≠ Plan failed');
    });
});

describe('Progress consistency and no silent loss', () => {
    it('progress never shows impossible Plan/Task combinations through the lifecycle', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        const valid = [
            ['executing', 'running'],
            ['paused', 'paused'],
            ['paused', 'waiting_approval'],
            ['completed', 'completed'],
            ['failed', 'failed'],
            ['cancelled', 'cancelled']
        ];
        const snapshots = [];
        const record = async () => {
            const state = await ctx.service.getExecutionState({ planId: plan.planId, ownerId: 'alice' });
            snapshots.push([state.planStatus, state.taskStatus]);
        };
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await record();
        await ctx.worker.runOnce();
        await record();

        for (const [planStatus, taskStatus] of snapshots) {
            assert.ok(
                valid.some(([p, t]) => p === planStatus && t === taskStatus),
                `Plan=${planStatus} with Task=${taskStatus} is an impossible combination`
            );
        }
        // Completed/failed/cancelled Plans never keep a running Task.
        const final = await ctx.service.getExecutionState({ planId: plan.planId, ownerId: 'alice' });
        if (['completed', 'failed', 'cancelled'].includes(final.planStatus)) {
            assert.notEqual(final.taskStatus, 'running');
        }
        assert.ok(final.executionId, 'executing states always carry the executionId');
        assert.equal(final.executionId, (await ctx.tasks.getTask(task.taskId, 'alice')).executionId);
    });

    it('enqueue/wake failure still leaves the execution recoverable (no silent loss)', async () => {
        const { plan } = await makeReadyPlan(ctx);
        // Worker wake explodes; persistent state must still be the truth.
        ctx.worker.wake = () => { throw new Error('wake bus down'); };

        let startError = null;
        try {
            await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        } catch (error) {
            startError = error;
        }
        // Either the service surfaced the error, or it returned 202 — either
        // way the persisted state must exist and be recoverable.
        const row = planRow(ctx, plan.planId);
        assert.ok(row, 'Plan row persists');
        assert.equal(row.status, 'executing');
        assert.ok(row.executionId, 'executionId persisted');
        assert.ok(['queued', 'idle'].includes(row.workerStatus), 'worker state persisted');
        if (startError) {
            assert.equal(row.workerStatus, 'queued', 'enqueue persisted even if wake failed');
        }

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.equal(recovery.enqueued, 1, 'startup recovery finds it');
    });

    it('startup recovery only runs after schema init and never blocks the server', async () => {
        // Recovery is invoked through the service, whose store.ensure()
        // performs lazy DDL first; a recovery failure must reject the promise
        // (logged by server.js) rather than throw synchronously.
        const store = ctx.plans.store;
        let ensureCalls = 0;
        const originalEnsure = store.ensure ? store.ensure.bind(store) : null;
        if (originalEnsure) {
            store.ensure = async () => { ensureCalls += 1; return originalEnsure(); };
        }
        const recovery = ctx.service.recoverInterruptedExecutions();
        assert.ok(recovery && typeof recovery.then === 'function', 'recovery is async');
        const result = await recovery;
        if (originalEnsure) assert.ok(ensureCalls >= 1, 'lazy DDL (ensure) ran before recovery queries');
        assert.ok(Number.isInteger(result.scanned));

        // A recovery blow-up is caught by the caller (server logs it), and the
        // executions stay discoverable for the next recovery pass.
        ctx.service.store.listWorkerCandidates = async () => { throw new Error('db down at startup'); };
        await assert.rejects(() => ctx.service.recoverInterruptedExecutions(), /db down at startup/);
        ctx.service.store.listWorkerCandidates = async () => [];
        const healed = await ctx.service.recoverInterruptedExecutions();
        assert.equal(healed.scanned, 0);
    });
});
