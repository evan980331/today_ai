// P2.3: hardware probe, Ollama provider and model lifecycle reservations.
const test = require('node:test');
const assert = require('node:assert');
const { makeTempDb } = require('./helpers/p15TestDb');
const { ResourceCoordinator } = require('../src/services/engine/resourceCoordinator');
const { HardwareProbe, OllamaProvider, ModelLifecycleManager } = require('../src/services/memory/modelLifecycle');

function fakeFetch(handler) {
    const calls = [];
    const fn = async (url, init = {}) => {
        calls.push({ url, init });
        const out = handler(url, init) || {};
        return {
            ok: out.ok !== false,
            status: out.status || (out.ok === false ? 500 : 200),
            text: async () => JSON.stringify(out.json === undefined ? {} : out.json)
        };
    };
    fn.calls = calls;
    return fn;
}

test.describe('P2.3 hardware probe', () => {
    test('1. parses nvidia-smi output into devices', async () => {
        const probe = new HardwareProbe({
            execFileFn: (cmd, args, opts, cb) => cb(null, '0, NVIDIA RTX 4090, 24564, 1024\n1, NVIDIA RTX 3060, 12288, 0\n')
        });
        const out = await probe.probe();
        assert.strictEqual(out.known, true);
        assert.strictEqual(out.devices.length, 2);
        assert.strictEqual(out.devices[0].vramTotalMiB, 24564);
        assert.strictEqual(out.devices[1].name, 'NVIDIA RTX 3060');
    });

    test('2. reports unknown instead of inventing hardware', async () => {
        const probe = new HardwareProbe({ execFileFn: (cmd, args, opts, cb) => cb(Object.assign(new Error('missing'), { code: 'ENOENT' })) });
        const out = await probe.probe();
        assert.strictEqual(out.known, false);
        assert.deepStrictEqual(out.devices, []);
        assert.strictEqual(out.reason, 'ENOENT');
    });
});

test.describe('P2.3 Ollama provider', () => {
    test('3. lists models and loaded state from the local API', async () => {
        const fetchFn = fakeFetch((url) => {
            if (url.endsWith('/api/tags')) return { json: { models: [{ name: 'qwen2.5-coder:7b', size: 123, details: { family: 'qwen2' } }] } };
            if (url.endsWith('/api/ps')) return { json: { models: [{ name: 'qwen2.5-coder:7b', size_vram: 999, expires_at: 'later' }] } };
            return { ok: false };
        });
        const provider = new OllamaProvider({ fetchFn });
        const probe = await provider.probe();
        assert.strictEqual(probe.available, true);
        assert.strictEqual(probe.models[0].name, 'qwen2.5-coder:7b');
        const status = await provider.status();
        assert.strictEqual(status.loadedModels[0].vramBytes, 999);
    });

    test('4. load and unload use keep_alive and report failures', async () => {
        const fetchFn = fakeFetch((url, init) => {
            const body = JSON.parse(init.body || '{}');
            if (body.keep_alive === 0) return { json: { done: true } };
            if (body.model === 'broken') return { ok: false, status: 404, json: { error: 'model not found' } };
            return { json: { done: true } };
        });
        const provider = new OllamaProvider({ fetchFn });
        const loaded = await provider.load('qwen2.5-coder:7b');
        assert.strictEqual(loaded.loaded, true);
        const unloaded = await provider.unload('qwen2.5-coder:7b');
        assert.strictEqual(unloaded.unloaded, true);
        const broken = await provider.load('broken');
        assert.strictEqual(broken.loaded, false);
        assert.strictEqual(broken.retryable, true);
        const bodies = fetchFn.calls.map(c => JSON.parse(c.init.body || '{}'));
        assert.ok(bodies.some(b => b.keep_alive === '10m'));
        assert.ok(bodies.some(b => b.keep_alive === 0));
    });

    test('5. unreachable provider is unavailable, not an exception', async () => {
        const provider = new OllamaProvider({ fetchFn: async () => { throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' }); } });
        const probe = await provider.probe();
        assert.strictEqual(probe.available, false);
        assert.strictEqual(probe.reason, 'ECONNREFUSED');
    });
});

test.describe('P2.3 model lifecycle manager', () => {
    let ctx;
    let coordinator;
    let fetchFn;
    let manager;
    test.beforeEach(() => {
        ctx = makeTempDb('p2ml');
        coordinator = new ResourceCoordinator({ db: ctx.db, defaultTtlMs: 60000 });
        fetchFn = fakeFetch((url, init) => {
            const body = JSON.parse(init.body || '{}');
            if (body.model === 'broken') return { ok: false, status: 500, json: { error: 'load failed' } };
            return { json: { done: true } };
        });
        manager = new ModelLifecycleManager({
            coordinator,
            providers: [new OllamaProvider({ fetchFn })]
        });
    });
    test.afterEach(() => ctx.cleanup());

    test('6. load reserves an exclusive lease for the model resource', async () => {
        const out = await manager.load({ provider: 'ollama', model: 'm1', holderId: 'worker_1' });
        assert.strictEqual(out.loaded, true);
        assert.ok(out.leaseId);
        const held = coordinator.status().held;
        assert.strictEqual(held.length, 1);
        assert.strictEqual(held[0].resourceKey, 'model:ollama:m1');
        assert.strictEqual(held[0].holderId, 'worker_1');
    });

    test('7. a failed load releases the reservation so a retry is possible', async () => {
        const out = await manager.load({ provider: 'ollama', model: 'broken', holderId: 'worker_1' });
        assert.strictEqual(out.loaded, false);
        assert.strictEqual(coordinator.status().held.length, 0);
        const retry = await manager.load({ provider: 'ollama', model: 'm1', holderId: 'worker_2' });
        assert.strictEqual(retry.loaded, true);
    });

    test('8. contention reports the holder and preemption candidacy', async () => {
        await manager.load({ provider: 'ollama', model: 'm1', holderId: 'worker_1', priority: 1 });
        const blocked = await manager.load({ provider: 'ollama', model: 'm1', holderId: 'orchestrator', priority: 10 });
        assert.strictEqual(blocked.loaded, false);
        assert.strictEqual(blocked.contended, true);
        assert.strictEqual(blocked.heldBy, 'worker_1');
        assert.strictEqual(blocked.preemptable, true);
    });

    test('9. unload calls keep_alive 0 and releases the lease', async () => {
        const loaded = await manager.load({ provider: 'ollama', model: 'm1', holderId: 'worker_1' });
        const out = await manager.unload({ provider: 'ollama', model: 'm1', holderId: 'worker_1', leaseId: loaded.leaseId });
        assert.strictEqual(out.unloaded, true);
        assert.strictEqual(coordinator.status().held.length, 0);
        const bodies = fetchFn.calls.map(c => JSON.parse(c.init.body || '{}'));
        assert.ok(bodies.some(b => b.keep_alive === 0));
    });

    test('10. withModel holds the resource, runs work and releases after', async () => {
        const value = await manager.withModel({ provider: 'ollama', model: 'm1', holderId: 'w1' }, async (lease) => {
            assert.ok(lease.leaseId);
            assert.strictEqual(coordinator.status().held.length, 1);
            return 'result';
        });
        assert.strictEqual(value, 'result');
        assert.strictEqual(coordinator.status().held.length, 0);
    });

    test('11. hardware and status are provider-neutral and never fabricated', async () => {
        const statuses = await manager.status();
        assert.strictEqual(statuses[0].provider, 'ollama');
        assert.strictEqual(typeof statuses[0].available, 'boolean');
        const hardware = await manager.hardware();
        assert.strictEqual(typeof hardware.known, 'boolean');
        if (!hardware.known) assert.deepStrictEqual(hardware.devices, []);
    });
});
