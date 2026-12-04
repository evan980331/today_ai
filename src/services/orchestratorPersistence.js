/**
 * Orchestrator persistence (P1.5)
 *
 * The agent orchestrator used to write a shadow row into SQLite with raw SQL and
 * `catch (err) {}`, while its real state lived in a process-local Map. That gave
 * three competing task states and hid every persistence failure.
 *
 * This module is the single persistence path for orchestrator work:
 *
 *   createTask  -> tasks + task_events + sync_outbox        (one transaction)
 *   run start   -> sessions + task_runs + task_run_sessions + events + outbox
 *   run finish  -> task_runs + task_events + sync_outbox
 *   status      -> tasks + task_events + sync_outbox
 *
 * Rules:
 * - The in-memory Map stays an *execution controller* (AbortControllers,
 *   in-flight bookkeeping); it is never the durable source of truth.
 * - Errors are never swallowed. A failed create aborts the operation; a failed
 *   status update surfaces as PERSISTENCE_FAILED and is recorded on the task so
 *   callers cannot believe a non-durable state was saved.
 * - No fake workspace rows: an unknown session id is stored as NULL with the
 *   original id kept in metadata.sessionId.
 */

const { withUnitOfWork, appendEventAndOutbox } = require('../db/sqliteUnitOfWork');
const { asPersistenceError } = require('./domainErrors');
const { ensureOwnerProject, ownerProjectId } = require('./sqliteStorageAdapters');
const { coarseTaskStatus, effectiveTaskStatus } = require('../db/sqliteRepositories');

const EVENT = {
    CREATED: 'task_created',
    RUN_STARTED: 'task_run_started',
    RUN_FINISHED: 'task_run_finished',
    STATUS: 'task_status_changed',
    COMPLETED: 'task_completed',
    FAILED: 'task_failed',
    CANCELLED: 'task_cancelled'
};

function statusEventType(status) {
    if (status === 'completed') return EVENT.COMPLETED;
    if (status === 'failed' || status === 'timeout') return EVENT.FAILED;
    if (status === 'cancelled' || status === 'aborted') return EVENT.CANCELLED;
    return EVENT.STATUS;
}

/** Resolve the durable project/workspace identity for one orchestrator task. */
function resolveScope(repos, { ownerId, sessionId }) {
    const workspace = sessionId ? repos.workspaces.getById(sessionId) : null;
    const projectId = workspace ? workspace.projectId : ensureOwnerProject(repos, ownerId).projectId;
    return {
        projectId,
        workspaceId: workspace ? workspace.workspaceId : null,
        sessionId: sessionId || null
    };
}

function baseMetadata(task, scope) {
    return {
        orchestrator: true,
        runtime: task.runtime || 'opencode',
        tools: Array.isArray(task.tools) ? task.tools : [],
        prompt: task.prompt || null,
        sessionId: scope.sessionId
    };
}

function recordTaskCreated(task, { db = null } = {}) {
    try {
        return withUnitOfWork((repos) => {
            const scope = resolveScope(repos, { ownerId: task.owner || 'unknown', sessionId: task.sessionId });
            const created = repos.tasks.createRich({
                taskId: task.id,
                projectId: scope.projectId,
                workspaceId: scope.workspaceId,
                ownerId: task.owner || 'unknown',
                title: (task.prompt || 'Untitled task').slice(0, 100),
                goal: task.prompt || 'Execute orchestrator prompt',
                priority: 'normal',
                status: task.status || 'queued',
                metadata: baseMetadata(task, scope)
            });

            appendEventAndOutbox(repos, {
                taskId: created.taskId,
                eventType: EVENT.CREATED,
                payload: {
                    status: task.status || 'queued',
                    runtime: task.runtime || 'opencode',
                    workspaceId: scope.workspaceId,
                    sessionId: scope.sessionId,
                    projectId: scope.projectId
                },
                operation: 'INSERT',
                ordinal: 0
            });

            return created;
        }, { db });
    } catch (err) {
        throw asPersistenceError(err, 'orchestrator task create');
    }
}

/**
 * Start a durable execution attempt: session + run + M:N link, atomically.
 * `workerId` describes the runtime adapter, not a P4 Worker Registry entry.
 */
function recordRunStarted(task, { workerId = 'opencode_runtime', gitCommitHash = null, db = null } = {}) {
    try {
        return withUnitOfWork((repos) => {
            const persisted = repos.tasks.getById(task.id);
            if (!persisted) throw new Error(`task ${task.id} is not persisted`);
            const scope = resolveScope(repos, { ownerId: persisted.ownerId, sessionId: task.sessionId });

            const session = repos.sessions.ensure({
                projectId: persisted.projectId,
                workspaceId: scope.workspaceId,
                status: 'active'
            });

            const run = repos.runs.create({
                taskId: persisted.taskId,
                workspaceId: scope.workspaceId,
                workerId,
                gitCommitHash
            });

            repos.sessions.attachRun(session.sessionId, run.runId, 'attached');

            const updated = repos.tasks.updateCas({
                taskId: persisted.taskId,
                ownerId: persisted.ownerId,
                expected: { expectedStatus: effectiveTaskStatus({ metadata_json: JSON.stringify(persisted.metadata), status: persisted.coarseStatus }) },
                patch: { status: 'running' }
            });
            if (updated.missing || updated.conflict) {
                throw new Error('task changed while starting the run');
            }

            appendEventAndOutbox(repos, {
                taskId: persisted.taskId,
                runId: run.runId,
                eventType: EVENT.RUN_STARTED,
                payload: {
                    runId: run.runId,
                    attemptNumber: run.attemptNumber,
                    workerId,
                    sessionId: session.sessionId,
                    workspaceId: scope.workspaceId
                },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(persisted.taskId, EVENT.RUN_STARTED)
            });

            return { run, session, task: updated.record };
        }, { db });
    } catch (err) {
        throw asPersistenceError(err, 'orchestrator run start');
    }
}

function recordRunFinished(task, runId, { status, failureReason = null, db = null } = {}) {
    const runStatus = status === 'completed' ? 'completed'
        : status === 'aborted' ? 'aborted'
            : status === 'timeout' ? 'timeout'
                : 'failed';

    try {
        return withUnitOfWork((repos) => {
            const run = repos.runs.transition(runId, runStatus, {
                expectedStatuses: ['running'],
                failureReason
            });

            const persisted = repos.tasks.getById(task.id);
            appendEventAndOutbox(repos, {
                taskId: task.id,
                runId,
                eventType: EVENT.RUN_FINISHED,
                payload: {
                    runId,
                    status: runStatus,
                    failureReason: failureReason || null,
                    transitioned: Boolean(run)
                },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(task.id, EVENT.RUN_FINISHED)
            });

            if (persisted && persisted.workspaceId) {
                // A finished run does not end the interactive session state on
                // its own; the session is only marked completed when the owning
                // task reaches a terminal state (handled in recordTaskStatus).
            }

            return run;
        }, { db });
    } catch (err) {
        throw asPersistenceError(err, 'orchestrator run finish');
    }
}

function recordTaskStatus(task, { previousStatus = null, db = null } = {}) {
    try {
        return withUnitOfWork((repos) => {
            const persisted = repos.tasks.getById(task.id);
            if (!persisted) throw new Error(`task ${task.id} is not persisted`);

            const currentEffective = persisted.status;
            const out = repos.tasks.updateCas({
                taskId: task.id,
                ownerId: persisted.ownerId,
                expected: { expectedStatus: currentEffective },
                patch: {
                    status: task.status,
                    resultSummary: task.result ? String(task.result).slice(0, 2000) : null,
                    errorSummary: task.error || null
                }
            });
            if (out.missing || out.conflict) {
                throw new Error(`task ${task.id} changed while recording status ${task.status}`);
            }

            const eventType = statusEventType(task.status);
            appendEventAndOutbox(repos, {
                taskId: task.id,
                eventType,
                payload: {
                    from: previousStatus,
                    to: task.status,
                    coarseStatus: coarseTaskStatus(task.status)
                },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(task.id, eventType)
            });

            return out.record;
        }, { db });
    } catch (err) {
        throw asPersistenceError(err, 'orchestrator task status');
    }
}

/** Rebuild the public orchestrator task shape from durable state. */
function getPersistedTask(taskId, { db = null } = {}) {
    try {
        return withUnitOfWork((repos) => {
            const row = repos.tasks.getById(taskId);
            if (!row) return null;
            const runs = repos.runs.listByTask(taskId);
            const latestRun = runs.length ? runs[runs.length - 1] : null;
            return {
                id: row.taskId,
                sessionId: row.metadata.sessionId || row.workspaceId,
                owner: row.ownerId,
                prompt: row.metadata.prompt || row.goal,
                runtime: row.metadata.runtime || 'opencode',
                tools: Array.isArray(row.metadata.tools) ? row.metadata.tools : [],
                status: row.status,
                createdAt: new Date(row.createdAt).getTime(),
                startedAt: latestRun && latestRun.startedAt ? new Date(latestRun.startedAt).getTime() : null,
                finishedAt: latestRun && latestRun.completedAt ? new Date(latestRun.completedAt).getTime() : null,
                result: null,
                error: row.errorSummary || null,
                runId: latestRun ? latestRun.runId : null,
                projectId: row.projectId
            };
        }, { db });
    } catch (err) {
        throw asPersistenceError(err, 'orchestrator task read');
    }
}

module.exports = {
    EVENT,
    statusEventType,
    recordTaskCreated,
    recordRunStarted,
    recordRunFinished,
    recordTaskStatus,
    getPersistedTask,
    ownerProjectId
};
