/**
 * P10 deterministic plan compiler.
 *
 * A planner turns a structured plan (from a Worker or the orchestrator) into a
 * strict action list. It never calls a model: the structured plan is the input,
 * and every step is validated by the action schema. Step count is bounded so a
 * plan cannot loop forever; re-planning is an explicit caller decision, not an
 * implicit retry loop inside this module.
 */
const { normalizeAction, actionError } = require('./actionSchema');

const DEFAULT_MAX_STEPS = 40;
const HARD_MAX_STEPS = 200;

function asSteps(plan) {
    if (Array.isArray(plan)) return plan;
    if (plan && typeof plan === 'object' && Array.isArray(plan.steps)) return plan.steps;
    return null;
}

function compilePlan(plan, { maxSteps = DEFAULT_MAX_STEPS } = {}) {
    const steps = asSteps(plan);
    if (!steps) throw actionError('COMPUTER_PLAN_INVALID', 'plan must be an action array or { steps: [] }');
    if (!steps.length) throw actionError('COMPUTER_PLAN_EMPTY', 'plan contains no actions');
    const limit = Math.min(Math.max(Number.isInteger(maxSteps) ? maxSteps : DEFAULT_MAX_STEPS, 1), HARD_MAX_STEPS);
    if (steps.length > limit) {
        throw actionError('COMPUTER_PLAN_TOO_LARGE', `plan has ${steps.length} steps but the limit is ${limit}`);
    }
    return {
        maxSteps: limit,
        actions: steps.map((step, index) => {
            try {
                return normalizeAction(step);
            } catch (err) {
                err.message = `step ${index}: ${err.message}`;
                err.stepIndex = index;
                throw err;
            }
        })
    };
}

function scopeOf(plan, fallback = {}) {
    if (plan && typeof plan === 'object' && !Array.isArray(plan) && plan.scope && typeof plan.scope === 'object') {
        return { ...fallback, ...plan.scope };
    }
    return fallback;
}

module.exports = { compilePlan, scopeOf, DEFAULT_MAX_STEPS, HARD_MAX_STEPS };
