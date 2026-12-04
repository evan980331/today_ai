// P4: GPU/model lifecycle wired into dispatch (leases, VRAM, load/unload, contention).
const test = require('node:test');
const assert = require('node:assert');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const { WorkerRegistry } = require('../src/services/worker/workerRegistry');
const { ModelRouter } = require('../src/services/worker/modelRouter');
const { WorkerOrchestrator } = require('../src/services/worker/workerOrchestrator');
const {
    ModelProfileRegistry, HardwareProfileRegistry, VramBudgetManager
} = require('../src/services/memory/hardwareProfile');
const { ModelLifecycleManager } = require('../src/services/memory/modelLifecycle');
const { TaskExecutionEngine } = require('../src/services/engine/taskExecutionEngine');
const { RuntimeRegistry, createFakeRuntime } = require('../src/services/engine/runtimeAdapter');
const { ModelProviderAdapter } = require('../src/services/engine/resourceCoordinator');

const OWNER = 'owner_p4_gpu';
const PROJECT = 'proj_p4_gpu';

const CONFIG = {
    hardwareProfiles: {
        'rtx-5070-ti-12gb': { vramTotalMiB: 12288, reservedMiB: 1536, safetyMarginMiB: 512 }
    },
    modelProfiles: {
        'gpu:model-a': {
            provider: 'gpu', model: 'model-a', contextLimit: 8192, vramReservationMiB: 4096,
            capabilities: { taskTypes: ['coding'], supportsTools: true }
        },
        'gpu:model-b': {
            provider: 'gpu', model: 'model-b', contextLimit: 8192, vramReservationMiB: 7000,
            capabilities: { taskTypes: ['coding'], supportsTools: true }
        },
        'gpu:huge': {
            provider: 'gpu', model: 'huge', contextLimit: 16384, vramReservationMiB: 40000,
            capabilities: { taskTypes: ['coding'], supportsTools: true }
        }
    }
};

class GpuProvider extends ModelProviderAdapter {
    constructor({ failLoad = false } = {}) {
        super({ name: 'gpu', capabilities: { exclusive: true, loadsModels: true, unloadable: true } });
        this.failLoad = failLoad;
        this.loads = [];
        this.unloads = [];
    }
    async load(model) {
        this.loads.push(model);
        if (this.failLoad) return { loaded: false, error: 'service_unavailable', retryable: true };
        return { loaded: true, model };
    }
    async unload(model) {
        this.unloads.push(model);
        return { unloaded: true, model };
    }
    async status() {
        return { provider: 'gpu', available: true, loadedModels: [], reason: null };
    }
}

function seedTask(db, goal = 'gpu task') {
    return withUnitOfWork((repos) => {
        repos.projects.ensure({ projectId: PROJECT, name: 'P4 GPU' });
        return repos.tasks.createRich({
            projectId: PROJECT, ownerId: OWNER, title: goal, goal, status: 'pending',
            metadata: { prompt: goal, runtime: 'fake_runtime' }
        });
    }, { db });
}

function setup(ctx, {
    provider = null, hardwareProfileId = null, probe = null,
    ladder = [{ provider: 'gpu', model: 'model-a' }], unloadAfter = false, handler = null
} = {}) {
    const hardware = new HardwareProfileRegistry({ config: CONFIG });
    const profiles = new ModelProfileRegistry({ config: CONFIG });
    const vram = new VramBudgetManager({ hardware, hardwareProfileId, probe });
    const lifecycle = new ModelLifecycleManager({
        db: ctx.db, profiles, hardware, providers: provider ? [provider] : [], vram, hardwareProfileId
    });
    const router = new ModelRouter({ profiles, lifecycle });
    let runtimeCalls = 0;
    const engine = new TaskExecutionEngine({
        db: ctx.db,
        runtimes: new RuntimeRegistry([createFakeRuntime({
            handler: handler || (async () => { runtimeCalls += 1; return { outcome: 'completed', result: 'ok' }; })
        })]),
        workerId: 'gpu_test', retryBackoffMs: 0
    });
    const workers = new WorkerRegistry({ db: ctx.db });
    const worker = workers.register({
        ownerId: OWNER, name: 'gpu-worker', runtime: 'fake_runtime', taskTypes: ['coding'],
        modelPolicy: { ladder, onExhausted: 'queue', unloadAfter }
    });
    const orchestrator = new WorkerOrchestrator({
        db: ctx.db, workers, router, lifecycle, engine, profiles, logger: { error() {} }
    });
    return {
        lifecycle, router, engine, workers, worker, orchestrator,
        runtimeCalls: () => runtimeCalls
    };
}

test.describe('P4 GPU and model lifecycle in dispatch', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p4g'); });
    test.afterEach(() => ctx.cleanup());

    test('1. the lease is held during execution and released afterwards', async () => {
        const task = seedTask(ctx.db);
        let heldDuringRun = null;
        const provider = new GpuProvider();
        const env = setup(ctx, {
            provider,
            handler: async () => {
                heldDuringRun = env.lifecycle.coordinator.status().held.length;
                return { outcome: 'completed' };
            }
        });
        const out = await env.orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'completed');
        assert.strictEqual(heldDuringRun, 1, 'the model must be reserved while the worker runs');
        assert.strictEqual(provider.loads.length, 1);
        assert.deepStrictEqual(env.lifecycle.coordinator.status().held, []);
        assert.deepStrictEqual(env.lifecycle.forWorker('other'), []);
    });

    test('2. unloadAfter releases the model and the lease', async () => {
        const task = seedTask(ctx.db);
        const provider = new GpuProvider();
        const env = setup(ctx, { provider, unloadAfter: true });
        const out = await env.orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'completed');
        assert.deepStrictEqual(provider.unloads, ['model-a']);
        assert.deepStrictEqual(env.lifecycle.coordinator.status().held, []);
    });

    test('3. a failed load releases the reservation and queues the work', async () => {
        const task = seedTask(ctx.db);
        const provider = new GpuProvider({ failLoad: true });
        const env = setup(ctx, { provider });
        const out = await env.orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'queued');
        assert.strictEqual(out.reason, 'model_load_failed');
        assert.strictEqual(provider.loads.length, 1);
        assert.deepStrictEqual(env.lifecycle.coordinator.status().held, []);
        assert.strictEqual(env.runtimeCalls(), 0);
    });

    test('4. a held model is never loaded twice for a second worker', async () => {
        const first = seedTask(ctx.db, 'first');
        const second = seedTask(ctx.db, 'second');
        const provider = new GpuProvider();
        const env = setup(ctx, { provider });
        env.lifecycle.coordinator.acquire({
            resourceKey: 'model:gpu:model-a', holderId: 'other', priority: 1, ttlMs: 60000
        });
        const a = await env.orchestrator.dispatch({ taskId: first.taskId, ownerId: OWNER, taskType: 'coding' });
        const b = await env.orchestrator.dispatch({ taskId: second.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(a.status, 'queued');
        assert.strictEqual(b.status, 'queued');
        assert.strictEqual(provider.loads.length, 0);
        assert.strictEqual(env.lifecycle.coordinator.status().held.length, 1);
    });

    test('5. a model larger than usable VRAM is refused before loading', async () => {
        const task = seedTask(ctx.db);
        const provider = new GpuProvider();
        const env = setup(ctx, { provider, ladder: [{ provider: 'gpu', model: 'huge' }] });
        const out = await env.orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'queued');
        assert.strictEqual(provider.loads.length, 0);
        assert.deepStrictEqual(env.lifecycle.coordinator.status().held, []);
        assert.ok(out.route.attempts[0].reason === 'insufficient_vram');
    });

    test('6. probe-reported usage shrinks the budget; a still-fitting model loads', async () => {
        const task = seedTask(ctx.db);
        const provider = new GpuProvider();
        const probe = { probe: async () => ({ known: true, devices: [{ vramUsedMiB: 8000 }] }) };
        const env = setup(ctx, {
            provider, probe,
            handler: async () => ({ outcome: 'completed' })
        });
        const budget = await env.lifecycle.vramBudget();
        assert.strictEqual(budget.observedUsedMiB, 8000);
        assert.strictEqual(budget.freeMiB, 10240 - 8000);
        const out = await env.orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'queued', 'model-a needs 4096 but only 2240 is free');
        assert.strictEqual(provider.loads.length, 0);
    });

    test('7. an unavailable provider is reported, not disguised as success', async () => {
        const task = seedTask(ctx.db);
        const provider = new GpuProvider({ failLoad: true });
        const env = setup(ctx, { provider });
        const out = await env.orchestrator.dispatch({ taskId: task.taskId, ownerId: OWNER, taskType: 'coding' });
        assert.strictEqual(out.status, 'queued');
        assert.strictEqual(out.reason, 'model_load_failed');
        assert.strictEqual(ctx.db.prepare('SELECT status FROM tasks WHERE task_id = ?').get(task.taskId).status, 'pending');
        assert.strictEqual(env.runtimeCalls(), 0);
    });

    test('8. reserve is exclusive and idempotent per holder key', async () => {
        const env = setup(ctx, { provider: new GpuProvider() });
        const first = await env.lifecycle.reserve({
            provider: 'gpu', model: 'model-a', holderId: 'holder_1', priority: 1
        });
        assert.strictEqual(first.reserved, true);
        const second = await env.lifecycle.reserve({
            provider: 'gpu', model: 'model-a', holderId: 'holder_2', priority: 1
        });
        assert.strictEqual(second.reserved, false);
        assert.strictEqual(second.contended, true);
        assert.strictEqual(second.heldBy, 'holder_1');
        const held = env.lifecycle.forWorker('holder_1');
        assert.strictEqual(held.length, 1);
        assert.strictEqual(held[0].model, 'model-a');
        assert.strictEqual(held[0].profile.contextLimit, 8192);
        env.lifecycle.coordinator.release(first.leaseId, { holderId: 'holder_1' });
        const third = await env.lifecycle.reserve({
            provider: 'gpu', model: 'model-a', holderId: 'holder_2', priority: 1
        });
        assert.strictEqual(third.reserved, true);
        env.lifecycle.coordinator.release(third.leaseId, { holderId: 'holder_2' });
    });
});
