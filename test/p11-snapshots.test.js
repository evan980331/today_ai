const test = require('node:test');
const assert = require('node:assert');
const { makeP11Env } = require('./helpers/p11Fixtures');
const { UsageSnapshotService } = require('../src/services/usage/snapshotService');

async function seededEnv(label) {
    const env = makeP11Env(label, { withSources: true });
    await env.collector.collectAll(env.owner, { trigger: 'test' });
    return env;
}

test.describe('P11.4 usage read models', () => {
    test('1. overview groups quotas per provider and never sums them', async () => {
        const env = await seededEnv('p11-snap-overview');
        try {
            const overview = env.snapshots.overview(env.owner);
            assert.strictEqual(overview.retentionDays, 7);
            const claude = overview.providers.find((p) => p.providerId === 'claude_code');
            assert.strictEqual(claude.quotas.length, 2);
            const weekly = claude.quotas.find((q) => q.quotaType === 'weekly');
            const five = claude.quotas.find((q) => q.quotaType === 'five_hour');
            assert.strictEqual(weekly.usagePercent, 42);
            assert.strictEqual(five.usagePercent, 30);
            assert.notStrictEqual(weekly.quotaType, five.quotaType);
            // There is deliberately no "total usage" field to add them into.
            assert.strictEqual(claude.total, undefined);
            assert.strictEqual(overview.providers.find((p) => p.providerId === 'freebuff').quotas.length, 2);
        } finally {
            env.cleanup();
        }
    });

    test('2. freebuff models stay separate with their own cooldown detail', async () => {
        const env = await seededEnv('p11-snap-models');
        try {
            const models = env.snapshots.models(env.owner).models.filter((m) => m.providerId === 'freebuff');
            assert.deepStrictEqual(models.map((m) => m.modelId).sort(), ['deepseek-slow', 'gpt-luna']);
            for (const model of models) {
                assert.strictEqual(model.quotas.length, 1, 'one quota per model here');
            }
            assert.strictEqual(models.find((m) => m.modelId === 'gpt-luna').quotas[0].detail.cooldownHours, 5);
        } finally {
            env.cleanup();
        }
    });

    test('3. reset countdown comes from the schedule and a past reset is zero', async () => {
        const env = await seededEnv('p11-snap-reset');
        try {
            const overview = env.snapshots.overview(env.owner);
            const weekly = overview.providers
                .find((p) => p.providerId === 'claude_code').quotas.find((q) => q.quotaType === 'weekly');
            assert.strictEqual(typeof weekly.resetInMs, 'number');
            assert.ok(weekly.resetInMs >= 0);
            const future = new UsageSnapshotService({
                db: env.ctx.db, collector: env.collector, providers: env.providers,
                now: () => new Date('2027-01-01T00:00:00Z')
            });
            const later = future.overview(env.owner)
                .providers.find((p) => p.providerId === 'claude_code').quotas.find((q) => q.quotaType === 'weekly');
            assert.strictEqual(later.resetInMs, 0);
            assert.strictEqual(later.status, 'stale');
        } finally {
            env.cleanup();
        }
    });

    test('4. a provider with no source is reported unavailable with a warning and no rows', async () => {
        const env = makeP11Env('p11-snap-empty');
        try {
            await env.collector.collectProvider(env.owner, 'claude_code', { trigger: 'test' });
            const claude = env.snapshots.overview(env.owner).providers.find((p) => p.providerId === 'claude_code');
            assert.strictEqual(claude.status, 'unavailable');
            assert.strictEqual(claude.quotas.length, 0);
            assert.ok(claude.warnings.some((w) => w.includes('尚未取得')));
        } finally {
            env.cleanup();
        }
    });

    test('5. history exposes seven-day aggregates, resets and failures', async () => {
        const env = await seededEnv('p11-snap-history');
        try {
            env.writeExport('freebuff.json', {
                models: [
                    { modelId: 'gpt-luna', quotaType: 'daily', percent: 61, resetAt: '2026-12-06T00:00:00Z' },
                    { modelId: 'deepseek-slow', quotaType: 'daily', percent: 20, resetAt: '2026-12-06T00:00:00Z' }
                ]
            });
            await env.collector.collectProvider(env.owner, 'freebuff', { trigger: 'test' });
            const history = env.snapshots.history(env.owner);
            assert.strictEqual(history.days, 7);
            assert.ok(history.aggregates.length >= 2);
            assert.ok(history.resets.length >= 1);
            assert.ok(Array.isArray(history.failures));
            assert.ok(history.runs.length >= 1);
            // The seeded export and the new reading can fall on different days,
            // so the 61 may be the max of its own day row rather than the first.
            const lunaDays = history.aggregates.filter((a) => a.providerId === 'freebuff' && a.modelId === 'gpt-luna');
            assert.ok(lunaDays.length >= 1);
            assert.strictEqual(Math.max(...lunaDays.map((a) => a.maxUsageValue)), 61);
            assert.ok(lunaDays.every((a) => a.usageUnit === 'percent'));
        } finally {
            env.cleanup();
        }
    });

    test('6. history is clamped to the retention window', async () => {
        const env = await seededEnv('p11-snap-clamp');
        try {
            assert.strictEqual(env.snapshots.history(env.owner, { days: 400 }).days, 7);
            assert.strictEqual(env.snapshots.history(env.owner, { days: 0 }).days, 1);
        } finally {
            env.cleanup();
        }
    });

    test('7. health lists per-provider collector state', async () => {
        const env = await seededEnv('p11-snap-health');
        try {
            const health = env.snapshots.health(env.owner);
            const ids = health.providers.map((p) => p.providerId).sort();
            assert.ok(ids.includes('claude_code'));
            assert.ok(health.providers.every((p) => p.lastRunAt));
        } finally {
            env.cleanup();
        }
    });
});
