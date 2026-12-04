/**
 * P7.3/P7.4 Backup + Recovery management.
 *
 * Wraps the proven P1.5 `SqliteBackupService` (VACUUM INTO + integrity/FK
 * checks + pre-restore safety snapshot) with:
 * - a durable `backup_records` audit row per attempt (ready / failed / pruned),
 * - version listing and retention,
 * - explicit confirmation for restore,
 * - post-restore row-count and schema verification.
 *
 * Restore is never exercised against the production database by tests; the
 * service receives an explicit dbPath/backupDir and requires a confirm token.
 */
const fs = require('fs');
const path = require('path');
const { withUnitOfWork } = require('../../db/sqliteUnitOfWork');
const { getSqliteDb, openDatabase, getDefaultDbPath } = require('../../db/sqliteDb');
const { runMigrations } = require('../../db/sqliteMigrator');
const { SqliteBackupService, BACKUP_PREFIX } = require('../sqliteBackupService');
const { notFoundError, validationError, conflictError } = require('../domainErrors');

const RESTORE_CONFIRMATION = 'RESTORE';
const BACKUP_NAME_RE = /^todayai-backup-[A-Za-z0-9._-]+\.db$/;

class BackupManager {
    constructor({ db = null, dbPath = null, backupDir = null, retention = 5, logger = console } = {}) {
        this.db = db;
        this.dbPath = dbPath;
        this.backupDir = backupDir;
        this.retention = retention;
        this.logger = logger;
        // An injected connection is owned by the caller (tests/API); only a
        // connection opened after restore is closed by this manager.
        this._ownsDb = false;
    }

    _uow(fn) {
        return withUnitOfWork(fn, { db: this.db || getSqliteDb() });
    }

    _service() {
        return new SqliteBackupService({
            dbPath: this.dbPath,
            backupDir: this.backupDir,
            retention: this.retention
        });
    }

    _recordFor(name) {
        return this._uow((repos) => repos.backupRecords.getByName(name));
    }

    /** Create one backup and record it. A failure is recorded, then thrown. */
    create({ trigger = 'manual', label = null } = {}) {
        const service = this._service();
        try {
            const backup = service.createBackup({ label });
            const record = this._uow((repos) => {
                repos.backupRecords.start({
                    name: backup.name, path: backup.path, trigger,
                    createdAt: backup.createdAt || new Date().toISOString()
                });
                return repos.backupRecords.markReady(backup.name, {
                    sizeBytes: backup.sizeBytes,
                    integrity: backup.integrity,
                    migrationVersion: backup.migrationVersion,
                    tableCounts: backup.tableCounts,
                    verifiedAt: new Date().toISOString()
                });
            });
            this._markMissingPruned();
            return { ...backup, record };
        } catch (error) {
            const name = `todayai-backup-failed-${Date.now()}.db`;
            try {
                this._uow((repos) => {
                    repos.backupRecords.start({ name, path: '', trigger });
                    repos.backupRecords.markFailed(name, error.message || 'backup failed');
                });
            } catch { /* recording must not hide the original failure */ }
            throw error;
        }
    }

    /** Automatic backup with one retry; never throws into the scheduler. */
    async createAutomatic({ retries = 1 } = {}) {
        let lastError = null;
        for (let attempt = 0; attempt <= retries; attempt++) {
            try {
                return { ok: true, backup: this.create({ trigger: 'automatic' }) };
            } catch (error) {
                lastError = error;
                if (attempt < retries) await new Promise((resolve) => setTimeout(resolve, 250));
            }
        }
        this.logger.error(`[P7 Backup] automatic backup failed: ${lastError ? lastError.message : 'unknown'}`);
        return { ok: false, error: lastError ? lastError.message : 'backup failed' };
    }

    /** Mark records whose file no longer exists (retention pruned it). */
    _markMissingPruned() {
        const names = new Set(this._service().listBackups().map((file) => file.name));
        this._uow((repos) => {
            for (const record of repos.backupRecords.list(100)) {
                if (record.status === 'ready' && !names.has(record.name)) {
                    repos.backupRecords.markPruned(record.name);
                }
            }
        });
    }

    /** Merge files with their audit rows (old pre-P7 backups have no record). */
    list(limit = 20) {
        this._markMissingPruned();
        const files = this._service().listBackups();
        const records = this._uow((repos) => repos.backupRecords.list(100));
        const byName = new Map(records.map((r) => [r.name, r]));
        return files.slice(-Math.min(Math.max(Number(limit) || 20, 1), 100)).reverse().map((file) => ({
            ...file,
            record: byName.get(file.name) || null,
            integrity: byName.get(file.name) ? byName.get(file.name).integrity : null,
            migrationVersion: byName.get(file.name) ? byName.get(file.name).migrationVersion : null
        }));
    }

    summary() {
        this._markMissingPruned();
        const records = this._uow((repos) => repos.backupRecords.list(100));
        const files = this._service().listBackups();
        const ready = records.filter((r) => r.status === 'ready');
        const failed = records.filter((r) => r.status === 'failed');
        const latestReady = ready[0] || null;
        return {
            count: files.length,
            retention: this._service().retention,
            latest: latestReady ? {
                name: latestReady.name, createdAt: latestReady.createdAt,
                sizeBytes: latestReady.sizeBytes, integrity: latestReady.integrity,
                migrationVersion: latestReady.migrationVersion
            } : null,
            lastFailure: failed[0] ? {
                name: failed[0].name, error: failed[0].errorSummary, createdAt: failed[0].createdAt
            } : null,
            directory: this._service().resolveBackupDir()
        };
    }

    _resolveBackup(name) {
        if (typeof name !== 'string' || !BACKUP_NAME_RE.test(name) || name !== path.basename(name)) {
            throw validationError('invalid backup name');
        }
        const dir = path.resolve(this._service().resolveBackupDir());
        const full = path.resolve(dir, name);
        if (path.dirname(full) !== dir) throw validationError('backup path escapes the backup directory');
        if (!fs.existsSync(full)) throw notFoundError('backup not found');
        return full;
    }

    verify(name) {
        const full = this._resolveBackup(name);
        const verification = this._service().verifyDatabaseFile(full, { requireCoreTables: false });
        const record = this._uow((repos) => {
            const existing = repos.backupRecords.getByName(name);
            if (!existing) {
                repos.backupRecords.start({ name, path: full, trigger: 'manual', createdAt: fs.statSync(full).mtime.toISOString() });
            }
            return repos.backupRecords.markReady(name, {
                sizeBytes: fs.statSync(full).size,
                integrity: verification.integrity,
                migrationVersion: verification.migrationVersion,
                tableCounts: verification.tableCounts,
                verifiedAt: new Date().toISOString()
            });
        });
        return { ...verification, name, record };
    }

    /**
     * Restore requires the exact confirmation token. A pre-restore snapshot is
     * always taken; after restore, schema version, FK and row counts are checked.
     */
    restore(name, { confirm } = {}) {
        if (confirm !== RESTORE_CONFIRMATION) {
            throw validationError(`restore requires confirmation "${RESTORE_CONFIRMATION}"`);
        }
        if (!this.dbPath) {
            throw validationError('restore requires an explicit dbPath');
        }
        const full = this._resolveBackup(name);
        const service = this._service();
        const source = service.verifyDatabaseFile(full, { requireCoreTables: false });
        if (source.foreignKeyViolations > 0) {
            throw conflictError('backup has foreign key violations; refusing to restore');
        }

        // A live connection to the file being replaced would keep a stale
        // handle (and a stale -wal). Close the manager's connection first, then
        // reopen the restored file for the audit write.
        if (this.db) {
            try { this.db.close(); } catch { /* already closed */ }
            this.db = null;
        }

        const result = service.restoreBackup(full, { createSafetyBackup: true });

        // Reopen exactly the restored database (not a different default path).
        this.db = openDatabase(this.dbPath);
        this._ownsDb = true;
        runMigrations(this.db);

        const record = this._uow((repos) => {
            // The backup snapshot predates its own audit row, so after restoring
            // it the record may be absent. Recreate it, then mark restored.
            const existing = repos.backupRecords.getByName(name);
            if (!existing) {
                repos.backupRecords.start({
                    name, path: full, trigger: 'manual',
                    createdAt: new Date().toISOString()
                });
            }
            return repos.backupRecords.markRestored(name);
        });
        return {
            restored: true,
            backupUsed: name,
            preRestoreBackup: result.preRestoreBackup,
            verification: result.verification,
            rowCountsMatch: result.rowCountsMatch,
            record
        };
    }

    /** Close the manager-owned connection (tests / shutdown). */
    close() {
        if (this.db && this._ownsDb) {
            try { this.db.close(); } catch { /* already closed */ }
        }
        this.db = null;
        this._ownsDb = false;
    }

    /** Retention cleanup that also marks pruned audit rows. */
    prune() {
        const removed = this._service().pruneBackups();
        if (removed.length) {
            this._uow((repos) => {
                for (const name of removed) repos.backupRecords.markPruned(name);
            });
        }
        return removed;
    }
}

function defaultBackupManager() {
    const { getDefaultDbPath } = require('../../db/sqliteDb');
    return new BackupManager({ dbPath: getDefaultDbPath() });
}

module.exports = { BackupManager, defaultBackupManager, RESTORE_CONFIRMATION, BACKUP_PREFIX };

