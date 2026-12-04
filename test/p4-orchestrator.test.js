// P4: Orchestrator selects workers/models, reserves resources and evaluates results.
const test = require('node:test');
const assert = require('node:assert');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { WorkerRegistry } = require('../src/services/worker/workerRegistry');
const { ModelRouter } = require('../src/services/worker/modelRouter');
const { WorkerOrchestrator } = require('../src/services/worker/workerOrchestrator');
const { ModelProfileRegistry, VramBudgetManager, HardwareProfileRegistry } = require('../src/services/memory/hardwareProfile');
const { ModelLifecycleManager } = require('../src/services/memory/modelLifecycle');
const { TaskExecutionEngine } = require('../src/services/engine/taskExecutionEngine');
const { RuntimeRegistry, createFakeRuntime } = require('../src/services/engine/runtimeAdapter');
const { ProjectMemoryService } = require('../src/services/memory/projectMemoryService');
const { ModelProviderAdapter } = require('../src/services/engine/resourceCoordinator');

const OWNER = 'owner_p4_orch';
const PROJECT = 'proj_p4_orch';

const CUSTOM_CONFIG = {
    hardwareProfiles: {
        'rtx-5070-ti-12gb': { vramTotalMiB: 12288, reservedMiB: 1536, safetyMarginMiB: 512 }
    },
    modelProfiles: {
        'fake:tiny': {
            provider: 'fake', model: 'tiny', contextLimit: 1000,
            capabilities: { taskTypes: ['coding'], supportsTools: false }
        },
        'ollama:llama3.1:8b': {
            provider: 'ollama', model: 'llama3.1:8b', contextLimit: 16384,
            capabilities: { taskTypes: ['coding'], supportsTools: true }
        },
        'mockgpu:model-a': {
            provider: 'mockgpu', model: 'model-a', contextLimit: 8192, vramReservationMiB: 4096,
            capabilities: { taskTypes: ['coding'], supportsTools: true }
        },
        'mockgpu:huge': {
            provider: 'mockgpu', model: 'huge', contextLimit: 16384, vramReservationMiB: 100000,
            capabilities: { taskTypes: ['coding'], supportsTools: true }
        }
    }
};

class MockGpuProvider extends ModelProviderAdapter {
    constructor({ failLoad = false } = {}) {
        super({ name: 'mockgpu', capabilities: { exclusive: true, loadsModels: true, unloadable: true } });
        this.failLoad = failLoad;
        this.loadCalls = 0;
        this.unloaded = [];
    }
    async load(model) {
        this.loadCalls += 1;
        if (this.failLoad) return { loaded: false, error: 'unavailable', retryable: true };
        return { loaded: true, model };
    }
    async unload(model) {
        this.unloaded.push(model);
        return { unloaded: true, model };
    }
}

function seedTask(db, goal = 'do work', metadata = {}) {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P4 orchestrator' });
        return repos.tasks.createRich({
            projectId: PROJECT, ownerId: OWNER, title: goal.slice(0, 60), goal,
            status: 'pending',
            metadata: Object.assign({ prompt: goal, runtime: 'fake_runtime' }, metadata)
        });
    }, { db });
}

function setup(ctx, {
    config = CUSTOM_CONFIG, provider = null, handler = async () => ({ outcome: 'completed', result: 'ok' }),
    workerOptions = {}, engineOptions = {}
} = {}) {
    const profiles = new ModelProfileRegistry({ config });
    const hardware = new HardwareProfileRegistry({ config });
    const lifecycle = new ModelLifecycleManager({
        db: ctx.db,
        profiles,
        hardware,
        providers: provider ? [provider] : [],
        vram: new VramBudgetManager({ hardware })
    });
    const router = new ModelRouter({ profiles, lifecycle });
    const engine = new TaskExecutionEngine({
        db: ctx.db,
        runtimes: new RuntimeRegistry([createFakeRuntime({ handler })]),
        workerId: 'orch_test',
        retryBackoffMs: 0,
        ...engineOptions
    });
    const workers = new WorkerRegistry({ db: ctx.db });
    const worker = workers.register(Object.assign({
        ownerId: OWNER, name: 'coder', runtime: 'fake_runtime',
        taskTypes: ['coding', 'general'], capabilities: ['code'], toolPermissions: ['read'],
        modelPolicy: { ladder: [{ provider: 'fake', model: 'tiny' }, { provider: 'ollama', model: 'llama3.1:8b' }] }
    }, workerOptions));
    const orchestrator = new WorkerOrchestrator({
        db: ctx.db, workers, router, lifecycle, engine, profiles,
        logger: { error() {} }
    });
    return { profiles, hardware, lifecycle, router, engine, workers, worker, orchestrator };
}

test.describe('P4 worker orchestrator', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p4o'); });
    test.afterEach(() => ctx.cleanup());

    test('1. a task runs through registry → router → engine and records ownership', async () => {
        const task = seedTask(ctx.db);
        let seenPrompt = null;
        const { orchestrator, worker } = setup(ctx, {
            handler: async (c) => { seenPrompt = c.prompt; return { outcome: 'completed', result: 'ok' }; }
        });
        const out = await orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'completed');
        assert.strictEqual(out.evaluation.nextAction, 'complete');
        assert.strictEqual(out.workerId, worker.workerId);
        assert.strictEqual(out.model.profileId, 'fake:tiny');
        assert.match(seenPrompt, /do work/);

        const row = ctx.db.prepare('SELECT * FROM tasks WHERE task_id = ?').get(task.taskId);
        assert.strictEqual(row.status, 'completed');
        const meta = JSON.parse(row.metadata_json);
        assert.strictEqual(meta.workerId, worker.workerId);
        assert.strictEqual(meta.workerVersion, 1);
        assert.strictEqual(meta.modelProfile, 'fake:tiny');
        const dispatch = ctx.db.prepare('SELECT * FROM worker_dispatches WHERE task_id = ?').get(task.taskId);
        assert.strictEqual(dispatch.status, 'completed');
        assert.strictEqual(dispatch.worker_id, worker.workerId);
        assert.strictEqual(dispatch.model, 'tiny');
    });

    test('2. no enabled worker is reported, never executed by a fallback', async () => {
        const task = seedTask(ctx.db);
        const { orchestrator } = setup(ctx, {
            handler: async () => { throw new Error('must not run'); }
        });
        const disabled = ctx.db.prepare('SELECT worker_id FROM workers').get();
        orchestrator.workers.disable(disabled.worker_id, OWNER);
        const out = await orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'no_worker');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'pending');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM worker_dispatches').get().c, 0);
    });

    test('3. the ladder falls back when the first model context is too small', async () => {
        const task = seedTask(ctx.db, 'x'.repeat(12000));
        const { orchestrator } = setup(ctx);
        const out = await orchestrator.dispatch({
            taskId: task.taskId, ownerId: OWNER, taskType: 'coding', estimatedTokens: 12000
        });
        assert.strictEqual(out.status, 'completed');
        assert.strictEqual(out.model.model, 'llama3.1:8b');
        assert.ok(out.route.attempts[0].reasons.includes('context_too_small'));
    });

    test('4. insufficient VRAM queues the task instead of over-allocating', async () => {
        const task = seedTask(ctx.db);
        const provider = new MockGpuProvider();
        const { orchestrator, lifecycle } = setup(ctx, {
            provider,
            workerOptions: {
                modelPolicy: { ladder: [{ provider: 'mockgpu', model: 'huge' }], onExhausted: 'queue' }
            }
        });
        const out = await orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'queued');
        assert.strictEqual(out.reason, 'no_eligible_model');
        assert.strictEqual(provider.loadCalls, 0);
        assert.deepStrictEqual(lifecycle.coordinator.status().held, []);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'pending');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM worker_dispatches WHERE task_id = ?').get(task.taskId).status, 'queued');
    });

    test('5. a model already held by another worker is queued, not double-loaded', async () => {
        const task = seedTask(ctx.db);
        const provider = new MockGpuProvider();
        const { orchestrator, lifecycle } = setup(ctx, {
            provider,
            workerOptions: { modelPolicy: { ladder: [{ provider: 'mockgpu', model: 'model-a' }], onExhausted: 'queue' } }
        });
        lifecycle.coordinator.acquire({
            resourceKey: 'model:mockgpu:model-a', holderId: 'other_worker', priority: 1, ttlMs: 60000
        });
        const out = await orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'queued');
        assert.strictEqual(out.reason, 'model_load_failed');
        assert.strictEqual(provider.loadCalls, 0);
        assert.strictEqual(lifecycle.coordinator.status().held.length, 1);
    });

    test('6. an unregistered runtime is reported and the lease is released', async () => {
        const task = seedTask(ctx.db);
        const provider = new MockGpuProvider();
        const { orchestrator, lifecycle } = setup(ctx, {
            provider,
            workerOptions: {
                runtime: 'ghost_runtime',
                modelPolicy: { ladder: [{ provider: 'mockgpu', model: 'model-a' }] }
            }
        });
        const out = await orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'runtime_unavailable');
        assert.deepStrictEqual(lifecycle.coordinator.status().held, []);
        assert.strictEqual(ctx.db.prepare('SELECT status FROM worker_dispatches WHERE task_id = ?').get(task.taskId).status, 'failed');
    });

    test('7. a retryable failure is evaluated as retry, not success', async () => {
        const task = seedTask(ctx.db);
        const { orchestrator } = setup(ctx, {
            handler: async () => ({ outcome: 'failed', error: { code: 'RUNTIME_CRASH', retryable: true, message: 'boom' } })
        });
        const out = await orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'failed');
        assert.strictEqual(out.evaluation.nextAction, 'retry');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM worker_dispatches WHERE task_id = ?').get(task.taskId).status, 'failed');
    });

    test('8. cancellation is terminal and never retried', async () => {
        const task = seedTask(ctx.db);
        const { orchestrator } = setup(ctx, {
            handler: async () => ({ outcome: 'aborted', error: { code: 'ABORTED', retryable: false, message: 'cancelled' } })
        });
        const out = await orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'aborted');
        assert.strictEqual(out.evaluation.nextAction, 'stop');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'cancelled');
    });

    test('9. a near-limit prompt is classified as rollover before execution', async () => {
        const task = seedTask(ctx.db);
        const { orchestrator } = setup(ctx, {
            workerOptions: { modelPolicy: { ladder: [{ provider: 'ollama', model: 'llama3.1:8b' }] } }
        });
        const out = await orchestrator.dispatch({
            taskId: task.taskId, ownerId: OWNER, taskType: 'coding', estimatedTokens: 15000
        });
        assert.strictEqual(out.status, 'completed');
        assert.strictEqual(out.contextPlan.action, 'rollover');
        assert.ok(out.contextPlan.ratio > 0.9 && out.contextPlan.ratio <= 1);
    });

    test('10. two workers on different tasks share the same project memory', async () => {
        const first = seedTask(ctx.db, 'first task');
        const second = seedTask(ctx.db, 'second task');
        const memories = new ProjectMemoryService({ db: ctx.db });
        const memory = memories.create({
            ownerId: OWNER, projectId: PROJECT, title: '共用規則', content: '所有 Worker 都必須遵守。', importance: 5
        });
        memories.setStatus(memory.memoryId, OWNER, { status: 'verified', expectedVersion: memory.version });
        const { orchestrator, workers, worker } = setup(ctx);
        const other = workers.register({
            ownerId: OWNER, name: 'reviewer', runtime: 'fake_runtime', taskTypes: ['coding'],
            modelPolicy: { ladder: [{ provider: 'ollama', model: 'llama3.1:8b' }] }
        });
        const outA = await orchestrator.dispatch({ taskId: first.taskId, ownerId: OWNER, taskType: 'coding', estimatedTokens: 5000 });
        workers.disable(worker.workerId, OWNER);
        const outB = await orchestrator.dispatch({ taskId: second.taskId, ownerId: OWNER, taskType: 'coding', estimatedTokens: 5000 });
        assert.strictEqual(outA.status, 'completed');
        assert.strictEqual(outB.status, 'completed');
        assert.strictEqual(outB.workerId, other.workerId, 'the smaller-context worker cannot take this task');

        for (const taskId of [first.taskId, second.taskId]) {
            const cp = ctx.db.prepare('SELECT state_payload_json FROM agent_checkpoints WHERE task_id = ?').get(taskId);
            assert.ok(JSON.parse(cp.state_payload_json).memoryRefs.includes(memory.memoryId));
        }
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM memory_entries').get().c, 1);
    });

    test('11. a duplicate dispatch of the same task never executes twice', async () => {
        const task = seedTask(ctx.db);
        let runs = 0;
        const { orchestrator } = setup(ctx, {
            handler: async () => { runs += 1; return { outcome: 'completed', result: 'ok' }; }
        });
        const [a, b] = await Promise.all([
            orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' }),
            orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' })
        ]);
        assert.strictEqual(runs, 1, 'the runtime must run exactly once');
        assert.strictEqual([a, b].filter((out) => out.status === 'completed').length, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks WHERE task_id = ? AND status = ?').get(task.taskId, 'completed').c, 1);
    });

    test('12. concurrent dispatches claim their own task, not the queue head', async () => {
        const first = seedTask(ctx.db, 'task one');
        const second = seedTask(ctx.db, 'task two');
        const seen = [];
        const { orchestrator } = setup(ctx, {
            handler: async (c) => { seen.push(c.prompt.includes('task one') ? 'task one' : 'task two'); return { outcome: 'completed', result: 'ok' }; }
        });
        const [a, b] = await Promise.all([
            orchestrator.dispatch({ taskId: first.taskId, ownerId: OWNER, taskType: 'coding' }),
            orchestrator.dispatch({ taskId: second.taskId, ownerId: OWNER, taskType: 'coding' })
        ]);
        assert.strictEqual(a.status, 'completed');
        assert.strictEqual(b.status, 'completed');
        assert.deepStrictEqual(seen.sort(), ['task one', 'task two']);
    });
});
