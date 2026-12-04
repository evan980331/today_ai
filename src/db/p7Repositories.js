/**
 * P7 Neon Sync / Backup repositories.
 *
 * All access goes through the same SQLite connection as the rest of the unit
 * of work, so a sync result (status + cursor + run audit) can commit atomically
 * with the outbox transition.
 */
const crypto = require('crypto');
const { safeJson } = require('./sqliteRepositories');

function nowIso() {
    return new Date().toISOString();
}

function newId(prefix) {
    return `${prefix}_${crypto.randomBytes(12).toString('hex')}`;
}

class SyncRunRepository {
    constructor(db) { this.db = db; }

    create({ runId = newId('sync_run'), provider, status = 'running', startedAt = nowIso() } = {}) {
        this.db.prepare(`
            INSERT INTO sync_runs (run_id, provider, status, started_at)
            VALUES (?, ?, ?, ?)
        `).run(runId, provider, status, startedAt);
        return this.getById(runId);
    }

    getById(runId) {
        const row = this.db.prepare('SELECT * FROM sync_runs WHERE run_id = ?').get(runId);
        return row ? this._map(row) : null;
    }

    finish(runId, { status, claimed = 0, synced = 0, failed = 0, duplicates = 0, conflicts = 0, errorSummary = null, finishedAt = nowIso() } = {}) {
        this.db.prepare(`
            UPDATE sync_runs
            SET status = ?, claimed = ?, synced = ?, failed = ?, duplicates = ?, conflicts = ?,
                error_summary = ?, finished_at = ?
            WHERE run_id = ?
        `).run(status, claimed, synced, failed, duplicates, conflicts,
            errorSummary === null ? null : String(errorSummary).slice(0, 500), finishedAt, runId);
        return this.getById(runId);
    }

    list(limit = 20) {
        const safe = Math.min(Math.max(Number(limit) || 20, 1), 100);
        return this.db.prepare('SELECT * FROM sync_runs ORDER BY started_at DESC, rowid DESC LIMIT ?')
            .all(safe).map((r) => this._map(r));
    }

    _map(row) {
        return {
            runId: row.run_id,
            provider: row.provider,
            status: row.status,
            claimed: row.claimed,
            synced: row.synced,
            failed: row.failed,
            duplicates: row.duplicates,
            conflicts: row.conflicts,
            startedAt: row.started_at,
            finishedAt: row.finished_at,
            errorSummary: row.error_summary
        };
    }
}

class SyncConflictRepository {
    constructor(db) { this.db = db; }

    create({ conflictId = newId('sync_conflict'), outboxId, entityType, entityId, reason, localVersion = 0, remoteVersion = null, localPayload = {}, remoteSummary = null } = {}) {
        this.db.prepare(`
            INSERT INTO sync_conflicts
                (conflict_id, outbox_id, entity_type, entity_id, reason, status,
                 local_version, remote_version, local_payload_json, remote_summary)
            VALUES (?, ?, ?, ?, ?, 'open', ?, ?, ?, ?)
            ON CONFLICT (outbox_id) WHERE status = 'open' DO NOTHING
        `).run(conflictId, outboxId, entityType, entityId, reason, localVersion,
            remoteVersion, JSON.stringify(localPayload === undefined ? null : localPayload),
            remoteSummary === null ? null : String(remoteSummary).slice(0, 500));
        const row = this.db.prepare("SELECT * FROM sync_conflicts WHERE outbox_id = ? AND status = 'open'").get(outboxId);
        return row ? this._map(row) : null;
    }

    getById(conflictId) {
        const row = this.db.prepare('SELECT * FROM sync_conflicts WHERE conflict_id = ?').get(conflictId);
        return row ? this._map(row) : null;
    }

    listOpen(limit = 50) {
        const safe = Math.min(Math.max(Number(limit) || 50, 1), 200);
        return this.db.prepare("SELECT * FROM sync_conflicts WHERE status = 'open' ORDER BY created_at ASC LIMIT ?")
            .all(safe).map((r) => this._map(r));
    }

    countOpen() {
        return this.db.prepare("SELECT COUNT(*) AS c FROM sync_conflicts WHERE status = 'open'").get().c;
    }

    resolve(conflictId, { resolution, resolvedAt = nowIso() } = {}) {
        if (!['local_wins', 'deferred'].includes(resolution)) throw new Error(`invalid conflict resolution: ${resolution}`);
        const res = this.db.prepare(`
            UPDATE sync_conflicts
            SET status = 'resolved', resolution = ?, resolved_at = ?
            WHERE conflict_id = ? AND status = 'open'
        `).run(resolution, resolvedAt, conflictId);
        if (res.changes === 0) return null;
        return this.getById(conflictId);
    }

    _map(row) {
        return {
            conflictId: row.conflict_id,
            outboxId: row.outbox_id,
            entityType: row.entity_type,
            entityId: row.entity_id,
            reason: row.reason,
            status: row.status,
            resolution: row.resolution,
            localVersion: row.local_version,
            remoteVersion: row.remote_version,
            localPayload: safeJson(row.local_payload_json, {}),
            remoteSummary: row.remote_summary,
            createdAt: row.created_at,
            resolvedAt: row.resolved_at
        };
    }
}

class BackupRecordRepository {
    constructor(db) { this.db = db; }

    start({ backupId = newId('backup_run'), name, path, trigger = 'manual', createdAt = nowIso() } = {}) {
        this.db.prepare(`
            INSERT INTO backup_records (backup_id, name, path, trigger, status, created_at)
            VALUES (?, ?, ?, ?, 'creating', ?)
            ON CONFLICT (name) DO UPDATE SET status = 'creating', error_summary = NULL, created_at = excluded.created_at
        `).run(backupId, name, path, trigger, createdAt);
        return this.getByName(name);
    }

    markReady(name, { sizeBytes, integrity, migrationVersion, tableCounts = {}, verifiedAt = nowIso() } = {}) {
        this.db.prepare(`
            UPDATE backup_records
            SET status = 'ready', size_bytes = ?, integrity = ?, migration_version = ?,
                table_counts_json = ?, error_summary = NULL, verified_at = ?
            WHERE name = ?
        `).run(sizeBytes, integrity, migrationVersion, JSON.stringify(tableCounts), verifiedAt, name);
        return this.getByName(name);
    }

    markFailed(name, error) {
        this.db.prepare(`
            UPDATE backup_records SET status = 'failed', error_summary = ? WHERE name = ?
        `).run(String(error || 'backup failed').slice(0, 500), name);
        return this.getByName(name);
    }

    markPruned(name) {
        this.db.prepare("UPDATE backup_records SET status = 'pruned' WHERE name = ?").run(name);
    }

    markRestored(name, { restoredAt = nowIso() } = {}) {
        this.db.prepare("UPDATE backup_records SET status = 'restored', restored_at = ? WHERE name = ?")
            .run(restoredAt, name);
        return this.getByName(name);
    }

    getByName(name) {
        const row = this.db.prepare('SELECT * FROM backup_records WHERE name = ?').get(name);
        return row ? this._map(row) : null;
    }

    list(limit = 20) {
        const safe = Math.min(Math.max(Number(limit) || 20, 1), 100);
        return this.db.prepare('SELECT * FROM backup_records ORDER BY created_at DESC LIMIT ?')
            .all(safe).map((r) => this._map(r));
    }

    latest() {
        const row = this.db.prepare('SELECT * FROM backup_records ORDER BY created_at DESC LIMIT 1').get();
        return row ? this._map(row) : null;
    }

    _map(row) {
        return {
            backupId: row.backup_id,
            name: row.name,
            path: row.path,
            trigger: row.trigger,
            status: row.status,
            integrity: row.integrity,
            migrationVersion: row.migration_version,
            sizeBytes: row.size_bytes,
            tableCounts: safeJson(row.table_counts_json, {}),
            errorSummary: row.error_summary,
            createdAt: row.created_at,
            verifiedAt: row.verified_at,
            restoredAt: row.restored_at
        };
    }
}

function p7RepositoriesFor(db) {
    return {
        syncRuns: new SyncRunRepository(db),
        syncConflicts: new SyncConflictRepository(db),
        backupRecords: new BackupRecordRepository(db)
    };
}

module.exports = {
    SyncRunRepository,
    SyncConflictRepository,
    BackupRecordRepository,
    p7RepositoriesFor,
    newId
};
