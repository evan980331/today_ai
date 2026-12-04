/**
 * Today AI P3 Context Budget Manager
 *
 * Model-agnostic by construction: token counting goes through a pluggable
 * estimator (registered per provider), never a hardcoded "chars / 4" inside the
 * degradation logic. The default estimator is CJK-aware, because one Chinese
 * character is ~1 token while ~4 Latin characters are ~1 token.
 *
 * Six-stage degradation, applied in order until the context fits:
 *   1. drop redundant entries (duplicate history/memories)
 *   2. compress tool output
 *   3. summarise old conversation turns
 *   4. retrieve only the necessary memory
 *   5. checkpoint + roll over to a new session
 *   6. split the task / hand off to another worker
 *
 * Stages 5 and 6 are side-effecting, so they run through injected callbacks; the
 * manager never mutates sessions or creates handoffs on its own.
 */

const { validationError } = require('../domainErrors');

const CJK = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/;

/** Provider-neutral default: CJK chars ≈ 1 token, other text ≈ 4 chars/token. */
function estimateTokensDefault(text) {
    const value = String(text || '');
    if (!value) return 0;
    let cjk = 0;
    for (const ch of value) if (CJK.test(ch)) cjk++;
    const rest = value.length - cjk;
    return Math.max(1, cjk + Math.ceil(rest / 4));
}

class TokenEstimatorRegistry {
    constructor() {
        this.estimators = new Map([['default', estimateTokensDefault]]);
    }

    register(name, fn) {
        if (!name || typeof fn !== 'function') throw validationError('estimator requires a name and a function');
        this.estimators.set(name, fn);
        return this;
    }

    get(name = 'default') {
        const fn = this.estimators.get(name);
        if (!fn) throw validationError(`unknown tokenizer: ${name}`);
        return fn;
    }

    list() {
        return Array.from(this.estimators.keys());
    }
}

const DEFAULT_ALLOCATION = {
    system: 0.10,
    memory: 0.25,
    task: 0.15,
    history: 0.30,
    toolOutput: 0.20
};

function normalizeAllocation(allocation) {
    const merged = { ...DEFAULT_ALLOCATION, ...(allocation || {}) };
    const total = Object.values(merged).reduce((a, b) => a + b, 0);
    if (total <= 0) throw validationError('allocation must be positive');
    for (const key of Object.keys(merged)) merged[key] = merged[key] / total;
    return merged;
}

class ContextBudgetManager {
    constructor({ limit = 8000, allocation = null, registry = null, estimator = 'default' } = {}) {
        if (!Number.isFinite(limit) || limit <= 0) throw validationError('context limit must be a positive number');
        this.limit = Math.floor(limit);
        this.allocation = normalizeAllocation(allocation);
        this.registry = registry || new TokenEstimatorRegistry();
        this.estimatorName = estimator;
        this.estimate = this.registry.get(estimator);
    }

    /** Per-section token budget (last section absorbs rounding). */
    sectionBudget() {
        const out = {};
        let used = 0;
        const keys = Object.keys(this.allocation);
        keys.forEach((key, index) => {
            if (index === keys.length - 1) {
                out[key] = Math.max(1, this.limit - used);
            } else {
                out[key] = Math.max(1, Math.floor(this.limit * this.allocation[key]));
                used += out[key];
            }
        });
        return out;
    }

    /** Measure a raw context without modifying it. */
    measure({ system = '', task = '', memories = [], history = [], toolOutput = [] } = {}) {
        const sections = {
            system: this.estimate(system),
            task: this.estimate(task),
            memory: this.estimate(memories.map(m => `${m.title || ''} ${m.content || m.text || ''}`).join('\n')),
            history: this.estimate(history.map(h => (typeof h === 'string' ? h : h.content || h.text || '')).join('\n')),
            toolOutput: this.estimate(toolOutput.map(t => (typeof t === 'string' ? t : t.output || t.content || '')).join('\n'))
        };
        const total = Object.values(sections).reduce((a, b) => a + b, 0);
        return { sections, total, limit: this.limit, withinBudget: total <= this.limit, remaining: this.limit - total };
    }

    /**
     * Apply the six stages until the context fits.
     * Returns the (possibly transformed) context, the applied stages, the final
     * measurement, and a snapshot summary suitable for `session_snapshots`.
     */
    degrade(raw = {}, {
        retrieveMemory = null, rollover = null, splitTask = null,
        summarize = null, maxToolChars = 1200, maxTurns = 8, blockOnLimit = false
    } = {}) {
        let ctx = {
            system: raw.system || '',
            task: raw.task || '',
            memories: [...(raw.memories || [])],
            history: [...(raw.history || [])],
            toolOutput: [...(raw.toolOutput || [])]
        };
        const actions = [];
        const stagesApplied = [];
        let measurement = this.measure(ctx);

        const stage = (name, fn) => {
            if (measurement.withinBudget) return;
            const before = measurement.total;
            fn();
            measurement = this.measure(ctx);
            stagesApplied.push(name);
            actions.push({ stage: name, before, after: measurement.total });
        };

        // 1. Drop redundant history/memory entries. Removing duplicates is always
        // safe, so this stage runs even when the context already fits.
        {
            const beforeTotal = measurement.total;
            const beforeCount = ctx.history.length + ctx.memories.length;
            const seen = new Set();
            ctx.history = ctx.history.filter((h) => {
                const text = typeof h === 'string' ? h : (h.content || h.text || '');
                if (!text || seen.has(text)) return false;
                seen.add(text);
                return true;
            });
            const seenMem = new Set();
            ctx.memories = ctx.memories.filter((m) => {
                const key = `${m.memoryId || m.title || ''}`;
                if (seenMem.has(key)) return false;
                seenMem.add(key);
                return true;
            });
            measurement = this.measure(ctx);
            if (ctx.history.length + ctx.memories.length < beforeCount) {
                stagesApplied.push('drop_redundant');
                actions.push({ stage: 'drop_redundant', before: beforeTotal, after: measurement.total });
            }
        }

        // 2. Compress tool output (keep head + tail).
        stage('compress_tool_output', () => {
            ctx.toolOutput = ctx.toolOutput.map((item) => {
                const text = typeof item === 'string' ? item : (item.output || item.content || '');
                if (this.estimate(text) <= Math.ceil(maxToolChars / 2)) return item;
                const head = text.slice(0, Math.floor(maxToolChars / 2));
                const tail = text.slice(-Math.floor(maxToolChars / 2));
                const compressed = `${head}\n…[compressed ${this.estimate(text)} tokens]…\n${tail}`;
                return typeof item === 'string' ? compressed : { ...item, output: compressed, compressed: true };
            });
        });

        // 3. Summarise old turns, keeping the most recent ones intact.
        stage('summarize_history', () => {
            if (ctx.history.length <= 2) {
                ctx.history = ctx.history.slice(-1);
                return;
            }
            const keep = Math.max(1, Math.min(maxTurns, Math.floor(ctx.history.length / 2)));
            const old = ctx.history.slice(0, ctx.history.length - keep);
            const recent = ctx.history.slice(-keep);
            const oldText = old.map(h => (typeof h === 'string' ? h : h.content || h.text || '')).join('\n');
            const summary = summarize
                ? summarize(oldText)
                : `[summary of ${old.length} earlier turns; ${this.estimate(oldText)} tokens omitted]`;
            ctx.history = [summary, ...recent];
        });

        // 4. Retrieve only the necessary memory (replaces the memory section).
        stage('retrieve_memory', () => {
            if (typeof retrieveMemory !== 'function') {
                ctx.memories = ctx.memories.slice(0, 3);
                return;
            }
            const budget = this.sectionBudget().memory;
            const out = retrieveMemory({ tokenBudget: budget, query: raw.query || raw.task || '' });
            ctx.memories = Array.isArray(out) ? out : (out && out.items) || [];
        });

        // 5. Checkpoint + new session (connection replaced, work preserved).
        stage('checkpoint_rollover', () => {
            if (typeof rollover !== 'function') {
                // No session yet: flag the need so the caller (engine) can roll over
                // once the attempt exists. Never silently drop decisions — history
                // only keeps the most recent turns and a bounded summary marker.
                ctx.needsRollover = true;
                const recent = ctx.history.slice(-2);
                ctx.history = [{ rolloverRequested: true, reason: 'context_budget', tokens: measurement.total }, ...recent];
                measurement = this.measure(ctx);
                return;
            }
            const out = rollover({ reason: 'context_budget', tokens: measurement.total }) || {};
            if (out.snapshotId) actions.push({ stage: 'checkpoint_rollover', snapshotId: out.snapshotId, sessionId: out.sessionId || null });
            ctx.history = [];
            measurement = this.measure(ctx);
        });

        // 6. Split the task / hand off.
        if (!measurement.withinBudget) {
            stagesApplied.push('split_or_handoff');
            const out = typeof splitTask === 'function'
                ? splitTask({ reason: 'context_budget', tokens: measurement.total })
                : null;
            actions.push({ stage: 'split_or_handoff', result: out || 'unavailable' });
        }

        const snapshot = {
            formatVersion: 1,
            contextLimit: this.limit,
            tokensUsed: measurement.total,
            sections: measurement.sections,
            stagesApplied,
            actions,
            memoryRefs: ctx.memories.map(m => m.memoryId).filter(Boolean),
            needsRollover: !!ctx.needsRollover,
            withinBudget: measurement.withinBudget
        };

        if (!measurement.withinBudget && blockOnLimit) {
            const err = validationError('context budget cannot be satisfied within the model limit');
            err.details = snapshot;
            throw err;
        }
        return {
            context: ctx, measurement, stagesApplied, actions, snapshot,
            needsRollover: !!ctx.needsRollover
        };
    }
}

/** Build the P2-compatible snapshot summary (same shape as session_snapshots). */
function buildContextSnapshot({
    task = null, run = null, session = null, checkpoint = null,
    context = {}, suggestions = []
} = {}) {
    return {
        formatVersion: 1,
        taskId: task ? (task.taskId || task.id) : null,
        runId: run ? run.runId : null,
        sessionId: session ? session.sessionId : null,
        checkpointId: checkpoint ? checkpoint.checkpointId : null,
        taskGoal: task ? (task.goal || task.title || null) : null,
        completedWork: checkpoint && checkpoint.state ? checkpoint.state.completedWork || [] : [],
        remainingWork: checkpoint && checkpoint.state ? checkpoint.state.remainingWork || [] : [],
        decisions: checkpoint && checkpoint.state ? checkpoint.state.decisions || [] : [],
        memoryRefs: context.memoryRefs || [],
        needsRollover: !!context.needsRollover,
        tokensUsed: context.tokensUsed || 0,
        contextLimit: context.contextLimit || 0,
        stagesApplied: context.stagesApplied || [],
        artifactRefs: checkpoint && checkpoint.state ? checkpoint.state.artifacts || [] : [],
        nextSteps: checkpoint && checkpoint.state ? checkpoint.state.nextSteps || [] : [],
        suggestions: Array.isArray(suggestions) ? suggestions : []
    };
}

module.exports = {
    CJK,
    estimateTokensDefault,
    TokenEstimatorRegistry,
    DEFAULT_ALLOCATION,
    ContextBudgetManager,
    buildContextSnapshot
};
