/**
 * Today AI P4 Model Router (provider-neutral)
 *
 * Chooses a model for one Worker dispatch. Inputs are explicit and ordered:
 *   1. the Worker's policy ladder (priority order, optional cost ceiling)
 *   2. model capability (task type, required capabilities, tool support)
 *   3. context window vs. the estimated prompt size
 *   4. provider capability + VRAM preflight (only when the provider loads models)
 *
 * The router never derives a context limit from VRAM, never invents a profile for
 * an unknown model, and reports every rejection reason instead of silently
 * falling through. When nothing is eligible it either queues (policy) or blocks.
 */

const { validationError } = require('../domainErrors');

function normalizeList(value, field) {
    if (value === undefined || value === null) return [];
    if (!Array.isArray(value)) throw validationError(`${field} must be an array`);
    return value.map(v => String(v).trim()).filter(Boolean);
}

class ModelRouter {
    constructor({ profiles = null, lifecycle = null, logger = console } = {}) {
        this.profiles = profiles;
        this.lifecycle = lifecycle;
        this.logger = logger;
    }

    _profileFor(entry) {
        if (!this.profiles) return null;
        return this.profiles.find({ provider: entry.provider, model: entry.model });
    }

    _capabilityRejections(profile, { taskType, requiredCapabilities, toolNames, estimatedTokens, minContextTokens }) {
        const reasons = [];
        const caps = profile.capabilities || null;
        if (caps) {
            const types = Array.isArray(caps.taskTypes) ? caps.taskTypes : [];
            if (types.length && !types.includes(taskType) && !types.includes('*')) {
                reasons.push('task_type_unsupported');
            }
            const tags = Array.isArray(caps.capabilityTags) ? caps.capabilityTags : [];
            if (requiredCapabilities.some(cap => !tags.includes(cap))) {
                reasons.push('capability_missing');
            }
            if (toolNames.length && caps.supportsTools === false) reasons.push('tools_unsupported');
        } else if (requiredCapabilities.length) {
            reasons.push('capabilities_unknown');
        }
        if (estimatedTokens > 0 && profile.contextLimit && profile.contextLimit < estimatedTokens) {
            reasons.push('context_too_small');
        }
        if (minContextTokens > 0 && (!profile.contextLimit || profile.contextLimit < minContextTokens)) {
            reasons.push('min_context_unsatisfied');
        }
        return reasons;
    }

    /**
     * @returns {{selected:object|null, queued?:boolean, blocked?:boolean, reason?:string, attempts:Array}}
     */
    async route({
        policy, taskType = 'general', requiredCapabilities = [], toolNames = [],
        estimatedTokens = 0, allowQueue = true
    } = {}) {
        if (!policy || !Array.isArray(policy.ladder) || !policy.ladder.length) {
            throw validationError('a model policy with at least one ladder entry is required');
        }
        const reqCaps = normalizeList(requiredCapabilities, 'requiredCapabilities');
        const tools = normalizeList(toolNames, 'toolNames');
        const attempts = [];

        for (const entry of policy.ladder) {
            const attempt = { provider: entry.provider, model: entry.model, priority: entry.priority };
            const profile = this._profileFor(entry);
            if (!profile) {
                attempts.push({ ...attempt, ok: false, reason: 'unknown_model_profile' });
                continue;
            }
            attempt.profileId = profile.id;
            attempt.contextLimit = profile.contextLimit;

            if (entry.maxCostPer1k !== null && entry.maxCostPer1k !== undefined
                && profile.costPer1kTokens !== null && profile.costPer1kTokens > entry.maxCostPer1k) {
                attempts.push({ ...attempt, ok: false, reason: 'cost_exceeds_policy' });
                continue;
            }

            const rejections = this._capabilityRejections(profile, {
                taskType, requiredCapabilities: reqCaps, toolNames: tools,
                estimatedTokens, minContextTokens: entry.minContextTokens || 0
            });
            if (rejections.length) {
                attempts.push({ ...attempt, ok: false, reason: rejections[0], reasons: rejections });
                continue;
            }

            // A provider that does not manage model residency needs no VRAM and no
            // load step; asking it to preflight would be a category error.
            const caps = this.lifecycle && typeof this.lifecycle.capabilitiesOf === 'function'
                ? this.lifecycle.capabilitiesOf(entry.provider)
                : null;
            if (this.lifecycle && caps && caps.loadsModels !== false) {
                const preflight = await this.lifecycle.preflight({ provider: entry.provider, model: entry.model });
                if (!preflight.ok) {
                    attempts.push({ ...attempt, ok: false, reason: preflight.reason || 'preflight_failed', budget: preflight.budget || null });
                    continue;
                }
                attempt.vramChecked = preflight.vramChecked;
            } else {
                attempt.vramChecked = false;
            }

            attempts.push({ ...attempt, ok: true, reason: null });
            return {
                selected: {
                    profileId: profile.id,
                    provider: entry.provider,
                    model: entry.model,
                    contextLimit: profile.contextLimit,
                    tokenizer: profile.tokenizer,
                    allocation: profile.allocation,
                    vramReservationMiB: profile.vramReservationMiB,
                    unloadAfterMs: profile.unloadAfterMs,
                    costPer1kTokens: profile.costPer1kTokens,
                    latencyClass: profile.latencyClass
                },
                attempts,
                reason: null
            };
        }

        const exhausted = {
            selected: null,
            attempts,
            reason: 'no_eligible_model'
        };
        if (policy.onExhausted === 'queue' && allowQueue) return { ...exhausted, queued: true };
        return { ...exhausted, blocked: true };
    }
}

module.exports = { ModelRouter };
