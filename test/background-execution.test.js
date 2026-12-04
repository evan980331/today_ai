// P4-5-1 background execution tests.
//
// One process-level worker drives persisted Plan execution state through
// PlanExecutionService; this file proves the whole contract deterministically:
// - the Agent executor is a fake (no OpenCode / LLM / MCP / network),
// - worker wakeups, timers and immediates are injected and driven manually
//   (no real sleeps, no timing races),
// - DB state uses the shared memory stores with DATABASE_URL removed.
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
const { TaskRepository } = require('../src/db/sqliteRepositories');
const { getSqliteDb } = require('../src/db/sqliteDb');
const { PlanService, resetSharedMemoryForTests: resetPlans } = require('../src/services/planService');
const { TaskExecutionService } = require('../src/services/taskExecutionService');
const { PlanExecutionService } = require('../src/services/planExecutionService');
const { PlanAgentExecutor } = require('../src/services/planAgentExecutor');
const {
    BackgroundExecutionService,
    resetSharedForTests: resetBackground
} = require('../src/services/backgroundExecutionService');
const { BackgroundExecutionWorker } = require('../src/services/backgroundExecutionWorker');

const CHECKPOINT_ID = 'checkpoint_000000000000000000000001';
const PROPOSAL_ID = 'prop_00000000000000000000000000000001';
const WRONG_EXECUTION_ID = 'execution_000000000000000000000099';
const EXECUTION_ID_RE = /^execution_[0-9a-f]{24}$/;
const DEFAULT_STEPS = [
    { title: 'Inspect result' },
    { title: 'Apply change', dependencies: [1] }
];

let server;
let baseUrl;
let tmpRoot;
let oldRoot;
let oldDbUrl;
let sequence = 0;
let ctx;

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

// Worker factory with fully injected scheduling: immediates and timers are
// queued in arrays and only run when a test drives them (usually tests call
// worker.runOnce() directly, which is deterministic).
function makeWorker(planExecution, options = {}) {
    const immediates = [];
    const timers = [];
    const errors = [];
    const worker = new BackgroundExecutionWorker({
        plans: planExecution.plans,
        tasks: planExecution.tasks,
        workspaceService: planExecution.workspaceService,
        planExecution,
        id: 'worker_test_a',
        setImmediateFn: (fn) => { immediates.push(fn); return {}; },
        setTimeoutFn: (fn, delayMs) => {
            const handle = { fn, delayMs, unref() {} };
            timers.push(handle);
            return handle;
        },
        clearTimeoutFn: () => {},
        onError: (error) => { errors.push(error); },
        ...options
    });
    return { worker, immediates, timers, errors };
}

async function buildContext({ results = [], workerOptions = {} } = {}) {
    // P1.5: Task/Workspace default() is SQLite-backed. The HTTP routes use the
    // same module-level defaults, so context and routes share one real store
    // (tests reset the isolated test DB between cases).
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
    const parts = makeWorker(planExecution, workerOptions);
    const service = new BackgroundExecutionService({
        plans, tasks, planExecution, worker: parts.worker
    });

    let wakeCalls = 0;
    const rawWake = parts.worker.wake.bind(parts.worker);
    parts.worker.wake = () => { wakeCalls += 1; return rawWake(); };

    return {
        workspaceService, tasks, plans, taskExecutions, checkpoints, checkpointRows,
        proposals, proposalRows, executor, planExecution, service,
        worker: parts.worker, workerErrors: parts.errors,
        wakeCalls: () => wakeCalls
    };
}

async function freshContext(options = {}) {
    ctx = await buildContext(options);
    BackgroundExecutionService.setDefaultForTests(ctx.service);
    return ctx;
}

async function makeTask(ownerId = 'alice', services = ctx) {
    sequence += 1;
    const workspace = await services.workspaceService.create({
        sessionId: `bgexec-${Date.now()}-${sequence}`,
        owner: ownerId
    });
    return services.tasks.createTask({
        ownerId,
        conversationId: `conversation-bgexec-${sequence}`,
        workspaceId: workspace.workspaceId,
        title: 'Background execution task',
        goal: 'Run the plan in the background.'
    });
}

async function makeReadyPlan(context, steps = DEFAULT_STEPS, ownerId = 'alice') {
    const task = await makeTask(ownerId, context);
    const plan = await context.plans.createPlan({ taskId: task.taskId, ownerId, steps });
    const ready = await context.plans.setPlanReady(plan.planId, ownerId);
    return { task, plan: ready };
}

// Seed the checkpoint + proposal pair an approval Step will attach, bound to
// the real workspace/session of the Task.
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

// Gate the fake Agent: `entered` resolves once the Agent was invoked,
// `release` lets it finish. Lets tests hold a Step open deterministically.
function gateExecutor(executor) {
    let releaseGate;
    let notifyEntered;
    const entered = new Promise((resolve) => { notifyEntered = resolve; });
    const gate = new Promise((resolve) => { releaseGate = resolve; });
    executor.onExecute = async () => {
        notifyEntered();
        await gate;
        return { ok: true, code: 'AGENT_COMPLETED', finalStatus: 'completed' };
    };
    return { entered, release: () => releaseGate() };
}

// Persist a lease owned by a dead worker whose expiry has already passed —
// the state a crash leaves behind.
function simulateCrashedLease(context, planId) {
    const row = context.plans.store.rows.get(planId);
    row.workerStatus = 'running';
    row.workerId = 'worker_dead';
    row.workerLeaseExpiresAt = new Date(Date.now() - 1000).toISOString();
    row.workerHeartbeatAt = new Date(Date.now() - 60000).toISOString();
    return row;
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
    tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'todayai-bg-exec-'));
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

describe('P4-5-1 background execution API', () => {
    it('POST /execute persists execution state, wakes the worker, and answers 202', async () => {
        const plan = (await createPlanViaApi());
        const started = await call(`/api/plans/${plan.planId}/execute`, { method: 'POST' });
        assert.equal(started.status, 202, JSON.stringify(started.body));
        assert.equal(started.body.planId, plan.planId);
        assert.equal(started.body.taskId, plan.taskId);
        assert.match(started.body.executionId, EXECUTION_ID_RE);
        assert.equal(started.body.planStatus, 'executing');
        assert.equal(started.body.taskStatus, 'running');
        assert.equal(started.body.status, 'executing');
        assert.equal(started.body.backgroundExecution.status, 'queued');
        assert.ok(ctx.wakeCalls() >= 1, 'worker must be woken');

        const storedPlan = await ctx.plans.getPlan(plan.planId, 'alice');
        const storedTask = await ctx.tasks.getTask(plan.taskId, 'alice');
        assert.equal(storedPlan.status, 'executing');
        assert.equal(storedPlan.executionId, started.body.executionId);
        assert.equal(storedTask.status, 'running');
        assert.equal(storedTask.executionId, started.body.executionId);
        assert.equal(ctx.executor.calls.length, 0, 'execute must not run the Agent inline');
    });

    it('POST /execute returns 202 before the Agent runs (HTTP never awaits the Agent)', { timeout: 5000 }, async () => {
        const plan = await createPlanViaApi();
        const { release } = gateExecutor(ctx.executor);
        const pending = call(`/api/plans/${plan.planId}/execute`, { method: 'POST' });
        const started = await pending; // would hang if the route awaited the Agent
        assert.equal(started.status, 202, JSON.stringify(started.body));
        assert.equal(ctx.executor.calls.length, 0, 'the Agent has not been invoked yet');

        release();
        const run = await ctx.worker.runOnce();
        assert.equal(run.status, 'completed', JSON.stringify(run));
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'completed');
    });

    it('GET /progress reports execution identity, Plan/Task status, and worker state', async () => {
        const plan = await createPlanViaApi();
        const started = await call(`/api/plans/${plan.planId}/execute`, { method: 'POST' });
        const progress = await call(`/api/plans/${plan.planId}/progress`);
        assert.equal(progress.status, 200, JSON.stringify(progress.body));
        assert.equal(progress.body.planId, plan.planId);
        assert.equal(progress.body.taskId, plan.taskId);
        assert.equal(progress.body.executionId, started.body.executionId);
        assert.equal(progress.body.planStatus, 'executing');
        assert.equal(progress.body.taskStatus, 'running');
        assert.equal(progress.body.backgroundExecution.status, 'queued');
    });

    it('POST /cancel cancels Plan and Task, and the worker never runs the Agent afterwards', async () => {
        const plan = await createPlanViaApi();
        const started = await call(`/api/plans/${plan.planId}/execute`, { method: 'POST' });
        const cancelled = await call(`/api/plans/${plan.planId}/cancel`, { method: 'POST' });
        assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
        assert.equal(cancelled.body.status, 'cancelled');
        assert.equal(cancelled.body.progress.skipped, 2);

        const storedPlan = await ctx.plans.getPlan(plan.planId, 'alice');
        const storedTask = await ctx.tasks.getTask(plan.taskId, 'alice');
        assert.equal(storedPlan.status, 'cancelled');
        assert.ok(storedPlan.steps.every((step) => step.status === 'skipped'));
        assert.equal(storedTask.status, 'cancelled');
        assert.equal(storedPlan.executionId, started.body.executionId, 'cancel keeps the executionId');

        const run = await ctx.worker.runOnce();
        assert.equal(run.started, false, 'a cancelled execution is not a worker candidate');
        assert.equal(ctx.executor.calls.length, 0, 'no Agent call after cancel');
    });

    it('POST /execute on an executing Plan is a 409 and never creates a second executionId', async () => {
        const plan = await createPlanViaApi();
        const started = await call(`/api/plans/${plan.planId}/execute`, { method: 'POST' });
        const again = await call(`/api/plans/${plan.planId}/execute`, { method: 'POST' });
        assert.equal(again.status, 409);
        assert.equal(again.body.code, 'PLAN_ALREADY_EXECUTING');
        const stored = await ctx.plans.getPlan(plan.planId, 'alice');
        assert.equal(stored.executionId, started.body.executionId);
    });
});

describe('Background worker execution loop', () => {
    it('worker claims and executes the next Step automatically', async () => {
        await freshContext({ workerOptions: { maxStepsPerLease: 1 } });
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });

        const run = await ctx.worker.runOnce();
        assert.equal(run.started, true);
        assert.equal(run.stepsRun, 1);
        const stored = await ctx.plans.getPlan(plan.planId, 'alice');
        assert.equal(stored.steps[0].status, 'completed');
        assert.equal(stored.steps[1].status, 'ready', 'dependent Step is unlocked');
        assert.equal(ctx.executor.calls.length, 1);
        assert.equal(ctx.executor.calls[0].step.stepId, plan.steps[0].stepId);
        assert.equal(ctx.executor.calls[0].step.status, 'running', 'Step is claimed running before the Agent runs');
    });

    it('worker yields after the step limit, releases the lease, and continues on the next run', async () => {
        await freshContext({ workerOptions: { maxStepsPerLease: 1 } });
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });

        const first = await ctx.worker.runOnce();
        assert.equal(first.yielded, true, 'bounded lease yields instead of looping forever');
        assert.equal(first.status, 'executing');
        const pausedLease = await ctx.plans.getPlan(plan.planId, 'alice');
        assert.equal(pausedLease.backgroundExecution.status, 'queued', 'lease released as queued for the next tick');

        const second = await ctx.worker.runOnce();
        assert.equal(second.status, 'completed');
        const stored = await ctx.plans.getPlan(plan.planId, 'alice');
        assert.equal(stored.steps[1].status, 'completed');
        assert.equal(ctx.executor.calls.length, 2, 'second run picks up the next Step automatically');
    });

    it('dependency progression feeds completed dependency context into the next Step', async () => {
        await freshContext({ workerOptions: { maxStepsPerLease: 1 } });
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce();
        await ctx.worker.runOnce();

        assert.equal(ctx.executor.calls.length, 2);
        const secondCall = ctx.executor.calls[1];
        assert.equal(secondCall.step.stepId, plan.steps[1].stepId);
        assert.equal(secondCall.dependencies.length, 1);
        assert.equal(secondCall.dependencies[0].stepId, plan.steps[0].stepId);
        assert.equal(secondCall.dependencies[0].status, 'completed');
    });

    it('worker runs every Step in order and completes the Plan at the final Step', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const run = await ctx.worker.runOnce();

        assert.equal(run.started, true);
        assert.equal(run.status, 'completed');
        assert.equal(run.stepsRun, 2, 'Step completion triggers the next Step in the same lease');
        const stored = await ctx.plans.getPlan(plan.planId, 'alice');
        assert.equal(stored.status, 'completed');
        assert.deepEqual(stored.steps.map((step) => step.status), ['completed', 'completed']);
        assert.equal(ctx.executor.calls[0].step.stepId, plan.steps[0].stepId);
        assert.equal(ctx.executor.calls[1].step.stepId, plan.steps[1].stepId);
    });

    it('completed Plan marks the Task completed through TaskExecutionService', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce();

        const storedTask = await ctx.tasks.getTask(task.taskId, 'alice');
        assert.equal(storedTask.status, 'completed');
        const state = await ctx.service.getExecutionState({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(state.planStatus, 'completed');
        assert.equal(state.taskStatus, 'completed');
    });

    it('Agent failure response fails the Plan and stops the worker loop', async () => {
        await freshContext({ results: [{ ok: false, code: 'AGENT_TOOL_FAILED', failureReason: 'fixture failure' }] });
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const run = await ctx.worker.runOnce();

        assert.equal(run.status, 'failed');
        const stored = await ctx.plans.getPlan(plan.planId, 'alice');
        assert.equal(stored.status, 'failed');
        assert.equal(stored.steps[0].status, 'failed');
        assert.equal(ctx.executor.calls.length, 1, 'failure is not retried by the worker');

        const after = await ctx.worker.runOnce();
        assert.equal(after.started, false, 'failed Plan is terminal for the worker');
        assert.equal(ctx.executor.calls.length, 1);
    });

    it('Agent failure fails the Task as well', async () => {
        await freshContext({ results: [{ ok: false, code: 'AGENT_TOOL_FAILED', failureReason: 'fixture failure' }] });
        const { task, plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce();

        const storedTask = await ctx.tasks.getTask(task.taskId, 'alice');
        assert.equal(storedTask.status, 'failed');
    });

    it('a thrown Agent error fails Plan and Task without leaving them stuck', async () => {
        await freshContext();
        ctx.executor.onExecute = async () => { throw new Error('agent exploded'); };
        const { task, plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce();

        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'failed');
        assert.equal((await ctx.tasks.getTask(task.taskId, 'alice')).status, 'failed');
        assert.equal(ctx.executor.calls.length, 1);
    });

    it('approval pauses the Plan and the worker stops without polling', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await seedApproval(ctx, task);
        ctx.executor.results.push({
            ok: false, code: 'APPROVAL_REQUIRED', finalStatus: 'awaiting_approval',
            proposalId: PROPOSAL_ID, checkpointId: CHECKPOINT_ID
        });
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const run = await ctx.worker.runOnce();

        assert.equal(run.status, 'paused');
        const stored = await ctx.plans.getPlan(plan.planId, 'alice');
        assert.equal(stored.status, 'paused');
        assert.equal(stored.steps[0].status, 'running', 'paused Step stays claimed');
        assert.equal(ctx.executor.calls.length, 1);

        const idle = await ctx.worker.runOnce();
        assert.equal(idle.started, false, 'paused Plan is not a worker candidate (no polling, no retry)');
        assert.equal(ctx.executor.calls.length, 1);
    });

    it('approval moves the Task to waiting_approval with checkpoint and proposal attached', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await seedApproval(ctx, task);
        ctx.executor.results.push({
            ok: false, code: 'APPROVAL_REQUIRED', finalStatus: 'awaiting_approval',
            proposalId: PROPOSAL_ID, checkpointId: CHECKPOINT_ID
        });
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce();

        const storedTask = await ctx.tasks.getTask(task.taskId, 'alice');
        assert.equal(storedTask.status, 'waiting_approval');
        assert.equal(storedTask.checkpointId, CHECKPOINT_ID);
        assert.equal(storedTask.proposalId, PROPOSAL_ID);
    });

    it('cancel stops the Plan, skips unstarted Steps, and prevents any Agent call', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const cancelled = await ctx.service.cancelBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });

        assert.equal(cancelled.status, 'cancelled');
        const storedPlan = await ctx.plans.getPlan(plan.planId, 'alice');
        assert.equal(storedPlan.status, 'cancelled');
        assert.ok(storedPlan.steps.every((step) => step.status === 'skipped'));
        assert.equal((await ctx.tasks.getTask(task.taskId, 'alice')).status, 'cancelled');

        const run = await ctx.worker.runOnce();
        assert.equal(run.started, false);
        assert.equal(ctx.executor.calls.length, 0, 'cancelled execution never reaches the Agent');
    });

    it('cancel during an active Step aborts the Agent and stops further Steps', { timeout: 5000 }, async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        let notifyEntered;
        const entered = new Promise((resolve) => { notifyEntered = resolve; });
        // Fake Agent that only finishes when its abort signal fires.
        ctx.executor.onExecute = ({ signal }) => new Promise((resolve, reject) => {
            notifyEntered();
            signal.addEventListener(
                'abort',
                () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })),
                { once: true }
            );
        });

        const runPromise = ctx.worker.runOnce();
        await entered;
        const cancelled = await ctx.service.cancelBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await runPromise;

        assert.equal(cancelled.status, 'cancelled');
        const storedPlan = await ctx.plans.getPlan(plan.planId, 'alice');
        assert.equal(storedPlan.status, 'cancelled');
        assert.equal(storedPlan.steps[0].status, 'failed', 'the running Step is closed out');
        assert.equal(storedPlan.steps[1].status, 'skipped');
        assert.equal((await ctx.tasks.getTask(task.taskId, 'alice')).status, 'cancelled');
        assert.equal(ctx.executor.calls.length, 1);

        const after = await ctx.worker.runOnce();
        assert.equal(after.started, false);
        assert.equal(ctx.executor.calls.length, 1, 'no Agent work after cancel');
    });

    it('pause stops the worker between Steps and resume re-enqueues it', async () => {
        await freshContext({ workerOptions: { maxStepsPerLease: 1 } });
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce();

        const paused = await ctx.service.pauseBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(paused.status, 'paused');
        const idle = await ctx.worker.runOnce();
        assert.equal(idle.started, false, 'paused Plan does not advance');
        assert.equal(ctx.executor.calls.length, 1);

        const resumed = await ctx.service.resumeBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(resumed.status, 'executing');
        assert.equal(resumed.taskStatus, 'running');
        assert.equal(resumed.backgroundExecution.status, 'queued', 'resume re-enqueues the background worker');

        const run = await ctx.worker.runOnce();
        assert.equal(run.status, 'completed');
        assert.equal(ctx.executor.calls.length, 2);
    });

    it('approval apply then resume reconciles the paused Step and finishes remaining Steps in the background', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await seedApproval(ctx, task);
        ctx.executor.results.push({
            ok: false, code: 'APPROVAL_REQUIRED', finalStatus: 'awaiting_approval',
            proposalId: PROPOSAL_ID, checkpointId: CHECKPOINT_ID
        });
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const executionId = (await ctx.plans.getPlan(plan.planId, 'alice')).executionId;
        await ctx.worker.runOnce();
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'paused');

        // Approval outcome: the proposal went through the existing apply route.
        ctx.proposalRows.get(PROPOSAL_ID).status = 'applied';

        const resumed = await ctx.service.resumeBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(resumed.status, 'executing');
        assert.equal(resumed.backgroundExecution.status, 'queued', 'resume re-enqueues the background worker');
        assert.equal((await ctx.tasks.getTask(task.taskId, 'alice')).status, 'running');
        assert.equal(
            (await ctx.plans.getPlan(plan.planId, 'alice')).steps[0].status,
            'completed',
            'the paused Step is reconciled from the applied proposal, not re-run'
        );

        const run = await ctx.worker.runOnce();
        assert.equal(run.status, 'completed');
        const storedPlan = await ctx.plans.getPlan(plan.planId, 'alice');
        assert.equal(storedPlan.status, 'completed');
        assert.equal(storedPlan.executionId, executionId, 'resume never mints a new executionId');
        assert.equal(ctx.executor.calls.length, 2, 'only the approval Step and the final Step ran');
        assert.equal(ctx.executor.calls[1].step.stepId, plan.steps[1].stepId);
    });
});

describe('Lease, CAS, and duplicate protection', () => {
    it('duplicate execution lease claims: only the first succeeds', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const planRow = await ctx.plans.getPlan(plan.planId, 'alice');
        const taskRow = await ctx.tasks.getTask(task.taskId, 'alice');
        const claim = {
            planId: plan.planId,
            ownerId: 'alice',
            taskId: task.taskId,
            executionId: started.executionId,
            expectedVersion: planRow.version,
            now: Date.now(),
            leaseMs: 45000,
            task: taskRow
        };

        const first = await ctx.plans.store.claimExecutionLease({ ...claim, workerId: 'worker_a' });
        assert.ok(first, 'first claim wins');
        assert.equal(first.backgroundExecution.status, 'running');
        assert.equal(first.backgroundExecution.attempt, 1, 'worker attempt is persisted');

        const second = await ctx.plans.store.claimExecutionLease({ ...claim, workerId: 'worker_b' });
        assert.equal(second, null, 'active lease cannot be claimed twice');

        // A second worker's loop must also refuse to touch this execution.
        const workerB = makeWorker(ctx.planExecution, { id: 'worker_b' }).worker;
        const run = await workerB.runOnce();
        assert.equal(run.started, false);
        assert.equal(ctx.executor.calls.length, 0, 'losing worker never reaches the Agent');
    });

    it('a running execution is not stolen by a second worker mid-Step', { timeout: 5000 }, async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const { entered, release } = gateExecutor(ctx.executor);

        const runA = ctx.worker.runOnce();
        await entered; // worker A holds the lease with an active Step

        const workerB = makeWorker(ctx.planExecution, { id: 'worker_b' }).worker;
        const runB = await workerB.runOnce();
        assert.equal(runB.started, false, 'worker B must not steal the leased execution');
        assert.equal(ctx.executor.calls.length, 1);

        release();
        const resultA = await runA;
        assert.equal(resultA.status, 'completed');
        assert.equal(ctx.executor.calls.length, 2, 'only worker A ran Steps');
    });

    it('global singleton lease allows exactly one worker at a time', async () => {
        const { plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });

        const held = await ctx.plans.store.claimGlobalWorkerLease({
            workerId: 'worker_a', planId: plan.planId, executionId: started.executionId,
            now: Date.now(), leaseMs: 45000
        });
        assert.ok(held, 'first global lease wins');

        const workerB = makeWorker(ctx.planExecution, { id: 'worker_b' }).worker;
        const busy = await workerB.runOnce();
        assert.equal(busy.started, false);
        assert.equal(busy.reason, 'global_lease_busy');
        assert.equal(ctx.executor.calls.length, 0);

        const released = await ctx.plans.store.releaseGlobalWorkerLease({
            workerId: 'worker_a', planId: plan.planId, executionId: started.executionId
        });
        assert.equal(released, true);

        const free = await workerB.runOnce();
        assert.equal(free.status, 'completed', 'after release another worker can execute');
        assert.equal(ctx.executor.calls.length, 2);
    });

    it('executionId mismatch is rejected before any Agent call', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const planRow = await ctx.plans.getPlan(plan.planId, 'alice');

        await assert.rejects(
            () => ctx.planExecution.continuePlanExecution({ planId: plan.planId, ownerId: 'alice', executionId: WRONG_EXECUTION_ID }),
            (error) => error.code === 'PLAN_EXECUTION_STALE'
        );
        const claim = await ctx.plans.store.claimExecutionLease({
            planId: plan.planId,
            ownerId: 'alice',
            taskId: task.taskId,
            executionId: WRONG_EXECUTION_ID,
            expectedVersion: planRow.version,
            workerId: 'worker_evil',
            now: Date.now(),
            leaseMs: 45000,
            task: await ctx.tasks.getTask(task.taskId, 'alice')
        });
        assert.equal(claim, null, 'claim with a foreign executionId fails CAS');
        assert.equal(ctx.executor.calls.length, 0);
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).steps[0].status, 'ready');
        assert.equal(started.executionId, (await ctx.plans.getPlan(plan.planId, 'alice')).executionId);
    });

    it('planId/taskId mismatch is rejected at claim time', async () => {
        const taskA = await makeTask();
        const planAReady = await ctx.plans.createPlan({ taskId: taskA.taskId, ownerId: 'alice', steps: DEFAULT_STEPS });
        const planA = await ctx.plans.setPlanReady(planAReady.planId, 'alice');
        const startedA = await ctx.service.startBackgroundExecution({ planId: planA.planId, ownerId: 'alice' });

        // A second, independently executing Plan to cross-wire identities with.
        const taskB = await makeTask();
        const planBReady = await ctx.plans.createPlan({ taskId: taskB.taskId, ownerId: 'alice', steps: [{ title: 'Other plan step' }] });
        const planB = await ctx.plans.setPlanReady(planBReady.planId, 'alice');
        await ctx.service.startBackgroundExecution({ planId: planB.planId, ownerId: 'alice' });

        const planARow = await ctx.plans.getPlan(planA.planId, 'alice');
        const taskARow = await ctx.tasks.getTask(taskA.taskId, 'alice');
        const base = {
            ownerId: 'alice',
            executionId: startedA.executionId,
            expectedVersion: planARow.version,
            workerId: 'worker_mismatch',
            now: Date.now(),
            leaseMs: 45000,
            task: taskARow
        };

        const wrongTask = await ctx.plans.store.claimExecutionLease({
            ...base, planId: planA.planId, taskId: taskB.taskId
        });
        assert.equal(wrongTask, null, 'taskId mismatch is rejected');

        const planBRow = await ctx.plans.getPlan(planB.planId, 'alice');
        const wrongPlan = await ctx.plans.store.claimExecutionLease({
            ...base, planId: planB.planId, taskId: taskA.taskId, expectedVersion: planBRow.version
        });
        assert.equal(wrongPlan, null, 'planId mismatch is rejected');
        assert.equal(ctx.executor.calls.length, 0);
    });

    it('owner mismatch is rejected at claim time and through the API', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });

        const claim = await ctx.plans.store.claimExecutionLease({
            planId: plan.planId,
            ownerId: 'bob',
            taskId: task.taskId,
            executionId: started.executionId,
            expectedVersion: (await ctx.plans.getPlan(plan.planId, 'alice')).version,
            workerId: 'worker_bob',
            now: Date.now(),
            leaseMs: 45000,
            task: await ctx.tasks.getTask(task.taskId, 'alice')
        });
        assert.equal(claim, null, 'foreign owner cannot claim the execution');

        await assert.rejects(
            () => ctx.service.getExecutionState({ planId: plan.planId, ownerId: 'bob' }),
            (error) => error.status === 404
        );
        await assert.rejects(
            () => ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'bob' }),
            (error) => error.status === 404
        );
        assert.equal(ctx.executor.calls.length, 0);
    });
});

describe('Persistent recovery across restarts', () => {
    it('stale execution state (identity divergence) is never executed', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });

        // Task points at a different execution than the Plan.
        new TaskRepository(getSqliteDb()).updateCas({
            taskId: task.taskId,
            ownerId: 'alice',
            expected: { expectedStatus: 'running' },
            patch: { executionId: WRONG_EXECUTION_ID }
        });

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.equal(recovery.stale, 1, 'inconsistent tuple is marked stale, not executed');
        assert.equal(recovery.enqueued, 0);

        const run = await ctx.worker.runOnce();
        assert.equal(run.started, false);
        assert.equal(ctx.executor.calls.length, 0, 'stale execution never reaches the Agent');
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).backgroundExecution.status, 'stale');
    });

    it('recovery re-validates the Task/Plan tuple before enqueuing', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });

        // Task no longer lists this Plan as its current plan.
        new TaskRepository(getSqliteDb()).updateCas({
            taskId: task.taskId,
            ownerId: 'alice',
            expected: { expectedStatus: 'running' },
            patch: { planId: null }
        });

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.equal(recovery.stale, 1);
        assert.equal(recovery.enqueued, 0);
        assert.equal(ctx.executor.calls.length, 0);

        const run = await ctx.worker.runOnce();
        assert.equal(run.started, false);
    });

    it('an expired worker lease is recovered and execution continues', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        const row = simulateCrashedLease(ctx, plan.planId);

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.equal(recovery.scanned, 1);
        assert.equal(recovery.enqueued, 1, 'expired lease is re-queued');
        assert.equal(row.workerStatus, 'queued');
        assert.equal(row.workerId, null);

        const run = await ctx.worker.runOnce();
        assert.equal(run.status, 'completed');
        assert.equal(ctx.executor.calls.length, 2);
    });

    it('process restart: a new service + worker recover and finish the interrupted Plan', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        simulateCrashedLease(ctx, plan.planId);

        // Restart simulation: brand-new worker/service instances over the same
        // persisted stores (like a fresh Node process after a crash).
        const restartedWorker = makeWorker(ctx.planExecution, { id: 'worker_restarted' }).worker;
        const restarted = new BackgroundExecutionService({
            plans: ctx.plans, tasks: ctx.tasks, planExecution: ctx.planExecution, worker: restartedWorker
        });

        const recovery = await restarted.recoverInterruptedExecutions();
        assert.equal(recovery.enqueued, 1);

        const run = await restartedWorker.runOnce();
        assert.equal(run.status, 'completed');
        const storedPlan = await ctx.plans.getPlan(plan.planId, 'alice');
        const storedTask = await ctx.tasks.getTask(task.taskId, 'alice');
        assert.equal(storedPlan.status, 'completed');
        assert.equal(storedTask.status, 'completed');
        assert.equal(storedPlan.executionId, started.executionId, 'restart reuses the persisted executionId');
        assert.equal(storedTask.executionId, started.executionId);
        assert.equal(ctx.executor.calls.length, 2, 'recovery continues with the Steps that remain');
    });

    it('recovery continues from the persisted next Step after an interruption', async () => {
        await freshContext({ workerOptions: { maxStepsPerLease: 1 } });
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce(); // Step 1 done, lease released as queued
        simulateCrashedLease(ctx, plan.planId);

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.equal(recovery.enqueued, 1);
        const run = await ctx.worker.runOnce();
        assert.equal(run.status, 'completed');
        assert.equal(ctx.executor.calls.length, 2);
        assert.equal(ctx.executor.calls[1].step.stepId, plan.steps[1].stepId, 'continues at the next Step');
    });

    it('terminal executions are never re-enqueued or re-run', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce();
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'completed');
        const calls = ctx.executor.calls.length;

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.equal(recovery.scanned, 0, 'completed Plans are not worker candidates');
        assert.equal(recovery.enqueued, 0);

        const run = await ctx.worker.runOnce();
        assert.equal(run.started, false);
        assert.equal(ctx.executor.calls.length, calls, 'terminal execution is not re-executed');
    });

    it('a worker exception does not mark the Plan failed', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });

        const crashErrors = [];
        const stubExecution = {
            plans: ctx.plans,
            tasks: ctx.tasks,
            workspaceService: ctx.workspaceService,
            async continuePlanExecution() {
                throw Object.assign(new Error('worker crashed'), { status: 500, code: 'WORKER_CRASH' });
            },
            async recoverInterruptedStep() {
                throw Object.assign(new Error('worker crashed'), { status: 500, code: 'WORKER_CRASH' });
            }
        };
        const crashing = makeWorker(stubExecution, { id: 'worker_crash', onError: (error) => crashErrors.push(error) }).worker;

        const run = await crashing.runOnce();
        assert.equal(run.started, true);
        assert.equal(run.errorCode, 'WORKER_CRASH');
        assert.equal(crashErrors.length, 1);
        assert.equal(crashErrors[0].message, 'worker crashed');

        const storedPlan = await ctx.plans.getPlan(plan.planId, 'alice');
        const storedTask = await ctx.tasks.getTask(task.taskId, 'alice');
        assert.equal(storedPlan.status, 'executing', 'process/worker failure is not a Plan failure');
        assert.equal(storedTask.status, 'running');
        assert.equal(storedPlan.backgroundExecution.status, 'queued', 'lease released for later recovery');
        assert.equal(ctx.executor.calls.length, 0);
    });

    it('a healthy worker recovers after a worker exception and finishes the Plan', async () => {
        const { plan } = await makeReadyPlan(ctx);
        await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });

        const stubExecution = {
            plans: ctx.plans,
            tasks: ctx.tasks,
            workspaceService: ctx.workspaceService,
            async continuePlanExecution() {
                throw Object.assign(new Error('worker crashed'), { status: 500, code: 'WORKER_CRASH' });
            },
            async recoverInterruptedStep() {
                throw Object.assign(new Error('worker crashed'), { status: 500, code: 'WORKER_CRASH' });
            }
        };
        const crashing = makeWorker(stubExecution, { id: 'worker_crash', onError: () => {} }).worker;
        await crashing.runOnce();

        const recovery = await ctx.service.recoverInterruptedExecutions();
        assert.ok(recovery.enqueued + recovery.waitingForLease >= 0);
        const run = await ctx.worker.runOnce();
        assert.equal(run.status, 'completed');
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'completed');
        assert.equal(ctx.executor.calls.length, 2, 'recovery ran the remaining Steps');
    });
});

describe('Execution authority and isolation', () => {
    it('background execution never creates a second executionId', async () => {
        const { task, plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.match(started.executionId, EXECUTION_ID_RE);

        await ctx.worker.runOnce();

        const storedPlan = await ctx.plans.getPlan(plan.planId, 'alice');
        const storedTask = await ctx.tasks.getTask(task.taskId, 'alice');
        assert.equal(storedPlan.executionId, started.executionId);
        assert.equal(storedTask.executionId, started.executionId);
        assert.equal(ctx.executor.calls.length, 2);
        for (const call of ctx.executor.calls) {
            assert.equal(call.executionId, started.executionId, 'Agent steps share the single executionId');
        }
    });

    it('TaskExecutionService remains the only Task execution lifecycle authority', async () => {
        const calls = [];
        const delegated = Object.create(ctx.taskExecutions);
        for (const name of [
            'startTaskExecution', 'completeTaskExecution', 'failTaskExecution',
            'cancelTaskExecution', 'pauseTaskExecution', 'resumeTaskExecution'
        ]) {
            const original = ctx.taskExecutions[name].bind(ctx.taskExecutions);
            delegated[name] = async (input) => { calls.push(name); return original(input); };
        }
        const planExecution = new PlanExecutionService({
            plans: ctx.plans,
            tasks: ctx.tasks,
            taskExecutions: delegated,
            workspaceService: ctx.workspaceService,
            checkpoints: ctx.checkpoints,
            proposals: ctx.proposals,
            executor: ctx.executor
        });
        const service = new BackgroundExecutionService({
            plans: ctx.plans,
            tasks: ctx.tasks,
            planExecution,
            worker: makeWorker(planExecution, { id: 'worker_delegate' }).worker
        });

        const { task, plan } = await makeReadyPlan(ctx, [{ title: 'Single step' }]);
        await service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await service.worker.runOnce();

        assert.deepEqual(calls, ['startTaskExecution', 'completeTaskExecution']);
        assert.equal((await ctx.tasks.getTask(task.taskId, 'alice')).status, 'completed');
    });

    it('PlanExecutionService remains the only Step/Plan lifecycle authority', async () => {
        const source = await fs.readFile(
            path.join(__dirname, '../src/services/backgroundExecutionWorker.js'),
            'utf8'
        );
        assert.ok(!source.includes('updateExecutionState'), 'worker must not mutate Plan lifecycle state directly');
        assert.ok(!source.includes('codeAgentLoop'), 'worker must not talk to CodeAgentLoop');
        assert.ok(!source.includes('PlanAgentExecutor'), 'worker must not construct its own executor');
        assert.ok(source.includes('this.planExecution.continuePlanExecution'), 'worker advances through PlanExecutionService');

        const seen = [];
        const original = ctx.planExecution.continuePlanExecution.bind(ctx.planExecution);
        ctx.planExecution.continuePlanExecution = async (input) => { seen.push(input); return original(input); };

        const { plan } = await makeReadyPlan(ctx);
        const started = await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
        await ctx.worker.runOnce();

        assert.equal(seen.length, 2, 'every Step advance goes through PlanExecutionService');
        assert.ok(seen.every((input) => input.executionId === started.executionId));
        assert.equal((await ctx.plans.getPlan(plan.planId, 'alice')).status, 'completed');
    });

    it('a fake Agent executor is injected and no real OpenCode/LLM/MCP call happens', async () => {
        assert.equal(ctx.planExecution.executor, ctx.executor, 'background execution uses the injected executor');
        assert.ok(!(ctx.planExecution.executor instanceof PlanAgentExecutor), 'the real PlanAgentExecutor is not used');

        const { plan } = await makeReadyPlan(ctx);
        const originalFetch = globalThis.fetch;
        let fetchCalls = 0;
        globalThis.fetch = () => {
            fetchCalls += 1;
            return Promise.reject(new Error('network access is disabled in this test'));
        };
        try {
            await ctx.service.startBackgroundExecution({ planId: plan.planId, ownerId: 'alice' });
            const run = await ctx.worker.runOnce();
            assert.equal(run.status, 'completed');
        } finally {
            globalThis.fetch = originalFetch;
        }

        assert.equal(fetchCalls, 0, 'no network/LLM call was made during background execution');
        assert.equal(ctx.executor.calls.length, 2, 'all Steps ran through the fake executor');
    });
});

async function createPlanViaApi() {
    const task = await makeTask();
    const response = await call('/api/plans', {
        method: 'POST',
        body: {
            taskId: task.taskId,
            steps: DEFAULT_STEPS.map((step) => ({ ...step }))
        }
    });
    assert.equal(response.status, 201, JSON.stringify(response.body));
    const plan = response.body.plan;
    const ready = await call(`/api/plans/${plan.planId}/ready`, { method: 'POST' });
    assert.equal(ready.status, 200, JSON.stringify(ready.body));
    return plan;
}
