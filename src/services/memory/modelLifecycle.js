/**
 * Today AI P2.3 Model Lifecycle (provider-neutral)
 *
 * Layers:
 *   HardwareProbe   — GPU/VRAM detection through an injectable command. Reports
 *                     `known: false` when nothing can be probed; it never guesses.
 *   ModelProviderAdapter (P2) — stable provider contract.
 *   OllamaProvider  — first concrete provider: model list, loaded status,
 *                     load (keep_alive) and unload (keep_alive: 0) over HTTP.
 *   ModelLifecycleManager — ties a provider call to an exclusive
 *                     ResourceCoordinator lease, so a load can never happen
 *                     without the resource being reserved and a failed load can
 *                     never strand a lease.
 *
 * Nothing here hardcodes a GPU vendor, device index or model name; those come
 * from the provider and its configuration.
 */

const { execFile } = require('child_process');
const { validationError, notFoundError, conflictError, asPersistenceError } = require('../domainErrors');
const { ModelProviderAdapter, ResourceCoordinator } = require('../engine/resourceCoordinator');
const {
    HardwareProfileRegistry, ModelProfileRegistry, VramBudgetManager
} = require('./hardwareProfile');

class HardwareProbe {
    constructor({ execFileFn = execFile, timeoutMs = 4000 } = {}) {
        this.execFileFn = execFileFn;
        this.timeoutMs = timeoutMs;
    }

    /** `nvidia-smi` is optional: absence is reported, not invented. */
    async probe() {
        return new Promise((resolve) => {
            this.execFileFn(
                'nvidia-smi',
                ['--query-gpu=index,name,memory.total,memory.used', '--format=csv,noheader,nounits'],
                { timeout: this.timeoutMs, windowsHide: true },
                (err, stdout) => {
                    if (err) {
                        resolve({ known: false, devices: [], reason: err.code || 'probe_unavailable' });
                        return;
                    }
                    const devices = String(stdout || '')
                        .split(/\r?\n/)
                        .filter(Boolean)
                        .map((line) => {
                            const [index, name, total, used] = line.split(',').map(s => s.trim());
                            return {
                                index: Number(index),
                                name,
                                vramTotalMiB: Number(total),
                                vramUsedMiB: Number(used)
                            };
                        })
                        .filter(d => Number.isFinite(d.index) && Number.isFinite(d.vramTotalMiB));
                    resolve({
                        known: devices.length > 0,
                        devices,
                        reason: devices.length ? null : 'no_devices_reported'
                    });
                }
            );
        });
    }
}

class OllamaProvider extends ModelProviderAdapter {
    constructor({
        baseUrl = 'http://127.0.0.1:11434', fetchFn = null, timeoutMs = 5000, hardwareProbe = null
    } = {}) {
        super({ name: 'ollama', capabilities: { exclusive: true, loadsModels: true, unloadable: true } });
        this.baseUrl = String(baseUrl).replace(/\/+$/, '');
        this.fetchFn = fetchFn || (typeof fetch === 'function' ? fetch : null);
        this.timeoutMs = timeoutMs;
        this.hardwareProbe = hardwareProbe || new HardwareProbe();
    }

    async _request(path, { method = 'GET', body = null } = {}) {
        if (!this.fetchFn) return { ok: false, error: 'fetch_unavailable' };
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        if (timer.unref) timer.unref();
        try {
            const res = await this.fetchFn(`${this.baseUrl}${path}`, {
                method,
                headers: body ? { 'content-type': 'application/json' } : undefined,
                body: body ? JSON.stringify(body) : undefined,
                signal: controller.signal
            });
            const text = await res.text();
            let json = null;
            try { json = text ? JSON.parse(text) : null; } catch { json = null; }
            if (!res.ok) {
                return { ok: false, status: res.status, error: (json && json.error) || text.slice(0, 300) };
            }
            return { ok: true, json };
        } catch (err) {
            return { ok: false, error: (err && err.code) || (err && err.message) || 'request_failed' };
        } finally {
            clearTimeout(timer);
        }
    }

    async probe() {
        const out = await this._request('/api/tags');
        if (!out.ok) return { available: false, models: [], reason: out.error };
        const models = Array.isArray(out.json && out.json.models)
            ? out.json.models.map(m => ({
                name: m.name,
                sizeBytes: m.size || null,
                modifiedAt: m.modified_at || null,
                family: (m.details && m.details.family) || null
            }))
            : [];
        return { available: true, models, reason: null };
    }

    async status() {
        const tags = await this.probe();
        const ps = await this._request('/api/ps');
        const loaded = ps.ok && Array.isArray(ps.json && ps.json.models)
            ? ps.json.models.map(m => ({
                name: m.name,
                sizeBytes: m.size || null,
                vramBytes: m.size_vram || null,
                expiresAt: m.expires_at || null
            }))
            : [];
        return {
            provider: this.name,
            available: tags.available,
            models: tags.models,
            loadedModels: loaded,
            reason: tags.reason || (ps.ok ? null : ps.error)
        };
    }

    /** Loading happens implicitly in Ollama; keep_alive holds it in memory. */
    async load(model, { keepAlive = '10m' } = {}) {
        if (!model) throw validationError('model is required');
        const out = await this._request('/api/generate', {
            method: 'POST',
            body: { model, prompt: '', keep_alive: keepAlive, stream: false }
        });
        if (!out.ok) return { loaded: false, model, error: out.error, retryable: true };
        return { loaded: true, model, keepAlive };
    }

    async unload(model) {
        if (!model) throw validationError('model is required');
        const out = await this._request('/api/generate', {
            method: 'POST',
            body: { model, prompt: '', keep_alive: 0, stream: false }
        });
        if (!out.ok) return { unloaded: false, model, error: out.error, retryable: true };
        return { unloaded: true, model };
    }

    async probeHardware() {
        return this.hardwareProbe.probe();
    }
}

class ModelLifecycleManager {
    constructor({
        coordinator = null, db = null, providers = [],
        profiles = null, hardware = null, hardwareProfileId = null, vram = null
    } = {}) {
        this.coordinator = coordinator || new ResourceCoordinator({ db });
        this.db = db;
        this.providers = new Map();
        // Model profiles own the context window; hardware profiles own VRAM
        // capacity. Neither is inferred from the other, and neither is hardcoded.
        this.profiles = profiles || ModelProfileRegistry.default();
        // Keep the registries off the `hardware()`/`status()` method names.
        this.hardwareRegistry = hardware || HardwareProfileRegistry.default();
        this.vram = vram || new VramBudgetManager({
            hardware: this.hardwareRegistry, hardwareProfileId
        });
        for (const provider of providers) this.registerProvider(provider);
    }

    static default() {
        return new ModelLifecycleManager({
            coordinator: ResourceCoordinator.default(),
            providers: [new OllamaProvider()]
        });
    }

    registerProvider(provider) {
        if (!provider || typeof provider.name !== 'string' || !provider.name) {
            throw validationError('model provider requires a name');
        }
        this.providers.set(provider.name, provider);
        this.coordinator.registerProvider(provider);
        return provider;
    }

    _provider(name) {
        const provider = this.providers.get(name);
        if (!provider) throw notFoundError(`model provider ${name} is not registered`);
        return provider;
    }

    async status(providerName = null) {
        const names = providerName ? [providerName] : Array.from(this.providers.keys());
        const out = [];
        for (const name of names) {
            try {
                out.push(await this._provider(name).status());
            } catch (err) {
                out.push({ provider: name, available: false, reason: err.code || 'status_failed' });
            }
        }
        return out;
    }

    /** Declared capabilities of a registered provider (never inferred). */
    capabilitiesOf(providerName) {
        const provider = this.providers.get(providerName);
        if (!provider) return null;
        return provider.capabilities || {};
    }

    /**
     * Reserve a model resource without loading it. Used by providers that manage
     * their own residency (or by the Orchestrator before a runtime that loads on
     * demand): the lease, not the load, is what prevents double allocation.
     */
    async reserve({
        provider, model, holderId, taskId = null, priority = 1, ttlMs = 120000
    } = {}) {
        if (!provider) throw validationError('provider is required');
        if (!model) throw validationError('model is required');
        if (!holderId) throw validationError('holderId is required');
        const preflight = await this.preflight({ provider, model });
        if (!preflight.ok && preflight.reason !== 'provider_does_not_load') {
            return {
                reserved: false, provider, model, reason: preflight.reason,
                budget: preflight.budget || null
            };
        }
        const resourceKey = this.resourceKeyOf(provider, model);
        const lease = this.coordinator.acquire({ resourceKey, holderId, taskId, priority, ttlMs });
        if (!lease.acquired) {
            return {
                reserved: false, provider, model, contended: true,
                heldBy: lease.heldBy, preemptable: lease.preemptable
            };
        }
        return { reserved: true, provider, model, leaseId: lease.lease.leaseId, profile: preflight.profile };
    }

    /** Current VRAM view for the configured hardware profile. */
    async vramBudget({ probe = true } = {}) {
        const reserved = this._reservedByModels();
        return this.vram.budget({ reservedByModelsMiB: reserved, probe });
    }

    _reservedByModels() {
        const held = this.coordinator.status().held || [];
        let total = 0;
        for (const lease of held) {
            const key = String(lease.resourceKey || '');
            if (!key.startsWith('model:')) continue;
            const rest = key.slice('model:'.length);
            const split = rest.indexOf(':');
            if (split < 0) continue;
            const profile = this.profiles.find({ provider: rest.slice(0, split), model: rest.slice(split + 1) });
            if (profile) total += profile.vramReservationMiB;
        }
        return total;
    }

    /**
     * Decide whether a model can be loaded, using declared capabilities and the
     * configured VRAM budget. `vramChecked:false` means no profile existed, so no
     * capacity claim is made either way.
     */
    async preflight({ provider, model } = {}) {
        const adapter = this._provider(provider);
        const profile = this.profiles.find({ provider, model });
        if (adapter.capabilities && adapter.capabilities.loadsModels === false) {
            return {
                ok: false, reason: 'provider_does_not_load', provider, model,
                profileKnown: !!profile, vramChecked: false, profile
            };
        }
        if (!profile) {
            return {
                ok: true, reason: 'unknown_model_profile', provider, model,
                profileKnown: false, vramChecked: false, profile: null
            };
        }
        if (profile.vramReservationMiB <= 0) {
            return {
                ok: true, reason: null, provider, model,
                profileKnown: true, vramChecked: false, profile
            };
        }
        const budget = await this.vram.budget({ reservedByModelsMiB: this._reservedByModels() });
        return {
            ok: profile.vramReservationMiB <= budget.freeMiB,
            reason: profile.vramReservationMiB <= budget.freeMiB ? null : 'insufficient_vram',
            provider, model, profileKnown: true, vramChecked: true, profile, budget
        };
    }

    /** Leases currently held by one worker (durable worker ↔ model association). */
    forWorker(holderId) {
        if (!holderId) throw validationError('holderId is required');
        return (this.coordinator.status().held || [])
            .filter(lease => lease.holderId === holderId && String(lease.resourceKey || '').startsWith('model:'))
            .map((lease) => {
                const rest = String(lease.resourceKey).slice('model:'.length);
                const split = rest.indexOf(':');
                const provider = split < 0 ? rest : rest.slice(0, split);
                const model = split < 0 ? null : rest.slice(split + 1);
                return {
                    leaseId: lease.leaseId,
                    provider,
                    model,
                    taskId: lease.taskId || null,
                    expiresAt: lease.expiresAt || null,
                    profile: this.profiles.find({ provider, model })
                };
            });
    }

    async hardware(providerName = null) {
        const provider = providerName ? this._provider(providerName) : Array.from(this.providers.values())[0];
        if (!provider || typeof provider.probeHardware !== 'function') {
            return { known: false, devices: [], reason: 'no_hardware_probe' };
        }
        return provider.probeHardware();
    }

    resourceKeyOf(provider, model) {
        return `model:${provider}:${model}`;
    }

    /**
     * Reserve the resource, then load. A load failure releases the lease so a
     * retry (or another worker) is never blocked by a half-open reservation.
     */
    async load({ provider, model, holderId, taskId = null, priority = 1, ttlMs = 120000, keepAlive } = {}) {
        if (!provider) throw validationError('provider is required');
        if (!model) throw validationError('model is required');
        if (!holderId) throw validationError('holderId is required');
        const adapter = this._provider(provider);
        const resourceKey = this.resourceKeyOf(provider, model);
        const preflight = await this.preflight({ provider, model });
        if (!preflight.ok) {
            return {
                loaded: false,
                model,
                provider,
                reason: preflight.reason,
                profileKnown: preflight.profileKnown,
                vramChecked: preflight.vramChecked,
                budget: preflight.budget || null,
                retryable: preflight.reason === 'insufficient_vram'
            };
        }

        const lease = this.coordinator.acquire({ resourceKey, holderId, taskId, priority, ttlMs });
        if (!lease.acquired) {
            return {
                loaded: false,
                model,
                provider,
                contended: true,
                heldBy: lease.heldBy,
                preemptable: lease.preemptable
            };
        }
        try {
            const out = await adapter.load(model, keepAlive ? { keepAlive } : undefined);
            if (!out.loaded) {
                this.coordinator.release(lease.lease.leaseId, { holderId });
                return { loaded: false, model, provider, error: out.error, retryable: !!out.retryable };
            }
            return {
                loaded: true, model, provider, leaseId: lease.lease.leaseId,
                keepAlive: out.keepAlive || null,
                profileKnown: preflight.profileKnown,
                vramChecked: preflight.vramChecked
            };
        } catch (err) {
            this.coordinator.release(lease.lease.leaseId, { holderId });
            throw asPersistenceError(err, 'model load');
        }
    }

    async unload({ provider, model, holderId, leaseId = null } = {}) {
        const adapter = this._provider(provider);
        const out = await adapter.unload(model);
        if (leaseId) {
            try { this.coordinator.release(leaseId, { holderId }); } catch { /* already released/expired */ }
        } else {
            const held = this.coordinator.status().held
                .find(l => l.resourceKey === this.resourceKeyOf(provider, model) && (!holderId || l.holderId === holderId));
            if (held) {
                try { this.coordinator.release(held.leaseId, { holderId: held.holderId }); } catch { /* expired */ }
            }
        }
        return out;
    }

    /**
     * Swap one resident model for another. The old model is only unloaded when
     * the caller holds its lease and the provider can unload; a failed load puts
     * the reservation back instead of leaving the lease behind.
     */
    async switchModel({
        provider, from = null, to, holderId, taskId = null, priority = 1, ttlMs = 120000
    } = {}) {
        if (!to) throw validationError('to is required');
        let unloaded = null;
        if (from && from !== to) {
            const held = this.forWorker(holderId).find(item => item.provider === provider && item.model === from);
            if (held) {
                const adapter = this._provider(provider);
                if (adapter.capabilities && adapter.capabilities.unloadable) {
                    unloaded = await this.unload({ provider, model: from, holderId, leaseId: held.leaseId });
                }
            }
        }
        const loaded = await this.load({ provider, model: to, holderId, taskId, priority, ttlMs });
        return { switched: !!loaded.loaded, provider, from, to, unloaded, loaded };
    }

    /** Release every model lease held by a worker (e.g. worker stopped). */
    async unloadWorker({ holderId, unload = true } = {}) {
        if (!holderId) throw validationError('holderId is required');
        const held = this.forWorker(holderId);
        const results = [];
        for (const item of held) {
            if (unload) {
                results.push(await this.unload({
                    provider: item.provider, model: item.model, holderId, leaseId: item.leaseId
                }));
            } else {
                try { this.coordinator.release(item.leaseId, { holderId }); } catch { /* expired */ }
                results.push({ released: true, ...item });
            }
        }
        return { holderId, released: results.length, results };
    }

    /** Provider-reported idle models are unloaded; never guessed from timers. */
    async unloadIdle({ provider: providerName = null, now = new Date() } = {}) {
        const names = providerName ? [providerName] : Array.from(this.providers.keys());
        const unloaded = [];
        for (const name of names) {
            const adapter = this._provider(name);
            if (!(adapter.capabilities && adapter.capabilities.unloadable)) continue;
            let status;
            try { status = await adapter.status(); } catch { continue; }
            for (const model of (status && status.loadedModels) || []) {
                if (!model.expiresAt) continue;
                if (Date.parse(model.expiresAt) > now.getTime()) continue;
                unloaded.push(await this.unload({ provider: name, model: model.name, holderId: null }));
            }
        }
        return { checkedProviders: names.length, unloaded };
    }

    /** Run work while holding the model resource; unloads only if we loaded it. */
    async withModel({ provider, model, holderId, taskId = null, priority = 1, ttlMs = 120000, unloadAfter = false } = {}, fn) {
        if (typeof fn !== 'function') throw validationError('withModel requires a callback');
        const loaded = await this.load({ provider, model, holderId, taskId, priority, ttlMs });
        if (!loaded.loaded) {
            if (loaded.contended) throw conflictError(`model ${model} is held by ${loaded.heldBy}`);
            throw conflictError(`model ${model} could not be loaded: ${loaded.error || 'unknown'}`);
        }
        try {
            return await fn(loaded);
        } finally {
            if (unloadAfter) {
                await this.unload({ provider, model, holderId, leaseId: loaded.leaseId }).catch(() => {});
            } else {
                try { this.coordinator.release(loaded.leaseId, { holderId }); } catch { /* expired */ }
            }
        }
    }
}

module.exports = {
    HardwareProbe, OllamaProvider, ModelLifecycleManager,
    HardwareProfileRegistry, ModelProfileRegistry, VramBudgetManager
};
