const { describe, it } = require('node:test');
const assert = require('node:assert/strict');

const { TaskService, MemoryTaskStore } = require('../src/services/taskService');
const {
    PlanService,
    MemoryPlanStore,
    DbPlanStore,
    MAX_PLAN_STEPS,
    validateSteps
} = require('../src/services/planService');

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
    const tasks = new TaskService(new MemoryTaskStore(), workspaceService);
    const store = new MemoryPlanStore();
    const plans = new PlanService({ store, tasks });
    return { tasks, store, plans };
}

async function makeTask(tasks, ownerId = 'alice', workspaceId = ownerId === 'alice' ? 'ws_alice' : 'ws_bob') {
    sequence += 1;
    return tasks.createTask({
        ownerId,
        conversationId: `conversation-plan-${sequence}`,
        workspaceId,
        title: 'Planning task',
        goal: 'Make the requested change safely.'
    });
}

const linearSteps = () => [
    { title: 'Inspect current behavior', description: 'Read the owning implementation.' },
    { title: 'Implement the change', description: 'Apply a small, testable change.', dependencies: [1] },
    { title: 'Verify the result', description: 'Run focused regression checks.', dependencies: [1, 2] }
];

async function createPlan(plans, task, overrides = {}) {
    return plans.createPlan({ taskId: task.taskId, ownerId: task.ownerId, steps: linearSteps(), ...overrides });
}

async function seedPlan(store, overrides = {}) {
    const planId = overrides.planId || `plan_${String(++sequence).padStart(24, '0')}`;
    return store.create({
        planId,
        taskId: overrides.taskId || 'task_000000000000000000000001',
        ownerId: overrides.ownerId || 'alice',
        version: overrides.version === undefined ? 1 : overrides.version,
        status: overrides.status || 'draft',
        goal: overrides.goal || 'A valid goal',
        steps: overrides.steps || [{
            stepId: 'step_000000000000000000000001', order: 1, title: 'One', description: '', status: 'ready', dependencies: []
        }]
    });
}

describe('PlanService with MemoryPlanStore', () => {
    it('creates a draft Plan bound to an owned Task with IDs and initial version/status', async () => {
        const { tasks, plans } = setup();
        const task = await makeTask(tasks);
        const plan = await createPlan(plans, task);
        assert.match(plan.planId, /^plan_[0-9a-f]{24}$/);
        assert.equal(plan.taskId, task.taskId);
        assert.equal(plan.ownerId, 'alice');
        assert.equal(plan.version, 1);
        assert.equal(plan.status, 'draft');
        assert.equal(plan.executionId, null);
        assert.equal(plan.goal, task.goal);
        assert.equal((await tasks.getTask(task.taskId, 'alice')).planId, plan.planId);
    });

    it('generates unique server-owned Step IDs and normalizes order/status', async () => {
        const { tasks, plans } = setup();
        const plan = await createPlan(plans, await makeTask(tasks));
        assert.equal(new Set(plan.steps.map((step) => step.stepId)).size, plan.steps.length);
        assert.ok(plan.steps.every((step) => /^step_[0-9a-f]{24}$/.test(step.stepId)));
        assert.deepEqual(plan.steps.map((step) => step.order), [1, 2, 3]);
        assert.deepEqual(plan.steps.map((step) => step.status), ['ready', 'pending', 'pending']);
        assert.deepEqual(plan.steps[1].dependencies, [plan.steps[0].stepId]);
        assert.deepEqual(plan.steps[2].dependencies, [plan.steps[0].stepId, plan.steps[1].stepId]);
    });

    it('uses Task.goal when goal is omitted and accepts an explicit validated goal', async () => {
        const { tasks, plans } = setup();
        const task = await makeTask(tasks);
        assert.equal((await createPlan(plans, task)).goal, task.goal);
        const second = await makeTask(tasks);
        assert.equal((await createPlan(plans, second, { goal: '  A separate planning goal  ' })).goal, 'A separate planning goal');
    });

    it('rejects cross-owner Task access and nonexistent Tasks', async () => {
        const { tasks, plans } = setup();
        const aliceTask = await makeTask(tasks, 'alice');
        await assert.rejects(() => plans.createPlan({ taskId: aliceTask.taskId, ownerId: 'bob', steps: linearSteps() }), (e) => e.status === 404);
        await assert.rejects(() => plans.createPlan({ taskId: 'task_000000000000000000000099', ownerId: 'alice', steps: linearSteps() }), (e) => e.status === 404);
    });

    it('owner-scopes getPlan and listPlans', async () => {
        const { tasks, plans } = setup();
        const aliceTask = await makeTask(tasks, 'alice');
        const bobTask = await makeTask(tasks, 'bob');
        const alicePlan = await createPlan(plans, aliceTask);
        const bobPlan = await createPlan(plans, bobTask);
        assert.equal((await plans.getPlan(alicePlan.planId, 'alice')).planId, alicePlan.planId);
        await assert.rejects(() => plans.getPlan(alicePlan.planId, 'bob'), (e) => e.status === 404);
        assert.deepEqual((await plans.listPlans('alice')).map((plan) => plan.planId), [alicePlan.planId]);
        assert.deepEqual((await plans.listPlans('bob')).map((plan) => plan.planId), [bobPlan.planId]);
        assert.deepEqual(await plans.listPlans('alice', { taskId: bobTask.taskId }), []);
    });

    it('filters by task and Plan status without crossing owners', async () => {
        const { tasks, plans } = setup();
        const firstTask = await makeTask(tasks);
        const secondTask = await makeTask(tasks);
        const first = await createPlan(plans, firstTask);
        const second = await createPlan(plans, secondTask);
        await plans.setPlanReady(first.planId, 'alice');
        assert.deepEqual((await plans.listPlans('alice', { taskId: firstTask.taskId })).map((plan) => plan.planId), [first.planId]);
        assert.deepEqual((await plans.listPlans('alice', { status: 'ready' })).map((plan) => plan.planId), [first.planId]);
        assert.deepEqual((await plans.listPlans('alice', { status: 'draft' })).map((plan) => plan.planId), [second.planId]);
        await assert.rejects(() => plans.listPlans('alice', { ownerId: 'bob' }), (e) => e.status === 400);
    });

    it('loads a Plan by its owner-scoped ID', async () => {
        const { tasks, plans } = setup();
        const plan = await createPlan(plans, await makeTask(tasks));
        assert.deepEqual(await plans.getPlan(plan.planId, 'alice'), plan);
        await assert.rejects(() => plans.getPlan('plan_invalid', 'alice'), (e) => e.status === 400);
        await assert.rejects(() => plans.getPlan(plan.planId, 'bob'), (e) => e.code === 'PLAN_NOT_FOUND');
    });

    it('rejects missing and out-of-range dependencies', async () => {
        const { tasks, plans } = setup();
        const task = await makeTask(tasks);
        await assert.rejects(() => createPlan(plans, task, { steps: [{ title: 'Dangling', dependencies: [2] }] }),
            (e) => e.code === 'PLAN_INVALID_DEPENDENCY' && e.errors[0].reason === 'missing');
    });

    it('detects duplicate dependency references', async () => {
        const { tasks, plans } = setup();
        const plan = await createPlan(plans, await makeTask(tasks), {
            steps: [{ title: 'First' }, { title: 'Second', dependencies: [1, 1] }]
        });
        const validation = await plans.validatePlan(plan.planId, 'alice');
        assert.equal(validation.valid, false);
        assert.ok(validation.errors.some((error) => error.code === 'PLAN_INVALID_DEPENDENCY' && error.reason === 'duplicate'));
    });

    it('detects self-dependencies', async () => {
        const { tasks, plans } = setup();
        const plan = await createPlan(plans, await makeTask(tasks), { steps: [{ title: 'Self', dependencies: [1] }] });
        const validation = await plans.validatePlan(plan.planId, 'alice');
        assert.ok(validation.errors.some((error) => error.code === 'PLAN_INVALID_DEPENDENCY' && error.reason === 'self'));
    });

    it('detects circular dependencies and refuses ready transition with structured errors', async () => {
        const { tasks, plans } = setup();
        const plan = await createPlan(plans, await makeTask(tasks), {
            steps: [{ title: 'A', dependencies: [2] }, { title: 'B', dependencies: [1] }]
        });
        const validation = await plans.validatePlan(plan.planId, 'alice');
        assert.equal(validation.valid, false);
        assert.ok(validation.errors.some((error) => error.code === 'PLAN_CYCLE'));
        await assert.rejects(() => plans.setPlanReady(plan.planId, 'alice'), (e) => e.code === 'PLAN_INVALID' && e.errors.some((error) => error.code === 'PLAN_CYCLE'));
        assert.equal((await plans.getPlan(plan.planId, 'alice')).status, 'draft');
    });

    it('detects duplicate Step IDs and invalid ordering in stored canonical plans', async () => {
        const { store, plans } = setup();
        const id = 'step_000000000000000000000001';
        const plan = await seedPlan(store, { steps: [
            { stepId: id, order: 1, title: 'A', description: '', status: 'ready', dependencies: [] },
            { stepId: id, order: 1, title: 'B', description: '', status: 'ready', dependencies: [] }
        ] });
        const validation = await plans.validatePlan(plan.planId, 'alice');
        assert.ok(validation.errors.some((error) => error.code === 'PLAN_DUPLICATE_STEP'));
        assert.ok(validation.errors.some((error) => error.code === 'PLAN_INVALID_ORDER'));
    });

    it('detects missing canonical dependency IDs', async () => {
        const { store, plans } = setup();
        const plan = await seedPlan(store, { steps: [{
            stepId: 'step_000000000000000000000001', order: 1, title: 'A', description: '', status: 'pending',
            dependencies: ['step_000000000000000000000099']
        }] });
        const validation = await plans.validatePlan(plan.planId, 'alice');
        assert.ok(validation.errors.some((error) => error.code === 'PLAN_INVALID_DEPENDENCY' && error.reason === 'missing'));
    });

    it('enforces the step-count and dependency-count limits', async () => {
        const { tasks, plans } = setup();
        const task = await makeTask(tasks);
        await assert.rejects(() => createPlan(plans, task, { steps: Array.from({ length: MAX_PLAN_STEPS + 1 }, (_, index) => ({ title: `Step ${index}` })) }),
            (e) => e.code === 'PLAN_INVALID' && e.errors[0].code === 'PLAN_STEP_LIMIT');
        await assert.rejects(() => createPlan(plans, task, { steps: [{ title: 'Many refs', dependencies: Array(21).fill(1) }] }),
            (e) => e.code === 'PLAN_INVALID_DEPENDENCY');
    });

    it('validates Plan goal and Step title/description lengths', async () => {
        const { tasks, plans } = setup();
        const task = await makeTask(tasks);
        await assert.rejects(() => createPlan(plans, task, { goal: 'g'.repeat(10001) }), (e) => e.status === 400);
        await assert.rejects(() => createPlan(plans, task, { goal: '' }), (e) => e.status === 400);
        await assert.rejects(() => createPlan(plans, task, { steps: [{ title: 't'.repeat(201) }] }), (e) => e.status === 400);
        await assert.rejects(() => createPlan(plans, task, { steps: [{ title: 'Valid', description: 'd'.repeat(5001) }] }), (e) => e.status === 400);
    });

    it('rejects unknown, unsafe, and client execution-state fields', async () => {
        const { tasks, plans } = setup();
        const task = await makeTask(tasks);
        await assert.rejects(() => plans.createPlan({ taskId: task.taskId, ownerId: 'alice', steps: linearSteps(), status: 'ready' }), (e) => e.status === 400);
        await assert.rejects(() => createPlan(plans, task, { steps: [{ title: 'Spoof', stepId: 'step_000000000000000000000001' }] }), (e) => e.status === 400);
        await assert.rejects(() => createPlan(plans, task, { steps: [{ title: 'Spoof', status: 'running' }] }), (e) => e.status === 400);
        const unsafe = JSON.parse('{"taskId":"' + task.taskId + '","ownerId":"alice","steps":[{"title":"x","__proto__":{"polluted":true}}]}');
        await assert.rejects(() => plans.createPlan(unsafe), (e) => e.status === 400);
    });

    it('updates draft goal/steps and increments version', async () => {
        const { tasks, plans } = setup();
        const plan = await createPlan(plans, await makeTask(tasks));
        const updated = await plans.updatePlan(plan.planId, 'alice', {
            expectedVersion: 1,
            goal: 'Updated plan goal',
            steps: [{ title: 'Only step' }]
        });
        assert.equal(updated.goal, 'Updated plan goal');
        assert.equal(updated.version, 2);
        assert.equal(updated.steps[0].order, 1);
        assert.equal(updated.steps[0].status, 'ready');
    });

    it('requires expectedVersion and rejects immutable/unknown update fields', async () => {
        const { tasks, plans } = setup();
        const plan = await createPlan(plans, await makeTask(tasks));
        await assert.rejects(() => plans.updatePlan(plan.planId, 'alice', { goal: 'No version' }), (e) => e.code === 'PLAN_INVALID');
        for (const field of ['planId', 'taskId', 'ownerId', 'version', 'status', 'createdAt', 'updatedAt', 'executionId']) {
            await assert.rejects(() => plans.updatePlan(plan.planId, 'alice', { expectedVersion: 1, [field]: 'spoofed' }), (e) => e.status === 400);
        }
    });

    it('uses version compare-and-set to reject stale and concurrent edits', async () => {
        const { tasks, plans } = setup();
        const plan = await createPlan(plans, await makeTask(tasks));
        await plans.updatePlan(plan.planId, 'alice', { expectedVersion: 1, goal: 'First update' });
        await assert.rejects(() => plans.updatePlan(plan.planId, 'alice', { expectedVersion: 1, goal: 'Stale update' }), (e) => e.code === 'PLAN_VERSION_CONFLICT');
        const outcomes = await Promise.allSettled([
            plans.updatePlan(plan.planId, 'alice', { expectedVersion: 2, goal: 'Concurrent A' }),
            plans.updatePlan(plan.planId, 'alice', { expectedVersion: 2, goal: 'Concurrent B' })
        ]);
        assert.equal(outcomes.filter((result) => result.status === 'fulfilled').length, 1);
        assert.equal(outcomes.filter((result) => result.status === 'rejected' && result.reason.code === 'PLAN_VERSION_CONFLICT').length, 1);
    });

    it('sets a validated draft ready and increments its version', async () => {
        const { tasks, plans } = setup();
        const plan = await createPlan(plans, await makeTask(tasks));
        const ready = await plans.setPlanReady(plan.planId, 'alice');
        assert.equal(ready.status, 'ready');
        assert.equal(ready.version, 2);
    });

    it('keeps a ready Plan immutable', async () => {
        const { tasks, plans } = setup();
        const ready = await plans.setPlanReady((await createPlan(plans, await makeTask(tasks))).planId, 'alice');
        await assert.rejects(() => plans.updatePlan(ready.planId, 'alice', { expectedVersion: ready.version, goal: 'Rewrite ready plan' }), (e) => e.code === 'PLAN_IMMUTABLE');
        await assert.rejects(() => plans.setPlanReady(ready.planId, 'alice'), (e) => e.code === 'PLAN_IMMUTABLE');
    });

    it('keeps terminal Plan statuses immutable', async () => {
        const { store, plans } = setup();
        for (const status of ['executing', 'completed', 'failed', 'cancelled']) {
            const plan = await seedPlan(store, { status, planId: `plan_${String(++sequence).padStart(24, '0')}` });
            await assert.rejects(() => plans.updatePlan(plan.planId, 'alice', { expectedVersion: 1, goal: 'Change terminal' }), (e) => e.code === 'PLAN_IMMUTABLE');
            await assert.rejects(() => plans.setPlanReady(plan.planId, 'alice'), (e) => e.code === 'PLAN_IMMUTABLE');
        }
    });

    it('Task.attachPlan verifies task identity, owner, and Plan status', async () => {
        const { tasks, plans } = setup();
        const firstTask = await makeTask(tasks);
        const secondTask = await makeTask(tasks);
        const firstPlan = await createPlan(plans, firstTask);
        const secondPlan = await createPlan(plans, secondTask);
        await assert.rejects(() => tasks.attachPlan(firstTask.taskId, 'alice', secondPlan.planId, { planService: plans }), (e) => e.code === 'TASK_PLAN_INVALID');
        await assert.rejects(() => tasks.attachPlan(firstTask.taskId, 'bob', firstPlan.planId, { planService: plans }), (e) => e.status === 404);
        const bound = await tasks.attachPlan(firstTask.taskId, 'alice', firstPlan.planId, { planService: plans });
        assert.equal(bound.planId, firstPlan.planId);
    });

    it('only one Plan pointer is active on a Task', async () => {
        const { tasks, plans } = setup();
        const task = await makeTask(tasks);
        const first = await createPlan(plans, task);
        const second = await createPlan(plans, task);
        const storedTask = await tasks.getTask(task.taskId, 'alice');
        assert.equal(storedTask.planId, second.planId);
        assert.notEqual(first.planId, second.planId);
    });

    it('allows Plan list/get isolation in process-local Memory storage', async () => {
        const { tasks, plans } = setup();
        const alice = await createPlan(plans, await makeTask(tasks, 'alice'));
        const bob = await createPlan(plans, await makeTask(tasks, 'bob'));
        assert.deepEqual(await plans.listPlans('alice'), [alice]);
        assert.deepEqual(await plans.listPlans('alice', { taskId: bob.taskId }), []);
        await assert.rejects(() => plans.getPlan(bob.planId, 'alice'), (e) => e.code === 'PLAN_NOT_FOUND');
    });

    it('requires a valid plan status filter', async () => {
        const { plans } = setup();
        await assert.rejects(() => plans.listPlans('alice', { status: 'invalid' }), (e) => e.status === 400);
    });
});

function fakePlanSql() {
    const rows = new Map();
    const calls = [];
    const sql = async (parts, ...values) => {
        const query = parts.join(' ? ');
        calls.push({ query, values });
        if (query.includes('TABLE IF NOT EXISTS') || query.includes('INDEX IF NOT EXISTS') || query.includes('ALTER TABLE')) return [];
        if (query.includes('INSERT INTO agent_background_worker_lease')) return [];
        if (query.includes('INSERT INTO agent_plans')) {
            const [planId, taskId, ownerId, goal, stepsText] = values;
            if (rows.has(planId)) return [];
            const now = new Date().toISOString();
            const row = { planId, taskId, ownerId, version: 1, status: 'draft', goal, steps: JSON.parse(stepsText), executionId: null, createdAt: now, updatedAt: now };
            rows.set(planId, row);
            return [{ ...row }];
        }
        if (query.includes('UPDATE agent_plans') && query.includes('execution_id IS NOT DISTINCT FROM')) {
            const [status, hasExecutionId, executionId, stepsText, planId, ownerId, version, expectedStatus, expectedExecutionId] = values;
            const row = rows.get(planId);
            if (!row || row.ownerId !== ownerId || row.version !== version || row.status !== expectedStatus || row.executionId !== expectedExecutionId) return [];
            if (status !== null) row.status = status;
            if (hasExecutionId) row.executionId = executionId;
            if (stepsText !== null) row.steps = JSON.parse(stepsText);
            row.version += 1;
            row.updatedAt = new Date().toISOString();
            return [{ ...row }];
        }
        if (query.includes('UPDATE agent_plans')) {
            const [goal, stepsText, status, planId, ownerId, version] = values;
            const row = rows.get(planId);
            if (!row || row.ownerId !== ownerId || row.version !== version || row.status !== 'draft') return [];
            if (goal !== null) row.goal = goal;
            if (stepsText !== null) row.steps = JSON.parse(stepsText);
            if (status !== null) row.status = status;
            row.version += 1;
            row.updatedAt = new Date().toISOString();
            return [{ ...row }];
        }
        if (query.includes('FROM agent_plans') && query.includes('WHERE plan_id')) {
            const [planId, ownerId] = values;
            const row = rows.get(planId);
            return row && row.ownerId === ownerId ? [{ ...row }] : [];
        }
        if (query.includes('FROM agent_plans') && query.includes('WHERE owner_id')) {
            const [ownerId, taskIsNull, taskId, statusIsNull, status] = values;
            return [...rows.values()]
                .filter((row) => row.ownerId === ownerId)
                .filter((row) => taskIsNull === null || row.taskId === taskId)
                .filter((row) => statusIsNull === null || row.status === status)
                .map((row) => ({ ...row }));
        }
        throw new Error(`Unexpected SQL: ${query}`);
    };
    return { sql, calls, rows };
}

describe('DbPlanStore', () => {
    it('parameterizes persistence and applies owner/task/version CAS conditions', async () => {
        const { sql, calls } = fakePlanSql();
        const store = new DbPlanStore(() => sql);
        const record = {
            planId: 'plan_000000000000000000000001', taskId: 'task_000000000000000000000001', ownerId: 'alice',
            goal: 'Persist plan', steps: [{ stepId: 'step_000000000000000000000001', order: 1, title: 'Inspect', description: '', status: 'ready', dependencies: [] }]
        };
        const created = await store.create(record);
        assert.equal(created.version, 1);
        assert.equal(created.executionId, null);
        assert.deepEqual((await store.getById(record.planId, 'bob')), null);
        assert.equal((await store.getById(record.planId, 'alice')).taskId, record.taskId);
        assert.equal((await store.listByOwner('bob')).length, 0);
        assert.equal((await store.listByOwner('alice', { taskId: record.taskId })).length, 1);
        const updated = await store.update(record.planId, 'alice', 1, { goal: 'Updated goal' });
        assert.equal(updated.version, 2);
        assert.equal(updated.goal, 'Updated goal');
        assert.equal(await store.update(record.planId, 'alice', 1, { goal: 'Stale' }), null);
        const updateCall = calls.find((call) => call.query.includes('UPDATE agent_plans'));
        assert.ok(updateCall.query.includes('owner_id ='));
        assert.ok(updateCall.query.includes('version ='));
        assert.ok(updateCall.query.includes("status = 'draft'"));
        assert.ok(updateCall.values.includes('alice'));
        assert.ok(updateCall.values.includes(1));
        assert.ok(calls.some((call) => call.query.includes('CREATE TABLE IF NOT EXISTS agent_plans')));
        assert.ok(calls.some((call) => call.query.includes('idx_agent_plans_owner')));
        assert.ok(calls.some((call) => call.query.includes('idx_agent_plans_task')));
        assert.ok(calls.some((call) => call.query.includes('ADD COLUMN IF NOT EXISTS execution_id')));
        assert.ok(calls.some((call) => call.query.includes("'paused'")));
        assert.ok(calls.every((call) => !call.query.includes(record.planId) && !call.query.includes(record.goal)));
    });

    it('CAS-updates Plan executionId/status by owner, expected status, version, and prior executionId', async () => {
        const { sql, calls } = fakePlanSql();
        const store = new DbPlanStore(() => sql);
        const record = {
            planId: 'plan_000000000000000000000011', taskId: 'task_000000000000000000000011', ownerId: 'alice',
            goal: 'Persist execution state', steps: [{ stepId: 'step_000000000000000000000011', order: 1, title: 'Run', description: '', status: 'ready', dependencies: [] }]
        };
        await store.create(record);
        const ready = await store.update(record.planId, 'alice', 1, { status: 'ready' });
        const executionId = 'execution_000000000000000000000011';
        const executing = await store.updateExecutionState(record.planId, 'alice', 2, 'ready', null, { status: 'executing', executionId });
        assert.equal(executing.status, 'executing');
        assert.equal(executing.executionId, executionId);
        assert.equal(executing.version, 3);
        const paused = await store.updateExecutionState(record.planId, 'alice', 3, 'executing', executionId, { status: 'paused' });
        assert.equal(paused.status, 'paused');
        assert.equal(await store.updateExecutionState(record.planId, 'alice', 3, 'executing', executionId, { status: 'completed' }), null);
        assert.equal(await store.updateExecutionState(record.planId, 'bob', 4, 'paused', executionId, { status: 'executing' }), null);
        const updateCall = calls.find((call) => call.query.includes('UPDATE agent_plans') && call.query.includes('execution_id IS NOT DISTINCT FROM'));
        assert.ok(updateCall.query.includes('owner_id ='));
        assert.ok(updateCall.query.includes('version ='));
        assert.ok(updateCall.query.includes('status ='));
        assert.ok(updateCall.values.includes('alice'));
        assert.ok(updateCall.values.includes(2));
        assert.ok(updateCall.values.includes('ready'));
        assert.ok(updateCall.values.includes(null));
        assert.equal(ready.status, 'ready');
    });
});
