/**
 * Today AI P2 Worker Runtime Adapter
 *
 * The engine only ever talks to this interface, never to OpenCode processes,
 * PIDs, child handles or vendor payloads:
 *
 *   adapter.name / adapter.version / adapter.capabilities
 *   adapter.probe()                     -> { available, version, reason }
 *   adapter.run(ctx)                    -> { outcome, result, events, error }
 *
 * ctx = { task, prompt, sessionId, runId, signal, timeoutMs, onEvent }
 *
 * Implementations in this round:
 * - FakeRuntime: deterministic, used by automated tests and for dry runs.
 * - OpenCodeCliRuntime: wraps the existing LocalProcessWorkerProvider /
 *   agentWorker lifecycle (create → execute → destroy) so the current OpenCode
 *   integration keeps working, behind a replaceable boundary.
 *
 * Future providers (Ollama, Claude Code, Codex, other local agents) register the
 * same interface; nothing in the DB or engine names a specific vendor.
 */

const { execFile } = require('child_process');
const { validationError, notFoundError } = require('../domainErrors');

const OUTCOMES = ['completed', 'failed', 'timeout', 'aborted'];

class RuntimeError extends Error {
    constructor(code, message, { retryable = true, category = 'runtime', cause = undefined } = {}) {
        super(message);
        this.name = 'RuntimeError';
        this.code = code;
        this.retryable = retryable;
        this.category = category;
        if (cause !== undefined) this.cause = cause;
    }
}

/**
 * Normalize anything a runtime throws into one taxonomy the engine can act on.
 * A cancelled run is NOT a crash; an unavailable runtime is NOT a task failure.
 */
function classifyRuntimeError(err) {
    if (err && err.code === 'ABORTED') {
        // Abort is intentional, never a retryable failure.
        return { code: 'ABORTED', retryable: false, category: 'cancelled', message: (err && err.message) || 'aborted' };
    }
    if (err instanceof RuntimeError) {
        return { code: err.code, retryable: err.retryable, category: err.category, message: err.message };
    }
    // Domain errors (NOT_FOUND / CONFLICT / VALIDATION / RECOVERY...) already carry
    // the real reason; retrying them would just repeat the same mistake.
    if (err && err.name === 'DomainError') {
        return { code: err.code, retryable: false, category: 'domain', message: err.message };
    }
    const code = err && err.code;
    const message = (err && err.message) || 'runtime failed';
    if (code === 'ABORT_ERR' || code === 'ABORTED' || /aborted/i.test(message)) {
        return { code: 'ABORTED', retryable: false, category: 'cancelled', message };
    }
    if (code === 'TIMEOUT' || /timed out|timeout/i.test(message)) {
        return { code: 'TIMEOUT', retryable: true, category: 'timeout', message };
    }
    if (code === 'WORKER_NOT_FOUND' || code === 'WORKER_BUSY') {
        return { code, retryable: true, category: 'runtime_unavailable', message };
    }
    if (code === 'ENOENT' || code === 'RUNTIME_UNAVAILABLE') {
        return { code: 'RUNTIME_UNAVAILABLE', retryable: false, category: 'runtime_unavailable', message };
    }
    if (code === 'WORKER_EXITED' || code === 'ECONNRESET' || /exited|crash/i.test(message)) {
        return { code: 'RUNTIME_CRASHED', retryable: true, category: 'crash', message };
    }
    return { code: 'RUNTIME_FAILED', retryable: true, category: 'failure', message };
}

class RuntimeRegistry {
    constructor(adapters = []) {
        this.adapters = new Map();
        for (const adapter of adapters) this.register(adapter);
    }

    register(adapter) {
        if (!adapter || typeof adapter.name !== 'string' || !adapter.name) {
            throw validationError('runtime adapter requires a name');
        }
        if (typeof adapter.run !== 'function') {
            throw validationError(`runtime adapter ${adapter.name} requires run()`);
        }
        this.adapters.set(adapter.name, adapter);
        return adapter;
    }

    get(name) {
        const adapter = this.adapters.get(name);
        if (!adapter) throw notFoundError(`runtime adapter ${name} is not registered`);
        return adapter;
    }

    has(name) {
        return this.adapters.has(name);
    }

    list() {
        return Array.from(this.adapters.values()).map(a => ({
            name: a.name,
            version: a.version || null,
            capabilities: a.capabilities || {}
        }));
    }
}

/**
 * Deterministic runtime for tests/dry runs. `handler` decides the outcome so a
 * test can simulate success, failure, timeout, cancellation and crashes without
 * any external process, network or paid API.
 */
function createFakeRuntime({
    name = 'fake_runtime', version = '1.0.0', handler = null, delayMs = 0
} = {}) {
    const calls = [];
    let stopped = false;
    return {
        name,
        version,
        capabilities: { streaming: false, structuredEvents: true, cancellation: true, checkpointing: true },
        calls,
        get stopped() { return stopped; },
        async probe() {
            return { available: true, version, reason: null };
        },
        async run(ctx = {}) {
            if (stopped) throw new RuntimeError('RUNTIME_UNAVAILABLE', 'fake runtime is stopped', { retryable: false });
            const record = {
                taskId: ctx.task ? (ctx.task.taskId || ctx.task.id) : null,
                prompt: ctx.prompt || null,
                sessionId: ctx.sessionId || null,
                runId: ctx.runId || null,
                at: new Date().toISOString()
            };
            calls.push(record);
            const emit = typeof ctx.onEvent === 'function' ? ctx.onEvent : () => {};
            emit({ type: 'runtime_started', runtime: name });

            if (delayMs > 0) {
                await new Promise((resolve, reject) => {
                    const timer = setTimeout(resolve, delayMs);
                    if (timer.unref) timer.unref();
                    if (ctx.signal) {
                        ctx.signal.addEventListener('abort', () => {
                            clearTimeout(timer);
                            reject(new RuntimeError('ABORTED', 'runtime aborted', { retryable: false, category: 'cancelled' }));
                        }, { once: true });
                    }
                });
            }
            if (ctx.signal && ctx.signal.aborted) {
                throw new RuntimeError('ABORTED', 'runtime aborted', { retryable: false, category: 'cancelled' });
            }

            const out = handler ? await handler(ctx, record) : { outcome: 'completed', result: 'fake runtime completed' };
            if (!out || !OUTCOMES.includes(out.outcome)) {
                throw new RuntimeError('RUNTIME_FAILED', 'fake runtime handler returned an invalid outcome');
            }
            emit({ type: `runtime_${out.outcome}`, runtime: name });
            return {
                outcome: out.outcome,
                result: out.result === undefined ? null : out.result,
                events: Array.isArray(out.events) ? out.events : [],
                error: out.error || null,
                usage: out.usage || null,
                memoryCandidates: Array.isArray(out.memoryCandidates) ? out.memoryCandidates : []
            };
        },
        async stop() {
            stopped = true;
        }
    };
}

/** `opencode --version` probe: proves the CLI exists without calling a model. */
function probeOpenCodeCli({ execFileFn = execFile, timeoutMs = 10000 } = {}) {
    return new Promise((resolve) => {
        execFileFn('opencode', ['--version'], { timeout: timeoutMs, windowsHide: true }, (err, stdout, stderr) => {
            if (err) {
                resolve({ available: false, version: null, reason: err.code || 'probe_failed', raw: String(stderr || '').slice(0, 500) });
                return;
            }
            resolve({ available: true, version: String(stdout || '').trim() || null, reason: null });
        });
    });
}

/**
 * OpenCode CLI runtime. The provider is injectable so tests can drive the exact
 * same adapter with a stub process; the real path reuses the existing worker
 * provider (create → execute → destroy) and never spawns OpenCode in production
 * when the provider is unavailable.
 */
class OpenCodeCliRuntime {
    constructor({
        name = 'opencode', version = null, providerFactory = null, probeFn = probeOpenCodeCli,
        executionTimeoutMs = 600000
    } = {}) {
        this.name = name;
        this.version = version;
        this.providerFactory = providerFactory;
        this.probeFn = probeFn;
        this.executionTimeoutMs = executionTimeoutMs;
        this.capabilities = { streaming: false, structuredEvents: false, cancellation: true, checkpointing: true };
    }

    async probe() {
        try {
            return await this.probeFn();
        } catch (err) {
            return { available: false, version: null, reason: (err && err.code) || 'probe_failed' };
        }
    }

    _provider() {
        if (this.providerFactory) return this.providerFactory();
        const { LocalProcessWorkerProvider } = require('../workerProvider');
        return new LocalProcessWorkerProvider({});
    }

    async run(ctx = {}) {
        if (!ctx.prompt) throw new RuntimeError('RUNTIME_FAILED', 'prompt is required', { retryable: false });
        const provider = this._provider();
        const worker = await provider.create({ workspaceId: ctx.workspaceId || null });
        try {
            const out = await provider.execute(worker.workerId, async (client) => {
                return client.sendPrompt(ctx.prompt, {
                    timeoutMs: ctx.timeoutMs || this.executionTimeoutMs,
                    signal: ctx.signal
                });
            }, { executionTimeoutMs: ctx.timeoutMs || this.executionTimeoutMs });

            if (ctx.signal && ctx.signal.aborted) {
                throw new RuntimeError('ABORTED', 'runtime aborted', { retryable: false, category: 'cancelled' });
            }
            const text = typeof out === 'string' ? out : (out && (out.text || out.result || out.content)) || null;
            return {
                outcome: 'completed',
                result: typeof text === 'string' ? text.slice(0, 8000) : null,
                events: [{ type: 'runtime_completed', runtime: this.name }],
                error: null,
                usage: out && out.usage ? out.usage : null
            };
        } catch (err) {
            const classified = classifyRuntimeError(err);
            return {
                outcome: classified.code === 'TIMEOUT' ? 'timeout'
                    : classified.code === 'ABORTED' ? 'aborted' : 'failed',
                result: null,
                events: [{ type: 'runtime_failed', runtime: this.name, code: classified.code }],
                error: classified,
                usage: null
            };
        } finally {
            await provider.destroy(worker.workerId).catch(() => {});
        }
    }
}

module.exports = {
    OUTCOMES,
    RuntimeError,
    RuntimeRegistry,
    createFakeRuntime,
    OpenCodeCliRuntime,
    probeOpenCodeCli,
    classifyRuntimeError
};
