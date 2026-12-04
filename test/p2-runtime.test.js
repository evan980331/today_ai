// P2: runtime registry, fake runtime, OpenCode adapter (no model call) and resource leases.
const test = require('node:test');
const assert = require('node:assert');
const crypto = require('crypto');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork } = require('../src/db/sqliteUnitOfWork');
const {
    RuntimeRegistry, createFakeRuntime, OpenCodeCliRuntime, probeOpenCodeCli,
    classifyRuntimeError, RuntimeError
} = require('../src/services/engine/runtimeAdapter');
const { ResourceCoordinator, ModelProviderAdapter } = require('../src/services/engine/resourceCoordinator');

const OWNER = 'owner_p2_runtime';
const PROJECT = 'proj_p2_runtime';

test.describe('P2 runtime adapters', () => {
    test('1. registry registers, lists and rejects unknown adapters', () => {
        const registry = new RuntimeRegistry();
        const fake = createFakeRuntime({ name: 'unit_fake' });
        registry.register(fake);
        assert.strictEqual(registry.has('unit_fake'), true);
        assert.strictEqual(registry.get('unit_fake'), fake);
        assert.strictEqual(registry.list().length, 1);
        assert.strictEqual(registry.list()[0].name, 'unit_fake');
        assert.throws(() => registry.get('missing'), (err) => err.code === 'NOT_FOUND');
        assert.throws(() => registry.register({}), (err) => err.code === 'VALIDATION_ERROR');
    });

    test('2. fake runtime reports each supported outcome and records calls', async () => {
        for (const outcome of ['completed', 'failed', 'timeout', 'aborted']) {
            const runtime = createFakeRuntime({ handler: async () => ({ outcome, result: outcome }) });
            const events = [];
            const res = await runtime.run({ task: { taskId: 'task_1' }, prompt: 'p', onEvent: e => events.push(e) });
            assert.strictEqual(res.outcome, outcome);
            assert.strictEqual(runtime.calls.length, 1);
            assert.ok(events.some(e => e.type === `runtime_${outcome}`));
        }
        const invalid = createFakeRuntime({ handler: async () => ({ outcome: 'exploded' }) });
        await assert.rejects(() => invalid.run({ prompt: 'x' }), (err) => err.code === 'RUNTIME_FAILED');
    });

    test('3. runtime errors are classified into retry/cancel/timeout/crash categories', () => {
        assert.strictEqual(classifyRuntimeError(new RuntimeError('TIMEOUT', 't')).code, 'TIMEOUT');
        assert.strictEqual(classifyRuntimeError(new RuntimeError('TIMEOUT', 't')).retryable, true);
        assert.strictEqual(classifyRuntimeError(new RuntimeError('ABORTED', 'a')).retryable, false);
        assert.strictEqual(classifyRuntimeError({ code: 'WORKER_NOT_FOUND', message: 'x' }).category, 'runtime_unavailable');
        assert.strictEqual(classifyRuntimeError({ code: 'ENOENT', message: 'x' }).retryable, false);
        assert.strictEqual(classifyRuntimeError(new Error('agent process exited unexpectedly')).code, 'RUNTIME_CRASHED');
        assert.strictEqual(classifyRuntimeError(new Error('weird')).code, 'RUNTIME_FAILED');
    });

    test('4. OpenCode CLI probe works without calling a model', async (t) => {
        const probe = await probeOpenCodeCli({ timeoutMs: 15000 });
        if (!probe.available) {
            // No paid API call is made either way; absence is reported, not faked.
            t.diagnostic(`opencode CLI unavailable: ${probe.reason}`);
            assert.strictEqual(probe.available, false);
            return;
        }
        assert.strictEqual(probe.available, true);
        assert.match(probe.version, /\d+\.\d+/);
    });

    test('5. OpenCode adapter drives provider lifecycle and maps a crash', async () => {
        const calls = [];
        const provider = {
            async create() { calls.push('create'); return { workerId: 'worker_1' }; },
            async execute(workerId, fn) {
                calls.push('execute');
                assert.strictEqual(workerId, 'worker_1');
                const out = await fn({ sendPrompt: async () => 'ok from client' });
                return out;
            },
            async destroy() { calls.push('destroy'); }
        };
        const adapter = new OpenCodeCliRuntime({ providerFactory: () => provider });
        const ok = await adapter.run({ prompt: 'hello' });
        assert.strictEqual(ok.outcome, 'completed');
        assert.strictEqual(ok.result, 'ok from client');
        assert.deepStrictEqual(calls, ['create', 'execute', 'destroy']);

        const crashing = new OpenCodeCliRuntime({
            providerFactory: () => ({
                async create() { return { workerId: 'w2' }; },
                async execute() { throw new Error('agent process exited'); },
                async destroy() {}
            })
        });
        const failed = await crashing.run({ prompt: 'boom' });
        assert.strictEqual(failed.outcome, 'failed');
        assert.strictEqual(failed.error.code, 'RUNTIME_CRASHED');
        assert.strictEqual(failed.error.retryable, true);
    });

    test('6. OpenCode adapter never spawns without a prompt', async () => {
        const adapter = new OpenCodeCliRuntime({ providerFactory: () => { throw new Error('must not be called'); } });
        await assert.rejects(() => adapter.run({}), (err) => err.code === 'RUNTIME_FAILED');
    });
});

test.describe('P2 resource coordinator', () => {
    let ctx;
    let resources;
    let task;
    test.beforeEach(() => {
        ctx = makeTempDb('p2r');
        resources = new ResourceCoordinator({ db: ctx.db, defaultTtlMs: 60000 });
        task = withUnitOfWork((repos) => {
            repos.projects.ensure({ projectId: PROJECT, name: 'P2 resources' });
            return repos.tasks.createRich({
                taskId: `task_${crypto.randomBytes(12).toString('hex')}`,
                projectId: PROJECT, ownerId: OWNER, title: 'Res', goal: 'use a model'
            });
        }, { db: ctx.db });
    });
    test.afterEach(() => ctx.cleanup());

    test('7. an exclusive resource has exactly one holder', () => {
        const first = resources.acquire({ resourceKey: 'model:local-large', holderId: 'w1', taskId: task.taskId, priority: 1 });
        assert.strictEqual(first.acquired, true);
        const second = resources.acquire({ resourceKey: 'model:local-large', holderId: 'w2', priority: 1 });
        assert.strictEqual(second.acquired, false);
        assert.strictEqual(second.heldBy, 'w1');
        assert.strictEqual(second.preemptable, false);
        resources.release(first.lease.leaseId, { holderId: 'w1' });
        assert.strictEqual(resources.acquire({ resourceKey: 'model:local-large', holderId: 'w2' }).acquired, true);
    });

    test('8. a higher-priority orchestrator step can preempt a worker lease', () => {
        resources.acquire({ resourceKey: 'gpu:0', holderId: 'worker_1', priority: 1 });
        const blocked = resources.acquire({ resourceKey: 'gpu:0', holderId: 'orchestrator', priority: 10 });
        assert.strictEqual(blocked.acquired, false);
        assert.strictEqual(blocked.preemptable, true);
        const released = resources.preempt({ resourceKey: 'gpu:0', priority: 10 });
        assert.strictEqual(released.holderId, 'worker_1');
        assert.strictEqual(resources.acquire({ resourceKey: 'gpu:0', holderId: 'orchestrator', priority: 10 }).acquired, true);
    });

    test('9. withResource always releases, even when the callback throws', async () => {
        await assert.rejects(() => resources.withResource(
            { resourceKey: 'model:x', holderId: 'w1', priority: 1 },
            async () => { throw new Error('evaluation failed'); }
        ), /evaluation failed/);
        assert.strictEqual(resources.acquire({ resourceKey: 'model:x', holderId: 'w2' }).acquired, true);
    });

    test('10. expired leases are reclaimed after a crash', () => {
        resources.acquire({ resourceKey: 'model:ttl', holderId: 'crashed', ttlMs: 10 });
        const reaped = resources.reclaimExpired({ now: new Date(Date.now() + 60000) });
        assert.strictEqual(reaped, 1);
        assert.ok(reaped >= 1);
        assert.strictEqual(resources.acquire({ resourceKey: 'model:ttl', holderId: 'alive' }).acquired, true);
    });

    test('11. model providers are pluggable and honest about what is not implemented', async () => {
        const provider = new ModelProviderAdapter({ name: 'local_stub', capabilities: { exclusive: false } });
        resources.registerProvider(provider);
        assert.strictEqual(resources.listProviders()[0].name, 'local_stub');
        const status = await provider.status();
        assert.strictEqual(status.available, false);
        const hardware = await provider.probeHardware();
        assert.strictEqual(hardware.known, false);
        assert.strictEqual(hardware.vramBytes, null);
    });
});
