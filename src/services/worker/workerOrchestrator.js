/**
 * Today AI P4 Worker Orchestrator
 *
 * One owner for "which worker, which model, which resources" per Task:
 *
 *   Task → Worker Registry → Model Router → Resource preflight/reservation →
 *   TaskExecutionEngine (session/run/checkpoint/memory) → result evaluation →
 *   complete / retry / handoff
 *
 * Boundaries:
 * - Workers never dispatch other workers; only this orchestrator selects one.
 * - The engine still owns Task state transitions, checkpoints and handoff;
 *   the orchestrator writes *routing metadata* and never bypasses the state
 *   machine or memory service.
 * - A model is only reserved for the duration of the dispatch. The API key (if
 *   any) never appears here: providers resolve their own credentials.
 */

const crypto = require('crypto');
const { validationError, notFoundError } = require('../domainErrors');
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
const { estimateTokensDefault } = require('../memory/contextBudget');
const { WorkerRegistry } = require('./workerRegistry');
const { ModelRouter } = require('./modelRouter');
const { ModelProfileRegistry } = require('../memory/hardwareProfile');
const { ModelLifecycleManager } = require('../memory/modelLifecycle');
const { TaskExecutionEngine } = require('../engine/taskExecutionEngine');
const { RuntimeRegistry, createFakeRuntime, OpenCodeCliRuntime } = require('../engine/runtimeAdapter');
const { CanonicalEventStream } = require('../events/canonicalEventStream');
const { WorkerDriverRegistry } = require('./driverRegistry');
const { PermissionBroker } = require('../permissions/broker');
const { createAnalysisRuntime } = require('../analysis/analysisRuntime');
const { createComputerUseRuntime } = require('../computer/computerUseRuntime');

const PROMPT_OVERHEAD_TOKENS = 512;

function newDispatchId() {
    return `dispatch_${crypto.randomBytes(12).toString('hex')}`;
}

/**
 * Decide what the context layer must do *before* execution. This is a routing
 * decision, not a second budget engine: the engine still performs the real
 * six-stage degradation and writes the snapshot.
 */
function contextPlan({ estimatedTokens, contextLimit }) {
    if (!Number.isFinite(estimatedTokens) || estimatedTokens <= 0) {
        return { action: 'ok', ratio: 0, estimatedTokens: 0, contextLimit: contextLimit || null };
    }
    if (!contextLimit) {
        return { action: 'snapshot', ratio: null, estimatedTokens, contextLimit: null, reason: 'unknown_context_limit' };
    }
    const ratio = estimatedTokens / contextLimit;
    if (ratio > 1) return { action: 'split', ratio, estimatedTokens, contextLimit };
    if (ratio >= 0.9) return { action: 'rollover', ratio, estimatedTokens, contextLimit };
    if (ratio >= 0.7) return { action: 'snapshot', ratio, estimatedTokens, contextLimit };
    return { action: 'ok', ratio, estimatedTokens, contextLimit };
}

function evaluateOutcome({ outcome, taskStatus, error }) {
    if (outcome === 'completed') return { nextAction: 'complete', reason: null };
    if (outcome === 'aborted') return { nextAction: 'stop', reason: 'cancelled' };
    if (outcome === 'timeout') return { nextAction: 'retry', reason: 'timeout' };
    if (taskStatus === 'handoff') return { nextAction: 'handoff', reason: 'handoff_created' };
    return {
        nextAction: error && error.retryable ? 'retry' : 'escalate',
        reason: error ? (error.code || 'runtime_error') : 'unknown_failure'
    };
}

class WorkerOrchestrator {
    constructor({
        db = null, workers = null, router = null, lifecycle = null, engine = null,
        profiles = null, logger = console, events = null, driverRegistry = null,
        permissionBroker = null, permissionWaitMs = 15000
    } = {}) {
        this.db = db;
        this.workers = workers || new WorkerRegistry({ db });
        this.profiles = profiles || ModelProfileRegistry.default();
        this.lifecycle = lifecycle || new ModelLifecycleManager({
            db, providers: [new (require('../memory/modelLifecycle').OllamaProvider)()]
        });
        this.router = router || new ModelRouter({ profiles: this.profiles, lifecycle: this.lifecycle });
        this.events = events || new CanonicalEventStream({ db, logger });
        this.driverRegistry = driverRegistry || new WorkerDriverRegistry({ db });
        this.permissionBroker = permissionBroker || new PermissionBroker({ db, workers: this.workers, events: this.events });
        this.permissionWaitMs = permissionWaitMs;
        this.engine = engine || new TaskExecutionEngine({
            db,
            runtimes: new RuntimeRegistry([
                createFakeRuntime(),
                new OpenCodeCliRuntime(),
                createAnalysisRuntime(),
                createComputerUseRuntime({ db }),
                this.driverRegistry.createAcpRuntimeForDb()
            ]),
            workerId: 'orchestrator_worker',
            permissionHandler: (request, meta) => this._permissionHandler(request, meta)
        });
        this.logger = logger;
    }

    async _permissionHandler(request, { task, ownerId, runId } = {}) {
        if (!task || !ownerId) return { allow: false };
        const decision = await this.permissionBroker.authorize({
            ownerId,
            workerId: task.workerId,
            taskId: task.taskId,
            runId,
            toolName: request.toolName || 'acp_tool',
            riskLevel: request.risk || 'read',
            context: { source: 'acp', callId: request.callId, kind: request.kind },
            waitMs: this.permissionWaitMs
        });
        return { allow: decision.allowed === true };
    }

    static default(options = {}) {
        return new WorkerOrchestrator(options);
    }

    _uow(fn) {
        return withUnitOfWork(fn, { db: this.db });
    }

    _append(streamId, type, data = {}) {
        try { return this.events.append({ streamId, type, data }); }
        catch (err) {
            if (this.logger && this.logger.warn) this.logger.warn('[Orchestrator] event append failed:', err && err.message);
            return null;
        }
    }

    _loadTask(taskId, ownerId) {
        if (!taskId) throw validationError('taskId is required');
        if (!ownerId) throw validationError('ownerId is required');
        return this._uow((repos) => {
            const task = repos.tasks.getByOwner(taskId, ownerId);
            if (!task) throw notFoundError(`task ${taskId} does not exist`);
            return task;
        });
    }

    estimateTokens(task, { estimatedTokens = null } = {}) {
        if (Number.isInteger(estimatedTokens) && estimatedTokens > 0) return estimatedTokens;
        const prompt = (task.metadata && task.metadata.prompt) || '';
        return estimateTokensDefault(`${task.goal || ''}\n${prompt}`) + PROMPT_OVERHEAD_TOKENS;
    }

    /**
     * FATAL: dispatch one Task through the P4 pipeline.
     */
    async dispatch({
        taskId, ownerId, taskType = null, requiredCapabilities = null,
        estimatedTokens = null, toolNames = [], wait = true, timeoutMs = null,
        workerId = null
    } = {}) {
        const task = this._loadTask(taskId, ownerId);
        const metadata = task.metadata || {};
        const effectiveType = taskType || metadata.taskType || 'general';
        const capabilities = requiredCapabilities || metadata.requiredCapabilities || [];
        const estimate = this.estimateTokens(task, { estimatedTokens });
        const selection = {
            mode: workerId ? 'manual' : 'auto',
            requestedWorkerId: workerId || null
        };

        // An explicit worker is validated here and never silently replaced. A
        // rejected request throws (404/409) before any dispatch row or model
        // lease is created; auto selection keeps its original behaviour.
        const worker = this.workers.findForTask(ownerId, {
            workerId, taskType: effectiveType, requiredCapabilities: capabilities, tool: null
        });
        if (!worker) {
            return {
                status: 'no_worker', taskId, taskType: effectiveType,
                requiredCapabilities: capabilities, reason: 'no_enabled_worker_matches'
            };
        }

        const route = await this.router.route({
            policy: worker.modelPolicy,
            taskType: effectiveType,
            requiredCapabilities: capabilities,
            toolNames,
            estimatedTokens: estimate
        });

        const dispatchId = newDispatchId();
        this._uow((repos) => repos.workerDispatches.create({
            dispatchId, taskId, ownerId,
            workerId: worker.workerId, workerVersion: worker.version,
            status: 'pending',
            modelProfile: route.selected ? route.selected.profileId : null,
            provider: route.selected ? route.selected.provider : null,
            model: route.selected ? route.selected.model : null,
            reason: { taskType: effectiveType, estimatedTokens: estimate, selection }
        }));

        const stream = this.events.open({
            ownerId, taskId, workerId: worker.workerId, dispatchId
        });

        if (!route.selected) {
            const queued = !!route.queued;
            this._uow((repos) => repos.workerDispatches.updateStatus(dispatchId, queued ? 'queued' : 'failed', {
                reason: { route: route.attempts, reason: route.reason }
            }));
            this._append(stream.streamId, queued ? 'dispatch.queued' : 'dispatch.blocked', {
                dispatchId, workerId: worker.workerId, reason: route.reason
            });
            this.events.close(stream.streamId);
            return {
                status: queued ? 'queued' : 'blocked',
                taskId, workerId: worker.workerId, workerVersion: worker.version,
                dispatchId, streamId: stream.streamId, route, reason: route.reason, selection
            };
        }

        const selected = route.selected;
        const plan = contextPlan({ estimatedTokens: estimate, contextLimit: selected.contextLimit });
        const holderId = `worker:${worker.workerId}#${dispatchId}`;
        const capabilitiesOfProvider = this.lifecycle && typeof this.lifecycle.capabilitiesOf === 'function'
            ? this.lifecycle.capabilitiesOf(selected.provider)
            : null;

        // Reserve the model before any execution; never allocate twice.
        let leaseId = null;
        let loaded = null;
        // Only allocate for a provider the lifecycle actually manages; a cloud
        // provider has no local residency and must not be forced through it.
        if (this.lifecycle && capabilitiesOfProvider !== null
            && this.lifecycle.profiles.find({ provider: selected.provider, model: selected.model })) {
            if (capabilitiesOfProvider && capabilitiesOfProvider.loadsModels) {
                const out = await this.lifecycle.load({
                    provider: selected.provider, model: selected.model,
                    holderId, taskId, priority: 1
                });
                if (!out.loaded) {
                    this._uow((repos) => repos.workerDispatches.updateStatus(dispatchId, 'queued', {
                        reason: { reason: out.reason || 'model_load_failed', contended: !!out.contended }
                    }));
                    return {
                        status: 'queued', taskId, dispatchId, workerId: worker.workerId,
                        model: selected, reason: out.reason || 'model_load_failed',
                        heldBy: out.heldBy || null
                    };
                }
                leaseId = out.leaseId;
                loaded = true;
            } else {
                const out = await this.lifecycle.reserve({
                    provider: selected.provider, model: selected.model,
                    holderId, taskId, priority: 1
                });
                if (!out.reserved) {
                    this._uow((repos) => repos.workerDispatches.updateStatus(dispatchId, 'queued', {
                        reason: { reason: out.reason || 'resource_contended', contended: !!out.contended }
                    }));
                    return {
                        status: 'queued', taskId, dispatchId, workerId: worker.workerId,
                        model: selected, reason: out.reason || 'resource_contended',
                        heldBy: out.heldBy || null
                    };
                }
                leaseId = out.leaseId;
            }
        }

        const release = async () => {
            if (!leaseId || !this.lifecycle) return;
            try {
                if (loaded && worker.modelPolicy.unloadAfter && capabilitiesOfProvider && capabilitiesOfProvider.unloadable) {
                    await this.lifecycle.unload({
                        provider: selected.provider, model: selected.model, holderId, leaseId
                    });
                } else {
                    this.lifecycle.coordinator.release(leaseId, { holderId });
                }
            } catch { /* TTL reaps a lease we no longer own */ }
        };

        const runtimeAdapter = (() => {
            try { return this.engine.runtimes.get(worker.runtime); } catch { return null; }
        })();
        if (!runtimeAdapter) {
            await release();
            this._uow((repos) => repos.workerDispatches.updateStatus(dispatchId, 'failed', {
                reason: { reason: 'runtime_unavailable', runtime: worker.runtime }
            }));
            this._append(stream.streamId, 'run.failed', {
                reason: 'runtime_unavailable', runtime: worker.runtime
            });
            this.events.close(stream.streamId);
            return {
                status: 'runtime_unavailable', taskId, dispatchId, streamId: stream.streamId,
                workerId: worker.workerId, runtime: worker.runtime
            };
        }

        // Record routing + ownership before the attempt, so the checkpoint and any
        // resume see the same worker/model the dispatch chose. A concurrent
        // dispatch of the same Task loses this CAS and must not run it again.
        try {
            this._uow((repos) => {
                const moved = repos.tasks.updateCas({
                    taskId,
                    ownerId,
                    expected: { expectedStatus: task.status },
                    patch: {
                        workerId: worker.workerId,
                        workerVersion: worker.version,
                        taskType: effectiveType,
                        modelProfile: selected.profileId,
                        provider: selected.provider,
                        model: selected.model,
                        runtime: worker.runtime
                    }
                });
                if (moved.missing || moved.conflict) {
                    throw new Error(`task ${taskId} changed while routing`);
                }
                repos.workerDispatches.updateStatus(dispatchId, 'running', { leaseId });
            });
        } catch (err) {
            await release();
            this._uow((repos) => repos.workerDispatches.updateStatus(dispatchId, 'failed', {
                reason: { reason: 'task_changed', message: err && err.message }
            }));
            this._append(stream.streamId, 'run.failed', { reason: 'task_changed' });
            this.events.close(stream.streamId);
            return {
                status: 'failed', taskId, dispatchId, workerId: worker.workerId,
                model: selected, contextPlan: plan, route, reason: 'task_changed', streamId: stream.streamId
            };
        }

        // The queue row is durable before this call returns, even in background
        // mode: a second dispatch then sees an active row and dedupes instead of
        // scheduling a second attempt.
        let submitted = false;
        const submitOnce = () => {
            if (submitted) return;
            this.engine.submit({ taskId, ownerId });
            submitted = true;
        };

        const execute = async () => {
            let runResult = null;
            let terminal = null;
            try {
                this._append(stream.streamId, 'run.started', {
                    taskId, dispatchId, workerId: worker.workerId, workerVersion: worker.version,
                    runtime: worker.runtime, provider: selected.provider, model: selected.model
                });
                submitOnce();
                runResult = await this.engine.runOnce({
                    workerId: worker.workerId, timeoutMs, taskId,
                    eventSink: (evt) => {
                        try { this.events.appendRuntime({ streamId: stream.streamId, raw: evt, meta: { source: 'runtime' } }); }
                        catch { /* live stream must not break execution */ }
                    }
                });
                const taskAfter = this._uow((repos) => repos.tasks.getById(taskId));
                // A concurrent dispatcher may own the queue row: this attempt
                // claims nothing (`idle`) while the Task is already terminal or
                // running elsewhere. Report the Task's real state instead of a
                // misleading `idle`, so callers still see one shared execution.
                if (runResult && runResult.idle && taskAfter) {
                    const settled = ['completed', 'failed', 'cancelled'].includes(taskAfter.status);
                    const sharedStatus = settled ? taskAfter.status : 'queued';
                    this._uow((repos) => repos.workerDispatches.updateStatus(dispatchId, 'abandoned', {
                        reason: { reason: 'claimed_by_concurrent_dispatch', taskStatus: taskAfter.status }
                    }));
                    this._append(stream.streamId, 'run.completed', {
                        status: sharedStatus, deduped: true, taskStatus: taskAfter.status
                    });
                    return {
                        status: sharedStatus, taskId, dispatchId, workerId: worker.workerId,
                        workerVersion: worker.version, selection, deduped: true, streamId: stream.streamId,
                        model: selected, contextPlan: plan, route,
                        evaluation: settled
                            ? { nextAction: taskAfter.status === 'completed' ? 'complete' : 'stop', reason: 'concurrent_dispatch' }
                            : { nextAction: 'wait', reason: 'concurrent_dispatch' },
                        run: runResult
                    };
                }
                const evaluation = evaluateOutcome({
                    outcome: runResult && runResult.outcome,
                    taskStatus: taskAfter ? taskAfter.status : null,
                    error: runResult && runResult.error
                });
                const dispatchStatus = runResult && runResult.outcome === 'completed'
                    ? 'completed'
                    : (runResult && runResult.idle ? 'abandoned' : 'failed');
                this._uow((repos) => repos.workerDispatches.updateStatus(dispatchId, dispatchStatus, {
                    reason: { outcome: runResult ? runResult.outcome : 'idle', nextAction: evaluation.nextAction }
                }));
                terminal = runResult && runResult.outcome === 'completed' ? 'run.completed'
                    : runResult && runResult.outcome === 'aborted' ? 'run.cancelled'
                        : 'run.failed';
                this._append(stream.streamId, terminal, {
                    outcome: runResult ? runResult.outcome : 'idle',
                    status: runResult && runResult.status || null,
                    nextAction: evaluation.nextAction,
                    errorCode: runResult && runResult.error ? runResult.error.code : null
                });
                return {
                    status: runResult && runResult.outcome ? runResult.outcome : 'idle',
                    taskId, dispatchId, workerId: worker.workerId, workerVersion: worker.version,
                    selection, streamId: stream.streamId,
                    model: selected, contextPlan: plan, route,
                    evaluation, run: runResult
                };
            } catch (err) {
                this._uow((repos) => repos.workerDispatches.updateStatus(dispatchId, 'failed', {
                    reason: { reason: 'execution_error', message: err && err.message }
                }));
                this._append(stream.streamId, 'run.failed', {
                    reason: 'execution_error', code: (err && err.code) || 'EXECUTION_ERROR'
                });
                return {
                    status: 'failed', taskId, dispatchId, workerId: worker.workerId,
                    model: selected, contextPlan: plan, route, streamId: stream.streamId,
                    evaluation: { nextAction: 'escalate', reason: (err && err.code) || 'execution_error' },
                    error: err ? { code: err.code || 'EXECUTION_ERROR', message: err.message } : null
                };
            } finally {
                await release();
                try { this.events.close(stream.streamId); } catch { /* stream may already be closed */ }
            }
        };

        if (!wait) {
            try {
                submitOnce();
            } catch (err) {
                await release();
                this._uow((repos) => repos.workerDispatches.updateStatus(dispatchId, 'failed', {
                    reason: { reason: 'queue_error', message: err && err.message }
                }));
                this._append(stream.streamId, 'run.failed', { reason: 'queue_error' });
                this.events.close(stream.streamId);
                return { status: 'failed', taskId, dispatchId, workerId: worker.workerId, model: selected, reason: 'queue_error', streamId: stream.streamId };
            }
            setImmediate(() => execute().catch((err) => {
                if (this.logger && this.logger.error) this.logger.error('[Orchestrator] background dispatch failed:', err && err.message);
            }));
            return {
                status: 'scheduled', taskId, dispatchId, workerId: worker.workerId,
                workerVersion: worker.version, selection, streamId: stream.streamId,
                model: selected, contextPlan: plan, route, leaseId
            };
        }
        return execute();
    }
}

module.exports = {
    WorkerOrchestrator, contextPlan, evaluateOutcome, PROMPT_OVERHEAD_TOKENS
};
