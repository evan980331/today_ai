// P4-3 deterministic Plan model and persistence. This module validates and
// stores plans only; it never invokes an Agent, LLM, tool, or execution loop.
const crypto = require('crypto');
const db = require('../db/db');
const { TaskService } = require('./taskService');

const PLAN_STATUSES = ['draft', 'ready', 'executing', 'paused', 'completed', 'failed', 'cancelled'];
const STEP_STATUSES = ['pending', 'ready', 'running', 'completed', 'failed', 'skipped'];
const MAX_PLAN_STEPS = 50;
const MAX_STEP_TITLE = 200;
const MAX_STEP_DESCRIPTION = 5000;
const MAX_PLAN_GOAL = 10000;
const MAX_DEPENDENCIES = 20;
const PLAN_ID_RE = /^plan_[0-9a-f]{24}$/;
const STEP_ID_RE = /^step_[0-9a-f]{24}$/;

function planError(status, code, message, errors = undefined) {
    return Object.assign(new Error(message), { status, code, errors });
}

function checkOwner(ownerId) {
    if (typeof ownerId !== 'string' || !ownerId.trim() || ownerId.length > 256) {
        throw planError(400, 'PLAN_INVALID', 'authenticated owner is required');
    }
    return ownerId.trim();
}

function checkPlanId(planId) {
    if (typeof planId !== 'string' || !PLAN_ID_RE.test(planId)) {
        throw planError(400, 'PLAN_INVALID', 'planId must match plan_<24 hex>');
    }
    return planId;
}

function checkTaskId(taskId) {
    if (typeof taskId !== 'string' || !/^task_[0-9a-f]{24}$/.test(taskId)) {
        throw planError(400, 'PLAN_INVALID', 'taskId must match task_<24 hex>');
    }
    return taskId;
}

function checkGoal(goal) {
    if (typeof goal !== 'string' || !goal.trim()) {
        throw planError(400, 'PLAN_INVALID', 'goal must be a non-empty string');
    }
    const value = goal.trim();
    if (value.length > MAX_PLAN_GOAL) {
        throw planError(400, 'PLAN_INVALID', `goal must be at most ${MAX_PLAN_GOAL} characters`);
    }
    return value;
}

function newId(prefix) {
    return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

function cloneSteps(steps) {
    return JSON.parse(JSON.stringify(steps));
}

function isPlainObject(value) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const proto = Object.getPrototypeOf(value);
    return proto === Object.prototype || proto === null;
}

function rejectUnsafeKeys(value, label) {
    if (!isPlainObject(value)) throw planError(400, 'PLAN_INVALID', `${label} must be a plain object`);
    const unsafe = Object.keys(value).find((key) => ['__proto__', 'prototype', 'constructor'].includes(key));
    if (unsafe) throw planError(400, 'PLAN_INVALID', `${label} contains an unsafe field`);
}

function checkText(value, { field, max, required = true } = {}) {
    if (value === undefined && !required) return '';
    if (typeof value !== 'string' || (required && !value.trim())) {
        throw planError(400, 'PLAN_INVALID', `${field} must be ${required ? 'a non-empty' : 'a'} string`);
    }
    const clean = value.trim();
    if (clean.length > max) throw planError(400, 'PLAN_INVALID', `${field} must be at most ${max} characters`);
    return clean;
}

// Client dependencies use 1-based positions in the submitted steps array.
// The server assigns opaque step IDs first, then stores references by ID.
function normalizeInputSteps(input) {
    if (!Array.isArray(input) || input.length < 1 || input.length > MAX_PLAN_STEPS) {
        throw planError(400, 'PLAN_INVALID', `steps must contain 1-${MAX_PLAN_STEPS} entries`, [
            { code: 'PLAN_STEP_LIMIT', limit: MAX_PLAN_STEPS }
        ]);
    }
    const ids = input.map(() => newId('step'));
    return input.map((raw, index) => {
        rejectUnsafeKeys(raw, `steps[${index}]`);
        const allowed = ['title', 'description', 'dependencies'];
        const unknown = Object.keys(raw).find((key) => !allowed.includes(key));
        if (unknown) throw planError(400, 'PLAN_INVALID', `steps[${index}].${unknown} is not allowed`);
        const title = checkText(raw.title, { field: `steps[${index}].title`, max: MAX_STEP_TITLE });
        const description = checkText(raw.description, { field: `steps[${index}].description`, max: MAX_STEP_DESCRIPTION, required: false });
        const inputDependencies = raw.dependencies === undefined ? [] : raw.dependencies;
        if (!Array.isArray(inputDependencies) || inputDependencies.length > MAX_DEPENDENCIES) {
            throw planError(400, 'PLAN_INVALID_DEPENDENCY', `steps[${index}].dependencies must contain at most ${MAX_DEPENDENCIES} entries`, [
                { code: 'PLAN_INVALID_DEPENDENCY', stepId: ids[index], reason: 'limit' }
            ]);
        }
        const dependencies = inputDependencies.map((dependency) => {
            if (!Number.isInteger(dependency) || dependency < 1 || dependency > ids.length) {
                throw planError(400, 'PLAN_INVALID_DEPENDENCY', `steps[${index}] references a missing step`, [
                    { code: 'PLAN_INVALID_DEPENDENCY', stepId: ids[index], dependency, reason: 'missing' }
                ]);
            }
            return ids[dependency - 1];
        });
        return {
            stepId: ids[index],
            order: index + 1,
            title,
            description,
            status: dependencies.length === 0 ? 'ready' : 'pending',
            dependencies
        };
    });
}

function validateSteps(steps) {
    const errors = [];
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > MAX_PLAN_STEPS) {
        return [{ code: 'PLAN_STEP_LIMIT', limit: MAX_PLAN_STEPS }];
    }
    const byId = new Map();
    const orders = new Map();
    const allowed = ['stepId', 'order', 'title', 'description', 'status', 'dependencies'];
    for (let index = 0; index < steps.length; index += 1) {
        const step = steps[index];
        if (!isPlainObject(step)) {
            errors.push({ code: 'PLAN_INVALID_STEP', order: index + 1 });
            continue;
        }
        const unknown = Object.keys(step).find((key) => !allowed.includes(key) || ['__proto__', 'prototype', 'constructor'].includes(key));
        if (unknown) errors.push({ code: 'PLAN_INVALID_STEP', stepId: step.stepId, field: unknown });
        if (typeof step.stepId !== 'string' || !STEP_ID_RE.test(step.stepId)) {
            errors.push({ code: 'PLAN_INVALID_STEP', stepId: step.stepId, field: 'stepId' });
        } else if (byId.has(step.stepId)) {
            errors.push({ code: 'PLAN_DUPLICATE_STEP', stepId: step.stepId });
        } else {
            byId.set(step.stepId, step);
        }
        if (!Number.isInteger(step.order) || step.order < 1 || step.order > steps.length || orders.has(step.order)) {
            errors.push({ code: 'PLAN_INVALID_ORDER', stepId: step.stepId, order: step.order });
        } else {
            orders.set(step.order, step);
        }
        if (typeof step.title !== 'string' || !step.title.trim() || step.title.length > MAX_STEP_TITLE) {
            errors.push({ code: 'PLAN_INVALID_STEP', stepId: step.stepId, field: 'title' });
        }
        if (typeof step.description !== 'string' || step.description.length > MAX_STEP_DESCRIPTION) {
            errors.push({ code: 'PLAN_INVALID_STEP', stepId: step.stepId, field: 'description' });
        }
        if (!STEP_STATUSES.includes(step.status)) {
            errors.push({ code: 'PLAN_INVALID_STEP_STATUS', stepId: step.stepId, status: step.status });
        }
        if (!Array.isArray(step.dependencies) || step.dependencies.length > MAX_DEPENDENCIES) {
            errors.push({ code: 'PLAN_INVALID_DEPENDENCY', stepId: step.stepId, reason: 'limit' });
        }
    }
    for (let order = 1; order <= steps.length; order += 1) {
        if (!orders.has(order)) errors.push({ code: 'PLAN_INVALID_ORDER', order });
    }

    const graph = new Map();
    for (const step of steps) {
        if (!isPlainObject(step) || !Array.isArray(step.dependencies)) continue;
        const seen = new Set();
        const validDependencies = [];
        for (const dependency of step.dependencies) {
            if (typeof dependency !== 'string' || !STEP_ID_RE.test(dependency) || !byId.has(dependency)) {
                errors.push({ code: 'PLAN_INVALID_DEPENDENCY', stepId: step.stepId, dependency, reason: 'missing' });
                continue;
            }
            if (seen.has(dependency)) {
                errors.push({ code: 'PLAN_INVALID_DEPENDENCY', stepId: step.stepId, dependency, reason: 'duplicate' });
                continue;
            }
            seen.add(dependency);
            if (dependency === step.stepId) {
                errors.push({ code: 'PLAN_INVALID_DEPENDENCY', stepId: step.stepId, dependency, reason: 'self' });
                continue;
            }
            const dependencyStep = byId.get(dependency);
            if (Number.isInteger(step.order) && Number.isInteger(dependencyStep.order) && dependencyStep.order >= step.order) {
                errors.push({ code: 'PLAN_INVALID_ORDER', stepId: step.stepId, dependency });
            }
            validDependencies.push(dependency);
        }
        graph.set(step.stepId, validDependencies);
    }

    const visiting = new Set();
    const visited = new Set();
    const reportedCycles = new Set();
    function visit(stepId) {
        if (visiting.has(stepId)) return;
        if (visited.has(stepId)) return;
        visiting.add(stepId);
        for (const dependency of graph.get(stepId) || []) {
            if (visiting.has(dependency)) {
                const key = [stepId, dependency].sort().join(':');
                if (!reportedCycles.has(key)) {
                    errors.push({ code: 'PLAN_CYCLE', stepId, dependency });
                    reportedCycles.add(key);
                }
            } else {
                visit(dependency);
            }
        }
        visiting.delete(stepId);
        visited.add(stepId);
    }
    for (const stepId of graph.keys()) visit(stepId);
    return errors;
}

function iso(value) {
    if (value instanceof Date) return value.toISOString();
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? new Date(0).toISOString() : date.toISOString();
}

function normalize(row) {
    if (!row) return null;
    let steps = row.steps;
    if (typeof steps === 'string') {
        try { steps = JSON.parse(steps); } catch { steps = []; }
    }
    return {
        planId: row.planId,
        taskId: row.taskId,
        ownerId: row.ownerId,
        version: row.version,
        status: row.status,
        executionId: row.executionId === undefined ? null : row.executionId,
        backgroundExecution: {
            status: row.workerStatus || 'idle',
            attempt: Number.isInteger(row.workerAttempt) ? row.workerAttempt : 0,
            leaseExpiresAt: row.workerLeaseExpiresAt ? iso(row.workerLeaseExpiresAt) : null,
            heartbeatAt: row.workerHeartbeatAt ? iso(row.workerHeartbeatAt) : null
        },
        goal: row.goal,
        steps: cloneSteps(Array.isArray(steps) ? steps : []),
        createdAt: iso(row.createdAt),
        updatedAt: iso(row.updatedAt)
    };
}

class MemoryPlanStore {
    constructor() {
        this.rows = new Map();
        this.globalWorkerLease = null;
    }
    async create(record) {
        if (this.rows.has(record.planId)) return null;
        const now = new Date().toISOString();
        const row = {
            executionId: null,
            workerStatus: 'idle',
            workerId: null,
            workerAttempt: 0,
            workerLeaseExpiresAt: null,
            workerHeartbeatAt: null,
            ...record,
            steps: cloneSteps(record.steps),
            createdAt: now,
            updatedAt: now
        };
        this.rows.set(row.planId, row);
        return normalize(row);
    }
    async getById(planId, ownerId) {
        const row = this.rows.get(planId);
        return row && row.ownerId === ownerId ? normalize(row) : null;
    }
    async listByOwner(ownerId, { taskId = null, status = null } = {}) {
        return [...this.rows.values()]
            .filter((row) => row.ownerId === ownerId)
            .filter((row) => taskId === null || row.taskId === taskId)
            .filter((row) => status === null || row.status === status)
            .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || a.planId.localeCompare(b.planId))
            .map(normalize);
    }
    async update(planId, ownerId, expectedVersion, patch) {
        const row = this.rows.get(planId);
        if (!row || row.ownerId !== ownerId || row.version !== expectedVersion || row.status !== 'draft') return null;
        if (patch.goal !== undefined) row.goal = patch.goal;
        if (patch.steps !== undefined) row.steps = cloneSteps(patch.steps);
        if (patch.status !== undefined) row.status = patch.status;
        row.version += 1;
        row.updatedAt = new Date().toISOString();
        return normalize(row);
    }
    async updateExecutionState(planId, ownerId, expectedVersion, expectedStatus, expectedExecutionId, patch) {
        const row = this.rows.get(planId);
        if (!row || row.ownerId !== ownerId || row.version !== expectedVersion || row.status !== expectedStatus || row.executionId !== expectedExecutionId) return null;
        if (patch.status !== undefined) row.status = patch.status;
        if (patch.executionId !== undefined) row.executionId = patch.executionId;
        if (patch.steps !== undefined) row.steps = cloneSteps(patch.steps);
        row.version += 1;
        row.updatedAt = new Date().toISOString();
        return normalize(row);
    }
    async setWorkerQueued({ planId, ownerId, taskId, executionId, now = Date.now() }) {
        const row = this.rows.get(planId);
        if (!row || row.ownerId !== ownerId || row.taskId !== taskId || row.status !== 'executing' || row.executionId !== executionId) return null;
        if (row.workerStatus === 'running' && row.workerLeaseExpiresAt && Date.parse(row.workerLeaseExpiresAt) > now) return null;
        row.workerStatus = 'queued';
        row.workerId = null;
        row.workerLeaseExpiresAt = null;
        return normalize(row);
    }
    async listWorkerCandidates() {
        return [...this.rows.values()]
            .filter((row) => row.status === 'executing')
            .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
            .map(normalize);
    }
    async claimGlobalWorkerLease({ workerId, planId, executionId, now, leaseMs }) {
        const lease = this.globalWorkerLease;
        if (lease && Date.parse(lease.leaseExpiresAt) > now) return null;
        this.globalWorkerLease = {
            workerId, planId, executionId,
            leaseExpiresAt: new Date(now + leaseMs).toISOString(),
            heartbeatAt: new Date(now).toISOString()
        };
        return { ...this.globalWorkerLease };
    }
    async heartbeatGlobalWorkerLease({ workerId, planId, executionId, now, leaseMs }) {
        const lease = this.globalWorkerLease;
        if (!lease || lease.workerId !== workerId || lease.planId !== planId || lease.executionId !== executionId || Date.parse(lease.leaseExpiresAt) <= now) return null;
        lease.leaseExpiresAt = new Date(now + leaseMs).toISOString();
        lease.heartbeatAt = new Date(now).toISOString();
        return { ...lease };
    }
    async releaseGlobalWorkerLease({ workerId, planId, executionId }) {
        const lease = this.globalWorkerLease;
        if (!lease || lease.workerId !== workerId || lease.planId !== planId || lease.executionId !== executionId) return false;
        this.globalWorkerLease = null;
        return true;
    }
    async claimExecutionLease({ planId, ownerId, taskId, executionId, expectedVersion, workerId, now, leaseMs, task }) {
        const row = this.rows.get(planId);
        const taskIsCurrent = task && task.taskId === taskId && task.ownerId === ownerId && task.planId === planId &&
            task.executionId === executionId && task.status === 'running';
        const leaseIsActive = row && row.workerStatus === 'running' && row.workerLeaseExpiresAt && Date.parse(row.workerLeaseExpiresAt) > now;
        if (!taskIsCurrent || !row || row.ownerId !== ownerId || row.taskId !== taskId || row.executionId !== executionId ||
            row.status !== 'executing' || row.version !== expectedVersion || leaseIsActive) return null;
        row.workerStatus = 'running';
        row.workerId = workerId;
        row.workerAttempt += 1;
        // Fencing: each claim consumes a version so writers holding a stale
        // (pre-claim) view fail their CAS and can never commit.
        row.version += 1;
        row.workerLeaseExpiresAt = new Date(now + leaseMs).toISOString();
        row.workerHeartbeatAt = new Date(now).toISOString();
        return normalize(row);
    }
    async heartbeatExecutionLease({ planId, ownerId, taskId, executionId, workerId, now, leaseMs, task }) {
        const row = this.rows.get(planId);
        const taskIsCurrent = task && task.taskId === taskId && task.ownerId === ownerId && task.planId === planId &&
            task.executionId === executionId && task.status === 'running';
        if (!taskIsCurrent || !row || row.ownerId !== ownerId || row.taskId !== taskId || row.executionId !== executionId ||
            row.status !== 'executing' || row.workerStatus !== 'running' || row.workerId !== workerId ||
            !row.workerLeaseExpiresAt || Date.parse(row.workerLeaseExpiresAt) <= now) return null;
        row.workerLeaseExpiresAt = new Date(now + leaseMs).toISOString();
        row.workerHeartbeatAt = new Date(now).toISOString();
        return normalize(row);
    }
    async releaseExecutionLease({ planId, ownerId, executionId, workerId, status = 'queued' }) {
        const row = this.rows.get(planId);
        if (!row || row.ownerId !== ownerId || row.executionId !== executionId || row.workerId !== workerId || row.workerStatus !== 'running') return false;
        row.workerStatus = status;
        row.workerId = null;
        row.workerLeaseExpiresAt = null;
        return true;
    }
    async markExecutionStale({ planId, ownerId, executionId, workerId = undefined }) {
        const row = this.rows.get(planId);
        if (!row || row.ownerId !== ownerId || row.executionId !== executionId || row.status !== 'executing') return false;
        if (workerId !== undefined && row.workerStatus === 'running' && row.workerId !== workerId) return false;
        row.workerStatus = 'stale';
        row.workerId = null;
        row.workerLeaseExpiresAt = null;
        return true;
    }
    async setWorkerQueued({ planId, ownerId, taskId, executionId, now = Date.now() }) {
        const row = this.rows.get(planId);
        if (!row || row.ownerId !== ownerId || row.taskId !== taskId || row.status !== 'executing' || row.executionId !== executionId) return null;
        if (row.workerStatus === 'running' && row.workerLeaseExpiresAt && new Date(row.workerLeaseExpiresAt).getTime() > now) return null;
        row.workerStatus = 'queued';
        row.workerId = null;
        row.workerLeaseExpiresAt = null;
        return normalize(row);
    }
    async listWorkerCandidates() {
        return [...this.rows.values()]
            .filter((row) => row.status === 'executing')
            .sort((a, b) => a.updatedAt.localeCompare(b.updatedAt))
            .map(normalize);
    }
    async claimGlobalWorkerLease({ workerId, planId, executionId, now, leaseMs }) {
        const current = this.globalWorkerLease;
        if (current && new Date(current.leaseExpiresAt).getTime() > now) return null;
        const leaseExpiresAt = new Date(now + leaseMs).toISOString();
        this.globalWorkerLease = { workerId, planId, executionId, leaseExpiresAt, heartbeatAt: new Date(now).toISOString() };
        return { ...this.globalWorkerLease };
    }
    async heartbeatGlobalWorkerLease({ workerId, planId, executionId, now, leaseMs }) {
        const lease = this.globalWorkerLease;
        if (!lease || lease.workerId !== workerId || lease.planId !== planId || lease.executionId !== executionId ||
            new Date(lease.leaseExpiresAt).getTime() <= now) return null;
        lease.leaseExpiresAt = new Date(now + leaseMs).toISOString();
        lease.heartbeatAt = new Date(now).toISOString();
        return { ...lease };
    }
    async releaseGlobalWorkerLease({ workerId, planId, executionId }) {
        const lease = this.globalWorkerLease;
        if (!lease || lease.workerId !== workerId || lease.planId !== planId || lease.executionId !== executionId) return false;
        this.globalWorkerLease = null;
        return true;
    }
    async claimExecutionLease({ planId, ownerId, taskId, executionId, expectedVersion, workerId, now, leaseMs, task }) {
        const row = this.rows.get(planId);
        const taskValid = task && task.ownerId === ownerId && task.taskId === taskId && task.planId === planId &&
            task.executionId === executionId && task.status === 'running';
        if (!taskValid || !row || row.ownerId !== ownerId || row.taskId !== taskId || row.executionId !== executionId ||
            row.status !== 'executing' || row.version !== expectedVersion ||
            (row.workerStatus === 'running' && row.workerLeaseExpiresAt && new Date(row.workerLeaseExpiresAt).getTime() > now)) return null;
        row.workerStatus = 'running';
        row.workerId = workerId;
        row.workerAttempt += 1;
        row.version += 1;
        row.workerLeaseExpiresAt = new Date(now + leaseMs).toISOString();
        row.workerHeartbeatAt = new Date(now).toISOString();
        return normalize(row);
    }
    async heartbeatExecutionLease({ planId, ownerId, taskId, executionId, workerId, now, leaseMs, task }) {
        const row = this.rows.get(planId);
        const taskValid = task && task.ownerId === ownerId && task.taskId === taskId && task.planId === planId &&
            task.executionId === executionId && task.status === 'running';
        if (!taskValid || !row || row.ownerId !== ownerId || row.taskId !== taskId || row.executionId !== executionId ||
            row.status !== 'executing' || row.workerStatus !== 'running' || row.workerId !== workerId ||
            !row.workerLeaseExpiresAt || new Date(row.workerLeaseExpiresAt).getTime() <= now) return null;
        row.workerLeaseExpiresAt = new Date(now + leaseMs).toISOString();
        row.workerHeartbeatAt = new Date(now).toISOString();
        return normalize(row);
    }
    async releaseExecutionLease({ planId, ownerId, executionId, workerId, status = 'queued' }) {
        const row = this.rows.get(planId);
        if (!row || row.ownerId !== ownerId || row.executionId !== executionId || row.workerId !== workerId || row.workerStatus !== 'running') return false;
        row.workerStatus = status;
        row.workerId = null;
        row.workerLeaseExpiresAt = null;
        return true;
    }
    async markExecutionStale({ planId, ownerId, executionId, workerId = undefined }) {
        const row = this.rows.get(planId);
        if (!row || row.ownerId !== ownerId || row.executionId !== executionId || row.status !== 'executing') return false;
        // Fencing: an old worker must never poison an execution whose lease
        // has since been re-claimed by another (recovery) worker.
        if (workerId !== undefined && row.workerStatus === 'running' && row.workerId !== workerId) return false;
        row.workerStatus = 'stale';
        row.workerId = null;
        row.workerLeaseExpiresAt = null;
        return true;
    }
    async deleteById(planId, ownerId) {
        const row = this.rows.get(planId);
        if (row && row.ownerId === ownerId) this.rows.delete(planId);
    }
    async clearForTests() {
        this.rows.clear();
    }
}

class DbPlanStore {
    constructor(sqlProvider = null) {
        this.sqlProvider = sqlProvider;
        this._ddlDone = false;
        this._ddlPromise = null;
    }
    async ensure() {
        const sql = this.sqlProvider ? this.sqlProvider() : db.getSql();
        if (!sql) throw new Error('DATABASE_URL not configured');
        if (!this._ddlDone) {
            if (!this._ddlPromise) {
                this._ddlPromise = (async () => {
                    await db.withRetry(() => sql`
                CREATE TABLE IF NOT EXISTS agent_plans (
                    plan_id TEXT PRIMARY KEY,
                    task_id TEXT NOT NULL,
                    owner_id TEXT NOT NULL,
                    version INTEGER NOT NULL DEFAULT 1,
                    status TEXT NOT NULL CONSTRAINT agent_plans_status_check CHECK (status IN ('draft','ready','executing','paused','completed','failed','cancelled')),
                    goal TEXT NOT NULL,
                    steps JSONB NOT NULL DEFAULT '[]'::jsonb,
                    execution_id TEXT,
                    worker_status TEXT NOT NULL DEFAULT 'idle',
                    worker_id TEXT,
                    worker_attempt INTEGER NOT NULL DEFAULT 0,
                    worker_lease_expires_at TIMESTAMPTZ,
                    worker_heartbeat_at TIMESTAMPTZ,
                    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
                    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
                )
                    `);
                    await db.withRetry(() => sql`ALTER TABLE agent_plans ADD COLUMN IF NOT EXISTS execution_id TEXT`);
                    await db.withRetry(() => sql`ALTER TABLE agent_plans ADD COLUMN IF NOT EXISTS worker_status TEXT NOT NULL DEFAULT 'idle'`);
                    await db.withRetry(() => sql`ALTER TABLE agent_plans ADD COLUMN IF NOT EXISTS worker_id TEXT`);
                    await db.withRetry(() => sql`ALTER TABLE agent_plans ADD COLUMN IF NOT EXISTS worker_attempt INTEGER NOT NULL DEFAULT 0`);
                    await db.withRetry(() => sql`ALTER TABLE agent_plans ADD COLUMN IF NOT EXISTS worker_lease_expires_at TIMESTAMPTZ`);
                    await db.withRetry(() => sql`ALTER TABLE agent_plans ADD COLUMN IF NOT EXISTS worker_heartbeat_at TIMESTAMPTZ`);
                    await db.withRetry(() => sql`ALTER TABLE agent_plans DROP CONSTRAINT IF EXISTS agent_plans_status_check`);
                    await db.withRetry(() => sql`ALTER TABLE agent_plans ADD CONSTRAINT agent_plans_status_check CHECK (status IN ('draft','ready','executing','paused','completed','failed','cancelled'))`);
                    await db.withRetry(() => sql`CREATE INDEX IF NOT EXISTS idx_agent_plans_owner ON agent_plans (owner_id)`);
                    await db.withRetry(() => sql`CREATE INDEX IF NOT EXISTS idx_agent_plans_task ON agent_plans (task_id)`);
                    await db.withRetry(() => sql`
                        CREATE TABLE IF NOT EXISTS agent_background_worker_lease (
                            singleton_id TEXT PRIMARY KEY CHECK (singleton_id = 'global'),
                            worker_id TEXT,
                            plan_id TEXT,
                            execution_id TEXT,
                            lease_expires_at TIMESTAMPTZ,
                            heartbeat_at TIMESTAMPTZ
                        )
                    `);
                    await db.withRetry(() => sql`
                        INSERT INTO agent_background_worker_lease (singleton_id)
                        VALUES ('global') ON CONFLICT (singleton_id) DO NOTHING
                    `);
                    this._ddlDone = true;
                })().catch((error) => {
                    this._ddlPromise = null;
                    throw error;
                });
            }
            await this._ddlPromise;
        }
        return sql;
    }
    async create(record) {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
            INSERT INTO agent_plans (plan_id, task_id, owner_id, version, status, goal, steps)
            VALUES (${record.planId}, ${record.taskId}, ${record.ownerId}, 1, 'draft', ${record.goal}, ${JSON.stringify(record.steps)}::jsonb)
            ON CONFLICT (plan_id) DO NOTHING
            RETURNING plan_id AS "planId", task_id AS "taskId", owner_id AS "ownerId", version, status, goal,
                      execution_id AS "executionId",
                      steps, created_at AS "createdAt", updated_at AS "updatedAt"
        `);
        return normalize(rows[0] || null);
    }
    async setWorkerQueued({ planId, ownerId, taskId, executionId }) {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
            UPDATE agent_plans
            SET worker_status = 'queued', worker_id = NULL, worker_lease_expires_at = NULL
            WHERE plan_id = ${planId} AND owner_id = ${ownerId} AND task_id = ${taskId}
              AND execution_id = ${executionId} AND status = 'executing'
              AND (worker_status <> 'running' OR worker_lease_expires_at IS NULL OR worker_lease_expires_at <= NOW())
              AND EXISTS (
                  SELECT 1 FROM agent_tasks t
                  WHERE t.task_id = ${taskId} AND t.owner_id = ${ownerId}
                    AND t.plan_id = ${planId} AND t.execution_id = ${executionId} AND t.status = 'running'
              )
            RETURNING plan_id AS "planId", task_id AS "taskId", owner_id AS "ownerId", version, status, goal,
                      execution_id AS "executionId", worker_status AS "workerStatus", worker_attempt AS "workerAttempt",
                      worker_lease_expires_at AS "workerLeaseExpiresAt", worker_heartbeat_at AS "workerHeartbeatAt",
                      steps, created_at AS "createdAt", updated_at AS "updatedAt"
        `);
        return normalize(rows[0] || null);
    }
    async listWorkerCandidates() {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
            SELECT p.plan_id AS "planId", p.task_id AS "taskId", p.owner_id AS "ownerId",
                   p.version, p.status, p.goal, p.steps, p.execution_id AS "executionId",
                   p.worker_status AS "workerStatus", p.worker_id AS "workerId", p.worker_attempt AS "workerAttempt",
                   p.worker_lease_expires_at AS "workerLeaseExpiresAt", p.worker_heartbeat_at AS "workerHeartbeatAt",
                   p.created_at AS "createdAt", p.updated_at AS "updatedAt",
                   t.owner_id AS "taskOwnerId", t.plan_id AS "taskPlanId", t.execution_id AS "taskExecutionId", t.status AS "taskStatus"
            FROM agent_plans p
            LEFT JOIN agent_tasks t ON t.task_id = p.task_id
            WHERE p.status = 'executing'
            ORDER BY p.updated_at ASC, p.plan_id ASC
        `);
        return rows.map((row) => ({ ...normalize(row), workerId: row.workerId || null, taskOwnerId: row.taskOwnerId || null,
            taskPlanId: row.taskPlanId || null, taskExecutionId: row.taskExecutionId || null, taskStatus: row.taskStatus || null }));
    }
    async claimGlobalWorkerLease({ workerId, planId, executionId, leaseMs }) {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
            UPDATE agent_background_worker_lease
            SET worker_id = ${workerId}, plan_id = ${planId}, execution_id = ${executionId},
                lease_expires_at = NOW() + (${leaseMs} * INTERVAL '1 millisecond'), heartbeat_at = NOW()
            WHERE singleton_id = 'global'
              AND (worker_id IS NULL OR lease_expires_at IS NULL OR lease_expires_at <= NOW())
            RETURNING worker_id AS "workerId", plan_id AS "planId", execution_id AS "executionId",
                      lease_expires_at AS "leaseExpiresAt", heartbeat_at AS "heartbeatAt"
        `);
        return rows[0] || null;
    }
    async heartbeatGlobalWorkerLease({ workerId, planId, executionId, leaseMs }) {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
            UPDATE agent_background_worker_lease
            SET lease_expires_at = NOW() + (${leaseMs} * INTERVAL '1 millisecond'), heartbeat_at = NOW()
            WHERE singleton_id = 'global' AND worker_id = ${workerId} AND plan_id = ${planId}
              AND execution_id = ${executionId} AND lease_expires_at > NOW()
            RETURNING worker_id AS "workerId", plan_id AS "planId", execution_id AS "executionId",
                      lease_expires_at AS "leaseExpiresAt", heartbeat_at AS "heartbeatAt"
        `);
        return rows[0] || null;
    }
    async releaseGlobalWorkerLease({ workerId, planId, executionId }) {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
            UPDATE agent_background_worker_lease
            SET worker_id = NULL, plan_id = NULL, execution_id = NULL,
                lease_expires_at = NULL, heartbeat_at = NOW()
            WHERE singleton_id = 'global' AND worker_id = ${workerId} AND plan_id = ${planId} AND execution_id = ${executionId}
            RETURNING singleton_id
        `);
        return rows.length > 0;
    }
    async claimExecutionLease({ planId, ownerId, taskId, executionId, expectedVersion, workerId, leaseMs }) {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
            UPDATE agent_plans p
            SET worker_status = 'running', worker_id = ${workerId}, worker_attempt = worker_attempt + 1,
                version = version + 1,
                worker_lease_expires_at = NOW() + (${leaseMs} * INTERVAL '1 millisecond'), worker_heartbeat_at = NOW()
            WHERE p.plan_id = ${planId} AND p.owner_id = ${ownerId} AND p.task_id = ${taskId}
              AND p.execution_id = ${executionId} AND p.status = 'executing' AND p.version = ${expectedVersion}
              AND (p.worker_status <> 'running' OR p.worker_lease_expires_at IS NULL OR p.worker_lease_expires_at <= NOW())
              AND EXISTS (
                  SELECT 1 FROM agent_tasks t
                  WHERE t.task_id = ${taskId} AND t.owner_id = ${ownerId}
                    AND t.plan_id = ${planId} AND t.execution_id = ${executionId} AND t.status = 'running'
              )
            RETURNING p.plan_id AS "planId", p.task_id AS "taskId", p.owner_id AS "ownerId", p.version, p.status,
                      p.goal, p.steps, p.execution_id AS "executionId", p.worker_status AS "workerStatus",
                      p.worker_id AS "workerId", p.worker_attempt AS "workerAttempt",
                      p.worker_lease_expires_at AS "workerLeaseExpiresAt", p.worker_heartbeat_at AS "workerHeartbeatAt",
                      p.created_at AS "createdAt", p.updated_at AS "updatedAt"
        `);
        return normalize(rows[0] || null);
    }
    async heartbeatExecutionLease({ planId, ownerId, taskId, executionId, workerId, leaseMs }) {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
            UPDATE agent_plans p
            SET worker_lease_expires_at = NOW() + (${leaseMs} * INTERVAL '1 millisecond'), worker_heartbeat_at = NOW()
            WHERE p.plan_id = ${planId} AND p.owner_id = ${ownerId} AND p.task_id = ${taskId}
              AND p.execution_id = ${executionId} AND p.status = 'executing'
              AND p.worker_status = 'running' AND p.worker_id = ${workerId} AND p.worker_lease_expires_at > NOW()
              AND EXISTS (
                  SELECT 1 FROM agent_tasks t
                  WHERE t.task_id = ${taskId} AND t.owner_id = ${ownerId}
                    AND t.plan_id = ${planId} AND t.execution_id = ${executionId} AND t.status = 'running'
              )
            RETURNING p.plan_id AS "planId", p.task_id AS "taskId", p.owner_id AS "ownerId", p.version, p.status,
                      p.goal, p.steps, p.execution_id AS "executionId", p.worker_status AS "workerStatus",
                      p.worker_id AS "workerId", p.worker_attempt AS "workerAttempt",
                      p.worker_lease_expires_at AS "workerLeaseExpiresAt", p.worker_heartbeat_at AS "workerHeartbeatAt",
                      p.created_at AS "createdAt", p.updated_at AS "updatedAt"
        `);
        return normalize(rows[0] || null);
    }
    async releaseExecutionLease({ planId, ownerId, executionId, workerId, status = 'queued' }) {
        if (!['queued', 'idle', 'stale'].includes(status)) throw planError(400, 'PLAN_WORKER_INVALID', 'invalid worker status');
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
            UPDATE agent_plans
            SET worker_status = ${status}, worker_id = NULL, worker_lease_expires_at = NULL
            WHERE plan_id = ${planId} AND owner_id = ${ownerId} AND execution_id = ${executionId}
              AND worker_status = 'running' AND worker_id = ${workerId}
            RETURNING plan_id
        `);
        return rows.length > 0;
    }
    async markExecutionStale({ planId, ownerId, executionId, workerId = undefined }) {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
            UPDATE agent_plans
            SET worker_status = 'stale', worker_id = NULL, worker_lease_expires_at = NULL
            WHERE plan_id = ${planId} AND owner_id = ${ownerId} AND execution_id = ${executionId} AND status = 'executing'
              AND (${workerId === undefined} OR worker_status <> 'running' OR worker_id = ${workerId === undefined ? null : workerId})
            RETURNING plan_id
        `);
        return rows.length > 0;
    }
    async getById(planId, ownerId) {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
                 SELECT plan_id AS "planId", task_id AS "taskId", owner_id AS "ownerId", version, status, goal,
                     execution_id AS "executionId",
                   steps, created_at AS "createdAt", updated_at AS "updatedAt"
            FROM agent_plans WHERE plan_id = ${planId} AND owner_id = ${ownerId}
        `);
        return normalize(rows[0] || null);
    }
    async listByOwner(ownerId, { taskId = null, status = null } = {}) {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
                 SELECT plan_id AS "planId", task_id AS "taskId", owner_id AS "ownerId", version, status, goal,
                     execution_id AS "executionId",
                   steps, created_at AS "createdAt", updated_at AS "updatedAt"
            FROM agent_plans
            WHERE owner_id = ${ownerId}
              AND (${taskId}::text IS NULL OR task_id = ${taskId})
              AND (${status}::text IS NULL OR status = ${status})
            ORDER BY updated_at DESC, plan_id ASC
        `);
        return rows.map(normalize);
    }
    async update(planId, ownerId, expectedVersion, patch) {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
            UPDATE agent_plans
            SET goal = COALESCE(${patch.goal === undefined ? null : patch.goal}, goal),
                steps = COALESCE(${patch.steps === undefined ? null : JSON.stringify(patch.steps)}::jsonb, steps),
                status = COALESCE(${patch.status === undefined ? null : patch.status}, status),
                version = version + 1,
                updated_at = NOW()
            WHERE plan_id = ${planId} AND owner_id = ${ownerId}
              AND version = ${expectedVersion} AND status = 'draft'
            RETURNING plan_id AS "planId", task_id AS "taskId", owner_id AS "ownerId", version, status, goal,
                      execution_id AS "executionId",
                      steps, created_at AS "createdAt", updated_at AS "updatedAt"
        `);
        return normalize(rows[0] || null);
    }
    async updateExecutionState(planId, ownerId, expectedVersion, expectedStatus, expectedExecutionId, patch) {
        const sql = await this.ensure();
        const rows = await db.withRetry(() => sql`
            UPDATE agent_plans
            SET status = COALESCE(${patch.status === undefined ? null : patch.status}, status),
                execution_id = CASE WHEN ${patch.executionId !== undefined} THEN ${patch.executionId === undefined ? null : patch.executionId} ELSE execution_id END,
                steps = COALESCE(${patch.steps === undefined ? null : JSON.stringify(patch.steps)}::jsonb, steps),
                version = version + 1,
                updated_at = NOW()
            WHERE plan_id = ${planId} AND owner_id = ${ownerId}
              AND version = ${expectedVersion} AND status = ${expectedStatus}
              AND execution_id IS NOT DISTINCT FROM ${expectedExecutionId}
            RETURNING plan_id AS "planId", task_id AS "taskId", owner_id AS "ownerId", version, status, goal,
                      execution_id AS "executionId", steps, created_at AS "createdAt", updated_at AS "updatedAt"
        `);
        return normalize(rows[0] || null);
    }
    async deleteById(planId, ownerId) {
        const sql = await this.ensure();
        await db.withRetry(() => sql`DELETE FROM agent_plans WHERE plan_id = ${planId} AND owner_id = ${ownerId}`);
    }
    async clearForTests() {
        // No global delete; tests use isolated ids or the memory backend.
    }
}

let sharedMemory = null;
let sharedDbPlanStore = null;
function sharedMemoryStore() {
    if (!sharedMemory) sharedMemory = new MemoryPlanStore();
    return sharedMemory;
}

function sharedDbStore() {
    if (!sharedDbPlanStore) sharedDbPlanStore = new DbPlanStore();
    return sharedDbPlanStore;
}

function resetSharedMemoryForTests() {
    sharedMemory = null;
    sharedDbPlanStore = null;
}

class PlanService {
    constructor({ store = null, tasks = null } = {}) {
        this.store = store || sharedMemoryStore();
        this.tasks = tasks || TaskService.default();
    }
    static default() {
        return new PlanService({ store: db.getSql() ? sharedDbStore() : sharedMemoryStore() });
    }
    async createPlan(input = {}) {
        rejectUnsafeKeys(input, 'plan');
        const allowed = ['taskId', 'ownerId', 'goal', 'steps'];
        const unknown = Object.keys(input).find((key) => !allowed.includes(key));
        if (unknown) throw planError(400, 'PLAN_INVALID', `field "${unknown}" is not allowed`);
        const ownerId = checkOwner(input.ownerId);
        const taskId = checkTaskId(input.taskId);
        const task = await this.tasks.getTask(taskId, ownerId);
        const goal = checkGoal(input.goal === undefined ? task.goal : input.goal);
        const steps = normalizeInputSteps(input.steps);
        const planId = newId('plan');
        const plan = await this.store.create({ planId, taskId, ownerId, version: 1, status: 'draft', goal, steps });
        if (!plan) throw planError(409, 'PLAN_CONFLICT', 'plan id collision, retry creation');
        try {
            await this.tasks.attachPlan(taskId, ownerId, planId, { planService: this });
        } catch (error) {
            await this.store.deleteById(planId, ownerId).catch(() => {});
            throw error;
        }
        return plan;
    }
    async getPlan(planId, ownerId) {
        const id = checkPlanId(planId);
        const who = checkOwner(ownerId);
        const plan = await this.store.getById(id, who);
        if (!plan) throw planError(404, 'PLAN_NOT_FOUND', 'plan not found');
        return plan;
    }
    async listPlans(ownerId, filters = {}) {
        rejectUnsafeKeys(filters, 'filters');
        const allowed = ['taskId', 'status'];
        const unknown = Object.keys(filters).find((key) => !allowed.includes(key));
        if (unknown) throw planError(400, 'PLAN_INVALID', `filter "${unknown}" is not allowed`);
        const who = checkOwner(ownerId);
        const taskId = filters.taskId === undefined || filters.taskId === null ? null : checkTaskId(filters.taskId);
        const status = filters.status === undefined || filters.status === null ? null : filters.status;
        if (status !== null && !PLAN_STATUSES.includes(status)) {
            throw planError(400, 'PLAN_INVALID', `status must be one of: ${PLAN_STATUSES.join(', ')}`);
        }
        return this.store.listByOwner(who, { taskId, status });
    }
    async updatePlan(planId, ownerId, patch = {}) {
        rejectUnsafeKeys(patch, 'patch');
        const allowed = ['expectedVersion', 'goal', 'steps'];
        const unknown = Object.keys(patch).find((key) => !allowed.includes(key));
        if (unknown) throw planError(400, 'PLAN_INVALID', `field "${unknown}" is immutable`);
        if (!Number.isInteger(patch.expectedVersion) || patch.expectedVersion < 1) {
            throw planError(400, 'PLAN_INVALID', 'expectedVersion must be a positive integer');
        }
        if (patch.goal === undefined && patch.steps === undefined) {
            throw planError(400, 'PLAN_INVALID', 'patch must include goal or steps');
        }
        const current = await this.getPlan(planId, ownerId);
        if (current.status !== 'draft') throw planError(409, 'PLAN_IMMUTABLE', 'only draft plans can be edited');
        if (current.version !== patch.expectedVersion) {
            throw planError(409, 'PLAN_VERSION_CONFLICT', 'plan version is stale');
        }
        const next = {};
        if (patch.goal !== undefined) next.goal = checkGoal(patch.goal);
        if (patch.steps !== undefined) next.steps = normalizeInputSteps(patch.steps);
        const updated = await this.store.update(current.planId, current.ownerId, current.version, next);
        if (updated) return updated;
        const latest = await this.store.getById(current.planId, current.ownerId);
        if (!latest) throw planError(404, 'PLAN_NOT_FOUND', 'plan not found');
        if (latest.status !== 'draft') throw planError(409, 'PLAN_IMMUTABLE', 'only draft plans can be edited');
        throw planError(409, 'PLAN_VERSION_CONFLICT', 'plan version changed while it was being edited');
    }
    async validatePlan(planId, ownerId) {
        const plan = await this.getPlan(planId, ownerId);
        const errors = validateSteps(plan.steps);
        if (typeof plan.goal !== 'string' || !plan.goal.trim() || plan.goal.length > MAX_PLAN_GOAL) {
            errors.push({ code: 'PLAN_INVALID_GOAL' });
        }
        if (!PLAN_STATUSES.includes(plan.status)) {
            errors.push({ code: 'PLAN_INVALID_STATUS', status: plan.status });
        }
        if (!Number.isInteger(plan.version) || plan.version < 1) {
            errors.push({ code: 'PLAN_INVALID_VERSION', version: plan.version });
        }
        return { valid: errors.length === 0, planId: plan.planId, version: plan.version, errors };
    }
    async setPlanReady(planId, ownerId) {
        const plan = await this.getPlan(planId, ownerId);
        if (plan.status !== 'draft') throw planError(409, 'PLAN_IMMUTABLE', 'only draft plans can become ready');
        const validation = await this.validatePlan(plan.planId, plan.ownerId);
        if (!validation.valid) {
            throw planError(400, 'PLAN_INVALID', 'plan validation failed', validation.errors);
        }
        const updated = await this.store.update(plan.planId, plan.ownerId, plan.version, { status: 'ready' });
        if (updated) return updated;
        const latest = await this.store.getById(plan.planId, plan.ownerId);
        if (!latest) throw planError(404, 'PLAN_NOT_FOUND', 'plan not found');
        if (latest.status !== 'draft') throw planError(409, 'PLAN_IMMUTABLE', 'only draft plans can become ready');
        throw planError(409, 'PLAN_VERSION_CONFLICT', 'plan version changed while it was being validated');
    }
}

module.exports = {
    PlanService,
    MemoryPlanStore,
    DbPlanStore,
    PLAN_STATUSES,
    STEP_STATUSES,
    MAX_PLAN_STEPS,
    MAX_STEP_TITLE,
    MAX_STEP_DESCRIPTION,
    MAX_PLAN_GOAL,
    MAX_DEPENDENCIES,
    validateSteps,
    resetSharedMemoryForTests
};
