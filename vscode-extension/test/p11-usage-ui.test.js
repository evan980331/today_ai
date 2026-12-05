// P11 — Usage tab: provider status, quota overview, refresh and toggles.
const test = require('node:test');
const assert = require('node:assert');
const { CometController } = require('../src/controller');
const { validateMessage } = require('../src/messages');

function makeStore() {
    const map = new Map();
    return { get: (k, d) => (map.has(k) ? map.get(k) : d), update: async (k, v) => { map.set(k, v); }, delete: async (k) => { map.delete(k); } };
}

function makeHost() {
    return {
        workspace: {
            name: 'demo', workspaceFolders: [],
            getConfiguration: () => ({
                get: (k, d) => (k === 'coreUrl' ? 'http://127.0.0.1:3000' : (k === 'refreshIntervalSeconds' ? 0 : d)),
                update: async () => {}
            })
        },
        window: {
            showWarningMessage: async () => '取消',
            showErrorMessage: () => {}, showInformationMessage: () => {},
            showInputBox: async () => null, showQuickPick: async (items) => items[0]
        },
        Uri: { parse: (v) => ({ value: v }) },
        ConfigurationTarget: { Global: 1 }
    };
}

const OVERVIEW = {
    generatedAt: '2026-12-04T10:00:00Z',
    retentionDays: 7,
    providers: [
        {
            providerId: 'claude_code', label: 'Claude Code', enabled: true, status: 'ok',
            sourceType: 'manual_import', confidence: 'medium', lastCollectedAt: '2026-12-04T09:55:00Z',
            catalogVerified: false, warnings: [],
            quotas: [
                { modelId: 'account', quotaType: 'weekly', quotaLabel: '每週', usageValue: 42, usageUnit: 'percent', usagePercent: 42, remainingValue: 58, resetAt: '2026-12-08T00:00:00Z', resetInMs: 3600000, status: 'ok', sourceType: 'manual_import', confidence: 'medium', observedAt: '2026-12-04T09:00:00Z' },
                { modelId: 'account', quotaType: 'five_hour', quotaLabel: '5 小時', usageValue: 30, usageUnit: 'percent', usagePercent: 30, resetAt: '2026-12-04T13:00:00Z', resetInMs: 600000, status: 'ok' }
            ]
        },
        { providerId: 'freebuff', label: 'Freebuff', enabled: false, status: 'unavailable', quotas: [], warnings: ['尚未取得可讀取的用量來源'] }
    ]
};

function makeClient() {
    const calls = [];
    return {
        calls, setCookie() {}, setBaseUrl() {},
        async usageOverview() { calls.push(['usageOverview']); return OVERVIEW; },
        async usageHistory(days) { calls.push(['usageHistory', days]); return { days, aggregates: [], resets: [{ providerId: 'freebuff', modelId: 'gpt-luna', quotaType: 'daily', detectedAt: '2026-12-04T00:00:00Z' }], failures: [] }; },
        async usageHealth() { calls.push(['usageHealth']); return { providers: [{ providerId: 'claude_code', status: 'ok' }] }; },
        async refreshUsageProvider(id) { calls.push(['refreshUsageProvider', id]); return { refreshed: true }; },
        async setUsageProvider(id, body) { calls.push(['setUsageProvider', id, body.enabled]); return { provider: { providerId: id, enabled: body.enabled } }; }
    };
}

function makeController({ client = makeClient() } = {}) {
    const controller = new CometController({
        context: { secrets: makeStore(), workspaceState: makeStore(), globalState: makeStore() },
        host: makeHost(), clientFactory: () => client
    });
    controller.connected = true;
    controller.client = client;
    const posted = [];
    controller.setProviders({ sidebar: { postMessage: (message) => posted.push(message) } });
    return { controller, client, posted };
}

test('1. usage messages are allowlisted and provider ids are bounded', () => {
    assert.deepStrictEqual(validateMessage({ type: 'usage/refresh' }), { type: 'usage/refresh', providerId: null });
    assert.deepStrictEqual(validateMessage({ type: 'usage/refresh', providerId: 'claude_code' }), { type: 'usage/refresh', providerId: 'claude_code' });
    assert.strictEqual(validateMessage({ type: 'usage/refresh', providerId: '../etc/passwd' }), null);
    assert.deepStrictEqual(validateMessage({ type: 'usage/provider', providerId: 'freebuff', enabled: false }), { type: 'usage/provider', providerId: 'freebuff', enabled: false });
    assert.strictEqual(validateMessage({ type: 'usage/provider', providerId: 'freebuff', enabled: 'no' }), null);
    assert.strictEqual(validateMessage({ type: 'usage/provider', providerId: 'Freebuff', enabled: true }), null);
});

test('2. refresh loads overview, seven-day history and health into state', async () => {
    const { controller } = makeController();
    await controller.refreshUsage({ silent: false });
    const usage = controller.buildState().usage;
    assert.strictEqual(usage.overview.retentionDays, 7);
    assert.strictEqual(usage.overview.providers.length, 2);
    assert.strictEqual(usage.history.days, 7);
    assert.strictEqual(usage.history.resets.length, 1);
    assert.strictEqual(usage.health.providers[0].providerId, 'claude_code');
    // Quotas stay separated per window; no merged total is created.
    assert.strictEqual(usage.overview.providers[0].quotas.length, 2);
    assert.strictEqual(usage.overview.providers[0].total, undefined);
});

test('3. manual refresh targets one provider and never sends an App action', async () => {
    const { controller, client } = makeController();
    await controller.refreshUsageProvider('freebuff');
    assert.ok(client.calls.some(([name, id]) => name === 'refreshUsageProvider' && id === 'freebuff'));
    assert.deepStrictEqual(
        client.calls.map(([name]) => name).filter((name) => name !== 'usageOverview' && name !== 'usageHistory' && name !== 'usageHealth'),
        ['refreshUsageProvider']
    );
    assert.match(controller.notice.text, /freebuff/);
});

test('4. enabling and disabling a provider uses the PATCH endpoint', async () => {
    const { controller, client } = makeController();
    await controller.setUsageProviderEnabled('freebuff', true);
    await controller.setUsageProviderEnabled('freebuff', false);
    const toggles = client.calls.filter(([name]) => name === 'setUsageProvider').map(([, , enabled]) => enabled);
    assert.deepStrictEqual(toggles, [true, false]);
});

test('5. clearing state removes usage data on sign-out', () => {
    const { controller } = makeController();
    controller.usageOverview = OVERVIEW;
    controller._clearMcpState();
    assert.strictEqual(controller.usageOverview, null);
    assert.strictEqual(controller.usageHistory, null);
});
