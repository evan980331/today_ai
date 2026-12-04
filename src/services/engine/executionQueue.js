/**
 * Today AI P2 Execution Queue
 *
 * SQLite is the queue. Nothing is held only in memory, so a process restart
 * reloads the exact same waiting/leased rows.
 *
 * Guarantees:
 * - One active row per Task (partial unique index) → no duplicate execution.
 * - Claims use an atomic conditional UPDATE → two workers cannot claim one row.
 * - Leases expire; `reapExpired` returns a crashed worker's row to `waiting`.
 * - Dependencies are checked at claim time: a Task whose `task_dependencies`
 *   are not all `completed` is skipped, not failed.
 * - Priority is explicit (higher wins), ties are FIFO by queue_id.
 */

const { validationError, notFoundError, asPersistenceError } = require('../domainErrors');
const { withUnitOfWork, appendEventAndOutbox } = require('../../db/sqliteUnitOfWork');

class ExecutionQueue {
    constructor({ db = null, defaultLeaseMs = 30000 } = {}) {
        this.db = db;
        this.defaultLeaseMs = defaultLeaseMs;
    }

    static default() {
        return new ExecutionQueue();
    }

    _uow(fn) {
        try {
            return withUnitOfWork(fn, { db: this.db });
        } catch (err) {
            throw asPersistenceError(err, 'queue operation');
        }
    }

    enqueue({
        taskId, ownerId, priority = 1, maxAttempts = 3, availableAt = null
    } = {}) {
        if (!taskId) throw validationError('taskId is required to enqueue');
        if (!ownerId) throw validationError('ownerId is required to enqueue');
        if (!Number.isInteger(priority)) throw validationError('priority must be an integer');
        if (!Number.isInteger(maxAttempts) || maxAttempts < 1) {
            throw validationError('maxAttempts must be a positive integer');
        }
        return this._uow((repos) => {
            const task = repos.tasks.getById(taskId);
            if (!task) throw notFoundError(`task ${taskId} does not exist`);
            if (task.ownerId !== ownerId) throw notFoundError(`task ${taskId} does not exist`);

            const out = repos.engine.queue.enqueue({ taskId, ownerId, priority, maxAttempts, availableAt });
            if (out.created) {
                appendEventAndOutbox(repos, {
                    taskId,
                    eventType: 'task_queued',
                    entityType: 'queue',
                    entityId: String(out.entry.queueId),
                    payload: {
                        queueId: out.entry.queueId,
                        priority,
                        maxAttempts,
                        availableAt: out.entry.availableAt
                    },
                    operation: 'INSERT',
                    ordinal: repos.events.countByTaskAndType(taskId, 'task_queued')
                });
            }
            return out;
        });
    }

    /**
     * Claim the next dispatchable row. Dependencies are resolved first so a
     * blocked parent can never be executed out of order.
     */
    claimNext({ workerId, leaseMs = null, now = new Date(), respectDependencies = true, taskId = null } = {}) {
        if (!workerId) throw validationError('workerId is required to claim');
        const lease = Number.isInteger(leaseMs) && leaseMs > 0 ? leaseMs : this.defaultLeaseMs;
        return this._uow((repos) => {
            const ready = repos.engine.queue.listByStatus('waiting', { limit: 200 })
                .concat(repos.engine.queue.listByStatus('ready', { limit: 200 }));
            const eligible = ready
                .filter(row => !taskId || row.taskId === taskId)
                .filter(row => new Date(row.availableAt).getTime() <= now.getTime())
                .filter(row => !respectDependencies || repos.engine.queue.areDependenciesCompleted(row.taskId));

            if (eligible.length === 0) return null;

            const claimed = repos.engine.queue.claimNext({
                workerId,
                leaseMs: lease,
                now,
                taskId,
                eligibleTaskIds: eligible.map(r => r.taskId)
            });
            if (!claimed) return null;

            appendEventAndOutbox(repos, {
                taskId: claimed.taskId,
                eventType: 'task_leased',
                entityType: 'queue',
                entityId: String(claimed.queueId),
                payload: {
                    queueId: claimed.queueId,
                    workerId,
                    attempt: claimed.attempts,
                    maxAttempts: claimed.maxAttempts,
                    leaseExpiresAt: claimed.leaseExpiresAt
                },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(claimed.taskId, 'task_leased')
            });
            return claimed;
        });
    }

    heartbeat(queueId, { workerId, leaseMs = null } = {}) {
        const lease = Number.isInteger(leaseMs) && leaseMs > 0 ? leaseMs : this.defaultLeaseMs;
        return this._uow((repos) => {
            const updated = repos.engine.queue.heartbeat(queueId, { workerId, leaseMs: lease });
            if (!updated) throw notFoundError(`queue row ${queueId} is not leased by ${workerId}`);
            return updated;
        });
    }

    complete(queueId, { workerId = null } = {}) {
        return this._uow((repos) => {
            const row = repos.engine.queue.complete(queueId, { workerId });
            if (!row) throw notFoundError(`queue row ${queueId} cannot be completed`);
            appendEventAndOutbox(repos, {
                taskId: row.taskId,
                eventType: 'task_queue_completed',
                entityType: 'queue',
                entityId: String(queueId),
                payload: { queueId, workerId, attempts: row.attempts },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(row.taskId, 'task_queue_completed')
            });
            return row;
        });
    }

    fail(queueId, { error = null, retryable = true, backoffMs = 1000, now = new Date() } = {}) {
        return this._uow((repos) => {
            const row = repos.engine.queue.fail(queueId, { error, retryable, backoffMs, now });
            if (!row) throw notFoundError(`queue row ${queueId} cannot be failed`);
            appendEventAndOutbox(repos, {
                taskId: row.taskId,
                eventType: row.status === 'waiting' ? 'task_retry_scheduled' : 'task_queue_failed',
                entityType: 'queue',
                entityId: String(queueId),
                payload: {
                    queueId,
                    status: row.status,
                    attempts: row.attempts,
                    maxAttempts: row.maxAttempts,
                    error,
                    availableAt: row.availableAt
                },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(
                    row.taskId, row.status === 'waiting' ? 'task_retry_scheduled' : 'task_queue_failed'
                )
            });
            return row;
        });
    }

    cancel(queueId, { reason = 'cancelled' } = {}) {
        return this._uow((repos) => {
            const row = repos.engine.queue.cancel(queueId, { reason });
            if (!row) throw notFoundError(`queue row ${queueId} cannot be cancelled`);
            appendEventAndOutbox(repos, {
                taskId: row.taskId,
                eventType: 'task_queue_cancelled',
                entityType: 'queue',
                entityId: String(queueId),
                payload: { queueId, reason },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(row.taskId, 'task_queue_cancelled')
            });
            return row;
        });
    }

    /** Return every expired lease to the queue (crashed worker recovery). */
    reapExpired({ now = new Date() } = {}) {
        return this._uow((repos) => {
            const requeued = repos.engine.queue.reapExpired({ now });
            for (const row of requeued) {
                appendEventAndOutbox(repos, {
                    taskId: row.taskId,
                    eventType: 'queue_lease_reclaimed',
                    entityType: 'queue',
                    entityId: String(row.queueId),
                    payload: {
                        queueId: row.queueId,
                        status: row.status,
                        attempts: row.attempts,
                        maxAttempts: row.maxAttempts
                    },
                    operation: 'UPDATE',
                    ordinal: repos.events.countByTaskAndType(row.taskId, 'queue_lease_reclaimed')
                });
            }
            return requeued;
        });
    }

    getActive(queueId) {
        return this._uow((repos) => repos.engine.queue.getById(queueId));
    }

    listForOwner(ownerId) {
        return this._uow((repos) => repos.engine.queue.listActiveForOwner(ownerId));
    }

    stats() {
        return this._uow((repos) => {
            const out = {};
            for (const status of ['waiting', 'ready', 'leased', 'completed', 'failed', 'cancelled']) {
                out[status] = repos.engine.queue.listByStatus(status, { limit: 1000 }).length;
            }
            return out;
        });
    }
}

module.exports = { ExecutionQueue };
