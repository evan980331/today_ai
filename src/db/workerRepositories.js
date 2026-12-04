/**
 * Today AI P4 Worker repositories (SQLite)
 *
 * All Worker Registry SQL lives here; `WorkerRegistry` only validates and
 * decides. Version snapshots are immutable so a running dispatch can always
 * report which worker definition it used.
 */

const crypto = require('crypto');
const { getSqliteDb } = require('./sqliteDb');

const STATUSES = ['enabled', 'disabled'];
const DISPATCH_STATUSES = ['pending', 'queued', 'running', 'completed', 'failed', 'abandoned'];

function nowIso() {
    return new Date().toISOString();
}

function newId(prefix) {
    return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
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

class WorkerRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            workerId: row.worker_id,
            ownerId: row.owner_id,
            name: row.name,
            description: row.description,
            status: row.status,
            runtime: row.runtime,
            capabilities: safeJson(row.capabilities_json, []),
            taskTypes: safeJson(row.task_types_json, []),
            toolPermissions: safeJson(row.tool_permissions_json, []),
            modelPolicy: safeJson(row.model_policy_json, {}),
            promptTemplate: row.prompt_template,
            version: row.current_version,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    create({
        workerId = null, ownerId, name, description = null, status = 'enabled',
        runtime = 'fake_runtime', capabilities = [], taskTypes = [],
        toolPermissions = [], modelPolicy = {}, promptTemplate = null
    }) {
        const id = workerId || newId('worker');
        const now = nowIso();
        this._getDb().prepare(`
            INSERT INTO workers (worker_id, owner_id, name, description, status, runtime,
                                 capabilities_json, task_types_json, tool_permissions_json,
                                 model_policy_json, prompt_template, current_version, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(id, ownerId, name, description, status, runtime,
            JSON.stringify(capabilities || []), JSON.stringify(taskTypes || []),
            JSON.stringify(toolPermissions || []), JSON.stringify(modelPolicy || {}),
            promptTemplate, now, now);
        const created = this.getById(id);
        this.snapshot(created);
        return created;
    }

    getById(workerId) {
        return this._map(this._getDb().prepare('SELECT * FROM workers WHERE worker_id = ?').get(workerId));
    }

    findByName(ownerId, name) {
        return this._map(this._getDb().prepare('SELECT * FROM workers WHERE owner_id = ? AND name = ?').get(ownerId, name));
    }

    list({ ownerId, status = null, limit = 100 } = {}) {
        const where = ['owner_id = ?'];
        const params = [ownerId];
        if (status) { where.push('status = ?'); params.push(status); }
        params.push(Math.min(Math.max(limit, 1), 500));
        return this._getDb().prepare(`
            SELECT * FROM workers WHERE ${where.join(' AND ')}
            ORDER BY status = 'enabled' DESC, name ASC LIMIT ?
        `).all(...params).map(row => this._map(row));
    }

    /** CAS-ish update; the version bump happens in the same statement. */
    update(workerId, ownerId, patch = {}, expectedVersion = null) {
        const current = this.getById(workerId);
        if (!current || current.ownerId !== ownerId) return { missing: true };
        if (expectedVersion !== null && current.version !== expectedVersion) {
            return { conflict: true, current };
        }
        const next = {
            name: patch.name === undefined ? current.name : patch.name,
            description: patch.description === undefined ? current.description : patch.description,
            status: patch.status === undefined ? current.status : patch.status,
            runtime: patch.runtime === undefined ? current.runtime : patch.runtime,
            capabilities: patch.capabilities === undefined ? current.capabilities : patch.capabilities,
            taskTypes: patch.taskTypes === undefined ? current.taskTypes : patch.taskTypes,
            toolPermissions: patch.toolPermissions === undefined ? current.toolPermissions : patch.toolPermissions,
            modelPolicy: patch.modelPolicy === undefined ? current.modelPolicy : patch.modelPolicy,
            promptTemplate: patch.promptTemplate === undefined ? current.promptTemplate : patch.promptTemplate
        };
        const res = this._getDb().prepare(`
            UPDATE workers
            SET name = ?, description = ?, status = ?, runtime = ?, capabilities_json = ?,
                task_types_json = ?, tool_permissions_json = ?, model_policy_json = ?,
                prompt_template = ?, current_version = current_version + 1, updated_at = ?
            WHERE worker_id = ? AND owner_id = ? AND current_version = ?
        `).run(next.name, next.description, next.status, next.runtime,
            JSON.stringify(next.capabilities), JSON.stringify(next.taskTypes),
            JSON.stringify(next.toolPermissions), JSON.stringify(next.modelPolicy),
            next.promptTemplate, nowIso(), workerId, ownerId, current.version);
        if (res.changes === 0) return { conflict: true, current: this.getById(workerId) };
        const updated = this.getById(workerId);
        this.snapshot(updated);
        return { record: updated };
    }

    setStatus(workerId, ownerId, status, expectedVersion = null) {
        return this.update(workerId, ownerId, { status }, expectedVersion);
    }

    snapshot(worker) {
        this._getDb().prepare(`
            INSERT OR IGNORE INTO worker_versions (worker_id, version, snapshot_json, created_at)
            VALUES (?, ?, ?, ?)
        `).run(worker.workerId, worker.version, JSON.stringify(worker), nowIso());
        return true;
    }

    listVersions(workerId) {
        return this._getDb().prepare('SELECT * FROM worker_versions WHERE worker_id = ? ORDER BY version DESC')
            .all(workerId)
            .map(row => ({ workerId: row.worker_id, version: row.version, snapshot: safeJson(row.snapshot_json, {}), createdAt: row.created_at }));
    }

    getVersion(workerId, version) {
        const row = this._getDb().prepare('SELECT * FROM worker_versions WHERE worker_id = ? AND version = ?')
            .get(workerId, version);
        return row ? { workerId: row.worker_id, version: row.version, snapshot: safeJson(row.snapshot_json, {}), createdAt: row.created_at } : null;
    }
}

class WorkerDispatchRepository {
    // A dispatch row is the immutable, task-scoped worker-version snapshot.
    // `task_runs.worker_version_id` stays nullable by design: the TaskRun is
    // traceable through its worker_id + this dispatch, without inventing an FK.
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }
    _map(row) {
        if (!row) return null;
        return {
            dispatchId: row.dispatch_id,
            taskId: row.task_id,
            ownerId: row.owner_id,
            workerId: row.worker_id,
            workerVersion: row.worker_version,
            modelProfile: row.model_profile,
            provider: row.provider,
            model: row.model,
            leaseId: row.lease_id,
            status: row.status,
            reason: safeJson(row.reason_json, {}),
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    create({
        dispatchId = null, taskId, ownerId, workerId, workerVersion,
        modelProfile = null, provider = null, model = null, leaseId = null,
        status = 'pending', reason = {}
    }) {
        if (!DISPATCH_STATUSES.includes(status)) throw new Error(`invalid dispatch status: ${status}`);
        const id = dispatchId || newId('dispatch');
        const now = nowIso();
        this._getDb().prepare(`
            INSERT INTO worker_dispatches (dispatch_id, task_id, owner_id, worker_id, worker_version,
                                           model_profile, provider, model, lease_id, status, reason_json,
                                           created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, taskId, ownerId, workerId, workerVersion, modelProfile, provider, model,
            leaseId, status, JSON.stringify(reason || {}), now, now);
        return this.getById(id);
    }

    getById(dispatchId) {
        return this._map(this._getDb().prepare('SELECT * FROM worker_dispatches WHERE dispatch_id = ?').get(dispatchId));
    }

    listByTask(taskId, { limit = 20 } = {}) {
        return this._getDb().prepare('SELECT * FROM worker_dispatches WHERE task_id = ? ORDER BY created_at DESC LIMIT ?')
            .all(taskId, Math.min(Math.max(limit, 1), 100)).map(row => this._map(row));
    }

    updateStatus(dispatchId, status, { reason = null, leaseId = null } = {}) {
        if (!DISPATCH_STATUSES.includes(status)) throw new Error(`invalid dispatch status: ${status}`);
        const current = this.getById(dispatchId);
        if (!current) return null;
        const nextReason = reason === null ? current.reason : { ...current.reason, ...reason };
        this._getDb().prepare(`
            UPDATE worker_dispatches SET status = ?, reason_json = ?, lease_id = COALESCE(?, lease_id), updated_at = ?
            WHERE dispatch_id = ?
        `).run(status, JSON.stringify(nextReason), leaseId, nowIso(), dispatchId);
        return this.getById(dispatchId);
    }
}

function workerRepositoriesFor(db) {
    return {
        workers: new WorkerRepository(db),
        workerDispatches: new WorkerDispatchRepository(db)
    };
}

module.exports = {
    WorkerRepository,
    WorkerDispatchRepository,
    workerRepositoriesFor,
    STATUSES,
    DISPATCH_STATUSES
};
