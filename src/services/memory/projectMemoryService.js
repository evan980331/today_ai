/**
 * Today AI P3 Project Memory Service
 *
 * Project-centric knowledge with an explicit lifecycle:
 *
 *   candidate → verified | contested → deprecated        (deleted = hard delete)
 *
 * Rules:
 * - Memory belongs to a Project (or is `global`), never to a Worker or Model.
 * - Every write carries provenance (`source`), an owner, and a CAS version.
 * - Contradictory live entries are flagged into `memory_conflicts` and marked
 *   `contested` until a human resolves them; verification is an explicit act.
 * - Workers may only submit `candidate`; promotion to `verified` is a separate
 *   decision recorded here (never inferred from repetition).
 * - Execution state stays in checkpoints; long-term knowledge lives here.
 */

const crypto = require('crypto');
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
const { validationError, notFoundError, conflictError, asPersistenceError } = require('../domainErrors');

const LEVELS = ['global', 'project', 'task'];
const CATEGORIES = ['fact', 'decision', 'architecture', 'progress', 'preference', 'lesson', 'context'];
const STATUSES = ['candidate', 'verified', 'contested', 'deprecated', 'deleted'];

const TITLE_MAX = 200;
const CONTENT_MAX = 20000;
const TAG_MAX = 20;

function newId(prefix) {
    return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

function nowIso() {
    return new Date().toISOString();
}

function asTags(tags) {
    if (tags === undefined || tags === null) return [];
    if (!Array.isArray(tags)) throw validationError('tags must be an array');
    if (tags.length > TAG_MAX) throw validationError(`tags exceeds ${TAG_MAX} entries`);
    return tags.map(t => {
        if (typeof t !== 'string' || !t.trim() || t.length > 64) throw validationError('each tag must be a 1..64 char string');
        return t.trim();
    });
}

function asSource(source) {
    if (source === undefined || source === null) return {};
    if (typeof source !== 'object' || Array.isArray(source)) throw validationError('source must be an object');
    try {
        return JSON.parse(JSON.stringify(source));
    } catch {
        throw validationError('source must be JSON-serializable');
    }
}

function assertTitle(title) {
    if (typeof title !== 'string' || !title.trim() || title.length > TITLE_MAX) {
        throw validationError(`title must be a 1..${TITLE_MAX} char string`);
    }
    return title.trim();
}

function assertContent(content) {
    if (typeof content !== 'string' || !content.trim() || content.length > CONTENT_MAX) {
        throw validationError(`content must be a 1..${CONTENT_MAX} char string`);
    }
    return content;
}

const TRANSITIONS = {
    candidate: ['verified', 'contested', 'deprecated'],
    verified: ['contested', 'deprecated'],
    contested: ['verified', 'deprecated'],
    deprecated: [],
    deleted: []
};

class ProjectMemoryService {
    constructor({ db = null } = {}) {
        this.db = db;
    }

    static default() {
        return new ProjectMemoryService();
    }

    _uow(fn) {
        try {
            return withUnitOfWork(fn, { db: this.db });
        } catch (err) {
            throw asPersistenceError(err, 'memory operation');
        }
    }

    /**
     * Create a memory. Workers pass `status: 'candidate'` (default); only an
     * explicit verification promotes it. `projectId` is derived from the task
     * when a task is given, so the two can never disagree.
     */
    create({
        ownerId, projectId = null, taskId = null, level = 'project', category = 'fact',
        title, content, tags = [], source = {}, confidence = 0.6, importance = 3, status = 'candidate',
        dedupe = false
    } = {}) {
        if (!ownerId || typeof ownerId !== 'string' || !ownerId.trim()) {
            throw validationError('ownerId is required');
        }
        if (!LEVELS.includes(level)) throw validationError(`level must be one of: ${LEVELS.join(', ')}`);
        if (!CATEGORIES.includes(category)) throw validationError(`category must be one of: ${CATEGORIES.join(', ')}`);
        if (!STATUSES.includes(status) || status === 'deleted') throw validationError('invalid initial status');
        const t = assertTitle(title);
        const c = assertContent(content);
        const tagList = asTags(tags);
        const provenance = asSource(source);
        if (typeof confidence !== 'number' || confidence < 0 || confidence > 1) {
            throw validationError('confidence must be a number between 0 and 1');
        }
        if (!Number.isInteger(importance) || importance < 1 || importance > 5) {
            throw validationError('importance must be an integer 1..5');
        }

        return this._uow((repos) => {
            let resolvedProject = projectId;
            if (taskId) {
                const task = repos.tasks.getById(taskId);
                if (!task) throw notFoundError(`task ${taskId} does not exist`);
                if (task.ownerId !== ownerId) throw notFoundError(`task ${taskId} does not exist`);
                resolvedProject = task.projectId;
            }
            if (level === 'global') {
                resolvedProject = null;
            } else {
                if (!resolvedProject) throw validationError(`${level} memory requires a projectId`);
                if (!repos.projects.getById(resolvedProject)) throw notFoundError(`project ${resolvedProject} does not exist`);
            }

            // Worker submits can repeat on retry/resume; an identical live title in
            // the same project/category is the same knowledge, never a second row.
            if (dedupe) {
                const existing = repos.memories.findLiveByTitle({
                    ownerId: ownerId.trim(), projectId: resolvedProject, title: t, category
                });
                if (existing) return Object.assign({}, existing, { duplicate: true });
            }

            const created = repos.memories.create({
                memoryId: newId('mem'),
                projectId: resolvedProject,
                taskId: taskId || null,
                ownerId: ownerId.trim(),
                level,
                category,
                title: t,
                content: c,
                tags: tagList,
                source: provenance,
                confidence,
                importance,
                status
            });
            return created;
        });
    }

    get(memoryId, ownerId) {
        if (typeof memoryId !== 'string' || !memoryId) throw validationError('memoryId is required');
        if (!ownerId) throw validationError('ownerId is required');
        return this._uow((repos) => {
            const row = repos.memories.getById(memoryId);
            if (!row || row.ownerId !== ownerId || row.status === 'deleted') {
                throw notFoundError('memory not found');
            }
            return row;
        });
    }

    list(ownerId, { projectId = null, level = null, status = null, category = null, limit = 50 } = {}) {
        if (!ownerId) throw validationError('ownerId is required');
        const bounded = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 200) : 50;
        return this._uow((repos) => repos.memories.list({
            ownerId, projectId, level, status, category, limit: bounded
        }));
    }

    /** FTS5 search; a malformed MATCH expression degrades to a safe token query. */
    search(ownerId, { query, projectId = null, statuses = null, limit = 20 } = {}) {
        if (!ownerId) throw validationError('ownerId is required');
        if (typeof query !== 'string' || !query.trim()) throw validationError('query is required');
        const bounded = Number.isInteger(limit) ? Math.min(Math.max(limit, 1), 50) : 20;
        return this._uow((repos) => {
            try {
                return repos.memories.search({ ownerId, query: query.trim(), projectId, statuses, limit: bounded });
            } catch (err) {
                // FTS5 syntax errors are user input, not corruption: retry with a
                // quoted phrase so a stray colon/quote cannot break retrieval.
                const escaped = `"${query.replace(/"/g, ' ').trim()}"`;
                return repos.memories.search({ ownerId, query: escaped, projectId, statuses, limit: bounded });
            }
        });
    }

    update(memoryId, ownerId, {
        expectedVersion, title, content, tags, category, importance, confidence, validUntil
    } = {}) {
        if (!Number.isInteger(expectedVersion) || expectedVersion < 1) {
            throw validationError('expectedVersion must be a positive integer');
        }
        return this._uow((repos) => {
            const current = repos.memories.getById(memoryId);
            if (!current || current.ownerId !== ownerId || current.status === 'deleted') {
                throw notFoundError('memory not found');
            }
            const patch = {};
            if (title !== undefined) patch.title = assertTitle(title);
            if (content !== undefined) patch.content = assertContent(content);
            if (tags !== undefined) patch.tags = asTags(tags);
            if (category !== undefined) {
                if (!CATEGORIES.includes(category)) throw validationError('invalid category');
                patch.category = category;
            }
            if (importance !== undefined) {
                if (!Number.isInteger(importance) || importance < 1 || importance > 5) throw validationError('importance must be 1..5');
                patch.importance = importance;
            }
            if (confidence !== undefined) {
                if (typeof confidence !== 'number' || confidence < 0 || confidence > 1) throw validationError('confidence must be 0..1');
                patch.confidence = confidence;
            }
            if (validUntil !== undefined) patch.validUntil = validUntil === null ? null : String(validUntil);

            const out = repos.memories.updateCas(memoryId, patch, expectedVersion);
            if (out.missing) throw notFoundError('memory not found');
            if (out.conflict) throw conflictError('memory was updated by another writer');
            return out.record;
        });
    }

    setStatus(memoryId, ownerId, { status, expectedVersion, reason = null } = {}) {
        if (!STATUSES.includes(status) || status === 'deleted') throw validationError('invalid status');
        if (!Number.isInteger(expectedVersion) || expectedVersion < 1) throw validationError('expectedVersion must be a positive integer');
        return this._uow((repos) => {
            const current = repos.memories.getById(memoryId);
            if (!current || current.ownerId !== ownerId || current.status === 'deleted') {
                throw notFoundError('memory not found');
            }
            if (current.status === status) return current;
            if (!TRANSITIONS[current.status].includes(status)) {
                throw conflictError(`memory cannot move from ${current.status} to ${status}`);
            }
            const out = repos.memories.updateCas(memoryId, {
                status,
                supersededBy: status === 'deprecated' && reason ? reason : current.supersededBy
            }, expectedVersion);
            if (out.missing) throw notFoundError('memory not found');
            if (out.conflict) throw conflictError('memory was updated by another writer');
            return out.record;
        });
    }

    /**
     * Detect contradictions: same project + category + normalised title, or a
     * very high token overlap between live contents. Matching pairs become
     * `contested` with an open conflict row for human review.
     */
    detectConflicts(ownerId, { projectId = null, limit = 200 } = {}) {
        return this._uow((repos) => {
            const rows = repos.memories.list({ ownerId, projectId, limit })
                .filter(r => r.status === 'candidate' || r.status === 'verified');
            const created = [];
            const norm = (s) => s.toLowerCase().replace(/\s+/g, ' ').trim();
            const tokens = (s) => new Set(norm(s).split(/[^\p{L}\p{N}]+/u).filter(t => t.length > 1));
            const jaccard = (a, b) => {
                if (a.size === 0 || b.size === 0) return 0;
                let inter = 0;
                for (const t of a) if (b.has(t)) inter++;
                return inter / (a.size + b.size - inter);
            };

            for (let i = 0; i < rows.length; i++) {
                for (let j = i + 1; j < rows.length; j++) {
                    const a = rows[i];
                    const b = rows[j];
                    if (a.projectId !== b.projectId) continue;
                    if (a.category !== b.category) continue;
                    const sameTitle = norm(a.title) === norm(b.title);
                    const overlap = jaccard(tokens(a.content), tokens(b.content));
                    if (!sameTitle && overlap < 0.8) continue;
                    if (a.content === b.content) continue;

                    const reason = sameTitle ? 'same_category_title' : `content_overlap_${overlap.toFixed(2)}`;
                    const conflict = repos.memoryConflicts.open({
                        ownerId, projectId: a.projectId, memoryId: a.memoryId, conflictingMemoryId: b.memoryId, reason
                    });
                    for (const row of [a, b]) {
                        if (row.status === 'candidate') {
                            repos.memories.updateCas(row.memoryId, { status: 'contested' }, row.version);
                            row.status = 'contested';
                        }
                    }
                    created.push(conflict);
                }
            }
            return created;
        });
    }

    listConflicts(ownerId, { projectId = null, limit = 50 } = {}) {
        return this._uow((repos) => repos.memoryConflicts.listOpen({ ownerId, projectId, limit }));
    }

    /**
     * Human decision on a conflict:
     *   keep_memory_id / keep_conflicting_id → the other becomes deprecated
     *   deprecate_both                       → both deprecated
     */
    resolveConflict(conflictId, ownerId, { resolution } = {}) {
        const allowed = ['keep_memory', 'keep_conflicting', 'deprecate_both'];
        if (!allowed.includes(resolution)) throw validationError(`resolution must be one of: ${allowed.join(', ')}`);
        return this._uow((repos) => {
            const conflict = repos.memoryConflicts.getById(conflictId);
            if (!conflict || conflict.ownerId !== ownerId) throw notFoundError('conflict not found');
            if (conflict.status !== 'open') throw conflictError('conflict is already resolved');

            const targets = [];
            if (resolution === 'keep_memory') targets.push(conflict.conflictingMemoryId);
            else if (resolution === 'keep_conflicting') targets.push(conflict.memoryId);
            else targets.push(conflict.memoryId, conflict.conflictingMemoryId);

            for (const id of targets) {
                const row = repos.memories.getById(id);
                if (!row || row.status === 'deleted') continue;
                repos.memories.updateCas(id, { status: 'deprecated', supersededBy: conflictId }, row.version);
            }
            const resolved = repos.memoryConflicts.resolve(conflictId, { resolution });
            if (!resolved) throw conflictError('conflict was resolved by another writer');
            return resolved;
        });
    }

    /** Hard delete: entry, FTS row and any conflicts that reference it. */
    remove(memoryId, ownerId) {
        return this._uow((repos) => {
            const row = repos.memories.getById(memoryId);
            if (!row || row.ownerId !== ownerId || row.status === 'deleted') {
                throw notFoundError('memory not found');
            }
            repos.memories.delete(memoryId);
            return { memoryId, deleted: true };
        });
    }

    /**
     * Retrieval for the Orchestrator: verified first, then candidates, capped by
     * an estimated token budget. Returns the entries actually selected.
     */
    retrieve({
        ownerId, projectId = null, taskId = null, query = null, tokenBudget = 1200, limit = 12, estimateTokens = null
    } = {}) {
        const estimate = typeof estimateTokens === 'function'
            ? estimateTokens
            : (text) => Math.ceil(String(text || '').length / 3);
        // Verified project/global knowledge is authoritative context even when the
        // goal wording does not literally match it, so it is always a candidate.
        // Lexical matches (candidates included) come next, and only when nothing
        // matches at all do we fall back to the most important live entries.
        const verifiedRows = this.list(ownerId, { projectId, status: 'verified', limit: Math.min(50, limit * 4) });
        const live = this.list(ownerId, { projectId, limit: Math.min(100, limit * 4) })
            .filter(r => r.status === 'verified' || r.status === 'candidate');
        let matched = [];
        if (query && query.trim()) {
            matched = this.search(ownerId, {
                query,
                projectId,
                statuses: ['verified', 'candidate'],
                limit: Math.min(50, limit * 3)
            });
        }
        if (!matched.length) matched = live;

        const seen = new Set();
        let rows = [];
        for (const row of [...(taskId ? live.filter(r => r.taskId === taskId) : []), ...verifiedRows, ...matched]) {
            if (seen.has(row.memoryId)) continue;
            seen.add(row.memoryId);
            rows.push(row);
        }

        const ordered = rows.slice().sort((a, b) =>
            (b.status === 'verified') - (a.status === 'verified')
            || b.importance - a.importance
            || String(b.updatedAt).localeCompare(String(a.updatedAt)));

        const selected = [];
        let used = 0;
        for (const row of ordered) {
            const cost = estimate(`${row.title}\n${row.content}`);
            if (used + cost > tokenBudget) continue;
            used += cost;
            selected.push({ ...row, estimatedTokens: cost });
            if (selected.length >= limit) break;
        }
        return { items: selected, tokens: used, budget: tokenBudget };
    }

    stats(ownerId, projectId = null) {
        return this._uow((repos) => repos.memories.stats(ownerId, projectId));
    }

    indexConsistency() {
        return this._uow((repos) => repos.memories.indexConsistency());
    }

    rebuildIndex() {
        return this._uow((repos) => repos.memories.rebuildIndex());
    }
}

module.exports = {
    ProjectMemoryService,
    LEVELS,
    CATEGORIES,
    STATUSES,
    TRANSITIONS
};
