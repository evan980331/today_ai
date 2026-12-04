// P4: model routing by capability, context, cost and resource preflight.
const test = require('node:test');
const assert = require('node:assert');
const { makeTempDb } = require('./helpers/p15TestDb');
const { ModelRouter } = require('../src/services/worker/modelRouter');
const { ModelProfileRegistry } = require('../src/services/memory/hardwareProfile');
const { ModelLifecycleManager } = require('../src/services/memory/modelLifecycle');
const { ModelProviderAdapter } = require('../src/services/engine/resourceCoordinator');

const CONFIG = {
    hardwareProfiles: {
        'rtx-5070-ti-12gb': { vramTotalMiB: 12288, reservedMiB: 1536, safetyMarginMiB: 512 }
    },
    modelProfiles: {
        'fake:small': {
            provider: 'fake', model: 'small', contextLimit: 4096,
            capabilities: { taskTypes: ['coding'], supportsTools: true, capabilityTags: ['code'] }
        },
        'fake:big': {
            provider: 'fake', model: 'big', contextLimit: 32768,
            capabilities: { taskTypes: ['coding', 'review'], supportsTools: true, capabilityTags: ['code', 'review'] }
        },
        'fake:notools': {
            provider: 'fake', model: 'notools', contextLimit: 8192,
            capabilities: { taskTypes: ['coding'], supportsTools: false, capabilityTags: ['code'] }
        },
        'cloud:mini': {
            provider: 'cloud', model: 'mini', contextLimit: 128000, costPer1kTokens: 0.001,
            capabilities: { taskTypes: ['coding', 'review'], supportsTools: true, capabilityTags: ['code', 'review'] }
        },
        'gpu:large': {
            provider: 'gpu', model: 'large', contextLimit: 16384, vramReservationMiB: 100000,
            capabilities: { taskTypes: ['coding'], supportsTools: true, capabilityTags: ['code'] }
        }
    }
};

function policy(models, extra = {}) {
    return { ladder: models.map(([provider, model]) => ({ provider, model })), ...extra };
}

class GpuProvider extends ModelProviderAdapter {
    constructor() {
        super({ name: 'gpu', capabilities: { exclusive: true, loadsModels: true, unloadable: true } });
    }
    async load(model) { return { loaded: true, model }; }
    async unload(model) { return { unloaded: true, model }; }
}

test.describe('P4 model router', () => {
    let ctx;
    let profiles;
    let router;
    test.beforeEach(() => {
        ctx = makeTempDb('p4r');
        profiles = new ModelProfileRegistry({ config: CONFIG });
        router = new ModelRouter({ profiles });
    });
    test.afterEach(() => ctx.cleanup());

    test('1. the first eligible ladder entry wins', async () => {
        const out = await router.route({ policy: policy([['fake', 'small'], ['fake', 'big']]), taskType: 'coding' });
        assert.strictEqual(out.selected.model, 'small');
        assert.strictEqual(out.selected.contextLimit, 4096);
        assert.strictEqual(out.attempts.at(-1).ok, true);
    });

    test('2. a task-type mismatch falls through to the next model', async () => {
        const out = await router.route({ policy: policy([['fake', 'small'], ['fake', 'big']]), taskType: 'review' });
        assert.strictEqual(out.selected.model, 'big');
        assert.strictEqual(out.attempts[0].reason, 'task_type_unsupported');
    });

    test('3. insufficient context is a rejection reason, not a silent truncation', async () => {
        const out = await router.route({
            policy: policy([['fake', 'small'], ['fake', 'big']]), taskType: 'coding', estimatedTokens: 9000
        });
        assert.strictEqual(out.selected.model, 'big');
        assert.ok(out.attempts[0].reasons.includes('context_too_small'));
    });

    test('4. a worker requiring tools never gets a tools-less model', async () => {
        const out = await router.route({
            policy: policy([['fake', 'notools'], ['fake', 'big']]), taskType: 'coding', toolNames: ['read']
        });
        assert.strictEqual(out.selected.model, 'big');
        assert.strictEqual(out.attempts[0].reason, 'tools_unsupported');
    });

    test('5. required capabilities are matched against declared capability tags', async () => {
        const out = await router.route({
            policy: policy([['fake', 'small'], ['fake', 'big']]), taskType: 'coding', requiredCapabilities: ['review']
        });
        assert.strictEqual(out.selected.model, 'big');
        assert.strictEqual(out.attempts[0].reason, 'capability_missing');
    });

    test('6. unknown model profiles are skipped and reported', async () => {
        const out = await router.route({ policy: policy([['ghost', 'model'], ['fake', 'small']]), taskType: 'coding' });
        assert.strictEqual(out.selected.model, 'small');
        assert.strictEqual(out.attempts[0].reason, 'unknown_model_profile');
    });

    test('7. the policy cost ceiling is enforced from the profile', async () => {
        const cheap = { ladder: [{ provider: 'cloud', model: 'mini', maxCostPer1k: 0.0001 }, { provider: 'fake', model: 'small' }] };
        const out = await router.route({ policy: cheap, taskType: 'coding' });
        assert.strictEqual(out.selected.model, 'small');
        assert.strictEqual(out.attempts[0].reason, 'cost_exceeds_policy');
    });

    test('8. exhausted ladder queues or blocks according to policy', async () => {
        const queued = await router.route({ policy: policy([['ghost', 'x']], { onExhausted: 'queue' }), taskType: 'coding' });
        assert.strictEqual(queued.selected, null);
        assert.strictEqual(queued.queued, true);
        const blocked = await router.route({ policy: policy([['ghost', 'x']], { onExhausted: 'fail' }), taskType: 'coding' });
        assert.strictEqual(blocked.blocked, true);
        assert.strictEqual(blocked.reason, 'no_eligible_model');
    });

    test('9. VRAM preflight rejects a model that cannot fit, then falls back', async () => {
        const lifecycle = new ModelLifecycleManager({
            db: ctx.db, providers: [new GpuProvider()], profiles,
            vram: new (require('../src/services/memory/hardwareProfile').VramBudgetManager)({
                hardware: new (require('../src/services/memory/hardwareProfile').HardwareProfileRegistry)({ config: CONFIG })
            })
        });
        const withLifecycle = new ModelRouter({ profiles, lifecycle });
        const out = await withLifecycle.route({
            policy: policy([['gpu', 'large'], ['fake', 'small']]), taskType: 'coding'
        });
        assert.strictEqual(out.selected.model, 'small');
        assert.strictEqual(out.attempts[0].reason, 'insufficient_vram');
        assert.strictEqual(out.attempts[0].ok, false);
    });

    test('10. a provider that does not manage residency skips VRAM preflight', async () => {
        const lifecycle = new ModelLifecycleManager({ db: ctx.db, providers: [new GpuProvider()], profiles });
        const withLifecycle = new ModelRouter({ profiles, lifecycle });
        const out = await withLifecycle.route({ policy: policy([['fake', 'small']]), taskType: 'coding' });
        assert.strictEqual(out.selected.model, 'small');
        assert.strictEqual(out.attempts[0].vramChecked, false);
    });
});
