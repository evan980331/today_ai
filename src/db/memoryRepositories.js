/**
 * Today AI P3 Memory repositories (SQLite + FTS5)
 *
 * All memory SQL lives here; the service layer only validates and decides.
 *
 * - `memory_entries` holds distilled, project-centric knowledge with CAS version.
 * - `memory_fts` is kept in sync in the SAME transaction as the entry write, so a
 *   committed memory is always searchable and a deleted one never is.
 * - `memory_conflicts` records disagreements for human review.
 */

const crypto = require('crypto');
const { getSqliteDb } = require('./sqliteDb');

function nowIso(date = new Date()) {
    return date.toISOString();
}

function safeJson(value, fallback) {
    if (value === null || value === undefined) return fallback;
    if (typeof value === 'object') return value;
    try {
        const parsed = JSON.parse(value);
        return parsed === null || parsed === undefined ? fallback : parsed;
    } catch {
        return fallback;
    }
}

function newId(prefix) {
    return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

// --- Offline CJK indexing -------------------------------------------------
// FTS5 `unicode61` treats a whole Chinese sentence as ONE token, so substring
// lookup silently fails. We do not add a dictionary or a cloud tokenizer: the
// index stores overlapping CJK bigrams next to the original text, and a CJK
// query is rewritten into the same bigrams. This is lexical (no semantics), but
// it is fully offline and gives partial-word matching.
const CJK_PATTERN = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]/u;
const CJK_RUNS = /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff\uac00-\ud7af]+/gu;
const CJK_MARKER = '\u241f';

function cjkRuns(text) {
    return String(text || '').match(CJK_RUNS) || [];
}

/** Overlapping bigrams (plus single chars for one-character runs). */
function cjkTokens(text) {
    const tokens = new Set();
    for (const run of cjkRuns(text)) {
        if (run.length === 1) tokens.add(run);
        for (let i = 0; i < run.length - 1; i += 1) tokens.add(run.slice(i, i + 2));
    }
    return Array.from(tokens);
}

function cjkIndexText(text) {
    const tokens = cjkTokens(text);
    return tokens.length ? `\n${CJK_MARKER} ${tokens.join(' ')}` : '';
}

function quoteTerm(term) {
    return `"${String(term).replace(/"/g, ' ').trim()}"`;
}

/**
 * Build an FTS5 MATCH expression that mirrors the stored bigrams. Latin tokens
 * keep prefix matching. Returns null when the query has no usable term (e.g. a
 * single CJK character), in which case the caller falls back to LIKE.
 */
function buildMatchExpression(query) {
    const terms = [];
    let singleCjk = false;
    const withoutCjk = String(query || '').replace(CJK_RUNS, ' ');
    for (const token of withoutCjk.split(/[^\p{L}\p{N}]+/u)) {
        if (token) terms.push(`${quoteTerm(token)}*`);
    }
    for (const run of cjkRuns(query)) {
        // A one-character run carries no bigram; when it is the only CJK part the
        // caller falls back to LIKE. Mixed queries keep their bigram terms.
        if (run.length === 1) { singleCjk = true; continue; }
        for (let i = 0; i < run.length - 1; i += 1) terms.push(quoteTerm(run.slice(i, i + 2)));
    }
    if (terms.length === 0) return null;
    return Array.from(new Set(terms)).join(' AND ');
}

class MemoryRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            memoryId: row.memory_id,
            projectId: row.project_id,
            taskId: row.task_id,
            ownerId: row.owner_id,
            level: row.level,
            category: row.category,
            title: row.title,
            content: row.content,
            tags: safeJson(row.tags_json, []),
            source: safeJson(row.source_json, {}),
            confidence: row.confidence,
            importance: row.importance,
            status: row.status,
            version: row.version,
            validUntil: row.valid_until,
            supersededBy: row.superseded_by,
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    _index(memory) {
        const tags = (memory.tags || []).join(' ');
        // The bigram text is appended to the indexed content only; the row returned
        // to callers always comes from memory_entries, so presentation is unchanged.
        const indexedContent = `${memory.content}${cjkIndexText(`${memory.title}\n${memory.content}\n${tags}`)}`;
        this._getDb().prepare('DELETE FROM memory_fts WHERE memory_id = ?').run(memory.memoryId);
        this._getDb().prepare('INSERT INTO memory_fts (memory_id, title, content, tags) VALUES (?, ?, ?, ?)')
            .run(memory.memoryId, memory.title, indexedContent, tags);
    }

    /** Lazily upgrade indexes written before bigram support (idempotent). */
    _ensureCjkIndex() {
        if (this._cjkIndexChecked) return;
        this._cjkIndexChecked = true;
        const stale = this._getDb()
            .prepare('SELECT COUNT(*) c FROM memory_fts WHERE content NOT LIKE ?')
            .get(`%${CJK_MARKER}%`).c;
        if (stale > 0) this.rebuildIndex();
    }

    create({
        memoryId = null, projectId = null, taskId = null, ownerId, level, category,
        title, content, tags = [], source = {}, confidence = 0.6, importance = 3, status = 'candidate'
    } = {}) {
        const id = memoryId || newId('mem');
        const now = nowIso();
        this._getDb().prepare(`
            INSERT INTO memory_entries (memory_id, project_id, task_id, owner_id, level, category, title, content,
                                        tags_json, source_json, confidence, importance, status, version, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
        `).run(id, projectId, taskId, ownerId, level, category, title, content,
            JSON.stringify(tags || []), JSON.stringify(source || {}), confidence, importance, status, now, now);

        const created = this.getById(id);
        this._index(created);
        return created;
    }

    getById(memoryId) {
        return this._map(this._getDb().prepare('SELECT * FROM memory_entries WHERE memory_id = ?').get(memoryId));
    }

    list({ ownerId, projectId = null, includeGlobal = true, status = null, category = null, level = null, limit = 50 } = {}) {
        const where = ['owner_id = ?', "status != 'deleted'"];
        const params = [ownerId];
        if (projectId) {
            if (includeGlobal) {
                where.push('(project_id = ? OR level = \'global\')');
                params.push(projectId);
            } else {
                where.push('project_id = ?');
                params.push(projectId);
            }
        }
        if (status) { where.push('status = ?'); params.push(status); }
        if (category) { where.push('category = ?'); params.push(category); }
        if (level) { where.push('level = ?'); params.push(level); }
        params.push(limit);
        return this._getDb().prepare(`
            SELECT * FROM memory_entries WHERE ${where.join(' AND ')}
            ORDER BY importance DESC, updated_at DESC LIMIT ?
        `).all(...params).map(r => this._map(r));
    }

    /** CAS update; returns { record } | { conflict, current } | { missing }. */
    updateCas(memoryId, patch = {}, expectedVersion) {
        const current = this.getById(memoryId);
        if (!current) return { missing: true };
        if (current.version !== expectedVersion) return { conflict: true, current };

        const next = {
            title: patch.title === undefined ? current.title : patch.title,
            content: patch.content === undefined ? current.content : patch.content,
            tags: patch.tags === undefined ? current.tags : patch.tags,
            category: patch.category === undefined ? current.category : patch.category,
            importance: patch.importance === undefined ? current.importance : patch.importance,
            confidence: patch.confidence === undefined ? current.confidence : patch.confidence,
            status: patch.status === undefined ? current.status : patch.status,
            validUntil: patch.validUntil === undefined ? current.validUntil : patch.validUntil,
            supersededBy: patch.supersededBy === undefined ? current.supersededBy : patch.supersededBy
        };
        const now = nowIso();
        const res = this._getDb().prepare(`
            UPDATE memory_entries
            SET title = ?, content = ?, tags_json = ?, category = ?, importance = ?, confidence = ?,
                status = ?, valid_until = ?, superseded_by = ?, version = version + 1, updated_at = ?
            WHERE memory_id = ? AND version = ? AND status != 'deleted'
        `).run(next.title, next.content, JSON.stringify(next.tags || []), next.category,
            next.importance, next.confidence, next.status, next.validUntil, next.supersededBy, now,
            memoryId, expectedVersion);
        if (res.changes === 0) return { conflict: true, current: this.getById(memoryId) };

        const updated = this.getById(memoryId);
        if (updated.status === 'deleted') {
            this._getDb().prepare('DELETE FROM memory_fts WHERE memory_id = ?').run(memoryId);
        } else {
            this._index(updated);
        }
        return { record: updated };
    }

    /** Hard delete + index/conflict cleanup (requirement: memory removal). */
    delete(memoryId) {
        const db = this._getDb();
        const row = this.getById(memoryId);
        if (!row) return false;
        db.prepare('DELETE FROM memory_conflicts WHERE memory_id = ? OR conflicting_memory_id = ?').run(memoryId, memoryId);
        db.prepare('DELETE FROM memory_entries WHERE memory_id = ?').run(memoryId);
        db.prepare('DELETE FROM memory_fts WHERE memory_id = ?').run(memoryId);
        return true;
    }

    /**
     * FTS5 search scoped to one owner/project. Results are ranked by bm25 and
     * then by status/importance so verified knowledge wins ties.
     */
    search({ ownerId, query, projectId = null, includeGlobal = true, statuses = null, limit = 20 } = {}) {
        const where = ['owner_id = ?'];
        const params = [ownerId];
        if (projectId) {
            where.push(includeGlobal ? "(project_id = ? OR level = 'global')" : 'project_id = ?');
            params.push(projectId);
        }
        where.push("status != 'deleted'");
        if (Array.isArray(statuses) && statuses.length) {
            where.push(`status IN (${statuses.map(() => '?').join(', ')})`);
            params.push(...statuses);
        }

        this._ensureCjkIndex();
        const hasCjk = CJK_PATTERN.test(query);
        const likeSearch = () => {
            // Space-separated terms are ANDed; each term is matched as a substring
            // in title/content/tags, which covers mixed CJK+Latin and tag search.
            const terms = String(query).split(/\s+/).filter(Boolean);
            const clause = [];
            const likeParams = [];
            for (const term of (terms.length ? terms : [query])) {
                const like = `%${term.replace(/[%_]/g, '')}%`;
                clause.push('(title LIKE ? OR content LIKE ? OR tags_json LIKE ?)');
                likeParams.push(like, like, like);
            }
            return this._getDb().prepare(`
                SELECT * FROM memory_entries WHERE ${where.concat(clause).join(' AND ')}
                ORDER BY (status = 'verified') DESC, importance DESC, updated_at DESC
                LIMIT ?
            `).all(...params, ...likeParams, limit).map(row => ({ ...this._map(row), rank: null }));
        };

        const expression = buildMatchExpression(query);
        if (!expression) return likeSearch();

        const rows = this._getDb().prepare(`
            SELECT m.*, bm25(memory_fts) AS rank
            FROM memory_fts
            JOIN memory_entries m ON m.memory_id = memory_fts.memory_id
            WHERE memory_fts MATCH ? AND ${where.map(w => w.replace(/\b(owner_id|project_id|level|status|title|content|tags_json)\b/g, 'm.$1')).join(' AND ')}
            ORDER BY (m.status = 'verified') DESC, rank ASC, m.importance DESC, m.updated_at DESC
            LIMIT ?
        `).all(expression, ...params, limit).map(row => ({ ...this._map(row), rank: row.rank }));

        // A bigram query can miss an exact contiguous phrase that LIKE would find
        // (e.g. acronym-ish wording); fall back rather than returning nothing.
        if (!rows.length && hasCjk) return likeSearch();
        return rows;
    }

    /** Live rows with an exact same title (used to make candidate writes idempotent). */
    findLiveByTitle({ ownerId, projectId = null, title, category = null } = {}) {
        const where = ['owner_id = ?', "status != 'deleted'", 'title = ?'];
        const params = [ownerId, title];
        if (projectId) { where.push('project_id = ?'); params.push(projectId); }
        if (category) { where.push('category = ?'); params.push(category); }
        return this._map(this._getDb().prepare(
            `SELECT * FROM memory_entries WHERE ${where.join(' AND ')} ORDER BY updated_at DESC LIMIT 1`
        ).get(...params));
    }

    /** Consistency check for the index (counts must match exactly). */
    indexConsistency() {
        const db = this._getDb();
        const entries = db.prepare("SELECT COUNT(*) c FROM memory_entries WHERE status != 'deleted'").get().c;
        const indexed = db.prepare('SELECT COUNT(*) c FROM memory_fts').get().c;
        const missing = db.prepare(`
            SELECT COUNT(*) c FROM memory_entries m
            WHERE m.status != 'deleted'
              AND NOT EXISTS (SELECT 1 FROM memory_fts f WHERE f.memory_id = m.memory_id)
        `).get().c;
        const orphans = db.prepare(`
            SELECT COUNT(*) c FROM memory_fts f
            WHERE NOT EXISTS (SELECT 1 FROM memory_entries m WHERE m.memory_id = f.memory_id AND m.status != 'deleted')
        `).get().c;
        return { entries, indexed, missing, orphans, ok: missing === 0 && orphans === 0 };
    }

    rebuildIndex() {
        const db = this._getDb();
        db.prepare('DELETE FROM memory_fts').run();
        for (const row of db.prepare("SELECT * FROM memory_entries WHERE status != 'deleted'").all()) {
            this._index(this._map(row));
        }
        return this.indexConsistency();
    }

    stats(ownerId, projectId = null) {
        const params = [ownerId];
        let sql = "SELECT status, COUNT(*) c FROM memory_entries WHERE owner_id = ? AND status != 'deleted'";
        if (projectId) { sql += ' AND (project_id = ? OR level = \'global\')'; params.push(projectId); }
        sql += ' GROUP BY status';
        const out = { candidate: 0, verified: 0, contested: 0, deprecated: 0 };
        for (const row of this._getDb().prepare(sql).all(...params)) out[row.status] = row.c;
        return out;
    }
}

class MemoryConflictRepository {
    constructor(db = null) {
        this.db = db;
    }
    _getDb() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            conflictId: row.conflict_id,
            ownerId: row.owner_id,
            projectId: row.project_id,
            memoryId: row.memory_id,
            conflictingMemoryId: row.conflicting_memory_id,
            reason: row.reason,
            status: row.status,
            resolution: row.resolution,
            createdAt: row.created_at,
            resolvedAt: row.resolved_at
        };
    }

    open({ ownerId, projectId = null, memoryId, conflictingMemoryId, reason }) {
        const existing = this._getDb().prepare(`
            SELECT * FROM memory_conflicts
            WHERE memory_id = ? AND conflicting_memory_id = ? AND status = 'open'
        `).get(memoryId, conflictingMemoryId);
        if (existing) return this._map(existing);

        const id = newId('conflict');
        const now = nowIso();
        this._getDb().prepare(`
            INSERT INTO memory_conflicts (conflict_id, owner_id, project_id, memory_id, conflicting_memory_id, reason, status, created_at)
            VALUES (?, ?, ?, ?, ?, ?, 'open', ?)
        `).run(id, ownerId, projectId, memoryId, conflictingMemoryId, reason, now);
        return this.getById(id);
    }

    getById(conflictId) {
        return this._map(this._getDb().prepare('SELECT * FROM memory_conflicts WHERE conflict_id = ?').get(conflictId));
    }

    listOpen({ ownerId, projectId = null, limit = 50 } = {}) {
        const params = [ownerId];
        let sql = "SELECT * FROM memory_conflicts WHERE owner_id = ? AND status = 'open'";
        if (projectId) { sql += ' AND project_id = ?'; params.push(projectId); }
        sql += ' ORDER BY created_at DESC LIMIT ?';
        params.push(limit);
        return this._getDb().prepare(sql).all(...params).map(r => this._map(r));
    }

    resolve(conflictId, { resolution }) {
        const now = nowIso();
        const res = this._getDb().prepare(`
            UPDATE memory_conflicts SET status = 'resolved', resolution = ?, resolved_at = ?
            WHERE conflict_id = ? AND status = 'open'
        `).run(resolution, now, conflictId);
        return res.changes === 1 ? this.getById(conflictId) : null;
    }
}

function memoryRepositoriesFor(db) {
    return {
        memories: new MemoryRepository(db),
        memoryConflicts: new MemoryConflictRepository(db)
    };
}

module.exports = {
    cjkRuns, cjkTokens, cjkIndexText, buildMatchExpression, MemoryRepository, MemoryConflictRepository, memoryRepositoriesFor };
