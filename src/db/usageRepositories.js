/**
 * P11 usage monitoring repositories (SQLite).
 *
 * All usage SQL lives here. Providers never touch SQLite directly; the collector
 * and services go through these repositories (or the Unit of Work), so owner
 * scoping and retention stay in one place.
 */
const crypto = require('crypto');
const { getSqliteDb } = require('./sqliteDb');

const QUOTA_TYPES = ['five_hour', 'daily', 'weekly', 'monthly', 'session', 'unknown'];

function nowIso() { return new Date().toISOString(); }
function newId(prefix) { return `${prefix}_${crypto.randomBytes(12).toString('hex')}`; }
function safeJson(value, fallback) {
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'object') return value;
    try {
        const parsed = JSON.parse(value);
        return parsed === null || parsed === undefined ? fallback : parsed;
    } catch { return fallback; }
}

class UsageProviderRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    _map(row) {
        if (!row) return null;
        return {
            ownerId: row.owner_id,
            providerId: row.provider_id,
            enabled: !!row.enabled,
            config: safeJson(row.config_json, {}),
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    get(ownerId, providerId) {
        return this._map(this._db().prepare('SELECT * FROM usage_providers WHERE owner_id = ? AND provider_id = ?')
            .get(ownerId, providerId));
    }

    list(ownerId) {
        return this._db().prepare('SELECT * FROM usage_providers WHERE owner_id = ? ORDER BY provider_id ASC')
            .all(ownerId).map((row) => this._map(row));
    }

    /** Upsert one provider setting. Config is a non-secret JSON object. */
    set({ ownerId, providerId, enabled = true, config = {} }) {
        const now = nowIso();
        this._db().prepare(`
            INSERT INTO usage_providers (owner_id, provider_id, enabled, config_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?)
            ON CONFLICT(owner_id, provider_id) DO UPDATE SET
              enabled = excluded.enabled,
              config_json = excluded.config_json,
              updated_at = excluded.updated_at
        `).run(ownerId, providerId, enabled ? 1 : 0, JSON.stringify(config || {}), now, now);
        return this.get(ownerId, providerId);
    }
}

class UsageSnapshotRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    _map(row) {
        if (!row) return null;
        return {
            snapshotId: row.snapshot_id,
            ownerId: row.owner_id,
            providerId: row.provider_id,
            accountLabel: row.account_label,
            modelId: row.model_id,
            quotaType: row.quota_type,
            usageValue: row.usage_value,
            usageUnit: row.usage_unit,
            usagePercent: row.usage_percent,
            remainingValue: row.remaining_value,
            remainingUnit: row.remaining_unit,
            resetAt: row.reset_at,
            resetType: row.reset_type,
            observedAt: row.observed_at,
            lastObservedAt: row.last_observed_at,
            sourceType: row.source_type,
            confidence: row.confidence,
            status: row.status,
            cycleKey: row.cycle_key,
            detail: safeJson(row.detail_json, {}),
            createdAt: row.created_at
        };
    }

    create(observation) {
        const snapshotId = newId('usg');
        const now = observation.observedAt || nowIso();
        this._db().prepare(`
            INSERT INTO usage_snapshots
              (snapshot_id, owner_id, provider_id, account_label, model_id, quota_type,
               usage_value, usage_unit, usage_percent, remaining_value, remaining_unit,
               reset_at, reset_type, observed_at, last_observed_at, source_type, confidence,
               status, cycle_key, detail_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            snapshotId, observation.ownerId, observation.providerId,
            observation.accountLabel || null, observation.modelId, observation.quotaType,
            observation.usageValue, observation.usageUnit || 'unknown',
            observation.usagePercent, observation.remainingValue, observation.remainingUnit || null,
            observation.resetAt || null, observation.resetType || 'unknown',
            now, now, observation.sourceType, observation.confidence || 'unknown',
            observation.status || 'ok', observation.cycleKey, JSON.stringify(observation.detail || {}), now
        );
        return this.get(snapshotId);
    }

    get(snapshotId) {
        return this._map(this._db().prepare('SELECT * FROM usage_snapshots WHERE snapshot_id = ?').get(snapshotId));
    }

    latestFor(ownerId, { providerId = null, modelId = null, quotaType = null } = {}) {
        const where = ['owner_id = ?'];
        const params = [ownerId];
        if (providerId) { where.push('provider_id = ?'); params.push(providerId); }
        if (modelId) { where.push('model_id = ?'); params.push(modelId); }
        if (quotaType) { where.push('quota_type = ?'); params.push(quotaType); }
        return this._map(this._db().prepare(
            `SELECT * FROM usage_snapshots WHERE ${where.join(' AND ')} ORDER BY observed_at DESC, rowid DESC LIMIT 1`
        ).get(...params));
    }

    /** Every latest row per provider+model+quota for one owner. */
    latestPerQuota(ownerId) {
        const rows = this._db().prepare(`
            SELECT s.* FROM usage_snapshots s
            JOIN (
                SELECT provider_id, model_id, quota_type, MAX(observed_at) AS observed_at
                  FROM usage_snapshots WHERE owner_id = ?
                 GROUP BY provider_id, model_id, quota_type
            ) latest
              ON latest.provider_id = s.provider_id
             AND latest.model_id = s.model_id
             AND latest.quota_type = s.quota_type
             AND latest.observed_at = s.observed_at
            WHERE s.owner_id = ?
            ORDER BY s.provider_id ASC, s.model_id ASC, s.quota_type ASC
        `).all(ownerId, ownerId);
        return rows.map((row) => this._map(row));
    }

    touch(snapshotId, observedAt = nowIso()) {
        this._db().prepare('UPDATE usage_snapshots SET last_observed_at = ? WHERE snapshot_id = ?')
            .run(observedAt, snapshotId);
        return this.get(snapshotId);
    }

    list(ownerId, { providerId = null, days = 7, limit = 500 } = {}) {
        const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const where = ['owner_id = ?', 'observed_at >= ?'];
        const params = [ownerId, since];
        if (providerId) { where.push('provider_id = ?'); params.push(providerId); }
        params.push(Math.min(Math.max(limit, 1), 2000));
        return this._db().prepare(
            `SELECT * FROM usage_snapshots WHERE ${where.join(' AND ')} ORDER BY observed_at DESC LIMIT ?`
        ).all(...params).map((row) => this._map(row));
    }

    /** Retention: removes observations older than the seven-day window. */
    prune(ownerId, { days = 7 } = {}) {
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const res = this._db().prepare('DELETE FROM usage_snapshots WHERE owner_id = ? AND observed_at < ?')
            .run(ownerId, cutoff);
        return res.changes || 0;
    }
}

class UsageResetEventRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    _map(row) {
        if (!row) return null;
        return {
            resetId: row.reset_id,
            ownerId: row.owner_id,
            providerId: row.provider_id,
            modelId: row.model_id,
            quotaType: row.quota_type,
            previousCycleKey: row.previous_cycle_key,
            newCycleKey: row.new_cycle_key,
            resetAt: row.reset_at,
            detectedAt: row.detected_at,
            sourceType: row.source_type
        };
    }

    create({ ownerId, providerId, modelId, quotaType, previousCycleKey = null, newCycleKey, resetAt = null, detectedAt = null, sourceType }) {
        const resetId = newId('urs');
        const now = detectedAt || nowIso();
        this._db().prepare(`
            INSERT INTO usage_reset_events
              (reset_id, owner_id, provider_id, model_id, quota_type, previous_cycle_key,
               new_cycle_key, reset_at, detected_at, source_type)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(resetId, ownerId, providerId, modelId, quotaType, previousCycleKey,
            newCycleKey, resetAt, now, sourceType);
        return this.get(resetId);
    }

    get(resetId) {
        return this._map(this._db().prepare('SELECT * FROM usage_reset_events WHERE reset_id = ?').get(resetId));
    }

    list(ownerId, { days = 7, providerId = null, limit = 200 } = {}) {
        const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const where = ['owner_id = ?', 'detected_at >= ?'];
        const params = [ownerId, since];
        if (providerId) { where.push('provider_id = ?'); params.push(providerId); }
        params.push(Math.min(Math.max(limit, 1), 500));
        return this._db().prepare(
            `SELECT * FROM usage_reset_events WHERE ${where.join(' AND ')} ORDER BY detected_at DESC LIMIT ?`
        ).all(...params).map((row) => this._map(row));
    }

    prune(ownerId, { days = 7 } = {}) {
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const res = this._db().prepare('DELETE FROM usage_reset_events WHERE owner_id = ? AND detected_at < ?')
            .run(ownerId, cutoff);
        return res.changes || 0;
    }
}

class UsageDailyAggregateRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    _map(row) {
        if (!row) return null;
        return {
            ownerId: row.owner_id,
            providerId: row.provider_id,
            modelId: row.model_id,
            quotaType: row.quota_type,
            day: row.day,
            maxUsageValue: row.max_usage_value,
            lastUsageValue: row.last_usage_value,
            usageUnit: row.usage_unit,
            samples: row.samples,
            updatedAt: row.updated_at
        };
    }

    /** Upsert one day's rollup. Values are per model+quota, never summed across. */
    upsert({ ownerId, providerId, modelId, quotaType, day, usageValue = null, usageUnit = 'unknown' }) {
        const now = nowIso();
        const current = this._db().prepare(`
            SELECT * FROM usage_daily_aggregates
             WHERE owner_id = ? AND provider_id = ? AND model_id = ? AND quota_type = ? AND day = ?
        `).get(ownerId, providerId, modelId, quotaType, day);
        const hasValue = typeof usageValue === 'number' && Number.isFinite(usageValue);
        const max = hasValue
            ? (typeof current?.max_usage_value === 'number' ? Math.max(current.max_usage_value, usageValue) : usageValue)
            : (current?.max_usage_value ?? null);
        const last = hasValue ? usageValue : (current?.last_usage_value ?? null);
        this._db().prepare(`
            INSERT INTO usage_daily_aggregates
              (owner_id, provider_id, model_id, quota_type, day, max_usage_value, last_usage_value,
               usage_unit, samples, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?)
            ON CONFLICT(owner_id, provider_id, model_id, quota_type, day) DO UPDATE SET
              max_usage_value = excluded.max_usage_value,
              last_usage_value = excluded.last_usage_value,
              usage_unit = excluded.usage_unit,
              samples = usage_daily_aggregates.samples + 1,
              updated_at = excluded.updated_at
        `).run(ownerId, providerId, modelId, quotaType, day, max, last, usageUnit, now);
        return this._map(this._db().prepare(`
            SELECT * FROM usage_daily_aggregates
             WHERE owner_id = ? AND provider_id = ? AND model_id = ? AND quota_type = ? AND day = ?
        `).get(ownerId, providerId, modelId, quotaType, day));
    }

    list(ownerId, { days = 7, providerId = null, modelId = null } = {}) {
        const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const where = ['owner_id = ?', 'day >= ?'];
        const params = [ownerId, since];
        if (providerId) { where.push('provider_id = ?'); params.push(providerId); }
        if (modelId) { where.push('model_id = ?'); params.push(modelId); }
        return this._db().prepare(
            `SELECT * FROM usage_daily_aggregates WHERE ${where.join(' AND ')} ORDER BY day ASC, provider_id ASC`
        ).all(...params).map((row) => this._map(row));
    }

    prune(ownerId, { days = 7 } = {}) {
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
        const res = this._db().prepare('DELETE FROM usage_daily_aggregates WHERE owner_id = ? AND day < ?')
            .run(ownerId, cutoff);
        return res.changes || 0;
    }
}

class UsageCollectorHealthRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    _map(row) {
        if (!row) return null;
        return {
            ownerId: row.owner_id,
            providerId: row.provider_id,
            status: row.status,
            lastRunAt: row.last_run_at,
            lastSuccessAt: row.last_success_at,
            consecutiveFailures: row.consecutive_failures,
            lastErrorCode: row.last_error_code,
            lastErrorMessage: row.last_error_message,
            updatedAt: row.updated_at
        };
    }

    get(ownerId, providerId) {
        return this._map(this._db().prepare('SELECT * FROM usage_collector_health WHERE owner_id = ? AND provider_id = ?')
            .get(ownerId, providerId));
    }

    list(ownerId) {
        return this._db().prepare('SELECT * FROM usage_collector_health WHERE owner_id = ? ORDER BY provider_id ASC')
            .all(ownerId).map((row) => this._map(row));
    }

    record({ ownerId, providerId, status, errorCode = null, errorMessage = null, ok = false }) {
        const now = nowIso();
        const current = this.get(ownerId, providerId);
        const failures = ok ? 0 : (current ? current.consecutiveFailures + 1 : 1);
        this._db().prepare(`
            INSERT INTO usage_collector_health
              (owner_id, provider_id, status, last_run_at, last_success_at, consecutive_failures,
               last_error_code, last_error_message, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(owner_id, provider_id) DO UPDATE SET
              status = excluded.status,
              last_run_at = excluded.last_run_at,
              last_success_at = COALESCE(excluded.last_success_at, usage_collector_health.last_success_at),
              consecutive_failures = excluded.consecutive_failures,
              last_error_code = excluded.last_error_code,
              last_error_message = excluded.last_error_message,
              updated_at = excluded.updated_at
        `).run(ownerId, providerId, status, now, ok ? now : null, failures,
            errorCode, errorMessage ? String(errorMessage).slice(0, 500) : null, now);
        return this.get(ownerId, providerId);
    }
}

class UsageCollectorRunRepository {
    constructor(db = null) { this.db = db; }
    _db() { return this.db || getSqliteDb(); }

    _map(row) {
        if (!row) return null;
        return {
            runId: row.run_id,
            ownerId: row.owner_id,
            providerId: row.provider_id,
            trigger: row.trigger,
            status: row.status,
            startedAt: row.started_at,
            finishedAt: row.finished_at,
            snapshotsWritten: row.snapshots_written,
            errorCode: row.error_code,
            errorMessage: row.error_message
        };
    }

    create({ ownerId, providerId, trigger = 'schedule', status, startedAt, finishedAt, snapshotsWritten = 0, errorCode = null, errorMessage = null }) {
        const runId = newId('urun');
        this._db().prepare(`
            INSERT INTO usage_collector_runs
              (run_id, owner_id, provider_id, trigger, status, started_at, finished_at,
               snapshots_written, error_code, error_message)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(runId, ownerId, providerId, trigger, status, startedAt, finishedAt,
            snapshotsWritten, errorCode, errorMessage ? String(errorMessage).slice(0, 500) : null);
        return this.get(runId);
    }

    get(runId) {
        return this._map(this._db().prepare('SELECT * FROM usage_collector_runs WHERE run_id = ?').get(runId));
    }

    list(ownerId, { days = 7, providerId = null, limit = 100 } = {}) {
        const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const where = ['owner_id = ?', 'started_at >= ?'];
        const params = [ownerId, since];
        if (providerId) { where.push('provider_id = ?'); params.push(providerId); }
        params.push(Math.min(Math.max(limit, 1), 500));
        return this._db().prepare(
            `SELECT * FROM usage_collector_runs WHERE ${where.join(' AND ')} ORDER BY started_at DESC LIMIT ?`
        ).all(...params).map((row) => this._map(row));
    }

    prune(ownerId, { days = 7 } = {}) {
        const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
        const res = this._db().prepare('DELETE FROM usage_collector_runs WHERE owner_id = ? AND started_at < ?')
            .run(ownerId, cutoff);
        return res.changes || 0;
    }
}

function usageRepositoriesFor(db) {
    return {
        usageProviders: new UsageProviderRepository(db),
        usageSnapshots: new UsageSnapshotRepository(db),
        usageResetEvents: new UsageResetEventRepository(db),
        usageDailyAggregates: new UsageDailyAggregateRepository(db),
        usageCollectorHealth: new UsageCollectorHealthRepository(db),
        usageCollectorRuns: new UsageCollectorRunRepository(db)
    };
}

module.exports = {
    usageRepositoriesFor,
    UsageProviderRepository,
    UsageSnapshotRepository,
    UsageResetEventRepository,
    UsageDailyAggregateRepository,
    UsageCollectorHealthRepository,
    UsageCollectorRunRepository,
    QUOTA_TYPES
};
