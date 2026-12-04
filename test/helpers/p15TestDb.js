// Isolated SQLite database for P1.5 tests.
//
// Every test gets its own temp file (never `data/todayai_local.db`), migrated to
// the current schema, and removed afterwards together with its -wal/-shm files.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { openDatabase, closeSqliteDb } = require('../../src/db/sqliteDb');
const { runMigrations } = require('../../src/db/sqliteMigrator');

function makeTempDb(label = 'p15') {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `todayai-${label}-`));
    const dbPath = path.join(dir, 'local.db');
    const db = openDatabase(dbPath);
    runMigrations(db);
    return {
        db,
        dbPath,
        dir,
        cleanup() {
            try { db.close(); } catch { /* already closed */ }
            closeSqliteDb();
            try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* windows lock */ }
        }
    };
}

module.exports = { makeTempDb };
