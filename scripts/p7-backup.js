#!/usr/bin/env node
/**
 * P7 backup operator CLI.
 *
 * Usage:
 *   node scripts/p7-backup.js list
 *   node scripts/p7-backup.js create [label]
 *   node scripts/p7-backup.js verify <backup-name>
 *   node scripts/p7-backup.js restore <backup-name> --confirm RESTORE
 *
 * Restore must be run with Core stopped: it replaces the live SQLite file. It
 * always creates a pre-restore safety snapshot and verifies schema/FK/counts.
 * No credential is read or printed.
 */
const path = require('path');
const { BackupManager, RESTORE_CONFIRMATION } = require('../src/services/p7/backupManager');
const { getDefaultDbPath } = require('../src/db/sqliteDb');

function main(argv) {
    const [command, ...rest] = argv;
    const manager = new BackupManager({ dbPath: getDefaultDbPath() });

    try {
        if (command === 'list') {
            const backups = manager.list(50);
            console.log(JSON.stringify(backups.map((b) => ({
                name: b.name,
                sizeBytes: b.sizeBytes,
                createdAt: b.createdAt,
                integrity: b.integrity,
                migrationVersion: b.migrationVersion,
                status: b.record ? b.record.status : 'unrecorded'
            })), null, 2));
            return 0;
        }

        if (command === 'create') {
            const backup = manager.create({ trigger: 'manual', label: rest[0] || null });
            console.log(JSON.stringify({
                name: backup.name,
                path: backup.path,
                sizeBytes: backup.sizeBytes,
                integrity: backup.integrity,
                migrationVersion: backup.migrationVersion,
                tables: backup.tables.length
            }, null, 2));
            return 0;
        }

        if (command === 'verify') {
            if (!rest[0]) throw new Error('backup name is required');
            const verification = manager.verify(rest[0]);
            console.log(JSON.stringify({
                name: verification.name,
                integrity: verification.integrity,
                migrationVersion: verification.migrationVersion,
                foreignKeyViolations: verification.foreignKeyViolations,
                tables: verification.tables.length
            }, null, 2));
            return 0;
        }

        if (command === 'restore') {
            const name = rest[0];
            if (!name) throw new Error('backup name is required');
            const index = rest.indexOf('--confirm');
            const confirm = index >= 0 ? rest[index + 1] : null;
            const result = manager.restore(name, { confirm });
            console.log(JSON.stringify({
                restored: result.restored,
                backupUsed: result.backupUsed,
                preRestoreBackup: result.preRestoreBackup,
                integrity: result.verification.integrity,
                migrationVersion: result.verification.migrationVersion,
                foreignKeyViolations: result.verification.foreignKeyViolations,
                rowCountsMatch: result.rowCountsMatch
            }, null, 2));
            return 0;
        }

        console.error(`Unknown command. Expected list|create|verify|restore; restore requires --confirm ${RESTORE_CONFIRMATION}.`);
        return 2;
    } finally {
        manager.close();
    }
}

if (require.main === module) {
    try {
        process.exitCode = main(process.argv.slice(2));
    } catch (error) {
        console.error(`[P7 backup] ${error.message}`);
        process.exitCode = 1;
    }
}

module.exports = { main };
