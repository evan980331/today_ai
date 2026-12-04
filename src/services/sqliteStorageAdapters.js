/**
 * Today AI SQLite Storage Adapters (P1.5)
 *
 * Adapters implement the store interfaces the existing domain services already
 * expect, backed by the P1/P1.5 SQLite repositories:
 *
 *   WorkspaceService        -> SqliteWorkspaceStore
 *   AgentCheckpointService  -> SqliteCheckpointStore
 *   TaskService             -> SqliteTaskStore
 *
 * Rules (P1.5 spec §3.4):
 * - Adapters contain mapping only. All SQL lives in `src/db/sqliteRepositories.js`.
 * - No fake Tasks, no fake Workspaces, no placeholder projects:
 *   every task/workspace belongs to a real project row (one stable project per
 *   owner, or the project of the workspace the task runs in).
 * - Errors are surfaced as DomainError(`PERSISTENCE_FAILED`); nothing is
 *   swallowed and nothing silently falls back to another data source.
 * - `metadata_json.workflowStatus` holds the exact service status when it is
 *   finer grained than the Architecture v2.1 coarse `tasks.status` column.
 *
 * NOTE: `agent_checkpoints` (execution-state, owner/session scoped) is a
 * different entity from the Task-scoped P1 `checkpoints` table. See
 * docs/strategy/data-architecture.md §4.1.
 */

const crypto = require('crypto');
const { getSqliteDb } = require('../db/sqliteDb');
const { runMigrations } = require('../db/sqliteMigrator');
const { withUnitOfWork, appendEventAndOutbox, outboxKey } = require('../db/sqliteUnitOfWork');
const { asPersistenceError, notFoundError } = require('./domainErrors');
const {
    ProjectRepository,
    WorkspaceRepository,
    TaskRepository,
    AgentCheckpointRepository
} = require('../db/sqliteRepositories');

function iso(v) {
    if (!v) return new Date(0).toISOString();
    if (v instanceof Date) return v.toISOString();
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

const migratedDbs = new WeakSet();
function ensureDbReady(db) {
    if (!migratedDbs.has(db)) {
        runMigrations(db);
        migratedDbs.add(db);
    }
}

/**
 * One stable, real project per owner. Deterministic id so repeat calls are
 * idempotent, and the row is a genuine entity (not a placeholder shared by
 * every owner).
 */
function ownerProjectId(ownerId) {
    const hash = crypto.createHash('sha256').update(String(ownerId)).digest('hex').slice(0, 16);
    return `proj_owner_${hash}`;
}

function ensureOwnerProject(repos, ownerId) {
    const id = ownerProjectId(ownerId);
    return repos.projects.ensure({
        projectId: id,
        name: `${ownerId} — 本機專案`,
        description: 'Auto-provisioned per-owner project for local-first storage'
    });
}

/**
 * Enqueue a sync event for an entity that has no Task (workspaces, standalone
 * checkpoints). Same transaction as the core write; idempotency key keeps a
 * retried operation from double-enqueueing.
 */
function enqueueEntityOutbox(repos, { entityType, entityId, operation, eventType, payload, ordinal = 0 }) {
    return repos.outbox.enqueue({
        entityType,
        entityId,
        operation,
        payload: { eventType, ...payload },
        idempotencyKey: outboxKey({ entityType, entityId, operation, eventType, ordinal, payload })
    });
}

// -------------------------------------------------------------
// 1. SqliteWorkspaceStore (WorkspaceStore interface)
// -------------------------------------------------------------
class SqliteWorkspaceStore {
    constructor(db = null) {
        this.db = db;
    }
    _db() {
        const d = this.db || getSqliteDb();
        ensureDbReady(d);
        return d;
    }

    _map(row) {
        if (!row) return null;
        return {
            workspaceId: row.workspaceId,
            name: row.name,
            // Legacy callers identify a workspace through its session; the
            // session_id column is authoritative when present.
            sessionId: row.sessionId || row.workspaceId,
            owner: row.ownerId,
            repository: row.gitRepository,
            rootPath: row.rootPath,
            status: row.status,
            projectId: row.projectId,
            createdAt: iso(row.createdAt),
            updatedAt: iso(row.updatedAt)
        };
    }

    async create(record) {
        if (!record || !record.workspaceId) throw notFoundError('workspaceId is required');
        if (!record.rootPath) throw notFoundError('rootPath is required (derived by WorkspaceService)');
        try {
            const db = this._db();
            return withUnitOfWork((repos) => {
                let projectId;
                if (record.projectId) {
                    // Never invent a project to satisfy the FK: an unknown project
                    // id is a caller error, not a reason to create a placeholder.
                    const project = repos.projects.getById(record.projectId);
                    if (!project) throw notFoundError(`project ${record.projectId} does not exist`);
                    projectId = project.projectId;
                } else {
                    // Domain rule: a workspace without an explicit project belongs to
                    // its owner's real local project, never a shared `proj_default`.
                    projectId = ensureOwnerProject(repos, record.owner || 'unknown').projectId;
                }
                const created = repos.workspaces.ensure({
                    workspaceId: record.workspaceId,
                    projectId,
                    name: record.name || record.workspaceId,
                    rootPath: record.rootPath,
                    ownerId: record.owner || null,
                    sessionId: record.sessionId || null,
                    gitBranch: record.gitBranch || null,
                    gitRepository: record.repository ? JSON.stringify(record.repository) : null
                });
                enqueueEntityOutbox(repos, {
                    entityType: 'workspace',
                    entityId: created.workspaceId,
                    operation: 'INSERT',
                    eventType: 'workspace_created',
                    payload: {
                        projectId,
                        ownerId: created.ownerId,
                        sessionId: created.sessionId,
                        rootPath: created.rootPath
                    }
                });
                return this._map(created);
            }, { db });
        } catch (err) {
            throw asPersistenceError(err, 'workspace create');
        }
    }

    async getById(id) {
        try {
            const db = this._db();
            return this._map(new WorkspaceRepository(db).getById(id));
        } catch (err) {
            throw asPersistenceError(err, 'workspace read');
        }
    }

    async getActiveBySession(sessionId, owner) {
        try {
            const db = this._db();
            return this._map(new WorkspaceRepository(db).getActiveBySession(sessionId, owner || null));
        } catch (err) {
            throw asPersistenceError(err, 'workspace read by session');
        }
    }

    async listByOwner(owner) {
        try {
            const db = this._db();
            if (!owner) return [];
            return new WorkspaceRepository(db).listByOwner(owner).map(row => this._map(row));
        } catch (err) {
            throw asPersistenceError(err, 'workspace list');
        }
    }

    async update(id, patch = {}) {
        try {
            const db = this._db();
            return withUnitOfWork((repos) => {
                const updated = repos.workspaces.update(id, patch);
                if (!updated) throw notFoundError('workspace not found');
                enqueueEntityOutbox(repos, {
                    entityType: 'workspace',
                    entityId: id,
                    operation: 'UPDATE',
                    eventType: 'workspace_updated',
                    payload: { status: updated.status, projectId: updated.projectId },
                    ordinal: repos.outbox.listByEntity('workspace', id).length
                });
                return this._map(updated);
            }, { db });
        } catch (err) {
            throw asPersistenceError(err, 'workspace update');
        }
    }

    async clearForTests() {
        this._db().prepare('DELETE FROM workspaces').run();
    }
}

// -------------------------------------------------------------
// 2. SqliteCheckpointStore (AgentCheckpointService store interface)
// -------------------------------------------------------------
class SqliteCheckpointStore {
    constructor(db = null) {
        this.db = db;
    }
    _db() {
        const d = this.db || getSqliteDb();
        ensureDbReady(d);
        return d;
    }

    _map(row) {
        if (!row) return null;
        return {
            checkpointId: row.checkpointId,
            ownerId: row.ownerId,
            taskId: row.taskId,
            runId: row.runId,
            sessionId: row.sessionId,
            workspaceId: row.workspaceId,
            status: row.status,
            state: row.state,
            version: row.version,
            createdAt: iso(row.createdAt),
            updatedAt: iso(row.updatedAt)
        };
    }

    async create(record) {
        if (!record || !record.checkpointId) throw notFoundError('checkpointId is required');
        if (!record.ownerId) throw notFoundError('ownerId is required for a checkpoint');
        try {
            const db = this._db();
            return withUnitOfWork((repos) => {
                // A checkpoint may be task-scoped, but never invents a Task.
                if (record.taskId && !repos.tasks.getById(record.taskId)) {
                    throw notFoundError('checkpoint task does not exist');
                }
                const created = repos.agentCheckpoints.create({
                    checkpointId: record.checkpointId,
                    ownerId: record.ownerId,
                    taskId: record.taskId || null,
                    runId: record.runId || null,
                    sessionId: record.sessionId || null,
                    workspaceId: record.workspaceId || null,
                    status: record.status,
                    state: record.state || {}
                });
                if (created.taskId) {
                    appendEventAndOutbox(repos, {
                        taskId: created.taskId,
                        runId: created.runId,
                        eventType: 'checkpoint_created',
                        entityType: 'checkpoint',
                        entityId: created.checkpointId,
                        operation: 'INSERT',
                        payload: {
                            checkpointId: created.checkpointId,
                            sessionId: created.sessionId,
                            workspaceId: created.workspaceId,
                            status: created.status,
                            version: created.version
                        }
                    });
                } else {
                    enqueueEntityOutbox(repos, {
                        entityType: 'checkpoint',
                        entityId: created.checkpointId,
                        operation: 'INSERT',
                        eventType: 'checkpoint_created',
                        payload: { ownerId: created.ownerId, status: created.status, version: created.version }
                    });
                }
                return this._map(created);
            }, { db });
        } catch (err) {
            throw asPersistenceError(err, 'checkpoint create');
        }
    }

    async getById(id) {
        try {
            const db = this._db();
            return this._map(new AgentCheckpointRepository(db).getById(id));
        } catch (err) {
            throw asPersistenceError(err, 'checkpoint read');
        }
    }

    /**
     * CAS update. Returns { record } | { conflict, current } | { missing }.
     * The version predicate lives in the UPDATE statement, so this is real
     * optimistic locking, not read-then-write.
     */
    async update(id, patch = {}, expectedVersion) {
        if (typeof expectedVersion !== 'number') throw notFoundError('expectedVersion is required');
        try {
            const db = this._db();
            return withUnitOfWork((repos) => {
                const out = repos.agentCheckpoints.updateCas(id, patch, expectedVersion);
                if (out.record) {
                    // The CAS winner (and only it) enqueues the sync event.
                    if (out.record.taskId) {
                        appendEventAndOutbox(repos, {
                            taskId: out.record.taskId,
                            runId: out.record.runId,
                            eventType: 'checkpoint_updated',
                            entityType: 'checkpoint',
                            entityId: id,
                            operation: 'UPDATE',
                            payload: { checkpointId: id, version: out.record.version, status: out.record.status },
                            ordinal: out.record.version
                        });
                    } else {
                        enqueueEntityOutbox(repos, {
                            entityType: 'checkpoint',
                            entityId: id,
                            operation: 'UPDATE',
                            eventType: 'checkpoint_updated',
                            payload: { checkpointId: id, version: out.record.version, status: out.record.status },
                            ordinal: out.record.version
                        });
                    }
                    return { record: this._map(out.record) };
                }
                if (out.conflict) return { conflict: true, current: this._map(out.current) };
                return { missing: true };
            }, { db });
        } catch (err) {
            throw asPersistenceError(err, 'checkpoint update');
        }
    }

    async listByOwner(ownerId, { status = null, limit = 50, sessionId = null } = {}) {
        try {
            const db = this._db();
            if (!ownerId) return [];
            return new AgentCheckpointRepository(db).listByOwner(ownerId, { status, limit })
                .filter(row => !sessionId || row.sessionId === sessionId)
                .map(row => this._map(row));
        } catch (err) {
            throw asPersistenceError(err, 'checkpoint list');
        }
    }

    async clearForTests() {
        this._db().prepare('DELETE FROM agent_checkpoints').run();
    }
}

// -------------------------------------------------------------
// 3. SqliteTaskStore (TaskService store interface)
// -------------------------------------------------------------
class SqliteTaskStore {
    constructor(db = null) {
        this.db = db;
    }
    _db() {
        const d = this.db || getSqliteDb();
        ensureDbReady(d);
        return d;
    }

    _map(row) {
        if (!row) return null;
        const meta = row.metadata || {};
        return {
            taskId: row.taskId,
            ownerId: row.ownerId,
            conversationId: meta.conversationId || null,
            workspaceId: row.workspaceId,
            title: row.title,
            goal: row.goal,
            status: row.status,
            priority: row.priority,
            checkpointId: meta.checkpointId || null,
            proposalId: meta.proposalId || null,
            executionId: meta.executionId || null,
            planId: meta.planId || null,
            metadata: meta,
            createdAt: iso(row.createdAt),
            updatedAt: iso(row.updatedAt)
        };
    }

    async create(record) {
        if (!record || !record.taskId) throw notFoundError('taskId is required');
        if (!record.ownerId) throw notFoundError('ownerId is required for a task');
        try {
            const db = this._db();
            return withUnitOfWork((repos) => {
                const workspace = record.workspaceId ? repos.workspaces.getById(record.workspaceId) : null;
                const projectId = workspace
                    ? workspace.projectId
                    : ensureOwnerProject(repos, record.ownerId).projectId;

                const created = repos.tasks.createRich({
                    taskId: record.taskId,
                    projectId,
                    workspaceId: record.workspaceId || null,
                    ownerId: record.ownerId,
                    title: record.title,
                    goal: record.goal,
                    priority: record.priority || 'normal',
                    status: record.status || 'pending',
                    metadata: {
                        ...(record.metadata && typeof record.metadata === 'object' && !Array.isArray(record.metadata)
                            ? record.metadata
                            : {}),
                        conversationId: record.conversationId,
                        checkpointId: record.checkpointId || null,
                        proposalId: record.proposalId || null,
                        executionId: record.executionId || null,
                        planId: record.planId || null
                    }
                });

                appendEventAndOutbox(repos, {
                    taskId: created.taskId,
                    eventType: 'task_created',
                    payload: {
                        status: created.status,
                        workspaceId: created.workspaceId,
                        projectId,
                        conversationId: record.conversationId || null
                    },
                    operation: 'INSERT',
                    ordinal: 0
                });

                return this._map(created);
            }, { db });
        } catch (err) {
            throw asPersistenceError(err, 'task create');
        }
    }

    async getById(id, ownerId) {
        try {
            const db = this._db();
            const row = ownerId
                ? new TaskRepository(db).getByOwner(id, ownerId)
                : new TaskRepository(db).getById(id);
            return this._map(row);
        } catch (err) {
            throw asPersistenceError(err, 'task read');
        }
    }

    async listByOwner(ownerId, filters = {}) {
        try {
            const db = this._db();
            const rows = new TaskRepository(db).listForOwner({
                ownerId,
                conversationId: filters.conversationId === undefined ? null : filters.conversationId,
                workspaceId: filters.workspaceId === undefined ? null : filters.workspaceId,
                status: filters.status === undefined ? null : filters.status,
                limit: filters.limit
            });
            return rows.map(row => this._map(row));
        } catch (err) {
            throw asPersistenceError(err, 'task list');
        }
    }

    /**
     * Compare-and-swap update. Returns null when the task moved (TaskService
     * then re-reads and raises a 409), matching MemoryTaskStore semantics.
     */
    async update(taskId, ownerId, expectedStatus, patch = {}, expectedExecutionId = null, expectedPlanId = undefined) {
        try {
            const db = this._db();
            return withUnitOfWork((repos) => {
                const expected = { expectedStatus };
                if (expectedExecutionId !== undefined) expected.expectedExecutionId = expectedExecutionId;
                if (expectedPlanId !== undefined) expected.expectedPlanId = expectedPlanId;

                const out = repos.tasks.updateCas({ taskId, ownerId, expected, patch });
                if (out.missing || out.conflict) return null;

                const targetStatus = out.record.status;
                const eventType = targetStatus === 'completed' ? 'task_completed'
                    : targetStatus === 'failed' ? 'task_failed'
                        : targetStatus === 'cancelled' ? 'task_cancelled'
                            : 'task_status_changed';

                const ordinal = repos.events.countByTaskAndType(taskId, eventType);
                appendEventAndOutbox(repos, {
                    taskId,
                    eventType,
                    payload: {
                        from: expectedStatus,
                        to: targetStatus,
                        executionId: out.record.metadata.executionId || null,
                        planId: out.record.metadata.planId || null
                    },
                    operation: 'UPDATE',
                    ordinal
                });

                return this._map(out.record);
            }, { db });
        } catch (err) {
            throw asPersistenceError(err, 'task update');
        }
    }

    async attachPlan(taskId, ownerId, expectedPlanId, planId) {
        try {
            const db = this._db();
            return withUnitOfWork((repos) => {
                const out = repos.tasks.updateCas({
                    taskId,
                    ownerId,
                    expected: {
                        expectedStatus: 'pending',
                        expectedPlanId: expectedPlanId === undefined ? null : expectedPlanId,
                        requireNoExecution: true
                    },
                    patch: { planId }
                });
                if (out.missing || out.conflict) return null;

                appendEventAndOutbox(repos, {
                    taskId,
                    eventType: 'task_plan_attached',
                    payload: { planId, previousPlanId: expectedPlanId || null },
                    operation: 'UPDATE',
                    ordinal: repos.events.countByTaskAndType(taskId, 'task_plan_attached')
                });
                return this._map(out.record);
            }, { db });
        } catch (err) {
            throw asPersistenceError(err, 'task plan attach');
        }
    }

    async clearForTests() {
        this._db().prepare('DELETE FROM tasks').run();
    }
}

module.exports = {
    SqliteWorkspaceStore,
    SqliteCheckpointStore,
    SqliteTaskStore,
    ownerProjectId,
    ensureOwnerProject
};
