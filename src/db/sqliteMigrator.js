/**
 * Today AI SQLite Migrator
 *
 * Responsibilities:
 * - Ensure schema_migrations table exists
 * - Track applied migrations with version, name, and applied_at timestamp
 * - Sequentially execute pending migration files in transactional boundaries
 * - Prevent re-applying migrations
 * - Roll back on error and surface descriptive diagnostic messages
 */

const fs = require('fs');
const path = require('path');
const { getSqliteDb } = require('./sqliteDb');

const MIGRATIONS_DIR = path.join(__dirname, 'migrations');

function ensureMigrationTable(db) {
    db.exec(`
        CREATE TABLE IF NOT EXISTS schema_migrations (
            version INTEGER PRIMARY KEY,
            name TEXT NOT NULL,
            applied_at TEXT NOT NULL DEFAULT (strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))
        );
    `);
}

function getAppliedMigrations(db) {
    ensureMigrationTable(db);
    const rows = db.prepare('SELECT version, name, applied_at FROM schema_migrations ORDER BY version ASC').all();
    return new Set(rows.map(r => r.version));
}

function getMigrationFiles(dir = MIGRATIONS_DIR) {
    if (!fs.existsSync(dir)) return [];
    const files = fs.readdirSync(dir)
        .filter(f => f.endsWith('.sql'))
        .sort((a, b) => a.localeCompare(b));

    return files.map(file => {
        const match = file.match(/^(\d+)_(.+)\.sql$/);
        if (!match) {
            throw new Error(`Invalid migration filename format: ${file}. Expected format: 001_name.sql`);
        }
        return {
            version: parseInt(match[1], 10),
            name: match[2],
            filename: file,
            fullPath: path.join(dir, file)
        };
    });
}

function runMigrations(db = null, dir = MIGRATIONS_DIR) {
    const targetDb = db || getSqliteDb();
    ensureMigrationTable(targetDb);

    const appliedSet = getAppliedMigrations(targetDb);
    const migrationFiles = getMigrationFiles(dir);

    const results = [];

    for (const migration of migrationFiles) {
        if (appliedSet.has(migration.version)) {
            continue; // Already applied
        }

        const sqlContent = fs.readFileSync(migration.fullPath, 'utf8');

        // Execute migration inside an immediate transaction
        const applyMigration = targetDb.transaction(() => {
            targetDb.exec(sqlContent);
            targetDb.prepare('INSERT INTO schema_migrations (version, name) VALUES (?, ?)').run(
                migration.version,
                migration.name
            );
        });

        try {
            applyMigration();
            results.push({
                version: migration.version,
                name: migration.name,
                status: 'applied'
            });
        } catch (error) {
            const err = new Error(`Migration ${migration.filename} failed: ${error.message}`);
            err.migration = migration;
            err.originalError = error;
            throw err;
        }
    }

    return results;
}

module.exports = {
    runMigrations,
    getAppliedMigrations,
    ensureMigrationTable,
    getMigrationFiles
};
