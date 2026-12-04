-- P8 MCP & Integration Platform (additive only).
-- SQLite remains the only authority. No secret value is stored in plaintext:
-- mcp_credentials.encrypted_value is AES-256-GCM ciphertext and the key lives
-- outside the database. Config snapshots contain credential *references* only.

CREATE TABLE IF NOT EXISTS mcp_servers (
    server_id       TEXT PRIMARY KEY,
    owner_id        TEXT NOT NULL,
    name            TEXT NOT NULL,
    slug            TEXT NOT NULL,
    description     TEXT,
    transport       TEXT NOT NULL CHECK (transport IN ('stdio', 'streamable_http')),
    scope_type      TEXT NOT NULL CHECK (scope_type IN ('owner', 'project', 'workspace')),
    scope_key       TEXT NOT NULL,
    project_id      TEXT REFERENCES projects(project_id) ON DELETE CASCADE,
    workspace_id    TEXT REFERENCES workspaces(workspace_id) ON DELETE CASCADE,
    source_kind     TEXT NOT NULL DEFAULT 'manifest'
                    CHECK (source_kind IN ('manifest', 'mcp_json', 'manual', 'readme')),
    source_path     TEXT,
    source_url      TEXT,
    manifest_hash   TEXT NOT NULL,
    config_json     TEXT NOT NULL,
    version         INTEGER NOT NULL DEFAULT 1,
    status          TEXT NOT NULL DEFAULT 'installed'
                    CHECK (status IN ('installed', 'starting', 'running', 'stopped',
                                      'updating', 'disabled', 'error', 'uninstalling')),
    risk_level      TEXT NOT NULL DEFAULT 'write'
                    CHECK (risk_level IN ('read', 'write', 'high')),
    tool_count      INTEGER NOT NULL DEFAULT 0,
    last_health     TEXT CHECK (last_health IS NULL OR last_health IN ('healthy', 'degraded', 'unhealthy')),
    last_health_at  TEXT,
    last_error      TEXT,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (owner_id, scope_key, slug)
);
CREATE INDEX IF NOT EXISTS idx_mcp_servers_owner_status
    ON mcp_servers(owner_id, status, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_servers_scope
    ON mcp_servers(owner_id, scope_type, scope_key, name);
CREATE INDEX IF NOT EXISTS idx_mcp_servers_workspace
    ON mcp_servers(workspace_id, status);

CREATE TABLE IF NOT EXISTS mcp_server_versions (
    server_id      TEXT NOT NULL REFERENCES mcp_servers(server_id) ON DELETE CASCADE,
    version        INTEGER NOT NULL,
    config_json    TEXT NOT NULL,
    manifest_hash  TEXT NOT NULL,
    status         TEXT NOT NULL DEFAULT 'active'
                   CHECK (status IN ('candidate', 'active', 'superseded', 'rolled_back', 'failed')),
    created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    activated_at   TEXT,
    PRIMARY KEY (server_id, version)
);
CREATE INDEX IF NOT EXISTS idx_mcp_versions_status ON mcp_server_versions(server_id, status, version DESC);

CREATE TABLE IF NOT EXISTS mcp_credentials (
    credential_id   TEXT PRIMARY KEY,
    server_id       TEXT NOT NULL REFERENCES mcp_servers(server_id) ON DELETE CASCADE,
    owner_id        TEXT NOT NULL,
    key             TEXT NOT NULL,
    kind            TEXT NOT NULL CHECK (kind IN ('api_key', 'bearer', 'oauth2')),
    encrypted_value TEXT NOT NULL,
    fingerprint     TEXT NOT NULL,
    scopes_json     TEXT NOT NULL DEFAULT '[]',
    expires_at      TEXT,
    created_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at      TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (server_id, key)
);
CREATE INDEX IF NOT EXISTS idx_mcp_credentials_server ON mcp_credentials(server_id, key);

CREATE TABLE IF NOT EXISTS mcp_tools (
    tool_id             TEXT PRIMARY KEY,
    server_id           TEXT NOT NULL REFERENCES mcp_servers(server_id) ON DELETE CASCADE,
    owner_id            TEXT NOT NULL,
    name                TEXT NOT NULL,
    exposed_name        TEXT NOT NULL,
    description         TEXT,
    input_schema_json   TEXT NOT NULL DEFAULT '{}',
    output_schema_json  TEXT NOT NULL DEFAULT '{}',
    capabilities_json   TEXT NOT NULL DEFAULT '[]',
    risk_level          TEXT NOT NULL DEFAULT 'write'
                        CHECK (risk_level IN ('read', 'write', 'high')),
    read_only           INTEGER NOT NULL DEFAULT 0,
    destructive         INTEGER NOT NULL DEFAULT 0,
    enabled             INTEGER NOT NULL DEFAULT 1,
    schema_hash         TEXT NOT NULL,
    discovered_at       TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at          TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (server_id, name)
);
CREATE INDEX IF NOT EXISTS idx_mcp_tools_server ON mcp_tools(server_id, enabled);
CREATE INDEX IF NOT EXISTS idx_mcp_tools_exposed ON mcp_tools(exposed_name);

CREATE TABLE IF NOT EXISTS mcp_permissions (
    permission_id  TEXT PRIMARY KEY,
    owner_id       TEXT NOT NULL,
    worker_id      TEXT NOT NULL REFERENCES workers(worker_id) ON DELETE CASCADE,
    server_id      TEXT NOT NULL REFERENCES mcp_servers(server_id) ON DELETE CASCADE,
    tool_name      TEXT NOT NULL,
    allowed        INTEGER NOT NULL DEFAULT 1,
    max_risk       TEXT NOT NULL DEFAULT 'write'
                   CHECK (max_risk IN ('read', 'write', 'high')),
    created_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    updated_at     TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    UNIQUE (worker_id, server_id, tool_name)
);
CREATE INDEX IF NOT EXISTS idx_mcp_permissions_worker ON mcp_permissions(worker_id, server_id);

CREATE TABLE IF NOT EXISTS mcp_tool_audit (
    audit_id    INTEGER PRIMARY KEY AUTOINCREMENT,
    owner_id    TEXT NOT NULL,
    server_id   TEXT NOT NULL,
    tool_name   TEXT NOT NULL,
    worker_id   TEXT,
    task_id     TEXT,
    decision    TEXT NOT NULL CHECK (decision IN ('allowed', 'denied')),
    reason_code TEXT,
    risk_level  TEXT,
    approval    TEXT,
    status      TEXT,
    duration_ms INTEGER,
    error_code  TEXT,
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_mcp_audit_owner ON mcp_tool_audit(owner_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mcp_audit_server ON mcp_tool_audit(server_id, created_at DESC);

CREATE TABLE IF NOT EXISTS mcp_health_checks (
    health_id   INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id   TEXT NOT NULL REFERENCES mcp_servers(server_id) ON DELETE CASCADE,
    owner_id    TEXT NOT NULL,
    status      TEXT NOT NULL CHECK (status IN ('healthy', 'degraded', 'unhealthy')),
    latency_ms  INTEGER,
    error_code  TEXT,
    checked_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_mcp_health_server ON mcp_health_checks(server_id, checked_at DESC);

CREATE TABLE IF NOT EXISTS mcp_install_plans (
    plan_id       TEXT PRIMARY KEY,
    owner_id      TEXT NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('install', 'update')),
    server_id     TEXT,
    source_kind   TEXT NOT NULL,
    source_path   TEXT,
    source_hash   TEXT NOT NULL,
    manifest_hash TEXT NOT NULL,
    manifest_json TEXT NOT NULL,
    warnings_json TEXT NOT NULL DEFAULT '[]',
    status        TEXT NOT NULL DEFAULT 'pending'
                  CHECK (status IN ('pending', 'approved', 'consumed', 'expired')),
    expires_at    TEXT NOT NULL,
    created_at    TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now')),
    consumed_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_mcp_plans_owner ON mcp_install_plans(owner_id, status, created_at DESC);

CREATE TABLE IF NOT EXISTS mcp_lifecycle_events (
    event_id    INTEGER PRIMARY KEY AUTOINCREMENT,
    server_id   TEXT NOT NULL,
    owner_id    TEXT NOT NULL,
    action      TEXT NOT NULL,
    status      TEXT NOT NULL,
    detail_json TEXT NOT NULL DEFAULT '{}',
    created_at  TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
);
CREATE INDEX IF NOT EXISTS idx_mcp_lifecycle_server ON mcp_lifecycle_events(server_id, created_at DESC);
