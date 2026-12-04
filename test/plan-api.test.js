const { describe, it, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const express = require('express');

const plansRouter = require('../src/routes/plans');
const { PlanExecutionService } = require('../src/services/planExecutionService');
const { BackgroundExecutionService, resetSharedForTests: resetBackground } = require('../src/services/backgroundExecutionService');
const { WorkspaceService, resetSharedMemoryForTests: resetWorkspaces } = require('../src/services/workspaceService');
const { TaskService, resetSharedMemoryForTests: resetTasks } = require('../src/services/taskService');
const { PlanService, resetSharedMemoryForTests: resetPlans } = require('../src/services/planService');

let server;
let baseUrl;
let root;
let oldRoot;
let oldDbUrl;
let sequence = 0;
let workerWakeCalls = 0;

async function makeTask(ownerId = 'alice') {
    sequence += 1;
    const workspace = await WorkspaceService.default().create({ sessionId: `plan-api-${Date.now()}-${sequence}`, owner: ownerId });
    return TaskService.default().createTask({
        ownerId,
        conversationId: `conversation-api-${sequence}`,
        workspaceId: workspace.workspaceId,
        title: 'Plan API task',
        goal: `Goal for ${ownerId}`
    });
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

async function createPlan(task, options = {}) {
    const result = await call('/api/plans', {
        method: 'POST',
        user: options.user || task.ownerId,
        body: {
            taskId: task.taskId,
            steps: [{ title: 'Inspect' }, { title: 'Implement', dependencies: [1] }],
            ...(options.body || {})
        }
    });
    assert.equal(result.status, 201, JSON.stringify(result.body));
    return result.body.plan;
}

before(async () => {
    oldRoot = process.env.WORKSPACE_ROOT;
    oldDbUrl = process.env.DATABASE_URL;
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'todayai-plan-api-'));
    process.env.WORKSPACE_ROOT = root;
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
    if (oldRoot === undefined) delete process.env.WORKSPACE_ROOT;
    else process.env.WORKSPACE_ROOT = oldRoot;
    if (oldDbUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = oldDbUrl;
    if (root) await fs.rm(root, { recursive: true, force: true });
});

beforeEach(() => {
    resetWorkspaces();
    resetTasks();
    resetPlans();
    resetBackground();
    workerWakeCalls = 0;
    const tasks = TaskService.default();
    const plans = PlanService.default();
    const planExecution = new PlanExecutionService({ plans, tasks });
    BackgroundExecutionService.setDefaultForTests(new BackgroundExecutionService({
        plans,
        tasks,
        planExecution,
        worker: { wake() { workerWakeCalls += 1; }, scheduleWake() {}, async stop() {} }
    }));
});

describe('Plan API', () => {
    it('creates a draft Plan, defaults goal from Task, and binds planId to Task', async () => {
        const task = await makeTask();
        const plan = await createPlan(task);
        assert.match(plan.planId, /^plan_[0-9a-f]{24}$/);
        assert.equal(plan.taskId, task.taskId);
        assert.equal(plan.ownerId, 'alice');
        assert.equal(plan.version, 1);
        assert.equal(plan.status, 'draft');
        assert.equal(plan.goal, task.goal);
        assert.ok(plan.steps.every((step) => /^step_[0-9a-f]{24}$/.test(step.stepId)));
        assert.equal((await TaskService.default().getTask(task.taskId, 'alice')).planId, plan.planId);
    });

    it('rejects client-supplied owner, Plan identity/status/version, and execution metadata', async () => {
        const task = await makeTask();
        const spoofed = [
            { ownerId: 'bob' }, { planId: 'plan_000000000000000000000001' }, { status: 'ready' },
            { version: 4 }, { executionId: 'execution_000000000000000000000001' },
            { checkpointId: 'checkpoint_000000000000000000000001' }, { proposalId: 'prop_00000000000000000000000000000001' }
        ];
        for (const extra of spoofed) {
            const response = await call('/api/plans', { method: 'POST', body: {
                taskId: task.taskId, steps: [{ title: 'Safe' }], ...extra
            } });
            assert.equal(response.status, 400);
        }
    });

    it('rejects client-supplied Step ID, order, and status', async () => {
        const task = await makeTask();
        for (const stepField of [
            { stepId: 'step_000000000000000000000001' },
            { order: 9 },
            { status: 'running' }
        ]) {
            const response = await call('/api/plans', { method: 'POST', body: {
                taskId: task.taskId, steps: [{ title: 'Spoof', ...stepField }]
            } });
            assert.equal(response.status, 400);
        }
    });

    it('rejects Plans for another owner Task', async () => {
        const task = await makeTask('bob');
        const response = await call('/api/plans', { method: 'POST', body: { taskId: task.taskId, steps: [{ title: 'No access' }] } });
        assert.equal(response.status, 404);
    });

    it('gets Plans by ID with owner isolation', async () => {
        const task = await makeTask();
        const plan = await createPlan(task);
        assert.equal((await call(`/api/plans/${plan.planId}`)).status, 200);
        assert.equal((await call(`/api/plans/${plan.planId}`, { user: 'bob' })).status, 404);
    });

    it('lists only owner Plans and supports task/status filters', async () => {
        const aliceTask = await makeTask('alice');
        const bobTask = await makeTask('bob');
        const alicePlan = await createPlan(aliceTask);
        const bobPlan = await createPlan(bobTask);
        const ready = await call(`/api/plans/${alicePlan.planId}/ready`, { method: 'POST' });
        assert.equal(ready.status, 200);
        const aliceList = await call('/api/plans');
        assert.deepEqual(aliceList.body.plans.map((plan) => plan.planId), [alicePlan.planId]);
        assert.deepEqual((await call(`/api/plans?taskId=${bobTask.taskId}`)).body.plans, []);
        assert.deepEqual((await call('/api/plans?status=ready')).body.plans.map((plan) => plan.planId), [alicePlan.planId]);
        assert.deepEqual((await call('/api/plans?status=draft', { user: 'bob' })).body.plans.map((plan) => plan.planId), [bobPlan.planId]);
        assert.equal((await call('/api/plans?ownerId=bob')).status, 400);
    });

    it('patches draft goal/steps using expectedVersion', async () => {
        const plan = await createPlan(await makeTask());
        const updated = await call(`/api/plans/${plan.planId}`, { method: 'PATCH', body: {
            expectedVersion: 1, goal: 'Revised goal', steps: [{ title: 'One revised step' }]
        } });
        assert.equal(updated.status, 200);
        assert.equal(updated.body.plan.goal, 'Revised goal');
        assert.equal(updated.body.plan.version, 2);
        assert.equal(updated.body.plan.steps[0].status, 'ready');
    });

    it('rejects missing/stale expectedVersion and immutable PATCH fields', async () => {
        const plan = await createPlan(await makeTask());
        assert.equal((await call(`/api/plans/${plan.planId}`, { method: 'PATCH', body: { goal: 'No version' } })).status, 400);
        for (const field of ['planId', 'taskId', 'ownerId', 'version', 'status', 'createdAt', 'updatedAt', 'executionId']) {
            assert.equal((await call(`/api/plans/${plan.planId}`, { method: 'PATCH', body: { expectedVersion: 1, [field]: 'spoofed' } })).status, 400);
        }
        await call(`/api/plans/${plan.planId}`, { method: 'PATCH', body: { expectedVersion: 1, goal: 'Version 2' } });
        const stale = await call(`/api/plans/${plan.planId}`, { method: 'PATCH', body: { expectedVersion: 1, goal: 'Stale' } });
        assert.equal(stale.status, 409);
        assert.equal(stale.body.code, 'PLAN_VERSION_CONFLICT');
    });

    it('transitions valid drafts to ready and then rejects further edits', async () => {
        const plan = await createPlan(await makeTask());
        const response = await call(`/api/plans/${plan.planId}/ready`, { method: 'POST' });
        assert.equal(response.status, 200);
        assert.equal(response.body.plan.status, 'ready');
        assert.equal(response.body.plan.version, 2);
        const patch = await call(`/api/plans/${plan.planId}`, { method: 'PATCH', body: { expectedVersion: 2, goal: 'No edit' } });
        assert.equal(patch.status, 409);
        assert.equal(patch.body.code, 'PLAN_IMMUTABLE');
    });

    it('returns structured graph errors and leaves invalid plans draft', async () => {
        const task = await makeTask();
        const created = await createPlan(task, { body: { steps: [
            { title: 'A', dependencies: [2] }, { title: 'B', dependencies: [1] }
        ] } });
        const response = await call(`/api/plans/${created.planId}/ready`, { method: 'POST' });
        assert.equal(response.status, 400);
        assert.equal(response.body.code, 'PLAN_INVALID');
        assert.ok(response.body.errors.some((error) => error.code === 'PLAN_CYCLE'));
        assert.equal((await call(`/api/plans/${created.planId}`)).body.plan.status, 'draft');
    });

    it('rejects malformed ready bodies and refuses to execute a draft Plan', async () => {
        const plan = await createPlan(await makeTask());
        assert.equal((await call(`/api/plans/${plan.planId}/ready`, { method: 'POST', body: { status: 'ready' } })).status, 400);
        const execute = await call(`/api/plans/${plan.planId}/execute`, { method: 'POST' });
        assert.equal(execute.status, 409);
        assert.equal(execute.body.code, 'PLAN_NOT_READY');
    });

    it('starts a READY Plan without accepting client execution identity and returns progress', async () => {
        const task = await makeTask();
        const plan = await createPlan(task);
        await call(`/api/plans/${plan.planId}/ready`, { method: 'POST' });
        const started = await call(`/api/plans/${plan.planId}/execute`, { method: 'POST' });
        assert.equal(started.status, 202, JSON.stringify(started.body));
        assert.equal(started.body.status, 'executing');
        assert.match(started.body.executionId, /^execution_[0-9a-f]{24}$/);
        assert.equal(started.body.progress.ready, 1);
        assert.equal(started.body.backgroundExecution.status, 'queued');
        assert.equal(workerWakeCalls, 1);
        assert.deepEqual(started.body.currentStep, {
            stepId: plan.steps[0].stepId, order: 1, title: 'Inspect', status: 'ready'
        });
        assert.equal((await call(`/api/plans/${plan.planId}/execute`, { method: 'POST' })).body.code, 'PLAN_ALREADY_EXECUTING');
        assert.equal((await call(`/api/plans/${plan.planId}/execute`, { method: 'POST', body: { executionId: started.body.executionId } })).status, 400);
    });

    it('progress is owner-scoped and exposes aggregate counts and current Step', async () => {
        const task = await makeTask();
        const plan = await createPlan(task);
        await call(`/api/plans/${plan.planId}/ready`, { method: 'POST' });
        const started = await call(`/api/plans/${plan.planId}/execute`, { method: 'POST' });
        const progress = await call(`/api/plans/${plan.planId}/progress`);
        assert.equal(progress.status, 200, JSON.stringify(progress.body));
        assert.equal(progress.body.planId, plan.planId);
        assert.equal(progress.body.taskId, task.taskId);
        assert.equal(progress.body.executionId, started.body.executionId);
        assert.deepEqual(progress.body.progress, { total: 2, pending: 1, ready: 1, running: 0, completed: 0, failed: 0, skipped: 0 });
        assert.equal(progress.body.currentStep.stepId, plan.steps[0].stepId);
        assert.equal((await call(`/api/plans/${plan.planId}/progress`, { user: 'bob' })).status, 404);
        assert.equal((await call(`/api/plans/${plan.planId}/progress`, { user: null })).status, 401);
    });

    it('requires authenticated owner context for every Plan operation', async () => {
        const task = await makeTask();
        const plan = await createPlan(task);
        assert.equal((await call('/api/plans', { user: null })).status, 401);
        assert.equal((await call('/api/plans', { user: null, method: 'POST', body: { taskId: task.taskId, steps: [{ title: 'x' }] } })).status, 401);
        assert.equal((await call(`/api/plans/${plan.planId}`, { user: null })).status, 401);
        assert.equal((await call(`/api/plans/${plan.planId}`, { user: null, method: 'PATCH', body: { expectedVersion: 1, goal: 'x' } })).status, 401);
        assert.equal((await call(`/api/plans/${plan.planId}/ready`, { user: null, method: 'POST' })).status, 401);
        assert.equal((await call(`/api/plans/${plan.planId}/execute`, { user: null, method: 'POST' })).status, 401);
        assert.equal((await call(`/api/plans/${plan.planId}/progress`, { user: null })).status, 401);
    });

    it('is mounted in the real app behind its authenticated routes', async () => {
        const handler = require('../api/index.js');
        const realServer = http.createServer((req, res) => handler(req, res));
        await new Promise((resolve) => realServer.listen(0, '127.0.0.1', resolve));
        try {
            const response = await fetch(`http://127.0.0.1:${realServer.address().port}/api/plans`);
            assert.equal(response.status, 401);
        } finally {
            if (realServer.closeAllConnections) realServer.closeAllConnections();
            await new Promise((resolve) => realServer.close(resolve));
        }
    });
});
