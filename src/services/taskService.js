// P4-1 Task Model + P4-2 persistent Task State.
//
// A Task is server-side, owner-scoped work metadata bound to one
// conversation and one workspace:
//
//   { taskId, ownerId, conversationId, workspaceId,
//     title, goal, status, priority, createdAt, updatedAt,
//     checkpointId, proposalId, executionId, planId }
//
// Layering notes (deliberate boundaries for later P4 phases):
// - Execution references are metadata only. Checkpoint state, proposal
//   changes, and agent-loop state remain in their existing services.
// - No planner, no queue, no retry API, no Task UI surface.
// - Conversation metadata is client-side/localStorage state and is not an
//   authoritative backend resource. The backend validates the opaque
//   conversationId format but does not claim to validate conversation-to-
//   space membership. workspaceId is verified through WorkspaceService.
//
// Persistence mirrors WorkspaceService/AgentCheckpointService: a
// DbTaskStore (Neon agent_tasks table when DATABASE_URL is set, lazy DDL,
// parameterized queries only) with a process-local MemoryTaskStore
// fallback. No third storage kind.
const crypto = require('crypto');
const db = require('../db/db');
const { WorkspaceService } = require('./workspaceService');

const STATUSES = ['pending', 'running', 'waiting_approval', 'paused', 'completed', 'failed', 'cancelled'];
const TERMINAL = new Set(['completed', 'failed', 'cancelled']);
const PRIORITIES = ['low', 'normal', 'high'];

// Explicit transition policy. Terminal states are final; there is no
// retry/resume API in this phase.
const TRANSITIONS = {
    pending: new Set(['running', 'cancelled']),
    running: new Set(['waiting_approval', 'paused', 'failed', 'cancelled', 'completed']),
    waiting_approval: new Set(['running', 'cancelled']),
    paused: new Set(['running', 'cancelled']),
    completed: new Set(),
    failed: new Set(),
    cancelled: new Set()
};

const TITLE_MAX = 200;
const GOAL_MAX = 10000;
const LIST_DEFAULT_LIMIT = 100;
const LIST_MAX_LIMIT = 200;

const TASK_ID_RE = /^task_[0-9a-f]{24}$/;
// Conversation ids come from the frontend conversation system
// (conversation-<id>); legacy ids are accepted in the same safe shape.
const CONVERSATION_ID_RE = /^conversation-[a-zA-Z0-9][a-zA-Z0-9._-]{0,114}$/;

function taskError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

function iso(v) {
    if (!v) return new Date(0).toISOString();
    if (v instanceof Date) return v.toISOString();
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? new Date(0).toISOString() : d.toISOString();
}

function checkOwner(ownerId) {
    if (!ownerId || typeof ownerId !== 'string' || !ownerId.trim() || ownerId.length > 256) {
        throw taskError(400, 'TASK_INVALID', 'ownerId is required');
    }
    return ownerId.trim();
}

function checkTaskId(taskId) {
    if (typeof taskId !== 'string' || !TASK_ID_RE.test(taskId)) {
        throw taskError(400, 'TASK_INVALID', 'taskId must match task_<24 hex>');
    }
    return taskId;
}

function checkConversationId(conversationId) {
    if (typeof conversationId !== 'string' || !CONVERSATION_ID_RE.test(conversationId)) {
        throw taskError(400, 'TASK_INVALID', 'conversationId must be a safe identifier');
    }
    return conversationId;
}

function checkTitle(title, { allowUndefined = false } = {}) {
    if (title === undefined && allowUndefined) return undefined;
    if (typeof title !== 'string' || !title.trim()) {
        throw taskError(400, 'TASK_INVALID', 'title must be a non-empty string');
    }
    const t = title.trim();
    if (t.length > TITLE_MAX) {
        throw taskError(400, 'TASK_INVALID', `title must be at most ${TITLE_MAX} characters`);
    }
    return t;
}

function checkGoal(goal, { allowUndefined = false } = {}) {
    if (goal === undefined && allowUndefined) return undefined;
    if (typeof goal !== 'string' || !goal.trim()) {
        throw taskError(400, 'TASK_INVALID', 'goal must be a non-empty string');
    }
    const t = goal.trim();
    if (t.length > GOAL_MAX) {
        throw taskError(400, 'TASK_INVALID', `goal must be at most ${GOAL_MAX} characters`);
    }
    return t;
}

function checkPriority(priority, { allowUndefined = false } = {}) {
    if (priority === undefined && allowUndefined) return undefined;
    if (!PRIORITIES.includes(priority)) {
        throw taskError(400, 'TASK_INVALID', `priority must be one of: ${PRIORITIES.join(', ')}`);
    }
    return priority;
}

function checkMetadata(metadata) {
    if (metadata === undefined || metadata === null) return {};
    if (typeof metadata !== 'object' || Array.isArray(metadata)) {
        throw taskError(400, 'TASK_INVALID', 'metadata must be an object');
    }
    let serialized;
    try { serialized = JSON.stringify(metadata); } catch {
        throw taskError(400, 'TASK_INVALID', 'metadata must be JSON serializable');
    }
    if (serialized.length > 4000) {
        throw taskError(400, 'TASK_INVALID', 'metadata must be at most 4000 bytes');
    }
    return JSON.parse(serialized);
}

function checkStatus(status) {
    if (!STATUSES.includes(status)) {
        throw taskError(400, 'TASK_INVALID', `status must be one of: ${STATUSES.join(', ')}`);
    }
    return status;
}

function checkTransition(from, to) {
    checkStatus(to);
    if (from === to) return to;
    if (!TRANSITIONS[from] || !TRANSITIONS[from].has(to)) {
        throw taskError(400, 'TASK_INVALID_TRANSITION', `status cannot move from ${from} to ${to}`);
    }
    return to;
}

function checkLimit(limit) {
    if (limit === undefined || limit === null) return LIST_DEFAULT_LIMIT;
    const n = typeof limit === 'string' ? Number(limit) : limit;
    if (!Number.isInteger(n) || n < 1 || n > LIST_MAX_LIMIT) {
        throw taskError(400, 'TASK_INVALID', `limit must be an integer between 1 and ${LIST_MAX_LIMIT}`);
    }
    return n;
}

function newTaskId() {
    return `task_${crypto.randomBytes(12).toString('hex')}`;
}

function compareTasks(a, b) {
    if (a.updatedAt !== b.updatedAt) return a.updatedAt < b.updatedAt ? 1 : -1;
    if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? 1 : -1;
    return a.taskId < b.taskId ? -1 : (a.taskId > b.taskId ? 1 : 0);
}

class MemoryTaskStore {
    constructor() {
        this.rows = new Map(); // taskId -> record
    }
    async create(record) {
        if (this.rows.has(record.taskId)) return null;
        const now = new Date().toISOString();
        const row = {
            planId: null,
            checkpointId: null,
            proposalId: null,
            executionId: null,
            ...record,
            metadata: record.metadata && typeof record.metadata === 'object' && !Array.isArray(record.metadata)
                ? record.metadata
                : {},
            createdAt: now,
            updatedAt: now
        };
        this.rows.set(row.taskId, row);
        return { ...row };
    }
    async getById(taskId, ownerId) {
        const row = this.rows.get(taskId);
        return row && row.ownerId === ownerId ? { ...row } : null;
    }
    async listByOwner(ownerId, { conversationId = null, workspaceId = null, status = null, limit = LIST_DEFAULT_LIMIT } = {}) {
        const out = [];
        for (const row of this.rows.values()) {
            if (row.ownerId !== ownerId) continue;
            if (conversationId !== null && row.conversationId !== conversationId) continue;
            if (workspaceId !== null && row.workspaceId !== workspaceId) continue;
            if (status !== null && row.status !== status) continue;
            out.push({ ...row });
        }
        out.sort(compareTasks);
        return out.slice(0, limit);
    }
    async update(taskId, ownerId, expectedStatus, patch, expectedExecutionId = null, expectedPlanId = undefined) {
        const row = this.rows.get(taskId);
        if (!row || row.ownerId !== ownerId || row.status !== expectedStatus || row.executionId !== expectedExecutionId ||
            (expectedPlanId !== undefined && row.planId !== expectedPlanId)) return null;
        if (patch.executionId !== undefined && patch.executionId !== null) {
            for (const other of this.rows.values()) {
                if (other.taskId !== taskId && other.executionId === patch.executionId) return null;
            }
        }
        if (patch.title !== undefined) row.title = patch.title;
        if (patch.goal !== undefined) row.goal = patch.goal;
        if (patch.status !== undefined) row.status = patch.status;
        if (patch.priority !== undefined) row.priority = patch.priority;
        if (patch.checkpointId !== undefined) row.checkpointId = patch.checkpointId;
        if (patch.proposalId !== undefined) row.proposalId = patch.proposalId;
        if (patch.executionId !== undefined) row.executionId = patch.executionId;
        if (patch.metadata !== undefined && patch.metadata && typeof patch.metadata === 'object') {
            row.metadata = { ...(row.metadata || {}), ...patch.metadata };
        }
        row.updatedAt = new Date().toISOString();
        return { ...row };
    }
    async attachPlan(taskId, ownerId, expectedPlanId, planId) {
        const row = this.rows.get(taskId);
        if (!row || row.ownerId !== ownerId || row.planId !== expectedPlanId || row.status !== 'pending' || row.executionId) return null;
        row.planId = planId;
        row.updatedAt = new Date().toISOString();
        return { ...row };
    }
    async clearForTests() {
        this.rows.clear();
    }
}

class DbTaskStore {
    // Optional sql-provider injection exists only as a test seam so the
    // SQL paths (mapping, conflict, filtering) are unit-testable without
    // a live database. Production always uses db.getSql().
    constructor(sqlProvider) {
        this.sqlProvider = sqlProvider || null;
        this._ddlDone = false;
    }
    async ensure() {
        const s = this.sqlProvider ? this.sqlProvider() : db.getSql();
        if (!s) throw new Error('DATABASE_URL not configured');
        if (!this._ddlDone) {
            await db.withRetry(() => s`
    CREATE TABLE IF NOT EXISTS agent_tasks (
        task_id TEXT PRIMARY KEY,
        owner_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        workspace_id TEXT NOT NULL,
        title TEXT NOT NULL,
        goal TEXT NOT NULL,
        status TEXT NOT NULL CHECK (status IN ('pending','running','waiting_approval','paused','completed','failed','cancelled')),
        priority TEXT NOT NULL CHECK (priority IN ('low','normal','high')),
        checkpoint_id TEXT,
        proposal_id TEXT,
        execution_id TEXT,
        plan_id TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
            `);
            await db.withRetry(() => s`ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS checkpoint_id TEXT`);
            await db.withRetry(() => s`ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS proposal_id TEXT`);
            await db.withRetry(() => s`ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS execution_id TEXT`);
            await db.withRetry(() => s`ALTER TABLE agent_tasks ADD COLUMN IF NOT EXISTS plan_id TEXT`);
            await db.withRetry(() => s`CREATE INDEX IF NOT EXISTS idx_agent_tasks_owner ON agent_tasks (owner_id)`);
            await db.withRetry(() => s`CREATE INDEX IF NOT EXISTS idx_agent_tasks_conversation ON agent_tasks (conversation_id)`);
            await db.withRetry(() => s`CREATE INDEX IF NOT EXISTS idx_agent_tasks_workspace ON agent_tasks (workspace_id)`);
            await db.withRetry(() => s`CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_tasks_execution_id ON agent_tasks (execution_id) WHERE execution_id IS NOT NULL`);
            this._ddlDone = true;
        }
        return s;
    }
    map(row) {
        if (!row) return null;
        return {
            taskId: row.taskId,
            ownerId: row.ownerId,
            conversationId: row.conversationId,
            workspaceId: row.workspaceId,
            title: row.title,
            goal: row.goal,
            status: row.status,
            priority: row.priority,
            checkpointId: row.checkpointId === undefined ? null : row.checkpointId,
            proposalId: row.proposalId === undefined ? null : row.proposalId,
            executionId: row.executionId === undefined ? null : row.executionId,
            planId: row.planId === undefined ? null : row.planId,
            createdAt: iso(row.createdAt),
            updatedAt: iso(row.updatedAt)
        };
    }
    async create(record) {
        const s = await this.ensure();
        const rows = await db.withRetry(() => s`
            INSERT INTO agent_tasks (task_id, owner_id, conversation_id, workspace_id, title, goal, status, priority)
            VALUES (${record.taskId}, ${record.ownerId}, ${record.conversationId}, ${record.workspaceId}, ${record.title}, ${record.goal}, ${record.status}, ${record.priority})
            ON CONFLICT (task_id) DO NOTHING
            RETURNING task_id AS "taskId", owner_id AS "ownerId", conversation_id AS "conversationId",
                      workspace_id AS "workspaceId", title, goal, status, priority,
                      checkpoint_id AS "checkpointId", proposal_id AS "proposalId", execution_id AS "executionId",
                      plan_id AS "planId",
                      created_at AS "createdAt", updated_at AS "updatedAt"
        `);
        return this.map(rows[0] || null);
    }
    async getById(taskId, ownerId) {
        const s = this.sqlProvider ? this.sqlProvider() : db.getSql();
        if (!s) return null;
        const rows = await db.withRetry(() => s`
            SELECT task_id AS "taskId", owner_id AS "ownerId", conversation_id AS "conversationId",
                   workspace_id AS "workspaceId", title, goal, status, priority,
                   checkpoint_id AS "checkpointId", proposal_id AS "proposalId", execution_id AS "executionId",
                   plan_id AS "planId",
                   created_at AS "createdAt", updated_at AS "updatedAt"
            FROM agent_tasks WHERE task_id = ${taskId} AND owner_id = ${ownerId}
        `);
        return this.map(rows[0] || null);
    }
    async listByOwner(ownerId, { conversationId = null, workspaceId = null, status = null, limit = LIST_DEFAULT_LIMIT } = {}) {
        const s = this.sqlProvider ? this.sqlProvider() : db.getSql();
        if (!s) return [];
        const rows = await db.withRetry(() => s`
            SELECT task_id AS "taskId", owner_id AS "ownerId", conversation_id AS "conversationId",
                   workspace_id AS "workspaceId", title, goal, status, priority,
                   checkpoint_id AS "checkpointId", proposal_id AS "proposalId", execution_id AS "executionId",
                   plan_id AS "planId",
                   created_at AS "createdAt", updated_at AS "updatedAt"
            FROM agent_tasks
            WHERE owner_id = ${ownerId}
              AND (${conversationId}::text IS NULL OR conversation_id = ${conversationId})
              AND (${workspaceId}::text IS NULL OR workspace_id = ${workspaceId})
              AND (${status}::text IS NULL OR status = ${status})
            ORDER BY updated_at DESC, created_at DESC, task_id ASC
            LIMIT ${limit}
        `);
        return rows.map((r) => this.map(r));
    }
    async update(taskId, ownerId, expectedStatus, patch, expectedExecutionId = null, expectedPlanId = undefined) {
        const s = await this.ensure();
        const rows = await db.withRetry(() => s`
            UPDATE agent_tasks
            SET title = COALESCE(${patch.title !== undefined ? patch.title : null}, title),
                goal = COALESCE(${patch.goal !== undefined ? patch.goal : null}, goal),
                status = COALESCE(${patch.status !== undefined ? patch.status : null}, status),
                priority = COALESCE(${patch.priority !== undefined ? patch.priority : null}, priority),
                checkpoint_id = CASE WHEN ${patch.checkpointId !== undefined} THEN ${patch.checkpointId === undefined ? null : patch.checkpointId} ELSE checkpoint_id END,
                proposal_id = CASE WHEN ${patch.proposalId !== undefined} THEN ${patch.proposalId === undefined ? null : patch.proposalId} ELSE proposal_id END,
                execution_id = CASE WHEN ${patch.executionId !== undefined} THEN ${patch.executionId === undefined ? null : patch.executionId} ELSE execution_id END,
                updated_at = NOW()
                        WHERE task_id = ${taskId} AND owner_id = ${ownerId} AND status = ${expectedStatus}
                            AND execution_id IS NOT DISTINCT FROM ${expectedExecutionId}
                                AND (${expectedPlanId === undefined} OR plan_id IS NOT DISTINCT FROM ${expectedPlanId === undefined ? null : expectedPlanId})
            RETURNING task_id AS "taskId", owner_id AS "ownerId", conversation_id AS "conversationId",
                      workspace_id AS "workspaceId", title, goal, status, priority,
                      checkpoint_id AS "checkpointId", proposal_id AS "proposalId", execution_id AS "executionId",
                            plan_id AS "planId",
                      created_at AS "createdAt", updated_at AS "updatedAt"
        `);
        return this.map(rows[0] || null);
    }
    async attachPlan(taskId, ownerId, expectedPlanId, planId) {
        const s = await this.ensure();
        const rows = await db.withRetry(() => s`
            UPDATE agent_tasks
            SET plan_id = ${planId}, updated_at = NOW()
            WHERE task_id = ${taskId} AND owner_id = ${ownerId}
              AND plan_id IS NOT DISTINCT FROM ${expectedPlanId}
                            AND status = 'pending' AND execution_id IS NULL
            RETURNING task_id AS "taskId", owner_id AS "ownerId", conversation_id AS "conversationId",
                      workspace_id AS "workspaceId", title, goal, status, priority,
                      checkpoint_id AS "checkpointId", proposal_id AS "proposalId", execution_id AS "executionId",
                      plan_id AS "planId", created_at AS "createdAt", updated_at AS "updatedAt"
        `);
        return this.map(rows[0] || null);
    }
    async clearForTests() {
        // No global wipe: tests use isolated ids / memory fallback.
    }
}

let sharedMemory = null;
function sharedMemoryStore() {
    if (!sharedMemory) sharedMemory = new MemoryTaskStore();
    return sharedMemory;
}

function resetSharedMemoryForTests() {
    sharedMemory = null;
    // SQLite-backed stores share one local DB per process; tests reset it too so
    // per-test isolation matches the old memory-store behaviour.
    require('../db/sqliteDb').resetTestDatabase();
}

const { SqliteTaskStore } = require('./sqliteStorageAdapters');

class TaskService {
    constructor(store, workspaceService = null) {
        this.store = store || sharedMemoryStore();
        this.workspaceService = workspaceService;
    }
    // P1.5: SQLite is the single local write authority for Tasks. Neon is no
    // longer auto-selected and there is deliberately NO memory fallback: a
    // storage failure must surface instead of quietly becoming process state.
    // MemoryTaskStore stays available for explicit construction in unit tests.
    static default() {
        return new TaskService(new SqliteTaskStore());
    }
    // createTask validates everything up front, including an
    // owner-scoped workspace existence check. Status is always pending
    // at creation (callers cannot mint running/completed tasks).
    async createTask(input = {}) {
        if (!input || typeof input !== 'object' || Array.isArray(input)) {
            throw taskError(400, 'TASK_INVALID', 'task input must be an object');
        }
        const allowed = ['ownerId', 'conversationId', 'workspaceId', 'title', 'goal', 'priority', 'status', 'workspaceService', 'metadata'];
        const unknown = Object.keys(input).find((key) => !allowed.includes(key));
        if (unknown) throw taskError(400, 'TASK_INVALID', `field "${unknown}" is not allowed`);
        const { ownerId, conversationId, workspaceId, title, goal, priority, status, workspaceService = null } = input;
        // P5.18: creation-time routing metadata (e.g. the operator's worker
        // choice) is opaque Task metadata. It is not execution state and can
        // never change the status or the identity fields.
        const metadata = checkMetadata(input.metadata);
        const who = checkOwner(ownerId);
        const conv = checkConversationId(conversationId);
        if (typeof workspaceId !== 'string' || !workspaceId) {
            throw taskError(400, 'TASK_INVALID', 'workspaceId must be a non-empty string');
        }
        const cleanTitle = checkTitle(title);
        const cleanGoal = checkGoal(goal);
        const cleanPriority = priority === undefined ? 'normal' : checkPriority(priority);
        if (status !== undefined) {
            throw taskError(400, 'TASK_INVALID', 'status cannot be set at creation');
        }
        const wsSvc = workspaceService || this.workspaceService || WorkspaceService.default();
        await wsSvc.getById(workspaceId, who);
        const rec = await this.store.create({
            taskId: newTaskId(),
            ownerId: who,
            conversationId: conv,
            workspaceId,
            title: cleanTitle,
            goal: cleanGoal,
            status: 'pending',
            priority: cleanPriority,
            metadata
        });
        if (!rec) throw taskError(409, 'TASK_CONFLICT', 'task id collision, retry creation');
        return rec;
    }
    // Owner-scoped read: unknown ids and foreign owners are both 404.
    async getTask(taskId, ownerId) {
        const id = checkTaskId(taskId);
        const who = checkOwner(ownerId);
        const rec = await this.store.getById(id, who);
        if (!rec) {
            throw taskError(404, 'TASK_NOT_FOUND', 'task not found');
        }
        return rec;
    }
    async listTasks(ownerId, filters = {}) {
        if (!filters || typeof filters !== 'object' || Array.isArray(filters)) {
            throw taskError(400, 'TASK_INVALID', 'filters must be an object');
        }
        const allowed = ['conversationId', 'workspaceId', 'status', 'limit'];
        const unknown = Object.keys(filters).find((key) => !allowed.includes(key));
        if (unknown) throw taskError(400, 'TASK_INVALID', `filter "${unknown}" is not allowed`);
        const { conversationId = null, workspaceId = null, status = null, limit = undefined } = filters;
        const who = checkOwner(ownerId);
        let conv = null;
        if (conversationId !== undefined && conversationId !== null) conv = checkConversationId(conversationId);
        let ws = null;
        if (workspaceId !== undefined && workspaceId !== null) {
            if (typeof workspaceId !== 'string' || !workspaceId) {
                throw taskError(400, 'TASK_INVALID', 'workspaceId must be a non-empty string');
            }
            ws = workspaceId;
            const wsSvc = this.workspaceService || WorkspaceService.default();
            await wsSvc.getById(ws, who);
        }
        let st = null;
        if (status !== undefined && status !== null) st = checkStatus(status);
        return this.store.listByOwner(who, { conversationId: conv, workspaceId: ws, status: st, limit: checkLimit(limit) });
    }
    // Only title/goal/status/priority are mutable; identity fields and
    // timestamps are immutable. Status moves follow TRANSITIONS.
    async updateTask(taskId, ownerId, patch = {}) {
        const id = checkTaskId(taskId);
        const who = checkOwner(ownerId);
        if (patch === null || typeof patch !== 'object' || Array.isArray(patch)) {
            throw taskError(400, 'TASK_INVALID', 'patch must be an object');
        }
        const allowed = ['title', 'goal', 'status', 'priority'];
        for (const k of Object.keys(patch)) {
            if (!allowed.includes(k)) {
                throw taskError(400, 'TASK_INVALID', `field "${k}" is immutable`);
            }
        }
        if (Object.keys(patch).length === 0) {
            return this.getTask(id, who);
        }
        const current = await this.getTask(id, who);
        const next = {};
        if (patch.title !== undefined) next.title = checkTitle(patch.title);
        if (patch.goal !== undefined) next.goal = checkGoal(patch.goal);
        if (patch.priority !== undefined) next.priority = checkPriority(patch.priority);
        if (patch.status !== undefined) next.status = checkTransition(current.status, patch.status);
        const updated = await this.store.update(id, who, current.status, next, current.executionId);
        if (!updated) {
            const latest = await this.store.getById(id, who);
            if (!latest) throw taskError(404, 'TASK_NOT_FOUND', 'task not found');
            throw taskError(409, 'TASK_CONFLICT', 'task changed while it was being updated');
        }
        return updated;
    }
    // Server-side execution metadata and lifecycle transition are persisted
    // together with owner + expected-status compare-and-set protection.
    async updateTaskExecution(taskId, ownerId, patch = {}, { expectedStatus, status = undefined, expectedPlanId = undefined } = {}) {
        const id = checkTaskId(taskId);
        const who = checkOwner(ownerId);
        if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
            throw taskError(400, 'TASK_INVALID', 'execution patch must be an object');
        }
        if (expectedStatus === undefined) {
            throw taskError(400, 'TASK_INVALID', 'expectedStatus is required');
        }
        checkStatus(expectedStatus);
        if (expectedPlanId !== undefined && expectedPlanId !== null &&
            (typeof expectedPlanId !== 'string' || !/^plan_[0-9a-f]{24}$/.test(expectedPlanId))) {
            throw taskError(400, 'TASK_INVALID', 'expectedPlanId must be a plan_<24 hex> ID or null');
        }
        if (TERMINAL.has(expectedStatus)) {
            throw taskError(409, 'TASK_EXECUTION_CONFLICT', 'terminal task execution cannot be updated');
        }
        const allowed = ['checkpointId', 'proposalId', 'executionId'];
        const unknown = Object.keys(patch).find((key) => !allowed.includes(key));
        if (unknown) throw taskError(400, 'TASK_INVALID', `field "${unknown}" is not an execution reference`);
        const next = {};
        if (patch.checkpointId !== undefined) {
            if (patch.checkpointId !== null && (typeof patch.checkpointId !== 'string' || !/^checkpoint_[0-9a-f]{24}$/.test(patch.checkpointId))) {
                throw taskError(400, 'TASK_INVALID', 'checkpointId must be a checkpoint_<24 hex> ID or null');
            }
            next.checkpointId = patch.checkpointId;
        }
        if (patch.proposalId !== undefined) {
            if (patch.proposalId !== null && (typeof patch.proposalId !== 'string' || !/^prop_[0-9a-f]{32}$/.test(patch.proposalId))) {
                throw taskError(400, 'TASK_INVALID', 'proposalId must be a prop_<32 hex> ID or null');
            }
            next.proposalId = patch.proposalId;
        }
        if (patch.executionId !== undefined) {
            if (patch.executionId !== null && (typeof patch.executionId !== 'string' || !/^execution_[0-9a-f]{24}$/.test(patch.executionId))) {
                throw taskError(400, 'TASK_INVALID', 'executionId must be an execution_<24 hex> ID or null');
            }
            next.executionId = patch.executionId;
        }
        if (Object.keys(next).length === 0 && status === undefined) {
            throw taskError(400, 'TASK_INVALID', 'execution update must contain a reference or status');
        }
        if (status !== undefined) next.status = checkTransition(expectedStatus, status);
        const current = await this.getTask(id, who);
        if (current.status !== expectedStatus) {
            throw taskError(409, 'TASK_CONFLICT', 'task changed while execution was being updated');
        }
        if (expectedPlanId !== undefined && current.planId !== expectedPlanId) {
            throw taskError(409, 'TASK_PLAN_CONFLICT', 'task is no longer bound to the expected Plan');
        }
        const updated = await this.store.update(id, who, expectedStatus, next, current.executionId, expectedPlanId);
        if (!updated) {
            const latest = await this.store.getById(id, who);
            if (!latest) throw taskError(404, 'TASK_NOT_FOUND', 'task not found');
            throw taskError(409, 'TASK_CONFLICT', 'task changed while execution was being updated');
        }
        return updated;
    }
    async attachPlan(taskId, ownerId, planId, { planService = null } = {}) {
        const id = checkTaskId(taskId);
        const who = checkOwner(ownerId);
        if (typeof planId !== 'string' || !/^plan_[0-9a-f]{24}$/.test(planId)) {
            throw taskError(400, 'TASK_INVALID', 'planId must match plan_<24 hex>');
        }
        const task = await this.getTask(id, who);
        const plans = planService || require('./planService').PlanService.default();
        const plan = await plans.getPlan(planId, who);
        if (plan.taskId !== task.taskId) {
            throw taskError(400, 'TASK_PLAN_INVALID', 'plan belongs to another task');
        }
        if (plan.status !== 'draft' && plan.status !== 'ready') {
            throw taskError(409, 'TASK_PLAN_INVALID', `plan cannot be attached while ${plan.status}`);
        }
        if (task.planId === planId) return task;
        if (task.status !== 'pending' || task.executionId) {
            throw taskError(409, 'TASK_PLAN_CONFLICT', 'Plan cannot be changed after Task execution starts');
        }
        const updated = await this.store.attachPlan(id, who, task.planId, planId);
        if (!updated) {
            const latest = await this.getTask(id, who);
            if (latest.planId === planId) return latest;
            throw taskError(409, 'TASK_PLAN_CONFLICT', 'task plan binding changed concurrently');
        }
        return updated;
    }
}

module.exports = {
    TaskService,
    MemoryTaskStore,
    DbTaskStore,
    STATUSES,
    TERMINAL,
    PRIORITIES,
    TRANSITIONS,
    TITLE_MAX,
    GOAL_MAX,
    checkMetadata,
    resetSharedMemoryForTests
};
