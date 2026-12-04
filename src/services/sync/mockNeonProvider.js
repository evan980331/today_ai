/**
 * Deterministic in-memory Neon provider used by tests and by the local demo.
 *
 * It implements the same contract as NeonSyncProvider:
 *   apply(events) -> [{ outboxId, status: synced|duplicate|conflict|failed }]
 *
 * `failureMode` lets tests inject transport failures and per-entity conflicts.
 */
class MockNeonProvider {
    constructor({ name = 'mock-neon', failureMode = 'none', failOutboxIds = [], conflictEntityIds = [], failOnce = false } = {}) {
        this.name = name;
        this.failureMode = failureMode; // none | all | partial
        this.failOutboxIds = new Set(failOutboxIds);
        this.conflictEntityIds = new Set(conflictEntityIds);
        this.failOnce = failOnce;
        this.events = new Map();
        this.entities = new Map();
        this.calls = [];
        this.applyCalls = 0;
    }

    get configured() { return true; }

    async health() { return { ok: this.failureMode !== 'all', provider: this.name }; }

    async apply(events = []) {
        this.applyCalls += 1;
        this.calls.push(events.map((event) => event.outboxId));
        if (this.failureMode === 'all' || (this.failOnce && this.applyCalls === 1)) {
            const error = new Error('mock neon unavailable');
            error.retryable = true;
            throw error;
        }

        const results = [];
        for (const event of events) {
            if (this.failureMode === 'partial' && this.failOutboxIds.has(event.outboxId)) {
                results.push({ outboxId: event.outboxId, status: 'failed', error: 'mock partial failure' });
                continue;
            }

            const key = event.idempotencyKey;
            if (this.events.has(key)) {
                results.push({ outboxId: event.outboxId, status: 'duplicate' });
                continue;
            }
            this.events.set(key, { ...event });

            const entityKey = `${event.entityType}:${event.entityId}`;
            if (this.conflictEntityIds.has(event.entityId) && !event.force) {
                const current = this.entities.get(entityKey);
                results.push({
                    outboxId: event.outboxId,
                    status: 'conflict',
                    reason: 'remote_version_newer',
                    remoteVersion: current ? current.entityVersion + 1 : 1
                });
                continue;
            }

            const current = this.entities.get(entityKey);
            if (current && !event.force && Number(event.entityVersion) < current.entityVersion) {
                results.push({
                    outboxId: event.outboxId,
                    status: 'conflict',
                    reason: 'remote_version_newer',
                    remoteVersion: current.entityVersion
                });
                continue;
            }

            this.entities.set(entityKey, {
                entityType: event.entityType,
                entityId: event.entityId,
                operation: event.operation,
                entityVersion: Number(event.entityVersion) || 0,
                payload: event.payload,
                lastEventKey: key
            });
            results.push({ outboxId: event.outboxId, status: 'synced' });
        }
        return results;
    }

    entityCount() { return this.entities.size; }
    eventCount() { return this.events.size; }
}

module.exports = { MockNeonProvider };
