/**
 * Today AI P4.1 unified entry dispatch
 *
 * One decision point for every *formal* entry:
 *
 *   chat → orchestrator (Task + Worker Registry + Model Router + Engine)
 *   task → orchestrator (same pipeline, caller supplies the Task)
 *   plan → orchestrator routing/preflight, execution stays with the
 *          BackgroundExecutionWorker (which owns Plan Steps and their
 *          checkpoints; the engine never claims a plan-owned Task).
 *
 * Modes are per entry and default to `off`, so enabling the new path is an
 * explicit operator decision and rolling back is a config change:
 *
 *   TASK_ENTRY_CHAT=off|shadow|on
 *   TASK_ENTRY_TASK=off|shadow|on   (falls back to TASK_ENGINE_DISPATCH)
 *   TASK_ENTRY_PLAN=off|shadow|on
 *
 * `shadow` only computes the routing decision: it never claims, executes or
 * creates a Task/Run. `off` leaves the legacy path untouched.
 */

const crypto = require('crypto');
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
const { conflictError, notFoundError, validationError } = require('../domainErrors');
const { estimateTokensDefault } = require('../memory/contextBudget');
const { WorkerRegistry } = require('../worker/workerRegistry');
const { WorkerOrchestrator } = require('../worker/workerOrchestrator');

const ENTRY_MODES = ['off', 'shadow', 'on'];
const FLAGS = {
    chat: 'TASK_ENTRY_CHAT',
    task: 'TASK_ENTRY_TASK',
    plan: 'TASK_ENTRY_PLAN'
};
const PROMPT_OVERHEAD_TOKENS = 512;

function modeFor(entry, env = process.env) {
    if (!FLAGS[entry]) throw validationError(`unknown entry ${entry}`);
    const raw = entry === 'task'
        ? String((env && (env.TASK_ENTRY_TASK || env.TASK_ENGINE_DISPATCH)) || 'off')
        : String((env && env[FLAGS[entry]]) || 'off');
    const mode = raw.trim().toLowerCase();
    return ENTRY_MODES.includes(mode) ? mode : 'off';
}

/** The built-in owner-scoped worker used when the operator enables an entry. */
function defaultModelPolicy() {
    return {
        ladder: [
            { provider: 'fake', model: 'fake-model', priority: 2 },
            { provider: 'openai', model: 'gpt-4.1-mini', priority: 1 }
        ],
        onExhausted: 'fail',
        unloadAfter: false
    };
}

class EntryDispatch {
    constructor({
        db = null,
        workers = null,
        orchestrator = null,
        engineDispatch = null,
        env = null,
        logger = console,
        autoProvisionWorker = true
    } = {}) {
        this.db = db;
        this.workers = workers;
        this.orchestrator = orchestrator;
        this.engineDispatch = engineDispatch;
        this.env = env || process.env;
        this.logger = logger;
        this.autoProvisionWorker = autoProvisionWorker !== false;
        this._orchestrator = null;
    }

    static default(options = {}) {
        return new EntryDispatch(options);
    }

    static modeFor(entry, env = process.env) {
        return modeFor(entry, env);
    }

    modeFor(entry) {
        return modeFor(entry, this.env);
    }

    _uow(fn) {
        return withUnitOfWork(fn, { db: this.db });
    }

    _registry() {
        return this.workers || (this.workers = new WorkerRegistry({ db: this.db }));
    }

    _orchestratorInstance() {
        if (!this._orchestrator) {
            this._orchestrator = this.orchestrator || new WorkerOrchestrator({
                db: this.db,
                workers: this.workers || this._registry(),
                logger: this.logger
            });
        }
        return this._orchestrator;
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

    _activeQueue(taskId) {
        return this._uow((repos) => repos.engine.queue.getActiveForTask(taskId));
    }

    _audit(taskId, eventType, payload) {
        try {
            this._uow((repos) => repos.events.append({ taskId, eventType, payload }));
        } catch (err) {
            if (this.logger && this.logger.error) {
                this.logger.error('[EntryDispatch] audit failed:', err && err.message);
            }
        }
    }

    ensureDefaultWorker(ownerId) {
        const orchestrator = this._orchestratorInstance();
        const existing = orchestrator.workers.findForTask(ownerId, { taskType: 'general' });
        if (existing) return existing;
        if (!this.autoProvisionWorker) return null;
        try {
            return orchestrator.workers.register({
                ownerId,
                name: 'Today AI Default',
                description: 'Built-in worker for unified entry dispatch',
                runtime: 'fake_runtime',
                capabilities: ['general', 'chat', 'task', 'plan', 'coding', 'review'],
                taskTypes: ['*'],
                toolPermissions: ['*'],
                modelPolicy: defaultModelPolicy()
            });
        } catch (err) {
            const fallback = orchestrator.workers.list(ownerId)
                .find((w) => w.status === 'enabled' && (w.taskTypes.includes('*') || w.taskTypes.includes('general')));
            if (fallback) return fallback;
            throw err;
        }
    }

    /** Read-only routing preview: never reserves, loads or executes. */
    async preview({ ownerId, taskType = 'general', requiredCapabilities = [], toolNames = [], estimatedTokens = 0 } = {}) {
        const orchestrator = this._orchestratorInstance();
        const worker = orchestrator.workers.findForTask(ownerId, {
            taskType, requiredCapabilities, tool: toolNames.length ? toolNames[0] : null
        });
        if (!worker) {
            return { selected: false, worker: null, reason: 'no_enabled_worker_matches', route: null };
        }
        const route = await orchestrator.router.route({
            policy: worker.modelPolicy,
            taskType,
            requiredCapabilities,
            toolNames,
            estimatedTokens
        });
        return {
            selected: !!route.selected,
            worker: { workerId: worker.workerId, name: worker.name, version: worker.version, runtime: worker.runtime },
            route,
            reason: route.reason || null
        };
    }

    /** Stored operator choice for a Task, if any (Auto returns null). */
    _storedWorkerId(task) {
        const selection = task && task.metadata && task.metadata.workerSelection;
        if (!selection || selection.mode !== 'manual') return null;
        return typeof selection.workerId === 'string' && selection.workerId ? selection.workerId : null;
    }

    _createChatTask({
        ownerId, prompt, sessionId, workspaceId, projectId = null,
        gatewaySessionKey = null, gatewayEventKey = null
    }) {
        const effectiveProjectId = projectId || `project_${String(ownerId).replace(/[^A-Za-z0-9_]/g, '_')}_entry`;
        const taskId = `task_${crypto.randomBytes(12).toString('hex')}`;
        const record = this._uow((repos) => {
            repos.projects.ensure({ projectId: effectiveProjectId, name: `Entry ${ownerId}`.slice(0, 200) });
            return repos.tasks.createRich({
                taskId,
                projectId: effectiveProjectId,
                ownerId,
                conversationId: `conversation-${sessionId}`.slice(0, 120),
                workspaceId: workspaceId || null,
                title: prompt.slice(0, 120),
                goal: prompt,
                status: 'pending',
                metadata: {
                    prompt, runtime: 'fake_runtime', taskType: 'general', entry: 'chat',
                    ...(gatewaySessionKey || gatewayEventKey ? {
                        gateway: {
                            sessionKey: gatewaySessionKey || null,
                            eventKey: gatewayEventKey || null
                        }
                    } : {})
                }
            });
        });
        return record.taskId || taskId;
    }

    /** A fallback is safe only while nothing has been claimed and the Task is pending. */
    _safeFallback(taskId) {
        try {
            const task = this._uow((repos) => repos.tasks.getById(taskId));
            return !!task && task.status === 'pending' && !this._activeQueue(taskId);
        } catch {
            return false;
        }
    }

    _abandon(taskId, ownerId, reason) {
        try {
            this._uow((repos) => {
                const task = repos.tasks.getByOwner(taskId, ownerId);
                if (!task || task.status !== 'pending') return null;
                return repos.tasks.updateCas({
                    taskId,
                    ownerId,
                    expected: { expectedStatus: 'pending' },
                    patch: { status: 'cancelled', errorSummary: `entry fallback: ${reason}` }
                });
            });
        } catch { /* best effort: the Task stays pending and recoverable */ }
    }

    /**
     * Chat entry. With `on`, the prompt becomes a Task on the unified pipeline;
     * without a workspace the decision falls back to legacy *before* any Task is
     * created (Chat has no workspace of its own).
     */
    async dispatchChat({
        ownerId, prompt, sessionId, workspaceId = null, projectId = null, timeoutMs = null,
        gatewaySessionKey = null, gatewayEventKey = null
    } = {}) {
        const mode = this.modeFor('chat');
        if (!ownerId) throw validationError('ownerId is required');
        if (typeof prompt !== 'string' || !prompt.trim()) throw validationError('prompt is required');
        if (mode === 'off') return { path: 'legacy', mode, reason: 'entry_chat_disabled' };

        const estimatedTokens = estimateTokensDefault(prompt) + PROMPT_OVERHEAD_TOKENS;
        if (mode === 'shadow') {
            let comparison;
            try {
                comparison = await this.preview({ ownerId, taskType: 'general', estimatedTokens });
            } catch (err) {
                comparison = { selected: false, error: err.message };
            }
            return { path: 'legacy', mode, comparison, reason: 'shadow_only' };
        }

        if (!workspaceId) {
            return {
                path: 'legacy', mode, fallbackSafe: true,
                reason: 'chat_workspace_required'
            };
        }
        const workspace = (() => {
            try { return this._uow((repos) => repos.workspaces.getById(workspaceId)); } catch { return null; }
        })();
        if (!workspace) {
            return {
                path: 'legacy', mode, fallbackSafe: true,
                reason: 'chat_workspace_not_found'
            };
        }
        // A caller that supplies a project (e.g. a Discord binding) must not be
        // routed into the owner's generic "entry" project. Refuse a mismatch
        // before creating a Task or queue row.
        if (projectId && workspace.projectId !== projectId) {
            return {
                path: 'legacy', mode, fallbackSafe: true,
                reason: 'chat_workspace_project_mismatch'
            };
        }
        if (projectId) {
            const project = (() => {
                try { return this._uow((repos) => repos.projects.getById(projectId)); } catch { return null; }
            })();
            if (!project) {
                return {
                    path: 'legacy', mode, fallbackSafe: true,
                    reason: 'chat_project_not_found'
                };
            }
        }

        this.ensureDefaultWorker(ownerId);
        const taskId = this._createChatTask({
            ownerId, prompt, sessionId, workspaceId, projectId,
            gatewaySessionKey, gatewayEventKey
        });
        this._audit(taskId, 'entry_path_selected', { entry: 'chat', mode, path: 'orchestrator' });

        let out;
        try {
            out = await this._orchestratorInstance().dispatch({
                taskId,
                ownerId,
                taskType: 'general',
                estimatedTokens,
                wait: true,
                timeoutMs
            });
        } catch (err) {
            const safe = this._safeFallback(taskId);
            if (safe) this._abandon(taskId, ownerId, 'dispatch_error');
            return {
                path: 'legacy', mode, fallbackSafe: safe, taskId,
                reason: 'dispatch_error', error: err.message
            };
        }

        if (out.status !== 'completed') {
            const safe = this._safeFallback(taskId);
            if (safe) this._abandon(taskId, ownerId, out.reason || out.status);
            return {
                path: 'legacy', mode, fallbackSafe: safe, taskId,
                reason: out.reason || out.status, dispatch: out
            };
        }

        const saved = this._uow((repos) => repos.tasks.getById(taskId));
        return {
            path: 'engine',
            mode,
            taskId,
            dispatchId: out.dispatchId || null,
            result: (saved && saved.resultSummary) || '',
            mcpTools: []
        };
    }

    /**
     * Task entry. In `on`, the orchestrator owns worker/model/resource selection
     * and the engine owns execution; the legacy EngineDispatch is only used for
     * off/shadow so the P2 flags keep their exact meaning.
     */
    async dispatchTask({ taskId, ownerId, wait = false, timeoutMs = null, taskType = null, workerId = null } = {}) {
        const mode = this.modeFor('task');
        if (mode === 'off') {
            if (this.engineDispatch) {
                return this.engineDispatch.dispatch({ taskId, ownerId, wait, timeoutMs });
            }
            return { engine: false, mode, path: 'legacy', reason: 'entry_task_disabled' };
        }
        if (mode === 'shadow') {
            if (this.engineDispatch) {
                return this.engineDispatch.dispatch({ taskId, ownerId, wait, timeoutMs });
            }
            const task = this._loadTask(taskId, ownerId);
            const comparison = await this.preview({
                ownerId,
                taskType: taskType || (task.metadata && task.metadata.taskType) || 'general',
                estimatedTokens: this._estimate(task)
            });
            this._audit(taskId, 'entry_shadow_compared', { entry: 'task', comparison });
            return { engine: false, mode, path: 'legacy', comparison, reason: 'shadow_only' };
        }

        const task = this._loadTask(taskId, ownerId);
        if (task.status === 'completed' || task.status === 'failed' || task.status === 'cancelled') {
            throw conflictError(`task is ${task.status} and cannot be dispatched`);
        }
        const active = this._activeQueue(taskId);
        if (active) {
            return {
                engine: true, mode, deduped: true, path: 'orchestrator',
                queueId: active.queueId, queueStatus: active.status, reason: 'task_already_queued'
            };
        }

        // P5.18: a named worker (argument or the Task's stored choice) is
        // resolved and validated by the registry inside the orchestrator. It
        // still passes Model Router, worker policy and resource checks; the
        // default auto-provisioned worker is only created for Auto mode.
        const selectedWorkerId = workerId || this._storedWorkerId(task);
        if (!selectedWorkerId) this.ensureDefaultWorker(ownerId);
        this._audit(taskId, 'entry_path_selected', {
            entry: 'task', mode, path: 'orchestrator',
            workerSelection: { mode: selectedWorkerId ? 'manual' : 'auto', workerId: selectedWorkerId }
        });
        const out = await this._orchestratorInstance().dispatch({
            taskId,
            ownerId,
            taskType: taskType || (task.metadata && task.metadata.taskType) || 'general',
            estimatedTokens: this._estimate(task),
            wait,
            timeoutMs,
            workerId: selectedWorkerId
        });
        const safeStatuses = ['no_worker', 'blocked', 'queued', 'runtime_unavailable'];
        const fallbackSafe = safeStatuses.includes(out.status) && this._safeFallback(taskId);
        return {
            engine: true,
            mode,
            path: 'orchestrator',
            deduped: false,
            queued: wait ? undefined : { dispatchId: out.dispatchId, status: out.status },
            executed: wait && out.run ? out.run : null,
            dispatch: out,
            workerId: out.workerId || selectedWorkerId || null,
            workerSelection: out.selection || { mode: selectedWorkerId ? 'manual' : 'auto', requestedWorkerId: selectedWorkerId },
            status: out.status,
            reason: out.reason || null,
            fallbackSafe
        };
    }

    /**
     * Plan entry. The BackgroundExecutionWorker remains the only executor of
     * Plan Steps; this method performs the unified routing/preflight and stamps
     * the Task so the worker, checkpoints and future sessions agree on the
     * selected worker/model. No engine queue row is created for a plan Task.
     */
    async preparePlan({ taskId, ownerId, phase = 'start' } = {}) {
        const mode = this.modeFor('plan');
        if (mode === 'off') return { path: 'legacy', mode, routed: false };
        const task = this._loadTask(taskId, ownerId);

        if (mode === 'shadow') {
            let comparison;
            try {
                comparison = await this.preview({
                    ownerId,
                    taskType: 'planning',
                    estimatedTokens: this._estimate(task)
                });
            } catch (err) {
                comparison = { selected: false, error: err.message };
            }
            this._audit(taskId, 'entry_shadow_compared', { entry: 'plan', phase, comparison });
            return { path: 'legacy', mode, comparison, routed: false };
        }

        if (task.planId && task.executionId && task.workerId) {
            return {
                path: 'background_execution', mode, routed: true, deduped: true,
                workerId: task.workerId, model: task.metadata ? task.metadata.model : null,
                reason: 'plan_already_routed'
            };
        }

        this.ensureDefaultWorker(ownerId);
        const decision = await this.preview({
            ownerId,
            taskType: 'planning',
            estimatedTokens: this._estimate(task)
        });
        if (!decision.selected) {
            this._audit(taskId, 'entry_route_blocked', {
                entry: 'plan', phase, reason: decision.reason || 'no_eligible_model'
            });
            return {
                path: 'background_execution', mode, routed: false,
                fallbackSafe: true, reason: decision.reason || 'no_eligible_model'
            };
        }

        const selected = decision.route.selected;
        try {
            this._uow((repos) => {
                const moved = repos.tasks.updateCas({
                    taskId,
                    ownerId,
                    expected: { expectedStatus: task.status },
                    patch: {
                        workerId: decision.worker.workerId,
                        workerVersion: decision.worker.version,
                        taskType: 'planning',
                        modelProfile: selected.profileId,
                        provider: selected.provider,
                        model: selected.model,
                        runtime: decision.worker.runtime
                    }
                });
                if (moved.missing || moved.conflict) throw conflictError('task changed while routing the plan');
                repos.workerDispatches.create({
                    dispatchId: `dispatch_${crypto.randomBytes(12).toString('hex')}`,
                    taskId,
                    ownerId,
                    workerId: decision.worker.workerId,
                    workerVersion: decision.worker.version,
                    status: 'running',
                    modelProfile: selected.profileId,
                    provider: selected.provider,
                    model: selected.model,
                    reason: { entry: 'plan', phase, owner: 'background_execution' }
                });
            });
        } catch (err) {
            this._audit(taskId, 'entry_route_failed', {
                entry: 'plan', phase, reason: err.code || 'ROUTE_CONFLICT'
            });
            return {
                path: 'background_execution', mode, routed: false,
                fallbackSafe: false, reason: err.code || 'ROUTE_CONFLICT'
            };
        }

        this._audit(taskId, 'entry_path_selected', {
            entry: 'plan', phase, path: 'background_execution',
            workerId: decision.worker.workerId, model: selected.model
        });
        return {
            path: 'background_execution', mode, routed: true,
            workerId: decision.worker.workerId,
            workerVersion: decision.worker.version,
            model: selected.model,
            provider: selected.provider,
            contextPlan: decision.route
        };
    }

    _estimate(task) {
        const prompt = (task.metadata && task.metadata.prompt) || '';
        return estimateTokensDefault(`${task.goal || ''}\n${prompt}`) + PROMPT_OVERHEAD_TOKENS;
    }
}

module.exports = { EntryDispatch, modeFor, ENTRY_MODES, FLAGS, defaultModelPolicy };
