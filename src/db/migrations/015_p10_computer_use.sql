-- P10 Computer Use Platform (ADDITIVE ONLY)
--
-- Nothing here drops, truncates or rewrites a P0-P9 table or row.
-- SQLite remains the only authority and Comet stays the only orchestrator.
-- Screenshots, downloads and uploads are tracked as artifact *references*;
-- bytes live in the controlled artifact directory, never in this table and
-- never inside the canonical event payload.

-- 1. One operator session driving one driver (browser | desktop) for one Task.
-- A session is NOT a second Task state authority: task_id is the only link and
-- it must already belong to the same owner.
CREATE TABLE IF NOT EXISTS computer_sessions (
    session_id      TEXT PRIMARY KEY,
    owner_id        TEXT NOT NULL,
    task_id         TEXT NOT NULL,
    run_id          TEXT,
    worker_id       TEXT NOT NULL,
    driver          TEXT NOT NULL,
    driver_kind     TEXT NOT NULL CHECK (driver_kind IN ('browser', 'desktop')),
    status          TEXT NOT NULL DEFAULT 'created'
                    CHECK (status IN ('created', 'running', 'paused', 'awaiting_approval',
                                      'completed', 'failed', 'cancelled')),
    scope_json      TEXT NOT NULL DEFAULT '{}',
    plan_json       TEXT NOT NULL DEFAULT '[]',
    next_index      INTEGER NOT NULL DEFAULT 0,
    max_steps       INTEGER NOT NULL DEFAULT 40,
    kill_switch     INTEGER NOT NULL DEFAULT 0,
    stream_id       TEXT,
    last_error      TEXT,
    version         INTEGER NOT NULL DEFAULT 1,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    started_at      TEXT,
    ended_at        TEXT,
    FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_computer_sessions_owner ON computer_sessions(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_computer_sessions_task ON computer_sessions(task_id, created_at DESC);

-- 2. One row per planned action. `approval_fingerprint` binds an approval to the
-- exact driver+action+target+args+scope; `consumed_at` makes it single-use.
CREATE TABLE IF NOT EXISTS computer_actions (
    action_id            TEXT PRIMARY KEY,
    session_id           TEXT NOT NULL,
    owner_id             TEXT NOT NULL,
    seq                  INTEGER NOT NULL,
    action_type          TEXT NOT NULL,
    risk                 TEXT NOT NULL DEFAULT 'read' CHECK (risk IN ('read', 'write', 'high')),
    target               TEXT,
    args_json            TEXT NOT NULL DEFAULT '{}',
    expect_json          TEXT NOT NULL DEFAULT '{}',
    status               TEXT NOT NULL DEFAULT 'planned'
                         CHECK (status IN ('planned', 'awaiting_approval', 'approved',
                                           'running', 'completed', 'failed', 'denied', 'skipped')),
    approval_request_id  TEXT,
    approval_fingerprint TEXT,
    consumed_at          TEXT,
    error_code           TEXT,
    duration_ms          INTEGER,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL,
    started_at           TEXT,
    completed_at         TEXT,
    UNIQUE (session_id, seq),
    FOREIGN KEY (session_id) REFERENCES computer_sessions(session_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_computer_actions_session ON computer_actions(session_id, seq ASC);
CREATE INDEX IF NOT EXISTS idx_computer_actions_owner ON computer_actions(owner_id, status);

-- 3. Progress markers so a crash can resume at the next unexecuted action.
-- `resumable = 0` means the driver lost irreversible state; the session fails
-- instead of replaying a side-effecting action.
CREATE TABLE IF NOT EXISTS computer_checkpoints (
    checkpoint_id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id    TEXT NOT NULL,
    owner_id      TEXT NOT NULL,
    next_index    INTEGER NOT NULL,
    completed_seq INTEGER,
    resumable     INTEGER NOT NULL DEFAULT 1,
    state_json    TEXT NOT NULL DEFAULT '{}',
    created_at    TEXT NOT NULL,
    FOREIGN KEY (session_id) REFERENCES computer_sessions(session_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_computer_checkpoints_session ON computer_checkpoints(session_id, checkpoint_id DESC);

-- 4. Artifact metadata. Only a controlled relative path + digest is stored.
CREATE TABLE IF NOT EXISTS computer_artifacts (
    artifact_id  TEXT PRIMARY KEY,
    owner_id     TEXT NOT NULL,
    session_id   TEXT,
    action_id    TEXT,
    kind         TEXT NOT NULL CHECK (kind IN ('screenshot', 'download', 'upload')),
    rel_path     TEXT NOT NULL,
    sha256       TEXT NOT NULL,
    bytes        INTEGER NOT NULL,
    content_type TEXT,
    source       TEXT,
    created_at   TEXT NOT NULL,
    UNIQUE (session_id, rel_path),
    FOREIGN KEY (session_id) REFERENCES computer_sessions(session_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_computer_artifacts_owner ON computer_artifacts(owner_id, created_at DESC);

-- 5. Per-owner kill switch. A process-wide environment switch also exists and is
-- enforced by the service; this row is the operator-controlled one.
CREATE TABLE IF NOT EXISTS computer_kill_switches (
    owner_id    TEXT PRIMARY KEY,
    engaged     INTEGER NOT NULL DEFAULT 0,
    reason      TEXT,
    engaged_by  TEXT,
    engaged_at  TEXT,
    updated_at  TEXT NOT NULL
);
