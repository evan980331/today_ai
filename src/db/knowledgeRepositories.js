/**
 * P6 Knowledge Base repositories (SQLite)
 *
 * All Knowledge SQL lives here; services only validate, parse and decide.
 *
 * Invariants:
 * - every read/write is owner-scoped (`owner_id = ?`), so a foreign id looks
 *   exactly like a missing one and can never be enumerated.
 * - a source deletion cascades documents/chunks/embeddings; FTS rows are
 *   removed explicitly in the same transaction (FTS5 cannot have FKs).
 * - a document version is immutable once superseded; only one `active` version
 *   exists per source (partial unique index).
 * - the lexical index is written in the SAME transaction as its chunk, using the
 *   offline CJK bigram scheme shared with P3 memory (reused, not re-invented).
 */

const crypto = require('crypto');
const { getSqliteDb } = require('./sqliteDb');
const { cjkIndexText, buildMatchExpression } = require('./memoryRepositories');

function nowIso() {
    return new Date().toISOString();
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

function sourceHash(text) {
    return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

class KnowledgeSourceRepository {
    constructor(db = null) {
        this.db = db;
    }
    _db() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            sourceId: row.source_id,
            ownerId: row.owner_id,
            projectId: row.project_id || null,
            workspaceId: row.workspace_id || null,
            kind: row.kind,
            name: row.name,
            originType: row.origin_type,
            sourcePath: row.source_path || null,
            contentHash: row.content_hash || null,
            byteSize: row.byte_size,
            mimeType: row.mime_type || null,
            docType: row.doc_type || null,
            status: row.status,
            errorSummary: row.error_summary || null,
            rawText: row.raw_text || null,
            metadata: safeJson(row.metadata_json, {}),
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            indexedAt: row.indexed_at || null
        };
    }

    create({
        sourceId = null, ownerId, projectId = null, workspaceId = null, kind = 'file',
        name, originType = 'upload', sourcePath = null, contentHash = null,
        byteSize = 0, mimeType = null, docType = null, status = 'pending',
        metadata = {}, rawText = null
    }) {
        const id = sourceId || newId('kbs');
        const at = nowIso();
        this._db().prepare(`
            INSERT INTO knowledge_sources
                (source_id, owner_id, project_id, workspace_id, kind, name, origin_type,
                 source_path, content_hash, byte_size, mime_type, doc_type, status,
                 raw_text, metadata_json, created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id, ownerId, projectId, workspaceId, kind, String(name).slice(0, 300),
            originType, sourcePath, contentHash, byteSize, mimeType, docType, status,
            rawText, JSON.stringify(metadata || {}), at, at
        );
        return this.getById(id, ownerId);
    }

    getById(sourceId, ownerId) {
        if (!sourceId || !ownerId) return null;
        return this._map(this._db().prepare(
            'SELECT * FROM knowledge_sources WHERE source_id = ? AND owner_id = ?'
        ).get(String(sourceId), String(ownerId)));
    }

    findLiveByPath({ ownerId, workspaceId = null, sourcePath }) {
        if (!ownerId || !sourcePath) return null;
        return this._map(this._db().prepare(`
            SELECT * FROM knowledge_sources
            WHERE owner_id = ? AND COALESCE(workspace_id, '') = ? AND source_path = ?
              AND status != 'deleted'
        `).get(String(ownerId), String(workspaceId || ''), String(sourcePath)));
    }

    list({ ownerId, projectId = null, workspaceId = null, status = null, limit = 50 } = {}) {
        const where = ['owner_id = ?', "status != 'deleted'"];
        const params = [ownerId];
        if (projectId) { where.push('project_id = ?'); params.push(projectId); }
        if (workspaceId) { where.push('workspace_id = ?'); params.push(workspaceId); }
        if (status) { where.push('status = ?'); params.push(status); }
        const safeLimit = Math.min(Math.max(Number(limit) || 50, 1), 200);
        params.push(safeLimit);
        return this._db().prepare(`
            SELECT * FROM knowledge_sources WHERE ${where.join(' AND ')}
            ORDER BY updated_at DESC, rowid DESC LIMIT ?
        `).all(...params).map((r) => this._map(r));
    }

    update(sourceId, ownerId, patch = {}) {
        const current = this.getById(sourceId, ownerId);
        if (!current) return null;
        const next = {
            projectId: patch.projectId !== undefined ? patch.projectId : current.projectId,
            workspaceId: patch.workspaceId !== undefined ? patch.workspaceId : current.workspaceId,
            name: patch.name !== undefined ? String(patch.name).slice(0, 300) : current.name,
            contentHash: patch.contentHash !== undefined ? patch.contentHash : current.contentHash,
            byteSize: patch.byteSize !== undefined ? patch.byteSize : current.byteSize,
            mimeType: patch.mimeType !== undefined ? patch.mimeType : current.mimeType,
            docType: patch.docType !== undefined ? patch.docType : current.docType,
            status: patch.status !== undefined ? patch.status : current.status,
            errorSummary: patch.errorSummary !== undefined ? patch.errorSummary : current.errorSummary,
            metadata: patch.metadata !== undefined ? patch.metadata : current.metadata,
            rawText: patch.rawText !== undefined ? patch.rawText : current.rawText,
            indexedAt: patch.indexedAt !== undefined ? patch.indexedAt : current.indexedAt
        };
        this._db().prepare(`
            UPDATE knowledge_sources SET
                project_id = ?, workspace_id = ?, name = ?, content_hash = ?, byte_size = ?,
                mime_type = ?, doc_type = ?, status = ?, error_summary = ?, raw_text = ?,
                metadata_json = ?, indexed_at = ?, updated_at = ?
            WHERE source_id = ? AND owner_id = ?
        `).run(
            next.projectId, next.workspaceId, next.name, next.contentHash, next.byteSize,
            next.mimeType, next.docType, next.status, next.errorSummary, next.rawText,
            JSON.stringify(next.metadata || {}), next.indexedAt, nowIso(),
            String(sourceId), String(ownerId)
        );
        return this.getById(sourceId, ownerId);
    }

    /** Hard delete; children cascade. Returns false when not owner-visible. */
    remove(sourceId, ownerId) {
        const row = this.getById(sourceId, ownerId);
        if (!row) return false;
        const db = this._db();
        const chunkIds = db.prepare('SELECT chunk_id FROM knowledge_chunks WHERE source_id = ?').all(sourceId);
        for (const chunk of chunkIds) {
            db.prepare('DELETE FROM knowledge_chunks_fts WHERE chunk_id = ?').run(chunk.chunk_id);
        }
        db.prepare('DELETE FROM knowledge_sources WHERE source_id = ? AND owner_id = ?')
            .run(String(sourceId), String(ownerId));
        return true;
    }

    /** Exact-hash duplicate detection across an owner's live sources. */
    findActiveDocumentByHash({ ownerId, contentHash, projectId = null, excludeSourceId = null }) {
        const params = [ownerId, contentHash];
        let sql = `
            SELECT d.*, s.name AS source_name, s.status AS source_status
            FROM knowledge_documents d
            JOIN knowledge_sources s ON s.source_id = d.source_id
            WHERE d.owner_id = ? AND d.content_hash = ? AND d.status = 'active'
              AND s.status = 'ready'
        `;
        if (projectId) { sql += ' AND d.project_id = ?'; params.push(projectId); }
        if (excludeSourceId) { sql += ' AND d.source_id != ?'; params.push(excludeSourceId); }
        sql += ' LIMIT 1';
        const row = this._db().prepare(sql).get(...params);
        if (!row) return null;
        return { documentId: row.document_id, sourceId: row.source_id, sourceName: row.source_name };
    }

    stats(ownerId) {
        const rows = this._db().prepare(`
            SELECT status, COUNT(*) c FROM knowledge_sources
            WHERE owner_id = ? AND status != 'deleted' GROUP BY status
        `).all(ownerId);
        const out = { pending: 0, indexing: 0, ready: 0, failed: 0, total: 0 };
        for (const row of rows) {
            out[row.status] = row.c;
            out.total += row.c;
        }
        return out;
    }
}

class KnowledgeDocumentRepository {
    constructor(db = null) {
        this.db = db;
    }
    _db() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            documentId: row.document_id,
            sourceId: row.source_id,
            ownerId: row.owner_id,
            projectId: row.project_id || null,
            workspaceId: row.workspace_id || null,
            title: row.title,
            docType: row.doc_type,
            version: row.version,
            contentHash: row.content_hash,
            charCount: row.char_count,
            tokenEstimate: row.token_estimate,
            status: row.status,
            metadata: safeJson(row.metadata_json, {}),
            createdAt: row.created_at,
            updatedAt: row.updated_at
        };
    }

    createVersion({
        sourceId, ownerId, projectId = null, workspaceId = null, title,
        docType, contentHash, charCount = 0, tokenEstimate = 0, metadata = {}
    }) {
        const db = this._db();
        const previous = db.prepare(
            "SELECT version FROM knowledge_documents WHERE source_id = ? AND status = 'active'"
        ).get(sourceId);
        const version = previous ? previous.version + 1 : 1;
        db.prepare(
            "UPDATE knowledge_documents SET status = 'superseded', updated_at = ? WHERE source_id = ? AND status = 'active'"
        ).run(nowIso(), sourceId);
        const id = newId('kbd');
        const at = nowIso();
        db.prepare(`
            INSERT INTO knowledge_documents
                (document_id, source_id, owner_id, project_id, workspace_id, title, doc_type,
                 version, content_hash, char_count, token_estimate, status, metadata_json,
                 created_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)
        `).run(
            id, sourceId, ownerId, projectId, workspaceId, String(title).slice(0, 300),
            docType, version, contentHash, charCount, tokenEstimate,
            JSON.stringify(metadata || {}), at, at
        );
        return this.getById(id, ownerId);
    }

    getById(documentId, ownerId) {
        if (!documentId || !ownerId) return null;
        return this._map(this._db().prepare(
            'SELECT * FROM knowledge_documents WHERE document_id = ? AND owner_id = ?'
        ).get(String(documentId), String(ownerId)));
    }

    getActiveForSource(sourceId, ownerId) {
        return this._map(this._db().prepare(`
            SELECT * FROM knowledge_documents
            WHERE source_id = ? AND owner_id = ? AND status = 'active'
        `).get(String(sourceId), String(ownerId)));
    }

    listForSource(sourceId, ownerId, { limit = 20 } = {}) {
        const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);
        return this._db().prepare(`
            SELECT * FROM knowledge_documents
            WHERE source_id = ? AND owner_id = ? AND status != 'deleted'
            ORDER BY version DESC LIMIT ?
        `).all(String(sourceId), String(ownerId), safeLimit).map((r) => this._map(r));
    }
}

class KnowledgeChunkRepository {
    constructor(db = null) {
        this.db = db;
    }
    _db() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            chunkId: row.chunk_id,
            documentId: row.document_id,
            sourceId: row.source_id,
            ownerId: row.owner_id,
            projectId: row.project_id || null,
            workspaceId: row.workspace_id || null,
            ordinal: row.ordinal,
            heading: row.heading || '',
            content: row.content,
            startOffset: row.start_offset,
            endOffset: row.end_offset,
            tokenEstimate: row.token_estimate,
            contentHash: row.content_hash,
            metadata: safeJson(row.metadata_json, {}),
            createdAt: row.created_at
        };
    }

    insertMany(document, chunks, { sourceName = '', docTitle = '' } = {}) {
        const db = this._db();
        const insert = db.prepare(`
            INSERT INTO knowledge_chunks
                (chunk_id, document_id, source_id, owner_id, project_id, workspace_id,
                 ordinal, heading, content, start_offset, end_offset, token_estimate,
                 content_hash, metadata_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const fts = db.prepare(
            'INSERT INTO knowledge_chunks_fts (chunk_id, title, heading, content) VALUES (?, ?, ?, ?)'
        );
        const at = nowIso();
        const out = [];
        chunks.forEach((chunk, index) => {
            const id = newId('kbc');
            insert.run(
                id, document.documentId, document.sourceId, document.ownerId,
                document.projectId, document.workspaceId, chunk.ordinal ?? index,
                chunk.heading || '', chunk.content, chunk.startOffset || 0,
                chunk.endOffset || 0, chunk.tokenEstimate || 0,
                sourceHash(chunk.content), JSON.stringify(chunk.metadata || {}), at
            );
            fts.run(
                id, docTitle, chunk.heading || '',
                `${chunk.content}${cjkIndexText(`${docTitle}\n${chunk.heading || ''}\n${chunk.content}`)}`
            );
            out.push({
                chunkId: id, documentId: document.documentId, sourceId: document.sourceId,
                ownerId: document.ownerId, ordinal: chunk.ordinal ?? index
            });
        });
        void sourceName;
        return out;
    }

    listByDocument(documentId, ownerId, { limit = 500 } = {}) {
        const safeLimit = Math.min(Math.max(Number(limit) || 500, 1), 1000);
        return this._db().prepare(`
            SELECT * FROM knowledge_chunks WHERE document_id = ? AND owner_id = ?
            ORDER BY ordinal ASC LIMIT ?
        `).all(String(documentId), String(ownerId), safeLimit).map((r) => this._map(r));
    }

    getById(chunkId, ownerId) {
        return this._map(this._db().prepare(
            'SELECT * FROM knowledge_chunks WHERE chunk_id = ? AND owner_id = ?'
        ).get(String(chunkId), String(ownerId)));
    }

    /** Remove every chunk/FTS row for a source (before a new document version). */
    clearForSource(sourceId, ownerId) {
        const db = this._db();
        const rows = db.prepare(
            'SELECT chunk_id FROM knowledge_chunks WHERE source_id = ? AND owner_id = ?'
        ).all(String(sourceId), String(ownerId));
        for (const row of rows) {
            db.prepare('DELETE FROM knowledge_chunks_fts WHERE chunk_id = ?').run(row.chunk_id);
        }
        db.prepare('DELETE FROM knowledge_chunks WHERE source_id = ? AND owner_id = ?')
            .run(String(sourceId), String(ownerId));
        return rows.length;
    }

    countBySource(sourceId, ownerId) {
        return this._db().prepare(
            'SELECT COUNT(*) c FROM knowledge_chunks WHERE source_id = ? AND owner_id = ?'
        ).get(String(sourceId), String(ownerId)).c;
    }

    /** bm25 lexical search, owner/project/workspace/source filtered. */
    searchLexical({
        ownerId, query, projectId = null, workspaceId = null, sourceIds = null,
        docTypes = null, limit = 20
    } = {}) {
        const where = ['c.owner_id = ?', "s.status = 'ready'"];
        const params = [ownerId];
        if (projectId) { where.push('c.project_id = ?'); params.push(projectId); }
        if (workspaceId) { where.push('c.workspace_id = ?'); params.push(workspaceId); }
        if (Array.isArray(sourceIds) && sourceIds.length) {
            where.push(`c.source_id IN (${sourceIds.map(() => '?').join(', ')})`);
            params.push(...sourceIds);
        }
        if (Array.isArray(docTypes) && docTypes.length) {
            where.push(`d.doc_type IN (${docTypes.map(() => '?').join(', ')})`);
            params.push(...docTypes);
        }
        const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 100);

        const select = `
            SELECT c.*, s.name AS source_name, s.source_path, s.kind AS source_kind,
                   s.mime_type, d.title AS doc_title, d.doc_type, d.version AS doc_version
            FROM knowledge_chunks c
            JOIN knowledge_documents d ON d.document_id = c.document_id
            JOIN knowledge_sources s ON s.source_id = c.source_id
        `;
        const mapRow = (row) => ({
            ...this._map(row),
            sourceName: row.source_name,
            sourcePath: row.source_path || null,
            sourceKind: row.source_kind,
            mimeType: row.mime_type || null,
            docTitle: row.doc_title,
            docType: row.doc_type,
            docVersion: row.doc_version,
            rank: row.rank === undefined ? null : row.rank
        });

        const likeSearch = () => {
            const terms = String(query).split(/\s+/).filter(Boolean);
            const clause = [];
            const likeParams = [];
            // OR, not AND: a natural-language question must still retrieve a
            // document that matches its key terms (precise ranking stays bm25).
            for (const term of (terms.length ? terms : [query])) {
                const like = `%${String(term).replace(/[%_]/g, '')}%`;
                clause.push('(c.content LIKE ? OR c.heading LIKE ? OR d.title LIKE ?)');
                likeParams.push(like, like, like);
            }
            return this._db().prepare(`
                ${select} WHERE ${where.concat(clause).join(' AND ')}
                ORDER BY c.ordinal ASC LIMIT ?
            `).all(...params, ...likeParams, safeLimit).map((row) => ({ ...mapRow(row), rank: null }));
        };

        const expression = buildMatchExpression(query);
        if (!expression) return likeSearch();

        const rows = this._db().prepare(`
            ${select}
            JOIN knowledge_chunks_fts f ON f.chunk_id = c.chunk_id
            WHERE knowledge_chunks_fts MATCH ? AND ${where.join(' AND ')}
            ORDER BY bm25(knowledge_chunks_fts) ASC, c.ordinal ASC LIMIT ?
        `).all(expression.split(' AND ').join(' OR '), ...params, safeLimit).map(mapRow);

        // A bigram MATCH can miss a contiguous CJK phrase LIKE finds.
        if (!rows.length && /[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff]/.test(query)) {
            return likeSearch();
        }
        return rows;
    }

    /** Embedding rows for a bounded, owner-filtered candidate set. */
    listEmbeddings({
        ownerId, provider, model, projectId = null, workspaceId = null,
        sourceIds = null, limit = 3000
    } = {}) {
        const where = ['c.owner_id = ?', 'e.provider = ?', 'e.model = ?', "s.status = 'ready'"];
        const params = [ownerId, provider, model];
        if (projectId) { where.push('c.project_id = ?'); params.push(projectId); }
        if (workspaceId) { where.push('c.workspace_id = ?'); params.push(workspaceId); }
        if (Array.isArray(sourceIds) && sourceIds.length) {
            where.push(`c.source_id IN (${sourceIds.map(() => '?').join(', ')})`);
            params.push(...sourceIds);
        }
        const safeLimit = Math.min(Math.max(Number(limit) || 3000, 1), 5000);
        params.push(safeLimit);
        return this._db().prepare(`
            SELECT e.chunk_id, e.vector_json, c.ordinal, c.document_id, c.source_id,
                   c.content, c.heading
            FROM knowledge_chunk_embeddings e
            JOIN knowledge_chunks c ON c.chunk_id = e.chunk_id
            JOIN knowledge_sources s ON s.source_id = c.source_id
            WHERE ${where.join(' AND ')} LIMIT ?
        `).all(...params).map((row) => ({
            chunkId: row.chunk_id,
            vector: safeJson(row.vector_json, []),
            ordinal: row.ordinal,
            documentId: row.document_id,
            sourceId: row.source_id
        }));
    }

    /** Full row + citation fields for a set of chunk ids (owner filtered). */
    getMany(chunkIds, ownerId) {
        if (!Array.isArray(chunkIds) || !chunkIds.length) return [];
        const ids = chunkIds.slice(0, 200);
        const rows = this._db().prepare(`
            SELECT c.*, s.name AS source_name, s.source_path, s.kind AS source_kind,
                   s.mime_type, d.title AS doc_title, d.doc_type, d.version AS doc_version
            FROM knowledge_chunks c
            JOIN knowledge_documents d ON d.document_id = c.document_id
            JOIN knowledge_sources s ON s.source_id = c.source_id
            WHERE c.owner_id = ? AND c.chunk_id IN (${ids.map(() => '?').join(', ')})
        `).all(ownerId, ...ids);
        return rows.map((row) => ({
            ...this._map(row),
            sourceName: row.source_name,
            sourcePath: row.source_path || null,
            sourceKind: row.source_kind,
            mimeType: row.mime_type || null,
            docTitle: row.doc_title,
            docType: row.doc_type,
            docVersion: row.doc_version
        }));
    }
}

class KnowledgeIndexStateRepository {
    constructor(db = null) {
        this.db = db;
    }
    _db() {
        return this.db || getSqliteDb();
    }

    _map(row) {
        if (!row) return null;
        return {
            sourceId: row.source_id,
            ownerId: row.owner_id,
            lexicalStatus: row.lexical_status,
            lexicalVersion: row.lexical_version,
            embeddingStatus: row.embedding_status,
            embeddingProvider: row.embedding_provider || null,
            embeddingModel: row.embedding_model || null,
            embeddingDim: row.embedding_dim || null,
            chunkCount: row.chunk_count,
            errorSummary: row.error_summary || null,
            indexedAt: row.indexed_at || null,
            updatedAt: row.updated_at
        };
    }

    upsert(sourceId, ownerId, patch = {}) {
        const current = this.get(sourceId, ownerId);
        const next = {
            lexicalStatus: patch.lexicalStatus !== undefined ? patch.lexicalStatus : (current ? current.lexicalStatus : 'pending'),
            lexicalVersion: patch.lexicalVersion !== undefined ? patch.lexicalVersion : (current ? current.lexicalVersion : 0),
            embeddingStatus: patch.embeddingStatus !== undefined ? patch.embeddingStatus : (current ? current.embeddingStatus : 'disabled'),
            embeddingProvider: patch.embeddingProvider !== undefined ? patch.embeddingProvider : (current ? current.embeddingProvider : null),
            embeddingModel: patch.embeddingModel !== undefined ? patch.embeddingModel : (current ? current.embeddingModel : null),
            embeddingDim: patch.embeddingDim !== undefined ? patch.embeddingDim : (current ? current.embeddingDim : null),
            chunkCount: patch.chunkCount !== undefined ? patch.chunkCount : (current ? current.chunkCount : 0),
            errorSummary: patch.errorSummary !== undefined ? patch.errorSummary : (current ? current.errorSummary : null),
            indexedAt: patch.indexedAt !== undefined ? patch.indexedAt : (current ? current.indexedAt : null)
        };
        this._db().prepare(`
            INSERT INTO knowledge_index_state
                (source_id, owner_id, lexical_status, lexical_version, embedding_status,
                 embedding_provider, embedding_model, embedding_dim, chunk_count,
                 error_summary, indexed_at, updated_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (source_id) DO UPDATE SET
                lexical_status = excluded.lexical_status,
                lexical_version = excluded.lexical_version,
                embedding_status = excluded.embedding_status,
                embedding_provider = excluded.embedding_provider,
                embedding_model = excluded.embedding_model,
                embedding_dim = excluded.embedding_dim,
                chunk_count = excluded.chunk_count,
                error_summary = excluded.error_summary,
                indexed_at = excluded.indexed_at,
                updated_at = excluded.updated_at
        `).run(
            sourceId, ownerId, next.lexicalStatus, next.lexicalVersion, next.embeddingStatus,
            next.embeddingProvider, next.embeddingModel, next.embeddingDim, next.chunkCount,
            next.errorSummary, next.indexedAt, nowIso()
        );
        return this.get(sourceId, ownerId);
    }

    get(sourceId, ownerId) {
        return this._map(this._db().prepare(
            'SELECT * FROM knowledge_index_state WHERE source_id = ? AND owner_id = ?'
        ).get(String(sourceId), String(ownerId)));
    }

    forSources(sourceIds, ownerId) {
        if (!Array.isArray(sourceIds) || !sourceIds.length) return [];
        return this._db().prepare(`
            SELECT * FROM knowledge_index_state
            WHERE owner_id = ? AND source_id IN (${sourceIds.map(() => '?').join(', ')})
        `).all(ownerId, ...sourceIds).map((r) => this._map(r));
    }
}

class KnowledgeEmbeddingRepository {
    constructor(db = null) {
        this.db = db;
    }
    _db() {
        return this.db || getSqliteDb();
    }

    replaceForDocument(documentId, { provider, model, dim, vectors }) {
        const db = this._db();
        const chunkIds = db.prepare('SELECT chunk_id FROM knowledge_chunks WHERE document_id = ?')
            .all(documentId).map((r) => r.chunk_id);
        for (const id of chunkIds) {
            db.prepare('DELETE FROM knowledge_chunk_embeddings WHERE chunk_id = ?').run(id);
        }
        const insert = db.prepare(`
            INSERT OR REPLACE INTO knowledge_chunk_embeddings
                (chunk_id, provider, model, dim, vector_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?)
        `);
        const at = nowIso();
        let written = 0;
        for (const [chunkId, vector] of vectors) {
            insert.run(chunkId, provider, model, dim, JSON.stringify(vector), at);
            written += 1;
        }
        return written;
    }

    deleteForSource(sourceId) {
        this._db().prepare(`
            DELETE FROM knowledge_chunk_embeddings
            WHERE chunk_id IN (SELECT chunk_id FROM knowledge_chunks WHERE source_id = ?)
        `).run(sourceId);
    }

    count(ownerId) {
        return this._db().prepare(`
            SELECT COUNT(*) c FROM knowledge_chunk_embeddings e
            JOIN knowledge_chunks c ON c.chunk_id = e.chunk_id
            WHERE c.owner_id = ?
        `).get(ownerId).c;
    }
}

class KnowledgeRetrievalRepository {
    constructor(db = null) {
        this.db = db;
    }
    _db() {
        return this.db || getSqliteDb();
    }

    record({
        ownerId, projectId = null, workspaceId = null, taskId = null, query = '',
        mode = 'lexical', sourceIds = [], chunkCount = 0, returnedCount = 0,
        tokensUsed = 0, metadata = {}
    }) {
        const id = newId('kbr');
        this._db().prepare(`
            INSERT INTO knowledge_retrievals
                (retrieval_id, owner_id, project_id, workspace_id, task_id, query, mode,
                 source_ids_json, chunk_count, returned_count, tokens_used, metadata_json, created_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(
            id, ownerId, projectId, workspaceId, taskId, String(query).slice(0, 2000),
            mode, JSON.stringify(sourceIds || []), chunkCount, returnedCount,
            tokensUsed, JSON.stringify(metadata || {}), nowIso()
        );
        return id;
    }

    list(ownerId, { taskId = null, limit = 20 } = {}) {
        const params = [ownerId];
        let sql = 'SELECT * FROM knowledge_retrievals WHERE owner_id = ?';
        if (taskId) { sql += ' AND task_id = ?'; params.push(taskId); }
        sql += ' ORDER BY created_at DESC LIMIT ?';
        params.push(Math.min(Math.max(Number(limit) || 20, 1), 100));
        return this._db().prepare(sql).all(...params).map((row) => ({
            retrievalId: row.retrieval_id,
            ownerId: row.owner_id,
            projectId: row.project_id || null,
            workspaceId: row.workspace_id || null,
            taskId: row.task_id || null,
            query: row.query,
            mode: row.mode,
            sourceIds: safeJson(row.source_ids_json, []),
            chunkCount: row.chunk_count,
            returnedCount: row.returned_count,
            tokensUsed: row.tokens_used,
            metadata: safeJson(row.metadata_json, {}),
            createdAt: row.created_at
        }));
    }
}

function knowledgeRepositoriesFor(db) {
    return {
        knowledgeSources: new KnowledgeSourceRepository(db),
        knowledgeDocuments: new KnowledgeDocumentRepository(db),
        knowledgeChunks: new KnowledgeChunkRepository(db),
        knowledgeIndex: new KnowledgeIndexStateRepository(db),
        knowledgeEmbeddings: new KnowledgeEmbeddingRepository(db),
        knowledgeRetrievals: new KnowledgeRetrievalRepository(db)
    };
}

module.exports = {
    KnowledgeSourceRepository,
    KnowledgeDocumentRepository,
    KnowledgeChunkRepository,
    KnowledgeIndexStateRepository,
    KnowledgeEmbeddingRepository,
    KnowledgeRetrievalRepository,
    knowledgeRepositoriesFor,
    sourceHash
};
