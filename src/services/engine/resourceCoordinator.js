/**
 * Today AI P2 Resource Coordinator (model / GPU lifecycle boundary)
 *
 * What is implemented here:
 * - A provider-agnostic `ModelProviderAdapter` contract + registry, so a local
 *   model backend can be added later without touching the engine.
 * - A durable, exclusive lease (`resource_leases`) with TTL, so two Workers can
 *   never believe they own the same exclusive resource. Leases are reaped after
 *   a crash, which is what lets the Orchestrator take the resource back.
 * - Priority-aware acquisition/preemption: a higher-priority evaluation step may
 *   reclaim a lease from a lower-priority worker instead of waiting forever.
 *
 * What is NOT implemented (reported honestly): real VRAM/GPU probing, model
 * load/unload, and global device scheduling. No CUDA/NVIDIA/ROCm call exists in
 * this repository, so `probeHardware()` reports "unknown" instead of guessing.
 * The design keeps models *not* mutually exclusive: a provider may declare
 * `exclusive: false`, in which case several leases may share the resource key
 * namespace via distinct keys chosen by that provider.
 */

const { validationError, notFoundError, conflictError, asPersistenceError } = require('../domainErrors');
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');

class ModelProviderAdapter {
    constructor({ name, capabilities = {} } = {}) {
        if (!name) throw validationError('model provider requires a name');
        this.name = name;
        this.capabilities = { exclusive: true, loadsModels: false, ...capabilities };
    }

    async status() {
        return { provider: this.name, loadedModels: [], available: false, reason: 'not_implemented' };
    }

    async load() {
        return { loaded: false, reason: 'model_lifecycle_not_implemented' };
    }

    async unload() {
        return { unloaded: false, reason: 'model_lifecycle_not_implemented' };
    }

    async probeHardware() {
        return { known: false, vramBytes: null, devices: [], reason: 'no_hardware_probe_in_repo' };
    }
}

class ResourceCoordinator {
    constructor({ db = null, defaultTtlMs = 60000, providers = [] } = {}) {
        this.db = db;
        this.defaultTtlMs = defaultTtlMs;
        this.providers = new Map();
        for (const provider of providers) this.registerProvider(provider);
    }

    static default() {
        return new ResourceCoordinator();
    }

    _uow(fn) {
        try {
            return withUnitOfWork(fn, { db: this.db });
        } catch (err) {
            throw asPersistenceError(err, 'resource operation');
        }
    }

    registerProvider(provider) {
        if (!provider || typeof provider.name !== 'string' || !provider.name) {
            throw validationError('resource provider requires a name');
        }
        this.providers.set(provider.name, provider);
        return provider;
    }

    listProviders() {
        return Array.from(this.providers.values()).map(p => ({ name: p.name, capabilities: p.capabilities }));
    }

    /**
     * Acquire an exclusive resource. Concurrent callers are serialized by the
     * partial unique index, so the DB (not this process) is the arbiter.
     */
    acquire({
        resourceKey, holderId, taskId = null, priority = 1, ttlMs = null
    } = {}) {
        if (!resourceKey) throw validationError('resourceKey is required');
        if (!holderId) throw validationError('holderId is required');
        if (!Number.isInteger(priority)) throw validationError('priority must be an integer');
        const ttl = ttlMs === null ? this.defaultTtlMs : ttlMs;
        return this._uow((repos) => {
            const out = repos.engine.leases.acquire({ resourceKey, holderId, taskId, priority, ttlMs: ttl });
            if (out.acquired) return { acquired: true, lease: out.entry };

            const holder = out.entry;
            return {
                acquired: false,
                lease: null,
                heldBy: out.heldBy,
                preemptable: !!holder && holder.priority < priority,
                holderPriority: holder ? holder.priority : null
            };
        });
    }

    /**
     * Reclaim a resource from a strictly lower-priority holder. Returns the
     * released lease (or null when preemption is not justified).
     */
    preempt({ resourceKey, priority } = {}) {
        if (!resourceKey) throw validationError('resourceKey is required');
        return this._uow((repos) => {
            const holder = repos.engine.leases.heldBy(resourceKey);
            if (!holder) return null;
            if (!(holder.priority < priority)) return null;
            return repos.engine.leases.release(holder.leaseId, { holderId: holder.holderId });
        });
    }

    release(leaseId, { holderId = null } = {}) {
        if (!leaseId) throw validationError('leaseId is required');
        return this._uow((repos) => {
            const released = repos.engine.leases.release(leaseId, { holderId });
            if (!released) throw notFoundError(`lease ${leaseId} is not held${holderId ? ` by ${holderId}` : ''}`);
            return released;
        });
    }

    /** Run `fn` while holding a resource; always releases, even on throw. */
    async withResource(options, fn) {
        if (typeof fn !== 'function') throw validationError('withResource requires a callback');
        let out = this.acquire(options);
        if (!out.acquired && out.preemptable) {
            this.preempt({ resourceKey: options.resourceKey, priority: options.priority });
            out = this.acquire(options);
        }
        if (!out.acquired) {
            throw conflictError(`resource ${options.resourceKey} is held by ${out.heldBy}`);
        }
        try {
            return await fn(out.lease);
        } finally {
            try {
                this.release(out.lease.leaseId, { holderId: options.holderId });
            } catch {
                // Already released/expired: the TTL reclaim path will finish it.
            }
        }
    }

    reclaimExpired({ now = new Date() } = {}) {
        return this._uow((repos) => repos.engine.leases.reapExpired({ now }));
    }

    status() {
        return this._uow((repos) => ({
            held: repos.engine.leases.listHeld(),
            providers: this.listProviders()
        }));
    }
}

module.exports = { ModelProviderAdapter, ResourceCoordinator };
