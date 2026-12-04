-- Migration 012: P7 Neon Sync / Backup (ADDITIVE, preserves all outbox rows)
--
-- SQLite cannot widen a CHECK constraint, so the P1.5 `sync_outbox` table is
-- rebuilt in place with the same ids, payloads and idempotency keys. No row is
-- deleted and no other table is touched.
--
-- 1. sync_outbox: add `processing`, retry scheduling, entity version, synced_at.
-- 2. sync_runs: one auditable row per sync attempt (including partial failure).
-- 3. sync_conflicts: detected divergence, resolved explicitly (never silently).
-- 4. backup_records: backup/restore audit, integrity and retention metadata.

-- 1. Rebuild sync_outbox -----------------------------------------------------
ALTER TABLE sync_outbox RENAME TO sync_outbox_pre_p7;

CREATE TABLE sync_outbox (
    outbox_id INTEGER PRIMARY KEY AUTOINCREMENT,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    operation TEXT NOT NULL CHECK (operation IN ('INSERT', 'UPDATE', 'DELETE')),
    payload_json TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'processing', 'synced', 'failed')),
    retry_count INTEGER NOT NULL DEFAULT 0,
    idempotency_key TEXT,
    locked_at TEXT,
    locked_by TEXT,
    next_attempt_at TEXT,
    entity_version INTEGER NOT NULL DEFAULT 0,
    synced_at TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    last_error TEXT
);

INSERT INTO sync_outbox (
    outbox_id, entity_type, entity_id, operation, payload_json, status, retry_count,
    idempotency_key, locked_at, locked_by, created_at, updated_at, last_error
)
SELECT
    outbox_id, entity_type, entity_id, operation, payload_json, status, retry_count,
    idempotency_key, locked_at, locked_by, created_at, updated_at, last_error
FROM sync_outbox_pre_p7;

DROP TABLE sync_outbox_pre_p7;

CREATE INDEX IF NOT EXISTS idx_sync_outbox_pending ON sync_outbox(status, outbox_id ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_outbox_idempotency
    ON sync_outbox(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_sync_outbox_retry
    ON sync_outbox(status, next_attempt_at, outbox_id);
CREATE INDEX IF NOT EXISTS idx_sync_outbox_entity
    ON sync_outbox(entity_type, entity_id, outbox_id);

-- 2. Sync runs ---------------------------------------------------------------
CREATE TABLE IF NOT EXISTS sync_runs (
    run_id TEXT PRIMARY KEY,
    provider TEXT NOT NULL,
    status TEXT NOT NULL CHECK (status IN ('running', 'completed', 'partial', 'failed', 'skipped')),
    claimed INTEGER NOT NULL DEFAULT 0,
    synced INTEGER NOT NULL DEFAULT 0,
    failed INTEGER NOT NULL DEFAULT 0,
    duplicates INTEGER NOT NULL DEFAULT 0,
    conflicts INTEGER NOT NULL DEFAULT 0,
    started_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    finished_at TEXT,
    error_summary TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_runs_started ON sync_runs(started_at DESC);

-- 3. Sync conflicts ----------------------------------------------------------
CREATE TABLE IF NOT EXISTS sync_conflicts (
    conflict_id TEXT PRIMARY KEY,
    outbox_id INTEGER NOT NULL,
    entity_type TEXT NOT NULL,
    entity_id TEXT NOT NULL,
    reason TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved')),
    resolution TEXT CHECK (resolution IN ('local_wins', 'deferred')),
    local_version INTEGER NOT NULL DEFAULT 0,
    remote_version INTEGER,
    local_payload_json TEXT NOT NULL,
    remote_summary TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    resolved_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_sync_conflicts_status ON sync_conflicts(status, created_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_conflicts_outbox
    ON sync_conflicts(outbox_id) WHERE status = 'open';

-- 4. Backup records ----------------------------------------------------------
CREATE TABLE IF NOT EXISTS backup_records (
    backup_id TEXT PRIMARY KEY,
    name TEXT NOT NULL UNIQUE,
    path TEXT NOT NULL,
    trigger TEXT NOT NULL CHECK (trigger IN ('manual', 'automatic', 'pre_restore', 'pre_migration')),
    status TEXT NOT NULL CHECK (status IN ('creating', 'ready', 'failed', 'pruned', 'restored')),
    integrity TEXT,
    migration_version INTEGER,
    size_bytes INTEGER,
    table_counts_json TEXT,
    error_summary TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    verified_at TEXT,
    restored_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_backup_records_created ON backup_records(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_backup_records_status ON backup_records(status, created_at DESC);
