-- P5.4.2 message/session trace (additive only).
--
-- A Gateway Session is a conversation identity, not an Engine Session. The
-- interaction ledger keeps a durable snapshot of that identity so a Task can
-- always be traced back even if the current Gateway Session is later changed.
-- Gateway messages are inbound source messages; outbound chunks/status edits
-- need their own rows because one source message can produce many deliveries.

ALTER TABLE gateway_interactions ADD COLUMN gateway_session_key TEXT;
CREATE INDEX IF NOT EXISTS idx_gateway_interactions_session
    ON gateway_interactions(gateway_session_key, created_at);

-- Backfill only rows whose platform identity has exactly one matching Gateway
-- Session. The subquery is safe because gateway_sessions has a UNIQUE identity.
UPDATE gateway_interactions
SET gateway_session_key = (
    SELECT gs.session_key
    FROM gateway_sessions gs
    WHERE gs.platform = gateway_interactions.platform
      AND gs.guild_id = gateway_interactions.guild_id
      AND gs.channel_id = gateway_interactions.channel_id
      AND gs.user_id = gateway_interactions.user_id
)
WHERE gateway_session_key IS NULL;

ALTER TABLE gateway_messages ADD COLUMN gateway_session_key TEXT;
ALTER TABLE gateway_messages ADD COLUMN event_key TEXT;
CREATE INDEX IF NOT EXISTS idx_gateway_messages_session
    ON gateway_messages(gateway_session_key, created_at);
CREATE INDEX IF NOT EXISTS idx_gateway_messages_event
    ON gateway_messages(event_key);

-- Older Task mappings predate the interaction/session snapshot. Link them by
-- Task, which is the stable identity, never by a guessed Discord user.
UPDATE gateway_messages
SET event_key = (
    SELECT gi.event_key FROM gateway_interactions gi
    WHERE gi.task_id = gateway_messages.task_id
    ORDER BY gi.created_at ASC LIMIT 1
)
WHERE gateway_messages.event_key IS NULL;

UPDATE gateway_messages
SET gateway_session_key = (
    SELECT gi.gateway_session_key FROM gateway_interactions gi
    WHERE gi.task_id = gateway_messages.task_id
    ORDER BY gi.created_at ASC LIMIT 1
)
WHERE gateway_messages.gateway_session_key IS NULL;

-- Outbound delivery ledger. A single inbound message can produce up to five
-- chat chunks plus status edits; storing them separately preserves retry and
-- failure state without duplicating the message body.
CREATE TABLE IF NOT EXISTS gateway_message_deliveries (
    delivery_id       TEXT PRIMARY KEY,
    delivery_key      TEXT NOT NULL UNIQUE,
    gateway_session_key TEXT,
    event_key         TEXT,
    task_id           TEXT REFERENCES tasks(task_id) ON DELETE SET NULL,
    platform          TEXT NOT NULL CHECK (platform IN ('discord', 'line')),
    guild_id          TEXT NOT NULL DEFAULT '',
    channel_id        TEXT NOT NULL,
    direction         TEXT NOT NULL DEFAULT 'outgoing'
                      CHECK (direction IN ('incoming', 'outgoing')),
    message_kind      TEXT NOT NULL
                      CHECK (message_kind IN ('reply', 'status', 'interaction')),
    discord_message_id TEXT,
    chunk_index       INTEGER NOT NULL DEFAULT 0 CHECK (chunk_index >= 0),
    send_status       TEXT NOT NULL DEFAULT 'pending'
                      CHECK (send_status IN ('pending', 'sent', 'failed', 'skipped')),
    attempts          INTEGER NOT NULL DEFAULT 1 CHECK (attempts >= 0),
    attempted_at      TEXT,
    sent_at           TEXT,
    failure_reason    TEXT,
    created_at        TEXT NOT NULL,
    updated_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_gateway_deliveries_session
    ON gateway_message_deliveries(gateway_session_key, created_at);
CREATE INDEX IF NOT EXISTS idx_gateway_deliveries_event
    ON gateway_message_deliveries(event_key, chunk_index);
CREATE INDEX IF NOT EXISTS idx_gateway_deliveries_task
    ON gateway_message_deliveries(task_id, created_at);
CREATE INDEX IF NOT EXISTS idx_gateway_deliveries_status
    ON gateway_message_deliveries(send_status, updated_at);