/**
 * P6 Knowledge ingestion service.
 *
 * Responsibilities:
 *   validate owner/scope -> resolve a safe workspace path -> read bounded bytes
 *   -> parser registry -> heading-aware chunking -> transactional persistence
 *   (source/document/chunks/FTS/index state) -> optional embeddings.
 *
 * Boundaries:
 * - NEVER executes document content; extracted text is untrusted data.
 * - NEVER reads outside the owner's workspace root (resolveSandboxPath).
 * - NEVER rewrites P1–P5 tables; Knowledge has its own additive tables.
 * - Parser/CPU work happens OUTSIDE the SQLite transaction; only writes are
 *   transactional, so a slow PDF cannot hold a write lock.
 * - Embeddings are optional; a failure marks the embedding index failed while
 *   lexical search stays ready.
 */

const fs = require('fs/promises');
const path = require('path');
const crypto = require('crypto');
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
const { repositoriesFor } = require('../../db/sqliteUnitOfWork');
const { DomainError } = require('../domainErrors');
const { resolveSandboxPath } = require('../filesystem/sandbox');
const { defaultParserRegistry, detectDocType, isSupportedDocument, extensionOf } = require('./parsers');
const { chunkDocument, MAX_CHUNKS_PER_DOCUMENT } = require('./chunking');
const { EmbeddingProviderRegistry } = require('./embeddings');
const { estimateTokensDefault } = require('../memory/contextBudget');

const MAX_FILE_BYTES = 4 * 1024 * 1024;
const MAX_TEXT_BYTES = 2 * 1024 * 1024;
const MAX_IMPORT_FILES = 200;
const MAX_SOURCES_LIST = 200;
const DEFAULT_CHUNK_CHARS = 1200;
const DEFAULT_OVERLAP_CHARS = 150;

const IGNORED_DIRECTORIES = new Set([
    'node_modules', '.git', '.hg', '.svn', 'dist', 'build', 'coverage',
    '.next', '.cache', '__pycache__', 'venv', '.venv', 'target', '.idea', '.vscode'
]);

function kError(status, code, message) {
    return new DomainError(code, message, { status });
}

function checkOwner(ownerId) {
    if (!ownerId || typeof ownerId !== 'string' || !ownerId.trim() || ownerId.length > 256) {
        throw kError(403, 'KNOWLEDGE_FORBIDDEN', 'ownerId is required');
    }
    return ownerId.trim();
}

function checkId(value, label) {
    if (typeof value !== 'string' || !value.trim() || value.length > 128) {
        throw kError(404, 'KNOWLEDGE_NOT_FOUND', `${label} not found`);
    }
    return value.trim();
}

function checkLimit(value, fallback, max) {
    const n = value === undefined || value === null ? fallback : Number(value);
    if (!Number.isInteger(n) || n < 1 || n > max) {
        throw kError(400, 'KNOWLEDGE_INVALID_LIMIT', `limit must be an integer 1..${max}`);
    }
    return n;
}

function checkOptionalString(value, label, max = 256) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value !== 'string' || value.length > max) {
        throw kError(400, 'KNOWLEDGE_INVALID_INPUT', `${label} is invalid`);
    }
    return value.trim() || null;
}

function hashBuffer(buffer) {
    return crypto.createHash('sha256').update(buffer).digest('hex');
}

function hashText(text) {
    return crypto.createHash('sha256').update(String(text), 'utf8').digest('hex');
}

function mimeFor(docType) {
    return {
        markdown: 'text/markdown', text: 'text/plain', json: 'application/json',
        pdf: 'application/pdf', html: 'text/html', code: 'text/plain'
    }[docType] || 'application/octet-stream';
}

function publicSource(source, indexState = null) {
    if (!source) return null;
    return {
        sourceId: source.sourceId,
        name: source.name,
        kind: source.kind,
        originType: source.originType,
        sourcePath: source.sourcePath,
        projectId: source.projectId,
        workspaceId: source.workspaceId,
        contentHash: source.contentHash,
        byteSize: source.byteSize,
        mimeType: source.mimeType,
        docType: source.docType,
        status: source.status,
        errorSummary: source.errorSummary,
        metadata: publicMetadata(source.metadata),
        createdAt: source.createdAt,
        updatedAt: source.updatedAt,
        indexedAt: source.indexedAt,
        index: indexState ? {
            lexicalStatus: indexState.lexicalStatus,
            lexicalVersion: indexState.lexicalVersion,
            embeddingStatus: indexState.embeddingStatus,
            embeddingProvider: indexState.embeddingProvider,
            embeddingModel: indexState.embeddingModel,
            embeddingDim: indexState.embeddingDim,
            chunkCount: indexState.chunkCount,
            errorSummary: indexState.errorSummary,
            indexedAt: indexState.indexedAt
        } : null
    };
}

/** Source metadata is data; never expose a stored raw note body twice. */
function publicMetadata(metadata) {
    if (!metadata || typeof metadata !== 'object') return {};
    const out = {};
    for (const [key, value] of Object.entries(metadata)) {
        if (key === 'rawText') continue;
        if (typeof value === 'string' && value.length > 2000) {
            out[key] = `${value.slice(0, 2000)}…`;
        } else {
            out[key] = value;
        }
    }
    return out;
}

class KnowledgeService {
    constructor({
        db = null,
        parsers = null,
        embeddingRegistry = null,
        embeddingProvider = null,
        workspaceLookup = null,
        readFile = null,
        now = () => Date.now()
    } = {}) {
        this.db = db;
        this.parsers = parsers || defaultParserRegistry();
        let resolved;
        if (embeddingProvider && !embeddingRegistry) {
            resolved = { registry: null, provider: embeddingProvider };
        } else if (embeddingRegistry) {
            resolved = { registry: embeddingRegistry, provider: embeddingProvider || embeddingRegistry.get('none') };
        } else {
            resolved = EmbeddingProviderRegistry.fromEnv(process.env);
        }
        this.embeddingRegistry = resolved.registry;
        this.embeddingProvider = resolved.provider;
        this.workspaceLookup = workspaceLookup || null;
        this.readFile = readFile || ((absPath) => fs.readFile(absPath));
        this.now = now;
    }

    static default(db = null) {
        return new KnowledgeService({ db });
    }

    _uow(fn) {
        return withUnitOfWork(fn, { db: this.db });
    }

    _repos() {
        return repositoriesFor(this.db || require('../../db/sqliteDb').getSqliteDb());
    }

    async _workspace(workspaceId, ownerId) {
        if (!workspaceId) return null;
        if (this.workspaceLookup) {
            try {
                return await this.workspaceLookup(workspaceId, ownerId);
            } catch {
                throw kError(403, 'KNOWLEDGE_FORBIDDEN', 'workspace is not accessible');
            }
        }
        const { WorkspaceService } = require('../workspaceService');
        try {
            const workspace = await WorkspaceService.default().getById(workspaceId, ownerId);
            return { workspaceId: workspace.workspaceId, rootPath: workspace.rootPath };
        } catch {
            throw kError(403, 'KNOWLEDGE_FORBIDDEN', 'workspace is not accessible');
        }
    }

    async _resolvePath(relativePath, workspace) {
        if (!workspace || !workspace.rootPath) {
            throw kError(400, 'KNOWLEDGE_WORKSPACE_REQUIRED', 'workspaceId is required to import a file');
        }
        try {
            return await resolveSandboxPath(relativePath, { root: workspace.rootPath });
        } catch (err) {
            const message = err && err.code === 'FILESYSTEM_SANDBOX_VIOLATION'
                ? 'path escapes the workspace'
                : (err && err.message) || 'invalid path';
            throw kError(400, 'KNOWLEDGE_PATH_INVALID', message);
        }
    }

    // ---- read-side helpers -------------------------------------------------

    listSources(ownerId, {
        projectId = null, workspaceId = null, status = null, limit = 50
    } = {}) {
        const owner = checkOwner(ownerId);
        const safeLimit = checkLimit(limit, 50, MAX_SOURCES_LIST);
        const rows = this._repos().knowledgeSources.list({
            ownerId: owner, projectId: checkOptionalString(projectId, 'projectId'),
            workspaceId: checkOptionalString(workspaceId, 'workspaceId'),
            status: checkOptionalString(status, 'status', 32), limit: safeLimit
        });
        const states = this._repos().knowledgeIndex.forSources(rows.map((row) => row.sourceId), owner);
        const bySource = new Map(states.map((state) => [state.sourceId, state]));
        return rows.map((row) => publicSource(row, bySource.get(row.sourceId) || null));
    }

    getSource(sourceId, ownerId) {
        const owner = checkOwner(ownerId);
        const id = checkId(sourceId, 'source');
        const repos = this._repos();
        const source = repos.knowledgeSources.getById(id, owner);
        if (!source || source.status === 'deleted') {
            throw kError(404, 'KNOWLEDGE_SOURCE_NOT_FOUND', 'knowledge source not found');
        }
        const indexState = repos.knowledgeIndex.get(id, owner);
        const document = repos.knowledgeDocuments.getActiveForSource(id, owner);
        return {
            ...publicSource(source, indexState),
            document: document ? {
                documentId: document.documentId,
                title: document.title,
                docType: document.docType,
                version: document.version,
                charCount: document.charCount,
                tokenEstimate: document.tokenEstimate,
                contentHash: document.contentHash,
                createdAt: document.createdAt
            } : null
        };
    }

    listDocuments(sourceId, ownerId, { limit = 20 } = {}) {
        const owner = checkOwner(ownerId);
        const id = checkId(sourceId, 'source');
        const source = this._repos().knowledgeSources.getById(id, owner);
        if (!source) throw kError(404, 'KNOWLEDGE_SOURCE_NOT_FOUND', 'knowledge source not found');
        return this._repos().knowledgeDocuments.listForSource(id, owner, {
            limit: checkLimit(limit, 20, 100)
        });
    }

    listChunks(documentId, ownerId, { limit = 500 } = {}) {
        const owner = checkOwner(ownerId);
        const id = checkId(documentId, 'document');
        const document = this._repos().knowledgeDocuments.getById(id, owner);
        if (!document) throw kError(404, 'KNOWLEDGE_DOCUMENT_NOT_FOUND', 'knowledge document not found');
        return this._repos().knowledgeChunks.listByDocument(id, owner, {
            limit: checkLimit(limit, 500, 1000)
        });
    }

    stats(ownerId, { projectId = null } = {}) {
        const owner = checkOwner(ownerId);
        const repos = this._repos();
        const sources = repos.knowledgeSources.stats(owner);
        const db = this.db || require('../../db/sqliteDb').getSqliteDb();
        const params = [owner];
        let chunkSql = `
            SELECT COUNT(*) c, COALESCE(SUM(token_estimate), 0) t
            FROM knowledge_chunks c JOIN knowledge_sources s ON s.source_id = c.source_id
            WHERE c.owner_id = ? AND s.status = 'ready'
        `;
        if (projectId) { chunkSql += ' AND c.project_id = ?'; params.push(projectId); }
        const chunks = db.prepare(chunkSql).get(...params);
        return {
            sources,
            chunks: chunks.c,
            tokens: chunks.t,
            embeddings: repos.knowledgeEmbeddings.count(owner),
            embeddingProvider: {
                name: this.embeddingProvider.name,
                model: this.embeddingProvider.model,
                dimensions: this.embeddingProvider.dimensions,
                semantic: !!this.embeddingProvider.semantic,
                available: !!this.embeddingProvider.isAvailable()
            },
            semanticSearch: !!this.embeddingProvider.isAvailable() && !!this.embeddingProvider.semantic
        };
    }

    // ---- write-side --------------------------------------------------------

    /**
     * Import (or refresh) one workspace file. The workspace root is the only
     * readable root; `relativePath` may be relative or absolute-inside-root.
     */
    async importFile({
        ownerId, workspaceId, relativePath, projectId = null, force = false,
        chunkChars = DEFAULT_CHUNK_CHARS, overlapChars = DEFAULT_OVERLAP_CHARS
    } = {}) {
        const owner = checkOwner(ownerId);
        const ws = await this._workspace(checkOptionalString(workspaceId, 'workspaceId'), owner);
        const resolved = await this._resolvePath(relativePath, ws);
        const stat = await fs.stat(resolved.absolutePath).catch(() => null);
        if (!stat || !stat.isFile()) {
            throw kError(400, 'KNOWLEDGE_FILE_NOT_FOUND', 'file does not exist in the workspace');
        }
        if (stat.size > MAX_FILE_BYTES) {
            throw kError(400, 'KNOWLEDGE_FILE_TOO_LARGE', `file exceeds ${MAX_FILE_BYTES} bytes`);
        }
        const name = path.basename(resolved.displayPath);
        if (!isSupportedDocument(name)) {
            throw kError(400, 'KNOWLEDGE_UNSUPPORTED_TYPE', `unsupported document type: ${extensionOf(name) || name}`);
        }
        const buffer = await this.readFile(resolved.absolutePath);
        if (!Buffer.isBuffer(buffer) || buffer.length > MAX_FILE_BYTES) {
            throw kError(400, 'KNOWLEDGE_FILE_TOO_LARGE', `file exceeds ${MAX_FILE_BYTES} bytes`);
        }
        const docType = detectDocType(name);
        return this._importBuffer({
            owner, projectId: checkOptionalString(projectId, 'projectId'),
            workspaceId: ws ? ws.workspaceId : null,
            sourcePath: resolved.displayPath, name, buffer, docType,
            originType: 'workspace', force: !!force, chunkChars, overlapChars
        });
    }

    /** Import every supported file under a workspace directory (bounded). */
    async importDirectory({
        ownerId, workspaceId, relativePath = '.', projectId = null,
        recursive = true, force = false, limit = MAX_IMPORT_FILES
    } = {}) {
        const owner = checkOwner(ownerId);
        const ws = await this._workspace(checkOptionalString(workspaceId, 'workspaceId'), owner);
        const resolved = await this._resolvePath(relativePath, ws);
        const stat = await fs.stat(resolved.absolutePath).catch(() => null);
        if (!stat || !stat.isDirectory()) {
            throw kError(400, 'KNOWLEDGE_DIRECTORY_NOT_FOUND', 'directory does not exist in the workspace');
        }
        const max = checkLimit(limit, MAX_IMPORT_FILES, MAX_IMPORT_FILES);
        const imported = [];
        const skipped = [];
        const failed = [];
        const queue = [resolved.displayPath === '.' ? '' : resolved.displayPath];
        while (queue.length && imported.length + skipped.length + failed.length < max) {
            const current = queue.shift();
            let entries = [];
            try {
                entries = await fs.readdir(
                    (await this._resolvePath(current || '.', ws)).absolutePath,
                    { withFileTypes: true }
                );
            } catch {
                failed.push({ path: current, error: 'directory could not be read' });
                continue;
            }
            for (const entry of entries) {
                if (imported.length + skipped.length + failed.length >= max) break;
                if (entry.isSymbolicLink()) continue;
                const child = current ? `${current}/${entry.name}` : entry.name;
                if (entry.isDirectory()) {
                    if (recursive && !IGNORED_DIRECTORIES.has(entry.name) && !entry.name.startsWith('.')) {
                        queue.push(child);
                    }
                    continue;
                }
                if (!entry.isFile() || !isSupportedDocument(entry.name)) continue;
                try {
                    const out = await this.importFile({
                        ownerId: owner, workspaceId: ws.workspaceId, relativePath: child,
                        projectId, force, chunkChars: DEFAULT_CHUNK_CHARS, overlapChars: DEFAULT_OVERLAP_CHARS
                    });
                    if (out.skipped) skipped.push({ path: child, reason: out.reason || 'unchanged' });
                    else imported.push({ path: child, sourceId: out.source.sourceId });
                } catch (err) {
                    if (err && err.code === 'KNOWLEDGE_FILE_TOO_LARGE') {
                        failed.push({ path: child, error: 'file too large' });
                    } else {
                        failed.push({ path: child, error: (err && err.code) || 'import failed' });
                    }
                }
            }
        }
        return {
            directory: resolved.displayPath, imported, skipped, failed,
            truncated: queue.length > 0, limit: max
        };
    }

    /** Import an explicit text/note source; no filesystem access at all. */
    async importText({
        ownerId, title, content, projectId = null, workspaceId = null,
        docType = null, metadata = {}, force = false,
        chunkChars = DEFAULT_CHUNK_CHARS, overlapChars = DEFAULT_OVERLAP_CHARS
    } = {}) {
        const owner = checkOwner(ownerId);
        if (typeof title !== 'string' || !title.trim() || title.length > 300) {
            throw kError(400, 'KNOWLEDGE_INVALID_INPUT', 'title must be a non-empty string (max 300)');
        }
        if (typeof content !== 'string' || !content.trim()) {
            throw kError(400, 'KNOWLEDGE_INVALID_INPUT', 'content must be a non-empty string');
        }
        const bytes = Buffer.from(content, 'utf8');
        if (bytes.length > MAX_TEXT_BYTES) {
            throw kError(400, 'KNOWLEDGE_TEXT_TOO_LARGE', `content exceeds ${MAX_TEXT_BYTES} bytes`);
        }
        const type = docType && ['markdown', 'text', 'json', 'code'].includes(docType)
            ? docType
            : (/(^|\n)#{1,6}\s/.test(content) ? 'markdown' : 'text');
        const wsId = checkOptionalString(workspaceId, 'workspaceId');
        if (wsId) await this._workspace(wsId, owner);
        return this._importBuffer({
            owner, projectId: checkOptionalString(projectId, 'projectId'), workspaceId: wsId,
            sourcePath: null, name: title.trim(), buffer: bytes, docType: type,
            originType: 'note', rawText: content, metadata, force: !!force,
            chunkChars, overlapChars
        });
    }

    async _importBuffer({
        owner, projectId = null, workspaceId = null, sourcePath = null, name,
        buffer, docType, originType = 'workspace', rawText = null, metadata = {},
        force = false, chunkChars = DEFAULT_CHUNK_CHARS, overlapChars = DEFAULT_OVERLAP_CHARS
    }) {
        const repos = this._repos();
        if (projectId && !repos.projects.getById(projectId)) {
            throw kError(400, 'KNOWLEDGE_PROJECT_NOT_FOUND', 'project does not exist');
        }
        const hash = hashBuffer(buffer);
        const existing = sourcePath
            ? repos.knowledgeSources.findLiveByPath({
                ownerId: owner, workspaceId, sourcePath
            })
            : null;

        if (existing && !force && existing.contentHash === hash && existing.status === 'ready') {
            return {
                skipped: true, reason: 'unchanged',
                source: this.getSource(existing.sourceId, owner),
                duplicate: false
            };
        }

        // Exact-hash duplicate from a DIFFERENT source: never create a second
        // copy of the same knowledge by default.
        if (!force) {
            const duplicate = repos.knowledgeSources.findActiveDocumentByHash({
                ownerId: owner, contentHash: hash, projectId,
                excludeSourceId: existing ? existing.sourceId : null
            });
            if (duplicate) {
                return {
                    skipped: true, reason: 'duplicate',
                    duplicate: true,
                    duplicateOf: {
                        sourceId: duplicate.sourceId, sourceName: duplicate.sourceName,
                        documentId: duplicate.documentId
                    },
                    source: this.getSource(duplicate.sourceId, owner)
                };
            }
        }

        const source = existing
            ? repos.knowledgeSources.update(existing.sourceId, owner, {
                status: 'indexing', errorSummary: null,
                contentHash: hash, byteSize: buffer.length, docType,
                mimeType: mimeFor(docType), projectId,
                rawText
            })
            : repos.knowledgeSources.create({
                ownerId: owner, projectId, workspaceId, kind: rawText ? 'note' : 'file',
                name: name || sourcePath || 'knowledge', originType,
                sourcePath, contentHash: hash, byteSize: buffer.length,
                mimeType: mimeFor(docType), docType, status: 'indexing', metadata, rawText
            });

        try {
            return await this._parseAndStore({
                owner, source, buffer, docType, name: name || source.name,
                chunkChars, overlapChars
            });
        } catch (err) {
            this._markFailed(source.sourceId, owner, err);
            throw err;
        }
    }

    _markFailed(sourceId, owner, err) {
        const code = (err && err.code) || 'KNOWLEDGE_INDEX_FAILED';
        const message = `${code}: ${(err && err.message) || 'indexing failed'}`.slice(0, 500);
        try {
            this._uow((repos) => {
                repos.knowledgeSources.update(sourceId, owner, {
                    status: 'failed', errorSummary: message
                });
                repos.knowledgeIndex.upsert(sourceId, owner, {
                    lexicalStatus: 'failed', errorSummary: message,
                    indexedAt: null
                });
            });
        } catch { /* the original failure is the one to report */ }
    }

    async _parseAndStore({ owner, source, buffer, docType, name, chunkChars, overlapChars }) {
        const parsed = this.parsers.parse({ buffer, docType, name, mimeType: mimeFor(docType) });
        const text = parsed.text;
        const chunks = chunkDocument(text, { maxChars: chunkChars, overlapChars });
        if (!chunks.length) {
            throw kError(400, 'KNOWLEDGE_PARSE_EMPTY', 'document produced no chunks');
        }
        if (chunks.length > MAX_CHUNKS_PER_DOCUMENT) {
            throw kError(400, 'KNOWLEDGE_PARSE_TOO_LARGE', 'document produced too many chunks');
        }
        const tokenEstimate = chunks.reduce((sum, chunk) => sum + (chunk.tokenEstimate || 0), 0);
        const contentHash = hashText(text);
        const title = (parsed.title && parsed.title.trim()) || name || source.name;

        const stored = this._uow((repos) => {
            repos.knowledgeChunks.clearForSource(source.sourceId, owner);
            const document = repos.knowledgeDocuments.createVersion({
                sourceId: source.sourceId, ownerId: owner,
                projectId: source.projectId, workspaceId: source.workspaceId,
                title, docType: parsed.docType || docType, contentHash,
                charCount: text.length, tokenEstimate,
                metadata: { ...(parsed.metadata || {}), sourceOrigin: source.originType }
            });
            const inserted = repos.knowledgeChunks.insertMany(document, chunks, {
                sourceName: source.name, docTitle: title
            });
            const updated = repos.knowledgeSources.update(source.sourceId, owner, {
                status: 'ready', errorSummary: null, contentHash: hashBuffer(buffer),
                byteSize: buffer.length, docType: parsed.docType || docType,
                mimeType: mimeFor(parsed.docType || docType), indexedAt: new Date().toISOString()
            });
            const indexState = repos.knowledgeIndex.upsert(source.sourceId, owner, {
                lexicalStatus: 'ready',
                lexicalVersion: (source.contentHash ? 1 : 0) + 1,
                embeddingStatus: this.embeddingProvider.isAvailable() ? 'pending' : 'disabled',
                embeddingProvider: this.embeddingProvider.isAvailable() ? this.embeddingProvider.name : null,
                embeddingModel: this.embeddingProvider.isAvailable() ? this.embeddingProvider.model : null,
                embeddingDim: this.embeddingProvider.isAvailable() ? this.embeddingProvider.dimensions : null,
                chunkCount: inserted.length, errorSummary: null,
                indexedAt: new Date().toISOString()
            });
            return {
                document, chunks: inserted, source: updated, indexState,
                chunkRecords: chunks.map((chunk, index) => ({ ...chunk, chunkId: inserted[index].chunkId }))
            };
        });

        const embedding = await this._embedSource({
            owner, sourceId: source.sourceId, document: stored.document,
            chunkRecords: stored.chunkRecords
        });

        return {
            skipped: false,
            duplicate: false,
            source: this.getSource(source.sourceId, owner),
            document: {
                documentId: stored.document.documentId,
                version: stored.document.version,
                title: stored.document.title,
                docType: stored.document.docType,
                charCount: stored.document.charCount,
                tokenEstimate: stored.document.tokenEstimate,
                contentHash: stored.document.contentHash
            },
            chunkCount: stored.chunks.length,
            embedding,
            duplicateOf: null
        };
    }

    async _embedSource({ owner, sourceId, document, chunkRecords }) {
        const provider = this.embeddingProvider;
        if (!provider || !provider.isAvailable()) {
            return { status: 'disabled', provider: provider ? provider.name : 'none' };
        }
        try {
            const vectors = await provider.embed(chunkRecords.map((chunk) => chunk.content));
            const pairs = [];
            vectors.forEach((vector, index) => {
                if (Array.isArray(vector) && vector.length === provider.dimensions) {
                    pairs.push([chunkRecords[index].chunkId, vector]);
                }
            });
            this._uow((repos) => {
                repos.knowledgeEmbeddings.replaceForDocument(document.documentId, {
                    provider: provider.name, model: provider.model,
                    dim: provider.dimensions, vectors: pairs
                });
                repos.knowledgeIndex.upsert(sourceId, owner, {
                    embeddingStatus: 'ready', embeddingProvider: provider.name,
                    embeddingModel: provider.model, embeddingDim: provider.dimensions,
                    indexedAt: new Date().toISOString()
                });
            });
            return { status: 'ready', provider: provider.name, model: provider.model, vectors: pairs.length };
        } catch (err) {
            // Lexical search remains fully usable; this is not a source failure.
            try {
                this._uow((repos) => repos.knowledgeIndex.upsert(sourceId, owner, {
                    embeddingStatus: 'failed',
                    errorSummary: `${(err && err.code) || 'KNOWLEDGE_EMBEDDING_FAILED'}: ${(err && err.message) || ''}`.slice(0, 500)
                }));
            } catch { /* keep the ready lexical index */ }
            return { status: 'failed', provider: provider.name, error: (err && err.message) || 'embedding failed' };
        }
    }

    /** Re-parse an existing source from its stored text or workspace file. */
    async reindex(sourceId, ownerId) {
        const owner = checkOwner(ownerId);
        const id = checkId(sourceId, 'source');
        const repos = this._repos();
        const source = repos.knowledgeSources.getById(id, owner);
        if (!source || source.status === 'deleted') {
            throw kError(404, 'KNOWLEDGE_SOURCE_NOT_FOUND', 'knowledge source not found');
        }
        let buffer;
        if (source.rawText) {
            buffer = Buffer.from(source.rawText, 'utf8');
        } else {
            if (!source.sourcePath) {
                throw kError(400, 'KNOWLEDGE_SOURCE_NOT_READABLE', 'source has no stored content to reindex');
            }
            const ws = await this._workspace(source.workspaceId, owner);
            const resolved = await this._resolvePath(source.sourcePath, ws);
            const stat = await fs.stat(resolved.absolutePath).catch(() => null);
            if (!stat || !stat.isFile()) {
                this._markFailed(id, owner, kError(404, 'KNOWLEDGE_FILE_MISSING', 'source file no longer exists'));
                throw kError(404, 'KNOWLEDGE_FILE_MISSING', 'source file no longer exists');
            }
            if (stat.size > MAX_FILE_BYTES) {
                throw kError(400, 'KNOWLEDGE_FILE_TOO_LARGE', `file exceeds ${MAX_FILE_BYTES} bytes`);
            }
            buffer = await this.readFile(resolved.absolutePath);
        }
        try {
            return await this._parseAndStore({
                owner, source, buffer, docType: source.docType || detectDocType(source.name) || 'text',
                name: source.name, chunkChars: DEFAULT_CHUNK_CHARS, overlapChars: DEFAULT_OVERLAP_CHARS
            });
        } catch (err) {
            this._markFailed(id, owner, err);
            throw err;
        }
    }

    /** Hard delete a source and every derived document/chunk/index row. */
    deleteSource(sourceId, ownerId) {
        const owner = checkOwner(ownerId);
        const id = checkId(sourceId, 'source');
        const repos = this._repos();
        const source = repos.knowledgeSources.getById(id, owner);
        if (!source || source.status === 'deleted') {
            throw kError(404, 'KNOWLEDGE_SOURCE_NOT_FOUND', 'knowledge source not found');
        }
        const chunkCount = repos.knowledgeChunks.countBySource(id, owner);
        const documents = repos.knowledgeDocuments.listForSource(id, owner, { limit: 100 }).length;
        this._uow((tx) => {
            tx.knowledgeEmbeddings.deleteForSource(id);
            tx.knowledgeSources.remove(id, owner);
        });
        return {
            sourceId: id, deleted: true,
            removed: { documents, chunks: chunkCount }
        };
    }
}

module.exports = {
    KnowledgeService,
    publicSource,
    checkOwner,
    MAX_FILE_BYTES,
    MAX_TEXT_BYTES,
    MAX_IMPORT_FILES,
    DEFAULT_CHUNK_CHARS,
    DEFAULT_OVERLAP_CHARS,
    estimateTokensDefault
};
