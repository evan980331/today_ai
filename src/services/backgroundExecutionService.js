// P4-5-1 facade for waking, inspecting, cancelling, and recovering the
// single background worker. Persistent Plan rows are the source of truth.
//
// P4-6: executions admitted here are also placed on the persistent task
// queue (priority-ordered, leased). The queue never owns lifecycle — it
// only decides which execution the worker picks up next.
const { PlanService } = require('./planService');
const { TaskService } = require('./taskService');
const { PlanExecutionService } = require('./planExecutionService');
const { BackgroundExecutionWorker } = require('./backgroundExecutionWorker');
const { TaskQueueService } = require('./taskQueueService');

function backgroundError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

class BackgroundExecutionService {
    constructor({ plans = null, tasks = null, planExecution = null, worker = null, queue = null, now = () => Date.now() } = {}) {
        this.planExecution = planExecution || PlanExecutionService.default();
        this.plans = plans || this.planExecution.plans || PlanService.default();
        this.tasks = tasks || this.planExecution.tasks || TaskService.default();
        this.store = this.plans.store;
        this.now = now;
        this.queue = queue || new TaskQueueService({ plans: this.plans, tasks: this.tasks, now });
        this.worker = worker || new BackgroundExecutionWorker({
            plans: this.plans,
            tasks: this.tasks,
            planExecution: this.planExecution,
            queue: this.queue
        });
    }

    static default() {
        if (!sharedService) sharedService = new BackgroundExecutionService();
        return sharedService;
    }

    static setDefaultForTests(service) {
        sharedService = service || null;
    }

    // Wake is an in-memory scheduling hint ONLY — persistent state is the
    // source of truth (P4-5-2 §17 no silent loss). A wake failure must never
    // fail the operation or corrupt recovery: the execution stays queued and
    // the next recovery pass (or the worker's own scan) picks it up.
    _wakeSafely() {
        try {
            this.worker.wake();
            return true;
        } catch (error) {
            console.error('[BackgroundExecution] wake failed (execution stays recoverable):', error && error.message);
            return false;
        }
    }

    // P4.1: optional unified entry. It routes/preflights the Plan Task before
    // the worker runs, but never claims the Task itself; a routing failure is
    // recorded and must not break the existing Plan lifecycle.
    async _routePlanEntry(entry, { taskId, ownerId, phase }) {
        if (!entry || typeof entry.preparePlan !== 'function') return null;
        try {
            const result = await entry.preparePlan({ taskId, ownerId, phase });
            // `off` must be indistinguishable from the pre-P4.1 response.
            if (!result || result.mode === 'off') return null;
            return result;
        } catch (error) {
            console.error('[BackgroundExecution] entry routing failed:', error && error.message);
            return { routed: false, reason: 'entry_error' };
        }
    }

    async startBackgroundExecution({ planId, ownerId, entry = null } = {}) {
        const started = await this.planExecution.startPlanExecution({ planId, ownerId });
        await this.store.setWorkerQueued({
            planId: started.planId,
            ownerId,
            taskId: started.taskId,
            executionId: started.executionId
        }).catch(() => null);
        // P4-6: admit the execution to the persistent queue as well. A
        // queue failure never fails the start: the execution stays
        // recoverable through the legacy scan path.
        await this.queue.enqueueExecution({
            taskId: started.taskId,
            planId: started.planId,
            executionId: started.executionId,
            ownerId
        }).catch(() => null);
        const entryResult = await this._routePlanEntry(entry, {
            taskId: started.taskId, ownerId, phase: 'start'
        });
        this._wakeSafely();
        const state = await this.getExecutionState({ planId, ownerId });
        return entryResult ? { ...state, entry: entryResult } : state;
    }

    async getExecutionState({ planId, ownerId } = {}) {
        const { plan, task } = await this.planExecution._loadOwned(planId, ownerId);
        if (plan.executionId && task.executionId !== plan.executionId) {
            throw backgroundError(409, 'PLAN_EXECUTION_STALE', 'Task and Plan execution references differ');
        }
        const progress = await this.planExecution.getPlanProgress(planId, ownerId);
        return {
            ...progress,
            planStatus: plan.status,
            taskStatus: task.status,
            backgroundExecution: plan.backgroundExecution
        };
    }

    async resumeBackgroundExecution({ planId, ownerId, approval = null, entry = null } = {}) {
        // Resume goes through the P4-4 authority: it reconciles the paused
        // Step from persisted checkpoint/proposal state (or runs it under
        // explicit approval), then the background worker is re-enqueued for
        // any Steps that remain.
        const resumed = await this.planExecution.resumePlanExecution({ planId, ownerId, approval });
        if (resumed.status === 'executing') {
            await this.store.setWorkerQueued({
                planId, ownerId, taskId: resumed.taskId, executionId: resumed.executionId
            }).catch(() => null);
            // P4-6: re-admit after approval (idempotent per executionId;
            // a paused queue entry returns to runnable).
            await this.queue.enqueueExecution({
                taskId: resumed.taskId, planId, executionId: resumed.executionId, ownerId
            }).catch(() => null);
            const entryResult = await this._routePlanEntry(entry, {
                taskId: resumed.taskId, ownerId, phase: 'resume'
            });
            this._wakeSafely();
            const state = await this.getExecutionState({ planId, ownerId });
            return entryResult ? { ...state, entry: entryResult } : state;
        }
        return this.getExecutionState({ planId, ownerId });
    }

    async pauseBackgroundExecution({ planId, ownerId } = {}) {
        const progress = await this.planExecution.pausePlanExecution({ planId, ownerId });
        // P4-6: leave the runnable queue (unfenced owner intent wins over
        // any holder; the holder's next heartbeat fails closed).
        if (progress && progress.taskId) {
            await this.queue.pauseExecution({ taskId: progress.taskId, ownerId }).catch(() => null);
        }
        this._wakeSafely();
        return progress;
    }

    async cancelBackgroundExecution({ planId, ownerId } = {}) {
        await this.planExecution.cancelPlanExecution({ planId, ownerId });
        try {
            const state = await this.getExecutionState({ planId, ownerId }).catch(() => null);
            if (state && state.taskId) {
                await this.queue.cancelExecution({ taskId: state.taskId, ownerId }).catch(() => null);
            }
        } catch {}
        this._wakeSafely();
        return this.getExecutionState({ planId, ownerId });
    }

    async recoverInterruptedExecutions() {
        const candidates = await this.store.listWorkerCandidates();
        const result = { scanned: candidates.length, enqueued: 0, waitingForLease: 0, stale: 0 };
        for (const candidate of candidates) {
            let state;
            try {
                state = await this.planExecution._loadOwned(candidate.planId, candidate.ownerId);
            } catch {
                await this.store.markExecutionStale({ planId: candidate.planId, ownerId: candidate.ownerId, executionId: candidate.executionId });
                result.stale += 1;
                continue;
            }
            const { plan, task } = state;
            const consistent = plan.status === 'executing' && task.status === 'running' &&
                plan.executionId === candidate.executionId && task.executionId === candidate.executionId &&
                task.planId === plan.planId && plan.taskId === task.taskId && plan.ownerId === task.ownerId;
            if (!consistent) {
                await this.store.markExecutionStale({ planId: candidate.planId, ownerId: candidate.ownerId, executionId: candidate.executionId });
                result.stale += 1;
                continue;
            }
            const expiry = plan.backgroundExecution.leaseExpiresAt ? Date.parse(plan.backgroundExecution.leaseExpiresAt) : 0;
            if (plan.backgroundExecution.status === 'stale') continue;            if (plan.backgroundExecution.status === 'running' && expiry > this.now()) {
                this.worker.scheduleWake(expiry - this.now());
                result.waitingForLease += 1;
                continue;
            }
            const queued = await this.store.setWorkerQueued({
                planId: plan.planId,
                ownerId: task.ownerId,
                taskId: task.taskId,
                executionId: plan.executionId,
                now: this.now()
            });
            if (!queued) {
                result.waitingForLease += 1;
                continue;
            }
            result.enqueued += 1;
        }
        if (result.enqueued > 0) this._wakeSafely();
        return result;
    }

    async stop() {
        if (this.worker && typeof this.worker.stop === 'function') await this.worker.stop();
    }
}

let sharedService = null;
function resetSharedForTests() {
    sharedService = null;
}

module.exports = { BackgroundExecutionService, resetSharedForTests };
