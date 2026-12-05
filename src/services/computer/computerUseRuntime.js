/**
 * P10 Computer Use runtime adapter.
 *
 * Registers as `computer_use` in the P2 RuntimeRegistry, so the existing
 * WorkerOrchestrator dispatch path can run a structured computer plan without a
 * second dispatcher. The plan must already be in the Task metadata
 * (`metadata.computerPlan`) or passed as `ctx.computerPlan`; this adapter never
 * asks a model to invent one.
 *
 * Outcome mapping matches the engine contract:
 *   completed | failed | timeout | aborted
 */
const { ComputerSessionService } = require('./sessionService');
const { ComputerArtifactStore } = require('./artifactStore');
const { createDefaultComputerDriverRegistry } = require('./driverRegistry');

function createComputerUseRuntime({
    db = null, sessionService = null, drivers = null, name = 'computer_use', artifactsBaseDir = null
} = {}) {
    let service = sessionService;
    const registry = drivers || createDefaultComputerDriverRegistry();

    function getService() {
        if (!service) {
            service = new ComputerSessionService({
                db,
                drivers: registry,
                artifacts: artifactsBaseDir ? new ComputerArtifactStore({ db, baseDir: artifactsBaseDir }) : null
            });
        }
        return service;
    }

    return {
        name,
        version: '1.0.0',
        capabilities: {
            streaming: false, structuredEvents: true, cancellation: true,
            checkpointing: true, computerUse: true
        },
        async probe() {
            if (!registry.has('fake_browser')) {
                return { available: false, version: '1.0.0', reason: 'computer_drivers_missing' };
            }
            return { available: true, version: '1.0.0', reason: null };
        },
        async run(ctx = {}) {
            const task = ctx.task || null;
            if (!task) {
                return { outcome: 'failed', result: null, events: [], error: { code: 'COMPUTER_TASK_REQUIRED', retryable: false } };
            }
            const ownerId = ctx.ownerId || task.ownerId;
            const plan = ctx.computerPlan || (task.metadata && task.metadata.computerPlan) || null;
            if (!plan) {
                return {
                    outcome: 'failed', result: null, events: [],
                    error: { code: 'COMPUTER_PLAN_REQUIRED', retryable: false, message: 'task metadata.computerPlan is required' }
                };
            }
            const driverName = ctx.driver
                || (task.metadata && task.metadata.computerDriver)
                || (plan && plan.driver)
                || 'fake_browser';
            const emit = typeof ctx.onEvent === 'function' ? ctx.onEvent : () => {};

            try {
                const created = getService().create({
                    ownerId,
                    taskId: task.taskId,
                    runId: ctx.runId || null,
                    workerId: ctx.workerId || task.workerId,
                    driver: driverName,
                    plan,
                    scope: (plan && plan.scope) || (task.metadata && task.metadata.computerScope) || {},
                    maxSteps: (plan && plan.maxSteps) || 40
                });
                const sessionId = created.session.sessionId;
                emit({ type: 'runtime_started', runtime: name, sessionId });
                const result = await getService().start(sessionId, ownerId);
                const status = result.session ? result.session.status : 'failed';
                if (ctx.signal && ctx.signal.aborted) {
                    getService().cancel(sessionId, ownerId, { reason: 'runtime_aborted' });
                    return { outcome: 'aborted', result: { sessionId }, events: [], error: null };
                }
                if (status === 'completed') {
                    return {
                        outcome: 'completed',
                        result: `computer session ${sessionId} completed`,
                        events: [{ type: 'runtime_completed', runtime: name, sessionId }],
                        error: null,
                        sessionId
                    };
                }
                const lastError = result.session && result.session.lastError;
                return {
                    outcome: status === 'cancelled' ? 'aborted' : 'failed',
                    result: { sessionId, status },
                    events: [{ type: 'runtime_failed', runtime: name, sessionId, code: lastError || status }],
                    error: { code: lastError || 'COMPUTER_SESSION_FAILED', retryable: false, category: 'computer' },
                    sessionId
                };
            } catch (err) {
                return {
                    outcome: 'failed', result: null, events: [],
                    error: { code: (err && err.code) || 'COMPUTER_RUNTIME_FAILED', retryable: false, category: 'computer', message: (err && err.message) || 'computer runtime failed' }
                };
            }
        }
    };
}

module.exports = { createComputerUseRuntime };
