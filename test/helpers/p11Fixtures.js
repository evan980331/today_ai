// Shared P11 fixture: isolated DB, temp project root with optional usage export
// files, an owner pair, and a fully wired usage service graph (fake + local file
// providers only — no real App is ever contacted).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { makeTempDb } = require('./p15TestDb');
const { UsageProviderRegistry, createDefaultUsageProviderRegistry } = require('../../src/services/usage/providerRegistry');
const { createFakeUsageProvider } = require('../../src/services/usage/providers/fakeUsageProvider');
const { UsageCollector } = require('../../src/services/usage/collector');
const { UsageSnapshotService } = require('../../src/services/usage/snapshotService');

const OWNER = 'owner_p11';
const OTHER = 'owner_p11_other';

function writeExport(root, fileName, payload) {
    const dir = path.join(root, 'data', 'usage-imports');
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, fileName);
    fs.writeFileSync(file, typeof payload === 'string' ? payload : JSON.stringify(payload, null, 2));
    return file;
}

function makeP11Env(label = 'p11', { withSources = false } = {}) {
    const ctx = makeTempDb(label);
    const root = fs.mkdtempSync(path.join(os.tmpdir(), `${label}-usage-`));
    if (withSources) {
        writeExport(root, 'claude_code.json', {
            accountLabel: 'work',
            observedAt: '2026-12-04T09:00:00.000Z',
            plan: 'max',
            quotas: [
                { quotaType: 'weekly', used: 42, limit: 100, unit: 'percent', resetAt: '2026-12-08T00:00:00.000Z', resetType: 'weekly' },
                { quotaType: 'five_hour', used: 30, limit: 100, unit: 'percent', resetAt: '2026-12-04T13:00:00.000Z', resetType: 'rolling' }
            ]
        });
        writeExport(root, 'antigravity.json', {
            observedAt: '2026-12-04T09:00:00.000Z',
            quotas: [
                { modelId: 'account', quotaType: 'weekly', used: 10, limit: 50, unit: 'credits', resetAt: '2026-12-09T00:00:00.000Z' },
                { modelId: 'gemini-pro', quotaType: 'weekly', percent: 25, unit: 'percent', resetAt: '2026-12-09T00:00:00.000Z' }
            ]
        });
        writeExport(root, 'freebuff.json', {
            observedAt: '2026-12-04T09:00:00.000Z',
            models: [
                { modelId: 'gpt-luna', quotaType: 'daily', percent: 55, cooldownHours: 5, resetAt: '2026-12-05T00:00:00.000Z' },
                { modelId: 'deepseek-slow', quotaType: 'daily', percent: 20, cooldownHours: 21, resetAt: '2026-12-05T00:00:00.000Z' }
            ]
        });
    }
    const providers = createDefaultUsageProviderRegistry();
    const fake = createFakeUsageProvider();
    providers.register(fake);
    const collector = new UsageCollector({ db: ctx.db, providers, projectRoot: root, logger: null });
    const snapshots = new UsageSnapshotService({ db: ctx.db, collector, providers, retentionDays: 7 });
    return {
        ctx, root, providers, fake, collector, snapshots, owner: OWNER, other: OTHER,
        writeExport: (name, payload) => writeExport(root, name, payload),
        cleanup() {
            collector.stop();
            ctx.cleanup();
            try { fs.rmSync(root, { recursive: true, force: true }); } catch { /* windows lock */ }
        }
    };
}

module.exports = { makeP11Env, writeExport, OWNER, OTHER, UsageProviderRegistry };
