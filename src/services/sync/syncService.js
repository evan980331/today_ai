/**
 * P7.2 Neon Sync Engine.
 *
 * Rules:
 * - SQLite commits first; sync only reads the committed outbox. It never opens
 *   a write transaction around network I/O.
 * - A provider failure leaves local data untouched and returns events to
 *   `pending` with exponential backoff. Task/Chat/Worker never await sync.
 * - Events are idempotent by outbox idempotency key; a crash after the provider
 *   applied a batch only causes a replay, which the provider de-duplicates.
 * - Conflicts are recorded, never silently overwritten. `local_wins` explicitly
 *   re-queues the local event with a force flag.
 */
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
const { NeonSyncProvider, safeMessage } = require('./neonSyncProvider');

const DEFAULTS = {
    maxAttempts: 8,
    batchSize: 25,
    leaseMs: 60000,
    baseBackoffMs: 5000,
    maxBackoffMs: 3600000
};

function backoffMs(attempt, base, max) {
    const raw = base * Math.pow(2, Math.max(0, attempt - 1));
    return Math.min(raw, max);
}

class SyncService {
    constructor({
        db = null,
        provider = null,
        maxAttempts = DEFAULTS.maxAttempts,
        batchSize = DEFAULTS.batchSize,
        leaseMs = DEFAULTS.leaseMs,
        baseBackoffMs = DEFAULTS.baseBackoffMs,
        maxBackoffMs = DEFAULTS.maxBackoffMs,
        clock = () => Date.now(),
        logger = console
    } = {}) {
        this.db = db;
        this._provider = provider;
        this._providerResolved = Boolean(provider);
        this.maxAttempts = maxAttempts;
        this.batchSize = batchSize;
        this.leaseMs = leaseMs;
        this.baseBackoffMs = baseBackoffMs;
        this.maxBackoffMs = maxBackoffMs;
        this.clock = clock;
        this.logger = logger;
        this.timer = null;
    }

    _uow(fn) {
        return withUnitOfWork(fn, { db: this.db });
    }

    get provider() {
        if (!this._providerResolved) {
            this._provider = new NeonSyncProvider();
            this._providerResolved = true;
        }
        return this._provider;
    }

    get configured() {
        const provider = this.provider;
        return Boolean(provider && provider.configured);
    }

    get enabled() {
        return process.env.P7_SYNC_ENABLED === 'true';
    }

    /** Read-only monitoring summary. Never performs network I/O. */
    status() {
        return this._uow((repos) => {
            const meta = (key) => {
                const row = repos.syncMetadata.get(key);
                return row ? row.value : null;
            };
            return {
                provider: {
                    name: this.provider ? (this.provider.name || 'neon') : 'none',
                    configured: this.configured,
                    enabled: this.enabled
                },
                outbox: repos.outbox.counts(),
                lastSuccessAt: meta('sync.last_success_at'),
                lastAttemptAt: meta('sync.last_attempt_at'),
                lastError: meta('sync.last_error'),
                cursor: meta('sync.cursor'),
                openConflicts: repos.syncConflicts.countOpen(),
                lastRun: repos.syncRuns.list(1)[0] || null
            };
        });
    }

    /**
     * Run one bounded batch. Safe to call concurrently: claim is atomic and the
     * provider de-duplicates by idempotency key.
     */
    async syncOnce({ workerId = `p7_sync_${process.pid}`, limit = this.batchSize } = {}) {
        const provider = this.provider;
        if (!provider || !provider.configured) {
            return { skipped: true, reason: 'not_configured', provider: 'none' };
        }

        let run;
        let events;
        try {
            ({ run, events } = this._uow((repos) => {
                const created = repos.syncRuns.create({ provider: provider.name || 'neon' });
                const claimed = repos.outbox.claimBatch({
                    workerId, limit, leaseMs: this.leaseMs, now: this.clock()
                });
                return { run: created, events: claimed };
            }));
        } catch (error) {
            return { ok: false, status: 'failed', error: safeMessage(error), claimed: 0 };
        }

        if (!events.length) {
            const finished = this._uow((repos) => {
                const rec = repos.syncRuns.finish(run.runId, { status: 'skipped' });
                repos.syncMetadata.set('sync.last_attempt_at', new Date(this.clock()).toISOString());
                return rec;
            });
            return {
                ok: true, skipped: false, status: 'skipped', runId: run.runId,
                claimed: 0, synced: 0, duplicates: 0, failed: 0, conflicts: 0,
                outbox: this._outboxCounts(), run: finished
            };
        }

        // A retried older event for an entity whose newer event already synced
        // is stale: the replica already holds the latest local snapshot. Mark it
        // synced instead of pushing it and creating a false conflict.
        const { active, superseded } = this._uow((repos) => {
            const activeEvents = [];
            let stale = 0;
            for (const event of events) {
                if (repos.outbox.hasNewerSynced(event.entityType, event.entityId, event.entityVersion)) {
                    repos.outbox.markSynced(event.outboxId);
                    stale += 1;
                } else {
                    activeEvents.push(event);
                }
            }
            return { active: activeEvents, superseded: stale };
        });

        if (!active.length) {
            const finished = this._uow((repos) => {
                const rec = repos.syncRuns.finish(run.runId, {
                    status: 'completed', claimed: events.length, synced: superseded,
                    failed: 0, duplicates: 0, conflicts: 0
                });
                const now = new Date(this.clock()).toISOString();
                repos.syncMetadata.set('sync.last_attempt_at', now);
                repos.syncMetadata.set('sync.last_success_at', now);
                repos.syncMetadata.set('sync.last_error', '');
                return rec;
            });
            return {
                ok: true, runId: run.runId, claimed: events.length,
                synced: superseded, duplicates: 0, failed: 0, conflicts: 0,
                status: 'completed', outbox: this._outboxCounts(), run: finished
            };
        }

        const wire = active.map((event) => ({
            outboxId: event.outboxId,
            idempotencyKey: event.idempotencyKey || `${event.entityType}:${event.entityId}:${event.outboxId}`,
            entityType: event.entityType,
            entityId: event.entityId,
            operation: event.operation,
            entityVersion: event.entityVersion,
            payload: event.payload,
            force: Boolean(event.payload && event.payload._force)
        }));

        let results;
        try {
            results = await provider.apply(wire);
        } catch (error) {
            const message = safeMessage(error);
            const summary = this._finalizeFailure({ runId: run.runId, events: active, error: message });
            this.logger.warn(`[P7 Sync] provider failure: ${message}`);
            return { ok: false, status: 'failed', runId: run.runId, claimed: events.length, ...summary, error: message };
        }

        const byId = new Map((Array.isArray(results) ? results : []).map((r) => [Number(r.outboxId), r]));
        const outcome = this._uow((repos) => {
            let synced = 0;
            let duplicates = 0;
            let failed = 0;
            let conflicts = 0;
            let maxSyncedId = null;
            let firstError = null;

            for (const event of active) {
                const result = byId.get(Number(event.outboxId)) || {
                    status: 'failed', error: 'provider returned no result for this event'
                };
                if (result.status === 'synced') {
                    repos.outbox.markSynced(event.outboxId);
                    synced += 1;
                    maxSyncedId = Math.max(maxSyncedId || 0, Number(event.outboxId));
                } else if (result.status === 'duplicate') {
                    repos.outbox.markSynced(event.outboxId);
                    duplicates += 1;
                    maxSyncedId = Math.max(maxSyncedId || 0, Number(event.outboxId));
                } else if (result.status === 'conflict') {
                    repos.syncConflicts.create({
                        outboxId: event.outboxId,
                        entityType: event.entityType,
                        entityId: event.entityId,
                        reason: result.reason || 'remote_version_newer',
                        localVersion: event.entityVersion,
                        remoteVersion: result.remoteVersion === undefined ? null : result.remoteVersion,
                        localPayload: event.payload,
                        remoteSummary: result.remoteSummary || null
                    });
                    repos.outbox.markFailedPermanent(event.outboxId, `sync conflict: ${result.reason || 'remote_version_newer'}`);
                    conflicts += 1;
                } else {
                    const attempts = (event.retryCount || 0) + 1;
                    const error = result.error || 'sync failed';
                    if (attempts >= this.maxAttempts) {
                        repos.outbox.markFailedPermanent(event.outboxId, error);
                    } else {
                        const delay = backoffMs(attempts, this.baseBackoffMs, this.maxBackoffMs);
                        repos.outbox.markRetry(event.outboxId, {
                            errorMessage: error,
                            nextAttemptAt: new Date(this.clock() + delay).toISOString()
                        });
                    }
                    failed += 1;
                    firstError = firstError || error;
                }
            }

            synced += superseded;
            const status = failed > 0 || conflicts > 0 ? (synced > 0 || duplicates > 0 ? 'partial' : 'failed') : 'completed';
            const finished = repos.syncRuns.finish(run.runId, {
                status, claimed: events.length, synced, failed, duplicates, conflicts,
                errorSummary: firstError
            });

            const now = new Date(this.clock()).toISOString();
            repos.syncMetadata.set('sync.last_attempt_at', now);
            if (synced > 0 || duplicates > 0) repos.syncMetadata.set('sync.last_success_at', now);
            if (maxSyncedId !== null) repos.syncMetadata.set('sync.cursor', String(maxSyncedId));
            repos.syncMetadata.set('sync.last_error', firstError || '');

            return { synced, duplicates, failed, conflicts, status, run: finished, error: firstError };
        });

        return {
            ok: outcome.failed === 0 && outcome.conflicts === 0,
            runId: run.runId,
            claimed: events.length,
            synced: outcome.synced,
            duplicates: outcome.duplicates,
            failed: outcome.failed,
            conflicts: outcome.conflicts,
            status: outcome.status,
            error: outcome.error,
            outbox: this._outboxCounts()
        };
    }

    _finalizeFailure({ runId, events, error }) {
        return this._uow((repos) => {
            for (const event of events) {
                const attempts = (event.retryCount || 0) + 1;
                if (attempts >= this.maxAttempts) {
                    repos.outbox.markFailedPermanent(event.outboxId, error);
                } else {
                    const delay = backoffMs(attempts, this.baseBackoffMs, this.maxBackoffMs);
                    repos.outbox.markRetry(event.outboxId, {
                        errorMessage: error,
                        nextAttemptAt: new Date(this.clock() + delay).toISOString()
                    });
                }
            }
            repos.syncRuns.finish(runId, {
                status: 'failed', claimed: events.length, failed: events.length, errorSummary: error
            });
            repos.syncMetadata.set('sync.last_attempt_at', new Date(this.clock()).toISOString());
            repos.syncMetadata.set('sync.last_error', error);
            return { synced: 0, duplicates: 0, failed: events.length, conflicts: 0 };
        });
    }

    _outboxCounts() {
        return this._uow((repos) => repos.outbox.counts());
    }

    listRuns(limit = 20) {
        return this._uow((repos) => repos.syncRuns.list(limit));
    }

    listConflicts(limit = 50) {
        return this._uow((repos) => repos.syncConflicts.listOpen(limit));
    }

    /**
     * Explicit conflict resolution. `local_wins` re-queues the local event with
     * a force flag; `deferred` closes the conflict but leaves the event failed
     * so an operator can inspect it later.
     */
    resolveConflict(conflictId, { resolution = 'local_wins' } = {}) {
        if (!['local_wins', 'deferred'].includes(resolution)) {
            const error = new Error('resolution must be local_wins or deferred');
            error.status = 400;
            throw error;
        }
        return this._uow((repos) => {
            const conflict = repos.syncConflicts.getById(conflictId);
            if (!conflict || conflict.status !== 'open') {
                const error = new Error('sync conflict not found');
                error.status = 404;
                throw error;
            }
            const resolved = repos.syncConflicts.resolve(conflictId, { resolution });
            if (resolution === 'local_wins') {
                const event = repos.outbox.getById(conflict.outboxId);
                const payload = { ...(event ? event.payload : conflict.localPayload), _force: true };
                repos.outbox.updatePayload(conflict.outboxId, payload);
                // The provider may already have recorded the original event key
                // before detecting the conflict. A forced re-publish needs a new
                // key, otherwise it would be treated as a duplicate and the
                // entity would never be updated.
                const baseKey = event && event.idempotencyKey
                    ? event.idempotencyKey
                    : `${conflict.entityType}:${conflict.entityId}:${conflict.outboxId}`;
                repos.outbox.setIdempotencyKey(conflict.outboxId, `${baseKey}:force:${conflict.conflictId}`);
                repos.outbox.requeue(conflict.outboxId, { resetRetries: true });
            }
            return resolved;
        });
    }

    retryFailed(limit = 50) {
        return this._uow((repos) => repos.outbox.requeueFailed(limit));
    }

    /** Opt-in background interval; disabled unless P7_SYNC_ENABLED=true. */
    start({ intervalMs = Number(process.env.P7_SYNC_INTERVAL_MS) || 60000 } = {}) {
        if (!this.enabled || !this.configured) return false;
        if (this.timer) return true;
        const every = Math.min(Math.max(Number(intervalMs) || 60000, 5000), 3600000);
        this.timer = setInterval(() => {
            this.syncOnce().catch((error) => this.logger.warn(`[P7 Sync] tick failed: ${safeMessage(error)}`));
        }, every);
        if (this.timer.unref) this.timer.unref();
        this.logger.log(`[P7 Sync] enabled (interval ${every}ms, provider ${this.provider.name || 'neon'})`);
        return true;
    }

    stop() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }
}

let defaultService = null;

function defaultSyncService() {
    if (!defaultService) defaultService = new SyncService();
    return defaultService;
}

function setDefaultSyncServiceForTests(service) {
    defaultService = service;
}

module.exports = {
    SyncService,
    defaultSyncService,
    setDefaultSyncServiceForTests,
    backoffMs,
    DEFAULTS
};
