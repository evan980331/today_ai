/**
 * P11 usage collector.
 *
 * One collection = read every enabled provider, normalize, then persist:
 * snapshots (only when the reading changed), reset events (when the cycle
 * changed), daily rollups and collector health. It is strictly read-only towards
 * the Apps: a provider may read one local file, nothing else.
 *
 * Failure handling:
 * - a provider that throws is retried once, then recorded as `error` with a
 *   consecutive-failure count;
 * - a provider with no source file reports `unavailable` (not an error) so a
 *   missing export does not look like a broken integration;
 * - a broken normalization is an `error`, never a silently dropped reading.
 */
const { usageRepositoriesFor } = require('../../db/usageRepositories');
const { getSqliteDb } = require('../../db/sqliteDb');
const { normalizeObservations } = require('./normalizer');
const { createDefaultUsageProviderRegistry } = require('./providerRegistry');

const DEFAULT_RETENTION_DAYS = 7;
const DEFAULT_INTERVAL_MS = 5 * 60 * 1000;
const DEFAULT_MIN_INTERVAL_MS = 4 * 60 * 1000;

function collectorError(code, message, status = 400) {
    return Object.assign(new Error(message), { status, code });
}

function sameReading(a, b) {
    return a.status === b.status
        && a.usageValue === b.usageValue
        && a.usagePercent === b.usagePercent
        && a.remainingValue === b.remainingValue
        && a.usageUnit === b.usageUnit
        && a.resetAt === b.resetAt
        && a.cycleKey === b.cycleKey;
}

class UsageCollector {
    constructor({
        db = null, providers = null, projectRoot = process.cwd(),
        retentionDays = DEFAULT_RETENTION_DAYS, intervalMs = DEFAULT_INTERVAL_MS,
        minIntervalMs = DEFAULT_MIN_INTERVAL_MS, logger = console, now = () => new Date()
    } = {}) {
        this.db = db;
        this.providers = providers || createDefaultUsageProviderRegistry();
        this.projectRoot = projectRoot;
        this.retentionDays = retentionDays;
        this.intervalMs = intervalMs;
        this.minIntervalMs = minIntervalMs;
        this.logger = logger;
        this.now = now;
        this._timer = null;
        this._running = false;
    }

    _repos() { return usageRepositoriesFor(this.db || getSqliteDb()); }
    _iso() { return this.now().toISOString(); }

    /** Provider rows default to enabled; a stored row may disable one. */
    settingsFor(ownerId) {
        const stored = new Map(this._repos().usageProviders.list(ownerId).map((row) => [row.providerId, row]));
        return this.providers.ids().map((providerId) => {
            const row = stored.get(providerId);
            return {
                providerId,
                enabled: row ? row.enabled : true,
                config: row ? row.config : {},
                stored: !!row
            };
        });
    }

    setProvider(ownerId, providerId, { enabled = true, config = {} } = {}) {
        this.providers.get(providerId);
        if (config && typeof config !== 'object') throw collectorError('USAGE_CONFIG_INVALID', 'config must be an object');
        // Never persist a credential-shaped key, even if a caller sends one.
        const safeConfig = {};
        for (const [key, value] of Object.entries(config || {})) {
            if (!/^[a-zA-Z0-9_]{1,40}$/.test(key)) continue;
            if (/(token|key|secret|password|cookie|session|bearer)/i.test(key)) continue;
            if (typeof value === 'string') safeConfig[key] = value.slice(0, 500);
            else if (typeof value === 'number' && Number.isFinite(value)) safeConfig[key] = value;
            else if (typeof value === 'boolean') safeConfig[key] = value;
        }
        return this._repos().usageProviders.set({ ownerId, providerId, enabled, config: safeConfig });
    }

    /** True when the last run is older than the minimum interval. */
    shouldCollect(ownerId, providerId) {
        const health = this._repos().usageCollectorHealth.get(ownerId, providerId);
        if (!health || !health.lastRunAt) return true;
        return Date.now() - Date.parse(health.lastRunAt) >= this.minIntervalMs;
    }

    async _runProvider(provider, settings) {
        const args = { config: settings.config || {}, projectRoot: this.projectRoot, now: this._iso() };
        try {
            return await provider.collect(args);
        } catch (first) {
            // One bounded retry: a transient read failure should not wait a whole interval.
            try {
                return await provider.collect(args);
            } catch (second) {
                const err = new Error((second && second.message) || 'provider failed');
                err.code = (second && second.code) || (first && first.code) || 'USAGE_PROVIDER_CRASHED';
                throw err;
            }
        }
    }

    async collectProvider(ownerId, providerId, { trigger = 'schedule' } = {}) {
        if (!ownerId) throw collectorError('USAGE_OWNER_REQUIRED', 'ownerId is required', 401);
        const provider = this.providers.get(providerId);
        const settings = this.settingsFor(ownerId).find((row) => row.providerId === providerId);
        if (!settings || settings.enabled !== true) {
            return { providerId, skipped: true, reason: 'provider_disabled', snapshotsWritten: 0 };
        }
        const repos = this._repos();
        const startedAt = this._iso();

        let result;
        try {
            result = await this._runProvider(provider, settings);
        } catch (err) {
            const code = err.code || 'USAGE_PROVIDER_CRASHED';
            const health = repos.usageCollectorHealth.record({
                ownerId, providerId, status: 'error', errorCode: code, errorMessage: err.message, ok: false
            });
            repos.usageCollectorRuns.create({
                ownerId, providerId, trigger, status: 'error', startedAt, finishedAt: this._iso(),
                snapshotsWritten: 0, errorCode: code, errorMessage: err.message
            });
            return { providerId, status: 'error', code, error: err.message, health, snapshotsWritten: 0 };
        }

        let observations;
        try {
            observations = normalizeObservations(providerId, result.observations || [], {
                ownerId,
                now: startedAt,
                defaults: { sourceType: result.sourceType, confidence: result.confidence }
            });
        } catch (err) {
            const health = repos.usageCollectorHealth.record({
                ownerId, providerId, status: 'error',
                errorCode: err.code || 'USAGE_OBSERVATION_INVALID', errorMessage: err.message, ok: false
            });
            repos.usageCollectorRuns.create({
                ownerId, providerId, trigger, status: 'error', startedAt, finishedAt: this._iso(),
                snapshotsWritten: 0, errorCode: err.code || 'USAGE_OBSERVATION_INVALID', errorMessage: err.message
            });
            return { providerId, status: 'error', code: err.code || 'USAGE_OBSERVATION_INVALID', error: err.message, health, snapshotsWritten: 0 };
        }

        let written = 0;
        let resets = 0;
        for (const observation of observations) {
            const out = this._writeObservation(observation);
            if (out.written) written += 1;
            if (out.reset) resets += 1;
        }

        const status = result.status || (observations.length ? 'ok' : 'unavailable');
        const health = repos.usageCollectorHealth.record({
            ownerId, providerId,
            status: status === 'ok' || status === 'unavailable' || status === 'unsupported' ? status : 'error',
            errorCode: result.code || null,
            errorMessage: result.reason || null,
            ok: status !== 'error'
        });
        repos.usageCollectorRuns.create({
            ownerId, providerId, trigger, status: status === 'error' ? 'error' : status,
            startedAt, finishedAt: this._iso(), snapshotsWritten: written,
            errorCode: result.code || null, errorMessage: result.reason || null
        });
        this.prune(ownerId);
        return {
            providerId, status, reason: result.reason || null, code: result.code || null,
            snapshotsWritten: written, resets, observations: observations.length, health
        };
    }

    /**
     * Persist one normalized observation. Unchanged readings only move
     * `last_observed_at`; a changed reading adds a row so the seven-day history
     * keeps the actual change times.
     */
    _writeObservation(observation) {
        const repos = this._repos();
        const latest = repos.usageSnapshots.latestFor(observation.ownerId, {
            providerId: observation.providerId,
            modelId: observation.modelId,
            quotaType: observation.quotaType
        });
        if (latest && sameReading(latest, observation)) {
            repos.usageSnapshots.touch(latest.snapshotId, observation.observedAt);
            return { written: false, reset: false };
        }
        let reset = false;
        if (latest && latest.cycleKey !== observation.cycleKey) {
            repos.usageResetEvents.create({
                ownerId: observation.ownerId,
                providerId: observation.providerId,
                modelId: observation.modelId,
                quotaType: observation.quotaType,
                previousCycleKey: latest.cycleKey,
                newCycleKey: observation.cycleKey,
                resetAt: observation.resetAt,
                detectedAt: observation.observedAt,
                sourceType: observation.sourceType
            });
            reset = true;
        }
        repos.usageSnapshots.create(observation);
        // Roll up the used value in its own unit. When only a percentage was
        // readable, the percent is the sample and its unit says so — a percent
        // is never mixed into a requests/tokens series.
        const sampleValue = observation.usageValue !== null ? observation.usageValue : observation.usagePercent;
        const sampleUnit = observation.usageValue !== null ? observation.usageUnit : 'percent';
        if (sampleValue !== null) {
            repos.usageDailyAggregates.upsert({
                ownerId: observation.ownerId,
                providerId: observation.providerId,
                modelId: observation.modelId,
                quotaType: observation.quotaType,
                day: observation.observedAt.slice(0, 10),
                usageValue: sampleValue,
                usageUnit: sampleUnit
            });
        }
        return { written: true, reset };
    }

    async collectAll(ownerId, { trigger = 'schedule', respectInterval = false } = {}) {
        if (!ownerId) throw collectorError('USAGE_OWNER_REQUIRED', 'ownerId is required', 401);
        const results = [];
        for (const settings of this.settingsFor(ownerId)) {
            if (!settings.enabled) {
                results.push({ providerId: settings.providerId, skipped: true, reason: 'provider_disabled', snapshotsWritten: 0 });
                continue;
            }
            if (respectInterval && !this.shouldCollect(ownerId, settings.providerId)) {
                results.push({ providerId: settings.providerId, skipped: true, reason: 'not_due', snapshotsWritten: 0 });
                continue;
            }
            results.push(await this.collectProvider(ownerId, settings.providerId, { trigger }));
        }
        this.prune(ownerId);
        return { collectedAt: this._iso(), results };
    }

    /** Seven-day retention for observations, resets, rollups and run logs. */
    prune(ownerId) {
        const repos = this._repos();
        return {
            snapshots: repos.usageSnapshots.prune(ownerId, { days: this.retentionDays }),
            resets: repos.usageResetEvents.prune(ownerId, { days: this.retentionDays }),
            aggregates: repos.usageDailyAggregates.prune(ownerId, { days: this.retentionDays }),
            runs: repos.usageCollectorRuns.prune(ownerId, { days: this.retentionDays })
        };
    }

    /**
     * Periodic collection. Owners are supplied by the caller so the scheduler
     * never enumerates accounts on its own. The timer is unref'd and never
     * overlaps: a slow run skips the next tick.
     */
    start({ owners = [], ownerProvider = null } = {}) {
        if (this._timer) return this;
        const tick = async () => {
            if (this._running) return;
            this._running = true;
            try {
                const list = typeof ownerProvider === 'function' ? await ownerProvider() : owners;
                for (const ownerId of Array.from(new Set(list || []))) {
                    if (!ownerId) continue;
                    await this.collectAll(ownerId, { trigger: 'schedule', respectInterval: true });
                }
            } catch (err) {
                if (this.logger && this.logger.warn) this.logger.warn('[usage] scheduled collection failed:', err && err.message);
            } finally {
                this._running = false;
            }
        };
        this._timer = setInterval(tick, this.intervalMs);
        if (this._timer.unref) this._timer.unref();
        return this;
    }

    stop() {
        if (this._timer) clearInterval(this._timer);
        this._timer = null;
        return this;
    }
}

module.exports = {
    UsageCollector,
    collectorError,
    DEFAULT_INTERVAL_MS,
    DEFAULT_MIN_INTERVAL_MS,
    DEFAULT_RETENTION_DAYS
};
