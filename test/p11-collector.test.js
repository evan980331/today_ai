const test = require('node:test');
const assert = require('node:assert');
const { makeP11Env } = require('./helpers/p11Fixtures');
const { UsageProviderRegistry } = require('../src/services/usage/providerRegistry');
const { UsageCollector } = require('../src/services/usage/collector');
const { UsageSnapshotService } = require('../src/services/usage/snapshotService');

test.describe('P11.3 usage collector', () => {
    test('1. every enabled provider runs independently and writes its own rows', async () => {
        const env = makeP11Env('p11-collect', { withSources: true });
        try {
            const out = await env.collector.collectAll(env.owner, { trigger: 'test' });
            const byId = new Map(out.results.map((r) => [r.providerId, r]));
            assert.strictEqual(byId.get('claude_code').status, 'ok');
            assert.strictEqual(byId.get('claude_code').snapshotsWritten, 2);
            assert.strictEqual(byId.get('antigravity').snapshotsWritten, 2);
            assert.strictEqual(byId.get('freebuff').snapshotsWritten, 2);
            assert.strictEqual(byId.get('fake').snapshotsWritten, 2);
            const rows = env.ctx.db.prepare("SELECT COUNT(*) c FROM usage_snapshots WHERE owner_id = ?").get(env.owner);
            assert.strictEqual(rows.c, 8);
        } finally {
            env.cleanup();
        }
    });

    test('2. an unchanged reading is not duplicated as new history', async () => {
        const env = makeP11Env('p11-collect-dedupe', { withSources: true });
        try {
            const first = await env.collector.collectProvider(env.owner, 'freebuff', { trigger: 'test' });
            assert.strictEqual(first.snapshotsWritten, 2);
            const second = await env.collector.collectProvider(env.owner, 'freebuff', { trigger: 'test' });
            assert.strictEqual(second.snapshotsWritten, 0);
            const count = env.ctx.db.prepare('SELECT COUNT(*) c FROM usage_snapshots WHERE provider_id = ?').get('freebuff');
            assert.strictEqual(count.c, 2);
        } finally {
            env.cleanup();
        }
    });

    test('3. a changed reading adds a row and keeps the previous period', async () => {
        const env = makeP11Env('p11-collect-change', { withSources: true });
        try {
            await env.collector.collectProvider(env.owner, 'freebuff', { trigger: 'test' });
            env.writeExport('freebuff.json', {
                observedAt: '2026-12-04T10:00:00Z',
                models: [
                    { modelId: 'gpt-luna', quotaType: 'daily', percent: 60, cooldownHours: 5, resetAt: '2026-12-05T00:00:00Z' },
                    { modelId: 'deepseek-slow', quotaType: 'daily', percent: 20, cooldownHours: 21, resetAt: '2026-12-05T00:00:00Z' }
                ]
            });
            const out = await env.collector.collectProvider(env.owner, 'freebuff', { trigger: 'test' });
            assert.strictEqual(out.snapshotsWritten, 1);
            assert.strictEqual(out.resets, 0);
            const luna = env.ctx.db.prepare("SELECT usage_percent FROM usage_snapshots WHERE provider_id='freebuff' AND model_id='gpt-luna' ORDER BY observed_at ASC").all();
            assert.deepStrictEqual(luna.map((r) => r.usage_percent), [55, 60]);
        } finally {
            env.cleanup();
        }
    });

    test('4. a new cycle creates a reset event instead of overwriting', async () => {
        const env = makeP11Env('p11-collect-reset', { withSources: true });
        try {
            await env.collector.collectProvider(env.owner, 'claude_code', { trigger: 'test' });
            env.writeExport('claude_code.json', {
                observedAt: '2026-12-08T00:05:00Z',
                quotas: [
                    { quotaType: 'weekly', used: 2, limit: 100, unit: 'percent', resetAt: '2026-12-15T00:00:00Z', resetType: 'weekly' },
                    { quotaType: 'five_hour', used: 0, limit: 100, unit: 'percent', resetAt: '2026-12-08T05:00:00Z', resetType: 'rolling' }
                ]
            });
            const out = await env.collector.collectProvider(env.owner, 'claude_code', { trigger: 'test' });
            assert.strictEqual(out.resets, 2);
            const resets = env.ctx.db.prepare('SELECT * FROM usage_reset_events WHERE owner_id = ?').all(env.owner);
            assert.strictEqual(resets.length, 2);
            assert.ok(resets.every((r) => r.previous_cycle_key && r.new_cycle_key !== r.previous_cycle_key));
            const total = env.ctx.db.prepare("SELECT COUNT(*) c FROM usage_snapshots WHERE provider_id='claude_code'").get();
            assert.strictEqual(total.c, 4);
        } finally {
            env.cleanup();
        }
    });

    test('5. data older than seven days is pruned; provider settings survive', async () => {
        const env = makeP11Env('p11-collect-retention', { withSources: true });
        try {
            await env.collector.collectProvider(env.owner, 'freebuff', { trigger: 'test' });
            env.collector.setProvider(env.owner, 'freebuff', { enabled: true, config: { sourcePath: 'data/usage-imports/freebuff.json' } });
            const old = new Date(Date.now() - 9 * 24 * 60 * 60 * 1000).toISOString();
            env.ctx.db.prepare(`
                INSERT INTO usage_snapshots (snapshot_id, owner_id, provider_id, model_id, quota_type, usage_value,
                  usage_unit, observed_at, last_observed_at, source_type, confidence, status, cycle_key, created_at)
                VALUES ('usg_old', ?, 'freebuff', 'gpt-luna', 'daily', 5, 'percent', ?, ?, 'fake', 'low', 'ok', 'daily|old', ?)
            `).run(env.owner, old, old, old);
            const pruned = env.collector.prune(env.owner);
            assert.ok(pruned.snapshots >= 1);
            const oldRow = env.ctx.db.prepare("SELECT * FROM usage_snapshots WHERE snapshot_id='usg_old'").get();
            assert.strictEqual(oldRow, undefined);
            const provider = env.ctx.db.prepare("SELECT * FROM usage_providers WHERE owner_id=? AND provider_id='freebuff'").get(env.owner);
            assert.ok(provider, 'provider configuration must survive retention');
        } finally {
            env.cleanup();
        }
    });

    test('6. a provider that throws is retried once and then reported as a failure', async () => {
        const env = makeP11Env('p11-collect-fail');
        const calls = [];
        const registry = new UsageProviderRegistry({
            providers: [{
                id: 'flaky', label: 'Flaky', readOnly: true,
                async collect() {
                    calls.push(1);
                    if (calls.length === 1) throw Object.assign(new Error('boom'), { code: 'USAGE_SOURCE_IO' });
                    return { status: 'ok', observations: [{ modelId: 'm', quotaType: 'daily', percent: 1 }] };
                }
            }]
        });
        const collector = new UsageCollector({ db: env.ctx.db, providers: registry, projectRoot: env.root, logger: null });
        try {
            const out = await collector.collectProvider(env.owner, 'flaky', { trigger: 'test' });
            assert.strictEqual(calls.length, 2);
            assert.strictEqual(out.status, 'ok');
            assert.strictEqual(out.snapshotsWritten, 1);
        } finally {
            collector.stop();
            env.cleanup();
        }
    });

    test('7. a permanently crashing provider records health failures and a run log', async () => {
        const env = makeP11Env('p11-collect-crash');
        const registry = new UsageProviderRegistry({
            providers: [{
                id: 'crashy', label: 'Crashy', readOnly: true,
                async collect() { throw new Error('always down'); }
            }]
        });
        const collector = new UsageCollector({ db: env.ctx.db, providers: registry, projectRoot: env.root, logger: null });
        try {
            const out = await collector.collectProvider(env.owner, 'crashy', { trigger: 'test' });
            assert.strictEqual(out.status, 'error');
            assert.strictEqual(out.code, 'USAGE_PROVIDER_CRASHED');
            const health = env.ctx.db.prepare("SELECT * FROM usage_collector_health WHERE provider_id='crashy'").get();
            assert.strictEqual(health.status, 'error');
            assert.strictEqual(health.consecutive_failures, 1);
            const runs = env.ctx.db.prepare("SELECT * FROM usage_collector_runs WHERE provider_id='crashy'").all();
            assert.strictEqual(runs.length, 1);
            assert.strictEqual(runs[0].status, 'error');
        } finally {
            collector.stop();
            env.cleanup();
        }
    });

    test('8. a disabled provider is skipped but keeps its history', async () => {
        const env = makeP11Env('p11-collect-disabled', { withSources: true });
        try {
            await env.collector.collectProvider(env.owner, 'freebuff', { trigger: 'test' });
            env.collector.setProvider(env.owner, 'freebuff', { enabled: false, config: {} });
            const out = await env.collector.collectProvider(env.owner, 'freebuff', { trigger: 'manual' });
            assert.strictEqual(out.skipped, true);
            assert.strictEqual(out.reason, 'provider_disabled');
            const count = env.ctx.db.prepare("SELECT COUNT(*) c FROM usage_snapshots WHERE provider_id='freebuff'").get();
            assert.strictEqual(count.c, 2);
        } finally {
            env.cleanup();
        }
    });

    test('9. provider config refuses credential-shaped keys', async () => {
        const env = makeP11Env('p11-collect-config');
        try {
            const saved = env.collector.setProvider(env.owner, 'freebuff', {
                enabled: true,
                config: { sourcePath: 'x.json', apiToken: 'secret', cookie: 'a=b' }
            });
            assert.deepStrictEqual(saved.config, { sourcePath: 'x.json' });
        } finally {
            env.cleanup();
        }
    });

    test('10. refreshing one provider never touches another provider', async () => {
        const env = makeP11Env('p11-collect-isolated', { withSources: true });
        try {
            await env.collector.collectAll(env.owner, { trigger: 'test' });
            const before = env.ctx.db.prepare("SELECT COUNT(*) c FROM usage_snapshots WHERE provider_id='antigravity'").get().c;
            await env.collector.collectProvider(env.owner, 'freebuff', { trigger: 'manual' });
            const after = env.ctx.db.prepare("SELECT COUNT(*) c FROM usage_snapshots WHERE provider_id='antigravity'").get().c;
            assert.strictEqual(after, before);
        } finally {
            env.cleanup();
        }
    });
});
