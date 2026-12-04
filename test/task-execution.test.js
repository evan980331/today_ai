const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { TaskService, MemoryTaskStore, DbTaskStore } = require('../src/services/taskService');
const { TaskExecutionService } = require('../src/services/taskExecutionService');
const { PlanService, MemoryPlanStore } = require('../src/services/planService');
const { PlanExecutionService } = require('../src/services/planExecutionService');

const CHECKPOINT_A = 'checkpoint_000000000000000000000001';
const CHECKPOINT_B = 'checkpoint_000000000000000000000002';
const PROPOSAL_A = 'prop_00000000000000000000000000000001';
const PROPOSAL_B = 'prop_00000000000000000000000000000002';
let sequence = 0;

function setup() {
    const workspaceRows = new Map([
        ['ws_alice', { workspaceId: 'ws_alice', owner: 'alice' }],
        ['ws_bob', { workspaceId: 'ws_bob', owner: 'bob' }]
    ]);
    const workspaceService = {
        async getById(workspaceId, ownerId) {
            const row = workspaceRows.get(workspaceId);
            if (!row || row.owner !== ownerId) throw Object.assign(new Error('workspace not found'), { status: 404 });
            return row;
        }
    };
    const checkpointRows = new Map([
        [CHECKPOINT_A, { checkpointId: CHECKPOINT_A, ownerId: 'alice', workspaceId: 'ws_alice' }],
        [CHECKPOINT_B, { checkpointId: CHECKPOINT_B, ownerId: 'bob', workspaceId: 'ws_bob' }]
    ]);
    const checkpointService = {
        async getById(checkpointId, ownerId) {
            const row = checkpointRows.get(checkpointId);
            if (!row || row.ownerId !== ownerId) throw Object.assign(new Error('checkpoint not found'), { status: 404 });
            return row;
        }
    };
    const proposalRows = new Map([
        [PROPOSAL_A, { proposalId: PROPOSAL_A, owner: 'alice', workspaceId: 'ws_alice', status: 'pending' }],
        [PROPOSAL_B, { proposalId: PROPOSAL_B, owner: 'bob', workspaceId: 'ws_bob', status: 'pending' }]
    ]);
    const proposalService = {
        async get({ proposalId, owner }) {
            const row = proposalRows.get(proposalId);
            if (!row || row.owner !== owner) throw Object.assign(new Error('proposal not found'), { status: 404 });
            return row;
        }
    };
    const taskService = new TaskService(new MemoryTaskStore(), workspaceService);
    const executionService = new TaskExecutionService({
        tasks: taskService,
        workspaceService,
        checkpoints: checkpointService,
        proposals: proposalService
    });
    return { taskService, executionService, workspaceService };
}

async function makeTask(taskService, overrides = {}) {
    sequence += 1;
    return taskService.createTask({
        ownerId: 'alice',
        conversationId: `conversation-execution-${sequence}`,
        workspaceId: 'ws_alice',
        title: 'Execution binding task',
        goal: 'Bind references to an existing execution.',
        ...overrides
    });
}

const bind = (task, executionId, extra = {}) => ({ taskId: task.taskId, ownerId: 'alice', executionId, ...extra });

describe('TaskExecutionService', () => {
    it('starts a pending task and generates the required executionId', async () => {
        const { taskService, executionService } = setup();
        const task = await makeTask(taskService);
        const started = await executionService.startTaskExecution({ taskId: task.taskId, ownerId: 'alice' });
        assert.equal(started.status, 'running');
        assert.match(started.executionId, /^execution_[0-9a-f]{24}$/);
        assert.equal(started.checkpointId, null);
        assert.equal(started.proposalId, null);
    });

    it('generates distinct execution IDs across tasks', async () => {
        const { taskService, executionService } = setup();
        const first = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
        const second = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
        assert.notEqual(first.executionId, second.executionId);
    });

    it('does not start an already-running task twice', async () => {
        const { taskService, executionService } = setup();
        const task = await makeTask(taskService);
        await executionService.startTaskExecution({ taskId: task.taskId, ownerId: 'alice' });
        await assert.rejects(() => executionService.startTaskExecution({ taskId: task.taskId, ownerId: 'alice' }), (e) => e.status === 409);
    });

    it('allows only one of two concurrent starts to win', async () => {
        const { taskService, executionService } = setup();
        const task = await makeTask(taskService);
        const outcomes = await Promise.allSettled([
            executionService.startTaskExecution({ taskId: task.taskId, ownerId: 'alice' }),
            executionService.startTaskExecution({ taskId: task.taskId, ownerId: 'alice' })
        ]);
        assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
        assert.equal(outcomes.filter((result) => result.status === 'rejected').length, 1);
    });

    it('prevents cross-owner reads and starts', async () => {
        const { taskService, executionService } = setup();
        const task = await makeTask(taskService);
        await assert.rejects(() => executionService.startTaskExecution({ taskId: task.taskId, ownerId: 'bob' }), (e) => e.status === 404);
        assert.equal((await taskService.getTask(task.taskId, 'alice')).status, 'pending');
    });

    it('revalidates task workspace owner before starting', async () => {
        const { taskService } = setup();
        const task = await makeTask(taskService);
        const brokenWorkspaceService = { async getById() { throw Object.assign(new Error('workspace unavailable'), { status: 404 }); } };
        const service = new TaskExecutionService({ tasks: taskService, workspaceService: brokenWorkspaceService });
        await assert.rejects(() => service.startTaskExecution({ taskId: task.taskId, ownerId: 'alice' }), (e) => e.status === 404);
    });

    it('attaches an owner- and workspace-verified checkpoint reference', async () => {
        const { taskService, executionService } = setup();
        const started = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
        const attached = await executionService.attachCheckpoint(bind(started, started.executionId, { checkpointId: CHECKPOINT_A }));
        assert.equal(attached.checkpointId, CHECKPOINT_A);
        assert.equal(attached.status, 'running');
    });

    it('rejects a foreign or mismatched checkpoint reference', async () => {
        const { taskService, executionService } = setup();
        const started = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
        await assert.rejects(() => executionService.attachCheckpoint(bind(started, started.executionId, { checkpointId: CHECKPOINT_B })), (e) => e.status === 404);
        const mismatched = new TaskExecutionService({
            tasks: taskService,
            workspaceService: setup().workspaceService,
            checkpoints: { async getById() { return { workspaceId: 'ws_bob' }; } },
            proposals: { async get() {} }
        });
        await assert.rejects(() => mismatched.attachCheckpoint(bind(started, started.executionId, { checkpointId: CHECKPOINT_A })), (e) => e.code === 'TASK_EXECUTION_INVALID');
    });

    it('attaches a proposal and transitions running to waiting_approval', async () => {
        const { taskService, executionService } = setup();
        const started = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
        const waiting = await executionService.attachProposal(bind(started, started.executionId, { proposalId: PROPOSAL_A }));
        assert.equal(waiting.proposalId, PROPOSAL_A);
        assert.equal(waiting.status, 'waiting_approval');
    });

    it('rejects foreign proposals and proposals for another workspace', async () => {
        const { taskService, executionService } = setup();
        const started = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
        await assert.rejects(() => executionService.attachProposal(bind(started, started.executionId, { proposalId: PROPOSAL_B })), (e) => e.status === 404);
        const wrongWorkspace = new TaskExecutionService({
            tasks: taskService,
            workspaceService: setup().workspaceService,
            checkpoints: { async getById() {} },
            proposals: { async get() { return { status: 'pending', workspaceId: 'ws_bob' }; } }
        });
        await assert.rejects(() => wrongWorkspace.attachProposal(bind(started, started.executionId, { proposalId: PROPOSAL_A })), (e) => e.code === 'TASK_EXECUTION_INVALID');
    });

    it('resumes approval after the existing proposal flow succeeds', async () => {
        const { taskService, executionService } = setup();
        const started = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
        const waiting = await executionService.attachProposal(bind(started, started.executionId, { proposalId: PROPOSAL_A }));
        const resumed = await executionService.resumeTaskExecution(bind(waiting, started.executionId));
        assert.equal(resumed.status, 'running');
        assert.equal(resumed.executionId, started.executionId);
        assert.equal(resumed.proposalId, PROPOSAL_A);
    });

    it('completes and retains all execution references', async () => {
        const { taskService, executionService } = setup();
        const started = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
        const checkpoint = await executionService.attachCheckpoint(bind(started, started.executionId, { checkpointId: CHECKPOINT_A }));
        const waiting = await executionService.attachProposal(bind(checkpoint, started.executionId, { proposalId: PROPOSAL_A }));
        const running = await executionService.resumeTaskExecution(bind(waiting, started.executionId));
        const done = await executionService.completeTaskExecution(bind(running, started.executionId));
        assert.equal(done.status, 'completed');
        assert.equal(done.executionId, started.executionId);
        assert.equal(done.checkpointId, CHECKPOINT_A);
        assert.equal(done.proposalId, PROPOSAL_A);
    });

    it('marks a running execution failed', async () => {
        const { taskService, executionService } = setup();
        const started = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
        assert.equal((await executionService.failTaskExecution(bind(started, started.executionId))).status, 'failed');
    });

    it('cancels running, waiting-approval, and paused executions', async () => {
        for (const stage of ['running', 'waiting_approval', 'paused']) {
            const { taskService, executionService } = setup();
            const started = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
            let current = started;
            if (stage === 'waiting_approval') current = await executionService.attachProposal(bind(started, started.executionId, { proposalId: PROPOSAL_A }));
            if (stage === 'paused') current = await executionService.pauseTaskExecution(bind(started, started.executionId));
            assert.equal((await executionService.cancelTaskExecution(bind(current, started.executionId))).status, 'cancelled');
        }
    });

    it('pauses while attaching a checkpoint and resumes with the same executionId', async () => {
        const { taskService, executionService } = setup();
        const started = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
        const paused = await executionService.pauseTaskExecution(bind(started, started.executionId, { checkpointId: CHECKPOINT_A }));
        assert.equal(paused.status, 'paused');
        assert.equal(paused.checkpointId, CHECKPOINT_A);
        const resumed = await executionService.startTaskExecution({ taskId: paused.taskId, ownerId: 'alice' });
        assert.equal(resumed.status, 'running');
        assert.equal(resumed.executionId, started.executionId);
    });

    it('rejects wrong or stale execution IDs', async () => {
        const { taskService, executionService } = setup();
        const started = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
        await assert.rejects(() => executionService.completeTaskExecution(bind(started, 'execution_000000000000000000000000')), (e) => e.status === 409);
        await assert.rejects(() => executionService.pauseTaskExecution(bind(started, 'malformed')), (e) => e.status === 400);
        assert.equal((await taskService.getTask(started.taskId, 'alice')).status, 'running');
    });

    it('does not reopen terminal tasks or allow a second execution', async () => {
        for (const finish of ['completeTaskExecution', 'failTaskExecution', 'cancelTaskExecution']) {
            const { taskService, executionService } = setup();
            const started = await executionService.startTaskExecution({ taskId: (await makeTask(taskService)).taskId, ownerId: 'alice' });
            await executionService[finish](bind(started, started.executionId));
            await assert.rejects(() => executionService.startTaskExecution({ taskId: started.taskId, ownerId: 'alice' }), (e) => e.status === 409);
            await assert.rejects(() => executionService.resumeTaskExecution(bind(started, started.executionId)), (e) => e.status === 409);
        }
    });

    it('keeps the process-local Memory store owner-isolated', async () => {
        const { taskService, executionService } = setup();
        const task = await makeTask(taskService);
        const started = await executionService.startTaskExecution({ taskId: task.taskId, ownerId: 'alice' });
        assert.equal(started.ownerId, 'alice');
        await assert.rejects(() => taskService.getTask(task.taskId, 'bob'), (e) => e.status === 404);
        assert.equal((await taskService.listTasks('bob')).length, 0);
    });

    it('rejects execution reference writes outside the server-side reference API', async () => {
        const { taskService } = setup();
        const task = await makeTask(taskService);
        await assert.rejects(() => taskService.updateTask(task.taskId, 'alice', { executionId: 'execution_000000000000000000000001' }), (e) => e.status === 400);
        await assert.rejects(() => taskService.updateTaskExecution(task.taskId, 'alice', { executionId: 'wrong' }, { expectedStatus: 'pending' }), (e) => e.status === 400);
        await assert.rejects(() => taskService.updateTaskExecution(task.taskId, 'bob', { executionId: 'execution_000000000000000000000001' }, { expectedStatus: 'pending' }), (e) => e.status === 404);
            const second = await makeTask(taskService);
            const executionId = 'execution_000000000000000000000001';
            await taskService.updateTaskExecution(task.taskId, 'alice', { executionId }, { expectedStatus: 'pending', status: 'running' });
            await assert.rejects(() => taskService.updateTaskExecution(second.taskId, 'alice', { executionId }, { expectedStatus: 'pending', status: 'running' }), (e) => e.status === 409);
            await assert.rejects(() => taskService.updateTaskExecution(second.taskId, 'alice', { executionId: 'execution_invalid' }, { expectedStatus: 'pending' }), (e) => e.status === 400);
            await taskService.updateTaskExecution(task.taskId, 'alice', {}, { expectedStatus: 'running', status: 'completed' });
            await assert.rejects(() => taskService.updateTaskExecution(task.taskId, 'alice', { checkpointId: CHECKPOINT_A }, { expectedStatus: 'completed' }), (e) => e.status === 409);
    });

    it('uses owner, status, and execution reference in DB conditional updates', async () => {
        const calls = [];
        const sql = async (parts, ...values) => {
            const query = parts.join(' ? ');
            calls.push({ query, values });
            if (query.includes('TABLE IF NOT EXISTS') || query.includes('INDEX IF NOT EXISTS') || query.includes('ALTER TABLE')) return [];
            if (query.includes('UPDATE agent_tasks')) return [];
            throw new Error(`Unexpected SQL: ${query}`);
        };
        const store = new DbTaskStore(() => sql);
        assert.equal(await store.update('task_000000000000000000000001', 'bob', 'pending', { executionId: 'execution_000000000000000000000001' }, null), null);
        const update = calls.find((call) => call.query.includes('UPDATE agent_tasks'));
        assert.ok(update.query.includes('owner_id ='));
        assert.ok(update.query.includes('status ='));
        assert.ok(update.query.includes('execution_id IS NOT DISTINCT FROM'));
        assert.ok(update.values.includes('bob'));
        assert.ok(update.values.includes('pending'));
    });

    it('P4-4 Plan execution uses this TaskExecutionService for Task lifecycle', async () => {
        const { taskService, executionService, workspaceService } = setup();
        const plans = new PlanService({ store: new MemoryPlanStore(), tasks: taskService });
        const task = await makeTask(taskService);
        const draft = await plans.createPlan({ taskId: task.taskId, ownerId: 'alice', steps: [{ title: 'One Step' }] });
        const ready = await plans.setPlanReady(draft.planId, 'alice');
        const planExecution = new PlanExecutionService({
            plans,
            tasks: taskService,
            taskExecutions: executionService,
            workspaceService,
            checkpoints: { async getById() { throw new Error('no checkpoint expected'); } },
            proposals: { async get() { throw new Error('no proposal expected'); } },
            executor: { async executeStep() { return { result: { ok: true, code: 'AGENT_COMPLETED' } }; } }
        });
        const started = await planExecution.startPlanExecution({ planId: ready.planId, ownerId: 'alice' });
        assert.equal((await taskService.getTask(task.taskId, 'alice')).executionId, started.executionId);
        const done = await planExecution.continuePlanExecution({ planId: ready.planId, ownerId: 'alice' });
        assert.equal(done.status, 'completed');
        assert.equal((await taskService.getTask(task.taskId, 'alice')).status, 'completed');
    });
});
