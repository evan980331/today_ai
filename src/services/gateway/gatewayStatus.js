// P5 gateway read model. It derives every field from existing tables/events —
// there is no second Task state system. All reads are owner-scoped.
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
const { notFoundError, validationError } = require('../domainErrors');

function parseJson(value, fallback) {
    if (value === null || value === undefined || value === '') return fallback;
    if (typeof value === 'object') return value;
    try { return JSON.parse(value); } catch { return fallback; }
}

function requireOwner(ownerId) {
    if (!ownerId || typeof ownerId !== 'string') throw validationError('ownerId is required');
    return ownerId;
}

function buildTaskSnapshot({ db = null, taskId, ownerId } = {}) {
    if (!taskId) throw validationError('taskId is required');
    requireOwner(ownerId);
    return withUnitOfWork((repos, conn) => {
        const task = repos.tasks.getByOwner(taskId, ownerId);
        if (!task) throw notFoundError(`task ${taskId} does not exist`);
        const dbc = conn || repos.tasks._getDb();

        const run = dbc.prepare(`
            SELECT * FROM task_runs WHERE task_id = ? ORDER BY started_at DESC LIMIT 1
        `).get(taskId) || null;
        const dispatch = dbc.prepare(`
            SELECT * FROM worker_dispatches WHERE task_id = ? ORDER BY created_at DESC LIMIT 1
        `).get(taskId) || null;
        const queue = dbc.prepare(`
            SELECT * FROM task_queue WHERE task_id = ? AND status IN ('waiting','ready','leased')
            ORDER BY queue_id DESC LIMIT 1
        `).get(taskId) || null;
        const lease = dbc.prepare(`
            SELECT * FROM resource_leases WHERE task_id = ? AND status = 'held'
            ORDER BY acquired_at DESC LIMIT 1
        `).get(taskId) || null;
        const checkpoint = dbc.prepare(`
            SELECT checkpoint_id, status, version, updated_at FROM agent_checkpoints
            WHERE task_id = ? ORDER BY updated_at DESC LIMIT 1
        `).get(taskId) || null;
        const handoff = dbc.prepare(`
            SELECT handoff_id, status, reason FROM handoffs
            WHERE task_id = ? ORDER BY created_at DESC LIMIT 1
        `).get(taskId) || null;
        const session = run ? dbc.prepare(`
            SELECT s.session_id, s.status, s.ended_reason FROM sessions s
            JOIN task_run_sessions l ON l.session_id = s.session_id
            WHERE l.run_id = ? ORDER BY s.created_at DESC LIMIT 1
        `).get(run.run_id) || null : null;
        const events = dbc.prepare(`
            SELECT event_type, payload_json, created_at FROM task_events
            WHERE task_id = ? ORDER BY created_at DESC, event_id DESC LIMIT 20
        `).all(taskId) || [];
        const artifacts = dbc.prepare(`
            SELECT artifact_id, rel_path, size_bytes, mime_type FROM gateway_artifacts
            WHERE task_id = ? AND owner_id = ? ORDER BY rel_path ASC LIMIT 20
        `).all(taskId, ownerId) || [];

        const metadata = task.metadata || {};
        const effectiveWorkerId = metadata.workerId || (dispatch && dispatch.worker_id) || null;
        const workerRow = effectiveWorkerId
            ? dbc.prepare('SELECT name FROM workers WHERE worker_id = ?').get(effectiveWorkerId)
            : null;
        const dispatchReason = dispatch ? parseJson(dispatch.reason_json, {}) : {};
        return {
            taskId: task.taskId,
            ownerId: task.ownerId,
            title: task.title,
            goal: task.goal,
            status: task.status,
            priority: task.priority,
            resultSummary: task.resultSummary === undefined ? null : task.resultSummary,
            errorSummary: task.errorSummary === undefined ? null : task.errorSummary,
            createdAt: task.createdAt,
            updatedAt: task.updatedAt,
            workerId: effectiveWorkerId,
            workerName: workerRow ? workerRow.name : null,
            workerVersion: metadata.workerVersion || (dispatch && dispatch.worker_version) || null,
            workerSelection: metadata.workerSelection || dispatchReason.selection || null,
            modelProfile: metadata.modelProfile || (dispatch && dispatch.model_profile) || null,
            provider: metadata.provider || (dispatch && dispatch.provider) || null,
            model: metadata.model || (dispatch && dispatch.model) || null,
            runtime: metadata.runtime || null,
            taskType: metadata.taskType || null,
            dispatch: dispatch ? {
                dispatchId: dispatch.dispatch_id,
                status: dispatch.status,
                workerId: dispatch.worker_id,
                modelProfile: dispatch.model_profile,
                provider: dispatch.provider,
                model: dispatch.model,
                reason: parseJson(dispatch.reason_json, {}),
                createdAt: dispatch.created_at
            } : null,
            queue: queue ? {
                queueId: queue.queue_id, status: queue.status,
                attempts: queue.attempts, maxAttempts: queue.max_attempts,
                leaseOwner: queue.lease_owner, leaseExpiresAt: queue.lease_expires_at
            } : null,
            resourceLease: lease ? {
                leaseId: lease.lease_id, resourceKey: lease.resource_key,
                holderId: lease.holder_id, expiresAt: lease.expires_at
            } : null,
            run: run ? {
                runId: run.run_id, status: run.status, attempt: run.attempt_number,
                failureReason: run.failure_reason, startedAt: run.started_at, finishedAt: run.finished_at
            } : null,
            session: session ? { sessionId: session.session_id, status: session.status, endedReason: session.ended_reason } : null,
            checkpoint: checkpoint ? {
                checkpointId: checkpoint.checkpoint_id, status: checkpoint.status,
                version: checkpoint.version, updatedAt: checkpoint.updated_at
            } : null,
            handoff: handoff ? { handoffId: handoff.handoff_id, status: handoff.status, reason: handoff.reason } : null,
            artifacts: artifacts.map((a) => ({
                artifactId: a.artifact_id, relPath: a.rel_path, sizeBytes: a.size_bytes, mimeType: a.mime_type
            })),
            events: events.map((e) => ({
                type: e.event_type, at: e.created_at, payload: parseJson(e.payload_json, {})
            }))
        };
    }, { db });
}

function lastByTask(rows, key, compare) {
    const out = new Map();
    for (const row of rows) {
        const taskId = row[key];
        const current = out.get(taskId);
        if (!current || compare(row, current) > 0) out.set(taskId, row);
    }
    return out;
}

function compareIso(a, b) {
    const left = String(a || '');
    const right = String(b || '');
    if (left === right) return 0;
    return left > right ? 1 : -1;
}

/**
 * P5.18 read model for the Tasks list: Task rows plus the latest dispatch,
 * queue entry, run and checkpoint. Batched (five queries for the whole page)
 * so the sidebar never needs one snapshot request per Task.
 */
function buildTaskOverview({ db = null, ownerId, limit = 20, status = null } = {}) {
    requireOwner(ownerId);
    const size = Number.isInteger(limit) && limit > 0 && limit <= 100 ? limit : 20;
    return withUnitOfWork((repos, conn) => {
        const dbc = conn || repos.tasks._getDb();
        const clauses = ['owner_id = ?'];
        const params = [ownerId];
        if (typeof status === 'string' && status) {
            clauses.push('status = ?');
            params.push(status);
        }
        const tasks = dbc.prepare(`
            SELECT task_id, title, goal, status, priority, workspace_id, metadata_json, created_at, updated_at
            FROM tasks WHERE ${clauses.join(' AND ')}
            ORDER BY updated_at DESC, task_id ASC LIMIT ?
        `).all(...params, size);
        if (!tasks.length) return { tasks: [] };
        const ids = tasks.map((t) => t.task_id);
        const marks = ids.map(() => '?').join(',');
        const dispatches = dbc.prepare(
            `SELECT * FROM worker_dispatches WHERE task_id IN (${marks}) ORDER BY created_at DESC`
        ).all(...ids);
        const queues = dbc.prepare(
            `SELECT * FROM task_queue WHERE task_id IN (${marks}) ORDER BY queue_id DESC`
        ).all(...ids);
        const runs = dbc.prepare(
            `SELECT * FROM task_runs WHERE task_id IN (${marks}) ORDER BY started_at DESC`
        ).all(...ids);
        const checkpoints = dbc.prepare(
            `SELECT checkpoint_id, task_id, status, version, updated_at FROM agent_checkpoints
             WHERE task_id IN (${marks}) ORDER BY updated_at DESC`
        ).all(...ids);
        const workers = dbc.prepare(
            'SELECT worker_id, name, status, current_version FROM workers WHERE owner_id = ?'
        ).all(ownerId);

        const dispatchByTask = new Map();
        for (const row of dispatches) {
            if (!dispatchByTask.has(row.task_id)) dispatchByTask.set(row.task_id, row);
        }
        const queueByTask = new Map();
        for (const row of queues) {
            if (!queueByTask.has(row.task_id)) queueByTask.set(row.task_id, row);
        }
        const runByTask = lastByTask(runs, 'task_id', (a, b) => compareIso(a.started_at, b.started_at));
        const checkpointByTask = lastByTask(checkpoints, 'task_id', (a, b) => compareIso(a.updated_at, b.updated_at));
        const workerById = new Map(workers.map((w) => [w.worker_id, w]));

        return {
            tasks: tasks.map((task) => {
                const metadata = parseJson(task.metadata_json, {});
                const dispatch = dispatchByTask.get(task.task_id) || null;
                const queue = queueByTask.get(task.task_id) || null;
                const run = runByTask.get(task.task_id) || null;
                const checkpoint = checkpointByTask.get(task.task_id) || null;
                const reason = dispatch ? parseJson(dispatch.reason_json, {}) : {};
                const workerRow = dispatch ? workerById.get(dispatch.worker_id) : null;
                return {
                    taskId: task.task_id,
                    title: task.title,
                    goal: task.goal,
                    status: task.status,
                    priority: task.priority,
                    workspaceId: task.workspace_id || null,
                    conversationId: metadata.conversationId || null,
                    createdAt: task.created_at,
                    updatedAt: task.updated_at,
                    worker: dispatch ? {
                        workerId: dispatch.worker_id,
                        name: workerRow ? workerRow.name : null,
                        status: workerRow ? workerRow.status : null,
                        version: dispatch.worker_version
                    } : null,
                    model: dispatch ? dispatch.model || null : null,
                    modelProfile: dispatch ? dispatch.model_profile || null : null,
                    provider: dispatch ? dispatch.provider || null : null,
                    selection: metadata.workerSelection || reason.selection || { mode: 'auto', workerId: null },
                    dispatch: dispatch ? {
                        dispatchId: dispatch.dispatch_id,
                        status: dispatch.status,
                        reason,
                        createdAt: dispatch.created_at
                    } : null,
                    queue: queue ? {
                        queueId: queue.queue_id, status: queue.status,
                        attempts: queue.attempts, maxAttempts: queue.max_attempts
                    } : null,
                    run: run ? {
                        runId: run.run_id, status: run.status, attempt: run.attempt_number
                    } : null,
                    checkpoint: checkpoint ? {
                        checkpointId: checkpoint.checkpoint_id, status: checkpoint.status, version: checkpoint.version
                    } : null
                };
            })
        };
    }, { db });
}

function buildWorkerSnapshot({ db = null, ownerId } = {}) {
    requireOwner(ownerId);
    return withUnitOfWork((repos, conn) => {
        const dbc = conn || repos.tasks._getDb();
        const workers = dbc.prepare('SELECT * FROM workers WHERE owner_id = ? ORDER BY name ASC').all(ownerId);
        const recent = dbc.prepare(`
            SELECT dispatch_id, task_id, worker_id, model, status, created_at
            FROM worker_dispatches WHERE owner_id = ? ORDER BY created_at DESC LIMIT 10
        `).all(ownerId);
        return {
            workers: workers.map((w) => ({
                workerId: w.worker_id, name: w.name, status: w.status,
                runtime: w.runtime, version: w.current_version,
                capabilities: parseJson(w.capabilities_json, []),
                taskTypes: parseJson(w.task_types_json, [])
            })),
            recentDispatches: recent.map((d) => ({
                dispatchId: d.dispatch_id, taskId: d.task_id, workerId: d.worker_id,
                model: d.model, status: d.status, createdAt: d.created_at
            }))
        };
    }, { db });
}

function buildQueueSnapshot({ db = null, ownerId } = {}) {
    requireOwner(ownerId);
    return withUnitOfWork((repos) => {
        const queue = repos.engine.queue.listActiveForOwner(ownerId);
        return {
            queue: queue.map((q) => ({
                queueId: q.queueId, taskId: q.taskId, status: q.status,
                priority: q.priority, attempts: q.attempts, maxAttempts: q.maxAttempts,
                leaseOwner: q.leaseOwner, leaseExpiresAt: q.leaseExpiresAt
            }))
        };
    }, { db });
}

function truncate(value, max) {
    const text = String(value === null || value === undefined ? '' : value);
    return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

function renderTaskStatus(snapshot) {
    const lines = [];
    lines.push(`Task ${snapshot.taskId}`);
    lines.push(`狀態：${snapshot.status}｜${truncate(snapshot.title, 80)}`);
    if (snapshot.workerId) lines.push(`Worker：${snapshot.workerId}${snapshot.workerVersion ? ` v${snapshot.workerVersion}` : ''}`);
    if (snapshot.modelProfile) lines.push(`Model Profile：${snapshot.modelProfile}`);
    else if (snapshot.model) lines.push(`Model：${snapshot.model}（未登錄 Profile）`);
    if (snapshot.dispatch) {
        const d = snapshot.dispatch;
        lines.push(`Orchestrator：${d.status}${d.reason && d.reason.nextAction ? ` → ${d.reason.nextAction}` : ''}`);
    }
    if (snapshot.queue) lines.push(`Queue：${snapshot.queue.status}（${snapshot.queue.attempts}/${snapshot.queue.maxAttempts} 次）`);
    if (snapshot.resourceLease) lines.push(`資源租約：${snapshot.resourceLease.resourceKey}（至 ${snapshot.resourceLease.expiresAt || 'TTL'}）`);
    else lines.push('資源租約：目前無持有');
    if (snapshot.run) lines.push(`Run：${snapshot.run.status}（第 ${snapshot.run.attempt} 次）`);
    if (snapshot.session) lines.push(`Session：${snapshot.session.status}`);
    if (snapshot.checkpoint) lines.push(`Checkpoint：${snapshot.checkpoint.status} v${snapshot.checkpoint.version}`);
    if (snapshot.handoff) lines.push(`Handoff：${snapshot.handoff.status}`);
    if (snapshot.resultSummary) lines.push(`結果：${truncate(snapshot.resultSummary, 500)}`);
    if (snapshot.artifacts && snapshot.artifacts.length) {
        lines.push(`產出檔案：${snapshot.artifacts.length}`);
        for (const item of snapshot.artifacts.slice(0, 5)) lines.push(`• ${item.relPath}（${item.sizeBytes} bytes）`);
    }
    if (snapshot.errorSummary) lines.push(`錯誤：${truncate(snapshot.errorSummary, 300)}`);
    if (snapshot.run && snapshot.run.failureReason) lines.push(`失敗原因：${truncate(snapshot.run.failureReason, 200)}`);
    lines.push('（模型僅顯示 Profile 選擇，不表示已載入或已推論）');
    return truncate(lines.join('\n'), 1900);
}

function renderWorkers(snapshot) {
    if (!snapshot.workers.length) return '尚無已註冊 Worker。';
    const lines = ['Workers：'];
    for (const w of snapshot.workers.slice(0, 10)) {
        lines.push(`• ${w.name}（${w.status}）runtime=${w.runtime} v${w.version}・任務=${w.taskTypes.join(',') || '-'}`);
    }
    if (snapshot.recentDispatches.length) {
        lines.push('最近派遣：');
        for (const d of snapshot.recentDispatches.slice(0, 5)) {
            lines.push(`• ${d.taskId} → ${d.workerId} / ${d.model || '未選模型'}（${d.status}）`);
        }
    }
    return truncate(lines.join('\n'), 1900);
}

function renderQueue(snapshot) {
    if (!snapshot.queue.length) return 'Queue 目前沒有 active 項目。';
    const lines = ['Queue：'];
    for (const q of snapshot.queue.slice(0, 10)) {
        lines.push(`• #${q.queueId} ${q.taskId}｜${q.status}｜priority ${q.priority}｜${q.attempts}/${q.maxAttempts}`);
    }
    return truncate(lines.join('\n'), 1900);
}

module.exports = {
    buildTaskSnapshot,
    buildTaskOverview,
    buildWorkerSnapshot,
    buildQueueSnapshot,
    renderTaskStatus,
    renderWorkers,
    renderQueue,
    parseJson,
    truncate
};
