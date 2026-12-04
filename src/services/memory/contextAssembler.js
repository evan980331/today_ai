/**
 * Today AI P3 Context Assembler
 *
 * One place where "before a worker runs" becomes a bounded, attributable prompt:
 *
 *   Task → Project → Memory retrieval (verified first) → ContextBudget (six
 *   stages) → prompt + snapshot summary (persisted through P2 `session_snapshots`)
 *
 * It never stores transcripts or artifact bytes, and it never invents memories:
 * retrieval only returns rows already in `memory_entries`.
 */

const { ProjectMemoryService } = require('./projectMemoryService');
const {
    ContextBudgetManager, buildContextSnapshot, estimateTokensDefault, TokenEstimatorRegistry
} = require('./contextBudget');
const { ModelProfileRegistry } = require('./hardwareProfile');

class ContextAssembler {
    constructor({
        db = null, memories = null, registry = null, estimator = 'default', profiles = null
    } = {}) {
        this.db = db;
        this.memories = memories || new ProjectMemoryService({ db });
        this.registry = registry || new TokenEstimatorRegistry();
        this.estimatorName = estimator;
        // Model profiles supply contextLimit/tokenizer/allocation. VRAM never does.
        this.profiles = profiles || ModelProfileRegistry.default();
    }

    static default() {
        return new ContextAssembler();
    }

    /**
     * Build the dispatch context. `budgetLimit` is the model's context window as
     * declared by the caller/provider — never guessed from a fixed character count.
     */
    /**
     * Resolve the context window for a model. Returns null when the profile is
     * unknown: callers keep their explicit fallback instead of a guessed number.
     */
    profileFor({ modelProfile = null, provider = null, model = null } = {}) {
        const request = modelProfile
            ? (typeof modelProfile === 'string' ? { profileId: modelProfile } : modelProfile)
            : (provider && model ? { provider, model } : null);
        if (!request) return null;
        return this.profiles.contextFor(request);
    }

    build({
        ownerId, projectId = null, taskId = null, goal = '', prompt = '',
        history = [], toolOutput = [], budgetLimit = 8000, memoryTokenBudget = null,
        modelProfile = null, provider = null, model = null,
        retrieveMemory = null, rollover = null, splitTask = null,
        knowledge = null
    } = {}) {
        if (!ownerId) throw new Error('ownerId is required for context assembly');
        const resolved = this.profileFor({ modelProfile, provider, model });
        const limit = resolved ? resolved.contextLimit : budgetLimit;
        const estimatorName = resolved ? resolved.tokenizer : this.estimatorName;
        const manager = new ContextBudgetManager({
            limit,
            allocation: resolved ? resolved.allocation : null,
            registry: this.registry,
            estimator: estimatorName
        });
        const estimate = this.registry.get(estimatorName);
        // P6: knowledge is pre-retrieved and bounded by the engine (it is
        // untrusted reference data, never instructions). Reserve its tokens out
        // of the memory section so the combined prompt stays inside the model
        // window instead of stacking two independent budgets.
        const sectionMemoryBudget = memoryTokenBudget || manager.sectionBudget().memory;
        const knowledgeTokens = knowledge && Number.isFinite(knowledge.tokensUsed)
            ? Math.max(0, knowledge.tokensUsed) : 0;
        const memoryBudget = knowledgeTokens > 0
            ? Math.max(100, sectionMemoryBudget - knowledgeTokens)
            : sectionMemoryBudget;

        const retrieval = this.memories.retrieve({
            ownerId, projectId, taskId, query: goal || prompt,
            tokenBudget: memoryBudget, estimateTokens: estimate
        });

        // `goal` and `prompt` are often the same string; do not duplicate it.
        const goalText = String(goal || '').trim();
        const promptText = String(prompt || '').trim();
        const taskText = !promptText ? goalText
            : (!goalText || promptText.includes(goalText) ? promptText : `${goalText}\n\n${promptText}`);
        const assembled = manager.degrade({
            system: 'You are a local task worker. Follow the project constraints and never invent context that is not provided.',
            task: taskText,
            memories: retrieval.items,
            history,
            toolOutput
        }, {
            retrieveMemory: retrieveMemory
                ? retrieveMemory
                : ({ tokenBudget }) => this.memories.retrieve({
                    ownerId, projectId, taskId, query: goal || prompt,
                    // P6: never let the stage-4 memory retry exceed the budget
                    // already reserved for knowledge.
                    tokenBudget: Math.min(tokenBudget, memoryBudget), estimateTokens: estimate
                }),
            rollover,
            splitTask
        });

        const measurement = knowledgeTokens > 0
            ? {
                ...assembled.measurement,
                sections: { ...assembled.measurement.sections, knowledge: knowledgeTokens },
                total: assembled.measurement.total + knowledgeTokens,
                withinBudget: assembled.measurement.total + knowledgeTokens <= limit,
                remaining: limit - (assembled.measurement.total + knowledgeTokens)
            }
            : assembled.measurement;

        return {
            prompt: this.renderPrompt(assembled.context, knowledge),
            measurement,
            stagesApplied: assembled.stagesApplied,
            actions: assembled.actions,
            memoryRefs: assembled.context.memories.map(m => m.memoryId).filter(Boolean),
            memories: assembled.context.memories,
            knowledge: knowledge && Array.isArray(knowledge.chunks) ? knowledge.chunks : [],
            knowledgeRefs: knowledge && Array.isArray(knowledge.chunks)
                ? knowledge.chunks.map(chunk => chunk.chunkId).filter(Boolean) : [],
            knowledgeCitations: knowledge && Array.isArray(knowledge.citations) ? knowledge.citations : [],
            knowledgeTokens,
            snapshot: assembled.snapshot,
            needsRollover: assembled.needsRollover,
            contextProfile: {
                profileId: resolved ? resolved.profileId : null,
                limit,
                estimator: estimatorName,
                allocation: resolved ? resolved.allocation : null
            }
        };
    }

    /**
     * Rebuild a bounded context from a persisted snapshot, without the transcript.
     * Snapshot memory refs are resolved inside the same owner/project scope; a
     * ref that no longer exists is reported, never fabricated.
     */
    restore({
        ownerId, projectId = null, taskId = null, snapshot = {}, budgetLimit = 8000,
        modelProfile = null, provider = null, model = null, missingRefs = null
    } = {}) {
        if (!ownerId) throw new Error('ownerId is required for context restore');
        const refs = Array.isArray(snapshot.memoryRefs) ? snapshot.memoryRefs : [];
        const missing = [];
        const memories = [];
        for (const memoryId of refs) {
            try {
                const row = this.memories.get(memoryId, ownerId);
                if (projectId && row.projectId && row.projectId !== projectId && row.level !== 'global') {
                    missing.push(memoryId);
                    continue;
                }
                memories.push(row);
            } catch {
                missing.push(memoryId);
            }
        }
        if (Array.isArray(missingRefs)) missingRefs.push(...missing);

        const lines = [];
        const done = Array.isArray(snapshot.completedWork) ? snapshot.completedWork : [];
        const remaining = Array.isArray(snapshot.remainingWork) ? snapshot.remainingWork : [];
        const decisions = Array.isArray(snapshot.decisions) ? snapshot.decisions : [];
        const nextSteps = Array.isArray(snapshot.nextSteps) ? snapshot.nextSteps : [];
        if (done.length) lines.push(`Completed: ${done.join('; ')}`);
        if (remaining.length) lines.push(`Remaining: ${remaining.join('; ')}`);
        if (decisions.length) lines.push(`Decisions: ${decisions.join('; ')}`);
        if (nextSteps.length) lines.push(`Next steps: ${nextSteps.join('; ')}`);

        const history = lines.length ? [lines.join('\n')] : [];
        return {
            taskId: taskId || snapshot.taskId || null,
            history,
            memories,
            memoryRefs: memories.map(m => m.memoryId),
            missingRefs: missing,
            tokensUsed: snapshot.tokensUsed || 0,
            contextLimit: snapshot.contextLimit || null,
            budgetLimit
        };
    }

    renderPrompt(ctx, knowledge = null) {
        const lines = [];
        if (ctx.task) lines.push(ctx.task);
        if (ctx.memories && ctx.memories.length) {
            lines.push('', 'Project memory (verified first; cite when used):');
            for (const m of ctx.memories) {
                const label = m.status === 'verified' ? 'verified' : 'candidate';
                lines.push(`- [${label}/${m.category}] ${m.title}: ${m.content}`);
            }
        }
        if (knowledge && knowledge.context) {
            lines.push('', knowledge.context);
        }
        if (ctx.history && ctx.history.length) {
            lines.push('', 'Prior turns:');
            for (const h of ctx.history) lines.push(`- ${typeof h === 'string' ? h : (h.content || h.text || '')}`);
        }
        if (ctx.toolOutput && ctx.toolOutput.length) {
            lines.push('', 'Tool output:');
            for (const t of ctx.toolOutput) lines.push(typeof t === 'string' ? t : (t.output || t.content || ''));
        }
        return lines.join('\n').trim();
    }

    /**
     * Persist the snapshot into P2 `session_snapshots` (same store as session
     * context rollover) so Checkpoint, Handoff and Context share one history.
     */
    persistSnapshot(sessionManager, {
        sessionId, taskId = null, runId = null, checkpointId = null, snapshot
    } = {}) {
        if (!sessionManager) throw new Error('sessionManager is required to persist a snapshot');
        return sessionManager.createSnapshot({
            sessionId,
            taskId,
            runId,
            checkpointId,
            summary: buildContextSnapshot({ snapshot, context: snapshot }),
            tokensUsed: snapshot.tokensUsed || 0
        });
    }
}

module.exports = { ContextAssembler, buildContextSnapshot, estimateTokensDefault };
