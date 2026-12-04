/**
 * P6 Task knowledge context.
 *
 * Bridges a Task to retrieval while keeping three layers distinct:
 *   - Memory   (P3): distilled preferences/lessons -> ContextAssembler.memories
 *   - Execution state (P2): Task/Run/Session/Checkpoint -> engine snapshot
 *   - Knowledge (P6): documents/code/technical material -> this service
 *
 * Policy:
 * - a Task may disable knowledge or pin source ids in metadata.knowledge
 *   (`{ enabled:false, sourceIds:[...] }`).
 * - a Worker may only receive knowledge when its tool permissions include
 *   `*` or `knowledge.read`; otherwise retrieval is skipped, never bypassed.
 * - retrieval is always owner-scoped and bounded by a token budget.
 */

const { DomainError } = require('../domainErrors');
const { repositoriesFor } = require('../../db/sqliteUnitOfWork');
const { WorkerRegistry } = require('../worker/workerRegistry');
const { KnowledgeSearchService, DEFAULT_CONTEXT_TOKENS, MAX_CONTEXT_TOKENS } = require('./knowledgeSearchService');

const WORKER_PERMISSION = 'knowledge.read';

function cError(status, code, message) {
    return new DomainError(code, message, { status });
}

function emptyResult(reason, policy = null) {
    return {
        context: '', chunks: [], citations: [], tokensUsed: 0,
        returnedCount: 0, totalCandidates: 0, truncated: false,
        mode: 'none', tokenBudget: 0, reason, policy
    };
}

class KnowledgeContextService {
    constructor({
        db = null, search = null, workers = null, embeddingProvider = null
    } = {}) {
        this.db = db;
        this.search = search || new KnowledgeSearchService({ db, embeddingProvider });
        this.workers = workers || new WorkerRegistry({ db });
    }

    static default(db = null, embeddingProvider = null) {
        return new KnowledgeContextService({ db, embeddingProvider });
    }

    _taskMetadata(taskId, ownerId) {
        if (!taskId) return null;
        const repos = repositoriesFor(this.db || require('../../db/sqliteDb').getSqliteDb());
        const task = repos.tasks.getByOwner(taskId, ownerId);
        return task ? task.metadata || {} : null;
    }

    /** Worker policy: permissions are checked from the registry, never the task. */
    workerPolicy(workerId, ownerId) {
        if (!workerId) return { allowed: true, reason: 'no_worker_requested', workerId: null };
        let worker = null;
        try {
            worker = this.workers.get(workerId, ownerId);
        } catch {
            worker = null;
        }
        if (!worker) return { allowed: false, reason: 'worker_not_found', workerId };
        if (worker.status !== 'enabled') return { allowed: false, reason: 'worker_disabled', workerId };
        const permissions = Array.isArray(worker.toolPermissions) ? worker.toolPermissions : [];
        const allowed = permissions.includes('*') || permissions.includes(WORKER_PERMISSION);
        return {
            allowed,
            reason: allowed ? 'allowed' : 'worker_knowledge_not_allowed',
            workerId,
            permission: WORKER_PERMISSION
        };
    }

    async forTask({
        ownerId, taskId = null, projectId = null, workspaceId = null,
        query = '', workerId = null, tokenBudget = DEFAULT_CONTEXT_TOKENS
    } = {}) {
        if (!ownerId || typeof ownerId !== 'string') {
            throw cError(403, 'KNOWLEDGE_FORBIDDEN', 'ownerId is required');
        }
        const metadata = this._taskMetadata(taskId, ownerId);
        const taskPolicy = (metadata && metadata.knowledge && typeof metadata.knowledge === 'object')
            ? metadata.knowledge : {};
        if (taskPolicy.enabled === false || taskPolicy.mode === 'off') {
            return emptyResult('disabled_by_task');
        }
        const policy = this.workerPolicy(workerId, ownerId);
        if (!policy.allowed) return emptyResult(policy.reason, policy);

        const sourceIds = Array.isArray(taskPolicy.sourceIds) && taskPolicy.sourceIds.length
            ? taskPolicy.sourceIds : null;
        const budget = Math.min(
            Math.max(Number(tokenBudget) || DEFAULT_CONTEXT_TOKENS, 100),
            MAX_CONTEXT_TOKENS
        );
        const result = await this.search.buildContext({
            ownerId, query: query || '', projectId, workspaceId, sourceIds,
            tokenBudget: budget, mode: 'auto', taskId
        });
        return { ...result, reason: result.returnedCount ? 'ok' : 'no_matches', policy };
    }
}

module.exports = { KnowledgeContextService, WORKER_PERMISSION, emptyResult };
