-- P9 Ecosystem (ADDITIVE ONLY)
--
-- Nothing here drops, truncates or rewrites a P0-P8 table or row.
-- SQLite remains the only authority; Comet stays the only orchestrator.
-- Audio bytes and plaintext credentials are never stored here.

-- 1. Worker driver binding: a Worker declaration stays in `workers`; this row
-- says how that Worker is executed (native runtime or external ACP agent).
CREATE TABLE IF NOT EXISTS worker_driver_bindings (
    worker_id       TEXT PRIMARY KEY,
    owner_id        TEXT NOT NULL,
    kind            TEXT NOT NULL DEFAULT 'native'
                    CHECK (kind IN ('native', 'acp')),
    driver          TEXT NOT NULL,
    command         TEXT,
    args_json       TEXT NOT NULL DEFAULT '[]',
    env_keys_json   TEXT NOT NULL DEFAULT '[]',
    config_json     TEXT NOT NULL DEFAULT '{}',
    status          TEXT NOT NULL DEFAULT 'unverified'
                    CHECK (status IN ('unverified', 'ready', 'error')),
    last_error      TEXT,
    last_checked_at TEXT,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    FOREIGN KEY (worker_id) REFERENCES workers(worker_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_worker_driver_owner ON worker_driver_bindings(owner_id, kind);

CREATE TABLE IF NOT EXISTS worker_driver_health (
    health_id        INTEGER PRIMARY KEY AUTOINCREMENT,
    worker_id        TEXT NOT NULL,
    status           TEXT NOT NULL CHECK (status IN ('ready', 'error')),
    latency_ms       INTEGER,
    protocol_version INTEGER,
    agent_json       TEXT NOT NULL DEFAULT '{}',
    error_code       TEXT,
    checked_at       TEXT NOT NULL,
    FOREIGN KEY (worker_id) REFERENCES worker_driver_bindings(worker_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_worker_driver_health ON worker_driver_health(worker_id, checked_at DESC);

-- 2. Canonical event stream. `event_streams` owns the monotonically increasing
-- sequence so reconnects are gap-free; `canonical_events` is append-only.
CREATE TABLE IF NOT EXISTS event_streams (
    stream_id    TEXT PRIMARY KEY,
    owner_id     TEXT NOT NULL,
    task_id      TEXT NOT NULL,
    run_id       TEXT,
    worker_id    TEXT,
    dispatch_id  TEXT,
    status       TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'closed')),
    last_seq     INTEGER NOT NULL DEFAULT 0,
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_event_streams_owner ON event_streams(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_event_streams_task ON event_streams(task_id, created_at DESC);

CREATE TABLE IF NOT EXISTS canonical_events (
    event_id     TEXT PRIMARY KEY,
    stream_id    TEXT NOT NULL,
    seq          INTEGER NOT NULL,
    type         TEXT NOT NULL,
    task_id      TEXT NOT NULL,
    run_id       TEXT,
    worker_id    TEXT,
    dispatch_id  TEXT,
    payload_json TEXT NOT NULL DEFAULT '{}',
    created_at   TEXT NOT NULL,
    UNIQUE (stream_id, seq),
    FOREIGN KEY (stream_id) REFERENCES event_streams(stream_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_canonical_events_stream ON canonical_events(stream_id, seq ASC);

-- 3. Brokered permission REQUESTS (not grants). Grants remain in
-- workers.tool_permissions_json and P8 mcp_permissions; this table only records
-- a pending decision so an operator can answer it exactly once.
CREATE TABLE IF NOT EXISTS permission_requests (
    request_id   TEXT PRIMARY KEY,
    owner_id     TEXT NOT NULL,
    task_id      TEXT,
    run_id       TEXT,
    worker_id    TEXT NOT NULL,
    server_id    TEXT,
    tool_name    TEXT NOT NULL,
    risk_level   TEXT NOT NULL CHECK (risk_level IN ('read', 'write', 'high')),
    status       TEXT NOT NULL DEFAULT 'pending'
                 CHECK (status IN ('pending', 'approved', 'denied', 'expired', 'cancelled')),
    reason_code  TEXT,
    context_json TEXT NOT NULL DEFAULT '{}',
    requested_at TEXT NOT NULL,
    expires_at   TEXT NOT NULL,
    decided_at   TEXT,
    decided_by   TEXT
);
CREATE INDEX IF NOT EXISTS idx_permission_requests_owner ON permission_requests(owner_id, status, requested_at DESC);
CREATE INDEX IF NOT EXISTS idx_permission_requests_worker ON permission_requests(worker_id, status);

-- 4. Voice provider configuration and encrypted credentials. Only the ciphertext
-- envelope and a fingerprint are stored; audio is never persisted.
CREATE TABLE IF NOT EXISTS voice_provider_configs (
    owner_id        TEXT PRIMARY KEY,
    provider        TEXT NOT NULL DEFAULT 'fake',
    model           TEXT NOT NULL DEFAULT 'typeless-1.0-pro',
    language        TEXT,
    mode            TEXT NOT NULL DEFAULT 'dictate' CHECK (mode IN ('dictate', 'task')),
    store_transcript INTEGER NOT NULL DEFAULT 0,
    enabled         INTEGER NOT NULL DEFAULT 1,
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS voice_credentials (
    owner_id        TEXT NOT NULL,
    provider        TEXT NOT NULL,
    encrypted_value TEXT NOT NULL,
    fingerprint     TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    PRIMARY KEY (owner_id, provider)
);

CREATE TABLE IF NOT EXISTS voice_sessions (
    voice_session_id TEXT PRIMARY KEY,
    owner_id         TEXT NOT NULL,
    provider         TEXT NOT NULL,
    model            TEXT,
    status           TEXT NOT NULL DEFAULT 'running'
                     CHECK (status IN ('running', 'completed', 'failed')),
    language         TEXT,
    duration_seconds REAL,
    transcript       TEXT,
    error_code       TEXT,
    source           TEXT,
    created_at       TEXT NOT NULL,
    completed_at     TEXT
);
CREATE INDEX IF NOT EXISTS idx_voice_sessions_owner ON voice_sessions(owner_id, created_at DESC);

-- 5. ACP session mapping. The external agent owns its remote session; Comet
-- records the mapping but never lets it write Task state.
CREATE TABLE IF NOT EXISTS acp_sessions (
    acp_session_id   TEXT PRIMARY KEY,
    owner_id         TEXT NOT NULL,
    worker_id        TEXT NOT NULL,
    task_id          TEXT,
    run_id           TEXT,
    remote_session_id TEXT,
    protocol_version INTEGER,
    agent_name       TEXT,
    agent_version    TEXT,
    status           TEXT NOT NULL DEFAULT 'starting'
                     CHECK (status IN ('starting', 'active', 'completed', 'failed', 'cancelled')),
    created_at       TEXT NOT NULL,
    ended_at         TEXT,
    FOREIGN KEY (worker_id) REFERENCES workers(worker_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_acp_sessions_task ON acp_sessions(task_id, created_at DESC);

-- 6. Repository bootstrap plans and the exact files they created, so rollback
-- can remove only unchanged files this feature wrote.
CREATE TABLE IF NOT EXISTS repo_bootstraps (
    bootstrap_id     TEXT PRIMARY KEY,
    owner_id         TEXT NOT NULL,
    workspace_id     TEXT NOT NULL,
    template_id      TEXT NOT NULL,
    template_version TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'planned'
                     CHECK (status IN ('planned', 'applied', 'rolled_back', 'failed')),
    plan_json        TEXT NOT NULL DEFAULT '{}',
    plan_hash        TEXT NOT NULL,
    created_at       TEXT NOT NULL,
    applied_at       TEXT,
    rolled_back_at   TEXT,
    expires_at       TEXT NOT NULL,
    FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_repo_bootstraps_owner ON repo_bootstraps(owner_id, created_at DESC);

CREATE TABLE IF NOT EXISTS repo_bootstrap_files (
    file_id      INTEGER PRIMARY KEY AUTOINCREMENT,
    bootstrap_id TEXT NOT NULL,
    path         TEXT NOT NULL,
    sha256       TEXT NOT NULL,
    -- Exact rendered content of a planned file; required to apply/rollback
    -- reliably. Bounded by the service (<= 512 KiB); never contains secrets.
    content      TEXT NOT NULL,
    action       TEXT NOT NULL CHECK (action IN ('create', 'overwrite')),
    created_at   TEXT NOT NULL,
    UNIQUE (bootstrap_id, path),
    FOREIGN KEY (bootstrap_id) REFERENCES repo_bootstraps(bootstrap_id) ON DELETE CASCADE
);

-- 7. Layered project configuration versions. Secrets are rejected before write.
CREATE TABLE IF NOT EXISTS project_configs (
    config_id    TEXT PRIMARY KEY,
    owner_id     TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    version      INTEGER NOT NULL,
    config_json  TEXT NOT NULL,
    is_active    INTEGER NOT NULL DEFAULT 1,
    created_at   TEXT NOT NULL,
    UNIQUE (workspace_id, version),
    FOREIGN KEY (workspace_id) REFERENCES workspaces(workspace_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_project_configs_active ON project_configs(workspace_id, is_active, version DESC);

-- 8. Extension package verification records. A signature is verified against a
-- configured Ed25519 public key; absent keys mean "unsigned", never "trusted".
CREATE TABLE IF NOT EXISTS extension_packages (
    package_id   TEXT PRIMARY KEY,
    publisher    TEXT NOT NULL,
    name         TEXT NOT NULL,
    version      TEXT NOT NULL,
    digest       TEXT NOT NULL,
    signature    TEXT,
    status       TEXT NOT NULL DEFAULT 'unsigned'
                 CHECK (status IN ('verified', 'unsigned', 'untrusted', 'invalid')),
    core_api     TEXT,
    created_at   TEXT NOT NULL,
    verified_at  TEXT
);
CREATE INDEX IF NOT EXISTS idx_extension_packages_name ON extension_packages(publisher, name, version);
