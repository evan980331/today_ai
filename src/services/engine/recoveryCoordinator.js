/**
 * Today AI P2 Recovery Coordinator
 *
 * Startup recovery is now state-machine driven, not guesswork:
 *
 * 1. Expired queue leases are returned to `waiting` (a dead worker never keeps a
 *    lease), and expired resource leases are released.
 * 2. Runs still marked `running` are closed as `failed`/interrupted and their
 *    Tasks become `blocked` (P1.5 scan, reused unchanged).
 * 3. Sessions left `active` without any live run are marked `interrupted` — the
 *    connection died, the work did not.
 * 4. Handoffs whose Task is already terminal are closed as `expired` so the
 *    pending list never grows stale.
 * 5. Each blocked Task is classified as `resumable` (a resumable checkpoint
 *    exists), `retryable` (a queue row is waiting) or `needs_human`.
 *
 * Resume stays honest: scheduling a resume enqueues the Task and leaves it
 * `blocked`; `TaskExecutionEngine` then opens a NEW attempt + session and passes
 * the checkpoint brief to the worker. No run is fabricated here, and a runtime
 * that cannot resume mid-stream is never claimed to have done so.
 */

const fs = require('fs');
const { withUnitOfWork, appendEventAndOutbox } = require('../../db/sqliteUnitOfWork');
const { asPersistenceError, notFoundError, conflictError, validationError } = require('../domainErrors');
const { recoverInterruptedSqliteTasks } = require('../sqliteRecoveryService');
const { isResumableCheckpoint, summarizeCheckpointForPrompt } = require('./checkpointState');
const { assertTaskTransition, taskIsTerminal } = require('./taskStateMachine');
const { ExecutionQueue } = require('./executionQueue');

class RecoveryCoordinator {
    constructor({
        db = null, queue = null, sessions = null, resources = null, engine = null
    } = {}) {
        this.db = db;
        this.queue = queue || new ExecutionQueue({ db });
        this.sessions = sessions || null;
        this.resources = resources || null;
        this.engine = engine || null;
    }

    static default() {
        return new RecoveryCoordinator();
    }

    _uow(fn) {
        try {
            return withUnitOfWork(fn, { db: this.db });
        } catch (err) {
            throw asPersistenceError(err, 'recovery transaction');
        }
    }

    /**
     * Idempotent startup pass. Safe to call on every boot and in every test.
     */
    recover({ now = new Date() } = {}) {
        const summary = {
            requeued: 0,
            interruptedRuns: 0,
            blockedTasks: 0,
            interruptedSessions: 0,
            expiredHandoffs: 0,
            expiredLeases: 0,
            resumable: [],
            retryable: [],
            needsHuman: [],
            at: now.toISOString()
        };

        // 1. Leases first: a crashed worker must not hold the queue.
        const requeued = this.queue.reapExpired({ now });
        summary.requeued = requeued.length;
        if (this.resources) summary.expiredLeases = this.resources.reclaimExpired({ now });

        // 2. P1.5 scan (runs/tasks/checkpoints) — unchanged semantics.
        const scan = recoverInterruptedSqliteTasks({ db: this.db });
        summary.interruptedRuns = scan.interruptedRuns;
        summary.blockedTasks = scan.markedBlocked;

        // 3. Sessions whose process is gone.
        summary.interruptedSessions = this._uow((repos) => {
            let count = 0;
            for (const session of repos.engine.sessionLifecycle.listByStatus('active', 500)) {
                const runs = repos.sessions.getRunsForSession(session.sessionId)
                    .filter(link => !link.detached_at);
                const live = runs.some(link => {
                    const run = repos.runs.getById(link.run_id);
                    return run && run.status === 'running';
                });
                if (live) continue;
                const moved = repos.engine.sessionLifecycle.transition(session.sessionId, 'interrupted', {
                    expectedStatuses: ['active'], reason: 'process_lost'
                });
                if (moved) count++;
            }
            return count;
        });

        // 4. Handoffs whose Task is finished cannot still be pending.
        summary.expiredHandoffs = this._uow((repos) => {
            let count = 0;
            for (const handoff of repos.engine.handoffs.listByStatus('pending', { limit: 500 })) {
                const task = repos.tasks.getById(handoff.taskId);
                if (!task || taskIsTerminal(task.status)) {
                    if (repos.engine.handoffs.complete(handoff.handoffId, {
                        status: 'expired', reason: task ? `task_${task.status}` : 'task_missing'
                    })) count++;
                }
            }
            return count;
        });

        // 5. Classify every blocked task so the caller knows what is possible.
        const blocked = this._uow((repos) => repos.tasks.list({ status: 'blocked' }));
        for (const task of blocked) {
            const checkpoint = this._uow((repos) => {
                const rows = repos.agentCheckpoints.listByOwner(task.ownerId, { limit: 200 });
                return rows.find(row => row.taskId === task.taskId) || null;
            });
            const queueRow = this._uow((repos) => repos.engine.queue.getActiveForTask(task.taskId));
            const workspace = task.workspaceId
                ? this._uow((repos) => repos.workspaces.getById(task.workspaceId))
                : null;
            const entry = {
                taskId: task.taskId,
                ownerId: task.ownerId,
                checkpointId: checkpoint ? checkpoint.checkpointId : null,
                queueStatus: queueRow ? queueRow.status : null
            };
            if (task.workspaceId && (!workspace || !fs.existsSync(workspace.rootPath))) {
                summary.needsHuman.push({ ...entry, reason: 'workspace_unavailable' });
            } else if (checkpoint && isResumableCheckpoint(checkpoint.state)) {
                summary.resumable.push(entry);
            } else if (queueRow && (queueRow.status === 'waiting' || queueRow.status === 'leased')) {
                summary.retryable.push(entry);
            } else {
                summary.needsHuman.push({ ...entry, reason: 'no_resumable_checkpoint' });
            }
        }

        return summary;
    }

    /**
     * Schedule a resume: validate, requeue, keep the Task `blocked` until the
     * engine claims it. `execute` optionally runs the engine immediately.
     */
    async resume({
        taskId, ownerId, priority = 5, maxAttempts = 3, execute = false, workerId = undefined, timeoutMs = null
    } = {}) {
        if (!taskId) throw validationError('taskId is required to resume');
        if (!ownerId) throw validationError('ownerId is required to resume');

        const prepared = this._uow((repos) => {
            const task = repos.tasks.getByOwner(taskId, ownerId);
            if (!task) throw notFoundError('task not found for this owner');
            if (task.status === 'running') throw conflictError('task is already running');
            if (taskIsTerminal(task.status)) throw conflictError(`task is ${task.status} and cannot be resumed`);
            assertTaskTransition(task.status, 'blocked');

            const checkpoint = repos.agentCheckpoints.listByOwner(ownerId, { limit: 200 })
                .find(row => row.taskId === task.taskId) || null;
            if (checkpoint && !isResumableCheckpoint(checkpoint.state)) {
                throw conflictError('latest checkpoint does not carry enough information to resume');
            }
            const workspace = task.workspaceId ? repos.workspaces.getById(task.workspaceId) : null;
            if (task.workspaceId && (!workspace || !fs.existsSync(workspace.rootPath))) {
                throw conflictError('workspace is unavailable; manual intervention required');
            }

            if (task.status !== 'blocked') {
                const moved = repos.tasks.updateCas({
                    taskId: task.taskId,
                    ownerId,
                    expected: { expectedStatus: task.status },
                    patch: { status: 'blocked', errorSummary: 'resume scheduled' }
                });
                if (moved.missing || moved.conflict) throw conflictError('task changed while scheduling resume');
            }

            appendEventAndOutbox(repos, {
                taskId: task.taskId,
                eventType: 'recovery_resume_scheduled',
                payload: {
                    checkpointId: checkpoint ? checkpoint.checkpointId : null,
                    checkpointVersion: checkpoint ? checkpoint.version : null,
                    previousStatus: task.status,
                    brief: checkpoint ? summarizeCheckpointForPrompt(checkpoint.state).slice(0, 2000) : null
                },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(task.taskId, 'recovery_resume_scheduled')
            });

            return {
                taskId: task.taskId,
                checkpointId: checkpoint ? checkpoint.checkpointId : null,
                brief: checkpoint ? summarizeCheckpointForPrompt(checkpoint.state) : null
            };
        });

        const queued = this.queue.enqueue({
            taskId: prepared.taskId, ownerId, priority, maxAttempts
        });

        if (execute && this.engine) {
            const result = await this.engine.runOnce({
                workerId: workerId || 'resume_worker', timeoutMs
            });
            return { ...prepared, queued: queued.entry, executed: result };
        }
        return { ...prepared, queued: queued.entry, executed: null };
    }
}

module.exports = { RecoveryCoordinator };
