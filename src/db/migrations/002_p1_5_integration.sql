-- Migration 002: P1.5 integration extension (ADDITIVE ONLY)
--
-- Nothing here drops, truncates or rewrites existing P1 tables or rows.
-- 1. `agent_checkpoints`: execution-state checkpoints that are NOT bound to a
--    Task (loop/agent-run checkpoints persisted today in Neon
--    `agent_checkpoints`, or in a process-local Map). Kept separate from the
--    P1 `checkpoints` table, which is Task-scoped by schema (task_id NOT NULL).
-- 2. `workspaces.session_id` / `workspaces.owner_id`: required so a workspace
--    can be found by its session (idempotent create) and owner-scoped reads
--    never leak another owner's rows.
-- 3. `sync_outbox`: idempotency key + lease columns so enqueue is repeatable
--    and a future P7 sync worker can claim work safely.

-- 1. Execution checkpoints (owner/session/workspace scoped, optional task link)
CREATE TABLE IF NOT EXISTS agent_checkpoints (
    checkpoint_id TEXT PRIMARY KEY,
    owner_id TEXT NOT NULL,
    task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
    run_id TEXT REFERENCES task_runs(run_id) ON DELETE SET NULL,
    session_id TEXT,
    workspace_id TEXT,
    status TEXT NOT NULL CHECK (status IN ('running', 'waiting_approval', 'paused', 'completed', 'failed', 'cancelled')),
    state_payload_json TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 1,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_agent_checkpoints_owner ON agent_checkpoints(owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_agent_checkpoints_task ON agent_checkpoints(task_id, version DESC);
CREATE INDEX IF NOT EXISTS idx_agent_checkpoints_session ON agent_checkpoints(session_id);

-- 2. Workspace owner/session identity (owner-scoped reads, idempotent create)
ALTER TABLE workspaces ADD COLUMN owner_id TEXT;
ALTER TABLE workspaces ADD COLUMN session_id TEXT;
CREATE INDEX IF NOT EXISTS idx_workspaces_owner ON workspaces(owner_id, status);
CREATE INDEX IF NOT EXISTS idx_workspaces_session ON workspaces(session_id, status);

-- 3. Outbox idempotency + lease
ALTER TABLE sync_outbox ADD COLUMN idempotency_key TEXT;
ALTER TABLE sync_outbox ADD COLUMN locked_at TEXT;
ALTER TABLE sync_outbox ADD COLUMN locked_by TEXT;
CREATE UNIQUE INDEX IF NOT EXISTS idx_sync_outbox_idempotency
    ON sync_outbox(idempotency_key) WHERE idempotency_key IS NOT NULL;
