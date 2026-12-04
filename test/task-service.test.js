const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const {
    TaskService,
    MemoryTaskStore,
    DbTaskStore
} = require('../src/services/taskService');

const validInput = (overrides = {}) => ({
    ownerId: 'alice',
    conversationId: 'conversation-abc123',
    workspaceId: 'ws_alice',
    title: 'Review task layer',
    goal: 'Verify task persistence and ownership.',
    ...overrides
});

function memoryService() {
    const store = new MemoryTaskStore();
    const workspaces = new Map([
        ['ws_alice', { workspaceId: 'ws_alice', owner: 'alice', sessionId: 'session-a' }],
        ['ws_bob', { workspaceId: 'ws_bob', owner: 'bob', sessionId: 'session-b' }]
    ]);
    const workspaceService = {
        async getById(workspaceId, owner) {
            const workspace = workspaces.get(workspaceId);
            if (!workspace || workspace.owner !== owner) {
                throw Object.assign(new Error('workspace not found'), { status: 404 });
            }
            return workspace;
        }
    };
    return { service: new TaskService(store, workspaceService), store, workspaceService };
}

// Conversation metadata currently exists only in browser localStorage. These
// tests cover opaque ID validation, not conversation-to-space membership.
describe('TaskService with memory storage', () => {
    it('creates a task with generated identity and defaults', async () => {
        const { service } = memoryService();
        const task = await service.createTask(validInput());
        assert.match(task.taskId, /^task_[0-9a-f]{24}$/);
        assert.equal(task.ownerId, 'alice');
        assert.equal(task.conversationId, 'conversation-abc123');
        assert.equal(task.workspaceId, 'ws_alice');
        assert.equal(task.status, 'pending');
        assert.equal(task.priority, 'normal');
        assert.equal(task.checkpointId, null);
        assert.equal(task.proposalId, null);
        assert.equal(task.executionId, null);
        assert.equal(task.planId, null);
        assert.ok(Number.isFinite(Date.parse(task.createdAt)));
        assert.ok(Number.isFinite(Date.parse(task.updatedAt)));
    });

    it('validates title and goal as non-empty bounded strings', async () => {
        const { service } = memoryService();
        for (const title of ['', '  ', 'x'.repeat(201), null, 12]) {
            await assert.rejects(() => service.createTask(validInput({ title })), (e) => e.status === 400);
        }
        for (const goal of ['', '  ', 'x'.repeat(10001), null, 12]) {
            await assert.rejects(() => service.createTask(validInput({ goal })), (e) => e.status === 400);
        }
        assert.ok(await service.createTask(validInput({ title: 'x'.repeat(200), goal: 'g'.repeat(10000) })));
    });

    it('validates priority and rejects caller-selected initial status', async () => {
        const { service } = memoryService();
        for (const priority of ['urgent', '', null, 1]) {
            await assert.rejects(() => service.createTask(validInput({ priority })), (e) => e.status === 400);
        }
        await assert.rejects(() => service.createTask(validInput({ status: 'running' })), (e) => e.status === 400);
        assert.equal((await service.createTask(validInput({ priority: 'high' }))).priority, 'high');
    });

    it('accepts a valid opaque conversation ID without claiming Space membership', async () => {
        const { service } = memoryService();
        const task = await service.createTask(validInput({ conversationId: 'conversation-client-local-7' }));
        assert.equal(task.conversationId, 'conversation-client-local-7');
    });

    it('rejects missing, malformed, or overlong conversation IDs', async () => {
        const { service } = memoryService();
        for (const conversationId of ['', null, 'other-id', `conversation-${'x'.repeat(116)}`, '../conversation-x']) {
            await assert.rejects(() => service.createTask(validInput({ conversationId })), (e) => e.status === 400);
        }
    });

    it('verifies workspace existence and owner on create', async () => {
        const { service } = memoryService();
        await assert.rejects(() => service.createTask(validInput({ workspaceId: 'missing' })), (e) => e.status === 404);
        await assert.rejects(() => service.createTask(validInput({ ownerId: 'alice', workspaceId: 'ws_bob' })), (e) => e.status === 404);
        await assert.rejects(() => service.createTask(validInput({ workspaceId: '' })), (e) => e.status === 400);
    });

    it('gets tasks only for their owner', async () => {
        const { service } = memoryService();
        const task = await service.createTask(validInput());
        assert.equal((await service.getTask(task.taskId, 'alice')).taskId, task.taskId);
        await assert.rejects(() => service.getTask(task.taskId, 'bob'), (e) => e.status === 404);
        await assert.rejects(() => service.getTask('task_000000000000000000000000', 'alice'), (e) => e.status === 404);
    });

    it('lists only the authenticated owner tasks', async () => {
        const { service } = memoryService();
        await service.createTask(validInput());
        await service.createTask(validInput({ ownerId: 'bob', workspaceId: 'ws_bob', conversationId: 'conversation-bob' }));
        assert.equal((await service.listTasks('alice')).length, 1);
        assert.equal((await service.listTasks('bob')).length, 1);
    });

    it('filters tasks by conversation, workspace, and status', async () => {
        const { service } = memoryService();
        const first = await service.createTask(validInput());
        const second = await service.createTask(validInput({
            conversationId: 'conversation-second',
            workspaceId: 'ws_alice',
            title: 'Second'
        }));
        await service.updateTask(second.taskId, 'alice', { status: 'running' });

        assert.deepEqual((await service.listTasks('alice', { conversationId: first.conversationId })).map((t) => t.taskId), [first.taskId]);
        assert.deepEqual((await service.listTasks('alice', { workspaceId: 'ws_alice' })).map((t) => new Set([first.taskId, second.taskId]).has(t.taskId)).filter(Boolean), [true, true]);
        assert.deepEqual((await service.listTasks('alice', { status: 'running' })).map((t) => t.taskId), [second.taskId]);
        await assert.rejects(() => service.listTasks('alice', { workspaceId: 'ws_bob' }), (e) => e.status === 404);
        await assert.rejects(() => service.listTasks('alice', { conversationId: 'bad' }), (e) => e.status === 400);
    });

    it('enforces list filter and limit schemas', async () => {
        const { service } = memoryService();
        await assert.rejects(() => service.listTasks('alice', { status: 'unknown' }), (e) => e.status === 400);
        await assert.rejects(() => service.listTasks('alice', { limit: 0 }), (e) => e.status === 400);
        await assert.rejects(() => service.listTasks('alice', { limit: 201 }), (e) => e.status === 400);
    });

    it('updates only title, goal, and priority fields', async () => {
        const { service } = memoryService();
        const task = await service.createTask(validInput());
        const updated = await service.updateTask(task.taskId, 'alice', { title: 'Updated', goal: 'New goal', priority: 'high' });
        assert.equal(updated.title, 'Updated');
        assert.equal(updated.goal, 'New goal');
        assert.equal(updated.priority, 'high');
        for (const field of ['taskId', 'ownerId', 'conversationId', 'workspaceId', 'createdAt', 'updatedAt', 'spaceId', 'checkpointId', 'proposalId', 'executionId']) {
            await assert.rejects(() => service.updateTask(task.taskId, 'alice', { [field]: 'replacement' }), (e) => e.status === 400);
        }
    });

    it('updates execution references only through the server-side method', async () => {
        const { service } = memoryService();
        const task = await service.createTask(validInput());
        const updated = await service.updateTaskExecution(task.taskId, 'alice', {
            executionId: 'execution_000000000000000000000001'
        }, { expectedStatus: 'pending', status: 'running' });
        assert.equal(updated.status, 'running');
        assert.equal(updated.executionId, 'execution_000000000000000000000001');
        assert.equal(updated.checkpointId, null);
        assert.equal(updated.proposalId, null);
        await assert.rejects(() => service.updateTaskExecution(task.taskId, 'alice', {
            checkpointId: 'checkpoint_000000000000000000000001'
        }, { expectedStatus: 'pending' }), (e) => e.status === 409);
        await assert.rejects(() => service.updateTaskExecution(task.taskId, 'alice', {
            executionId: 'execution_invalid'
        }, { expectedStatus: 'running' }), (e) => e.status === 400);
    });

    it('validates mutable update fields', async () => {
        const { service } = memoryService();
        const task = await service.createTask(validInput());
        for (const patch of [{ title: '' }, { title: 'x'.repeat(201) }, { goal: ' ' }, { goal: 'x'.repeat(10001) }, { priority: 'urgent' }, null, []]) {
            await assert.rejects(() => service.updateTask(task.taskId, 'alice', patch), (e) => e.status === 400);
        }
    });

    it('allows every declared status transition', async () => {
        const { service } = memoryService();
        const transitions = [
            ['pending', 'running'], ['pending', 'cancelled'],
            ['running', 'waiting_approval'], ['running', 'paused'], ['running', 'completed'], ['running', 'failed'], ['running', 'cancelled'],
            ['waiting_approval', 'running'], ['waiting_approval', 'cancelled'],
            ['paused', 'running'], ['paused', 'cancelled']
        ];
        for (let index = 0; index < transitions.length; index += 1) {
            const [from, to] = transitions[index];
            const task = await service.createTask(validInput({ conversationId: `conversation-transition-${index}` }));
            if (from === 'running' || from === 'waiting_approval' || from === 'paused') {
                await service.updateTask(task.taskId, 'alice', { status: 'running' });
            }
            if (from === 'waiting_approval' || from === 'paused') {
                await service.updateTask(task.taskId, 'alice', { status: from });
            }
            assert.equal((await service.updateTask(task.taskId, 'alice', { status: to })).status, to, `${from} -> ${to}`);
        }
    });

    it('rejects invalid transitions and protects terminal status', async () => {
        const { service } = memoryService();
        const pending = await service.createTask(validInput());
        for (const status of ['waiting_approval', 'paused', 'completed', 'failed']) {
            await assert.rejects(() => service.updateTask(pending.taskId, 'alice', { status }), (e) => e.status === 400);
        }
        for (const terminal of ['completed', 'failed', 'cancelled']) {
            const task = await service.createTask(validInput({ conversationId: `conversation-${terminal}` }));
            if (terminal !== 'cancelled') await service.updateTask(task.taskId, 'alice', { status: 'running' });
            await service.updateTask(task.taskId, 'alice', { status: terminal });
            await assert.rejects(() => service.updateTask(task.taskId, 'alice', { status: 'running' }), (e) => e.status === 400);
        }
    });

    it('rejects stale concurrent status updates', async () => {
        const { service } = memoryService();
        const task = await service.createTask(validInput());
        const results = await Promise.allSettled([
            service.updateTask(task.taskId, 'alice', { status: 'running' }),
            service.updateTask(task.taskId, 'alice', { status: 'cancelled' })
        ]);
        assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
        assert.equal(results.filter((result) => result.status === 'rejected').length, 1);
        assert.ok(['running', 'cancelled'].includes((await service.getTask(task.taskId, 'alice')).status));
    });
});

function fakeSql() {
    const rows = new Map();
    const calls = [];
    const sql = async (parts, ...values) => {
        const query = parts.join(' ? ');
        calls.push({ query, values });
        if (query.includes('CREATE TABLE') || query.includes('INDEX IF NOT EXISTS') || query.includes('ALTER TABLE')) return [];
        if (query.includes('INSERT INTO agent_tasks')) {
            const [taskId, ownerId, conversationId, workspaceId, title, goal, status, priority] = values;
            if (rows.has(taskId)) return [];
            const now = new Date().toISOString();
            const row = { taskId, ownerId, conversationId, workspaceId, title, goal, status, priority, checkpointId: null, proposalId: null, executionId: null, planId: null, createdAt: now, updatedAt: now };
            rows.set(taskId, row);
            return [{ ...row }];
        }
        if (query.includes('UPDATE agent_tasks') && query.includes('SET plan_id =')) {
            const [planId, taskId, ownerId, expectedPlanId] = values;
            const row = rows.get(taskId);
            if (!row || row.ownerId !== ownerId || row.planId !== expectedPlanId || row.status !== 'pending' || row.executionId !== null) return [];
            row.planId = planId;
            row.updatedAt = new Date().toISOString();
            return [{ ...row }];
        }
        if (query.includes('UPDATE agent_tasks')) {
            const [title, goal, status, priority, hasCheckpoint, checkpointId, hasProposal, proposalId, hasExecution, executionId, taskId, ownerId, expectedStatus, expectedExecutionId, skipPlanCheck, expectedPlanId] = values;
            const row = rows.get(taskId);
            if (!row || row.ownerId !== ownerId || row.status !== expectedStatus || row.executionId !== expectedExecutionId) return [];
            if (!skipPlanCheck && row.planId !== expectedPlanId) return [];
            if (hasExecution && executionId !== null && [...rows.values()].some((other) => other.taskId !== taskId && other.executionId === executionId)) return [];
            if (title !== null) row.title = title;
            if (goal !== null) row.goal = goal;
            if (status !== null) row.status = status;
            if (priority !== null) row.priority = priority;
            if (hasCheckpoint) row.checkpointId = checkpointId;
            if (hasProposal) row.proposalId = proposalId;
            if (hasExecution) row.executionId = executionId;
            row.updatedAt = new Date().toISOString();
            return [{ ...row }];
        }
        if (query.includes('FROM agent_tasks') && query.includes('WHERE task_id')) {
            const [taskId, ownerId] = values;
            const row = rows.get(taskId);
            return row && row.ownerId === ownerId ? [{ ...row }] : [];
        }
        if (query.includes('FROM agent_tasks') && query.includes('WHERE owner_id')) {
            const [ownerId, conversationIdIsNull, conversationId, workspaceIdIsNull, workspaceId, statusIsNull, status, limit] = values;
            return [...rows.values()]
                .filter((row) => row.ownerId === ownerId)
                .filter((row) => conversationIdIsNull === null || row.conversationId === conversationId)
                .filter((row) => workspaceIdIsNull === null || row.workspaceId === workspaceId)
                .filter((row) => statusIsNull === null || row.status === status)
                .slice(0, limit)
                .map((row) => ({ ...row }));
        }
        throw new Error(`Unexpected SQL: ${query}`);
    };
    return { sql, rows, calls };
}

describe('DbTaskStore', () => {
    it('persists, owner-scopes reads and updates, and parameterizes SQL', async () => {
        const { sql, calls } = fakeSql();
        const store = new DbTaskStore(() => sql);
        const record = {
            taskId: 'task_000000000000000000000001', ownerId: 'alice',
            conversationId: 'conversation-db', workspaceId: 'ws_alice',
            title: 'DB task', goal: 'Persist it', status: 'pending', priority: 'normal'
        };
        assert.equal((await store.create(record)).taskId, record.taskId);
        assert.equal(await store.getById(record.taskId, 'bob'), null);
        assert.equal((await store.getById(record.taskId, 'alice')).ownerId, 'alice');
        const updated = await store.update(record.taskId, 'alice', 'pending', { title: 'Changed' });
        assert.equal(updated.title, 'Changed');
        const executionId = 'execution_000000000000000000000001';
        const refs = await store.update(record.taskId, 'alice', 'pending', {
            checkpointId: 'checkpoint_000000000000000000000001',
            proposalId: 'prop_00000000000000000000000000000001',
            executionId
        }, null);
        assert.equal(refs.checkpointId, 'checkpoint_000000000000000000000001');
        assert.equal(refs.proposalId, 'prop_00000000000000000000000000000001');
        assert.equal((await store.getById(record.taskId, 'alice')).executionId, executionId);
        assert.equal(await store.update(record.taskId, 'alice', 'stale', { status: 'cancelled' }), null);
        assert.equal((await store.listByOwner('bob')).length, 0);
        assert.equal((await store.listByOwner('alice')).length, 1);
        assert.ok(calls.some((call) => call.query.includes('CREATE TABLE IF NOT EXISTS agent_tasks')));
        assert.ok(calls.some((call) => call.query.includes('ADD COLUMN IF NOT EXISTS checkpoint_id')));
        assert.ok(calls.some((call) => call.query.includes('ADD COLUMN IF NOT EXISTS proposal_id')));
        assert.ok(calls.some((call) => call.query.includes('ADD COLUMN IF NOT EXISTS execution_id')));
        assert.ok(calls.some((call) => call.query.includes('ADD COLUMN IF NOT EXISTS plan_id')));
        assert.ok(calls.some((call) => call.query.includes('CREATE INDEX IF NOT EXISTS idx_agent_tasks_owner')));
        assert.ok(calls.some((call) => call.query.includes('CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_tasks_execution_id')));
        assert.ok(calls.filter((call) => call.query.includes('WHERE task_id')).every((call) => call.values.includes(record.taskId)));
        assert.ok(calls.every((call) => !call.query.includes(record.taskId)));
    });

    it('attaches a Plan with owner and expected current-pointer conditions', async () => {
        const { sql, calls } = fakeSql();
        const store = new DbTaskStore(() => sql);
        const record = {
            taskId: 'task_000000000000000000000002', ownerId: 'alice', conversationId: 'conversation-db-plan',
            workspaceId: 'ws_alice', title: 'Plan pointer', goal: 'Bind a plan', status: 'pending', priority: 'normal'
        };
        await store.create(record);
        const planId = 'plan_000000000000000000000002';
        const attached = await store.attachPlan(record.taskId, 'alice', null, planId);
        assert.equal(attached.planId, planId);
        assert.equal(await store.attachPlan(record.taskId, 'bob', null, 'plan_000000000000000000000003'), null);
        assert.equal(await store.attachPlan(record.taskId, 'alice', null, 'plan_000000000000000000000004'), null);
        const update = calls.find((call) => call.query.includes('SET plan_id ='));
        assert.ok(update.query.includes('owner_id ='));
        assert.ok(update.query.includes('plan_id IS NOT DISTINCT FROM'));
        assert.ok(update.query.includes("status = 'pending'"));
        assert.ok(update.query.includes('execution_id IS NULL'));
        assert.ok(update.values.includes('alice'));
        assert.ok(update.values.includes(null));
        const started = await store.update(record.taskId, 'alice', 'pending', {
            status: 'running', executionId: 'execution_000000000000000000000002'
        }, null, planId);
        assert.equal(started.planId, planId);
        assert.equal(await store.attachPlan(record.taskId, 'alice', planId, 'plan_000000000000000000000003'), null);
    });

    it('compares expected Plan ID when conditionally starting a Task execution', async () => {
        const { sql, calls } = fakeSql();
        const store = new DbTaskStore(() => sql);
        const record = {
            taskId: 'task_000000000000000000000003', ownerId: 'alice', conversationId: 'conversation-plan-cas',
            workspaceId: 'ws_alice', title: 'Plan CAS', goal: 'Compare the current plan pointer', status: 'pending', priority: 'normal'
        };
        await store.create(record);
        const planId = 'plan_000000000000000000000003';
        assert.equal(await store.update(record.taskId, 'alice', 'pending', {
            status: 'running', executionId: 'execution_000000000000000000000003'
        }, null, planId), null);
        await store.attachPlan(record.taskId, 'alice', null, planId);
        const started = await store.update(record.taskId, 'alice', 'pending', {
            status: 'running', executionId: 'execution_000000000000000000000003'
        }, null, planId);
        assert.equal(started.status, 'running');
        assert.equal(started.planId, planId);
        const update = calls.filter((call) => call.query.includes('UPDATE agent_tasks') && !call.query.includes('SET plan_id =')).at(-1);
        assert.ok(update.query.includes('owner_id ='));
        assert.ok(update.query.includes('status ='));
        assert.ok(update.query.includes('plan_id IS NOT DISTINCT FROM'));
        assert.ok(update.values.includes(planId));
    });
});

