-- Migration 003: P2 Execution Engine (ADDITIVE ONLY)
--
-- Nothing here drops, truncates or rewrites an existing P1/P1.5 table or row.
--
-- 1. `sessions`: parent link + context budget accounting + end reason, so a
--    session can be rolled over (`parent_session_id`) instead of letting the
--    conversation grow without bound.
-- 2. `session_snapshots`: bounded context snapshots (summary + counters), kept
--    separate from long-term Memory (P3) and from Artifacts (filesystem).
-- 3. `handoffs`: durable Worker → Orchestrator / Worker → Worker transfer
--    package; survives the end of both sessions.
-- 4. `task_queue`: SQLite-backed execution queue (priority, lease, attempts,
--    dedupe). A partial unique index guarantees one active queue row per Task.
-- 5. `resource_leases`: provider-agnostic model/GPU lease so two Workers can
--    never hold the same exclusive resource at once. No vendor or device is
--    hardcoded here.

-- 1. Session lifecycle / context budget
ALTER TABLE sessions ADD COLUMN parent_session_id TEXT;
ALTER TABLE sessions ADD COLUMN context_used_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN context_limit_tokens INTEGER NOT NULL DEFAULT 0;
ALTER TABLE sessions ADD COLUMN ended_reason TEXT;
CREATE INDEX IF NOT EXISTS idx_sessions_parent ON sessions(parent_session_id);

-- 2. Bounded context snapshots (not long-term memory)
CREATE TABLE IF NOT EXISTS session_snapshots (
    snapshot_id TEXT PRIMARY KEY,
    session_id TEXT NOT NULL REFERENCES sessions(session_id) ON DELETE CASCADE,
    task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
    run_id TEXT REFERENCES task_runs(run_id) ON DELETE SET NULL,
    checkpoint_id TEXT,
    tokens_used INTEGER NOT NULL DEFAULT 0,
    summary_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_session_snapshots_session ON session_snapshots(session_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_session_snapshots_task ON session_snapshots(task_id, created_at DESC);

-- 3. Durable worker handoffs
CREATE TABLE IF NOT EXISTS handoffs (
    handoff_id TEXT PRIMARY KEY,
    task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
    run_id TEXT REFERENCES task_runs(run_id) ON DELETE SET NULL,
    session_id TEXT REFERENCES sessions(session_id) ON DELETE SET NULL,
    from_worker_id TEXT NOT NULL,
    to_worker_id TEXT,
    direction TEXT NOT NULL DEFAULT 'worker_to_worker'
        CHECK (direction IN ('orchestrator_to_worker', 'worker_to_orchestrator', 'worker_to_worker')),
    status TEXT NOT NULL DEFAULT 'pending'
        CHECK (status IN ('pending', 'accepted', 'completed', 'rejected', 'expired')),
    reason TEXT,
    package_json TEXT NOT NULL,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    accepted_at TEXT,
    completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_handoffs_task ON handoffs(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_handoffs_status ON handoffs(status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_handoffs_worker ON handoffs(to_worker_id, status);

-- 4. Execution queue (SQLite is the only durable queue)
CREATE TABLE IF NOT EXISTS task_queue (
    queue_id INTEGER PRIMARY KEY AUTOINCREMENT,
    task_id TEXT NOT NULL REFERENCES tasks(task_id) ON DELETE CASCADE,
    owner_id TEXT NOT NULL,
    priority INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'waiting'
        CHECK (status IN ('waiting', 'ready', 'leased', 'completed', 'failed', 'cancelled')),
    attempts INTEGER NOT NULL DEFAULT 0,
    max_attempts INTEGER NOT NULL DEFAULT 3,
    available_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    lease_owner TEXT,
    lease_expires_at TEXT,
    last_error TEXT,
    created_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
-- At most one ACTIVE queue row per Task => no duplicate execution.
CREATE UNIQUE INDEX IF NOT EXISTS idx_task_queue_active
    ON task_queue(task_id) WHERE status IN ('waiting', 'ready', 'leased');
CREATE INDEX IF NOT EXISTS idx_task_queue_dispatch
    ON task_queue(status, priority DESC, available_at ASC, queue_id ASC);

-- 5. Provider-agnostic resource leases (model / GPU / device)
CREATE TABLE IF NOT EXISTS resource_leases (
    lease_id TEXT PRIMARY KEY,
    resource_key TEXT NOT NULL,
    holder_id TEXT NOT NULL,
    task_id TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
    priority INTEGER NOT NULL DEFAULT 1,
    status TEXT NOT NULL DEFAULT 'held' CHECK (status IN ('held', 'released', 'expired')),
    acquired_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    expires_at TEXT,
    released_at TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_resource_leases_active
    ON resource_leases(resource_key) WHERE status = 'held';
CREATE INDEX IF NOT EXISTS idx_resource_leases_task ON resource_leases(task_id, status);
