/**
 * Today AI P2.1 HTTP dispatch → Task Execution Engine (feature flagged)
 *
 * Modes (`TASK_ENGINE_DISPATCH`):
 *   off    (default) — legacy path only; nothing here touches durable state.
 *   shadow           — compare what the engine *would* do against the legacy
 *                      state and record the comparison; no run is started and no
 *                      queue row is claimed, so shadow mode can never execute a
 *                      task twice.
 *   on               — enqueue and drain through the engine. The legacy path must
 *                      check `deduped` before doing its own dispatch.
 *
 * Safety:
 * - Dedupe is checked before every mode: an active `task_queue` row means this
 *   Task is already owned by the engine, so the legacy dispatcher must skip it.
 * - Fallback to legacy is only offered when the engine failed *before* claiming
 *   a queue row (`fallbackSafe: true`). Once claimed, falling back would risk a
 *   duplicate execution.
 */

const { conflictError, notFoundError, validationError } = require('../domainErrors');
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
const { nextTaskStates, taskIsTerminal } = require('./taskStateMachine');
const { ExecutionQueue } = require('./executionQueue');
const { TaskExecutionEngine } = require('./taskExecutionEngine');

const MODES = ['off', 'shadow', 'on'];

function modeFromEnv(env = process.env) {
    const raw = String((env && env.TASK_ENGINE_DISPATCH) || 'off').trim().toLowerCase();
    return MODES.includes(raw) ? raw : 'off';
}

class EngineDispatch {
    constructor({ db = null, engine = null, mode = null, queue = null, logger = console } = {}) {
        this.db = db;
        this.engine = engine || new TaskExecutionEngine({
            db,
            workerId: 'http_engine_worker',
            // Optional `provider:model` profile id; without it the engine keeps its
            // explicit fallback context limit instead of guessing from VRAM.
            modelProfile: (process.env && process.env.TASK_ENGINE_MODEL_PROFILE) || null
        });
        this.queue = queue || new ExecutionQueue({ db });
        this.mode = MODES.includes(mode) ? mode : modeFromEnv();
        this.logger = logger;
    }

    static default() {
        return new EngineDispatch({});
    }

    /** Read-only view of the engine's decision for one Task. */
    compare(taskId, ownerId) {
        return withUnitOfWork((repos) => {
            const task = repos.tasks.getByOwner(taskId, ownerId);
            if (!task) throw notFoundError(`task ${taskId} does not exist`);
            const active = repos.engine.queue.getActiveForTask(taskId);
            const checkpoint = repos.agentCheckpoints.listByOwner(ownerId, { limit: 200 })
                .find(row => row.taskId === taskId) || null;
            const runs = repos.runs.listByTask(taskId);
            const latestRun = runs.length ? runs[runs.length - 1] : null;

            return {
                taskId,
                legacy: {
                    status: task.status,
                    runs: runs.length,
                    latestRunId: latestRun ? latestRun.runId : null,
                    latestRunStatus: latestRun ? latestRun.status : null,
                    checkpointId: task.metadata ? task.metadata.checkpointId || null : null
                },
                engine: {
                    planOwned: !!((task.planId || (task.metadata && task.metadata.planId))
                        && (task.executionId || (task.metadata && task.metadata.executionId))),
                    queueStatus: active ? active.status : null,
                    queueId: active ? active.queueId : null,
                    attempts: active ? active.attempts : 0,
                    terminal: taskIsTerminal(task.status),
                    nextStates: nextTaskStates(task.status),
                    resumableCheckpointId: checkpoint ? checkpoint.checkpointId : null,
                    resumable: !!(checkpoint && checkpoint.state && Array.isArray(checkpoint.state.remainingWork)),
                    runtime: task.metadata && task.metadata.runtime ? task.metadata.runtime : null
                }
            };
        }, { db: this.db });
    }

    async dispatch({ taskId, ownerId, wait = false, workerId = null, timeoutMs = null } = {}) {
        if (!taskId) throw validationError('taskId is required');
        if (!ownerId) throw validationError('ownerId is required');

        const state = withUnitOfWork((repos) => {
            const task = repos.tasks.getByOwner(taskId, ownerId);
            if (!task) throw notFoundError(`task ${taskId} does not exist`);
            const active = repos.engine.queue.getActiveForTask(taskId);
            return { task, active };
        }, { db: this.db });

        if (this.mode === 'off') {
            return { engine: false, mode: 'off', reason: 'engine_dispatch_disabled' };
        }

        if (state.active) {
            return {
                engine: true,
                mode: this.mode,
                deduped: true,
                queueId: state.active.queueId,
                queueStatus: state.active.status,
                reason: 'task_already_queued'
            };
        }

        // Plan executions are owned by `BackgroundExecutionWorker` (with its own
        // durable queue and lease). Dispatching them here as well would be a
        // second executor for one Task, so ownership stays with the legacy
        // background path and no engine row is created.
        const planId = state.task.planId || (state.task.metadata && state.task.metadata.planId) || null;
        const executionId = state.task.executionId
            || (state.task.metadata && state.task.metadata.executionId) || null;
        if (planId && executionId) {
            return {
                engine: false,
                mode: this.mode,
                fallbackSafe: true,
                delegatedTo: 'background_execution',
                reason: 'task_owned_by_plan_execution',
                planId,
                executionId
            };
        }

        if (taskIsTerminal(state.task.status)) {
            throw conflictError(`task is ${state.task.status} and cannot be dispatched`);
        }

        if (this.mode === 'shadow') {
            const comparison = this.compare(taskId, ownerId);
            withUnitOfWork((repos) => {
                const ordinal = repos.events.countByTaskAndType(taskId, 'engine_shadow_compared');
                repos.events.append({
                    taskId,
                    eventType: 'engine_shadow_compared',
                    payload: {
                        legacyStatus: comparison.legacy.status,
                        engineQueueStatus: comparison.engine.queueStatus,
                        resumable: comparison.engine.resumable,
                        nextStates: comparison.engine.nextStates
                    }
                });
                return ordinal;
            }, { db: this.db });
            return { engine: false, mode: 'shadow', comparison, deduped: false };
        }

        // mode === 'on'
        let queued;
        try {
            queued = this.queue.enqueue({ taskId, ownerId, priority: 5, maxAttempts: 3 });
        } catch (err) {
            // Safe fallback: nothing was claimed, so the legacy dispatcher may run.
            return {
                engine: false,
                mode: 'on',
                fallbackSafe: true,
                error: { code: err.code || 'QUEUE_ERROR', message: err.message }
            };
        }

        if (wait) {
            const result = await this.engine.runOnce({ workerId: workerId || 'http_engine_worker', timeoutMs });
            return { engine: true, mode: 'on', queued: queued.entry, executed: result };
        }

        // Fire-and-forget drain: the queue row is durable, so a crash before the
        // drain still leaves the Task recoverable on the next boot.
        setImmediate(() => {
            this.engine.runOnce({ workerId: workerId || 'http_engine_worker', timeoutMs })
                .catch((err) => this.logger && this.logger.error && this.logger.error('[EngineDispatch] drain failed:', err && err.message));
        });
        return { engine: true, mode: 'on', queued: queued.entry, executed: null };
    }
}

module.exports = { EngineDispatch, MODES, modeFromEnv };
