const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { TaskService, MemoryTaskStore } = require('../src/services/taskService');
const { TaskExecutionService } = require('../src/services/taskExecutionService');
const { PlanService, MemoryPlanStore } = require('../src/services/planService');
const { PlanExecutionService } = require('../src/services/planExecutionService');
const { PlanAgentExecutor, buildStepGoal, MAX_STEP_CONTEXT_SIZE } = require('../src/services/planAgentExecutor');

const CHECKPOINT_ID = 'checkpoint_000000000000000000000001';
const PROPOSAL_ID = 'prop_00000000000000000000000000000001';
let sequence = 0;

class FakeExecutor {
    constructor(results = []) {
        this.results = results.slice();
        this.calls = [];
        this.onExecute = null;
    }
    async executeStep(input) {
        this.calls.push(input);
        if (this.onExecute) return this.onExecute(input);
        return this.results.length ? this.results.shift() : { ok: true, code: 'AGENT_COMPLETED', finalStatus: 'completed' };
    }
}

function setup({ results = [] } = {}) {
    const workspaceRows = new Map([
        ['ws_alice', { workspaceId: 'ws_alice', owner: 'alice', sessionId: 'session-alice' }],
        ['ws_bob', { workspaceId: 'ws_bob', owner: 'bob', sessionId: 'session-bob' }]
    ]);
    const workspaceService = {
        async getById(workspaceId, ownerId) {
            const row = workspaceRows.get(workspaceId);
            if (!row || row.owner !== ownerId) throw Object.assign(new Error('workspace not found'), { status: 404 });
            return row;
        }
    };
    const checkpointRows = new Map();
    checkpointRows.set(CHECKPOINT_ID, {
        checkpointId: CHECKPOINT_ID,
        ownerId: 'alice',
        workspaceId: 'ws_alice',
        sessionId: 'session-alice',
        status: 'waiting_approval',
        state: { finalStatus: 'awaiting_approval', pendingProposalId: PROPOSAL_ID }
    });
    const checkpoints = {
        async getById(checkpointId, ownerId, options = {}) {
            const row = checkpointRows.get(checkpointId);
            if (!row || row.ownerId !== ownerId || (options.sessionId && options.sessionId !== row.sessionId)) {
                throw Object.assign(new Error('checkpoint not found'), { status: 404 });
            }
            return { ...row, state: { ...row.state } };
        }
    };
    const proposalRows = new Map([[PROPOSAL_ID, {
        proposalId: PROPOSAL_ID,
        owner: 'alice',
        workspaceId: 'ws_alice',
        sessionId: 'session-alice',
        status: 'pending'
    }]]);
    const proposals = {
        async get({ proposalId, owner, sessionId }) {
            const row = proposalRows.get(proposalId);
            if (!row || row.owner !== owner || (sessionId && row.sessionId !== sessionId)) {
                throw Object.assign(new Error('proposal not found'), { status: 404 });
            }
            return { ...row };
        }
    };
    const tasks = new TaskService(new MemoryTaskStore(), workspaceService);
    const plans = new PlanService({ store: new MemoryPlanStore(), tasks });
    const taskExecutions = new TaskExecutionService({ tasks, workspaceService, checkpoints, proposals });
    const executor = new FakeExecutor(results);
    const service = new PlanExecutionService({ plans, tasks, taskExecutions, workspaceService, checkpoints, proposals, executor });
    return { tasks, plans, taskExecutions, checkpoints, checkpointRows, proposals, proposalRows, executor, service, workspaceService };
}

async function makeReadyPlan(context, steps = [{ title: 'Inspect code' }, { title: 'Verify result', dependencies: [1] }], ownerId = 'alice') {
    sequence += 1;
    const task = await context.tasks.createTask({
        ownerId,
        conversationId: `conversation-plan-exec-${sequence}`,
        workspaceId: ownerId === 'alice' ? 'ws_alice' : 'ws_bob',
        title: 'Plan execution task',
        goal: 'Implement the requested change.'
    });
    const plan = await context.plans.createPlan({ taskId: task.taskId, ownerId, steps });
    const ready = await context.plans.setPlanReady(plan.planId, ownerId);
    return { task, plan: ready };
}

async function start(context, plan) {
    return context.service.startPlanExecution({ planId: plan.planId, ownerId: plan.ownerId || 'alice' });
}

describe('PlanExecutionService', () => {
    it('starts a READY Plan through TaskExecutionService and persists executionId', async () => {
        const context = setup();
        const { task, plan } = await makeReadyPlan(context);
        const result = await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(result.status, 'executing');
        assert.equal(result.taskId, task.taskId);
        assert.match(result.executionId, /^execution_[0-9a-f]{24}$/);
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).status, 'running');
        assert.equal((await context.plans.getPlan(plan.planId, 'alice')).executionId, result.executionId);
        assert.equal(context.executor.calls.length, 0, 'start must not invoke the Agent');
    });

    it('uses unique TaskExecutionService IDs for separate Plan executions', async () => {
        const context = setup();
        const first = await makeReadyPlan(context, [{ title: 'First' }]);
        const second = await makeReadyPlan(context, [{ title: 'Second' }]);
        const a = await context.service.startPlanExecution({ planId: first.plan.planId, ownerId: 'alice' });
        const b = await context.service.startPlanExecution({ planId: second.plan.planId, ownerId: 'alice' });
        assert.notEqual(a.executionId, b.executionId);
    });

    it('refuses to start a draft Plan', async () => {
        const context = setup();
        const task = await context.tasks.createTask({ ownerId: 'alice', conversationId: `conversation-draft-${++sequence}`, workspaceId: 'ws_alice', title: 't', goal: 'g' });
        const plan = await context.plans.createPlan({ taskId: task.taskId, ownerId: 'alice', steps: [{ title: 'Step' }] });
        await assert.rejects(() => context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' }), (e) => e.code === 'PLAN_NOT_READY');
    });

    it('rejects a second start while Plan or Task is active', async () => {
        const context = setup();
        const { plan } = await makeReadyPlan(context);
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await assert.rejects(() => context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' }), (e) => e.code === 'PLAN_ALREADY_EXECUTING');
    });

    it('refuses to start a READY Plan when its Task already has an active execution', async () => {
        const context = setup();
        const { task, plan } = await makeReadyPlan(context);
        await context.taskExecutions.startTaskExecution({ taskId: task.taskId, ownerId: 'alice' });
        await assert.rejects(() => context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' }), (e) => e.code === 'TASK_ALREADY_EXECUTING');
        assert.equal((await context.plans.getPlan(plan.planId, 'alice')).status, 'ready');
    });

    it('owner-scopes execution start and progress', async () => {
        const context = setup();
        const { plan } = await makeReadyPlan(context);
        await assert.rejects(() => context.service.startPlanExecution({ planId: plan.planId, ownerId: 'bob' }), (e) => e.status === 404);
        await assert.rejects(() => context.service.getPlanProgress(plan.planId, 'bob'), (e) => e.status === 404);
    });

    it('requires the Plan to be the Task current plan', async () => {
        const context = setup();
        const { task, plan } = await makeReadyPlan(context);
        context.tasks.store.rows.get(task.taskId).planId = null;
        await assert.rejects(() => context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' }), (e) => e.code === 'PLAN_NOT_FOUND');
    });

    it('prevents an active Task from being rebound to a replacement Plan', async () => {
        const context = setup();
        const { task, plan } = await makeReadyPlan(context, [{ title: 'Bound Plan' }]);
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await assert.rejects(() => context.plans.createPlan({
            taskId: task.taskId, ownerId: 'alice', steps: [{ title: 'Replacement Plan' }]
        }), (e) => e.code === 'TASK_PLAN_CONFLICT');
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).planId, plan.planId);
        assert.equal((await context.plans.listPlans('alice', { taskId: task.taskId })).length, 1);
    });

    it('keeps Task and Plan bound to the TaskExecutionService executionId', async () => {
        const context = setup();
        const { task, plan } = await makeReadyPlan(context);
        const started = await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const storedTask = await context.tasks.getTask(task.taskId, 'alice');
        const storedPlan = await context.plans.getPlan(plan.planId, 'alice');
        assert.equal(storedTask.executionId, storedPlan.executionId);
        assert.equal(storedTask.executionId, started.executionId);
    });

    it('selects the first ready Step without mutating or executing it', async () => {
        const context = setup();
        const { plan } = await makeReadyPlan(context);
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const next = await context.service.executeNextStep({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(next.stepId, plan.steps[0].stepId);
        assert.equal(next.status, 'ready');
        assert.equal(context.executor.calls.length, 0);
        assert.equal((await context.plans.getPlan(plan.planId, 'alice')).steps[0].status, 'ready');
    });

    it('keeps dependency-blocked Steps pending until prerequisites complete', async () => {
        const context = setup();
        const { plan } = await makeReadyPlan(context);
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const next = await context.service.executeNextStep({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(next.stepId, plan.steps[0].stepId);
        assert.equal((await context.plans.getPlan(plan.planId, 'alice')).steps[1].status, 'pending');
    });

    it('claims a Step as running, completes it, and unlocks dependent Steps', async () => {
        const context = setup();
        const { plan } = await makeReadyPlan(context);
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const after = await context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const stored = await context.plans.getPlan(plan.planId, 'alice');
        assert.equal(context.executor.calls[0].step.status, 'running');
        assert.equal(stored.steps[0].status, 'completed');
        assert.equal(stored.steps[1].status, 'ready');
        assert.equal(after.progress.completed, 1);
        assert.equal(after.currentStep.stepId, plan.steps[1].stepId);
        assert.equal((await context.plans.validatePlan(plan.planId, 'alice')).valid, true);
    });

    it('persists a running Step while its one-step Agent request is active', async () => {
        const context = setup();
        const { plan } = await makeReadyPlan(context, [{ title: 'Long step' }]);
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        let entered;
        let release;
        const began = new Promise((resolve) => { entered = resolve; });
        const hold = new Promise((resolve) => { release = resolve; });
        context.executor.onExecute = async () => {
            entered();
            await hold;
            return { ok: true, code: 'AGENT_COMPLETED', finalStatus: 'completed' };
        };
        const run = context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await began;
        const progress = await context.service.getPlanProgress(plan.planId, 'alice');
        assert.equal(progress.progress.running, 1);
        assert.equal(progress.currentStep.status, 'running');
        release();
        await run;
    });

    it('completes Task and Plan after all Steps complete', async () => {
        const context = setup();
        const { task, plan } = await makeReadyPlan(context, [{ title: 'Only step' }]);
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const complete = await context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(complete.status, 'completed');
        assert.equal(complete.progress.completed, 1);
        assert.equal(complete.executionId, (await context.tasks.getTask(task.taskId, 'alice')).executionId);
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).status, 'completed');
    });

    it('does not rerun already-completed Steps', async () => {
        const context = setup();
        const { plan } = await makeReadyPlan(context);
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const next = await context.service.executeNextStep({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(next.stepId, plan.steps[1].stepId);
        assert.notEqual(next.stepId, plan.steps[0].stepId);
    });

    it('fails the current Step, Plan, and Task without retry', async () => {
        const context = setup({ results: [{ ok: false, code: 'AGENT_TOOL_FAILED', failureReason: 'fixture failure' }] });
        const { task, plan } = await makeReadyPlan(context);
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const failed = await context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(failed.status, 'failed');
        assert.equal(failed.progress.failed, 1);
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).status, 'failed');
        await assert.rejects(() => context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' }), (e) => e.code === 'PLAN_EXECUTION_STALE');
        await assert.rejects(() => context.service.executeNextStep({ planId: plan.planId, ownerId: 'alice' }), (e) => e.code === 'PLAN_EXECUTION_STALE');
        assert.equal(context.executor.calls.length, 1);
    });

    it('propagates a thrown Agent error to Step, Plan, and Task without retry', async () => {
        const context = setup();
        const { task, plan } = await makeReadyPlan(context, [{ title: 'Throwing step' }]);
        context.executor.onExecute = async () => { throw new Error('agent exploded'); };
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const failed = await context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(failed.status, 'failed');
        assert.equal(failed.failureReason, 'agent exploded');
        assert.equal((await context.plans.getPlan(plan.planId, 'alice')).steps[0].status, 'failed');
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).status, 'failed');
        assert.equal(context.executor.calls.length, 1);
    });

    it('calculates progress counts from persisted Step statuses', async () => {
        const context = setup();
        const { plan } = await makeReadyPlan(context);
        const progress = await context.service.getPlanProgress(plan.planId, 'alice');
        assert.deepEqual(progress.progress, { total: 2, pending: 1, ready: 1, running: 0, completed: 0, failed: 0, skipped: 0 });
        assert.deepEqual(progress.currentStep, { stepId: plan.steps[0].stepId, order: 1, title: 'Inspect code', status: 'ready' });
        assert.equal(progress.executionId, null);
    });

    it('cancels Task and Plan, skips unstarted Steps, and retains executionId', async () => {
        const context = setup();
        const { task, plan } = await makeReadyPlan(context);
        const started = await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const cancelled = await context.service.cancelPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const storedPlan = await context.plans.getPlan(plan.planId, 'alice');
        assert.equal(cancelled.status, 'cancelled');
        assert.equal(storedPlan.executionId, started.executionId);
        assert.ok(storedPlan.steps.every((step) => step.status === 'skipped'));
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).status, 'cancelled');
    });

    it('pauses between Steps and resumes through TaskExecutionService', async () => {
        const context = setup();
        const { task, plan } = await makeReadyPlan(context);
        const started = await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const paused = await context.service.pausePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(paused.status, 'paused');
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).status, 'paused');
        const resumed = await context.service.resumePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(resumed.status, 'executing');
        assert.equal(resumed.executionId, started.executionId);
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).status, 'running');
    });

    it('rejects stale execution IDs before Step mutation', async () => {
        const context = setup();
        const { plan } = await makeReadyPlan(context);
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await assert.rejects(() => context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice', executionId: 'execution_000000000000000000000099' }), (e) => e.code === 'PLAN_EXECUTION_STALE');
        assert.equal((await context.plans.getPlan(plan.planId, 'alice')).steps[0].status, 'ready');
    });

    it('allows only one concurrent Plan start and Step claim', async () => {
        const context = setup();
        const { plan } = await makeReadyPlan(context);
        const starts = await Promise.allSettled([
            context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' }),
            context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' })
        ]);
        assert.equal(starts.filter((item) => item.status === 'fulfilled').length, 1);
        const continues = await Promise.allSettled([
            context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' }),
            context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' })
        ]);
        assert.equal(continues.filter((item) => item.status === 'fulfilled').length, 1);
        assert.equal(continues.filter((item) => item.status === 'rejected').length, 1);
        assert.equal(context.executor.calls.length, 1);
    });

    it('delegates Task lifecycle changes to TaskExecutionService', async () => {
        const context = setup();
        const calls = [];
        const delegated = Object.create(context.taskExecutions);
        for (const name of ['startTaskExecution', 'completeTaskExecution', 'failTaskExecution', 'cancelTaskExecution', 'pauseTaskExecution', 'resumeTaskExecution']) {
            const original = context.taskExecutions[name].bind(context.taskExecutions);
            delegated[name] = async (input) => { calls.push(name); return original(input); };
        }
        const service = new PlanExecutionService({
            plans: context.plans, tasks: context.tasks, taskExecutions: delegated,
            workspaceService: context.workspaceService, checkpoints: context.checkpoints,
            proposals: context.proposals, executor: context.executor
        });
        const { plan } = await makeReadyPlan(context, [{ title: 'Only step' }]);
        await service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.deepEqual(calls, ['startTaskExecution', 'completeTaskExecution']);
    });

    it('stores checkpoint references only after verifying owner, session, and workspace', async () => {
        const context = setup();
        context.checkpointRows.set(CHECKPOINT_ID, {
            checkpointId: CHECKPOINT_ID, ownerId: 'alice', workspaceId: 'ws_alice', sessionId: 'session-alice',
            status: 'completed', state: { finalStatus: 'completed' }
        });
        const { task, plan } = await makeReadyPlan(context, [{ title: 'With checkpoint' }]);
        context.executor.results.push({ ok: true, code: 'AGENT_COMPLETED', finalStatus: 'completed', checkpointId: CHECKPOINT_ID });
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const result = await context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(result.status, 'completed');
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).checkpointId, CHECKPOINT_ID);
    });

    it('pauses Plan and Task for approval and resumes through the existing proposal/checkpoint references', async () => {
        const context = setup();
        const { task, plan } = await makeReadyPlan(context, [{ title: 'Propose change' }]);
        context.executor.results.push({
            ok: false, code: 'APPROVAL_REQUIRED', finalStatus: 'awaiting_approval',
            proposalId: PROPOSAL_ID, checkpointId: CHECKPOINT_ID
        });
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        const waiting = await context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(waiting.status, 'paused');
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).status, 'waiting_approval');
        assert.equal(waiting.currentStep.status, 'running');
        context.proposalRows.get(PROPOSAL_ID).status = 'applied';
        const resumed = await context.service.resumePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(resumed.status, 'completed');
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).proposalId, PROPOSAL_ID);
    });

    it('requires explicit approval before resuming a pending proposal checkpoint', async () => {
        const context = setup();
        const { plan } = await makeReadyPlan(context, [{ title: 'Approval step' }]);
        context.executor.results.push({ ok: false, code: 'APPROVAL_REQUIRED', finalStatus: 'awaiting_approval', proposalId: PROPOSAL_ID, checkpointId: CHECKPOINT_ID });
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await assert.rejects(() => context.service.resumePlanExecution({ planId: plan.planId, ownerId: 'alice' }), (e) => e.code === 'PLAN_APPROVAL_REQUIRED');
        context.executor.results.push({ ok: true, code: 'AGENT_COMPLETED', finalStatus: 'completed' });
        const resumed = await context.service.resumePlanExecution({ planId: plan.planId, ownerId: 'alice', approval: { status: 'approved' } });
        assert.equal(resumed.status, 'completed');
        assert.equal(context.executor.calls[1].checkpointId, CHECKPOINT_ID);
        assert.equal(context.executor.calls[1].proposalId, PROPOSAL_ID);
        assert.deepEqual(context.executor.calls[1].approval, { status: 'approved' });
    });

    it('reconciles a cancelled checkpoint through the paused Plan and Task lifecycle', async () => {
        const context = setup();
        context.checkpointRows.set(CHECKPOINT_ID, {
            checkpointId: CHECKPOINT_ID, ownerId: 'alice', workspaceId: 'ws_alice', sessionId: 'session-alice',
            status: 'cancelled', state: { finalStatus: 'cancelled', failureReason: 'aborted' }
        });
        const { task, plan } = await makeReadyPlan(context, [{ title: 'Checkpoint step' }]);
        const started = await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await context.taskExecutions.pauseTaskExecution({ taskId: task.taskId, ownerId: 'alice', executionId: started.executionId, checkpointId: CHECKPOINT_ID });
        const activePlan = await context.plans.getPlan(plan.planId, 'alice');
        const runningSteps = activePlan.steps.map((step, index) => index === 0 ? { ...step, status: 'running' } : step);
        await context.plans.store.updateExecutionState(plan.planId, 'alice', activePlan.version, 'executing', started.executionId, {
            status: 'paused', steps: runningSteps
        });
        const cancelled = await context.service.resumePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(cancelled.status, 'cancelled');
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).status, 'cancelled');
        assert.equal((await context.plans.getPlan(plan.planId, 'alice')).steps[0].status, 'failed');
    });

    it('aborts an active Agent call on cancellation without creating a worker', async () => {
        const context = setup();
        const { task, plan } = await makeReadyPlan(context, [{ title: 'Abortable step' }]);
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        let entered;
        const began = new Promise((resolve) => { entered = resolve; });
        context.executor.onExecute = ({ signal }) => new Promise((resolve, reject) => {
            entered();
            signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { code: 'ABORTED' })), { once: true });
        });
        const executing = context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await began;
        const cancelled = await context.service.cancelPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(cancelled.status, 'cancelled');
        assert.equal((await context.tasks.getTask(task.taskId, 'alice')).status, 'cancelled');
    });

    it('does not automatically retry failed Steps', async () => {
        const context = setup({ results: [{ ok: false, code: 'AGENT_TOOL_FAILED', failureReason: 'no retry' }] });
        const { plan } = await makeReadyPlan(context);
        await context.service.startPlanExecution({ planId: plan.planId, ownerId: 'alice' });
        await context.service.continuePlanExecution({ planId: plan.planId, ownerId: 'alice' });
        assert.equal(context.executor.calls.length, 1);
        assert.equal((await context.plans.getPlan(plan.planId, 'alice')).steps[0].status, 'failed');
    });
});

describe('PlanAgentExecutor', () => {
    it('passes a bounded structured Step context to the existing loop adapter', async () => {
        const calls = [];
        const loop = { async run(input) { calls.push(input); return { ok: true, code: 'AGENT_COMPLETED' }; } };
        const adapter = new PlanAgentExecutor({ loop });
        const input = {
            task: { ownerId: 'alice', goal: 'T'.repeat(10000) },
            plan: { goal: 'P'.repeat(10000) },
            step: { title: 'Current step', description: 'D'.repeat(5000) },
            workspace: { workspaceId: 'ws_alice', sessionId: 'session-a' },
            dependencies: [{ title: 'Prerequisite', description: 'Completed safely.' }],
            checkpointId: CHECKPOINT_ID,
            proposalId: PROPOSAL_ID,
            approval: { status: 'approved' }
        };
        const result = await adapter.executeStep(input);
        assert.equal(result.result.ok, true);
        assert.equal(calls[0].owner, 'alice');
        assert.equal(calls[0].workspaceId, 'ws_alice');
        assert.equal(calls[0].sessionId, 'session-a');
        assert.ok(calls[0].goal.length <= MAX_STEP_CONTEXT_SIZE);
        assert.ok(calls[0].goal.length <= 2000);
        assert.ok(calls[0].goal.includes('Current step'));
        assert.equal(calls[0].checkpointId, CHECKPOINT_ID);
        assert.equal(calls[0].proposalId, PROPOSAL_ID);
        assert.deepEqual(calls[0].approval, { status: 'approved' });
    });

    it('buildStepGoal includes completed dependency context within the bound', () => {
        const goal = buildStepGoal({
            task: { goal: 'Task objective' }, plan: { goal: 'Plan objective' },
            step: { title: 'Step title', description: 'Step details' },
            dependencies: [{ title: 'Dependency', description: 'Already completed' }]
        });
        assert.ok(goal.includes('Task objective'));
        assert.ok(goal.includes('Plan objective'));
        assert.ok(goal.includes('Step title'));
        assert.ok(goal.includes('Already completed'));
        assert.ok(goal.length <= MAX_STEP_CONTEXT_SIZE);
    });
});
