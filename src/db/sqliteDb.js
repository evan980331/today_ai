/**
 * Today AI SQLite Database Manager
 *
 * Responsibilities:
 * - Initialize SQLite connection using better-sqlite3
 * - Configure WAL mode (PRAGMA journal_mode = WAL)
 * - Enforce Foreign Keys (PRAGMA foreign_keys = ON)
 * - Set busy_timeout and synchronous settings
 * - Provide transactional execution helper
 * - Support graceful closing and test-isolated in-memory or custom-path DBs
 */

const fs = require('fs');
const os = require('os');
const path = require('path');
const Database = require('better-sqlite3');

let defaultDbInstance = null;
let customDbPath = null;

/**
 * True inside a `node --test` child process. Used only to keep automated tests
 * off the real local database: tests get a per-process temp file instead of
 * `data/todayai_local.db`. Production/development behaviour is unchanged.
 */
function isTestContext() {
    return Boolean(process.env.NODE_TEST_CONTEXT) || process.env.NODE_ENV === 'test';
}

function getDefaultDbPath() {
    if (customDbPath) return customDbPath;
    if (process.env.SQLITE_DB_PATH) return process.env.SQLITE_DB_PATH;
    if (isTestContext()) {
        return path.join(os.tmpdir(), `todayai-test-${process.pid}.db`);
    }
    return path.join(process.cwd(), 'data', 'todayai_local.db');
}

function setCustomDbPathForTests(dbPath) {
    if (defaultDbInstance && defaultDbInstance.open) {
        defaultDbInstance.close();
        defaultDbInstance = null;
    }
    customDbPath = dbPath;
}

function openDatabase(targetPath = null, options = {}) {
    const finalPath = targetPath || getDefaultDbPath();

    if (finalPath !== ':memory:') {
        const dir = path.dirname(path.resolve(finalPath));
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
    }

    const db = new Database(finalPath, {
        timeout: options.busyTimeout || 5000,
        verbose: options.verbose || null
    });

    // Configure PRAGMAs for concurrency, safety, and integrity
    db.pragma('journal_mode = WAL');
    db.pragma('foreign_keys = ON');
    db.pragma('synchronous = NORMAL');
    db.pragma('busy_timeout = 5000');

    return db;
}

function getSqliteDb() {
    if (!defaultDbInstance || !defaultDbInstance.open) {
        defaultDbInstance = openDatabase();
    }
    return defaultDbInstance;
}

/**
 * Reset the TEST-scoped database. No-op outside tests, so production data can
 * never be deleted through this path. Used by services' test reset helpers so
 * SQLite-backed stores get the same per-test isolation the memory stores had.
 */
function resetTestDatabase() {
    if (!isTestContext()) return false;
    closeSqliteDb();
    const target = getDefaultDbPath();
    if (target === ':memory:') return true;
    for (const suffix of ['', '-wal', '-shm']) {
        try { fs.rmSync(`${target}${suffix}`, { force: true }); } catch { /* still held by a peer handle */ }
    }
    return true;
}

function closeSqliteDb() {
    if (defaultDbInstance && defaultDbInstance.open) {
        defaultDbInstance.close();
    }
    defaultDbInstance = null;
}

/**
 * Execute a function inside an immediate SQLite transaction.
 * Rolls back automatically on error.
 */
function withTransaction(fn, db = null) {
    const target = db || getSqliteDb();
    const runTx = target.transaction((...args) => fn(...args));
    return runTx();
}

module.exports = {
    openDatabase,
    getSqliteDb,
    closeSqliteDb,
    withTransaction,
    getDefaultDbPath,
    setCustomDbPathForTests,
    resetTestDatabase
};
