// Agent Orchestrator: User task -> tool/runtime selection -> execution.
//
// Layering (Vercel-safe):
//   routes -> agentOrchestrator -> runtime (opencodeRuntime by default)
//                                -> tools/toolRegistry (validation only)
// The orchestrator never imports OpenCode HTTP, child processes, sessions
// stores, or any runtime-specific API. Runtimes are swappable via
// registerRuntime(); tools are validated against the registry (empty in
// production this round — extension point, not a feature).
//
// Task lifecycle: queued -> running -> completed | failed | aborted | timeout.
// Executions stay synchronous from the caller's perspective (no queue yet);
// the model never assumes HTTP must wait — callers stream or poll.
//
// P1.5 persistence: SQLite is the single write authority. `tasks` below is an
// execution controller (in-flight records, AbortController lookup, fast reads),
// never a competing data source. Every durable change goes through
// orchestratorPersistence, which writes Task/TaskRun/Session/Event/Outbox inside
// one transaction. There is no shadow SQL and no `catch (err) {}`: a failed
// create or run-start aborts the operation, and a failed status write is
// reported through `persistenceError` instead of being swallowed.
const crypto = require('crypto');
const { validateAll: validateTools } = require('./tools/toolRegistry');
const opencodeRuntime = require('./opencodeRuntime');
const agentCore = require('../agent/core');
const persistence = require('./orchestratorPersistence');
const { asPersistenceError } = require('./domainErrors');

const runtimes = new Map([['opencode', opencodeRuntime]]);
const tasks = new Map(); // id -> execution record (runtime state, not authority)
const controllers = new Map(); // taskId -> AbortController (in-flight)
const activeRuns = new Map(); // taskId -> { runId, sessionId } for persisted attempts
let sqliteSyncEnabled = true;

function setSqliteSyncForTests(enabled) {
    sqliteSyncEnabled = !!enabled;
}

function persistenceEnabled() {
    return sqliteSyncEnabled;
}

const STATUSES = ['queued', 'running', 'completed', 'failed', 'aborted', 'timeout'];
const TERMINAL = new Set(['completed', 'failed', 'aborted', 'timeout']);

function taskError(status, message) {
    const err = new Error(message);
    err.code = 'TASK_INVALID';
    err.status = status;
    return err;
}

function registerRuntime(name, impl) {
    if (typeof name !== 'string' || !/^[a-z][a-z0-9_-]{0,63}$/.test(name)) {
        throw taskError(400, 'runtime name must match /^[a-z][a-z0-9_-]{0,63}$/');
    }
    for (const fn of ['execute', 'executeStream', 'abort', 'health']) {
        if (!impl || typeof impl[fn] !== 'function') {
            throw taskError(400, `runtime "${name}" must implement ${fn}()`);
        }
    }
    if (runtimes.has(name)) throw taskError(409, `runtime already registered: ${name}`);
    runtimes.set(name, impl);
    return impl;
}

function unregisterRuntime(name) {
    return runtimes.delete(name);
}

function selectRuntime(task) {
    const name = (task && task.runtime) || 'opencode';
    const runtime = runtimes.get(name);
    if (!runtime) throw taskError(400, `unknown runtime: ${name}`);
    return runtime;
}

function publicTask(task) {
    return {
        id: task.id,
        sessionId: task.sessionId,
        owner: task.owner,
        runtime: task.runtime,
        tools: task.tools.slice(),
        status: task.status,
        createdAt: task.createdAt,
        startedAt: task.startedAt,
        finishedAt: task.finishedAt,
        result: task.result || null,
        error: task.error || null,
        // Non-null when a durable write failed: the caller must not assume the
        // returned state survived a restart.
        persistenceError: task.persistenceError || null
    };
}

function createTask({ prompt = null, sessionId, owner = 'unknown', runtime = 'opencode', tools = [] } = {}) {
    if (!sessionId || typeof sessionId !== 'string') {
        throw taskError(400, 'task requires sessionId');
    }
    if (prompt !== null && prompt !== undefined && (typeof prompt !== 'string' || !prompt.trim())) {
        throw taskError(400, 'task prompt must be a non-empty string');
    }
    if (!runtimes.has(runtime)) throw taskError(400, `unknown runtime: ${runtime}`);
    const toolNames = validateTools(tools);
    const now = Date.now();
    const task = {
        id: crypto.randomUUID(),
        sessionId,
        owner,
        prompt: prompt ? prompt.trim() : null,
        runtime,
        tools: toolNames,
        status: 'queued',
        createdAt: now,
        startedAt: null,
        finishedAt: null,
        result: null,
        error: null
    };

    // Persist first: if SQLite rejects the task there is no in-memory ghost.
    if (persistenceEnabled()) {
        try {
            persistence.recordTaskCreated(task);
        } catch (err) {
            throw asPersistenceError(err, 'orchestrator task create');
        }
    }

    tasks.set(task.id, task);
    return publicTask(task);
}

function getTask(id) {
    let task = tasks.get(id);
    if (!task && persistenceEnabled()) {
        try {
            const durable = persistence.getPersistedTask(id);
            if (durable) {
                task = durable;
                tasks.set(task.id, task);
            }
        } catch (err) {
            const wrapped = asPersistenceError(err, 'orchestrator task read');
            const notFound = new Error(wrapped.message);
            notFound.code = wrapped.code;
            notFound.cause = wrapped;
            throw notFound;
        }
    }
    return task ? publicTask(task) : null;
}

/**
 * Record a terminal/non-terminal status.
 * Returns null on success, or the persistence error (also kept on the task as
 * `persistenceError`) — callers decide whether to fail the operation.
 */
function setStatus(task, status, extra) {
    const previousStatus = task.status;
    task.status = status;
    task.finishedAt = Date.now();
    if (extra && extra.result !== undefined) task.result = extra.result;
    if (extra && extra.error !== undefined) task.error = extra.error;
    if (!persistenceEnabled()) return null;

    const run = activeRuns.get(task.id) || null;
    let failure = null;
    try {
        if (run) {
            persistence.recordRunFinished(task, run.runId, {
                status,
                failureReason: task.error || null
            });
        }
        persistence.recordTaskStatus(task, { previousStatus });
        task.persistenceError = null;
    } catch (err) {
        failure = asPersistenceError(err, 'orchestrator task status');
        task.persistenceError = failure.message;
        console.error('[agentOrchestrator] persistence failure', {
            taskId: task.id,
            runId: run ? run.runId : null,
            status,
            code: failure.code
        });
    } finally {
        if (run && TERMINAL.has(status)) activeRuns.delete(task.id);
    }
    return failure;
}

/** Open a durable attempt (Session + TaskRun) before execution starts. */
function beginRun(task, { workerId = 'opencode_runtime' } = {}) {
    if (!persistenceEnabled()) return;
    try {
        const started = persistence.recordRunStarted(task, { workerId });
        activeRuns.set(task.id, {
            runId: started.run.runId,
            sessionId: started.session.sessionId
        });
        task.persistenceError = null;
    } catch (err) {
        throw asPersistenceError(err, 'orchestrator run start');
    }
}

function abortBeforeStart(task) {
    controllers.delete(task.id);
    const failure = setStatus(task, 'aborted', { error: 'aborted' });
    const err = new Error('aborted');
    err.code = 'ABORTED';
    if (failure) err.persistenceError = failure;
    throw err;
}

async function runTask(id, { signal = null, timeoutMs = 600000 } = {}) {
    const task = tasks.get(id);
    if (!task) throw taskError(404, `unknown task: ${id}`);
    if (task.status !== 'queued') throw taskError(409, `task already ${task.status}`);
    const runtime = selectRuntime(task);
    const controller = new AbortController();
    controllers.set(id, controller);
    const onExternalAbort = () => { try { controller.abort(); } catch {} };

    if (signal) {
        if (signal.aborted) abortBeforeStart(task);
        signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    task.status = 'running';
    task.startedAt = Date.now();
    try {
        beginRun(task, { workerId: `runtime:${task.runtime}` });
    } catch (err) {
        controller.abort();
        controllers.delete(id);
        task.status = 'queued';
        task.startedAt = null;
        if (signal) signal.removeEventListener('abort', onExternalAbort);
        throw err;
    }
    try {
        if (!task.prompt) throw taskError(400, 'task has no prompt to run');
        // Phase 1-A: use AgentCore when tools are requested, otherwise direct runtime (keeps existing P0 tests green)
        let out;
        if (task.tools && task.tools.length > 0) {
            out = await agentCore.run(task, { signal: controller.signal, timeoutMs });
        } else {
            const selected = selectRuntime(task);
            out = await selected.execute({
                prompt: task.prompt,
                workspaceId: task.sessionId,
                sessionId: task.sessionId,
                tools: task.tools,
                signal: controller.signal,
                timeoutMs
            });
        }
        const result = typeof out === 'string' ? { result: out, mcpTools: [] } : out;
        const persistFailure = setStatus(task, 'completed', { result });
        if (persistFailure) throw persistFailure;
        return result;
    } catch (err) {
        const code = err && err.code;
        if (code === 'PERSISTENCE_FAILED') {
            // Task completed in the runtime but the durable write failed; the
            // status has already been reported on the task, do not overwrite it
            // with a second (misleading) failure write.
            throw err;
        }
        const status = code === 'ABORTED' ? 'aborted' : code === 'TIMEOUT' ? 'timeout' : 'failed';
        const persistFailure = setStatus(task, status, { error: (err && err.message ? err.message : 'failed').slice(0, 500) });
        if (persistFailure) err.persistenceError = persistFailure;
        throw err;
    } finally {
        if (signal) signal.removeEventListener('abort', onExternalAbort);
        controllers.delete(id);
    }
}

async function streamTask(id, { signal = null, timeoutMs = 600000, onEvent = null } = {}) {
    const task = tasks.get(id);
    if (!task) throw taskError(404, `unknown task: ${id}`);
    if (task.status !== 'queued') throw taskError(409, `task already ${task.status}`);
    if (!task.prompt) throw taskError(400, 'task has no prompt to run');
    const runtime = selectRuntime(task);
    const controller = new AbortController();
    controllers.set(id, controller);
    const onExternalAbort = () => { try { controller.abort(); } catch {} };
    if (signal) {
        if (signal.aborted) abortBeforeStart(task);
        signal.addEventListener('abort', onExternalAbort, { once: true });
    }
    task.status = 'running';
    task.startedAt = Date.now();
    try {
        beginRun(task, { workerId: `runtime:${task.runtime}` });
    } catch (err) {
        controller.abort();
        controllers.delete(id);
        task.status = 'queued';
        task.startedAt = null;
        if (signal) signal.removeEventListener('abort', onExternalAbort);
        throw err;
    }
    try {
        if (!task.prompt) throw taskError(400, 'task has no prompt to run');
        let out;
        if (task.tools && task.tools.length > 0) {
            out = await agentCore.run(task, { signal: controller.signal, timeoutMs, onEvent });
        } else {
            const selected = selectRuntime(task);
            out = await selected.executeStream({
                prompt: task.prompt,
                workspaceId: task.sessionId,
                sessionId: task.sessionId,
                tools: task.tools,
                signal: controller.signal,
                timeoutMs,
                onEvent
            });
        }
        const result = typeof out === 'string' ? { result: out, mcpTools: [] } : out;
        const persistFailure = setStatus(task, 'completed', { result });
        if (persistFailure) throw persistFailure;
        return result;
    } catch (err) {
        const code = err && err.code;
        if (code === 'PERSISTENCE_FAILED') throw err;
        const status = code === 'ABORTED' ? 'aborted' : code === 'TIMEOUT' ? 'timeout' : 'failed';
        const persistFailure = setStatus(task, status, { error: (err && err.message ? err.message : 'failed').slice(0, 500) });
        if (persistFailure) err.persistenceError = persistFailure;
        throw err;
    } finally {
        if (signal) signal.removeEventListener('abort', onExternalAbort);
        controllers.delete(id);
    }
}

function abortTask(id) {
    const controller = controllers.get(id);
    if (!controller) return { ok: false, reason: 'no in-flight execution' };
    try { controller.abort(); } catch {}
    return { ok: true };
}

function _clearForTests() {
    tasks.clear();
    controllers.clear();
    activeRuns.clear();
}

module.exports = {
    STATUSES,
    createTask,
    getTask,
    runTask,
    streamTask,
    abortTask,
    selectRuntime,
    registerRuntime,
    unregisterRuntime,
    setSqliteSyncForTests,
    _clearForTests
};
