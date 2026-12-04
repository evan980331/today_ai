// P4-6 persistent Task Queue: ordered, leased waiting room in front of the
// single Background Worker. The queue NEVER owns execution lifecycle —
// TaskExecutionService / PlanExecutionService remain the sole authority
// for execution state. The queue only decides WHICH execution a worker
// may pick up next, and tracks who holds it.
//
// Queue item:
//   { taskId, planId, executionId, ownerId, workspaceId, priority,
//     queueStatus, enqueuedAt, availableAt, claimedAt, completedAt,
//     attempt, workerId, leaseExpiresAt }
//
// queueStatus: queued | claimed | running | paused | completed | failed |
// cancelled | stale. Only `queued` items with availableAt <= now are
// runnable. Claimed/running items carry the QUEUE lease
// (workerId/claimedAt/leaseExpiresAt) — "who is responsible for this
// queued work" — which is deliberately separate from the P4-5-2 execution
// lease ("who may mutate the execution").
//
// Ordering (deterministic): priority high > normal > low, then
// availableAt, then enqueuedAt, then taskId. Same priority is FIFO.
//
// Persistence mirrors the other P4 services: DbTaskQueueStore (Neon
// agent_task_queue table when DATABASE_URL is set, lazy additive DDL,
// parameterized queries only) with a process-local MemoryTaskQueueStore
// fallback. No Redis, no external service.
const crypto = require('crypto');
const db = require('../db/db');

const QUEUE_STATUSES = ['queued', 'claimed', 'running', 'paused', 'completed', 'failed', 'cancelled', 'stale'];
const TERMINAL_QUEUE = new Set(['completed', 'failed', 'cancelled', 'stale']);
const RUNNABLE = 'queued';
const PRIORITY_RANK = { high: 0, normal: 1, low: 2 };
const VALID_PRIORITIES = ['high', 'normal', 'low'];

const TASK_ID_RE = /^task_[0-9a-f]{24}$/;
const PLAN_ID_RE = /^plan_[0-9a-f]{24}$/;
const EXECUTION_ID_RE = /^execution_[0-9a-f]{24}$/;

function queueError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function iso(ms) {
    return new Date(ms).toISOString();
}

function checkOwner(ownerId) {
    if (!ownerId || typeof ownerId !== 'string' || !ownerId.trim()) {
        throw queueError(400, 'QUEUE_INVALID', 'ownerId is required');
    }
    return ownerId.trim();
}

function checkId(value, re, label) {
    if (typeof value !== 'string' || !re.test(value)) {
        throw queueError(400, 'QUEUE_INVALID', `${label} has an invalid format`);
    }
    return value;
}

function checkPriority(priority) {
    if (!VALID_PRIORITIES.includes(priority)) {
        throw queueError(400, 'QUEUE_INVALID', `priority must be one of: ${VALID_PRIORITIES.join(', ')}`);
    }
    return priority;
}

function checkWorkerId(workerId) {
    if (typeof workerId !== 'string' || !workerId) {
        throw queueError(400, 'QUEUE_INVALID', 'workerId is required');
    }
    return workerId;
}

function checkPositiveInt(value, label) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw queueError(400, 'QUEUE_INVALID', `${label} must be a non-negative number`);
    }
    return value;
}

// Deterministic total order: priority, then availability, then enqueue
// time, then taskId. Same priority is FIFO by enqueue time.
function compareQueueItems(a, b) {
    const pr = (PRIORITY_RANK[a.priority] ?? 1) - (PRIORITY_RANK[b.priority] ?? 1);
    if (pr !== 0) return pr;
    const av = Date.parse(a.availableAt) - Date.parse(b.availableAt);
    if (av !== 0) return av;
    const en = Date.parse(a.enqueuedAt) - Date.parse(b.enqueuedAt);
    if (en !== 0) return en;
    if (a.taskId < b.taskId) return -1;
    if (a.taskId > b.taskId) return 1;
    return 0;
}

function isLeaseLive(row, now) {
    return !!row.leaseExpiresAt && Date.parse(row.leaseExpiresAt) > now;
}

class MemoryTaskQueueStore {
    constructor() {
        this.byTask = new Map(); // taskId -> record (one queue entry per task)
        this.byExecution = new Map(); // executionId -> taskId
    }
    _copy(row) {
        return row ? { ...row } : null;
    }
    async enqueue(record) {
        const existing = this.byExecution.get(record.executionId);
        if (existing) return this._copy(this.byTask.get(existing));
        const row = {
            taskId: record.taskId,
            planId: record.planId,
            executionId: record.executionId,
            ownerId: record.ownerId,
            workspaceId: record.workspaceId,
            priority: record.priority,
            queueStatus: 'queued',
            enqueuedAt: record.enqueuedAt,
            availableAt: record.availableAt,
            claimedAt: null,
            completedAt: null,
            attempt: 0,
            workerId: null,
            leaseExpiresAt: null
        };
        this.byTask.set(row.taskId, row);
        this.byExecution.set(row.executionId, row.taskId);
        return this._copy(row);
    }
    async claimNext({ workerId, now, leaseMs }) {
        let best = null;
        for (const row of this.byTask.values()) {
            if (!this._reclaimable(row, now)) continue;
            if (!best || compareQueueItems(row, best) < 0) best = row;
        }
        if (!best) return null;
        best.queueStatus = 'claimed';
        best.claimedAt = iso(now);
        best.workerId = workerId;
        best.leaseExpiresAt = iso(now + leaseMs);
        best.attempt += 1;
        return this._copy(best);
    }
    // Runnable = queued and available, or a held item whose queue lease
    // already expired (crash/restart recovery: the new holder revalidates
    // against the execution authorities before doing anything).
    _reclaimable(row, now) {
        if (row.queueStatus === RUNNABLE) return Date.parse(row.availableAt) <= now;
        if ((row.queueStatus === 'claimed' || row.queueStatus === 'running') && !isLeaseLive(row, now)) return true;
        return false;
    }
    async heartbeat({ taskId, ownerId, executionId, workerId, now, leaseMs }) {
        const row = this.byTask.get(taskId);
        if (!row || row.ownerId !== ownerId || row.executionId !== executionId || row.workerId !== workerId) return null;
        if ((row.queueStatus !== 'claimed' && row.queueStatus !== 'running') || !isLeaseLive(row, now)) return null;
        row.leaseExpiresAt = iso(now + leaseMs);
        return this._copy(row);
    }
    async markRunning({ taskId, ownerId, executionId, workerId }) {
        const row = this.byTask.get(taskId);
        if (!row || row.ownerId !== ownerId || row.executionId !== executionId || row.workerId !== workerId) return null;
        if (row.queueStatus !== 'claimed') return null;
        row.queueStatus = 'running';
        return this._copy(row);
    }
    async release({ taskId, ownerId, executionId, workerId, status, availableAt = null, now }) {
        const row = this.byTask.get(taskId);
        if (!row || row.ownerId !== ownerId || row.executionId !== executionId || row.workerId !== workerId) return null;
        if (row.queueStatus !== 'claimed' && row.queueStatus !== 'running') return null;
        if (!QUEUE_STATUSES.includes(status) || status === 'claimed' || status === 'running') return null;
        row.queueStatus = status;
        row.workerId = null;
        row.leaseExpiresAt = null;
        if (status === RUNNABLE) row.availableAt = availableAt || iso(now);
        if (TERMINAL_QUEUE.has(status)) row.completedAt = iso(now);
        return this._copy(row);
    }
    async get(taskId, ownerId) {
        const row = this.byTask.get(taskId);
        if (!row || row.ownerId !== ownerId) return null;
        return this._copy(row);
    }
    async getByExecution(executionId) {
        const taskId = this.byExecution.get(executionId);
        if (!taskId) return null;
        return this._copy(this.byTask.get(taskId));
    }
    async listByOwner(ownerId) {
        const out = [];
        for (const row of this.byTask.values()) {
            if (row.ownerId === ownerId) out.push(this._copy(row));
        }
        out.sort(compareQueueItems);
        return out;
    }
    // Owner-scoped, unfenced: explicit user pause/cancel always wins over
    // whichever worker (if any) currently holds the item. The holder's
    // next heartbeat then fails closed via the execution authority.
    async forceStatus({ taskId, ownerId, status, now }) {
        const row = this.byTask.get(taskId);
        if (!row || row.ownerId !== ownerId) return null;
        if (TERMINAL_QUEUE.has(row.queueStatus)) return this._copy(row);
        if (status !== 'paused' && status !== 'cancelled') return null;
        row.queueStatus = status;
        row.workerId = null;
        row.leaseExpiresAt = null;
        if (status === 'cancelled') row.completedAt = iso(now);
        return this._copy(row);
    }
    // Owner-scoped, unfenced requeue of a paused entry (approval/resume
    // path). Only paused entries move; everything else is returned as-is.
    async requeue({ taskId, ownerId, executionId, now }) {
        const row = this.byTask.get(taskId);
        if (!row || row.ownerId !== ownerId || row.executionId !== executionId) return null;
        if (row.queueStatus !== 'paused') return this._copy(row);
        row.queueStatus = RUNNABLE;
        row.availableAt = iso(now);
        row.workerId = null;
        row.leaseExpiresAt = null;
        return this._copy(row);
    }
    // Unfenced parked/terminal mirror: once the execution authorities
    // report a non-runnable lifecycle state, the queue must reflect it no
    // matter which worker (if any) still holds the item. Terminal states
    // are sinks and paused only ever returns via explicit resume, so this
    // can never resurrect or reorder work; a stale holder's later fenced
    // mutations fail closed because the item left claimed|running.
    async mirrorTerminal({ taskId, ownerId, executionId, status, now }) {
        const row = this.byTask.get(taskId);
        if (!row || row.ownerId !== ownerId || row.executionId !== executionId) return null;
        if (!['completed', 'failed', 'cancelled', 'stale', 'paused'].includes(status)) return null;
        if (TERMINAL_QUEUE.has(row.queueStatus)) return this._copy(row);
        row.queueStatus = status;
        row.workerId = null;
        row.leaseExpiresAt = null;
        if (status !== 'paused') row.completedAt = iso(now);
        return this._copy(row);
    }
    async clearForTests() {
        this.byTask.clear();
        this.byExecution.clear();
    }
}

class DbTaskQueueStore {
    async ensure() {
        const s = db.getSql();
        if (!s) throw new Error('DATABASE_URL not configured');
        if (!this._ddlDone) {
            await db.withRetry(() => s`
    CREATE TABLE IF NOT EXISTS agent_task_queue (
        task_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        execution_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        priority TEXT NOT NULL,
        priority_rank INTEGER NOT NULL,
        queue_status TEXT NOT NULL,
        enqueued_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        claimed_at TIMESTAMPTZ,
        completed_at TIMESTAMPTZ,
        attempt INTEGER NOT NULL DEFAULT 0,
        worker_id TEXT,
        lease_expires_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
            `);
            await db.withRetry(() => s`CREATE INDEX IF NOT EXISTS idx_agent_task_queue_owner ON agent_task_queue (owner_id)`);
            await db.withRetry(() => s`CREATE INDEX IF NOT EXISTS idx_agent_task_queue_runnable ON agent_task_queue (queue_status, available_at)`);
            this._ddlDone = true;
        }
        return s;
    }
    map(row) {
        if (!row) return null;
        return {
            taskId: row.taskId,
            planId: row.planId,
            executionId: row.executionId,
            ownerId: row.ownerId,
            workspaceId: row.workspaceId,
            priority: row.priority,
            queueStatus: row.queueStatus,
            enqueuedAt: row.enqueuedAt instanceof Date ? row.enqueuedAt.toISOString() : row.enqueuedAt,
            availableAt: row.availableAt instanceof Date ? row.availableAt.toISOString() : row.availableAt,
            claimedAt: row.claimedAt instanceof Date ? row.claimedAt.toISOString() : (row.claimedAt || null),
            completedAt: row.completedAt instanceof Date ? row.completedAt.toISOString() : (row.completedAt || null),
            attempt: row.attempt,
            workerId: row.workerId || null,
            leaseExpiresAt: row.leaseExpiresAt instanceof Date ? row.leaseExpiresAt.toISOString() : (row.leaseExpiresAt || null)
        };
    }
    columns() {
        return `task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"`;
    }
    async enqueue(record) {
        const s = await this.ensure();
        const rows = await db.withRetry(() => s`
            INSERT INTO agent_task_queue
                (task_id, plan_id, execution_id, owner_id, workspace_id, priority, priority_rank, queue_status, enqueued_at, available_at, attempt)
            VALUES (${record.taskId}, ${record.planId}, ${record.executionId}, ${record.ownerId}, ${record.workspaceId},
                    ${record.priority}, ${PRIORITY_RANK[record.priority] ?? 1}, 'queued', ${record.enqueuedAt}::timestamptz, ${record.availableAt}::timestamptz, 0)
            ON CONFLICT (execution_id) DO NOTHING
            RETURNING task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                      owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                      enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                      completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"
        `);
        if (rows[0]) return this.map(rows[0]);
        const existing = await db.withRetry(() => s`
            SELECT task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                   owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                   enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                   completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"
            FROM agent_task_queue WHERE execution_id = ${record.executionId}
        `);
        return this.map(existing[0] || null);
    }
    async claimNext({ workerId, now, leaseMs }) {
        const s = await this.ensure();
        const nowIso = iso(now);
        const leaseIso = iso(now + leaseMs);
        const rows = await db.withRetry(() => s`
            UPDATE agent_task_queue AS q
            SET queue_status = 'claimed', worker_id = ${workerId}, claimed_at = ${nowIso}::timestamptz,
                lease_expires_at = ${leaseIso}::timestamptz, attempt = q.attempt + 1, updated_at = NOW()
            WHERE q.execution_id IN (
                SELECT execution_id FROM agent_task_queue
                WHERE (queue_status = 'queued' AND available_at <= ${nowIso}::timestamptz)
                   OR (queue_status IN ('claimed', 'running')
                       AND lease_expires_at IS NOT NULL AND lease_expires_at <= ${nowIso}::timestamptz)
                ORDER BY priority_rank ASC, available_at ASC, enqueued_at ASC, task_id ASC
                LIMIT 1
                FOR UPDATE SKIP LOCKED
            )
            RETURNING task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                      owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                      enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                      completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"
        `);
        return this.map(rows[0] || null);
    }
    async heartbeat({ taskId, ownerId, executionId, workerId, now, leaseMs }) {
        const s = await this.ensure();
        const nowIso = iso(now);
        const rows = await db.withRetry(() => s`
            UPDATE agent_task_queue
            SET lease_expires_at = ${iso(now + leaseMs)}::timestamptz, updated_at = NOW()
            WHERE task_id = ${taskId} AND owner_id = ${ownerId} AND execution_id = ${executionId}
              AND worker_id = ${workerId} AND queue_status IN ('claimed', 'running')
              AND lease_expires_at IS NOT NULL AND lease_expires_at > ${nowIso}::timestamptz
            RETURNING task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                      owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                      enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                      completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"
        `);
        return this.map(rows[0] || null);
    }
    async markRunning({ taskId, ownerId, executionId, workerId }) {
        const s = await this.ensure();
        const rows = await db.withRetry(() => s`
            UPDATE agent_task_queue
            SET queue_status = 'running', updated_at = NOW()
            WHERE task_id = ${taskId} AND owner_id = ${ownerId} AND execution_id = ${executionId}
              AND worker_id = ${workerId} AND queue_status = 'claimed'
            RETURNING task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                      owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                      enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                      completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"
        `);
        return this.map(rows[0] || null);
    }
    async release({ taskId, ownerId, executionId, workerId, status, availableAt = null, now }) {
        if (!QUEUE_STATUSES.includes(status) || status === 'claimed' || status === 'running') return null;
        const s = await this.ensure();
        const nowIso = iso(now);
        const rows = await db.withRetry(() => s`
            UPDATE agent_task_queue
            SET queue_status = ${status}, worker_id = NULL, lease_expires_at = NULL,
                available_at = CASE WHEN ${status} = 'queued' THEN COALESCE(${availableAt}::timestamptz, ${nowIso}::timestamptz) ELSE available_at END,
                completed_at = CASE WHEN ${status} IN ('completed', 'failed', 'cancelled', 'stale') THEN ${nowIso}::timestamptz ELSE completed_at END,
                updated_at = NOW()
            WHERE task_id = ${taskId} AND owner_id = ${ownerId} AND execution_id = ${executionId}
              AND worker_id = ${workerId} AND queue_status IN ('claimed', 'running')
            RETURNING task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                      owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                      enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                      completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"
        `);
        return this.map(rows[0] || null);
    }
    async get(taskId, ownerId) {
        const s = db.getSql();
        if (!s) return null;
        const rows = await db.withRetry(() => s`
            SELECT task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                   owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                   enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                   completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"
            FROM agent_task_queue WHERE task_id = ${taskId} AND owner_id = ${ownerId}
        `);
        return this.map(rows[0] || null);
    }
    async getByExecution(executionId) {
        const s = db.getSql();
        if (!s) return null;
        const rows = await db.withRetry(() => s`
            SELECT task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                   owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                   enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                   completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"
            FROM agent_task_queue WHERE execution_id = ${executionId}
        `);
        return this.map(rows[0] || null);
    }
    async listByOwner(ownerId) {
        const s = db.getSql();
        if (!s) return [];
        const rows = await db.withRetry(() => s`
            SELECT task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                   owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                   enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                   completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"
            FROM agent_task_queue WHERE owner_id = ${ownerId}
            ORDER BY priority_rank ASC, available_at ASC, enqueued_at ASC, task_id ASC
        `);
        return rows.map((r) => this.map(r));
    }
    async forceStatus({ taskId, ownerId, status, now }) {
        if (status !== 'paused' && status !== 'cancelled') return null;
        const s = await this.ensure();
        const nowIso = iso(now);
        const rows = await db.withRetry(() => s`
            UPDATE agent_task_queue
            SET queue_status = ${status}, worker_id = NULL, lease_expires_at = NULL,
                completed_at = CASE WHEN ${status} = 'cancelled' THEN ${nowIso}::timestamptz ELSE completed_at END,
                updated_at = NOW()
            WHERE task_id = ${taskId} AND owner_id = ${ownerId} AND queue_status NOT IN ('completed', 'failed', 'cancelled', 'stale')
            RETURNING task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                      owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                      enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                      completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"
        `);
        if (rows[0]) return this.map(rows[0]);
        return this.get(taskId, ownerId);
    }
    async requeue({ taskId, ownerId, executionId, now }) {
        const s = await this.ensure();
        const nowIso = iso(now);
        const rows = await db.withRetry(() => s`
            UPDATE agent_task_queue
            SET queue_status = 'queued', available_at = ${nowIso}::timestamptz,
                worker_id = NULL, lease_expires_at = NULL, updated_at = NOW()
            WHERE task_id = ${taskId} AND owner_id = ${ownerId} AND execution_id = ${executionId}
              AND queue_status = 'paused'
            RETURNING task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                      owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                      enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                      completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"
        `);
        if (rows[0]) return this.map(rows[0]);
        return this.getByExecution(executionId);
    }
    async mirrorTerminal({ taskId, ownerId, executionId, status, now }) {
        if (!['completed', 'failed', 'cancelled', 'stale', 'paused'].includes(status)) return null;
        const s = await this.ensure();
        const nowIso = iso(now);
        const rows = await db.withRetry(() => s`
            UPDATE agent_task_queue
            SET queue_status = ${status}, worker_id = NULL, lease_expires_at = NULL,
                completed_at = CASE WHEN ${status} = 'paused' THEN completed_at ELSE ${nowIso}::timestamptz END,
                updated_at = NOW()
            WHERE task_id = ${taskId} AND owner_id = ${ownerId} AND execution_id = ${executionId}
              AND queue_status NOT IN ('completed', 'failed', 'cancelled', 'stale')
            RETURNING task_id AS "taskId", plan_id AS "planId", execution_id AS "executionId",
                      owner_id AS "ownerId", workspace_id AS "workspaceId", priority, queue_status AS "queueStatus",
                      enqueued_at AS "enqueuedAt", available_at AS "availableAt", claimed_at AS "claimedAt",
                      completed_at AS "completedAt", attempt, worker_id AS "workerId", lease_expires_at AS "leaseExpiresAt"
        `);
        if (rows[0]) return this.map(rows[0]);
        return this.getByExecution(executionId);
    }
    async clearForTests() {
        // No global wipe: tests use isolated ids / memory fallback.
    }
}

let sharedMemory = null;
function sharedMemoryStore() {
    if (!sharedMemory) sharedMemory = new MemoryTaskQueueStore();
    return sharedMemory;
}

function resetSharedMemoryForTests() {
    sharedMemory = null;
}

// Maps a (plan, task) lifecycle snapshot to a queue disposition.
// Returns 'completed' | 'failed' | 'cancelled' | 'paused' | 'stale' or
// null when the execution is still runnable.
function mapExecutionOutcome(planStatus, taskStatus) {
    if (planStatus === 'cancelled' || taskStatus === 'cancelled') return 'cancelled';
    if (planStatus === 'failed' || taskStatus === 'failed') return 'failed';
    if (planStatus === 'completed' && taskStatus === 'completed') return 'completed';
    if (planStatus === 'paused' || taskStatus === 'paused' || taskStatus === 'waiting_approval') return 'paused';
    if (planStatus === 'executing' && taskStatus === 'running') return null;
    return 'stale';
}

class TaskQueueService {
    constructor({ store = null, plans = null, tasks = null, now = () => Date.now() } = {}) {
        this.store = store || sharedMemoryStore();
        this.plans = plans;
        this.tasks = tasks;
        this.now = now;
    }

    static default() {
        return new TaskQueueService(db.getSql() ? new DbTaskQueueStore() : sharedMemoryStore());
    }

    // Enqueue is validated against the execution authorities: the Plan
    // must be executing, the Task running, and every id cross-consistent.
    // Terminal/paused/approval plans and tasks are rejected here, so they
    // can never enter the runnable queue by mistake. Same executionId is
    // idempotent (returns the existing entry, never a duplicate).
    async enqueueExecution({ taskId, planId, executionId, ownerId, now = this.now() } = {}) {
        const who = checkOwner(ownerId);
        checkId(taskId, TASK_ID_RE, 'taskId');
        checkId(planId, PLAN_ID_RE, 'planId');
        checkId(executionId, EXECUTION_ID_RE, 'executionId');
        if (!this.plans || !this.tasks) {
            throw queueError(500, 'QUEUE_NOT_CONFIGURED', 'queue has no plan/task services');
        }
        const existing = await this.store.getByExecution(executionId);
        if (existing) {
            if (existing.ownerId !== who) {
                throw queueError(409, 'QUEUE_OWNER_MISMATCH', 'executionId is already queued for another owner');
            }
            // Approval/resume path: a paused entry for the same live
            // execution returns to runnable; anything else is idempotent.
            if (existing.queueStatus === 'paused') {
                return this.store.requeue({ taskId: existing.taskId, ownerId: who, executionId, now });
            }
            return existing;
        }
        let plan;
        let task;
        try {
            plan = await this.plans.getPlan(planId, who);
            task = await this.tasks.getTask(taskId, who);
        } catch (error) {
            throw queueError(409, 'QUEUE_EXECUTION_MISMATCH', 'plan or task is not available for queueing');
        }
        const consistent = plan && task && plan.ownerId === who && task.ownerId === who &&
            plan.taskId === taskId && task.planId === planId &&
            plan.executionId === executionId && task.executionId === executionId &&
            plan.status === 'executing' && task.status === 'running' &&
            typeof task.workspaceId === 'string' && task.workspaceId;
        if (!consistent) {
            throw queueError(409, 'QUEUE_EXECUTION_MISMATCH', 'plan/task are not in a queueable executing state');
        }
        const priority = VALID_PRIORITIES.includes(task.priority) ? task.priority : 'normal';
        const at = iso(now);
        return this.store.enqueue({
            taskId, planId, executionId, ownerId: who, workspaceId: task.workspaceId,
            priority, enqueuedAt: at, availableAt: at
        });
    }

    async claimNextExecution({ workerId, leaseMs, now = this.now() } = {}) {
        checkWorkerId(workerId);
        checkPositiveInt(leaseMs, 'leaseMs');
        checkPositiveInt(now, 'now');
        return this.store.claimNext({ workerId, now, leaseMs });
    }

    async heartbeatExecution({ taskId, ownerId, executionId, workerId, leaseMs, now = this.now() } = {}) {
        checkId(taskId, TASK_ID_RE, 'taskId');
        checkOwner(ownerId);
        checkId(executionId, EXECUTION_ID_RE, 'executionId');
        checkWorkerId(workerId);
        return this.store.heartbeat({ taskId, ownerId, executionId, workerId, now, leaseMs });
    }

    async markExecutionRunning({ taskId, ownerId, executionId, workerId } = {}) {
        checkId(taskId, TASK_ID_RE, 'taskId');
        checkOwner(ownerId);
        checkId(executionId, EXECUTION_ID_RE, 'executionId');
        checkWorkerId(workerId);
        return this.store.markRunning({ taskId, ownerId, executionId, workerId });
    }

    // Fenced release: only the holding worker can move its item, so a
    // stale worker can never overwrite newer queue state.
    async releaseExecution({ taskId, ownerId, executionId, workerId, status, availableAt = null, now = this.now() } = {}) {
        checkId(taskId, TASK_ID_RE, 'taskId');
        checkOwner(ownerId);
        checkId(executionId, EXECUTION_ID_RE, 'executionId');
        checkWorkerId(workerId);
        if (!QUEUE_STATUSES.includes(status) || status === 'claimed' || status === 'running') {
            throw queueError(400, 'QUEUE_INVALID', `status cannot be released to ${status}`);
        }
        return this.store.release({ taskId, ownerId, executionId, workerId, status, availableAt, now });
    }

    async requeueAfterFailure({ taskId, ownerId, executionId, workerId, delayMs, now = this.now() } = {}) {
        checkPositiveInt(delayMs, 'delayMs');
        return this.releaseExecution({ taskId, ownerId, executionId, workerId, status: 'queued', availableAt: iso(now + delayMs), now });
    }

    async pauseExecution({ taskId, ownerId, now = this.now() } = {}) {
        checkId(taskId, TASK_ID_RE, 'taskId');
        checkOwner(ownerId);
        return this.store.forceStatus({ taskId, ownerId, status: 'paused', now });
    }

    // Mirrors an authoritative non-runnable lifecycle state into the queue
    // regardless of holder (see store.mirrorTerminal for why this is safe).
    async mirrorTerminalExecution({ taskId, ownerId, executionId, status, now = this.now() } = {}) {
        checkId(taskId, TASK_ID_RE, 'taskId');
        checkOwner(ownerId);
        checkId(executionId, EXECUTION_ID_RE, 'executionId');
        if (!['completed', 'failed', 'cancelled', 'stale', 'paused'].includes(status)) {
            throw queueError(400, 'QUEUE_INVALID', `status cannot be mirrored as ${status}`);
        }
        const current = await this.store.getByExecution(executionId);
        if (!current || current.ownerId !== ownerId || current.taskId !== taskId) return null;
        return this.store.mirrorTerminal({ taskId, ownerId, executionId, status, now });
    }

    async cancelExecution({ taskId, ownerId, now = this.now() } = {}) {
        checkId(taskId, TASK_ID_RE, 'taskId');
        checkOwner(ownerId);
        return this.store.forceStatus({ taskId, ownerId, status: 'cancelled', now });
    }

    async getQueueEntry(taskId, ownerId) {
        checkId(taskId, TASK_ID_RE, 'taskId');
        checkOwner(ownerId);
        return this.store.get(taskId, ownerId);
    }

    async findExecution({ executionId, ownerId } = {}) {
        checkId(executionId, EXECUTION_ID_RE, 'executionId');
        checkOwner(ownerId);
        const entry = await this.store.getByExecution(executionId);
        if (!entry || entry.ownerId !== ownerId) return null;
        return entry;
    }

    async listQueue(ownerId) {
        checkOwner(ownerId);
        return this.store.listByOwner(ownerId);
    }
}

module.exports = {
    TaskQueueService,
    MemoryTaskQueueStore,
    DbTaskQueueStore,
    QUEUE_STATUSES,
    TERMINAL_QUEUE,
    PRIORITY_RANK,
    mapExecutionOutcome,
    compareQueueItems,
    resetSharedMemoryForTests
};
