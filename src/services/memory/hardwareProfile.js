/**
 * Today AI P3.1 Hardware & Model Profiles (provider-neutral)
 *
 * Why this file exists:
 * - VRAM capacity and a model's context window are different facts. A model
 *   profile declares its own `contextLimit`; VRAM only decides whether the model
 *   can be resident. Sizing a context from VRAM is exactly the guess this module
 *   forbids.
 * - The planned production machine (12GB class GPU, Ollama on another host) must
 *   not be encoded in code. Profiles come from `config/ai-profiles.json`, which
 *   can be replaced with `TODAYAI_AI_PROFILES=/path/to/file.json`.
 * - Nothing here probes a provider. `VramBudgetManager` accepts an optional probe
 *   (the Ollama provider's `probeHardware`) and reports `known:false` when it has
 *   no observation, rather than inventing numbers.
 */

const fs = require('fs');
const path = require('path');
const { validationError, notFoundError } = require('../domainErrors');

const DEFAULT_CONFIG_PATH = path.resolve(__dirname, '../../../config/ai-profiles.json');

function readProfileConfig({ filePath = null, env = process.env } = {}) {
    const resolved = filePath || (env && env.TODAYAI_AI_PROFILES) || DEFAULT_CONFIG_PATH;
    let raw;
    try {
        raw = JSON.parse(fs.readFileSync(resolved, 'utf8'));
    } catch (err) {
        throw validationError(`cannot read AI profile config (${resolved}): ${err.message}`);
    }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
        throw validationError('AI profile config must be a JSON object');
    }
    return Object.assign({}, raw, { sourcePath: resolved });
}

function positiveNumber(value, name) {
    const number = Number(value);
    if (!Number.isFinite(number) || number < 0) throw validationError(`${name} must be a non-negative number`);
    return number;
}

class HardwareProfileRegistry {
    constructor({ config = null, filePath = null, env = process.env } = {}) {
        this.config = config || readProfileConfig({ filePath, env });
        this.profiles = this.config.hardwareProfiles || {};
        const configured = this.config.defaults && this.config.defaults.hardwareProfile;
        this.defaultId = configured && this.profiles[configured] ? configured : Object.keys(this.profiles)[0] || null;
        this.sourcePath = this.config.sourcePath || filePath || null;
    }

    static default() {
        if (!defaultHardwareRegistry) defaultHardwareRegistry = new HardwareProfileRegistry();
        return defaultHardwareRegistry;
    }

    list() {
        return Object.entries(this.profiles).map(([id, profile]) => ({
            id,
            label: profile.label || id,
            vramTotalMiB: Number(profile.vramTotalMiB),
            reservedMiB: Number(profile.reservedMiB || 0),
            safetyMarginMiB: Number(profile.safetyMarginMiB || 0),
            maxConcurrentModels: Number.isInteger(profile.maxConcurrentModels) ? profile.maxConcurrentModels : 1
        }));
    }

    get(profileId = null) {
        const id = profileId || this.defaultId;
        const profile = id ? this.profiles[id] : null;
        if (!profile) throw notFoundError(`hardware profile ${id || '(none)'} is not configured`);
        return {
            id,
            label: profile.label || id,
            vramTotalMiB: positiveNumber(profile.vramTotalMiB, 'vramTotalMiB'),
            reservedMiB: positiveNumber(profile.reservedMiB || 0, 'reservedMiB'),
            safetyMarginMiB: positiveNumber(profile.safetyMarginMiB || 0, 'safetyMarginMiB'),
            maxConcurrentModels: Number.isInteger(profile.maxConcurrentModels) ? profile.maxConcurrentModels : 1,
            notes: profile.notes || null
        };
    }

    /** VRAM that may be handed to models at all (capacity, not a budget claim). */
    usableMiB(profileId = null) {
        const profile = this.get(profileId);
        return Math.max(0, profile.vramTotalMiB - profile.reservedMiB - profile.safetyMarginMiB);
    }
}

class ModelProfileRegistry {
    constructor({ config = null, filePath = null, env = process.env } = {}) {
        this.config = config || readProfileConfig({ filePath, env });
        this.profiles = this.config.modelProfiles || {};
        const configured = this.config.defaults && this.config.defaults.modelProfile;
        this.defaultId = configured && this.profiles[configured] ? configured : null;
        this.sourcePath = this.config.sourcePath || filePath || null;
    }

    static default() {
        if (!defaultModelRegistry) defaultModelRegistry = new ModelProfileRegistry();
        return defaultModelRegistry;
    }

    keyOf(provider, model) {
        return `${provider}:${model}`;
    }

    _normalize(id, profile) {
        const contextLimit = profile.contextLimit === undefined || profile.contextLimit === null
            ? null
            : positiveNumber(profile.contextLimit, 'contextLimit');
        return {
            id,
            provider: profile.provider || (id.includes(':') ? id.slice(0, id.indexOf(':')) : null),
            model: profile.model || (id.includes(':') ? id.slice(id.indexOf(':') + 1) : null),
            contextLimit: contextLimit && contextLimit > 0 ? Math.floor(contextLimit) : null,
            tokenizer: profile.tokenizer || 'default',
            allocation: profile.allocation || null,
            vramReservationMiB: positiveNumber(profile.vramReservationMiB || 0, 'vramReservationMiB'),
            unloadAfterMs: positiveNumber(profile.unloadAfterMs || 0, 'unloadAfterMs'),
            capabilities: profile.capabilities || null,
            // Routing inputs only; they never influence the context window.
            costPer1kTokens: typeof profile.costPer1kTokens === 'number' ? profile.costPer1kTokens : null,
            latencyClass: profile.latencyClass || null
        };
    }

    /** Returns null (never a guessed profile) when nothing is configured. */
    find({ provider = null, model = null, profileId = null } = {}) {
        if (profileId) return this.profiles[profileId] ? this._normalize(profileId, this.profiles[profileId]) : null;
        if (!provider || !model) return null;
        const key = this.keyOf(provider, model);
        if (this.profiles[key]) return this._normalize(key, this.profiles[key]);
        const fallbackKey = Object.keys(this.profiles)
            .find((k) => {
                const p = this.profiles[k];
                return p.provider === provider && p.model === model;
            });
        return fallbackKey ? this._normalize(fallbackKey, this.profiles[fallbackKey]) : null;
    }

    require(options = {}) {
        const profile = this.find(options);
        if (!profile) {
            throw validationError(
                `no model profile configured for ${options.profileId || `${options.provider || '?'}:${options.model || '?'}`}`
            );
        }
        return profile;
    }

    list() {
        return Object.keys(this.profiles).map(id => this._normalize(id, this.profiles[id]));
    }

    /** The context window for a model, or null when the profile cannot declare one. */
    contextFor(options = {}) {
        const profile = this.find(options);
        if (!profile || !profile.contextLimit) return null;
        return {
            profileId: profile.id,
            contextLimit: profile.contextLimit,
            tokenizer: profile.tokenizer,
            allocation: profile.allocation,
            unloadAfterMs: profile.unloadAfterMs,
            vramReservationMiB: profile.vramReservationMiB,
            capabilities: profile.capabilities,
            costPer1kTokens: profile.costPer1kTokens,
            latencyClass: profile.latencyClass
        };
    }
}

class VramBudgetManager {
    constructor({
        hardware = null, hardwareProfileId = null, probe = null, env = process.env
    } = {}) {
        this.hardware = hardware || new HardwareProfileRegistry({ env });
        this.hardwareProfileId = hardwareProfileId;
        this.probe = probe;
    }

    async observe() {
        if (!this.probe || typeof this.probe.probe !== 'function') {
            return { known: false, devices: [], reason: 'no_hardware_probe' };
        }
        try {
            return await this.probe.probe();
        } catch (err) {
            return { known: false, devices: [], reason: (err && err.code) || 'probe_failed' };
        }
    }

    /**
     * Compute a capacity view. `reservedByModelsMiB` is what active model leases
     * already claim; `observedUsedMiB` is what the device reports (may be null).
     * Free VRAM is a lower bound: it subtracts both reservations and observed use.
     */
    async budget({ reservedByModelsMiB = 0, probe = true } = {}) {
        const profile = this.hardware.get(this.hardwareProfileId);
        const observed = probe ? await this.observe() : { known: false, devices: [], reason: 'probe_disabled' };
        const observedUsedMiB = observed && observed.known
            ? observed.devices.reduce((sum, d) => sum + (Number(d.vramUsedMiB) || 0), 0)
            : null;
        const usableMiB = Math.max(0, profile.vramTotalMiB - profile.reservedMiB - profile.safetyMarginMiB);
        const reserved = Math.max(0, Number(reservedByModelsMiB) || 0);
        const observedClaim = observedUsedMiB === null ? 0 : observedUsedMiB;
        return {
            hardwareProfileId: profile.id,
            hardwareProfileLabel: profile.label,
            vramTotalMiB: profile.vramTotalMiB,
            reservedMiB: profile.reservedMiB,
            safetyMarginMiB: profile.safetyMarginMiB,
            usableMiB,
            reservedByModelsMiB: reserved,
            observedUsedMiB,
            freeMiB: Math.max(0, usableMiB - reserved - observedClaim),
            maxConcurrentModels: profile.maxConcurrentModels,
            observation: observed.known ? 'probe' : 'unavailable',
            probeReason: observed.known ? null : observed.reason || null
        };
    }

    async canReserve(requestMiB, options = {}) {
        const needed = positiveNumber(requestMiB, 'requestMiB');
        const budget = await this.budget(options);
        return { allowed: needed <= budget.freeMiB, neededMiB: needed, budget };
    }
}

let defaultHardwareRegistry = null;
let defaultModelRegistry = null;

function resetProfileRegistriesForTests() {
    defaultHardwareRegistry = null;
    defaultModelRegistry = null;
}

module.exports = {
    DEFAULT_CONFIG_PATH,
    readProfileConfig,
    HardwareProfileRegistry,
    ModelProfileRegistry,
    VramBudgetManager,
    resetProfileRegistriesForTests
};
