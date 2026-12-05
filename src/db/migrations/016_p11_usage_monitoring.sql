-- P11 Cloud App Usage Monitoring (ADDITIVE ONLY)
--
-- Nothing here drops, truncates or rewrites a P0-P10 table or row.
-- SQLite stays the local write authority. Usage rows are observations, never
-- credentials: provider tokens/cookies/passwords must never be written here.
--
-- Retention: snapshots, daily aggregates and collector runs are pruned after
-- seven days by the collector. Provider configuration, model catalogues and the
-- schema itself are not subject to the seven-day window.

-- 1. Per-owner provider configuration. `config_json` must never contain a
-- secret; only a source path and non-sensitive settings are allowed.
CREATE TABLE IF NOT EXISTS usage_providers (
    owner_id    TEXT NOT NULL,
    provider_id TEXT NOT NULL,
    enabled     INTEGER NOT NULL DEFAULT 1,
    config_json TEXT NOT NULL DEFAULT '{}',
    created_at  TEXT NOT NULL,
    updated_at  TEXT NOT NULL,
    PRIMARY KEY (owner_id, provider_id)
);

-- 2. One observation of one model/quota. `cycle_key` identifies the reset
-- period, so a new period never overwrites the previous one.
-- `last_observed_at` moves when an unchanged reading is re-confirmed; the row's
-- `observed_at` stays the original first sighting of that reading.
CREATE TABLE IF NOT EXISTS usage_snapshots (
    snapshot_id       TEXT PRIMARY KEY,
    owner_id          TEXT NOT NULL,
    provider_id       TEXT NOT NULL,
    account_label     TEXT,
    model_id          TEXT NOT NULL DEFAULT 'account',
    quota_type        TEXT NOT NULL
                      CHECK (quota_type IN ('five_hour', 'daily', 'weekly', 'monthly', 'session', 'unknown')),
    usage_value       REAL,
    usage_unit        TEXT NOT NULL DEFAULT 'unknown',
    usage_percent     REAL,
    remaining_value   REAL,
    remaining_unit    TEXT,
    reset_at          TEXT,
    reset_type        TEXT NOT NULL DEFAULT 'unknown',
    observed_at       TEXT NOT NULL,
    last_observed_at  TEXT NOT NULL,
    source_type       TEXT NOT NULL,
    confidence        TEXT NOT NULL DEFAULT 'unknown'
                      CHECK (confidence IN ('high', 'medium', 'low', 'unknown')),
    status            TEXT NOT NULL DEFAULT 'ok'
                      CHECK (status IN ('ok', 'stale', 'unavailable', 'unsupported', 'error')),
    cycle_key         TEXT NOT NULL,
    detail_json       TEXT NOT NULL DEFAULT '{}',
    created_at        TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_snapshots_owner
    ON usage_snapshots(owner_id, provider_id, observed_at DESC);
CREATE INDEX IF NOT EXISTS idx_usage_snapshots_lookup
    ON usage_snapshots(owner_id, provider_id, model_id, quota_type, observed_at DESC);

-- 3. A detected quota reset. An event is created when a provider reports a new
-- cycle for the same provider+model+quota; the old cycle is never rewritten.
CREATE TABLE IF NOT EXISTS usage_reset_events (
    reset_id          TEXT PRIMARY KEY,
    owner_id          TEXT NOT NULL,
    provider_id       TEXT NOT NULL,
    model_id          TEXT NOT NULL,
    quota_type        TEXT NOT NULL,
    previous_cycle_key TEXT,
    new_cycle_key     TEXT NOT NULL,
    reset_at          TEXT,
    detected_at       TEXT NOT NULL,
    source_type       TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_usage_reset_owner
    ON usage_reset_events(owner_id, detected_at DESC);

-- 4. Daily rollup. Numeric aggregates are kept per unit so two different units
-- or quota windows are never summed into one number.
CREATE TABLE IF NOT EXISTS usage_daily_aggregates (
    owner_id         TEXT NOT NULL,
    provider_id      TEXT NOT NULL,
    model_id         TEXT NOT NULL,
    quota_type       TEXT NOT NULL,
    day              TEXT NOT NULL,
    max_usage_value  REAL,
    last_usage_value REAL,
    usage_unit       TEXT NOT NULL DEFAULT 'unknown',
    samples          INTEGER NOT NULL DEFAULT 0,
    updated_at       TEXT NOT NULL,
    PRIMARY KEY (owner_id, provider_id, model_id, quota_type, day)
);

-- 5. Collector health per provider. Survives the seven-day data window.
CREATE TABLE IF NOT EXISTS usage_collector_health (
    owner_id             TEXT NOT NULL,
    provider_id          TEXT NOT NULL,
    status               TEXT NOT NULL DEFAULT 'never_run'
                         CHECK (status IN ('never_run', 'ok', 'unavailable', 'unsupported', 'error')),
    last_run_at          TEXT,
    last_success_at      TEXT,
    consecutive_failures INTEGER NOT NULL DEFAULT 0,
    last_error_code      TEXT,
    last_error_message   TEXT,
    updated_at           TEXT NOT NULL,
    PRIMARY KEY (owner_id, provider_id)
);

-- 6. Bounded run log so the dashboard can show failed collections. Pruned with
-- the same seven-day retention as snapshots.
CREATE TABLE IF NOT EXISTS usage_collector_runs (
    run_id            TEXT PRIMARY KEY,
    owner_id          TEXT NOT NULL,
    provider_id       TEXT NOT NULL,
    trigger           TEXT NOT NULL DEFAULT 'schedule',
    status            TEXT NOT NULL
                      CHECK (status IN ('ok', 'unavailable', 'unsupported', 'error')),
    started_at        TEXT NOT NULL,
    finished_at       TEXT NOT NULL,
    snapshots_written INTEGER NOT NULL DEFAULT 0,
    error_code        TEXT,
    error_message     TEXT
);
CREATE INDEX IF NOT EXISTS idx_usage_collector_runs_owner
    ON usage_collector_runs(owner_id, started_at DESC);
