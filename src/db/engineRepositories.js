/**
 * Today AI P2 execution-engine repositories (SQLite)
 *
 * All SQL for the P2 engine lives here so services/adapters stay mapping-only.
 * Tables are created by `003_p2_execution_engine.sql` (additive).
 *
 * Ownership rules:
 * - `task_queue` rows are per Task; a partial unique index keeps at most one
 *   active (waiting/ready/leased) row, which is what prevents double execution.
 * - `resource_leases` enforces one holder per exclusive resource key via a
 *   partial unique index (`status = 'held'`); providers stay interchangeable.
 * - `handoffs` are durable: they outlive the session/worker that produced them.
 */

const crypto = require('crypto');
const { getSqliteDb } = require('./sqliteDb');

function nowIso(date = new Date()) {
    return date.toISOString();
}

function safeJson(value, fallback) {
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'object') return value;
    try {
        const parsed = JSON.parse(value);
        return parsed === null || parsed === undefined ? fallback : parsed;
    } catch {
        return fallback;
    }
}

function newId(prefix) {
    return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

// -------------------------------------------------------------
// 1. HandoffRepository
// -------------------------------------------------------------
class HandoffRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            handoffId: row.handoff_id,
            taskId: row.task_id,
            runId: row.run_id,
            sessionId: row.session_id,
            fromWorkerId: row.from_worker_id,
            toWorkerId: row.to_worker_id,
            direction: row.direction,
            status: row.status,
            reason: row.reason,
            package: safeJson(row.package_json, {}),
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            acceptedAt: row.accepted_at,
            completedAt: row.completed_at
        };
    }

    create({
        handoffId = null, taskId, runId = null, sessionId = null,
        fromWorkerId, toWorkerId = null, direction = 'worker_to_worker',
        reason = null, packageData = {}
    } = {}) {
        if (!taskId) throw new Error('taskId is required for a handoff');
        if (!fromWorkerId) throw new Error('fromWorkerId is required for a handoff');
        const id = handoffId || newId('handoff');
        const now = nowIso();
        this._getDb().prepare(`
            INSERT INTO handoffs (handoff_id, task_id, run_id, session_id, from_worker_id, to_worker_id,
                                  direction, status, reason, package_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?)
        `).run(id, taskId, runId, sessionId, fromWorkerId, toWorkerId, direction, reason,
            JSON.stringify(packageData || {}), now, now);
        return this.getById(id);
    }

    getById(handoffId) {
        return this._map(this._getDb().prepare('SELECT * FROM handoffs WHERE handoff_id = ?').get(handoffId));
    }

    listByTask(taskId) {
        return this._getDb().prepare('SELECT * FROM handoffs WHERE task_id = ? ORDER BY created_at ASC')
            .all(taskId).map(r => this._map(r));
    }

    listByStatus(status, { limit = 50 } = {}) {
        return this._getDb().prepare('SELECT * FROM handoffs WHERE status = ? ORDER BY created_at ASC LIMIT ?')
            .all(status, limit).map(r => this._map(r));
    }

    /** CAS-style accept: only a pending handoff can be taken. */
    accept(handoffId, { toWorkerId, reason = null } = {}) {
        if (!toWorkerId) throw new Error('toWorkerId is required to accept a handoff');
        const now = nowIso();
        const res = this._getDb().prepare(`
            UPDATE handoffs
            SET status = 'accepted', to_worker_id = ?, accepted_at = ?, updated_at = ?
            WHERE handoff_id = ? AND status = 'pending'
        `).run(toWorkerId, now, now, handoffId);
        return res.changes === 0 ? null : this.getById(handoffId);
    }

    complete(handoffId, { status = 'completed', reason = null } = {}) {
        if (!['completed', 'rejected', 'expired'].includes(status)) {
            throw new Error(`invalid handoff completion status: ${status}`);
        }
        const current = this.getById(handoffId);
        if (!current) return null;
        const now = nowIso();
        const res = this._getDb().prepare(`
            UPDATE handoffs SET status = ?, reason = COALESCE(?, reason), completed_at = ?, updated_at = ?
            WHERE handoff_id = ? AND status IN ('pending', 'accepted')
        `).run(status, reason, now, now, handoffId);
        return res.changes === 0 ? null : this.getById(handoffId);
    }
}

// -------------------------------------------------------------
// 2. TaskQueueRepository
// -------------------------------------------------------------
const ACTIVE_QUEUE_STATUSES = ['waiting', 'ready', 'leased'];

class TaskQueueRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            queueId: row.queue_id,
            taskId: row.task_id,
            ownerId: row.owner_id,
            priority: row.priority,
            status: row.status,
            attempts: row.attempts,
            maxAttempts: row.max_attempts,
            availableAt: row.available_at,
            leaseOwner: row.lease_owner,
            leaseExpiresAt: row.lease_expires_at,
            lastError: row.last_error,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    /**
     * Enqueue is idempotent per Task while a row is still active: the partial
     * unique index rejects a second active row, and we return the existing one.
     */
    enqueue({ taskId, ownerId, priority = 1, maxAttempts = 3, availableAt = null } = {}) {
        if (!taskId) throw new Error('taskId is required to enqueue');
        if (!ownerId) throw new Error('ownerId is required to enqueue');
        const existing = this.getActiveForTask(taskId);
        if (existing) return { created: false, entry: existing };

        const now = nowIso();
        const res = this._getDb().prepare(`
            INSERT INTO task_queue (task_id, owner_id, priority, status, attempts, max_attempts, available_at, created_at, updated_at)
            VALUES (?, ?, ?, 'waiting', 0, ?, ?, ?, ?)
            ON CONFLICT DO NOTHING
        `).run(taskId, ownerId, priority, maxAttempts, availableAt || now, now, now);

        if (res.changes === 0) {
            return { created: false, entry: this.getActiveForTask(taskId) };
        }
        return { created: true, entry: this.getById(res.lastInsertRowid) };
    }

    getById(queueId) {
        return this._map(this._getDb().prepare('SELECT * FROM task_queue WHERE queue_id = ?').get(queueId));
    }

    getActiveForTask(taskId) {
        return this._map(this._getDb().prepare(`
            SELECT * FROM task_queue WHERE task_id = ? AND status IN ('waiting', 'ready', 'leased')
            ORDER BY queue_id DESC LIMIT 1
        `).get(taskId));
    }

    listByStatus(status, { limit = 50 } = {}) {
        return this._getDb().prepare(`
            SELECT * FROM task_queue WHERE status = ? ORDER BY priority DESC, queue_id ASC LIMIT ?
        `).all(status, limit).map(r => this._map(r));
    }

    listActiveForOwner(ownerId) {
        return this._getDb().prepare(`
            SELECT * FROM task_queue WHERE owner_id = ? AND status IN ('waiting', 'ready', 'leased')
            ORDER BY priority DESC, queue_id ASC
        `).all(ownerId).map(r => this._map(r));
    }

    /**
     * Claim one dispatchable row (highest priority, oldest first) with a lease.
     * `eligibleTaskIds` lets the engine enforce dependency readiness in SQL
     * terms resolved by the caller; when omitted every ready row is eligible.
     */
    claimNext({
        workerId, leaseMs = 30000, now = new Date(), limitCandidates = 50, eligibleTaskIds = null, taskId = null
    } = {}) {
        if (!workerId) throw new Error('workerId is required to claim');
        const nowStr = nowIso(now);
        const rows = this._getDb().prepare(`
            SELECT * FROM task_queue
            WHERE status IN ('waiting', 'ready') AND available_at <= ?
            ORDER BY priority DESC, queue_id ASC
            LIMIT ?
        `).all(nowStr, limitCandidates);

        const eligible = eligibleTaskIds === null ? null : new Set(eligibleTaskIds);
        const leaseExpires = nowIso(new Date(now.getTime() + leaseMs));

        for (const row of rows) {
            if (taskId && row.task_id !== taskId) continue;
            if (eligible && !eligible.has(row.task_id)) continue;
            const res = this._getDb().prepare(`
                UPDATE task_queue
                SET status = 'leased', lease_owner = ?, lease_expires_at = ?, attempts = attempts + 1, updated_at = ?
                WHERE queue_id = ? AND status IN ('waiting', 'ready')
            `).run(workerId, leaseExpires, nowStr, row.queue_id);
            if (res.changes === 1) return this.getById(row.queue_id);
        }
        return null;
    }

    heartbeat(queueId, { workerId, leaseMs = 30000, now = new Date() } = {}) {
        if (!workerId) throw new Error('workerId is required for heartbeat');
        const nowStr = nowIso(now);
        const leaseExpires = nowIso(new Date(now.getTime() + leaseMs));
        const res = this._getDb().prepare(`
            UPDATE task_queue SET lease_expires_at = ?, updated_at = ?
            WHERE queue_id = ? AND status = 'leased' AND lease_owner = ?
        `).run(leaseExpires, nowStr, queueId, workerId);
        return res.changes === 1 ? this.getById(queueId) : null;
    }

    complete(queueId, { workerId = null } = {}) {
        const now = nowIso();
        const res = workerId
            ? this._getDb().prepare(`
                UPDATE task_queue SET status = 'completed', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
                WHERE queue_id = ? AND status = 'leased' AND lease_owner = ?`)
                .run(now, queueId, workerId)
            : this._getDb().prepare(`
                UPDATE task_queue SET status = 'completed', lease_owner = NULL, lease_expires_at = NULL, updated_at = ?
                WHERE queue_id = ? AND status IN ('waiting', 'ready', 'leased')`)
                .run(now, queueId);
        return res.changes === 1 ? this.getById(queueId) : null;
    }

    /**
     * Fail a claimed row. Retryable failures go back to `waiting` with backoff
     * while attempts remain; otherwise the row becomes terminal `failed`.
     */
    fail(queueId, { error = null, retryable = true, backoffMs = 1000, now = new Date() } = {}) {
        const row = this.getById(queueId);
        if (!row) return null;
        const nowStr = nowIso(now);
        const canRetry = retryable && row.attempts < row.maxAttempts;
        if (canRetry) {
            const res = this._getDb().prepare(`
                UPDATE task_queue
                SET status = 'waiting', lease_owner = NULL, lease_expires_at = NULL,
                    available_at = ?, last_error = ?, updated_at = ?
                WHERE queue_id = ? AND status = 'leased'
            `).run(nowIso(new Date(now.getTime() + backoffMs)), error, nowStr, queueId);
            return res.changes === 1 ? this.getById(queueId) : null;
        }
        const res = this._getDb().prepare(`
            UPDATE task_queue
            SET status = 'failed', lease_owner = NULL, lease_expires_at = NULL, last_error = ?, updated_at = ?
            WHERE queue_id = ? AND status IN ('leased', 'waiting', 'ready')
        `).run(error, nowStr, queueId);
        return res.changes === 1 ? this.getById(queueId) : null;
    }

    cancel(queueId, { reason = null } = {}) {
        const now = nowIso();
        const res = this._getDb().prepare(`
            UPDATE task_queue SET status = 'cancelled', lease_owner = NULL, lease_expires_at = NULL,
                                  last_error = COALESCE(?, last_error), updated_at = ?
            WHERE queue_id = ? AND status IN ('waiting', 'ready', 'leased')
        `).run(reason, now, queueId);
        return res.changes === 1 ? this.getById(queueId) : null;
    }

    /** Direct dependencies of a Task (P1 `task_dependencies`). */
    getDependencies(taskId) {
        return this._getDb().prepare(`
            SELECT depends_on_task_id, dependency_type FROM task_dependencies WHERE task_id = ?
        `).all(taskId);
    }

    /**
     * Dependency gate: a Task is dispatchable only when every Task it depends on
     * is `completed`. Missing dependency rows never block (nothing to wait for).
     */
    areDependenciesCompleted(taskId) {
        const row = this._getDb().prepare(`
            SELECT COUNT(*) AS c
            FROM task_dependencies d
            JOIN tasks t ON t.task_id = d.depends_on_task_id
            WHERE d.task_id = ? AND t.status != 'completed'
        `).get(taskId);
        return !row || row.c === 0;
    }

    /** Requeue rows whose lease expired (crashed/dead worker). */
    reapExpired({ now = new Date(), retryable = true } = {}) {
        const nowStr = nowIso(now);
        const rows = this._getDb().prepare(`
            SELECT * FROM task_queue WHERE status = 'leased' AND lease_expires_at IS NOT NULL AND lease_expires_at < ?
        `).all(nowStr);
        const out = [];
        for (const row of rows) {
            const requeued = this.fail(row.queue_id, {
                error: 'lease_expired',
                retryable,
                backoffMs: 0,
                now
            });
            if (requeued) out.push(requeued);
        }
        return out;
    }
}

// -------------------------------------------------------------
// 3. SessionLifecycleRepository (P2 columns added by migration 003)
// -------------------------------------------------------------
class SessionLifecycleRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            sessionId: row.session_id,
            projectId: row.project_id,
            workspaceId: row.workspace_id,
            status: row.status,
            parentSessionId: row.parent_session_id || null,
            contextUsedTokens: row.context_used_tokens || 0,
            contextLimitTokens: row.context_limit_tokens || 0,
            endedReason: row.ended_reason || null,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            lastActiveAt: row.last_active_at,
            completedAt: row.completed_at
        };
    }

    create({
        sessionId = null, projectId, workspaceId = null, parentSessionId = null,
        contextLimitTokens = 0, status = 'created'
    } = {}) {
        if (!projectId) throw new Error('projectId is required for a session');
        const id = sessionId || newId('sess');
        const now = nowIso();
        this._getDb().prepare(`
            INSERT INTO sessions (session_id, project_id, workspace_id, status, parent_session_id,
                                  context_used_tokens, context_limit_tokens, created_at, updated_at, last_active_at)
            VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?, ?)
        `).run(id, projectId, workspaceId, status, parentSessionId, contextLimitTokens, now, now, now);
        return this.getById(id);
    }

    getById(sessionId) {
        return this._map(this._getDb().prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId));
    }

    listByProject(projectId, { status = null, limit = 100 } = {}) {
        const sql = status
            ? 'SELECT * FROM sessions WHERE project_id = ? AND status = ? ORDER BY created_at DESC LIMIT ?'
            : 'SELECT * FROM sessions WHERE project_id = ? ORDER BY created_at DESC LIMIT ?';
        const params = status ? [projectId, status, limit] : [projectId, limit];
        return this._getDb().prepare(sql).all(...params).map(r => this._map(r));
    }

    listByStatus(status, limit = 100) {
        return this._getDb().prepare('SELECT * FROM sessions WHERE status = ? ORDER BY created_at ASC LIMIT ?')
            .all(status, limit).map(r => this._map(r));
    }

    /**
     * Conditional lifecycle transition. Returns null when the session was not in
     * an expected status (another writer already moved it).
     */
    transition(sessionId, targetStatus, { expectedStatuses = null, reason = null } = {}) {
        const now = nowIso();
        const terminal = ['completed', 'failed', 'cancelled', 'expired'].includes(targetStatus);
        const statuses = expectedStatuses && expectedStatuses.length ? expectedStatuses : null;
        let sql = `
            UPDATE sessions SET status = ?, ended_reason = COALESCE(?, ended_reason),
                   completed_at = CASE WHEN ? = 1 THEN ? ELSE completed_at END,
                   last_active_at = ?, updated_at = ?
            WHERE session_id = ?`;
        const params = [targetStatus, reason, terminal ? 1 : 0, terminal ? now : null, now, now, sessionId];
        if (statuses) {
            sql += ` AND status IN (${statuses.map(() => '?').join(', ')})`;
            params.push(...statuses);
        }
        const res = this._getDb().prepare(sql).run(...params);
        return res.changes === 0 ? null : this.getById(sessionId);
    }

    setContextUsage(sessionId, { used, limit = null } = {}) {
        const now = nowIso();
        const res = this._getDb().prepare(`
            UPDATE sessions
            SET context_used_tokens = ?, context_limit_tokens = COALESCE(?, context_limit_tokens),
                last_active_at = ?, updated_at = ?
            WHERE session_id = ?
        `).run(used, limit, now, now, sessionId);
        return res.changes === 0 ? null : this.getById(sessionId);
    }
}

// -------------------------------------------------------------
// 4. SessionSnapshotRepository
// -------------------------------------------------------------
class SessionSnapshotRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            snapshotId: row.snapshot_id,
            sessionId: row.session_id,
            taskId: row.task_id,
            runId: row.run_id,
            checkpointId: row.checkpoint_id,
            tokensUsed: row.tokens_used,
            summary: safeJson(row.summary_json, {}),
            createdAt: row.created_at
        };
    }

    create({
        snapshotId = null, sessionId, taskId = null, runId = null,
        checkpointId = null, tokensUsed = 0, summary = {}
    } = {}) {
        if (!sessionId) throw new Error('sessionId is required for a snapshot');
        const id = snapshotId || newId('ssnap');
        const now = nowIso();
        this._getDb().prepare(`
            INSERT INTO session_snapshots (snapshot_id, session_id, task_id, run_id, checkpoint_id, tokens_used, summary_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, sessionId, taskId, runId, checkpointId, tokensUsed, JSON.stringify(summary || {}), now);
        return this.getById(id);
    }

    getById(snapshotId) {
        return this._map(this._getDb().prepare('SELECT * FROM session_snapshots WHERE snapshot_id = ?').get(snapshotId));
    }

    listBySession(sessionId, { limit = 20 } = {}) {
        return this._getDb().prepare(`
            SELECT * FROM session_snapshots WHERE session_id = ? ORDER BY created_at DESC LIMIT ?
        `).all(sessionId, limit).map(r => this._map(r));
    }

    getLatestForTask(taskId) {
        const row = this._getDb().prepare(`
            SELECT * FROM session_snapshots WHERE task_id = ? ORDER BY created_at DESC, rowid DESC LIMIT 1
        `).get(taskId);
        return this._map(row);
    }
}

// -------------------------------------------------------------
// 4. ResourceLeaseRepository
// -------------------------------------------------------------
class ResourceLeaseRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            leaseId: row.lease_id,
            resourceKey: row.resource_key,
            holderId: row.holder_id,
            taskId: row.task_id,
            priority: row.priority,
            status: row.status,
            acquiredAt: row.acquired_at,
            expiresAt: row.expires_at,
            releasedAt: row.released_at
        };
    }

    /** Acquire an exclusive resource. Returns { acquired } | { heldBy, entry }. */
    acquire({
        resourceKey, holderId, taskId = null, priority = 1, ttlMs = 60000, now = new Date()
    } = {}) {
        if (!resourceKey) throw new Error('resourceKey is required');
        if (!holderId) throw new Error('holderId is required');
        const current = this.heldBy(resourceKey);
        if (current && current.holderId !== holderId) {
            return { acquired: false, heldBy: current.holderId, entry: current };
        }
        const nowStr = nowIso(now);
        const expiresAt = ttlMs === null ? null : nowIso(new Date(now.getTime() + ttlMs));
        const leaseId = newId('lease');
        const res = this._getDb().prepare(`
            INSERT INTO resource_leases (lease_id, resource_key, holder_id, task_id, priority, status, acquired_at, expires_at)
            VALUES (?, ?, ?, ?, ?, 'held', ?, ?)
            ON CONFLICT DO NOTHING
        `).run(leaseId, resourceKey, holderId, taskId, priority, nowStr, expiresAt);
        if (res.changes === 0) {
            const holder = this.heldBy(resourceKey);
            return { acquired: false, heldBy: holder ? holder.holderId : 'unknown', entry: holder };
        }
        return { acquired: true, entry: this.getById(leaseId) };
    }

    getById(leaseId) {
        return this._map(this._getDb().prepare('SELECT * FROM resource_leases WHERE lease_id = ?').get(leaseId));
    }

    heldBy(resourceKey) {
        return this._map(this._getDb().prepare(`
            SELECT * FROM resource_leases WHERE resource_key = ? AND status = 'held' LIMIT 1
        `).get(resourceKey));
    }

    release(leaseId, { holderId = null } = {}) {
        const now = nowIso();
        const res = holderId
            ? this._getDb().prepare(`
                UPDATE resource_leases SET status = 'released', released_at = ?
                WHERE lease_id = ? AND status = 'held' AND holder_id = ?`)
                .run(now, leaseId, holderId)
            : this._getDb().prepare(`
                UPDATE resource_leases SET status = 'released', released_at = ?
                WHERE lease_id = ? AND status = 'held'`).run(now, leaseId);
        return res.changes === 1 ? this.getById(leaseId) : null;
    }

    /** Expire stale leases so a crashed holder cannot block a resource. */
    reapExpired({ now = new Date() } = {}) {
        const nowStr = nowIso(now);
        const res = this._getDb().prepare(`
            UPDATE resource_leases SET status = 'expired', released_at = ?
            WHERE status = 'held' AND expires_at IS NOT NULL AND expires_at < ?
        `).run(nowStr, nowStr);
        return res.changes;
    }

    listHeld() {
        return this._getDb().prepare(`SELECT * FROM resource_leases WHERE status = 'held' ORDER BY acquired_at ASC`)
            .all().map(r => this._map(r));
    }
}

function engineRepositoriesFor(db) {
    return {
        handoffs: new HandoffRepository(db),
        queue: new TaskQueueRepository(db),
        sessionLifecycle: new SessionLifecycleRepository(db),
        snapshots: new SessionSnapshotRepository(db),
        leases: new ResourceLeaseRepository(db)
    };
}

module.exports = {
    HandoffRepository,
    TaskQueueRepository,
    SessionLifecycleRepository,
    SessionSnapshotRepository,
    ResourceLeaseRepository,
    engineRepositoriesFor,
    ACTIVE_QUEUE_STATUSES
};
