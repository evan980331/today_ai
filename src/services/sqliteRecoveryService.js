/**
 * Today AI SQLite Startup Recovery & Resume (P1.5)
 *
 * Recovery is idempotent and conservative:
 * 1. Every `task_runs` row still marked `running` is closed as `failed` with
 *    failure_reason = interrupted_by_restart (an attempt that lost its process
 *    is never silently "still running").
 * 2. Every Task still in the coarse `running` state is moved to `blocked` with
 *    an explicit reason and an auditable `recovery_blocked` event.
 * 3. Each interrupted Task gets a resumability decision, recorded in
 *    `task_events` (`recovery_assessed`) so the decision is auditable rather
 *    than implied.
 *
 * Resume boundary (honest limitation): the OpenCode/CLI runtime cannot resume
 * mid-stream. A resume therefore starts a NEW TaskRun attempt that carries the
 * previous attempt's id and failure reason in its events, and re-executes the
 * task at run granularity. Completed runs are never re-executed and existing
 * checkpoints are never overwritten.
 *
 * Resume is two-phase: a read-only preflight decides resumability, and a
 * refusal is written in its own transaction BEFORE the error is thrown. A throw
 * inside one transaction would otherwise roll back the very audit record that
 * explains why the resume was refused.
 */

const fs = require('fs');
const { withUnitOfWork, appendEventAndOutbox } = require('../db/sqliteUnitOfWork');
const { recoveryError, conflictError, asPersistenceError } = require('./domainErrors');

const INTERRUPTED_REASON = 'interrupted_by_restart';

/**
 * Accept both calling conventions: `fn(db)` (P1 API) and `fn({ db })`.
 * Keeps existing callers/tests working after the options-object change.
 */
function resolveDb(arg) {
    if (!arg) return { db: null };
    if (typeof arg === 'object' && typeof arg.prepare === 'function') return { db: arg };
    return { db: arg.db || null };
}

function assessResumability(repos, task) {
    if (!task.workspaceId) {
        return { resumable: true, reason: null };
    }
    const workspace = repos.workspaces.getById(task.workspaceId);
    if (!workspace) {
        return { resumable: false, reason: 'workspace_record_missing' };
    }
    if (!fs.existsSync(workspace.rootPath)) {
        return { resumable: false, reason: 'workspace_path_missing' };
    }
    return { resumable: true, reason: null };
}

/**
 * Scan-and-mark pass. Safe to run on every startup and safe to repeat.
 */
function recoverInterruptedSqliteTasks(options = {}) {
    const { db } = resolveDb(options);
    try {
        return withUnitOfWork((repos) => {
            const summary = {
                scanned: 0,
                interruptedRuns: 0,
                markedBlocked: 0,
                resumable: [],
                nonResumable: [],
                pausedCheckpoints: 0,
                scannedAt: new Date().toISOString()
            };

            // 1. Close orphaned runs.
            const runningRuns = repos.runs.listByStatus('running');
            for (const run of runningRuns) {
                const updated = repos.runs.transition(run.runId, 'failed', {
                    expectedStatuses: ['running'],
                    failureReason: INTERRUPTED_REASON
                });
                if (!updated) continue;
                summary.interruptedRuns++;

                appendEventAndOutbox(repos, {
                    taskId: run.taskId,
                    runId: run.runId,
                    eventType: 'task_run_interrupted',
                    payload: {
                        runId: run.runId,
                        attemptNumber: run.attemptNumber,
                        reason: INTERRUPTED_REASON
                    },
                    operation: 'UPDATE',
                    ordinal: repos.events.countByTaskAndType(run.taskId, 'task_run_interrupted')
                });
            }

            // 2. Move interrupted Tasks to blocked and record the decision.
            const runningTasks = repos.tasks.list({ status: 'running' });
            for (const task of runningTasks) {
                summary.scanned++;

                const moved = repos.tasks.updateCas({
                    taskId: task.taskId,
                    ownerId: task.ownerId,
                    expected: { expectedStatus: 'running' },
                    patch: {
                        status: 'blocked',
                        errorSummary: 'Interrupted by server restart; recovery requires an explicit resume'
                    }
                });
                if (moved.missing || moved.conflict) continue;
                summary.markedBlocked++;

                // A checkpoint that claimed "running" no longer has a live
                // process behind it: pause it so a resume starts from a known
                // state instead of believing an attempt is still active.
                summary.pausedCheckpoints += repos.checkpoints.pauseRunningForTask(task.taskId);

                appendEventAndOutbox(repos, {
                    taskId: task.taskId,
                    eventType: 'recovery_blocked',
                    payload: {
                        reason: INTERRUPTED_REASON,
                        previousStatus: 'running',
                        interruptedRuns: summary.interruptedRuns
                    },
                    operation: 'UPDATE',
                    ordinal: repos.events.countByTaskAndType(task.taskId, 'recovery_blocked')
                });

                const assessment = assessResumability(repos, task);
                const entry = { taskId: task.taskId, ownerId: task.ownerId, reason: assessment.reason };
                if (assessment.resumable) summary.resumable.push(entry);
                else summary.nonResumable.push(entry);

                appendEventAndOutbox(repos, {
                    taskId: task.taskId,
                    eventType: 'recovery_assessed',
                    payload: {
                        resumable: assessment.resumable,
                        reason: assessment.reason,
                        workspaceId: task.workspaceId || null
                    },
                    operation: 'UPDATE',
                    ordinal: repos.events.countByTaskAndType(task.taskId, 'recovery_assessed')
                });
            }

            return summary;
        }, { db });
    } catch (err) {
        throw asPersistenceError(err, 'sqlite recovery');
    }
}

/** Read-only resume preflight. Returns { ok } or { error, reason, task }. */
function preflightResume(repos, taskId, ownerId) {
    const task = repos.tasks.getByOwner(taskId, ownerId);
    if (!task) return { error: 'not_found' };
    if (task.status === 'running') return { error: 'already_running', task };
    if (task.status !== 'blocked') return { error: 'not_blocked', task, reason: `status_${task.status}` };

    const assessment = assessResumability(repos, task);
    if (!assessment.resumable) return { error: 'not_resumable', task, reason: assessment.reason };

    const runs = repos.runs.listByTask(task.taskId);
    if (runs.length === 0) return { error: 'no_attempt', task, reason: 'no_execution_attempt' };
    const previous = runs[runs.length - 1];
    if (previous.status === 'running') return { error: 'previous_running', task, reason: 'previous_attempt_running' };
    return { ok: true, task, previous };
}

function recordRefusal(decision, { db }) {
    if (!decision.task) return;
    try {
        withUnitOfWork((repos) => {
            appendEventAndOutbox(repos, {
                taskId: decision.task.taskId,
                eventType: 'recovery_resume_refused',
                payload: {
                    reason: decision.reason || decision.error,
                    workspaceId: decision.task.workspaceId || null
                },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(decision.task.taskId, 'recovery_resume_refused')
            });
        }, { db });
    } catch (err) {
        throw asPersistenceError(err, 'resume refusal audit');
    }
}

function refusalError(decision) {
    if (decision.error === 'not_found') return recoveryError(`task not found for this owner`);
    if (decision.error === 'no_attempt') return recoveryError('task has no execution attempt to resume');
    if (decision.error === 'not_resumable') return recoveryError(`task cannot be resumed: ${decision.reason}`);
    if (decision.error === 'already_running') return conflictError('task is already running; refusing to resume');
    if (decision.error === 'previous_running') return conflictError('previous attempt is still marked running; run recovery first');
    return conflictError(`task in status ${decision.task ? decision.task.status : 'unknown'} cannot be resumed`);
}

/**
 * Explicit resume of one interrupted Task.
 *
 * Creates a fresh attempt (attempt_number + 1) and re-links it to a Session.
 * Fails loudly when the task is not in a resumable state, when its workspace is
 * gone, or when no prior attempt exists.
 */
function resumeTask(options = {}) {
    const { taskId, ownerId, workerId = 'resume_worker' } = options;
    const { db } = resolveDb(options);
    if (!taskId) throw recoveryError('taskId is required to resume');
    if (!ownerId) throw recoveryError('ownerId is required to resume');

    try {
        const decision = withUnitOfWork((repos) => preflightResume(repos, taskId, ownerId), { db });
        if (!decision.ok) {
            recordRefusal(decision, { db });
            throw refusalError(decision);
        }

        return withUnitOfWork((repos) => {
            // Re-validate inside the write transaction: the preflight is not a
            // lock, so a concurrent writer must not be able to slip through.
            const fresh = preflightResume(repos, taskId, ownerId);
            if (!fresh.ok) throw refusalError(fresh);
            const { task, previous } = fresh;

            const session = repos.sessions.ensure({
                projectId: task.projectId,
                workspaceId: task.workspaceId,
                status: 'active'
            });

            const run = repos.runs.create({
                taskId: task.taskId,
                workspaceId: task.workspaceId,
                workerId
            });
            repos.sessions.attachRun(session.sessionId, run.runId, 'resumed');

            const moved = repos.tasks.updateCas({
                taskId: task.taskId,
                ownerId,
                expected: { expectedStatus: 'blocked' },
                patch: { status: 'running', errorSummary: null }
            });
            if (moved.missing || moved.conflict) {
                throw conflictError('task changed while being resumed');
            }

            appendEventAndOutbox(repos, {
                taskId: task.taskId,
                eventType: 'task_resumed',
                payload: {
                    previousRunId: previous.runId,
                    previousStatus: previous.status,
                    runId: run.runId,
                    attemptNumber: run.attemptNumber,
                    sessionId: session.sessionId,
                    workerId
                },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(task.taskId, 'task_resumed')
            });

            appendEventAndOutbox(repos, {
                taskId: task.taskId,
                runId: run.runId,
                eventType: 'task_run_started',
                payload: {
                    runId: run.runId,
                    attemptNumber: run.attemptNumber,
                    workerId,
                    resumedFrom: previous.runId,
                    sessionId: session.sessionId
                },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(task.taskId, 'task_run_started')
            });

            return {
                resumed: true,
                taskId: task.taskId,
                previousRunId: previous.runId,
                task: moved.record,
                run,
                session
            };
        }, { db });
    } catch (err) {
        throw asPersistenceError(err, 'task resume');
    }
}

/**
 * Owner-scoped list of tasks that recovery marked blocked (candidate resumes).
 */
function listRecoverableTasks(ownerId, options = {}) {
    const { db } = resolveDb(options);
    return withUnitOfWork((repos) => {
        return repos.tasks.listForOwner({ ownerId, status: 'blocked' }).map(task => {
            const runs = repos.runs.listByTask(task.taskId);
            const latest = runs.length ? runs[runs.length - 1] : null;
            const assessment = assessResumability(repos, task);
            return {
                taskId: task.taskId,
                status: task.status,
                latestRunId: latest ? latest.runId : null,
                latestRunStatus: latest ? latest.status : null,
                failureReason: latest ? latest.failureReason : null,
                resumable: assessment.resumable,
                reason: assessment.reason
            };
        });
    }, { db });
}

module.exports = {
    INTERRUPTED_REASON,
    recoverInterruptedSqliteTasks,
    // Backwards-compatible alias used by src/server.js
    recoverInterruptedTasks: recoverInterruptedSqliteTasks,
    resumeTask,
    listRecoverableTasks
};
