// P1.5-C/D: SQLite backup, verification, restore and retention.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const Database = require('better-sqlite3');
const { makeTempDb } = require('./helpers/p15TestDb');
const { SqliteBackupService, CORE_TABLES } = require('../src/services/sqliteBackupService');
const { repositoriesFor } = require('../src/db/sqliteUnitOfWork');
const { isDomainError, CODES } = require('../src/services/domainErrors');

const OWNER = 'owner_p15_backup';

function seed(ctx) {
    const repos = repositoriesFor(ctx.db);
    const project = repos.projects.ensure({ projectId: 'proj_backup00000001', name: 'Backup project' });
    const ws = repos.workspaces.ensure({
        workspaceId: 'ws_backup000000001',
        projectId: project.projectId,
        name: 'backup ws',
        rootPath: ctx.dir,
        ownerId: OWNER,
        sessionId: 'sess-backup'
    });
    const task = repos.tasks.createRich({
        taskId: `task_${'a1'.repeat(12)}`,
        projectId: project.projectId,
        workspaceId: ws.workspaceId,
        ownerId: OWNER,
        title: 'Backup me',
        goal: 'survive restore'
    });
    const session = repos.sessions.ensure({ projectId: project.projectId, workspaceId: ws.workspaceId });
    const run = repos.runs.create({ taskId: task.taskId, workspaceId: ws.workspaceId, workerId: 'backup_worker' });
    repos.sessions.attachRun(session.sessionId, run.runId);
    const cp = repos.agentCheckpoints.create({
        checkpointId: 'checkpoint_backup01',
        ownerId: OWNER,
        taskId: task.taskId,
        runId: run.runId,
        sessionId: session.sessionId,
        workspaceId: ws.workspaceId,
        status: 'running',
        state: { step: 7 }
    });
    const bumped = repos.agentCheckpoints.updateCas(cp.checkpointId, { state: { step: 8 } }, 1);
    return { repos, project, ws, task, session, run, checkpoint: bumped.record };
}

test.describe('P1.5 SQLite backup & restore', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('backup'); });
    test.afterEach(() => ctx.cleanup());

    test('1. backup produces a consistent, verified snapshot', () => {
        seed(ctx);
        const svc = new SqliteBackupService({ dbPath: ctx.dbPath, backupDir: path.join(ctx.dir, 'backups'), retention: 5 });
        const backup = svc.createBackup({ label: 'unit' });

        assert.ok(fs.existsSync(backup.path));
        assert.strictEqual(backup.ok, true);
        assert.strictEqual(backup.integrity, 'ok');
        assert.strictEqual(backup.migrationVersion, 16);
        assert.strictEqual(backup.foreignKeyViolations, 0);
        assert.deepStrictEqual(backup.tables.sort(), CORE_TABLES.slice().sort());
        assert.ok(!backup.path.includes('node_modules'));

        // Snapshot really contains the committed rows.
        const snap = new Database(backup.path, { readonly: true });
        try {
            assert.strictEqual(snap.prepare('SELECT COUNT(*) c FROM tasks').get().c, 1);
            assert.strictEqual(snap.prepare('SELECT version FROM agent_checkpoints WHERE checkpoint_id = ?').get('checkpoint_backup01').version, 2);
        } finally {
            snap.close();
        }
    });

    test('2. restore into another database preserves rows, CAS versions and schema', () => {
        const seeded = seed(ctx);
        const backupDir = path.join(ctx.dir, 'backups');
        const source = new SqliteBackupService({ dbPath: ctx.dbPath, backupDir, retention: 5 });
        const backup = source.createBackup({ label: 'restore-src' });

        const targetPath = path.join(ctx.dir, 'restored.db');
        const target = new SqliteBackupService({ dbPath: targetPath, backupDir, retention: 5 });
        const result = target.restoreBackup(backup.path);

        assert.strictEqual(result.restored, true);
        assert.strictEqual(result.verification.integrity, 'ok');
        assert.strictEqual(result.verification.foreignKeyViolations, 0);
        assert.strictEqual(result.verification.migrationVersion, 16);

        const restored = new Database(targetPath);
        try {
            restored.pragma('foreign_keys = ON');
            assert.strictEqual(restored.prepare('SELECT COUNT(*) c FROM projects').get().c, 1);
            assert.strictEqual(restored.prepare('SELECT COUNT(*) c FROM workspaces').get().c, 1);
            assert.strictEqual(restored.prepare('SELECT COUNT(*) c FROM tasks').get().c, 1);
            assert.strictEqual(restored.prepare('SELECT COUNT(*) c FROM task_runs').get().c, 1);
            assert.strictEqual(restored.prepare('SELECT COUNT(*) c FROM sessions').get().c, 1);
            assert.strictEqual(restored.prepare('SELECT COUNT(*) c FROM task_run_sessions').get().c, 1);
            assert.strictEqual(restored.prepare('SELECT COUNT(*) c FROM agent_checkpoints').get().c, 1);
            assert.strictEqual(
                restored.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c,
                ctx.db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c,
                'outbox rows survive the restore unchanged'
            );
            assert.deepStrictEqual(restored.pragma('foreign_key_check'), []);
            assert.strictEqual(restored.prepare('SELECT task_id FROM task_runs').get().task_id, seeded.task.taskId);
            assert.strictEqual(restored.prepare('SELECT owner_id FROM tasks').get().owner_id, OWNER);
            assert.strictEqual(restored.prepare('SELECT version FROM agent_checkpoints').get().version, 2);

            // Restored DB must be writable.
            restored.prepare(`INSERT INTO projects (project_id, name) VALUES ('proj_after_restore', 'After')`).run();
            assert.strictEqual(restored.prepare(`SELECT COUNT(*) c FROM projects WHERE project_id = 'proj_after_restore'`).get().c, 1);
        } finally {
            restored.close();
        }
    });

    test('3. a failed restore never damages the current database', () => {
        seed(ctx);
        const backupDir = path.join(ctx.dir, 'backups');
        const svc = new SqliteBackupService({ dbPath: ctx.dbPath, backupDir, retention: 5 });

        assert.throws(
            () => svc.restoreBackup(path.join(ctx.dir, 'nope.db')),
            (err) => isDomainError(err) && err.code === CODES.NOT_FOUND
        );
        const corrupt = path.join(ctx.dir, 'corrupt.db');
        fs.writeFileSync(corrupt, 'this is not a sqlite database');
        assert.throws(() => svc.restoreBackup(corrupt));
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 1);
    });

    test('4. retention keeps only the newest N backups and never deletes foreign files', () => {
        seed(ctx);
        const backupDir = path.join(ctx.dir, 'backups');
        fs.mkdirSync(backupDir, { recursive: true });
        const svc = new SqliteBackupService({ dbPath: ctx.dbPath, backupDir, retention: 2 });

        const keep = path.join(backupDir, 'user-notes.txt');
        fs.writeFileSync(keep, 'do not delete');

        const a = svc.createBackup({ label: 'a' });
        const b = svc.createBackup({ label: 'b' });
        const c = svc.createBackup({ label: 'c' });

        const remaining = svc.listBackups().map(x => x.name);
        assert.strictEqual(remaining.length, 2);
        assert.ok(!remaining.includes(a.name), 'oldest backup is pruned');
        assert.ok(remaining.includes(b.name) && remaining.includes(c.name));
        assert.ok(fs.existsSync(keep), 'files not managed by the service are untouched');
    });

    test('5. verification rejects a file that is missing core tables', () => {
        const bare = path.join(ctx.dir, 'bare.db');
        const db = new Database(bare);
        db.prepare('CREATE TABLE something (id INTEGER)').run();
        db.close();
        const svc = new SqliteBackupService({ dbPath: ctx.dbPath, backupDir: path.join(ctx.dir, 'backups') });
        assert.throws(() => svc.verifyDatabaseFile(bare), (err) => isDomainError(err) && /core tables/.test(err.message));
    });
});
