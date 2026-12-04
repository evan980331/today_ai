-- P4 Worker Registry + dispatch audit (additive only).
-- Workers are provider-neutral: a worker declares capabilities, allowed tools and
-- a model policy ladder; it never names a concrete model in code.

CREATE TABLE IF NOT EXISTS workers (
    worker_id            TEXT PRIMARY KEY,
    owner_id             TEXT NOT NULL,
    name                 TEXT NOT NULL,
    description          TEXT,
    status               TEXT NOT NULL DEFAULT 'enabled' CHECK (status IN ('enabled', 'disabled')),
    runtime              TEXT NOT NULL DEFAULT 'fake_runtime',
    capabilities_json    TEXT NOT NULL DEFAULT '[]',
    task_types_json      TEXT NOT NULL DEFAULT '[]',
    tool_permissions_json TEXT NOT NULL DEFAULT '[]',
    model_policy_json    TEXT NOT NULL DEFAULT '{}',
    prompt_template      TEXT,
    current_version      INTEGER NOT NULL DEFAULT 1,
    created_at           TEXT NOT NULL,
    updated_at           TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_workers_owner_name ON workers(owner_id, name);
CREATE INDEX IF NOT EXISTS idx_workers_owner_status ON workers(owner_id, status);

-- Immutable version snapshots: an in-flight dispatch keeps the version it
-- started with, so editing a Worker cannot change a running attempt.
CREATE TABLE IF NOT EXISTS worker_versions (
    worker_id    TEXT NOT NULL,
    version      INTEGER NOT NULL,
    snapshot_json TEXT NOT NULL,
    created_at   TEXT NOT NULL,
    PRIMARY KEY (worker_id, version),
    FOREIGN KEY (worker_id) REFERENCES workers(worker_id) ON DELETE CASCADE
);

-- One row per Orchestrator dispatch (not per retry attempt): which worker
-- version and model were chosen, why, and whether a resource lease was held.
CREATE TABLE IF NOT EXISTS worker_dispatches (
    dispatch_id     TEXT PRIMARY KEY,
    task_id         TEXT NOT NULL,
    owner_id        TEXT NOT NULL,
    worker_id       TEXT NOT NULL,
    worker_version  INTEGER NOT NULL,
    model_profile   TEXT,
    provider        TEXT,
    model           TEXT,
    lease_id        TEXT,
    status          TEXT NOT NULL DEFAULT 'pending'
                    CHECK (status IN ('pending', 'queued', 'running', 'completed', 'failed', 'abandoned')),
    reason_json     TEXT NOT NULL DEFAULT '{}',
    created_at      TEXT NOT NULL,
    updated_at      TEXT NOT NULL,
    FOREIGN KEY (task_id) REFERENCES tasks(task_id) ON DELETE CASCADE,
    FOREIGN KEY (worker_id) REFERENCES workers(worker_id) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_worker_dispatches_task ON worker_dispatches(task_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_worker_dispatches_worker ON worker_dispatches(worker_id, status);
