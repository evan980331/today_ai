/**
 * Neon sync provider (P7.2).
 *
 * SQLite is the only write authority. This provider mirrors each outbox event
 * into a Neon table and keeps a per-entity latest snapshot. It is append-only
 * for events (idempotency by event key) and version-guarded for entities, so a
 * stale retry can never overwrite a newer local event.
 *
 * The connection string is read from `DATABASE_URL` and never logged,
 * returned by the API or written to a file.
 */
const { neon } = require('@neondatabase/serverless');

const SCHEMA_SQL = [
    `CREATE TABLE IF NOT EXISTS comet_sync_events (
        event_key TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        entity_version BIGINT NOT NULL,
        payload JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )`,
    `CREATE INDEX IF NOT EXISTS idx_comet_sync_events_entity
        ON comet_sync_events (entity_type, entity_id, entity_version)`,
    `CREATE TABLE IF NOT EXISTS comet_sync_entities (
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        operation TEXT NOT NULL,
        entity_version BIGINT NOT NULL,
        payload JSONB,
        last_event_key TEXT,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (entity_type, entity_id)
    )`
];

class NeonSyncProvider {
    constructor({ connectionString = null, sql = null, clientFactory = neon } = {}) {
        this.connectionString = connectionString || process.env.DATABASE_URL || null;
        this._sql = sql;
        this._clientFactory = clientFactory;
        this._schemaReady = null;
        this.name = 'neon';
    }

    get configured() {
        return Boolean(this._sql || this.connectionString);
    }

    _client() {
        if (this._sql) return this._sql;
        if (!this.connectionString) throw new Error('Neon is not configured (DATABASE_URL missing)');
        if (!this._sql) this._sql = this._clientFactory(this.connectionString);
        return this._sql;
    }

    async ensureSchema() {
        if (!this._schemaReady) {
            this._schemaReady = (async () => {
                const sql = this._client();
                for (const statement of SCHEMA_SQL) await sql.query(statement);
            })().catch((error) => {
                this._schemaReady = null;
                throw error;
            });
        }
        return this._schemaReady;
    }

    async health() {
        if (!this.configured) return { ok: false, reason: 'not_configured' };
        try {
            await this.ensureSchema();
            const rows = await this._client().query('SELECT 1 AS ok');
            return { ok: rows.length === 1, provider: this.name };
        } catch (error) {
            return { ok: false, reason: safeMessage(error), provider: this.name };
        }
    }

    /**
     * Apply a batch. Each result is attributed to its outbox row so a partial
     * failure never marks the whole batch synced.
     */
    async apply(events = []) {
        await this.ensureSchema();
        const sql = this._client();
        const results = [];

        for (const event of events) {
            const payload = event.operation === 'DELETE'
                ? { deleted: true }
                : (event.payload === undefined ? null : event.payload);
            try {
                const inserted = await sql.query(
                    `INSERT INTO comet_sync_events
                        (event_key, entity_type, entity_id, operation, entity_version, payload)
                     VALUES ($1, $2, $3, $4, $5, $6::jsonb)
                     ON CONFLICT (event_key) DO NOTHING
                     RETURNING event_key`,
                    [event.idempotencyKey, event.entityType, event.entityId, event.operation,
                        event.entityVersion || 0, JSON.stringify(payload)]
                );

                if (inserted.length === 0) {
                    results.push({ outboxId: event.outboxId, status: 'duplicate' });
                    continue;
                }

                const force = Boolean(event.force);
                const upsert = await sql.query(
                    `INSERT INTO comet_sync_entities
                        (entity_type, entity_id, operation, entity_version, payload, last_event_key)
                     VALUES ($1, $2, $3, $4, $5::jsonb, $6)
                     ON CONFLICT (entity_type, entity_id) DO UPDATE
                     SET operation = EXCLUDED.operation,
                         entity_version = EXCLUDED.entity_version,
                         payload = EXCLUDED.payload,
                         last_event_key = EXCLUDED.last_event_key,
                         updated_at = NOW()
                     WHERE EXCLUDED.entity_version >= comet_sync_entities.entity_version
                        OR $7::boolean
                     RETURNING entity_version`,
                    [event.entityType, event.entityId, event.operation, event.entityVersion || 0,
                        JSON.stringify(payload), event.idempotencyKey, force]
                );

                if (upsert.length === 0) {
                    const current = await sql.query(
                        'SELECT entity_version FROM comet_sync_entities WHERE entity_type = $1 AND entity_id = $2',
                        [event.entityType, event.entityId]
                    );
                    results.push({
                        outboxId: event.outboxId,
                        status: 'conflict',
                        reason: 'remote_version_newer',
                        remoteVersion: current[0] ? Number(current[0].entity_version) : null
                    });
                    continue;
                }

                results.push({ outboxId: event.outboxId, status: 'synced' });
            } catch (error) {
                results.push({ outboxId: event.outboxId, status: 'failed', error: safeMessage(error) });
            }
        }

        return results;
    }
}

function safeMessage(error) {
    // Never surface a connection string or token in errors. Postgres errors
    // generally contain only codes/messages, but redact URL-shaped text anyway.
    const message = error && error.message ? String(error.message) : 'sync provider error';
    return message
        .replace(/postgres(ql)?:\/\/[^\s]+/gi, '[redacted-database-url]')
        .replace(/password=[^\s&]+/gi, 'password=[redacted]')
        .slice(0, 500);
}

module.exports = { NeonSyncProvider, safeMessage };
