// One process-level runner over persisted Plan execution state. Wakeups are
// in-memory hints only; recovery always scans agent_plans, never a work queue.
//
// P4-6: the worker is queue-driven first — it claims the highest-priority
// runnable queue item, revalidates it against the execution authorities
// (TaskExecutionService / PlanExecutionService own all lifecycle), and only
// falls back to the legacy plan scan when the queue holds nothing runnable.
// Queue state and execution state are distinct leases; neither replaces
// the other.
const crypto = require('crypto');
const { PlanService } = require('./planService');
const { TaskService } = require('./taskService');
const { PlanExecutionService } = require('./planExecutionService');
const { WorkspaceService } = require('./workspaceService');
const { mapExecutionOutcome } = require('./taskQueueService');

const MAX_STEPS_PER_LEASE = 4;
const MAX_RUN_MS = 30000;
const LEASE_MS = 45000;
const HEARTBEAT_MS = 10000;
const BACKOFF_MIN_MS = 1000;
const BACKOFF_MAX_MS = 60000;

function workerId() {
    return `worker_${crypto.randomBytes(12).toString('hex')}`;
}

function workerError(status, code, message) {
    return Object.assign(new Error(message), { status, code });
}

class BackgroundExecutionWorker {
    constructor({
        plans = null,
        tasks = null,
        planExecution = null,
        workspaceService = null,
        queue = null,
        id = null,
        now = () => Date.now(),
        setTimeoutFn = setTimeout,
        clearTimeoutFn = clearTimeout,
        setImmediateFn = setImmediate,
        leaseMs = LEASE_MS,
        heartbeatMs = HEARTBEAT_MS,
        maxStepsPerLease = MAX_STEPS_PER_LEASE,
        maxRunMs = MAX_RUN_MS,
        backoffMinMs = BACKOFF_MIN_MS,
        backoffMaxMs = BACKOFF_MAX_MS,
        onError = null
    } = {}) {
        this.plans = plans || PlanService.default();
        this.tasks = tasks || TaskService.default();
        this.planExecution = planExecution || PlanExecutionService.default();
        this.workspaceService = workspaceService || WorkspaceService.default();
        this.queue = queue || null;
        this.store = this.plans.store;
        this.workerId = id || workerId();
        this.now = now;
        this.setTimeout = setTimeoutFn;
        this.clearTimeout = clearTimeoutFn;
        this.setImmediate = setImmediateFn;
        this.leaseMs = leaseMs;
        this.heartbeatMs = heartbeatMs;
        this.maxStepsPerLease = maxStepsPerLease;
        this.maxRunMs = maxRunMs;
        this.backoffMinMs = backoffMinMs;
        this.backoffMaxMs = backoffMaxMs;
        this.recoveryAttempts = 0;
        this.onError = typeof onError === 'function' ? onError : (error) => console.error('[BackgroundExecution]', error && error.message);
        this.running = false;
        this.scheduled = false;
        this.wakeRequested = false;
        this.stopped = false;
        this.wakeTimer = null;
        this.active = null;
    }

    wake() {
        if (this.stopped) return false;
        this.wakeRequested = true;
        if (this.running || this.scheduled) return true;
        this.scheduled = true;
        this.setImmediate(() => {
            this.scheduled = false;
            this.runOnce().catch((error) => this.onError(error));
        });
        return true;
    }

    scheduleWake(delayMs) {
        if (this.stopped || this.wakeTimer) return;
        this.wakeTimer = this.setTimeout(() => {
            this.wakeTimer = null;
            this.wake();
        }, Math.max(0, delayMs));
        if (this.wakeTimer && typeof this.wakeTimer.unref === 'function') this.wakeTimer.unref();
    }

    async stop() {
        this.stopped = true;
        if (this.wakeTimer) {
            this.clearTimeout(this.wakeTimer);
            this.wakeTimer = null;
        }
        // Graceful stop: never abort the in-flight Step, because an abort
        // would cancel the Plan through the P4-4 lifecycle. The bounded
        // loop notices `stopped`, finishes the current Step, releases the
        // lease as 'queued', and leaves the execution recoverable by the
        // next process start.
        if (this.active && this.active.promise) await this.active.promise.catch(() => {});
    }

    async runOnce() {
        if (this.stopped || this.running) return { started: false };
        this.running = true;
        this.wakeRequested = false;
        try {
            return await this._runNextCandidate();
        } finally {
            this.running = false;
            if (this.wakeRequested && !this.stopped) this.wake();
        }
    }

    async _loadCandidate(candidate) {
        let plan;
        let task;
        try {
            plan = await this.plans.getPlan(candidate.planId, candidate.ownerId);
            task = await this.tasks.getTask(candidate.taskId, candidate.ownerId);
        } catch {
            await this.store.markExecutionStale({ planId: candidate.planId, ownerId: candidate.ownerId, executionId: candidate.executionId, workerId: this.workerId });
            return null;
        }
        const matches = plan.ownerId === candidate.ownerId && plan.taskId === candidate.taskId &&
            plan.status === 'executing' && plan.executionId === candidate.executionId &&
            task.ownerId === candidate.ownerId && task.planId === plan.planId &&
            task.executionId === plan.executionId && task.status === 'running';
        if (!matches) {
            await this.store.markExecutionStale({ planId: candidate.planId, ownerId: candidate.ownerId, executionId: candidate.executionId, workerId: this.workerId });
            return null;
        }
        let workspace;
        try {
            workspace = await this.workspaceService.getById(task.workspaceId, task.ownerId);
        } catch {
            await this.store.markExecutionStale({ planId: candidate.planId, ownerId: candidate.ownerId, executionId: candidate.executionId, workerId: this.workerId });
            return null;
        }
        return { plan, task, workspace };
    }

    // Bounded exponential backoff (min..max) after infrastructure failures;
    // the injectable clock keeps it deterministic and never busy-loops.
    _recoveryBackoffMs() {
        // First failure waits the min delay; each further failure doubles,
        // capped at max (1x, 2x, 4x, ... max).
        const attempt = Math.max(0, this.recoveryAttempts - 1);
        return Math.min(this.backoffMaxMs, this.backoffMinMs * Math.pow(2, attempt));
    }

    // P4-6 queue-driven path. Each loop iteration consumes one queue item
    // (it always leaves the runnable state), so the loop terminates; a
    // failed transition bails to the legacy scan instead of spinning.
    async _runNextQueued() {
        if (!this.queue || this.stopped) return null;
        for (;;) {
            if (this.stopped) return { started: false, stopped: true };
            const item = await this.queue.claimNextExecution({ workerId: this.workerId, leaseMs: this.leaseMs, now: this.now() });
            if (!item) return null;
            const outcome = await this._runQueuedItem(item);
            if (outcome && outcome.next) continue;
            return outcome || null;
        }
    }

    async _runQueuedItem(item) {
        const ids = { taskId: item.taskId, ownerId: item.ownerId, executionId: item.executionId };
        const loaded = await this._loadCandidate({ planId: item.planId, ownerId: item.ownerId, taskId: item.taskId, executionId: item.executionId });
        if (!loaded) {
            const moved = await this._syncQueueOnInvalid(item).catch(() => false);
            return moved ? { next: true } : null;
        }
        const bg = loaded.plan.backgroundExecution || {};
        if (bg.status === 'stale') {
            const moved = await this._syncQueueOnInvalid(item).catch(() => false);
            return moved ? { next: true } : null;
        }
        const expiry = bg.leaseExpiresAt ? Date.parse(bg.leaseExpiresAt) : 0;
        if (bg.status === 'running' && expiry > this.now()) {
            await this.queue.releaseExecution({ ...ids, workerId: this.workerId, status: 'queued', availableAt: new Date(expiry).toISOString(), now: this.now() }).catch(() => {});
            this.scheduleWake(expiry - this.now());
            return { next: true };
        }
        const global = await this.store.claimGlobalWorkerLease({
            workerId: this.workerId,
            planId: loaded.plan.planId,
            executionId: loaded.plan.executionId,
            now: this.now(),
            leaseMs: this.leaseMs
        });
        if (!global) {
            await this.queue.releaseExecution({ ...ids, workerId: this.workerId, status: 'queued', availableAt: new Date(this.now()).toISOString(), now: this.now() }).catch(() => {});
            this.scheduleWake(this.heartbeatMs);
            return { started: false, reason: 'global_lease_busy' };
        }
        const marked = await this.queue.markExecutionRunning({ ...ids, workerId: this.workerId }).catch(() => null);
        if (!marked) {
            await this.store.releaseGlobalWorkerLease({ workerId: this.workerId, planId: loaded.plan.planId, executionId: loaded.plan.executionId }).catch(() => {});
            return { next: true };
        }
        const claimed = await this.store.claimExecutionLease({
            planId: loaded.plan.planId,
            ownerId: loaded.plan.ownerId,
            taskId: loaded.plan.taskId,
            executionId: loaded.plan.executionId,
            expectedVersion: loaded.plan.version,
            workerId: this.workerId,
            now: this.now(),
            leaseMs: this.leaseMs,
            task: loaded.task
        });
        if (!claimed) {
            await this.queue.releaseExecution({ ...ids, workerId: this.workerId, status: 'queued', availableAt: new Date(this.now()).toISOString(), now: this.now() }).catch(() => {});
            await this.store.releaseGlobalWorkerLease({ workerId: this.workerId, planId: loaded.plan.planId, executionId: loaded.plan.executionId }).catch(() => {});
            return { next: true };
        }
        this.recoveryAttempts = 0;
        return this._runClaimedExecution({ ...loaded, plan: claimed, executionId: claimed.executionId, queueItem: item });
    }

    // A claimed item that no longer validates against the execution
    // authorities leaves the runnable queue: terminal/parked lifecycle
    // maps through the unfenced mirror, anything else is stale. Returns
    // true only when the item actually left the runnable state.
    async _syncQueueOnInvalid(item) {
        if (!this.queue) return false;
        const ids = { taskId: item.taskId, ownerId: item.ownerId, executionId: item.executionId, workerId: this.workerId };
        let plan = null;
        let task = null;
        try { plan = await this.plans.getPlan(item.planId, item.ownerId); } catch {}
        try { task = await this.tasks.getTask(item.taskId, item.ownerId); } catch {}
        let status = 'stale';
        if (plan && task) {
            status = mapExecutionOutcome(plan.status, task.status) || 'stale';
        }
        const done = status === 'stale'
            ? await this.queue.releaseExecution({ ...ids, status, now: this.now() }).catch(() => null)
            : await this.queue.mirrorTerminalExecution({ ...ids, status, now: this.now() }).catch(() => null);
        return !!done;
    }

    // After a bounded run, mirror the execution outcome into the queue
    // (fenced by workerId; best-effort, never masks the run result).
    async _syncQueueAfterRun({ item, planId, ownerId }) {
        if (!item || !this.queue) return null;
        const ids = { taskId: item.taskId, ownerId, executionId: item.executionId, workerId: this.workerId };
        let plan = null;
        let task = null;
        try { plan = await this.plans.getPlan(planId, ownerId); } catch {}
        try { task = await this.tasks.getTask(item.taskId, ownerId); } catch {}
        if (!plan || !task) {
            return this.queue.mirrorTerminalExecution({ ...ids, status: 'stale', now: this.now() }).catch(() => null);
        }
        const mapped = mapExecutionOutcome(plan.status, task.status);
        if (!mapped) {
            return this.queue.releaseExecution({ ...ids, status: 'queued', availableAt: new Date(this.now()).toISOString(), now: this.now() }).catch(() => null);
        }
        if (mapped === 'paused') {
            // Paused/approval is not terminal: only the holder may park it,
            // otherwise leave it for lease expiry + reclaim.
            return this.queue.releaseExecution({ ...ids, status: 'paused', now: this.now() }).catch(() => null);
        }
        return this.queue.mirrorTerminalExecution({ ...ids, status: mapped, now: this.now() }).catch(() => null);
    }

    async _runNextCandidate() {
        // P4-6: the persistent queue decides order first. When it holds
        // nothing runnable, fall through to the legacy plan scan so
        // pre-queue executions and P4-5-2 recovery behave exactly as before.
        try {
            const queued = await this._runNextQueued();
            if (queued) return queued;
        } catch (error) {
            this.onError(error);
        }
        const candidates = await this.store.listWorkerCandidates();
        for (const candidate of candidates) {
            if (this.stopped) return { started: false, stopped: true };
            if (candidate.backgroundExecution && candidate.backgroundExecution.status === 'stale') continue;
            const loaded = await this._loadCandidate(candidate);
            if (!loaded) continue;
            const expiry = loaded.plan.backgroundExecution.leaseExpiresAt ? Date.parse(loaded.plan.backgroundExecution.leaseExpiresAt) : 0;
            if (loaded.plan.backgroundExecution.status === 'running' && expiry > this.now()) {
                this.scheduleWake(expiry - this.now());
                continue;
            }

            const global = await this.store.claimGlobalWorkerLease({
                workerId: this.workerId,
                planId: loaded.plan.planId,
                executionId: loaded.plan.executionId,
                now: this.now(),
                leaseMs: this.leaseMs
            });
            if (!global) {
                this.scheduleWake(this.heartbeatMs);
                return { started: false, reason: 'global_lease_busy' };
            }
            const claimed = await this.store.claimExecutionLease({
                planId: loaded.plan.planId,
                ownerId: loaded.plan.ownerId,
                taskId: loaded.task.taskId,
                executionId: loaded.plan.executionId,
                expectedVersion: loaded.plan.version,
                workerId: this.workerId,
                now: this.now(),
                leaseMs: this.leaseMs,
                task: loaded.task
            });
            if (!claimed) {
                await this.store.releaseGlobalWorkerLease({ workerId: this.workerId, planId: loaded.plan.planId, executionId: loaded.plan.executionId });
                continue;
            }
            this.recoveryAttempts = 0;
            // P4-6: a scan-path run still mirrors its outcome into a
            // matching queue entry (if any), so queue state can never dangle
            // behind the execution authority.
            let queueItem = null;
            if (this.queue) {
                try {
                    queueItem = await this.queue.findExecution({ executionId: claimed.executionId, ownerId: loaded.plan.ownerId });
                } catch {}
            }
            return this._runClaimedExecution({ ...loaded, plan: claimed, executionId: claimed.executionId, queueItem });
        }
        return { started: false, reason: 'no_recoverable_execution' };
    }

    async _runClaimedExecution({ plan, task, workspace, executionId, queueItem = null }) {
        const startedAt = this.now();
        const controller = new AbortController();
        const run = { planId: plan.planId, executionId, controller, promise: null };
        this.active = run;
        const heartbeat = this._startHeartbeat({ plan, task, executionId, controller, queueItem });
        run.promise = this._executeBounded({ plan, task, workspace, executionId, startedAt, signal: controller.signal });
        let result;
        let releaseStatus = 'idle';
        try {
            result = await run.promise;
            const latest = await this.plans.getPlan(plan.planId, task.ownerId);
            releaseStatus = latest.status === 'executing' ? 'queued' : 'idle';
            await this._syncQueueAfterRun({ item: queueItem, planId: plan.planId, ownerId: task.ownerId }).catch(() => {});
        } catch (error) {
            this.onError(error);
            if (['PLAN_STEP_UNRECOVERABLE', 'PLAN_EXECUTION_STALE'].includes(error && error.code)) {
                // Conservative terminal-recovery: the persisted identity or a
                // required checkpoint reference is broken, so mark stale and
                // wait for explicit reconciliation.
                releaseStatus = 'stale';
                await this.store.markExecutionStale({ planId: plan.planId, ownerId: task.ownerId, executionId, workerId: this.workerId });
                if (queueItem) await this._syncQueueAfterRun({ item: queueItem, planId: plan.planId, ownerId: task.ownerId }).catch(() => {});
            } else {
                // Infrastructure failure (DB, lease loss, worker crash): the
                // execution stays recoverable. releaseExecutionLease is
                // fenced by workerId, so a stale worker cannot clear a lease
                // now held by someone else; never mark failed, never mint a
                // new executionId. Backoff prevents a tight recovery loop.
                releaseStatus = 'queued';
                this.recoveryAttempts += 1;
                const backoffMs = this._recoveryBackoffMs();
                this.scheduleWake(backoffMs);
                if (queueItem) {
                    await this.queue.requeueAfterFailure({
                        taskId: queueItem.taskId, ownerId: queueItem.ownerId, executionId,
                        workerId: this.workerId, delayMs: backoffMs, now: this.now()
                    }).catch(() => {});
                }
            }
            result = { started: true, errorCode: error && error.code };
        } finally {
            heartbeat.stop();
            await this.store.releaseExecutionLease({ planId: plan.planId, ownerId: task.ownerId, executionId, workerId: this.workerId, status: releaseStatus }).catch(() => {});
            await this.store.releaseGlobalWorkerLease({ workerId: this.workerId, planId: plan.planId, executionId }).catch(() => {});
            if (this.active === run) this.active = null;
        }
        const latest = await this.plans.getPlan(plan.planId, task.ownerId).catch(() => null);
        if (!this.stopped && releaseStatus === 'queued' && latest && latest.status === 'executing') this.wakeRequested = true;
        return result || { started: true };
    }

    async _executeBounded({ plan, task, workspace, executionId, startedAt, signal }) {
        let stepsRun = 0;
        while (!this.stopped && !signal.aborted && stepsRun < this.maxStepsPerLease && this.now() - startedAt < this.maxRunMs) {
            const [latestPlan, latestTask] = await Promise.all([
                this.plans.getPlan(plan.planId, task.ownerId),
                this.tasks.getTask(task.taskId, task.ownerId)
            ]);
            if (latestPlan.status !== 'executing' || latestTask.status !== 'running' ||
                latestPlan.executionId !== executionId || latestTask.executionId !== executionId ||
                latestTask.planId !== latestPlan.planId) {
                return { started: true, stopped: true, reason: 'execution_stale' };
            }
            const runningStep = latestPlan.steps.some((step) => step.status === 'running');
            if (runningStep) {
                if (!latestTask.checkpointId) {
                    throw workerError(409, 'PLAN_STEP_UNRECOVERABLE', 'running Step has no persisted checkpoint');
                }
                await this.planExecution.recoverInterruptedStep({ planId: plan.planId, ownerId: task.ownerId, executionId, signal });
            } else {
                await this.planExecution.continuePlanExecution({ planId: plan.planId, ownerId: task.ownerId, executionId, signal });
            }
            stepsRun += 1;
            const after = await this.plans.getPlan(plan.planId, task.ownerId);
            if (after.status !== 'executing') return { started: true, status: after.status, stepsRun };
        }
        return { started: true, status: 'executing', stepsRun, yielded: true };
    }

    _startHeartbeat({ plan, task, executionId, controller, queueItem = null }) {
        let stopped = false;
        let timer = null;
        const stop = () => {
            stopped = true;
            if (timer) this.clearTimeout(timer);
        };
        const beat = async () => {
            if (stopped || this.stopped) return;
            try {
                const latestTask = await this.tasks.getTask(task.taskId, task.ownerId);
                const current = await this.plans.getPlan(plan.planId, task.ownerId);
                const tupleMatches = latestTask.planId === plan.planId && latestTask.executionId === executionId &&
                    latestTask.status === 'running' && current.status === 'executing' && current.executionId === executionId;
                if (!tupleMatches) throw workerError(409, 'BACKGROUND_LEASE_LOST', 'execution identity changed while worker was active');
                const global = await this.store.heartbeatGlobalWorkerLease({
                    workerId: this.workerId, planId: plan.planId, executionId, now: this.now(), leaseMs: this.leaseMs
                });
                const lease = await this.store.heartbeatExecutionLease({
                    planId: plan.planId, ownerId: task.ownerId, taskId: task.taskId, executionId,
                    workerId: this.workerId, now: this.now(), leaseMs: this.leaseMs, task: latestTask
                });
                if (!global || !lease) throw workerError(409, 'BACKGROUND_LEASE_LOST', 'worker lease could not be renewed');
                // P4-6: the queue lease renews alongside the execution
                // leases. A lost queue lease aborts the run exactly like a
                // lost execution lease; the item becomes reclaimable.
                if (queueItem && this.queue) {
                    const renewed = await this.queue.heartbeatExecution({
                        taskId: queueItem.taskId, ownerId: queueItem.ownerId, executionId,
                        workerId: this.workerId, leaseMs: this.leaseMs, now: this.now()
                    }).catch(() => null);
                    if (!renewed) throw workerError(409, 'BACKGROUND_LEASE_LOST', 'queue lease could not be renewed');
                }
            } catch (error) {
                // Surfaced, never silent: heartbeat loss must abort the run.
                this.onError(error);
                controller.abort(error && error.code === 'BACKGROUND_LEASE_LOST' ? error : workerError(409, 'BACKGROUND_LEASE_LOST', 'worker lease could not be renewed'));
                return;
            }
            if (!stopped && !this.stopped) {
                timer = this.setTimeout(beat, this.heartbeatMs);
                if (timer && typeof timer.unref === 'function') timer.unref();
            }
        };
        timer = this.setTimeout(beat, this.heartbeatMs);
        if (timer && typeof timer.unref === 'function') timer.unref();
        return { stop };
    }
}

module.exports = {
    BackgroundExecutionWorker,
    MAX_STEPS_PER_LEASE,
    MAX_RUN_MS,
    LEASE_MS,
    HEARTBEAT_MS
};
