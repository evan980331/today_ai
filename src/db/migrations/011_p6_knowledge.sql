-- P6 Knowledge Base (ADDITIVE ONLY)
--
-- Knowledge is deliberately separate from P3 Memory (distilled project facts)
-- and from P2 execution state (Task/Run/Session/Checkpoint):
--
--   knowledge_sources   one imported origin (workspace file, note, directory)
--   knowledge_documents one immutable parsed version of a source
--   knowledge_chunks    heading/offset-aware slices of a document (searchable)
--   knowledge_chunks_fts lexical index kept in sync in the same transaction
--   knowledge_chunk_embeddings optional, provider-scoped vectors
--   knowledge_index_state per-source lexical/embedding status
--   knowledge_retrievals audit of Task/API context retrieval (bounded)
--
-- Every table is owner-scoped. Deleting a source cascades documents -> chunks
-- -> embeddings; the FTS rows are removed by the repository in the same
-- transaction because FTS5 tables cannot carry foreign keys.

CREATE TABLE IF NOT EXISTS knowledge_sources (
    source_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT REFERENCES projects(project_id) ON DELETE SET NULL,
    workspace_id TEXT REFERENCES workspaces(workspace_id) ON DELETE SET NULL,
    kind TEXT NOT NULL DEFAULT 'file'
        CHECK (kind IN ('file', 'note', 'directory')),
    name TEXT NOT NULL,
    origin_type TEXT NOT NULL DEFAULT 'upload'
        CHECK (origin_type IN ('upload', 'workspace', 'note', 'project')),
    source_path TEXT,
    content_hash TEXT,
    byte_size INTEGER NOT NULL DEFAULT 0,
    mime_type TEXT,
    doc_type TEXT,
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'indexing', 'ready', 'failed', 'deleted')),
    error_summary TEXT,
    raw_text TEXT,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    indexed_at TEXT
);

CREATE INDEX IF NOT EXISTS idx_knowledge_sources_owner
    ON knowledge_sources (owner_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_knowledge_sources_scope
    ON knowledge_sources (owner_id, project_id, workspace_id, status);
-- One live source per (owner, workspace, path). Notes have no path and are
-- therefore not constrained here.
CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_sources_live_path
    ON knowledge_sources (owner_id, COALESCE(workspace_id, ''), source_path)
    WHERE source_path IS NOT NULL AND status != 'deleted';

CREATE TABLE IF NOT EXISTS knowledge_documents (
    document_id TEXT PRIMARY KEY,
    source_id TEXT NOT NULL REFERENCES knowledge_sources(source_id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL,
    project_id TEXT,
    workspace_id TEXT,
    title TEXT NOT NULL,
    doc_type TEXT NOT NULL
        CHECK (doc_type IN ('markdown', 'text', 'json', 'pdf', 'code', 'html')),
    version INTEGER NOT NULL DEFAULT 1,
    content_hash TEXT NOT NULL,
    char_count INTEGER NOT NULL DEFAULT 0,
    token_estimate INTEGER NOT NULL DEFAULT 0,
    status TEXT NOT NULL DEFAULT 'active'
        CHECK (status IN ('active', 'superseded', 'deleted')),
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_knowledge_documents_source
    ON knowledge_documents (source_id, version DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_documents_active
    ON knowledge_documents (source_id) WHERE status = 'active';

CREATE TABLE IF NOT EXISTS knowledge_chunks (
    chunk_id TEXT PRIMARY KEY,
    document_id TEXT NOT NULL REFERENCES knowledge_documents(document_id) ON DELETE CASCADE,
    source_id TEXT NOT NULL REFERENCES knowledge_sources(source_id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL,
    project_id TEXT,
    workspace_id TEXT,
    ordinal INTEGER NOT NULL,
    heading TEXT,
    content TEXT NOT NULL,
    start_offset INTEGER NOT NULL DEFAULT 0,
    end_offset INTEGER NOT NULL DEFAULT 0,
    token_estimate INTEGER NOT NULL DEFAULT 0,
    content_hash TEXT NOT NULL,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_document
    ON knowledge_chunks (document_id, ordinal ASC);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_scope
    ON knowledge_chunks (owner_id, project_id, workspace_id);
CREATE INDEX IF NOT EXISTS idx_knowledge_chunks_source
    ON knowledge_chunks (source_id, ordinal ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_knowledge_chunks_ordinal
    ON knowledge_chunks (document_id, ordinal);

CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_chunks_fts USING fts5(
    chunk_id UNINDEXED,
    title,
    heading,
    content,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS knowledge_index_state (
    source_id TEXT PRIMARY KEY REFERENCES knowledge_sources(source_id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL,
    lexical_status TEXT NOT NULL DEFAULT 'pending'
        CHECK (lexical_status IN ('pending', 'ready', 'failed')),
    lexical_version INTEGER NOT NULL DEFAULT 0,
    embedding_status TEXT NOT NULL DEFAULT 'disabled'
        CHECK (embedding_status IN ('disabled', 'pending', 'ready', 'failed')),
    embedding_provider TEXT,
    embedding_model TEXT,
    embedding_dim INTEGER,
    chunk_count INTEGER NOT NULL DEFAULT 0,
    error_summary TEXT,
    indexed_at TEXT,
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE TABLE IF NOT EXISTS knowledge_chunk_embeddings (
    chunk_id TEXT NOT NULL REFERENCES knowledge_chunks(chunk_id) ON DELETE CASCADE,
    provider TEXT NOT NULL,
    model TEXT NOT NULL,
    dim INTEGER NOT NULL,
    vector_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    PRIMARY KEY (chunk_id, provider, model)
);

CREATE INDEX IF NOT EXISTS idx_knowledge_embeddings_scope
    ON knowledge_chunk_embeddings (provider, model);

CREATE TABLE IF NOT EXISTS knowledge_retrievals (
    retrieval_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT,
    workspace_id TEXT,
    task_id TEXT,
    query TEXT NOT NULL DEFAULT '',
    mode TEXT NOT NULL DEFAULT 'lexical'
        CHECK (mode IN ('lexical', 'hybrid', 'context')),
    source_ids_json TEXT NOT NULL DEFAULT '[]',
    chunk_count INTEGER NOT NULL DEFAULT 0,
    returned_count INTEGER NOT NULL DEFAULT 0,
    tokens_used INTEGER NOT NULL DEFAULT 0,
    metadata_json TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);

CREATE INDEX IF NOT EXISTS idx_knowledge_retrievals_owner
    ON knowledge_retrievals (owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_knowledge_retrievals_task
    ON knowledge_retrievals (task_id, created_at DESC);
