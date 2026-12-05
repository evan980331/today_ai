/**
 * P11 usage snapshot read model (dashboard API).
 *
 * Everything here is derived from stored observations; nothing is estimated.
 * Rules enforced while building views:
 * - quotas are grouped per provider + model + quota type, never added together;
 * - a quota keeps its own unit, so `12 requests` and `40 hours` stay separate;
 * - `resetInMs` comes from the reset schedule, not from an assumed progress;
 * - a reading older than the staleness window is labelled `stale` instead of
 *   being presented as current.
 *
 * The module never touches SQLite directly beyond the usage repositories and
 * never executes an App operation, so refresh is side-effect free.
 */
const crypto = require('crypto');
const { usageRepositoriesFor } = require('../../db/usageRepositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { remainingMs, computeResetAt, describeQuota } = require('./resetSchedule');
const { DEFAULT_INTERVAL_MS, DEFAULT_RETENTION_DAYS } = require('./collector');

const STALE_AFTER_MS = 30 * 60 * 1000;

function snapshotError(code, message, status = 400) {
    return Object.assign(new Error(message), { status, code });
}

class UsageSnapshotService {
    constructor({ db = null, collector, providers = null, retentionDays = DEFAULT_RETENTION_DAYS, now = () => new Date() } = {}) {
        this.db = db;
        this.collector = collector || null;
        this.providers = providers || (collector && collector.providers) || null;
        this.retentionDays = retentionDays;
        this.now = now;
    }

    _repos() { return usageRepositoriesFor(this.db || getSqliteDb()); }
    _providerMeta(providerId) {
        if (!this.providers) return { providerId, label: providerId };
        try { return this.providers.get(providerId).describe(); } catch { return { providerId, label: providerId }; }
    }

    _quotaView(snapshot, nowMs) {
        if (!snapshot) return null;
        const resetAt = snapshot.resetAt || computeResetAt({
            quotaType: snapshot.quotaType, observedAt: snapshot.observedAt
        });
        const ms = remainingMs({ resetAt, quotaType: snapshot.quotaType, observedAt: snapshot.observedAt, now: new Date(nowMs).toISOString() });
        const age = nowMs - Date.parse(snapshot.lastObservedAt || snapshot.observedAt);
        const stale = Number.isFinite(age) && age > STALE_AFTER_MS;
        return {
            modelId: snapshot.modelId,
            quotaType: snapshot.quotaType,
            quotaLabel: describeQuota(snapshot.quotaType),
            usageValue: snapshot.usageValue,
            usageUnit: snapshot.usageUnit,
            usagePercent: snapshot.usagePercent,
            remainingValue: snapshot.remainingValue,
            remainingUnit: snapshot.remainingUnit,
            resetAt: resetAt || null,
            resetType: snapshot.resetType,
            resetInMs: ms,
            accountLabel: snapshot.accountLabel,
            status: stale && snapshot.status === 'ok' ? 'stale' : snapshot.status,
            sourceType: snapshot.sourceType,
            confidence: snapshot.confidence,
            observedAt: snapshot.observedAt,
            lastObservedAt: snapshot.lastObservedAt,
            cycleKey: snapshot.cycleKey,
            detail: snapshot.detail
        };
    }

    overview(ownerId, { now = null } = {}) {
        if (!ownerId) throw snapshotError('USAGE_OWNER_REQUIRED', 'ownerId is required', 401);
        const nowMs = now ? Date.parse(now) : this.now().getTime();
        const repos = this._repos();
        const latest = repos.usageSnapshots.latestPerQuota(ownerId);
        const healthRows = new Map(repos.usageCollectorHealth.list(ownerId).map((row) => [row.providerId, row]));
        const settings = this.collector
            ? new Map(this.collector.settingsFor(ownerId).map((row) => [row.providerId, row]))
            : new Map();

        const providerIds = new Set([
            ...(this.providers ? this.providers.ids() : []),
            ...latest.map((row) => row.providerId),
            ...healthRows.keys()
        ]);

        const providers = Array.from(providerIds).sort().map((providerId) => {
            const meta = this._providerMeta(providerId);
            const rows = latest.filter((row) => row.providerId === providerId);
            const health = healthRows.get(providerId) || null;
            const setting = settings.get(providerId);
            const quotas = rows.map((row) => this._quotaView(row, nowMs)).filter(Boolean);
            const lastCollectedAt = rows.reduce((acc, row) => {
                const at = row.lastObservedAt || row.observedAt;
                return !acc || at > acc ? at : acc;
            }, null);
            const warnings = [];
            if (health && health.status === 'error') warnings.push(`採集失敗：${health.lastErrorCode || 'error'}`);
            if (health && health.status === 'unavailable') warnings.push('尚未取得可讀取的用量來源');
            if (!rows.length) warnings.push('尚無觀測資料');
            if (rows.length && quotas.every((q) => q.status === 'stale')) warnings.push('資料已過期');
            return {
                providerId,
                label: meta.label || providerId,
                description: meta.description || null,
                enabled: setting ? setting.enabled !== false : true,
                readOnly: true,
                sourceType: rows.length ? rows[0].sourceType : (meta.sourceType || null),
                confidence: rows.length ? rows[0].confidence : null,
                catalog: meta.catalog || { models: [] },
                catalogVerified: meta.catalogVerified === true,
                status: health ? health.status : (rows.length ? 'ok' : 'never_run'),
                lastCollectedAt,
                lastSuccessAt: health ? health.lastSuccessAt : null,
                consecutiveFailures: health ? health.consecutiveFailures : 0,
                quotas,
                warnings
            };
        });

        return {
            generatedAt: new Date(nowMs).toISOString(),
            retentionDays: this.retentionDays,
            collectionIntervalMs: this.collector ? this.collector.intervalMs : DEFAULT_INTERVAL_MS,
            providers,
            notices: [
                '所有數值都來自 provider 實際讀到的來源；沒有資料時顯示 unavailable，不做推估。',
                '不同 App、模型與週期的額度分開呈現，不會相加。'
            ]
        };
    }

    providersView(ownerId) {
        const overview = this.overview(ownerId);
        return { providers: overview.providers };
    }

    models(ownerId) {
        const overview = this.overview(ownerId);
        const models = [];
        for (const provider of overview.providers) {
            const groups = new Map();
            for (const quota of provider.quotas) {
                if (!groups.has(quota.modelId)) {
                    groups.set(quota.modelId, {
                        providerId: provider.providerId, providerLabel: provider.label,
                        modelId: quota.modelId, accountLabel: quota.accountLabel, quotas: []
                    });
                }
                groups.get(quota.modelId).quotas.push(quota);
            }
            models.push(...groups.values());
        }
        return { models };
    }

    history(ownerId, { days = 7, providerId = null } = {}) {
        if (!ownerId) throw snapshotError('USAGE_OWNER_REQUIRED', 'ownerId is required', 401);
        const span = Math.min(Math.max(Number.isInteger(days) ? days : 7, 1), this.retentionDays);
        const repos = this._repos();
        return {
            days: span,
            retentionDays: this.retentionDays,
            aggregates: repos.usageDailyAggregates.list(ownerId, { days: span, providerId }),
            resets: repos.usageResetEvents.list(ownerId, { days: span, providerId }),
            failures: repos.usageCollectorRuns.list(ownerId, { days: span, providerId })
                .filter((run) => run.status === 'error'),
            runs: repos.usageCollectorRuns.list(ownerId, { days: span, providerId, limit: 50 }),
            snapshots: repos.usageSnapshots.list(ownerId, { days: span, providerId, limit: 500 })
        };
    }

    health(ownerId) {
        if (!ownerId) throw snapshotError('USAGE_OWNER_REQUIRED', 'ownerId is required', 401);
        const repos = this._repos();
        const runs = repos.usageCollectorRuns.list(ownerId, { days: 1, limit: 50 });
        return {
            providers: repos.usageCollectorHealth.list(ownerId),
            recentRuns: runs,
            lastError: runs.find((run) => run.status === 'error') || null
        };
    }

    /** Manual refresh. Read-only: the collector cannot perform an App action. */
    async refresh(ownerId, providerId = null) {
        if (!this.collector) throw snapshotError('USAGE_COLLECTOR_MISSING', 'usage collector is not configured', 500);
        if (providerId) {
            const result = await this.collector.collectProvider(ownerId, providerId, { trigger: 'manual' });
            return { refreshed: true, result, overview: this.overview(ownerId) };
        }
        const result = await this.collector.collectAll(ownerId, { trigger: 'manual' });
        return { refreshed: true, result, overview: this.overview(ownerId) };
    }
}

function newRequestId() { return crypto.randomBytes(8).toString('hex'); }

module.exports = {
    UsageSnapshotService,
    snapshotError,
    newRequestId,
    STALE_AFTER_MS
};
