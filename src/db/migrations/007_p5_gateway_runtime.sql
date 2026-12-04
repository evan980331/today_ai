-- P5.2 runtime state (additive only).
-- Discord/LINE session continuity, operator audit and safe artifact metadata.
-- No platform token or message body is stored here.

CREATE TABLE IF NOT EXISTS gateway_sessions (
    session_key  TEXT PRIMARY KEY,
    platform     TEXT NOT NULL CHECK (platform IN ('discord', 'line')),
    guild_id     TEXT NOT NULL DEFAULT '',
    channel_id   TEXT NOT NULL,
    user_id      TEXT NOT NULL,
    owner_id     TEXT NOT NULL,
    project_id   TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    session_id   TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    UNIQUE (platform, guild_id, channel_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_gateway_sessions_owner ON gateway_sessions(owner_id, updated_at);

CREATE TABLE IF NOT EXISTS gateway_audit_log (
    audit_id    TEXT PRIMARY KEY,
    platform    TEXT NOT NULL DEFAULT 'discord',
    actor_id    TEXT NOT NULL,
    action      TEXT NOT NULL,
    target_id   TEXT,
    outcome     TEXT NOT NULL CHECK (outcome IN ('ok', 'denied', 'failed')),
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at  TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gateway_audit_actor ON gateway_audit_log(actor_id, created_at);
CREATE INDEX IF NOT EXISTS idx_gateway_audit_target ON gateway_audit_log(target_id, created_at);

CREATE TABLE IF NOT EXISTS gateway_artifacts (
    artifact_id  TEXT PRIMARY KEY,
    task_id      TEXT NOT NULL,
    owner_id     TEXT NOT NULL,
    project_id   TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    rel_path     TEXT NOT NULL,
    size_bytes   INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
    mime_type    TEXT NOT NULL DEFAULT 'application/octet-stream',
    purpose      TEXT,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    UNIQUE (task_id, rel_path),
    FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_gateway_artifacts_task ON gateway_artifacts(task_id);
CREATE INDEX IF NOT EXISTS idx_gateway_artifacts_owner ON gateway_artifacts(owner_id, created_at);
