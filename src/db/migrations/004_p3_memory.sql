-- Migration 004: P3 Project Memory, FTS5 and conflict tracking (ADDITIVE ONLY)
--
-- Memory is Project-centric: a memory row belongs to a project (or is global,
-- project_id NULL) and never to a Worker or Model. Conversation transcripts and
-- raw tool output are NOT stored here — only distilled, attributable knowledge.
--
-- `memory_fts` is a normal (non-external-content) FTS5 table with `memory_id`
-- UNINDEXED, kept in sync transactionally by the repository. This keeps Chinese
-- tokenisation working (`unicode61`) without depending on triggers that would be
-- invisible to the repositories.

CREATE TABLE IF NOT EXISTS memory_entries (
    memory_id TEXT PRIMARY KEY,
    project_id TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
    task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
    owner_id TEXT NOT NULL,
    level TEXT NOT NULL CHECK (level IN ('global', 'project', 'task')),
    category TEXT NOT NULL CHECK (category IN ('fact', 'decision', 'architecture', 'progress', 'preference', 'lesson', 'context')),
    title TEXT NOT NULL,
    content TEXT NOT NULL,
    tags_json TEXT NOT NULL DEFAULT '[]',
    source_json TEXT NOT NULL DEFAULT '{}',
    confidence REAL NOT NULL DEFAULT 0.6 CHECK (confidence >= 0 AND confidence <= 1),
    importance INTEGER NOT NULL DEFAULT 3 CHECK (importance BETWEEN 1 AND 5),
    status TEXT NOT NULL DEFAULT 'candidate'
        CHECK (status IN ('candidate', 'verified', 'contested', 'deprecated', 'deleted')),
    version INTEGER NOT NULL DEFAULT 1,
    valid_until TEXT,
    superseded_by TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_memory_project_status
    ON memory_entries(project_id, status, importance DESC, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_owner_status
    ON memory_entries(owner_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_memory_task ON memory_entries(task_id);
CREATE INDEX IF NOT EXISTS idx_memory_category ON memory_entries(project_id, category, status);
-- Lookup index for the conflict detector. It is deliberately NOT unique: two
-- workers may hold competing versions of the same fact, and that is exactly what
-- `memory_conflicts` + the `contested` status exist to surface for review.
CREATE INDEX IF NOT EXISTS idx_memory_live_title
    ON memory_entries(COALESCE(project_id, ''), category, title) WHERE status != 'deleted';

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
    memory_id UNINDEXED,
    title,
    content,
    tags,
    tokenize = 'unicode61 remove_diacritics 2'
);

CREATE TABLE IF NOT EXISTS memory_conflicts (
    conflict_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    project_id TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
    memory_id TEXT NOT NULL REFERENCES memory_entries(memory_id) ON DELETE CASCADE,
    conflicting_memory_id TEXT NOT NULL REFERENCES memory_entries(memory_id) ON DELETE CASCADE,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    resolution TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_memory_conflicts_project
    ON memory_conflicts(project_id, status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_conflicts_open_pair
    ON memory_conflicts(memory_id, conflicting_memory_id) WHERE status = 'open';
