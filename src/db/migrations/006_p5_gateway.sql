-- P5 gateway layer (additive only). Platform identities never become Task
-- owners directly: a binding maps (guild, channel, user) to an existing owner
-- and workspace, and the GatewayCore enforces that mapping on every call.
CREATE TABLE IF NOT EXISTS gateway_bindings (
    binding_id   TEXT PRIMARY KEY,
    platform     TEXT NOT NULL CHECK (platform IN ('discord', 'line')),
    guild_id     TEXT NOT NULL DEFAULT '',
    channel_id   TEXT NOT NULL,
    user_id      TEXT NOT NULL DEFAULT '*',
    owner_id     TEXT NOT NULL,
    project_id   TEXT NOT NULL,
    workspace_id TEXT NOT NULL,
    role         TEXT NOT NULL DEFAULT 'viewer' CHECK (role IN ('owner', 'viewer')),
    enabled      INTEGER NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL,
    UNIQUE (platform, guild_id, channel_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_gateway_bindings_lookup
    ON gateway_bindings(platform, guild_id, channel_id, user_id, enabled);

-- Maps the Discord message that opened a Task to the message used for status
-- edits, so a restart can resume editing instead of spamming a new message.
CREATE TABLE IF NOT EXISTS gateway_messages (
    gateway_message_id TEXT PRIMARY KEY,
    platform           TEXT NOT NULL CHECK (platform IN ('discord', 'line')),
    guild_id           TEXT NOT NULL DEFAULT '',
    channel_id         TEXT NOT NULL,
    message_id         TEXT NOT NULL,
    status_message_id  TEXT,
    task_id            TEXT NOT NULL,
    owner_id           TEXT NOT NULL,
    last_status_at     TEXT,
    created_at         TEXT NOT NULL,
    updated_at         TEXT NOT NULL,
    UNIQUE (platform, channel_id, message_id),
    FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_gateway_messages_task ON gateway_messages(task_id);

-- Idempotency ledger. The event key is derived from the platform interaction
-- or message id, so a redelivered event can never create a second Task.
CREATE TABLE IF NOT EXISTS gateway_interactions (
    event_key     TEXT PRIMARY KEY,
    platform      TEXT NOT NULL CHECK (platform IN ('discord', 'line')),
    guild_id      TEXT NOT NULL DEFAULT '',
    channel_id    TEXT NOT NULL,
    user_id       TEXT NOT NULL,
    command       TEXT,
    task_id       TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
    status        TEXT NOT NULL CHECK (status IN ('received', 'completed', 'failed', 'duplicate')),
    response_json TEXT NOT NULL DEFAULT '{}',
    created_at    TEXT NOT NULL,
    updated_at    TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gateway_interactions_task ON gateway_interactions(task_id);
