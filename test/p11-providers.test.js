const test = require('node:test');
const assert = require('node:assert');
const { createDefaultUsageProviderRegistry } = require('../src/services/usage/providerRegistry');
const { createComputerUseReadOnlyProvider } = require('../src/services/usage/providers/computerUseReadOnlyProvider');
const { makeP11Env } = require('./helpers/p11Fixtures');

test.describe('P11.2 usage providers', () => {
    test('1. the three App providers are registered read-only and independent', async () => {
        const registry = createDefaultUsageProviderRegistry();
        assert.deepStrictEqual(registry.ids().sort(), ['antigravity', 'claude_code', 'freebuff']);
        for (const provider of registry.ids()) {
            const meta = registry.get(provider).describe();
            assert.strictEqual(meta.readOnly, true);
            assert.strictEqual(meta.catalogVerified, false, `${provider} catalogue must not claim verification`);
        }
    });

    test('2. a missing local export reports unavailable with a reason, not a number', async () => {
        const registry = createDefaultUsageProviderRegistry();
        const out = await registry.get('claude_code').collect({ config: {}, projectRoot: process.cwd() + '/definitely-missing' });
        assert.strictEqual(out.status, 'unavailable');
        assert.strictEqual(out.code, 'USAGE_SOURCE_MISSING');
        assert.strictEqual(out.reason, 'no_source_file');
        assert.deepStrictEqual(out.observations, []);
    });

    test('3. each provider reads its own export and keeps windows separate', async () => {
        const env = makeP11Env('p11-providers', { withSources: true });
        try {
            const claude = await env.providers.get('claude_code').collect({ projectRoot: env.root });
            assert.strictEqual(claude.status, 'ok');
            assert.strictEqual(claude.observations.length, 2);
            assert.deepStrictEqual(claude.observations.map((o) => o.quotaType).sort(), ['five_hour', 'weekly']);

            const antigravity = await env.providers.get('antigravity').collect({ projectRoot: env.root });
            assert.strictEqual(antigravity.status, 'ok');
            assert.strictEqual(antigravity.observations.length, 2);
            assert.ok(antigravity.observations.some((o) => o.modelId === 'gemini-pro'));

            const freebuff = await env.providers.get('freebuff').collect({ projectRoot: env.root });
            assert.strictEqual(freebuff.status, 'ok');
            assert.deepStrictEqual(freebuff.observations.map((o) => o.modelId).sort(), ['deepseek-slow', 'gpt-luna']);
            const luna = freebuff.observations.find((o) => o.modelId === 'gpt-luna');
            assert.strictEqual(luna.detail.cooldownHours, 5);
            assert.strictEqual(freebuff.observations.find((o) => o.modelId === 'deepseek-slow').detail.cooldownHours, 21);
        } finally {
            env.cleanup();
        }
    });

    test('4. a broken export is an error, and invalid JSON never becomes zero usage', async () => {
        const env = makeP11Env('p11-providers-bad');
        try {
            env.writeExport('freebuff.json', '{ not json');
            const collectorResult = await env.collector.collectProvider(env.owner, 'freebuff', { trigger: 'test' });
            assert.strictEqual(collectorResult.status, 'unavailable');
            assert.strictEqual(collectorResult.code, 'USAGE_SOURCE_INVALID');

            env.writeExport('freebuff.json', { models: [{ modelId: 'gpt-luna', quotaType: 'yearly', percent: 1 }] });
            const shape = await env.collector.collectProvider(env.owner, 'freebuff', { trigger: 'test' });
            assert.strictEqual(shape.status, 'error');
            assert.strictEqual(shape.code, 'USAGE_SOURCE_SHAPE');
        } finally {
            env.cleanup();
        }
    });

    test('5. the computer-use bridge is unavailable unless a read function is injected', async () => {
        const disabled = createComputerUseReadOnlyProvider();
        const out = await disabled.collect({});
        assert.strictEqual(out.status, 'unavailable');
        assert.strictEqual(out.code, 'USAGE_COMPUTER_BRIDGE_DISABLED');

        const enabled = createComputerUseReadOnlyProvider({
            allowRead: true,
            readScreen: async () => ({
                observedAt: '2026-12-04T09:00:00Z',
                observations: [{ modelId: 'gpt-luna', quotaType: 'daily', percent: 12 }]
            })
        });
        const rows = await enabled.collect({});
        assert.strictEqual(rows.status, 'ok');
        assert.strictEqual(rows.observations[0].sourceType, 'computer_use');
    });

    test('6. the bridge never invents rows when the reader returns nothing', async () => {
        const bridge = createComputerUseReadOnlyProvider({ allowRead: true, readScreen: async () => null });
        const out = await bridge.collect({});
        assert.strictEqual(out.status, 'unavailable');
        assert.strictEqual(out.code, 'USAGE_COMPUTER_BRIDGE_EMPTY');
        assert.strictEqual(out.observations.length, 0);
    });

    test('7. a provider cannot be registered as non read-only', () => {
        const registry = createDefaultUsageProviderRegistry();
        assert.throws(() => registry.register({ id: 'bad', collect: async () => ({}), readOnly: false }), /read-only/);
    });
});
