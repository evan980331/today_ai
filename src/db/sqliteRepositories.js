/**
 * Today AI SQLite Repositories (P1 + P1.5)
 *
 * One class per table. These are the ONLY places raw SQL lives; adapters and
 * services call them. Everything is parameterized.
 *
 * P1.5 additions (all additive to the P1 API used by the P1 tests):
 * - TaskRepository: createRich / getByOwner / listForOwner / updateCas with
 *   compare-and-swap on the *effective* status, executionId and planId.
 * - TaskEventRepository: countByTaskAndType (outbox ordinal).
 * - AgentCheckpointRepository: owner/session/workspace scoped execution
 *   checkpoints with real SQL-level CAS (agent_checkpoints table).
 * - SyncOutboxRepository: idempotency keys, claim/complete/fail, status counts.
 * - SyncMetadataRepository: key/value cursor table.
 *
 * Status mapping (documented decision, see decision-log D-2026-11-06-01):
 *   `tasks.status`      = Architecture v2.1 coarse state
 *                         pending | running | blocked | handoff | completed |
 *                         failed | cancelled
 *   metadata.workflowStatus = exact service-level state when it differs
 *                         (queued, waiting_approval, paused, aborted, timeout)
 * `effectiveTaskStatus(row)` is the read path for every service.
 */

const crypto = require('crypto');
const { getSqliteDb } = require('./sqliteDb');

function nowIso() {
    return new Date().toISOString();
}

function safeJson(raw, fallback) {
    if (raw === null || raw === undefined || raw === '') return fallback;
    if (typeof raw === 'object') return raw;
    try {
        const parsed = JSON.parse(raw);
        return parsed === null || parsed === undefined ? fallback : parsed;
    } catch {
        return fallback;
    }
}

const COARSE_STATUS = {
    pending: 'pending',
    queued: 'pending',
    running: 'running',
    waiting_approval: 'blocked',
    paused: 'blocked',
    blocked: 'blocked',
    handoff: 'handoff',
    completed: 'completed',
    failed: 'failed',
    timeout: 'failed',
    aborted: 'cancelled',
    cancelled: 'cancelled'
};

function coarseTaskStatus(status) {
    return COARSE_STATUS[status] || 'pending';
}

function effectiveTaskStatus(row) {
    if (!row) return null;
    const meta = safeJson(row.metadata_json, {});
    if (meta && typeof meta.workflowStatus === 'string' && meta.workflowStatus) return meta.workflowStatus;
    return row.status;
}

// -------------------------------------------------------------
// 1. ProjectRepository
// -------------------------------------------------------------
class ProjectRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    create({ projectId = null, name, description = null, settings = {} } = {}) {
        if (!name || typeof name !== 'string') throw new Error('Project name is required');
        const id = projectId || `proj_${crypto.randomBytes(8).toString('hex')}`;
        const settingsJson = typeof settings === 'string' ? settings : JSON.stringify(settings);
        const createdAt = nowIso();

        this._getDb().prepare(`
            INSERT INTO projects (project_id, name, description, settings_json, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'active', ?, ?)
        `).run(id, name.trim(), description, settingsJson, createdAt, createdAt);

        return this.getById(id);
    }

    /**
     * Idempotent project creation. Used by the workspace adapter to give an
     * owner a real, stable project instead of dumping every workspace into
     * one placeholder row.
     */
    ensure({ projectId, name, description = null, settings = {} } = {}) {
        if (!projectId) throw new Error('projectId is required');
        const existing = this.getById(projectId);
        if (existing) return existing;
        const settingsJson = typeof settings === 'string' ? settings : JSON.stringify(settings);
        const createdAt = nowIso();
        this._getDb().prepare(`
            INSERT INTO projects (project_id, name, description, settings_json, status, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'active', ?, ?)
            ON CONFLICT (project_id) DO NOTHING
        `).run(projectId, String(name || projectId).trim(), description, settingsJson, createdAt, createdAt);
        return this.getById(projectId);
    }

    getById(projectId) {
        const row = this._getDb().prepare('SELECT * FROM projects WHERE project_id = ?').get(projectId);
        if (!row) return null;
        return {
            projectId: row.project_id,
            name: row.name,
            description: row.description,
            settings: safeJson(row.settings_json, {}),
            status: row.status,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    list({ status = 'active' } = {}) {
        const rows = this._getDb().prepare('SELECT * FROM projects WHERE status = ? ORDER BY created_at DESC').all(status);
        return rows.map(row => ({
            projectId: row.project_id,
            name: row.name,
            description: row.description,
            settings: safeJson(row.settings_json, {}),
            status: row.status,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        }));
    }
}

// -------------------------------------------------------------
// 2. WorkspaceRepository
// -------------------------------------------------------------
class WorkspaceRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    create({
        workspaceId = null, projectId, name, rootPath, gitRepository = null, gitBranch = null,
        gitSubdir = null, workspaceType = 'local', ownerId = null, sessionId = null
    } = {}) {
        if (!projectId) throw new Error('projectId is required for workspace');
        if (!rootPath) throw new Error('rootPath is required for workspace');
        const id = workspaceId || `ws_${crypto.randomBytes(8).toString('hex')}`;
        const wsName = name || id;
        const createdAt = nowIso();

        this._getDb().prepare(`
            INSERT INTO workspaces (workspace_id, project_id, name, root_path, git_repository, git_branch,
                                    git_subdir, workspace_type, status, owner_id, session_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?)
        `).run(id, projectId, wsName, rootPath, gitRepository, gitBranch, gitSubdir, workspaceType, ownerId, sessionId, createdAt, createdAt);

        return this.getById(id);
    }

    /**
     * Idempotent insert: returns the existing row untouched when the id exists,
     * so a retried create can never silently overwrite a workspace root.
     */
    ensure({ workspaceId, projectId, name, rootPath, ownerId = null, sessionId = null, gitBranch = null, gitRepository = null, gitSubdir = null } = {}) {
        const existing = this.getById(workspaceId);
        if (existing) return existing;
        const createdAt = nowIso();
        this._getDb().prepare(`
            INSERT INTO workspaces (workspace_id, project_id, name, root_path, git_repository, git_branch,
                                    git_subdir, workspace_type, status, owner_id, session_id, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, 'local', 'active', ?, ?, ?, ?)
            ON CONFLICT (workspace_id) DO NOTHING
        `).run(workspaceId, projectId, String(name || workspaceId), rootPath, gitRepository, gitBranch, gitSubdir, ownerId, sessionId, createdAt, createdAt);
        return this.getById(workspaceId);
    }

    getById(workspaceId) {
        const row = this._getDb().prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get(workspaceId);
        if (!row) return null;
        return {
            workspaceId: row.workspace_id,
            projectId: row.project_id,
            name: row.name,
            rootPath: row.root_path,
            gitRepository: safeJson(row.git_repository, null),
            gitBranch: row.git_branch,
            gitSubdir: row.git_subdir === undefined ? null : row.git_subdir,
            workspaceType: row.workspace_type,
            status: row.status,
            ownerId: row.owner_id === undefined ? null : row.owner_id,
            sessionId: row.session_id === undefined ? null : row.session_id,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    getActiveBySession(sessionId, ownerId = null) {
        if (!sessionId) return null;
        const sql = ownerId
            ? `SELECT workspace_id FROM workspaces WHERE session_id = ? AND owner_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1`
            : `SELECT workspace_id FROM workspaces WHERE session_id = ? AND status = 'active' ORDER BY updated_at DESC LIMIT 1`;
        const row = ownerId
            ? this._getDb().prepare(sql).get(sessionId, ownerId)
            : this._getDb().prepare(sql).get(sessionId);
        return row ? this.getById(row.workspace_id) : null;
    }

    listByOwner(ownerId, { status = null } = {}) {
        let sql = 'SELECT workspace_id FROM workspaces WHERE owner_id = ?';
        const params = [ownerId];
        if (status) {
            sql += ' AND status = ?';
            params.push(status);
        }
        sql += ' ORDER BY updated_at DESC';
        return this._getDb().prepare(sql).all(...params).map(r => this.getById(r.workspace_id));
    }

    listByProject(projectId, { status = 'active' } = {}) {
        const rows = this._getDb().prepare(`
            SELECT workspace_id FROM workspaces WHERE project_id = ? AND status = ? ORDER BY created_at DESC
        `).all(projectId, status);
        return rows.map(r => this.getById(r.workspace_id));
    }

    update(workspaceId, patch = {}) {
        const current = this.getById(workspaceId);
        if (!current) return null;
        const nextStatus = patch.status !== undefined ? patch.status : current.status;
        const nextRepository = patch.repository !== undefined
            ? (patch.repository === null ? null : JSON.stringify(patch.repository))
            : (current.gitRepository === null ? null : JSON.stringify(current.gitRepository));
        const nextBranch = patch.gitBranch !== undefined ? patch.gitBranch : current.gitBranch;
        const nextSubdir = patch.gitSubdir !== undefined ? patch.gitSubdir : current.gitSubdir;
        const now = nowIso();

        const res = this._getDb().prepare(`
            UPDATE workspaces SET status = ?, git_repository = ?, git_branch = ?, git_subdir = ?, updated_at = ?
            WHERE workspace_id = ?
        `).run(nextStatus, nextRepository, nextBranch, nextSubdir, now, workspaceId);

        return res.changes === 0 ? null : this.getById(workspaceId);
    }
}

// -------------------------------------------------------------
// 3. TaskRepository
// -------------------------------------------------------------
class TaskRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        const meta = safeJson(row.metadata_json, {});
        return {
            taskId: row.task_id,
            projectId: row.project_id,
            workspaceId: row.workspace_id,
            parentTaskId: row.parent_task_id,
            ownerId: row.owner_id,
            title: row.title,
            goal: row.goal,
            priority: row.priority,
            // `status` is the effective (service-level) status; `coarseStatus`
            // is the Architecture v2.1 column value.
            status: effectiveTaskStatus(row),
            coarseStatus: row.status,
            resultSummary: row.result_summary,
            errorSummary: row.error_summary,
            metadata: meta,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            completedAt: row.completed_at
        };
    }

    create({ taskId = null, projectId, workspaceId = null, parentTaskId = null, ownerId, title, goal, priority = 'normal', metadata = {} } = {}) {
        if (!projectId) throw new Error('projectId is required');
        if (!ownerId) throw new Error('ownerId is required');
        if (!title || !String(title).trim()) throw new Error('title is required');
        if (!goal || !String(goal).trim()) throw new Error('goal is required');

        const id = taskId || `task_${crypto.randomBytes(12).toString('hex')}`;
        const metaJson = typeof metadata === 'string' ? metadata : JSON.stringify(metadata);
        const createdAt = nowIso();

        this._getDb().prepare(`
            INSERT INTO tasks (task_id, project_id, workspace_id, parent_task_id, owner_id, title, goal, priority, status, metadata_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
        `).run(id, projectId, workspaceId, parentTaskId, String(ownerId).trim(), String(title).trim(), String(goal).trim(), priority, metaJson, createdAt, createdAt);

        return this.getById(id);
    }

    /** Create with an explicit coarse status + workflow status + metadata. */
    createRich({
        taskId = null, projectId, workspaceId = null, parentTaskId = null, ownerId,
        title, goal, priority = 'normal', status = 'pending', workflowStatus = null,
        resultSummary = null, errorSummary = null, metadata = {}
    } = {}) {
        if (!projectId) throw new Error('projectId is required');
        if (!ownerId) throw new Error('ownerId is required');
        if (!title || !String(title).trim()) throw new Error('title is required');
        if (!goal || !String(goal).trim()) throw new Error('goal is required');

        const id = taskId || `task_${crypto.randomBytes(12).toString('hex')}`;
        const coarse = coarseTaskStatus(status);
        const meta = { ...(metadata && typeof metadata === 'object' ? metadata : {}) };
        if (workflowStatus && workflowStatus !== coarse) meta.workflowStatus = workflowStatus;
        else delete meta.workflowStatus;
        const createdAt = nowIso();
        const completedAt = ['completed', 'failed', 'cancelled'].includes(coarse) ? createdAt : null;

        this._getDb().prepare(`
            INSERT INTO tasks (task_id, project_id, workspace_id, parent_task_id, owner_id, title, goal, priority,
                               status, result_summary, error_summary, metadata_json, created_at, updated_at, completed_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, projectId, workspaceId, parentTaskId, String(ownerId).trim(), String(title).trim(), String(goal).trim(),
            priority, coarse, resultSummary, errorSummary, JSON.stringify(meta), createdAt, createdAt, completedAt);

        return this.getById(id);
    }

    getById(taskId) {
        const row = this._getDb().prepare('SELECT * FROM tasks WHERE task_id = ?').get(taskId);
        return this._map(row);
    }

    getByOwner(taskId, ownerId) {
        const row = this._getDb().prepare('SELECT * FROM tasks WHERE task_id = ? AND owner_id = ?').get(taskId, ownerId);
        return this._map(row);
    }

    updateStatus(taskId, targetStatus, { resultSummary = null, errorSummary = null } = {}) {
        const current = this.getById(taskId);
        if (!current) return null;
        const now = nowIso();
        const coarse = coarseTaskStatus(targetStatus);
        const completedAt = ['completed', 'failed', 'cancelled'].includes(coarse) ? now : null;
        const meta = { ...(current.metadata || {}) };
        if (targetStatus !== coarse) meta.workflowStatus = targetStatus;
        else delete meta.workflowStatus;

        const res = this._getDb().prepare(`
            UPDATE tasks
            SET status = ?, result_summary = COALESCE(?, result_summary), error_summary = COALESCE(?, error_summary),
                metadata_json = ?, completed_at = COALESCE(?, completed_at), updated_at = ?
            WHERE task_id = ?
        `).run(coarse, resultSummary, errorSummary, JSON.stringify(meta), completedAt, now, taskId);

        if (res.changes === 0) return null;
        return this.getById(taskId);
    }

    /**
     * Atomic compare-and-swap update.
     *
     * `expected` may constrain:
     *   expectedStatus      effective (service) status
     *   expectedExecutionId null-safe match on metadata.executionId
     *   expectedPlanId      null-safe match on metadata.planId (omit = no check)
     *   requireNoExecution  true => metadata.executionId must be null/absent
     *
     * Returns { record } | { conflict: true, current } | { missing: true }.
     */
    updateCas({
        taskId, ownerId, expected = {}, patch = {}
    } = {}) {
        if (!taskId || !ownerId) throw new Error('taskId and ownerId are required for updateCas');
        const current = this.getByOwner(taskId, ownerId);
        if (!current) return { missing: true };

        const nextStatus = patch.status !== undefined ? patch.status : current.status;
        const coarse = coarseTaskStatus(nextStatus);
        const meta = { ...(current.metadata || {}) };

        for (const key of ['conversationId', 'checkpointId', 'proposalId', 'executionId', 'planId', 'sessionId', 'runtime', 'tools', 'prompt', 'orchestrator',
            // P4 orchestration: which worker/model owns this Task, plus routing inputs.
            'workerId', 'workerVersion', 'modelProfile', 'provider', 'model', 'taskType', 'requiredCapabilities']) {
            if (Object.prototype.hasOwnProperty.call(patch, key)) {
                if (patch[key] === null || patch[key] === undefined) delete meta[key];
                else meta[key] = patch[key];
            }
        }
        if (nextStatus !== coarse) meta.workflowStatus = nextStatus;
        else delete meta.workflowStatus;

        const nextTitle = patch.title !== undefined ? patch.title : current.title;
        const nextGoal = patch.goal !== undefined ? patch.goal : current.goal;
        const nextPriority = patch.priority !== undefined ? patch.priority : current.priority;
        const nextResult = patch.resultSummary !== undefined ? patch.resultSummary : current.resultSummary;
        const nextError = patch.errorSummary !== undefined ? patch.errorSummary : current.errorSummary;
        const now = nowIso();
        const completedAt = ['completed', 'failed', 'cancelled'].includes(coarse)
            ? (current.completedAt || now)
            : null;

        const where = ['task_id = ?', 'owner_id = ?', `COALESCE(json_extract(metadata_json, '$.workflowStatus'), status) = ?`];
        const params = [taskId, ownerId, current.status];

        if (expected.expectedExecutionId !== undefined) {
            where.push(`json_extract(metadata_json, '$.executionId') IS ?`);
            params.push(expected.expectedExecutionId === null ? null : expected.expectedExecutionId);
        }
        if (expected.requireNoExecution) {
            where.push(`json_extract(metadata_json, '$.executionId') IS NULL`);
        }
        if (expected.expectedPlanId !== undefined) {
            where.push(`json_extract(metadata_json, '$.planId') IS ?`);
            params.push(expected.expectedPlanId === null ? null : expected.expectedPlanId);
        }
        if (expected.expectedStatus !== undefined) {
            where.push(`COALESCE(json_extract(metadata_json, '$.workflowStatus'), status) = ?`);
            params.push(expected.expectedStatus);
        }

        const res = this._getDb().prepare(`
            UPDATE tasks
            SET title = ?, goal = ?, priority = ?, status = ?, result_summary = ?, error_summary = ?,
                metadata_json = ?, completed_at = ?, updated_at = ?
            WHERE ${where.join(' AND ')}
        `).run(nextTitle, nextGoal, nextPriority, coarse, nextResult, nextError, JSON.stringify(meta), completedAt, now, ...params);

        if (res.changes === 0) {
            const latest = this.getByOwner(taskId, ownerId);
            if (!latest) return { missing: true };
            return { conflict: true, current: latest };
        }
        return { record: this.getById(taskId) };
    }

    /**
     * Owner-scoped listing with SQL-level filters. `conversationId` and the
     * effective `status` live in metadata, so they are filtered with
     * json_extract — never by fetching everything and filtering in JS.
     */
    listForOwner({ ownerId, conversationId = null, workspaceId = null, status = null, limit = 100 } = {}) {
        if (!ownerId) throw new Error('ownerId is required for listForOwner');
        const where = ['owner_id = ?'];
        const params = [ownerId];
        if (conversationId !== null && conversationId !== undefined) {
            where.push(`json_extract(metadata_json, '$.conversationId') = ?`);
            params.push(conversationId);
        }
        if (workspaceId !== null && workspaceId !== undefined) {
            where.push('workspace_id = ?');
            params.push(workspaceId);
        }
        if (status !== null && status !== undefined) {
            where.push(`COALESCE(json_extract(metadata_json, '$.workflowStatus'), status) = ?`);
            params.push(status);
        }
        const bounded = Number.isInteger(limit) ? limit : 100;
        const sql = `SELECT task_id FROM tasks WHERE ${where.join(' AND ')}
                     ORDER BY updated_at DESC, created_at DESC, task_id ASC LIMIT ?`;
        params.push(bounded);
        return this._getDb().prepare(sql).all(...params).map(r => this.getById(r.task_id));
    }

    list({ projectId = null, status = null, ownerId = null } = {}) {
        let query = 'SELECT task_id FROM tasks WHERE 1=1';
        const params = [];
        if (projectId) { query += ' AND project_id = ?'; params.push(projectId); }
        if (status) { query += ` AND COALESCE(json_extract(metadata_json, '$.workflowStatus'), status) = ?`; params.push(status); }
        if (ownerId) { query += ' AND owner_id = ?'; params.push(ownerId); }
        query += ' ORDER BY created_at DESC';

        return this._getDb().prepare(query).all(...params).map(r => this.getById(r.task_id));
    }

    listByWorkspace(workspaceId) {
        return this._getDb().prepare('SELECT task_id FROM tasks WHERE workspace_id = ? ORDER BY created_at DESC')
            .all(workspaceId).map(r => this.getById(r.task_id));
    }

    addDependency(taskId, dependsOnTaskId, dependencyType = 'finish_to_start') {
        const createdAt = nowIso();
        this._getDb().prepare(`
            INSERT INTO task_dependencies (task_id, depends_on_task_id, dependency_type, created_at)
            VALUES (?, ?, ?, ?)
        `).run(taskId, dependsOnTaskId, dependencyType, createdAt);
        return true;
    }

    getDependencies(taskId) {
        return this._getDb().prepare(`
            SELECT depends_on_task_id, dependency_type, created_at
            FROM task_dependencies WHERE task_id = ?
        `).all(taskId);
    }

    countByOwnerAndStatus(ownerId, status) {
        return this._getDb().prepare(`
            SELECT COUNT(*) AS c FROM tasks
            WHERE owner_id = ? AND COALESCE(json_extract(metadata_json, '$.workflowStatus'), status) = ?
        `).get(ownerId, status).c;
    }
}

// -------------------------------------------------------------
// 4. TaskRunRepository
// -------------------------------------------------------------
class TaskRunRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            runId: row.run_id,
            taskId: row.task_id,
            workspaceId: row.workspace_id,
            workerId: row.worker_id,
            workerVersionId: row.worker_version_id,
            attemptNumber: row.attempt_number,
            status: row.status,
            gitCommitHash: row.git_commit_hash,
            tokensUsed: row.tokens_used,
            startedAt: row.started_at,
            completedAt: row.completed_at,
            failureReason: row.failure_reason,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    nextAttemptNumber(taskId) {
        const maxRow = this._getDb().prepare('SELECT MAX(attempt_number) AS max_att FROM task_runs WHERE task_id = ?').get(taskId);
        return (maxRow && maxRow.max_att ? maxRow.max_att : 0) + 1;
    }

    create({
        runId = null, taskId, workspaceId = null, workerId = 'default_worker',
        workerVersionId = null, attemptNumber = null, gitCommitHash = null, status = 'running', startedAt = null
    } = {}) {
        if (!taskId) throw new Error('taskId is required for task_run');
        const id = runId || `run_${crypto.randomBytes(8).toString('hex')}`;
        const attempt = attemptNumber || this.nextAttemptNumber(taskId);
        const createdAt = startedAt || nowIso();

        this._getDb().prepare(`
            INSERT INTO task_runs (run_id, task_id, workspace_id, worker_id, worker_version_id, attempt_number,
                                   status, git_commit_hash, started_at, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, taskId, workspaceId, workerId, workerVersionId, attempt, status, gitCommitHash, createdAt, createdAt, createdAt);

        return this.getById(id);
    }

    getById(runId) {
        return this._map(this._getDb().prepare('SELECT * FROM task_runs WHERE run_id = ?').get(runId));
    }

    /**
     * Conditional status transition. Returns null when the run was not in the
     * expected status (another writer already advanced it).
     */
    transition(runId, targetStatus, { expectedStatuses = null, failureReason = null, tokensUsed = null } = {}) {
        const now = nowIso();
        const completedAt = ['completed', 'failed', 'aborted', 'timeout'].includes(targetStatus) ? now : null;
        const statuses = expectedStatuses && expectedStatuses.length ? expectedStatuses : null;

        let sql = `
            UPDATE task_runs
            SET status = ?, failure_reason = COALESCE(?, failure_reason),
                tokens_used = COALESCE(?, tokens_used), completed_at = COALESCE(?, completed_at), updated_at = ?
            WHERE run_id = ?`;
        const params = [targetStatus, failureReason, tokensUsed, completedAt, now, runId];
        if (statuses) {
            sql += ` AND status IN (${statuses.map(() => '?').join(', ')})`;
            params.push(...statuses);
        }

        const res = this._getDb().prepare(sql).run(...params);
        return res.changes === 0 ? null : this.getById(runId);
    }

    updateStatus(runId, targetStatus, { failureReason = null, tokensUsed = null } = {}) {
        return this.transition(runId, targetStatus, { failureReason, tokensUsed });
    }

    listByTask(taskId) {
        return this._getDb().prepare('SELECT run_id FROM task_runs WHERE task_id = ? ORDER BY attempt_number ASC')
            .all(taskId).map(r => this.getById(r.run_id));
    }

    listByStatus(status) {
        return this._getDb().prepare('SELECT run_id FROM task_runs WHERE status = ? ORDER BY started_at ASC')
            .all(status).map(r => this.getById(r.run_id));
    }
}

// -------------------------------------------------------------
// 5. TaskEventRepository (Append-Only)
// -------------------------------------------------------------
class TaskEventRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    append({ taskId, runId = null, eventType, payload = {} } = {}) {
        if (!taskId) throw new Error('taskId is required for task_event');
        if (!eventType) throw new Error('eventType is required');
        const payloadJson = typeof payload === 'string' ? payload : JSON.stringify(payload);
        const createdAt = nowIso();

        const res = this._getDb().prepare(`
            INSERT INTO task_events (task_id, run_id, event_type, payload_json, created_at)
            VALUES (?, ?, ?, ?, ?)
        `).run(taskId, runId, eventType, payloadJson, createdAt);

        return {
            eventId: res.lastInsertRowid,
            taskId,
            runId,
            eventType,
            payload: typeof payload === 'string' ? safeJson(payload, {}) : payload,
            createdAt
        };
    }

    countByTaskAndType(taskId, eventType) {
        return this._getDb()
            .prepare('SELECT COUNT(*) AS c FROM task_events WHERE task_id = ? AND event_type = ?')
            .get(taskId, eventType).c;
    }

    listByTask(taskId) {
        const rows = this._getDb().prepare('SELECT * FROM task_events WHERE task_id = ? ORDER BY event_id ASC').all(taskId);
        return rows.map(r => ({
            eventId: r.event_id,
            taskId: r.task_id,
            runId: r.run_id,
            eventType: r.event_type,
            payload: safeJson(r.payload_json, {}),
            createdAt: r.created_at
        }));
    }
}

// -------------------------------------------------------------
// 6. SessionRepository & TaskRunSession
// -------------------------------------------------------------
class SessionRepository {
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
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            lastActiveAt: row.last_active_at,
            completedAt: row.completed_at
        };
    }

    create({ sessionId = null, projectId, workspaceId = null, status = 'active' } = {}) {
        if (!projectId) throw new Error('projectId is required for session');
        const id = sessionId || `sess_${crypto.randomBytes(8).toString('hex')}`;
        const createdAt = nowIso();

        this._getDb().prepare(`
            INSERT INTO sessions (session_id, project_id, workspace_id, status, created_at, updated_at, last_active_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(id, projectId, workspaceId, status, createdAt, createdAt, createdAt);

        return this.getById(id);
    }

    ensure({ sessionId = null, projectId, workspaceId = null, status = 'active' } = {}) {
        if (sessionId) {
            const existing = this.getById(sessionId);
            if (existing) return existing;
        }
        return this.create({ sessionId, projectId, workspaceId, status });
    }

    getById(sessionId) {
        return this._map(this._getDb().prepare('SELECT * FROM sessions WHERE session_id = ?').get(sessionId));
    }

    updateStatus(sessionId, targetStatus) {
        const now = nowIso();
        const completedAt = ['completed', 'failed', 'cancelled', 'expired'].includes(targetStatus) ? now : null;

        const res = this._getDb().prepare(`
            UPDATE sessions
            SET status = ?, completed_at = COALESCE(?, completed_at), updated_at = ?, last_active_at = ?
            WHERE session_id = ?
        `).run(targetStatus, completedAt, now, now, sessionId);

        return res.changes === 0 ? null : this.getById(sessionId);
    }

    touch(sessionId) {
        const now = nowIso();
        this._getDb().prepare('UPDATE sessions SET last_active_at = ?, updated_at = ? WHERE session_id = ?')
            .run(now, now, sessionId);
        return this.getById(sessionId);
    }

    attachRun(sessionId, runId, relationshipType = 'attached') {
        const now = nowIso();
        this._getDb().prepare(`
            INSERT INTO task_run_sessions (run_id, session_id, relationship_type, attached_at)
            VALUES (?, ?, ?, ?)
            ON CONFLICT (run_id, session_id) DO UPDATE SET relationship_type = excluded.relationship_type, attached_at = excluded.attached_at
        `).run(runId, sessionId, relationshipType, now);
        return true;
    }

    detachRun(sessionId, runId) {
        const now = nowIso();
        const res = this._getDb().prepare(`
            UPDATE task_run_sessions SET detached_at = ? WHERE session_id = ? AND run_id = ?
        `).run(now, sessionId, runId);
        return res.changes > 0;
    }

    getRunsForSession(sessionId) {
        return this._getDb().prepare(`
            SELECT run_id, relationship_type, attached_at, detached_at FROM task_run_sessions WHERE session_id = ?
        `).all(sessionId);
    }

    getSessionsForRun(runId) {
        return this._getDb().prepare(`
            SELECT s.* FROM sessions s
            JOIN task_run_sessions trs ON trs.session_id = s.session_id
            WHERE trs.run_id = ?
        `).all(runId).map(r => this._map(r));
    }
}

// -------------------------------------------------------------
// 7. CheckpointRepository (Task-scoped, CAS)
// -------------------------------------------------------------
class CheckpointRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            checkpointId: row.checkpoint_id,
            taskId: row.task_id,
            runId: row.run_id,
            sessionId: row.session_id,
            version: row.version,
            status: row.status,
            state: safeJson(row.state_payload_json, {}),
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    create({ checkpointId = null, taskId, runId = null, sessionId = null, status = 'running', state = {} } = {}) {
        if (!taskId) throw new Error('taskId is required for checkpoint');
        const id = checkpointId || `checkpoint_${crypto.randomBytes(12).toString('hex')}`;
        const stateJson = typeof state === 'string' ? state : JSON.stringify(state);
        const createdAt = nowIso();

        this._getDb().prepare(`
            INSERT INTO checkpoints (checkpoint_id, task_id, run_id, session_id, version, status, state_payload_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
        `).run(id, taskId, runId, sessionId, status, stateJson, createdAt, createdAt);

        return this.getById(id);
    }

    getById(checkpointId) {
        return this._map(this._getDb().prepare('SELECT * FROM checkpoints WHERE checkpoint_id = ?').get(checkpointId));
    }

    getLatestByTask(taskId) {
        const row = this._getDb().prepare(`
            SELECT checkpoint_id FROM checkpoints WHERE task_id = ? ORDER BY version DESC, created_at DESC LIMIT 1
        `).get(taskId);
        return row ? this.getById(row.checkpoint_id) : null;
    }

    /**
     * Startup recovery: no live process can still own an in-flight checkpoint,
     * so running/waiting_approval rows are paused (never deleted, never marked
     * completed). Returns the number of rows moved.
     */
    pauseRunningForTask(taskId) {
        const now = nowIso();
        const res = this._getDb().prepare(`
            UPDATE checkpoints
            SET status = 'paused', version = version + 1, updated_at = ?
            WHERE task_id = ? AND status IN ('running', 'waiting_approval')
        `).run(now, taskId);
        return res.changes;
    }

    /**
     * Compare-And-Swap. The version predicate is part of the UPDATE, so two
     * concurrent writers can never both win.
     */
    updateCas(checkpointId, { status = null, state = null }, expectedVersion) {
        const current = this.getById(checkpointId);
        if (!current) return { missing: true };
        if (current.version !== expectedVersion) return { conflict: true, current };

        const now = nowIso();
        const newStatus = status !== null && status !== undefined ? status : current.status;
        const newStateJson = state !== null && state !== undefined
            ? (typeof state === 'string' ? state : JSON.stringify(state))
            : JSON.stringify(current.state);

        const res = this._getDb().prepare(`
            UPDATE checkpoints
            SET status = ?, state_payload_json = ?, version = version + 1, updated_at = ?
            WHERE checkpoint_id = ? AND version = ?
        `).run(newStatus, newStateJson, now, checkpointId, expectedVersion);

        if (res.changes === 0) {
            return { conflict: true, current: this.getById(checkpointId) };
        }
        return { record: this.getById(checkpointId) };
    }
}

// -------------------------------------------------------------
// 8. AgentCheckpointRepository (execution-state, owner/session scoped)
// -------------------------------------------------------------
class AgentCheckpointRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            checkpointId: row.checkpoint_id,
            ownerId: row.owner_id,
            taskId: row.task_id,
            runId: row.run_id,
            sessionId: row.session_id,
            workspaceId: row.workspace_id,
            status: row.status,
            state: safeJson(row.state_payload_json, {}),
            version: row.version,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    create({ checkpointId = null, ownerId, taskId = null, runId = null, sessionId = null, workspaceId = null, status = 'running', state = {} } = {}) {
        if (!ownerId) throw new Error('ownerId is required for agent_checkpoint');
        const id = checkpointId || `checkpoint_${crypto.randomBytes(12).toString('hex')}`;
        const stateJson = typeof state === 'string' ? state : JSON.stringify(state);
        const createdAt = nowIso();

        this._getDb().prepare(`
            INSERT INTO agent_checkpoints (checkpoint_id, owner_id, task_id, run_id, session_id, workspace_id,
                                           status, state_payload_json, version, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(id, ownerId, taskId, runId, sessionId, workspaceId, status, stateJson, createdAt, createdAt);

        return this.getById(id);
    }

    getById(checkpointId) {
        return this._map(this._getDb().prepare('SELECT * FROM agent_checkpoints WHERE checkpoint_id = ?').get(checkpointId));
    }

    updateCas(checkpointId, { status = null, state = null }, expectedVersion) {
        const current = this.getById(checkpointId);
        if (!current) return { missing: true };
        if (current.version !== expectedVersion) return { conflict: true, current };

        const now = nowIso();
        const newStatus = status !== null && status !== undefined ? status : current.status;
        const newStateJson = state !== null && state !== undefined
            ? (typeof state === 'string' ? state : JSON.stringify(state))
            : JSON.stringify(current.state);

        const res = this._getDb().prepare(`
            UPDATE agent_checkpoints
            SET status = ?, state_payload_json = ?, version = version + 1, updated_at = ?
            WHERE checkpoint_id = ? AND version = ?
        `).run(newStatus, newStateJson, now, checkpointId, expectedVersion);

        if (res.changes === 0) return { conflict: true, current: this.getById(checkpointId) };
        return { record: this.getById(checkpointId) };
    }

    listByOwner(ownerId, { status = null, limit = 50 } = {}) {
        let sql = 'SELECT checkpoint_id FROM agent_checkpoints WHERE owner_id = ?';
        const params = [ownerId];
        if (status) {
            sql += ' AND status = ?';
            params.push(status);
        }
        sql += ' ORDER BY updated_at DESC LIMIT ?';
        params.push(Number.isInteger(limit) ? limit : 50);
        return this._getDb().prepare(sql).all(...params).map(r => this.getById(r.checkpoint_id));
    }

    listByTask(taskId) {
        return this._getDb().prepare('SELECT checkpoint_id FROM agent_checkpoints WHERE task_id = ? ORDER BY version DESC')
            .all(taskId).map(r => this.getById(r.checkpoint_id));
    }

    getLatestForRun(runId) {
        const row = this._getDb().prepare(`
            SELECT checkpoint_id FROM agent_checkpoints WHERE run_id = ? ORDER BY version DESC, created_at DESC LIMIT 1
        `).get(runId);
        return row ? this.getById(row.checkpoint_id) : null;
    }
}

// -------------------------------------------------------------
// 9. SyncOutboxRepository
// -------------------------------------------------------------
class SyncOutboxRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            outboxId: row.outbox_id,
            entityType: row.entity_type,
            entityId: row.entity_id,
            operation: row.operation,
            payload: safeJson(row.payload_json, {}),
            status: row.status,
            retryCount: row.retry_count,
            idempotencyKey: row.idempotency_key === undefined ? null : row.idempotency_key,
            lockedAt: row.locked_at === undefined ? null : row.locked_at,
            lockedBy: row.locked_by === undefined ? null : row.locked_by,
            nextAttemptAt: row.next_attempt_at === undefined ? null : row.next_attempt_at,
            entityVersion: row.entity_version === undefined ? 0 : row.entity_version,
            syncedAt: row.synced_at === undefined ? null : row.synced_at,
            lastError: row.last_error,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    /**
     * Enqueue with an optional idempotency key. A duplicate key is ignored
     * (returns `duplicate: true`) instead of creating a second event.
     */
    enqueue({ entityType, entityId, operation, payload = {}, idempotencyKey = null } = {}) {
        if (!entityType || !entityId || !operation) throw new Error('entityType, entityId, operation are required');
        if (!['INSERT', 'UPDATE', 'DELETE'].includes(operation)) throw new Error(`invalid outbox operation: ${operation}`);
        const payloadJson = typeof payload === 'string' ? payload : JSON.stringify(payload);
        const createdAt = nowIso();

        const res = this._getDb().prepare(`
            INSERT INTO sync_outbox (entity_type, entity_id, operation, payload_json, status, retry_count,
                                     idempotency_key, created_at, updated_at)
            VALUES (?, ?, ?, ?, 'pending', 0, ?, ?, ?)
            -- The unique index on idempotency_key is partial, so the conflict
            -- target must repeat its predicate for SQLite to match it.
            ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
        `).run(entityType, entityId, operation, payloadJson, idempotencyKey, createdAt, createdAt);

        if (res.changes === 0) {
            const existing = idempotencyKey
                ? this._map(this._getDb().prepare('SELECT * FROM sync_outbox WHERE idempotency_key = ?').get(idempotencyKey))
                : null;
            return { duplicate: true, record: existing };
        }

        // Monotonic per-event version (the outbox sequence). The provider uses
        // it to reject stale writes without trusting wall-clock timestamps.
        const outboxId = Number(res.lastInsertRowid);
        this._getDb().prepare('UPDATE sync_outbox SET entity_version = ? WHERE outbox_id = ? AND entity_version = 0')
            .run(outboxId, outboxId);

        return {
            outboxId,
            entityType,
            entityId,
            operation,
            status: 'pending',
            idempotencyKey,
            entityVersion: outboxId,
            createdAt,
            duplicate: false
        };
    }

    getById(outboxId) {
        return this._map(this._getDb().prepare('SELECT * FROM sync_outbox WHERE outbox_id = ?').get(outboxId));
    }

    listPending(limit = 50) {
        return this._getDb().prepare(`
            SELECT * FROM sync_outbox WHERE status = 'pending' ORDER BY outbox_id ASC LIMIT ?
        `).all(limit);
    }

    /**
     * Release `processing` rows whose lease expired (crashed sync worker).
     * They return to `pending` without consuming a retry, because the event was
     * never acknowledged by the provider.
     */
    releaseExpiredLeases({ leaseMs = 60000, now = Date.now() } = {}) {
        const cutoff = new Date(now - leaseMs).toISOString();
        const res = this._getDb().prepare(`
            UPDATE sync_outbox
            SET status = 'pending', locked_at = NULL, locked_by = NULL, updated_at = ?
            WHERE status = 'processing' AND (locked_at IS NULL OR locked_at < ?)
        `).run(new Date(now).toISOString(), cutoff);
        return res.changes;
    }

    /** Atomically claim a batch as `processing`; retries respect next_attempt_at. */
    claimBatch({ workerId, limit = 20, leaseMs = 60000, now = Date.now() } = {}) {
        if (!workerId) throw new Error('workerId is required to claim outbox rows');
        const nowIsoValue = new Date(now).toISOString();
        this.releaseExpiredLeases({ leaseMs, now });

        const rows = this._getDb().prepare(`
            SELECT outbox_id FROM sync_outbox
            WHERE status = 'pending'
              AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
            ORDER BY outbox_id ASC LIMIT ?
        `).all(nowIsoValue, Math.min(Math.max(Number(limit) || 20, 1), 200));

        const ids = [];
        const claim = this._getDb().prepare(`
            UPDATE sync_outbox
            SET status = 'processing', locked_at = ?, locked_by = ?, updated_at = ?
            WHERE outbox_id = ? AND status = 'pending'
        `);
        for (const row of rows) {
            const res = claim.run(nowIsoValue, workerId, nowIsoValue, row.outbox_id);
            if (res.changes > 0) ids.push(row.outbox_id);
        }
        return ids.map(id => this.getById(id));
    }

    markSynced(outboxId, { syncedAt = nowIso() } = {}) {
        const res = this._getDb().prepare(`
            UPDATE sync_outbox
            SET status = 'synced', synced_at = ?, locked_at = NULL, locked_by = NULL,
                next_attempt_at = NULL, last_error = NULL, updated_at = ?
            WHERE outbox_id = ? AND status IN ('processing', 'pending')
        `).run(syncedAt, syncedAt, outboxId);
        return res.changes > 0;
    }

    /** Retryable failure: back to pending with backoff; never blocks local work. */
    markRetry(outboxId, { errorMessage = null, nextAttemptAt = null } = {}) {
        const now = nowIso();
        const res = this._getDb().prepare(`
            UPDATE sync_outbox
            SET status = 'pending', retry_count = retry_count + 1, last_error = ?,
                next_attempt_at = ?, locked_at = NULL, locked_by = NULL, updated_at = ?
            WHERE outbox_id = ? AND status IN ('processing', 'pending')
        `).run(errorMessage === null ? null : String(errorMessage).slice(0, 500), nextAttemptAt, now, outboxId);
        return res.changes > 0;
    }

    /** Terminal failure after the retry budget is exhausted (callable manually). */
    markFailed(outboxId, errorMessage = null) {
        const now = nowIso();
        const res = this._getDb().prepare(`
            UPDATE sync_outbox SET status = 'failed', last_error = ?,
                locked_at = NULL, locked_by = NULL, next_attempt_at = NULL, updated_at = ?
            WHERE outbox_id = ? AND status IN ('processing', 'pending')
        `).run(errorMessage === null ? null : String(errorMessage).slice(0, 500), now, outboxId);
        return res.changes > 0;
    }

    markFailedPermanent(outboxId, errorMessage = null) {
        return this.markFailed(outboxId, errorMessage);
    }

    setIdempotencyKey(outboxId, key) {
        if (!key) throw new Error('idempotency key is required');
        const res = this._getDb().prepare(`
            UPDATE sync_outbox SET idempotency_key = ?, updated_at = ?
            WHERE outbox_id = ? AND status IN ('failed', 'pending')
        `).run(key, nowIso(), outboxId);
        return res.changes > 0;
    }

    updatePayload(outboxId, payload) {
        const res = this._getDb().prepare(`
            UPDATE sync_outbox SET payload_json = ?, updated_at = ?
            WHERE outbox_id = ? AND status IN ('failed', 'pending')
        `).run(JSON.stringify(payload === undefined ? null : payload), nowIso(), outboxId);
        return res.changes > 0;
    }

    /** Requeue up to `limit` failed events for an explicit operator retry. */
    requeueFailed(limit = 50) {
        const rows = this._getDb().prepare(
            "SELECT outbox_id FROM sync_outbox WHERE status = 'failed' ORDER BY outbox_id ASC LIMIT ?"
        ).all(Math.min(Math.max(Number(limit) || 50, 1), 200));
        let changed = 0;
        for (const row of rows) {
            if (this.requeue(row.outbox_id, { resetRetries: true })) changed++;
        }
        return changed;
    }

    /** Explicit re-queue (manual retry / conflict resolution). */
    requeue(outboxId, { resetRetries = false } = {}) {
        const now = nowIso();
        const res = this._getDb().prepare(`
            UPDATE sync_outbox
            SET status = 'pending', locked_at = NULL, locked_by = NULL, next_attempt_at = NULL,
                retry_count = CASE WHEN ? THEN 0 ELSE retry_count END, updated_at = ?
            WHERE outbox_id = ? AND status IN ('failed', 'pending')
        `).run(resetRetries ? 1 : 0, now, outboxId);
        return res.changes > 0;
    }

    countByStatus(status) {
        return this._getDb().prepare('SELECT COUNT(*) AS c FROM sync_outbox WHERE status = ?').get(status).c;
    }

    counts() {
        const out = { pending: 0, processing: 0, synced: 0, failed: 0, total: 0 };
        for (const row of this._getDb().prepare('SELECT status, COUNT(*) AS c FROM sync_outbox GROUP BY status').all()) {
            if (row.status in out) out[row.status] = row.c;
            out.total += row.c;
        }
        return out;
    }

    listByStatus(status, limit = 50) {
        const safe = Math.min(Math.max(Number(limit) || 50, 1), 200);
        return this._getDb().prepare('SELECT * FROM sync_outbox WHERE status = ? ORDER BY outbox_id ASC LIMIT ?')
            .all(status, safe).map(r => this._map(r));
    }

    listByEntity(entityType, entityId) {
        return this._getDb().prepare(`
            SELECT * FROM sync_outbox WHERE entity_type = ? AND entity_id = ? ORDER BY outbox_id ASC
        `).all(entityType, entityId).map(r => this._map(r));
    }

    /** True when a newer event for the same entity already reached the replica. */
    hasNewerSynced(entityType, entityId, entityVersion) {
        const row = this._getDb().prepare(`
            SELECT 1 AS found FROM sync_outbox
            WHERE entity_type = ? AND entity_id = ? AND status = 'synced' AND entity_version > ?
            LIMIT 1
        `).get(entityType, entityId, Number(entityVersion) || 0);
        return Boolean(row);
    }

    latestSyncedAt() {
        const row = this._getDb().prepare("SELECT MAX(synced_at) AS at FROM sync_outbox WHERE status = 'synced'").get();
        return row ? row.at : null;
    }
}

// -------------------------------------------------------------
// 10. SyncMetadataRepository
// -------------------------------------------------------------
class SyncMetadataRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    get(key) {
        const row = this._getDb().prepare('SELECT value, updated_at FROM sync_metadata WHERE key = ?').get(key);
        return row ? { key, value: row.value, updatedAt: row.updated_at } : null;
    }

    set(key, value) {
        if (!key || typeof key !== 'string') throw new Error('key is required');
        const now = nowIso();
        this._getDb().prepare(`
            INSERT INTO sync_metadata (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
        `).run(key, String(value), now);
        return this.get(key);
    }

    /** Monotonic counters used as outbox ordinals / sync cursors. */
    increment(key, by = 1) {
        const current = this.get(key);
        const next = (current ? Number(current.value) || 0 : 0) + by;
        this.set(key, next);
        return next;
    }
}

module.exports = {
    ProjectRepository,
    WorkspaceRepository,
    TaskRepository,
    TaskRunRepository,
    TaskEventRepository,
    SessionRepository,
    CheckpointRepository,
    AgentCheckpointRepository,
    SyncOutboxRepository,
    SyncMetadataRepository,
    // status mapping helpers (shared by adapters/services)
    COARSE_STATUS,
    coarseTaskStatus,
    effectiveTaskStatus,
    safeJson
};
