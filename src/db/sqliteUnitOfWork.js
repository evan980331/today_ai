/**
 * Today AI SQLite Unit of Work (P1.5)
 *
 * One business operation = one SQLite transaction. Repositories handed to the
 * callback are bound to the SAME connection, so a task/run/checkpoint mutation
 * and its `sync_outbox` row either both commit or both roll back.
 *
 * Rules enforced here (see P1.5 spec §5.1):
 * - Never perform filesystem, network, worker or LLM work inside the callback.
 * - Never open a second connection inside the callback.
 * - Errors are normalized into DomainError so callers cannot mistake a write
 *   failure for "not found".
 */

const { getSqliteDb } = require('./sqliteDb');
const { runMigrations } = require('./sqliteMigrator');
const { DomainError, CODES, asPersistenceError, transactionError } = require('../services/domainErrors');
const {
    ProjectRepository,
    WorkspaceRepository,
    TaskRepository,
    TaskRunRepository,
    TaskEventRepository,
    SessionRepository,
    CheckpointRepository,
    AgentCheckpointRepository,
    SyncOutboxRepository,
    SyncMetadataRepository
} = require('./sqliteRepositories');
const { engineRepositoriesFor } = require('./engineRepositories');
const { memoryRepositoriesFor } = require('./memoryRepositories');
const { workerRepositoriesFor } = require('./workerRepositories');
const { gatewayRepositoriesFor } = require('./gatewayRepositories');
const { gatewayRuntimeRepositoriesFor } = require('./gatewayRuntimeRepositories');
const { stellaRepositoriesFor } = require('./stellaRepositories');
const { knowledgeRepositoriesFor } = require('./knowledgeRepositories');
const { p7RepositoriesFor } = require('./p7Repositories');
const { p8RepositoriesFor } = require('./p8Repositories');
const { p9RepositoriesFor } = require('./p9Repositories');
const { p10RepositoriesFor } = require('./p10Repositories');
const { usageRepositoriesFor } = require('./usageRepositories');

const crypto = require('crypto');

function repositoriesFor(db) {
    return {
        projects: new ProjectRepository(db),
        workspaces: new WorkspaceRepository(db),
        tasks: new TaskRepository(db),
        runs: new TaskRunRepository(db),
        events: new TaskEventRepository(db),
        sessions: new SessionRepository(db),
        checkpoints: new CheckpointRepository(db),
        agentCheckpoints: new AgentCheckpointRepository(db),
        outbox: new SyncOutboxRepository(db),
        syncMetadata: new SyncMetadataRepository(db),
        // P2 execution-engine repositories share the same connection, so an
        // attempt (run + session + checkpoint + queue row) can be one transaction.
        engine: engineRepositoriesFor(db),
        // P3 project memory (entries + FTS index + conflicts) joins the same
        // transaction so a memory write and its search index never diverge.
        ...memoryRepositoriesFor(db),
        // P4 worker registry, immutable versions and dispatch audit.
        ...workerRepositoriesFor(db),
        // P5 gateway bindings, message mapping and idempotency ledger.
        ...gatewayRepositoriesFor(db),
        // P5.9 Stella chat transcripts (owner-scoped conversations).
        ...stellaRepositoriesFor(db),
        // P6 Knowledge Base (sources, documents, chunks, FTS, embeddings).
        ...knowledgeRepositoriesFor(db),
        // P7 sync runs, conflicts and backup records.
        ...p7RepositoriesFor(db),
        // P8 MCP registry, credentials, tools, permissions and audit.
        ...p8RepositoriesFor(db),
        // P9 worker drivers, canonical events, brokered requests, voice, repo bootstraps.
        ...p9RepositoriesFor(db),
        // P10 computer use sessions, actions, checkpoints, artifacts, kill switches.
        ...p10RepositoriesFor(db),
        // P11 cloud app usage observations, reset events, rollups, collector health.
        ...usageRepositoriesFor(db),
        // P5.2 gateway sessions, audit log and artifact metadata.
        ...gatewayRuntimeRepositoriesFor(db)
    };
}

/**
 * Run `fn(repos, db)` inside an IMMEDIATE transaction on one connection.
 * Returns whatever `fn` returns; the return value is captured before COMMIT.
 */
function withUnitOfWork(fn, { db = null } = {}) {
    const target = db || getSqliteDb();
    runMigrations(target);

    const repos = repositoriesFor(target);
    let result;

    const body = target.transaction(() => {
        result = fn(repos, target);
        return result;
    });

    try {
        body();
        return result;
    } catch (err) {
        if (err instanceof DomainError) throw err;
        if (err && typeof err.message === 'string' && /SQLITE_|constraint failed/i.test(err.message)) {
            throw asPersistenceError(err, 'transaction');
        }
        if (err && err.code && String(err.code).startsWith('SQLITE_')) {
            throw asPersistenceError(err, 'transaction');
        }
        throw transactionError('unit of work failed', err);
    }
}

function stableHash(value) {
    const raw = typeof value === 'string' ? value : JSON.stringify(value === undefined ? null : value);
    return crypto.createHash('sha256').update(raw).digest('hex').slice(0, 16);
}

/**
 * Deterministic outbox key: same logical event for the same entity produces the
 * same key, so a retried business operation cannot double-enqueue. `ordinal`
 * disambiguates repeated transitions of the same type (e.g. running twice).
 */
function outboxKey({ entityType, entityId, operation, eventType, ordinal = 0, payload = null }) {
    return [entityType, entityId, operation, eventType, ordinal, stableHash(payload)].join(':');
}

/**
 * Append an audit event and its outbox record in the caller's transaction.
 * `operation` must be one of INSERT/UPDATE/DELETE (schema CHECK).
 */
function appendEventAndOutbox(repos, {
    taskId,
    runId = null,
    eventType,
    payload = {},
    entityType = 'task',
    entityId = taskId,
    operation = 'UPDATE',
    ordinal = 0
} = {}) {
    if (!taskId) throw new DomainError(CODES.VALIDATION, 'taskId is required for an audit event');
    if (!eventType) throw new DomainError(CODES.VALIDATION, 'eventType is required for an audit event');

    const event = repos.events.append({ taskId, runId, eventType, payload });

    const key = outboxKey({ entityType, entityId, operation, eventType, ordinal, payload });
    const outbox = repos.outbox.enqueue({
        entityType,
        entityId,
        operation,
        payload: { eventType, ...payload },
        idempotencyKey: key
    });

    return { event, outbox };
}

/**
 * Count prior events of a type for an entity, used as the outbox ordinal so
 * repeated state transitions get distinct keys while retries stay stable.
 * Must be called inside the same transaction as the append.
 */
function eventOrdinal(repos, taskId, eventType) {
    return repos.events.countByTaskAndType(taskId, eventType);
}

module.exports = {
    repositoriesFor,
    withUnitOfWork,
    appendEventAndOutbox,
    outboxKey,
    eventOrdinal,
    stableHash
};
