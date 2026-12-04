/**
 * Today AI P2 Task Execution Engine
 *
 * The Orchestrator plans, dispatches, supervises and decides. It does not do the
 * concrete work itself: a Worker Runtime does, behind `runtimeAdapter`.
 *
 * One attempt =
 *   queue claim (lease, dedupe, dependency gate)
 *   → Session (new or rolled-over) + TaskRun (attempt N) + Checkpoint  [1 transaction]
 *   → runtime.run (no DB transaction held)                              [async work]
 *   → outcome: run/checkpoint/task/queue/session + events + outbox      [1 transaction]
 *
 * Failures are classified by the runtime adapter: retryable errors go back to
 * the queue with backoff (Task → blocked), non-retryable errors finish the Task
 * as failed, cancellation ends it as cancelled, and an optional handoff lets a
 * different worker take over instead of failing. A crashed process leaves the
 * run `running`; `RecoveryCoordinator` closes it and requeues the lease.
 */

const { withUnitOfWork, appendEventAndOutbox } = require('../../db/sqliteUnitOfWork');
const {
    validationError, notFoundError, conflictError, asPersistenceError
} = require('../domainErrors');
const {
    assertTaskTransition, outcomeToTaskStatus, outcomeToRunStatus, taskIsTerminal
} = require('./taskStateMachine');
const { normalizeCheckpointState, summarizeCheckpointForPrompt } = require('./checkpointState');
const { ExecutionQueue } = require('./executionQueue');
const { SessionManager } = require('./sessionManager');
const { HandoffManager, buildPackageFromCheckpoint } = require('./handoffManager');
const {
    RuntimeRegistry, createFakeRuntime, OpenCodeCliRuntime, classifyRuntimeError, RuntimeError
} = require('./runtimeAdapter');
const { ContextAssembler } = require('../memory/contextAssembler');
const { KnowledgeContextService } = require('../knowledge/knowledgeContextService');
const { buildContextSnapshot } = require('../memory/contextBudget');

const DEFAULT_TIMEOUT_MS = 600000;
const DEFAULT_LEASE_MS = 30000;
const DEFAULT_RETRY_BACKOFF_MS = 1000;

function nowIso() {
    return new Date().toISOString();
}

function withTimeout(promise, timeoutMs, controller) {
    if (!Number.isInteger(timeoutMs) || timeoutMs <= 0) return promise;
    let timer = null;
    const timeout = new Promise((_, reject) => {
        timer = setTimeout(() => {
            try { controller.abort(); } catch { /* already aborted */ }
            reject(new RuntimeError('TIMEOUT', `execution timed out after ${timeoutMs}ms`, {
                retryable: true, category: 'timeout'
            }));
        }, timeoutMs);
        if (timer.unref) timer.unref();
    });
    return Promise.race([promise, timeout]).finally(() => {
        if (timer) clearTimeout(timer);
    });
}

class TaskExecutionEngine {
    constructor({
        db = null,
        runtimes = null,
        queue = null,
        sessions = null,
        handoffs = null,
        resources = null,
        workerId = 'engine_worker',
        leaseMs = DEFAULT_LEASE_MS,
        defaultTimeoutMs = DEFAULT_TIMEOUT_MS,
        retryBackoffMs = DEFAULT_RETRY_BACKOFF_MS,
        handoffOnExhausted = false,
        contextAssembler = null,
        knowledge = undefined,
        knowledgeTokenBudget = 800,
        contextLimit = 8000,
        modelProfile = null,
        provider = null,
        model = null,
        permissionHandler = null
    } = {}) {
        this.db = db;
        this.runtimes = runtimes || new RuntimeRegistry([createFakeRuntime()]);
        this.queue = queue || new ExecutionQueue({ db });
        this.sessions = sessions || new SessionManager({ db });
        this.handoffs = handoffs || new HandoffManager({ db });
        this.resources = resources || null;
        this.workerId = workerId;
        this.leaseMs = leaseMs;
        this.defaultTimeoutMs = defaultTimeoutMs;
        this.retryBackoffMs = retryBackoffMs;
        this.handoffOnExhausted = handoffOnExhausted;
        // P3: retrieval + context budget run before the attempt transaction, so
        // no long read is held inside a write transaction.
        this.contextAssembler = contextAssembler || new ContextAssembler({ db });
        // P6: Task knowledge retrieval (lexical/hybrid) runs before the attempt,
        // separately from P3 memory. `null` disables it explicitly.
        this.knowledge = knowledge === null ? null : (knowledge || new KnowledgeContextService({ db }));
        this.knowledgeTokenBudget = knowledgeTokenBudget;
        // A configured model profile owns the context window; `contextLimit` is
        // only the explicit fallback when no profile is selected.
        this.contextLimit = contextLimit;
        this.modelProfile = modelProfile;
        this.provider = provider;
        this.model = model;
        this.permissionHandler = permissionHandler || null;
        this.inFlight = new Map(); // taskId -> AbortController
        this.cancelled = new Set();
    }

    static default() {
        const runtimes = new RuntimeRegistry([createFakeRuntime(), new OpenCodeCliRuntime()]);
        return new TaskExecutionEngine({ runtimes });
    }

    _uow(fn) {
        try {
            return withUnitOfWork(fn, { db: this.db });
        } catch (err) {
            throw asPersistenceError(err, 'engine transaction');
        }
    }

    submit({ taskId, ownerId, priority = 1, maxAttempts = 3 } = {}) {
        return this.queue.enqueue({ taskId, ownerId, priority, maxAttempts });
    }

    /**
     * Claim and execute at most one task. Returns { idle: true } when nothing is
     * dispatchable, otherwise the attempt result.
     */
    async runOnce({ workerId = this.workerId, timeoutMs = null, taskId = null, eventSink = null } = {}) {
        // `taskId` scopes the claim: an orchestrator dispatch must run the Task it
        // routed, never whichever unrelated Task happens to sit in the queue.
        const entry = this.queue.claimNext({ workerId, leaseMs: this.leaseMs, taskId });
        if (!entry) return { idle: true };

        try {
            return await this.executeEntry(entry, { workerId, timeoutMs, eventSink });
        } catch (err) {
            // Preparation or finish failed. Never leave the lease held, and never
            // throw out of runOnce: the queue row is the durable truth.
            const classified = classifyRuntimeError(err);
            try {
                this.queue.fail(entry.queueId, {
                    error: `${classified.code}: ${classified.message}`,
                    retryable: classified.retryable,
                    backoffMs: this.retryBackoffMs
                });
            } catch { /* row already terminal (cancelled/completed) */ }
            return { idle: false, outcome: 'failed', taskId: entry.taskId, error: classified };
        }
    }

    /** Drain up to `maxRuns` attempts; stops as soon as the queue is idle. */
    async drain({ maxRuns = 10, workerId = this.workerId, timeoutMs = null } = {}) {
        const results = [];
        for (let i = 0; i < maxRuns; i++) {
            const out = await this.runOnce({ workerId, timeoutMs });
            if (out.idle) break;
            results.push(out);
        }
        return results;
    }

    _taskContext(repos, taskId) {
        const task = repos.tasks.getById(taskId);
        if (!task) throw notFoundError(`task ${taskId} does not exist`);
        const metadata = task.metadata || {};
        return {
            task,
            ownerId: task.ownerId,
            projectId: task.projectId,
            workspaceId: task.workspaceId,
            prompt: metadata.prompt || task.goal || task.title,
            runtimeName: metadata.runtime || 'fake_runtime',
            // P4: the Orchestrator records which worker/model this Task runs on.
            // The engine obeys it; it never selects a model itself.
            modelProfile: metadata.modelProfile || null,
            provider: metadata.provider || null,
            model: metadata.model || null
        };
    }

    _latestCheckpoint(repos, taskId, ownerId) {
        const rows = repos.agentCheckpoints.listByOwner(ownerId, { limit: 200 })
            .filter(row => row.taskId === taskId);
        return rows.length ? rows[0] : null;
    }

    /**
     * Phase 1: durable start. Everything here is one transaction so a crash can
     * never leave a run without its session or a task without its run.
     */
    prepareAttempt(entry, { workerId, context = null } = {}) {
        return this._uow((repos) => {
            const ctx = this._taskContext(repos, entry.taskId);
            const previous = this._latestCheckpoint(repos, ctx.task.taskId, ctx.ownerId);
            const fromStatus = ctx.task.status;
            if (taskIsTerminal(fromStatus)) {
                throw conflictError(`task ${ctx.task.taskId} is ${fromStatus} and cannot run`);
            }
            assertTaskTransition(fromStatus, 'running');

            const session = repos.engine.sessionLifecycle.create({
                projectId: ctx.projectId,
                workspaceId: ctx.workspaceId,
                parentSessionId: previous && previous.sessionId ? previous.sessionId : null,
                contextLimitTokens: 0,
                status: 'active'
            });

            const run = repos.runs.create({
                taskId: ctx.task.taskId,
                workspaceId: ctx.workspaceId,
                workerId
            });
            repos.sessions.attachRun(session.sessionId, run.runId,
                previous && previous.sessionId === session.sessionId ? 'resumed' : 'attached');

            const moved = repos.tasks.updateCas({
                taskId: ctx.task.taskId,
                ownerId: ctx.ownerId,
                expected: { expectedStatus: fromStatus },
                patch: { status: 'running', errorSummary: null }
            });
            if (moved.missing || moved.conflict) {
                throw conflictError(`task ${ctx.task.taskId} changed while starting the attempt`);
            }

            const checkpointBrief = previous && previous.state && context
                ? `\n\nPrevious attempt context:\n${summarizeCheckpointForPrompt(previous.state)}`
                : '';
            const checkpoint = repos.agentCheckpoints.create({
                checkpointId: `checkpoint_${require('crypto').randomBytes(12).toString('hex')}`,
                ownerId: ctx.ownerId,
                taskId: ctx.task.taskId,
                runId: run.runId,
                sessionId: session.sessionId,
                workspaceId: ctx.workspaceId,
                status: 'running',
                state: normalizeCheckpointState({
                    taskGoal: ctx.task.goal || ctx.task.title,
                    remainingWork: previous && previous.state ? previous.state.remainingWork : [ctx.task.goal],
                    decisions: previous && previous.state ? previous.state.decisions : [],
                    constraints: previous && previous.state ? previous.state.constraints : [],
                    nextSteps: previous && previous.state ? previous.state.nextSteps : [],
                    progress: { phase: 'executing', step: null, total: null },
                    refs: {
                        taskId: ctx.task.taskId,
                        runId: run.runId,
                        sessionId: session.sessionId,
                        previousCheckpointId: previous ? previous.checkpointId : null
                    },
                }),
                // The checkpoint carries the context provenance so a resume or
                // handoff can rebuild the same memory view (P3 ↔ P2 link).
                memoryRefs: context ? context.memoryRefs : [],
                contextTokens: context ? context.measurement.total : 0
            });

            if (context) {
                // `normalizeCheckpointState` keeps the P2 state contract; the P3
                // provenance is attached after normalization so it survives both
                // prepare and finish without widening the core state schema.
                repos.agentCheckpoints.updateCas(checkpoint.checkpointId, {
                    state: {
                        ...checkpoint.state,
                        memoryRefs: context.memoryRefs,
                        contextTokens: context.measurement.total
                    }
                }, checkpoint.version);
                repos.engine.snapshots.create({
                    sessionId: session.sessionId,
                    taskId: ctx.task.taskId,
                    runId: run.runId,
                    checkpointId: checkpoint.checkpointId,
                    tokensUsed: context.measurement.total,
                    summary: buildContextSnapshot({
                        task: ctx.task,
                        run,
                        session,
                        checkpoint,
                        context: context.snapshot,
                        suggestions: context.stagesApplied
                    })
                });
            }

            appendEventAndOutbox(repos, {
                taskId: ctx.task.taskId,
                runId: run.runId,
                eventType: 'task_run_started',
                payload: {
                    runId: run.runId,
                    attemptNumber: run.attemptNumber,
                    workerId,
                    sessionId: session.sessionId,
                    checkpointId: checkpoint.checkpointId,
                    previousCheckpointId: previous ? previous.checkpointId : null,
                    runtime: ctx.runtimeName
                },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(ctx.task.taskId, 'task_run_started')
            });

            return {
                task: { ...ctx.task, status: 'running' },
                prompt: `${context ? context.prompt : ctx.prompt}${checkpointBrief}`.trim(),
                runtimeName: ctx.runtimeName,
                ownerId: ctx.ownerId,
                run,
                session,
                checkpoint,
                previousCheckpoint: previous ? { checkpointId: previous.checkpointId, state: previous.state } : null
            };
        });
    }

    /**
     * Phase 3: durable finish. `runtimeEvents` are flushed here (not mid-run) so
     * the attempt's audit trail commits together with its status.
     */
    finishAttempt(attempt, {
        outcome, result = null, error = null, runtimeEvents = [], retryable = true, memoryCandidates = []
    } = {}) {
        return this._uow((repos) => {
            const { task, run, session, checkpoint, ownerId } = attempt;
            const taskTarget = outcomeToTaskStatus(outcome);
            const runTarget = outcomeToRunStatus(outcome);

            const finishedRun = repos.runs.transition(run.runId, runTarget, {
                expectedStatuses: ['running'],
                failureReason: outcome === 'completed' ? null : (error && error.code) || outcome
            });
            if (!finishedRun) {
                throw conflictError(`run ${run.runId} changed before finishing`);
            }

            const checkpointTarget = outcome === 'completed' ? 'completed'
                : outcome === 'aborted' ? 'cancelled' : 'failed';
            const currentCheckpoint = repos.agentCheckpoints.getById(checkpoint.checkpointId);
            const savedCheckpoint = repos.agentCheckpoints.updateCas(
                checkpoint.checkpointId,
                {
                    status: checkpointTarget,
                    state: Object.assign(normalizeCheckpointState({
                        ...currentCheckpoint.state,
                        progress: { phase: outcome, step: null, total: null },
                        lastError: error ? error.message : null,
                        completedWork: outcome === 'completed'
                            ? [...(currentCheckpoint.state.completedWork || []), String(result || 'completed').slice(0, 2000)]
                            : (currentCheckpoint.state.completedWork || []),
                        remainingWork: outcome === 'completed' ? [] : (currentCheckpoint.state.remainingWork || []),
                        memoryRefs: currentCheckpoint.state.memoryRefs || [],
                        contextTokens: currentCheckpoint.state.contextTokens || 0
                    }), {
                        memoryRefs: currentCheckpoint.state.memoryRefs || [],
                        contextTokens: currentCheckpoint.state.contextTokens || 0
                    })
                },
                currentCheckpoint.version
            );
            if (!savedCheckpoint.record) throw conflictError('checkpoint changed while finishing the attempt');

            const queueRow = repos.engine.queue.getById(attempt.queueId || attempt.queueEntry.queueId);
            let queueAfter = null;
            if (outcome === 'completed') {
                queueAfter = repos.engine.queue.complete(queueRow.queueId, { workerId: attempt.workerId });
            } else if (outcome === 'aborted') {
                queueAfter = repos.engine.queue.cancel(queueRow.queueId, { reason: 'cancelled' });
            } else {
                queueAfter = repos.engine.queue.fail(queueRow.queueId, {
                    error: `${(error && error.code) || outcome}: ${(error && error.message) || outcome}`,
                    retryable,
                    backoffMs: this.retryBackoffMs
                });
            }

            let taskAfter;
            let handoff = null;
            const exhausted = outcome !== 'completed' && outcome !== 'aborted'
                && retryable && queueAfter && queueAfter.status === 'failed'
                && this.handoffOnExhausted;

            if (exhausted) {
                assertTaskTransition(task.status, 'handoff');
                handoff = repos.engine.handoffs.create({
                    taskId: task.taskId,
                    runId: run.runId,
                    sessionId: session.sessionId,
                    fromWorkerId: attempt.workerId,
                    toWorkerId: null,
                    direction: 'worker_to_worker',
                    reason: 'retries_exhausted',
                    packageData: buildPackageFromCheckpoint({
                        taskGoal: task.goal || task.title,
                        checkpointState: savedCheckpoint.record.state,
                        knownIssues: [error ? error.message : 'retries exhausted'],
                        nextSteps: ['Retry the task with another worker after reviewing the checkpoint'],
                        memoryRefs: savedCheckpoint.record.state.memoryRefs || [],
                        contextTokens: savedCheckpoint.record.state.contextTokens || 0,
                        refs: {
                            taskId: task.taskId,
                            runId: run.runId,
                            sessionId: session.sessionId,
                            checkpointId: checkpoint.checkpointId
                        }
                    })
                });
                taskAfter = repos.tasks.updateCas({
                    taskId: task.taskId,
                    ownerId,
                    expected: { expectedStatus: task.status },
                    patch: { status: 'handoff', errorSummary: 'retries exhausted; handoff created' }
                }).record;
            } else if (outcome === 'completed' || outcome === 'aborted' || !queueAfter || queueAfter.status === 'failed') {
                const target = outcome === 'completed' ? 'completed'
                    : outcome === 'aborted' ? 'cancelled' : 'failed';
                assertTaskTransition(task.status, target);
                taskAfter = repos.tasks.updateCas({
                    taskId: task.taskId,
                    ownerId,
                    expected: { expectedStatus: task.status },
                    patch: {
                        status: target,
                        resultSummary: outcome === 'completed' ? String(result || '').slice(0, 2000) : null,
                        errorSummary: outcome === 'completed' ? null : (error ? error.message : null)
                    }
                }).record;
            } else {
                assertTaskTransition(task.status, 'blocked');
                taskAfter = repos.tasks.updateCas({
                    taskId: task.taskId,
                    ownerId,
                    expected: { expectedStatus: task.status },
                    patch: { status: 'blocked', errorSummary: 'retry scheduled' }
                }).record;
            }
            if (!taskAfter) throw conflictError('task changed while finishing the attempt');

            const sessionTarget = outcome === 'completed' ? 'completed'
                : outcome === 'aborted' ? 'cancelled' : (taskAfter.status === 'blocked' ? 'paused' : 'failed');
            const endedSession = repos.engine.sessionLifecycle.transition(session.sessionId, sessionTarget, {
                expectedStatuses: ['active'], reason: `attempt_${outcome}`
            });

            const eventType = outcome === 'completed' ? 'task_completed'
                : outcome === 'aborted' ? 'task_cancelled'
                    : (taskAfter.status === 'blocked' ? 'task_retry_scheduled' : 'task_failed');
            appendEventAndOutbox(repos, {
                taskId: task.taskId,
                runId: run.runId,
                eventType,
                payload: {
                    runId: run.runId,
                    attemptNumber: run.attemptNumber,
                    outcome,
                    error: error ? { code: error.code, message: error.message } : null,
                    queueStatus: queueAfter ? queueAfter.status : null,
                    handoffId: handoff ? handoff.handoffId : null
                },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(task.taskId, eventType)
            });

            // P3: worker-submitted knowledge becomes `candidate` memory with
            // provenance. It is never auto-verified, and a malformed candidate is
            // skipped instead of failing the whole attempt.
            // Only a successful attempt creates knowledge. A failed/cancelled one
            // cannot leave half-verified facts behind, and retries stay idempotent.
            const candidates = outcome === 'completed' && Array.isArray(memoryCandidates)
                ? memoryCandidates.slice(0, 10)
                : [];
            for (const candidate of candidates) {
                const title = candidate && typeof candidate.title === 'string' ? candidate.title.trim() : '';
                const content = candidate && typeof candidate.content === 'string' ? candidate.content.trim() : '';
                const category = candidate && typeof candidate.category === 'string' ? candidate.category : 'context';
                if (!title || !content) continue;
                if (!['fact', 'decision', 'architecture', 'progress', 'preference', 'lesson', 'context'].includes(category)) continue;
                try {
                    repos.memories.create({
                        projectId: task.projectId,
                        taskId: task.taskId,
                        ownerId,
                        level: 'project',
                        category,
                        title: title.slice(0, 200),
                        content: content.slice(0, 20000),
                        tags: Array.isArray(candidate.tags) ? candidate.tags.slice(0, 20).map(String) : [],
                        source: {
                            kind: 'worker',
                            runId: run.runId,
                            sessionId: session.sessionId,
                            runtime: attempt.runtimeName,
                            workerId: attempt.workerId
                        },
                        confidence: typeof candidate.confidence === 'number' ? candidate.confidence : 0.5,
                        importance: Number.isInteger(candidate.importance) ? candidate.importance : 3,
                        status: 'candidate',
                        // Retry/resume must not produce a second identical memory.
                        dedupe: true
                    });
                } catch { /* duplicate title or invalid row: keep the attempt result */ }
            }

            for (const evt of runtimeEvents.slice(0, 50)) {
                appendEventAndOutbox(repos, {
                    taskId: task.taskId,
                    runId: run.runId,
                    eventType: 'runtime_event',
                    payload: { type: evt && evt.type ? String(evt.type) : 'unknown', runtime: attempt.runtimeName },
                    operation: 'UPDATE',
                    ordinal: repos.events.countByTaskAndType(task.taskId, 'runtime_event')
                });
            }

            appendEventAndOutbox(repos, {
                taskId: task.taskId,
                runId: run.runId,
                eventType: 'task_run_finished',
                payload: {
                    runId: run.runId,
                    status: runTarget,
                    sessionId: session.sessionId,
                    sessionStatus: endedSession ? endedSession.status : null,
                    checkpointId: checkpoint.checkpointId
                },
                operation: 'UPDATE',
                ordinal: repos.events.countByTaskAndType(task.taskId, 'task_run_finished')
            });

            return {
                taskId: task.taskId,
                outcome,
                // Routing (P4) needs the retry classification; a bare outcome is not
                // enough to decide between retry and escalation.
                retryable,
                error: error ? { code: error.code || 'RUNTIME_ERROR', retryable } : null,
                taskStatus: taskAfter.status,
                runStatus: runTarget,
                queueStatus: queueAfter ? queueAfter.status : null,
                sessionStatus: endedSession ? endedSession.status : null,
                checkpointId: checkpoint.checkpointId,
                handoffId: handoff ? handoff.handoffId : null
            };
        });
    }

    async executeEntry(entry, { workerId = this.workerId, timeoutMs = null, eventSink = null } = {}) {
        // Resolve the runtime BEFORE creating a run: an unregistered runtime is a
        // configuration error and must not leave a half-started attempt behind.
        const pre = this._uow((repos) => this._taskContext(repos, entry.taskId));
        const runtimeName = pre.runtimeName;
        const adapter = this.runtimes.get(runtimeName);

        let context = null;
        let knowledgeContext = null;
        if (this.knowledge) {
            try {
                knowledgeContext = await this.knowledge.forTask({
                    ownerId: pre.ownerId,
                    taskId: pre.task.taskId,
                    projectId: pre.projectId,
                    workspaceId: pre.workspaceId,
                    query: pre.prompt || pre.task.goal || pre.task.title || '',
                    workerId,
                    tokenBudget: this.knowledgeTokenBudget
                });
            } catch {
                // Knowledge retrieval must never block execution.
                knowledgeContext = null;
            }
        }
        try {
            context = this.contextAssembler.build({
                ownerId: pre.ownerId,
                projectId: pre.projectId,
                taskId: pre.task.taskId,
                goal: pre.task.goal || pre.task.title,
                prompt: pre.prompt,
                budgetLimit: this.contextLimit,
                modelProfile: pre.modelProfile || this.modelProfile,
                provider: pre.provider || this.provider,
                model: pre.model || this.model,
                knowledge: knowledgeContext
            });
        } catch (err) {
            // Retrieval must never block execution: run with the raw prompt and
            // let the error surface on the attempt's runtime event path.
            context = null;
        }

        const attempt = this.prepareAttempt(entry, { workerId, context });
        attempt.queueId = entry.queueId;
        attempt.queueEntry = entry;
        attempt.workerId = workerId;

        // Stage 5 of the budget protocol needs a real session, which only exists
        // after the attempt transaction. Roll over here (Task and Run untouched)
        // so the runtime works in the new session instead of losing history.
        if (context && context.needsRollover) {
            try {
                const rolled = this.sessions.rollover({
                    sessionId: attempt.session.sessionId,
                    taskId: attempt.task.taskId,
                    runId: attempt.run.runId,
                    checkpointId: attempt.checkpoint.checkpointId,
                    summary: {
                        tokensUsed: context.measurement.total,
                        memoryRefs: context.memoryRefs
                    },
                    contextLimitTokens: context.contextProfile ? context.contextProfile.limit : null
                });
                this._uow((repos) => repos.sessions.attachRun(rolled.session.sessionId, attempt.run.runId, 'rollover'));
                attempt.session = rolled.session;
                attempt.rollover = {
                    fromSessionId: rolled.previous.sessionId,
                    toSessionId: rolled.session.sessionId,
                    snapshotId: rolled.snapshot.snapshotId
                };
            } catch { /* no rollover is better than a failed attempt; checkpoint keeps state */ }
        }

        const controller = new AbortController();
        this.inFlight.set(attempt.task.taskId, controller);
        this.cancelled.delete(attempt.task.taskId);

        const events = [];
        let out;
        try {
            out = await withTimeout(adapter.run({
                task: attempt.task,
                prompt: attempt.prompt,
                sessionId: attempt.session.sessionId,
                runId: attempt.run.runId,
                workspaceId: attempt.task.workspaceId || null,
                signal: controller.signal,
                timeoutMs: timeoutMs || this.defaultTimeoutMs,
                permissionHandler: this.permissionHandler
                    ? (request) => this.permissionHandler(request, {
                        task: attempt.task, ownerId: attempt.task.ownerId, runId: attempt.run.runId
                    })
                    : undefined,
                onEvent: (evt) => {
                    events.push(evt);
                    if (events.length > 50) events.shift();
                    if (typeof eventSink === 'function') {
                        try { eventSink(evt); } catch { /* live stream must not break execution */ }
                    }
                }
            }), timeoutMs || this.defaultTimeoutMs, controller);
        } catch (err) {
            const classified = classifyRuntimeError(err);
            out = {
                outcome: classified.code === 'TIMEOUT' ? 'timeout' : 'failed',
                result: null,
                events,
                error: classified
            };
        } finally {
            this.inFlight.delete(attempt.task.taskId);
        }

        const wasCancelled = this.cancelled.has(attempt.task.taskId);
        this.cancelled.delete(attempt.task.taskId);
        if (wasCancelled && out.outcome !== 'aborted') {
            out = { ...out, outcome: 'aborted', error: { code: 'ABORTED', retryable: false, category: 'cancelled', message: 'cancelled' } };
        }

        const error = out.error || null;
        const retryable = error ? Boolean(error.retryable) : true;
        const finished = this.finishAttempt(attempt, {
            outcome: out.outcome,
            result: out.result,
            error,
            runtimeEvents: [...events, ...(Array.isArray(out.events) ? out.events : [])],
            retryable,
            memoryCandidates: Array.isArray(out.memoryCandidates) ? out.memoryCandidates : []
        });
        return { idle: false, ...finished };
    }

    /**
     * Cooperative cancellation: abort the in-flight runtime and settle the
     * durable state even if the runtime ignores the signal.
     */
    async cancelTask({ taskId, ownerId, reason = 'cancelled_by_operator' } = {}) {
        if (!taskId) throw validationError('taskId is required');
        const task = this._uow((repos) => {
            const row = ownerId ? repos.tasks.getByOwner(taskId, ownerId) : repos.tasks.getById(taskId);
            if (!row) throw notFoundError(`task ${taskId} does not exist`);
            return row;
        });

        const controller = this.inFlight.get(taskId);
        if (controller) {
            // In-flight: abort and let finishAttempt settle run/task/queue in one
            // transaction, so cancellation and completion can never both win.
            this.cancelled.add(taskId);
            try { controller.abort(); } catch { /* already aborted */ }
            return { taskId, cancelRequested: true, inFlight: true };
        }

        const active = this._uow((repos) => repos.engine.queue.getActiveForTask(taskId));
        if (active) {
            try { this.queue.cancel(active.queueId, { reason }); } catch { /* already terminal */ }
        }

        if (!taskIsTerminal(task.status)) {
            return this._uow((repos) => {
                const fresh = repos.tasks.getById(taskId);
                const target = 'cancelled';
                const moved = repos.tasks.updateCas({
                    taskId,
                    ownerId: fresh.ownerId,
                    expected: { expectedStatus: fresh.status },
                    patch: { status: target, errorSummary: reason }
                });
                if (moved.missing || moved.conflict) throw conflictError('task changed while cancelling');
                for (const run of repos.runs.listByTask(taskId)) {
                    if (run.status === 'running') {
                        repos.runs.transition(run.runId, 'aborted', {
                            expectedStatuses: ['running'], failureReason: reason
                        });
                    }
                }
                for (const session of repos.engine.sessionLifecycle.listByProject(fresh.projectId, { status: 'active', limit: 50 })) {
                    if (session.workspaceId && fresh.workspaceId && session.workspaceId !== fresh.workspaceId) continue;
                    repos.engine.sessionLifecycle.transition(session.sessionId, 'cancelled', {
                        expectedStatuses: ['active', 'created', 'paused'], reason
                    });
                }
                appendEventAndOutbox(repos, {
                    taskId,
                    eventType: 'task_cancelled',
                    payload: { reason, previousStatus: fresh.status },
                    operation: 'UPDATE',
                    ordinal: repos.events.countByTaskAndType(taskId, 'task_cancelled')
                });
                return moved.record;
            });
        }
        return task;
    }

    /** Checkpoint-aware brief for an external caller/resumer. */
    renderResumeBrief(taskId, ownerId) {
        const checkpoint = this._uow((repos) => this._latestCheckpoint(repos, taskId, ownerId));
        if (!checkpoint) return null;
        return {
            checkpointId: checkpoint.checkpointId,
            sessionId: checkpoint.sessionId,
            version: checkpoint.version,
            brief: summarizeCheckpointForPrompt(checkpoint.state)
        };
    }

    status() {
        return {
            workerId: this.workerId,
            inFlight: Array.from(this.inFlight.keys()),
            runtimes: this.runtimes.list(),
            queue: this.queue.stats()
        };
    }
}

module.exports = {
    TaskExecutionEngine,
    DEFAULT_TIMEOUT_MS,
    DEFAULT_LEASE_MS
};
