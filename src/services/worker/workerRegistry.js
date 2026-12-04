/**
 * Today AI P4 Worker Registry
 *
 * A Worker is a *declaration*, not a process: capabilities, accepted task types,
 * allowed tools, a runtime name and a provider-neutral model policy ladder. It
 * never embeds a concrete model, so the same worker can run on a local Ollama
 * model today and a cloud provider later.
 *
 * Invariants:
 * - A disabled worker is never selected.
 * - Tool permissions are allow-lists; `['*']` is the only wildcard.
 * - Every update writes an immutable version snapshot; a dispatch records the
 *   version it started with.
 */

const { validationError, notFoundError, conflictError } = require('../domainErrors');
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
const { validateDriver } = require('./driverRegistry');
const { WorkerDriverRegistry } = require('./driverRegistry');

const RUNTIME_RE = /^[a-z][a-z0-9_]{1,63}$/;
const NAME_RE = /^[A-Za-z0-9][A-Za-z0-9 _.-]{1,63}$/;

function workerPolicyError(code, message) {
    return Object.assign(new Error(message), { status: 409, code });
}

/** A named worker must satisfy the same policy checks the selector applies. */
function assertEligible(registry, worker, { taskType, required, tool }) {
    if (worker.status !== 'enabled') {
        throw workerPolicyError('WORKER_DISABLED', `worker ${worker.name} is disabled`);
    }
    const types = worker.taskTypes || [];
    if (!types.includes(taskType) && !types.includes('*')) {
        throw workerPolicyError(
            'WORKER_TASK_TYPE_NOT_ALLOWED',
            `worker ${worker.name} does not accept task type ${taskType}`
        );
    }
    const missing = required.filter((cap) => !(worker.capabilities || []).includes(cap));
    if (missing.length) {
        throw workerPolicyError(
            'WORKER_CAPABILITY_MISSING',
            `worker ${worker.name} is missing capabilities: ${missing.join(', ')}`
        );
    }
    if (tool !== null && tool !== undefined && !registry._toolAllowed(worker, tool)) {
        throw workerPolicyError('WORKER_TOOL_NOT_ALLOWED', `worker ${worker.name} is not allowed to use tool ${tool}`);
    }
}

function asStringArray(value, field, { max = 50, pattern = null } = {}) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw validationError(`${field} must be an array of strings`);
    const out = value.map(v => String(v).trim()).filter(Boolean);
    if (out.length > max) throw validationError(`${field} may contain at most ${max} entries`);
    if (pattern) {
        for (const item of out) if (!pattern.test(item)) throw validationError(`${field} contains an invalid entry: ${item}`);
    }
    return Array.from(new Set(out));
}

/** Provider-neutral ladder: [{ provider, model, priority?, maxCostPer1k? }] */
function normalizePolicy(policy = {}) {
    if (policy === null || typeof policy !== 'object' || Array.isArray(policy)) {
        throw validationError('modelPolicy must be an object');
    }
    const ladder = Array.isArray(policy.ladder) ? policy.ladder : [];
    if (!ladder.length) throw validationError('modelPolicy.ladder requires at least one { provider, model } entry');
    const seen = new Set();
    const normalized = ladder.map((entry, index) => {
        if (!entry || typeof entry !== 'object') throw validationError('modelPolicy.ladder entries must be objects');
        const provider = String(entry.provider || '').trim();
        const model = String(entry.model || '').trim();
        if (!provider || !model) throw validationError('modelPolicy.ladder entries require provider and model');
        const key = `${provider}:${model}`;
        if (seen.has(key)) throw validationError(`modelPolicy.ladder contains a duplicate entry: ${key}`);
        seen.add(key);
        return {
            provider,
            model,
            priority: Number.isInteger(entry.priority) ? entry.priority : ladder.length - index,
            maxCostPer1k: typeof entry.maxCostPer1k === 'number' ? entry.maxCostPer1k : null,
            minContextTokens: Number.isInteger(entry.minContextTokens) ? entry.minContextTokens : 0
        };
    }).sort((a, b) => b.priority - a.priority);
    const onExhausted = policy.onExhausted === 'queue' ? 'queue' : 'fail';
    return {
        ladder: normalized,
        onExhausted,
        unloadAfter: policy.unloadAfter === true
    };
}

class WorkerRegistry {
    constructor({ db = null } = {}) {
        this.db = db;
    }

    static default() {
        return new WorkerRegistry();
    }

    _uow(fn) {
        return withUnitOfWork(fn, { db: this.db });
    }

    register({
        ownerId, name, description = null, runtime = 'fake_runtime',
        capabilities = [], taskTypes = [], toolPermissions = [], modelPolicy = {},
        promptTemplate = null, status = 'enabled', driver = null
    } = {}) {
        if (!ownerId || typeof ownerId !== 'string') throw validationError('ownerId is required');
        if (typeof name !== 'string' || !NAME_RE.test(name.trim())) throw validationError('invalid worker name');
        if (!RUNTIME_RE.test(String(runtime))) throw validationError('invalid runtime name');
        if (status !== 'enabled' && status !== 'disabled') throw validationError('status must be enabled or disabled');
        const caps = asStringArray(capabilities, 'capabilities');
        const types = asStringArray(taskTypes, 'taskTypes');
        const tools = asStringArray(toolPermissions, 'toolPermissions');
        const policy = normalizePolicy(modelPolicy);
        const binding = driver === null || driver === undefined
            ? { kind: 'native', driver: String(runtime), command: null, args: [], envKeys: [], config: {} }
            : validateDriver(driver);
        const effectiveRuntime = binding.kind === 'acp' ? 'acp' : String(runtime);

        return this._uow((repos) => {
            if (repos.workers.findByName(ownerId, name.trim())) {
                throw conflictError(`worker ${name.trim()} already exists for this owner`);
            }
            const created = repos.workers.create({
                ownerId,
                name: name.trim(),
                description: description === null ? null : String(description).slice(0, 2000),
                status,
                runtime: effectiveRuntime,
                capabilities: caps,
                taskTypes: types,
                toolPermissions: tools,
                modelPolicy: policy,
                promptTemplate: promptTemplate === null ? null : String(promptTemplate).slice(0, 20000)
            });
            repos.workerDrivers.upsert({ workerId: created.workerId, ownerId, ...binding });
            return { ...created, driver: repos.workerDrivers.get(created.workerId) };
        });
    }

    get(workerId, ownerId) {
        if (!workerId) throw validationError('workerId is required');
        if (!ownerId) throw validationError('ownerId is required');
        return this._uow((repos) => {
            const worker = repos.workers.getById(workerId);
            if (!worker || worker.ownerId !== ownerId) throw notFoundError('worker not found');
            return { ...worker, driver: repos.workerDrivers.get(workerId) };
        });
    }

    list(ownerId, { status = null, limit = 100 } = {}) {
        if (!ownerId) throw validationError('ownerId is required');
        return this._uow((repos) => repos.workers.list({ ownerId, status, limit })
            .map((worker) => ({ ...worker, driver: repos.workerDrivers.get(worker.workerId) })));
    }

    update(workerId, ownerId, patch = {}) {
        const allowed = ['name', 'description', 'runtime', 'capabilities', 'taskTypes', 'toolPermissions', 'modelPolicy', 'promptTemplate', 'status', 'expectedVersion', 'driver'];
        for (const key of Object.keys(patch)) {
            if (!allowed.includes(key)) throw validationError(`unknown worker field: ${key}`);
        }
        return this._uow((repos) => {
            const current = repos.workers.getById(workerId);
            if (!current || current.ownerId !== ownerId) throw notFoundError('worker not found');
            const currentDriver = repos.workerDrivers.get(workerId);
            const next = {};
            if (patch.name !== undefined) {
                if (!NAME_RE.test(String(patch.name).trim())) throw validationError('invalid worker name');
                const clash = repos.workers.findByName(ownerId, String(patch.name).trim());
                if (clash && clash.workerId !== workerId) throw conflictError('worker name already in use');
                next.name = String(patch.name).trim();
            }
            if (patch.description !== undefined) next.description = patch.description === null ? null : String(patch.description).slice(0, 2000);
            const driverBinding = patch.driver === undefined ? null : validateDriver(patch.driver);
            if (patch.runtime !== undefined) {
                if (!RUNTIME_RE.test(String(patch.runtime))) throw validationError('invalid runtime name');
                if (currentDriver && currentDriver.kind === 'acp' && patch.driver === undefined) {
                    throw validationError('changing an ACP worker runtime requires a driver binding');
                }
                next.runtime = String(patch.runtime);
            }
            if (driverBinding) next.runtime = driverBinding.kind === 'acp' ? 'acp' : (patch.runtime ? String(patch.runtime) : current.runtime);
            if (patch.capabilities !== undefined) next.capabilities = asStringArray(patch.capabilities, 'capabilities');
            if (patch.taskTypes !== undefined) next.taskTypes = asStringArray(patch.taskTypes, 'taskTypes');
            if (patch.toolPermissions !== undefined) next.toolPermissions = asStringArray(patch.toolPermissions, 'toolPermissions');
            if (patch.modelPolicy !== undefined) next.modelPolicy = normalizePolicy(patch.modelPolicy);
            if (patch.promptTemplate !== undefined) next.promptTemplate = patch.promptTemplate === null ? null : String(patch.promptTemplate).slice(0, 20000);
            if (patch.status !== undefined) {
                if (patch.status !== 'enabled' && patch.status !== 'disabled') throw validationError('status must be enabled or disabled');
                next.status = patch.status;
            }
            const out = repos.workers.update(workerId, ownerId, next, patch.expectedVersion === undefined ? null : patch.expectedVersion);
            if (out.missing) throw notFoundError('worker not found');
            if (out.conflict) throw conflictError('worker was updated by another writer');
            if (driverBinding) {
                repos.workerDrivers.upsert({ workerId, ownerId, ...driverBinding });
            } else if (patch.runtime !== undefined && currentDriver && currentDriver.kind === 'native') {
                repos.workerDrivers.upsert({
                    workerId, ownerId, kind: 'native', driver: out.record.runtime,
                    command: null, args: [], envKeys: [], config: {}
                });
            }
            return { ...out.record, driver: repos.workerDrivers.get(workerId) };
        });
    }

    setDriver(workerId, ownerId, driver, options = {}) {
        return this.update(workerId, ownerId, { ...options, driver });
    }

    async probe(workerId, ownerId) {
        const worker = this.get(workerId, ownerId);
        const binding = worker.driver || {
            kind: 'native', driver: worker.runtime, command: null, args: [], envKeys: [], config: {}
        };
        const started = Date.now();
        const result = await new WorkerDriverRegistry({ db: this.db }).probe(binding);
        const latencyMs = Date.now() - started;
        this._uow((repos) => repos.workerDrivers.setHealth({
            workerId,
            status: result.available ? 'ready' : 'error',
            errorCode: result.reason || null,
            latencyMs,
            protocolVersion: result.protocolVersion || null,
            agent: result.agent || null
        }));
        return { ...result, latencyMs, workerId };
    }

    health(workerId, ownerId, options = {}) {
        this.get(workerId, ownerId);
        return this._uow((repos) => repos.workerDrivers.health(workerId, options));
    }

    disable(workerId, ownerId, options = {}) {
        return this.update(workerId, ownerId, { ...options, status: 'disabled' });
    }

    enable(workerId, ownerId, options = {}) {
        return this.update(workerId, ownerId, { ...options, status: 'enabled' });
    }

    versions(workerId) {
        return this._uow((repos) => repos.workers.listVersions(workerId));
    }

    /**
     * Pick the best enabled worker for a task type. Matching is explicit:
     *   taskTypes must contain the requested type (or the worker declares '*')
     *   every required capability must be present
     *   a required tool must be allowed
     * Ties break on the number of matched capabilities, then name for stability.
     *
     * P5.18: an operator may name a worker explicitly. That request is
     * *validated*, never silently replaced by another worker: unknown owners get
     * 404, disabled workers and incompatible policies get 409 with a stable
     * code. Model routing still happens afterwards in the orchestrator.
     */
    findForTask(ownerId, { workerId = null, taskType = 'general', requiredCapabilities = [], tool = null } = {}) {
        if (!ownerId) throw validationError('ownerId is required');
        const required = asStringArray(requiredCapabilities, 'requiredCapabilities');
        // An explicit worker is read inside a short transaction but validated
        // outside it, so the 404/409 the caller needs is not wrapped into a
        // generic transaction error.
        if (workerId !== null && workerId !== undefined && workerId !== '') {
            const worker = this._uow((repos) => repos.workers.getById(String(workerId)));
            if (!worker || worker.ownerId !== ownerId) {
                throw Object.assign(new Error(`worker ${workerId} does not exist`), {
                    status: 404, code: 'WORKER_NOT_FOUND'
                });
            }
            assertEligible(this, worker, { taskType, required, tool });
            return worker;
        }
        return this._uow((repos) => {
            const candidates = repos.workers.list({ ownerId, status: 'enabled' })
                .filter(worker => worker.taskTypes.includes(taskType) || worker.taskTypes.includes('*'))
                .filter(worker => required.every(cap => worker.capabilities.includes(cap)))
                .filter(worker => tool === null || this._toolAllowed(worker, tool));
            candidates.sort((a, b) => {
                const exactA = a.taskTypes.includes(taskType) ? 1 : 0;
                const exactB = b.taskTypes.includes(taskType) ? 1 : 0;
                if (exactA !== exactB) return exactB - exactA;
                if (a.capabilities.length !== b.capabilities.length) return b.capabilities.length - a.capabilities.length;
                return a.name.localeCompare(b.name);
            });
            return candidates.length ? candidates[0] : null;
        });
    }

    _toolAllowed(worker, tool) {
        const tools = worker.toolPermissions || [];
        return tools.includes('*') || tools.includes(tool);
    }

    assertToolAllowed(worker, tool) {
        if (!this._toolAllowed(worker, tool)) {
            throw validationError(`worker ${worker.name} is not allowed to use tool ${tool}`);
        }
        return true;
    }

    allowedTools(worker) {
        return Array.isArray(worker.toolPermissions) ? worker.toolPermissions.slice() : [];
    }
}

module.exports = { WorkerRegistry, normalizePolicy, RUNTIME_RE, assertEligible };
