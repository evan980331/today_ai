// P3.1: provider-neutral hardware/model profiles, VRAM budget, switching.
const test = require('node:test');
const assert = require('node:assert');
const { makeTempDb } = require('./helpers/p15TestDb');
const {
    HardwareProfileRegistry, ModelProfileRegistry, VramBudgetManager
} = require('../src/services/memory/hardwareProfile');
const { ModelLifecycleManager } = require('../src/services/memory/modelLifecycle');
const { ModelProviderAdapter } = require('../src/services/engine/resourceCoordinator');
const { ContextBudgetManager } = require('../src/services/memory/contextBudget');

const BASE_CONFIG = {
    formatVersion: 1,
    defaults: { hardwareProfile: 'rtx-5070-ti-12gb', modelProfile: 'fake:model-a' },
    hardwareProfiles: {
        'rtx-5070-ti-12gb': {
            label: '12GB target', vramTotalMiB: 12288, reservedMiB: 1536, safetyMarginMiB: 512,
            maxConcurrentModels: 1
        },
        'small-card': {
            label: 'small', vramTotalMiB: 2048, reservedMiB: 512, safetyMarginMiB: 128
        }
    },
    modelProfiles: {
        'fake:model-a': {
            provider: 'fake', model: 'model-a', contextLimit: 16384, tokenizer: 'default',
            vramReservationMiB: 4096, unloadAfterMs: 1000
        },
        'fake:model-big': {
            provider: 'fake', model: 'model-big', contextLimit: 32768, vramReservationMiB: 100000
        },
        'fake:model-c': {
            provider: 'fake', model: 'model-c', contextLimit: 4096, vramReservationMiB: 2048
        }
    }
};

class FakeProvider extends ModelProviderAdapter {
    constructor({ loadsModels = true, unloadable = true, failLoad = false } = {}) {
        super({ name: 'fake', capabilities: { exclusive: true, loadsModels, unloadable } });
        this.failLoad = failLoad;
        this.calls = [];
        this.loaded = [];
    }
    async status() {
        return { provider: 'fake', available: true, loadedModels: this.loaded.slice(), reason: null };
    }
    async load(model) {
        this.calls.push(['load', model]);
        if (this.failLoad) return { loaded: false, error: 'boom', retryable: true };
        this.loaded.push({ name: model, expiresAt: new Date(Date.now() - 1000).toISOString() });
        return { loaded: true, model, keepAlive: '10m' };
    }
    async unload(model) {
        this.calls.push(['unload', model]);
        this.loaded = this.loaded.filter(m => m.name !== model);
        return { unloaded: true, model };
    }
}

function managerFor(db, provider, config = BASE_CONFIG, hardwareProfileId = null) {
    const hardware = new HardwareProfileRegistry({ config });
    const profiles = new ModelProfileRegistry({ config });
    return new ModelLifecycleManager({
        db, providers: [provider], hardware, profiles, hardwareProfileId,
        vram: new VramBudgetManager({ hardware, hardwareProfileId })
    });
}

test.describe('P3.1 hardware and model profiles', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p3hw'); });
    test.afterEach(() => ctx.cleanup());

    test('1. 12GB profile reserves OS and safety VRAM, not the whole card', () => {
        const hw = new HardwareProfileRegistry({ config: BASE_CONFIG });
        const profile = hw.get();
        assert.strictEqual(profile.vramTotalMiB, 12288);
        assert.strictEqual(profile.reservedMiB, 1536);
        assert.strictEqual(profile.safetyMarginMiB, 512);
        assert.strictEqual(hw.usableMiB(), 10240);
        assert.ok(hw.usableMiB() < 12288);
    });

    test('2. a model context window comes from its profile, never from VRAM', () => {
        const profiles = new ModelProfileRegistry({ config: BASE_CONFIG });
        const big = profiles.contextFor({ provider: 'fake', model: 'model-a' });
        const smallCard = new HardwareProfileRegistry({ config: BASE_CONFIG, }).usableMiB('small-card');
        assert.strictEqual(big.contextLimit, 16384);
        assert.strictEqual(smallCard, 1408);
        assert.strictEqual(profiles.contextFor({ provider: 'fake', model: 'missing' }), null);
        assert.strictEqual(profiles.find({ provider: 'fake', model: 'missing' }), null);
    });

    test('3. budget reports unknown observations instead of inventing VRAM', async () => {
        const hw = new HardwareProfileRegistry({ config: BASE_CONFIG });
        const vram = new VramBudgetManager({ hardware: hw });
        const budget = await vram.budget({ reservedByModelsMiB: 4096 });
        assert.strictEqual(budget.usableMiB, 10240);
        assert.strictEqual(budget.freeMiB, 6144);
        assert.strictEqual(budget.observedUsedMiB, null);
        assert.strictEqual(budget.observation, 'unavailable');
    });

    test('4. a mock probe feeds the budget without becoming a hardware fact', async () => {
        const hw = new HardwareProfileRegistry({ config: BASE_CONFIG });
        const vram = new VramBudgetManager({
            hardware: hw,
            probe: { probe: async () => ({ known: true, devices: [{ vramUsedMiB: 2048 }] }) }
        });
        const budget = await vram.budget();
        assert.strictEqual(budget.observedUsedMiB, 2048);
        assert.strictEqual(budget.freeMiB, 10240 - 2048);
        assert.strictEqual((await vram.canReserve(9000)).allowed, false);
    });

    test('5. loading is refused when the reservation cannot fit', async () => {
        const provider = new FakeProvider();
        const manager = managerFor(ctx.db, provider);
        const out = await manager.load({ provider: 'fake', model: 'model-big', holderId: 'w1' });
        assert.strictEqual(out.loaded, false);
        assert.strictEqual(out.reason, 'insufficient_vram');
        assert.strictEqual(provider.calls.length, 0);
        assert.deepStrictEqual(manager.forWorker('w1'), []);
    });

    test('6. a full budget still allows the configured model and records the lease', async () => {
        const provider = new FakeProvider();
        const manager = managerFor(ctx.db, provider);
        const out = await manager.load({ provider: 'fake', model: 'model-a', holderId: 'w1' });
        assert.strictEqual(out.loaded, true);
        assert.strictEqual(out.vramChecked, true);
        const held = manager.forWorker('w1');
        assert.strictEqual(held.length, 1);
        assert.strictEqual(held[0].model, 'model-a');
        assert.strictEqual(held[0].profile.contextLimit, 16384);
        await manager.unloadWorker({ holderId: 'w1' });
        assert.deepStrictEqual(manager.forWorker('w1'), []);
    });

    test('7. switching unloads the old model only for its holder', async () => {
        const provider = new FakeProvider();
        const manager = managerFor(ctx.db, provider);
        await manager.load({ provider: 'fake', model: 'model-a', holderId: 'w1' });
        const swapped = await manager.switchModel({ provider: 'fake', from: 'model-a', to: 'model-c', holderId: 'w2' });
        assert.strictEqual(swapped.switched, true);
        assert.strictEqual(swapped.unloaded, null, 'a different holder must not unload it');
        await manager.unloadWorker({ holderId: 'w2' });

        const own = await manager.switchModel({ provider: 'fake', from: 'model-a', to: 'model-c', holderId: 'w1' });
        assert.strictEqual(own.switched, true);
        assert.ok(own.unloaded && own.unloaded.unloaded);
    });

    test('8. providers that cannot load models are reported, not faked', async () => {
        const provider = new FakeProvider({ loadsModels: false, unloadable: false });
        const manager = managerFor(ctx.db, provider);
        const preflight = await manager.preflight({ provider: 'fake', model: 'model-a' });
        assert.strictEqual(preflight.ok, false);
        assert.strictEqual(preflight.reason, 'provider_does_not_load');
        const out = await manager.load({ provider: 'fake', model: 'model-a', holderId: 'w1' });
        assert.strictEqual(out.loaded, false);
        assert.deepStrictEqual(provider.calls, []);
    });

    test('9. idle unloading uses provider expiry, never a local timer guess', async () => {
        const provider = new FakeProvider();
        const manager = managerFor(ctx.db, provider);
        await manager.load({ provider: 'fake', model: 'model-a', holderId: 'w1' });
        const out = await manager.unloadIdle({ provider: 'fake' });
        assert.strictEqual(out.unloaded.length, 1);
        assert.strictEqual(out.unloaded[0].unloaded, true);
    });

    test('10. context budget takes its limit and allocation from the model profile', () => {
        const profiles = new ModelProfileRegistry({ config: BASE_CONFIG });
        const ctxProfile = profiles.contextFor({ provider: 'fake', model: 'model-a' });
        const manager = new ContextBudgetManager({
            limit: ctxProfile.contextLimit,
            allocation: ctxProfile.allocation,
            estimator: ctxProfile.tokenizer
        });
        assert.strictEqual(manager.limit, 16384);
        const budget = manager.sectionBudget();
        assert.ok(budget.memory > 0 && budget.history > budget.task);
    });
});
