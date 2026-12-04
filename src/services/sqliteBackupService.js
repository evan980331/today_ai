/**
 * Today AI SQLite Backup / Restore (P1.5)
 *
 * Backup uses `VACUUM INTO`, which writes a consistent snapshot of a live WAL
 * database (no need to copy -wal/-shm by hand and no torn reads).
 *
 * Restore is deliberately conservative:
 *   1. verify the source file with `PRAGMA integrity_check`
 *   2. verify required tables and that the backup's schema_migrations version is
 *      not NEWER than the code's migrations
 *   3. snapshot the CURRENT database first (never lose data on a failed restore)
 *   4. close the live connection, replace the file, reopen
 *   5. `PRAGMA foreign_key_check` + core-table read must succeed
 *   6. on any failure, put the pre-restore snapshot back
 *
 * Backups never live in the repo, in a git-tracked path, or inside a workspace:
 * default directory is `<db dir>/backups` for the local DB and tests always pass
 * an explicit temp path.
 */

const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { getDefaultDbPath, closeSqliteDb } = require('../db/sqliteDb');
const { getMigrationFiles } = require('../db/sqliteMigrator');
const { persistenceError, validationError, notFoundError, conflictError } = require('./domainErrors');

const CORE_TABLES = [
    'projects', 'workspaces', 'tasks', 'task_runs', 'task_dependencies', 'task_events',
    'sessions', 'task_run_sessions', 'checkpoints', 'agent_checkpoints',
    'sync_outbox', 'sync_metadata',
    // P2 execution engine (migration 003, additive)
    'session_snapshots', 'handoffs', 'task_queue', 'resource_leases',
    // P3 project memory (migration 004, additive). The FTS5 virtual table and its
    // shadow tables are rebuilt from memory_entries, so they are not "core" here.
    'memory_entries', 'memory_conflicts',
    // P4 worker registry (migration 005, additive)
    'workers', 'worker_versions', 'worker_dispatches',
    // P5 gateway layer (migrations 006 + 007 + 008, additive)
    'gateway_bindings', 'gateway_messages', 'gateway_interactions',
    'gateway_sessions', 'gateway_audit_log', 'gateway_artifacts',
    'gateway_message_deliveries',
    // P6 knowledge base (migration 011, additive). The FTS5 table is rebuilt
    // from knowledge_chunks, so it is not a required core table.
    'knowledge_sources', 'knowledge_documents', 'knowledge_chunks',
    'knowledge_index_state', 'knowledge_chunk_embeddings', 'knowledge_retrievals',
    // P7 sync / backup audit (migration 012, additive).
    'sync_runs', 'sync_conflicts', 'backup_records'
];

const BACKUP_PREFIX = 'todayai-backup-';
const BACKUP_EXT = '.db';

function stamp(date = new Date()) {
    return date.toISOString().replace(/[:.]/g, '-');
}

class SqliteBackupService {
    constructor({ dbPath = null, backupDir = null, retention = 5 } = {}) {
        this.dbPath = dbPath || null;
        this.backupDir = backupDir || null;
        this.retention = Number.isInteger(retention) && retention > 0 ? retention : 5;
    }

    static default() {
        return new SqliteBackupService();
    }

    resolveDbPath() {
        return this.dbPath || getDefaultDbPath();
    }

    resolveBackupDir() {
        if (this.backupDir) return this.backupDir;
        return path.join(path.dirname(path.resolve(this.resolveDbPath())), 'backups');
    }

    /**
     * Integrity check of an arbitrary SQLite file (never leaves it open).
     *
     * `requireCoreTables` defaults to true (a restore candidate must be a full
     * database). It is false for the pre-migration snapshot taken before an
     * additive migration, where the new tables legitimately do not exist yet.
     */
    verifyDatabaseFile(filePath, { requireCoreTables = true } = {}) {
        if (!fs.existsSync(filePath)) throw notFoundError(`database file not found: ${path.basename(filePath)}`);
        const db = new Database(filePath, { readonly: true, fileMustExist: true });
        try {
            const rows = db.pragma('integrity_check');
            const verdict = rows && rows[0] ? rows[0].integrity_check : 'unknown';
            if (verdict !== 'ok') {
                throw persistenceError(`integrity_check failed: ${verdict}`);
            }
            const tables = db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map(r => r.name);
            const missing = CORE_TABLES.filter(t => !tables.includes(t));
            if (missing.length > 0 && requireCoreTables) {
                throw persistenceError(`backup is missing core tables: ${missing.join(', ')}`);
            }
            const applied = tables.includes('schema_migrations')
                ? db.prepare('SELECT MAX(version) AS v FROM schema_migrations').get().v
                : null;
            const codeMax = getMigrationFiles().reduce((max, m) => Math.max(max, m.version), 0);
            if (applied !== null && applied > codeMax) {
                throw persistenceError(`backup schema version ${applied} is newer than code version ${codeMax}`);
            }
            const tableCounts = {};
            for (const table of CORE_TABLES) {
                if (!tables.includes(table)) continue;
                tableCounts[table] = db.prepare(`SELECT COUNT(*) AS c FROM "${table}"`).get().c;
            }
            return {
                ok: true,
                integrity: verdict,
                migrationVersion: applied,
                tables: CORE_TABLES.filter(t => tables.includes(t)),
                missingTables: missing,
                tableCounts,
                foreignKeyViolations: db.pragma('foreign_key_check').length
            };
        } finally {
            db.close();
        }
    }

    /** Create a consistent snapshot; returns its metadata. */
    createBackup({ label = null } = {}) {
        const source = this.resolveDbPath();
        if (!fs.existsSync(source)) throw notFoundError('local database does not exist yet');

        const dir = this.resolveBackupDir();
        fs.mkdirSync(dir, { recursive: true });

        const name = `${BACKUP_PREFIX}${label ? `${label}-` : ''}${stamp()}${BACKUP_EXT}`;
        const finalPath = path.join(dir, name);
        if (fs.existsSync(finalPath)) throw conflictError('backup already exists for this timestamp');

        const tmpPath = `${finalPath}.tmp`;
        const db = new Database(source, { readonly: false, fileMustExist: true });
        try {
            db.pragma('busy_timeout = 10000');
            db.prepare('VACUUM INTO ?').run(tmpPath);
        } catch (err) {
            if (fs.existsSync(tmpPath)) fs.rmSync(tmpPath, { force: true });
            throw persistenceError('backup failed', err);
        } finally {
            db.close();
        }

        fs.renameSync(tmpPath, finalPath);
        // A snapshot taken just before an additive migration is a valid backup
        // even though the new tables do not exist in it yet.
        const verified = this.verifyDatabaseFile(finalPath, { requireCoreTables: false });
        const pruned = this.pruneBackups();

        return {
            path: finalPath,
            name,
            sizeBytes: fs.statSync(finalPath).size,
            createdAt: new Date().toISOString(),
            ...verified,
            pruned
        };
    }

    listBackups() {
        const dir = this.resolveBackupDir();
        if (!fs.existsSync(dir)) return [];
        return fs.readdirSync(dir)
            .filter(f => f.startsWith(BACKUP_PREFIX) && f.endsWith(BACKUP_EXT))
            .sort()
            .map(f => {
                const full = path.join(dir, f);
                const st = fs.statSync(full);
                return { name: f, path: full, sizeBytes: st.size, createdAt: st.mtime.toISOString() };
            });
    }

    /**
     * Retention cleanup. Only files this service created (prefix + extension)
     * are ever removed, and never the newest `retention` snapshots.
     */
    pruneBackups() {
        const all = this.listBackups();
        const excess = all.length - this.retention;
        if (excess <= 0) return [];
        const removed = [];
        for (const item of all.slice(0, excess)) {
            if (!path.basename(item.path).startsWith(BACKUP_PREFIX)) continue;
            fs.rmSync(item.path, { force: true });
            removed.push(item.name);
        }
        return removed;
    }

    /**
     * Restore a backup over the configured database path.
     * Returns { restored, preRestoreBackup, verification }.
     */
    restoreBackup(backupPath, { createSafetyBackup = true } = {}) {
        if (!backupPath || typeof backupPath !== 'string') throw validationError('backupPath is required');
        const target = this.resolveDbPath();
        const resolvedBackup = path.resolve(backupPath);
        if (path.resolve(target) === resolvedBackup) throw validationError('refusing to restore a database over itself');

        const sourceCheck = this.verifyDatabaseFile(resolvedBackup, { requireCoreTables: false });

        let safety = null;
        if (createSafetyBackup && fs.existsSync(target)) {
            safety = new SqliteBackupService({
                dbPath: target,
                backupDir: this.resolveBackupDir(),
                retention: this.retention
            }).createBackup({ label: 'pre-restore' });
        }

        closeSqliteDb();
        const tmpTarget = `${target}.restore-tmp`;

        try {
            fs.copyFileSync(resolvedBackup, tmpTarget);
            for (const suffix of ['-wal', '-shm']) {
                const side = `${target}${suffix}`;
                if (fs.existsSync(side)) fs.rmSync(side, { force: true });
            }
            fs.renameSync(tmpTarget, target);

            const after = this.verifyDatabaseFile(target, { requireCoreTables: false });
            if (after.foreignKeyViolations > 0) {
                throw persistenceError(`restored database has ${after.foreignKeyViolations} foreign key violations`);
            }
            if (sourceCheck.migrationVersion !== after.migrationVersion) {
                throw persistenceError(
                    `restored schema version ${after.migrationVersion} does not match backup version ${sourceCheck.migrationVersion}`
                );
            }
            const countsMatch = Object.keys(sourceCheck.tableCounts).every(
                (table) => sourceCheck.tableCounts[table] === after.tableCounts[table]
            );
            if (!countsMatch) {
                throw persistenceError('restored row counts do not match the backup');
            }

            return {
                restored: true,
                preRestoreBackup: safety ? safety.path : null,
                backupUsed: resolvedBackup,
                sourceVerification: sourceCheck,
                verification: after,
                rowCountsMatch: countsMatch
            };
        } catch (err) {
            // Put the pre-restore snapshot back so a failed restore can never
            // leave the operator without their data.
            if (fs.existsSync(tmpTarget)) fs.rmSync(tmpTarget, { force: true });
            if (safety && fs.existsSync(safety.path)) {
                for (const suffix of ['-wal', '-shm']) {
                    const side = `${target}${suffix}`;
                    if (fs.existsSync(side)) fs.rmSync(side, { force: true });
                }
                fs.copyFileSync(safety.path, target);
            }
            throw err;
        }
    }
}

module.exports = { SqliteBackupService, CORE_TABLES, BACKUP_PREFIX };
