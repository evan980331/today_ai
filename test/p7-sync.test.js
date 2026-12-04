// P7 Neon Sync / Backup / Recovery.
//
// Every test uses an isolated temp SQLite database and the MockNeonProvider.
// No real Neon credential is read, logged or used.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const express = require('express');
const { makeTempDb } = require('./helpers/p15TestDb');
const { repositoriesFor } = require('../src/db/sqliteUnitOfWork');
const { openDatabase } = require('../src/db/sqliteDb');
const { runMigrations } = require('../src/db/sqliteMigrator');
const { SyncService, backoffMs } = require('../src/services/sync/syncService');
const { MockNeonProvider } = require('../src/services/sync/mockNeonProvider');
const { BackupManager } = require('../src/services/p7/backupManager');
const { createSyncRouter } = require('../src/routes/sync');
const { CORE_TABLES } = require('../src/services/sqliteBackupService');

const OWNER = 'owner_p7_sync';
const PROJECT = 'proj_p7_sync0000001';
const WS = 'ws_p7sync00000001';

function seedTask(ctx, taskId = `task_${'a'.repeat(24)}`) {
    const repos = repositoriesFor(ctx.db);
    const project = repos.projects.ensure({ projectId: PROJECT, name: 'P7 project' });
    const ws = repos.workspaces.ensure({
        workspaceId: WS, projectId: project.projectId, name: 'p7 ws', rootPath: ctx.dir,
        ownerId: OWNER, sessionId: 'sess-p7'
    });
    const task = repos.tasks.createRich({
        taskId, projectId: project.projectId, workspaceId: ws.workspaceId,
        ownerId: OWNER, title: 'P7 task', goal: 'sync me'
    });
    return { repos, project, ws, task };
}

function enqueue(repos, entityId, payload = { step: 1 }, extra = {}) {
    return repos.outbox.enqueue({
        entityType: 'task',
        entityId,
        operation: 'UPDATE',
        payload,
        idempotencyKey: `task:${entityId}:UPDATE:${payload.step || 1}`,
        ...extra
    });
}

function service(ctx, provider, options = {}) {
    return new SyncService({ db: ctx.db, provider, logger: { log() {}, warn() {}, error() {} }, ...options });
}

test.describe('P7.1 SQLite outbox', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p7-outbox'); });
    test.afterEach(() => ctx.cleanup());

    test('1. enqueue is idempotent, assigns a monotonic version and statuses', () => {
        const { repos, task } = seedTask(ctx);
        const first = enqueue(repos, task.taskId);
        const second = enqueue(repos, task.taskId);
        assert.strictEqual(first.duplicate, false);
        assert.strictEqual(second.duplicate, true);
        assert.strictEqual(second.record.outboxId, first.outboxId);
        assert.strictEqual(repos.outbox.counts().pending, 1);

        const stored = repos.outbox.getById(first.outboxId);
        assert.strictEqual(stored.status, 'pending');
        assert.strictEqual(stored.entityVersion, first.outboxId);
        assert.strictEqual(stored.entityType, 'task');
        assert.strictEqual(stored.entityId, task.taskId);

        const secondEvent = enqueue(repos, task.taskId, { step: 2 });
        assert.ok(secondEvent.outboxId > first.outboxId);
        assert.strictEqual(repos.outbox.counts().pending, 2);
        assert.strictEqual(repos.outbox.listByEntity('task', task.taskId).length, 2);
    });

    test('2. claim moves a batch to processing; a second worker cannot double-claim', () => {
        const { repos, task } = seedTask(ctx);
        enqueue(repos, task.taskId, { step: 1 });
        enqueue(repos, task.taskId, { step: 2 });

        const claimed = repos.outbox.claimBatch({ workerId: 'worker_a', limit: 10 });
        assert.strictEqual(claimed.length, 2);
        assert.ok(claimed.every((row) => row.status === 'processing'));
        assert.strictEqual(repos.outbox.countByStatus('processing'), 2);

        const second = repos.outbox.claimBatch({ workerId: 'worker_b', limit: 10 });
        assert.deepStrictEqual(second, [], 'processing rows are not claimable');
        assert.strictEqual(repos.outbox.countByStatus('pending'), 0);
    });

    test('3. expired processing leases recover to pending and can be reclaimed', () => {
        const { repos, task } = seedTask(ctx);
        enqueue(repos, task.taskId);
        const now = Date.now();
        const claimed = repos.outbox.claimBatch({ workerId: 'crashed_worker', leaseMs: 1000, now });
        assert.strictEqual(claimed.length, 1);

        const released = repos.outbox.releaseExpiredLeases({ leaseMs: 1000, now: now + 2000 });
        assert.strictEqual(released, 1);
        assert.strictEqual(repos.outbox.getById(claimed[0].outboxId).status, 'pending');

        const reclaimed = repos.outbox.claimBatch({ workerId: 'new_worker', leaseMs: 1000, now: now + 2001 });
        assert.strictEqual(reclaimed.length, 1);
    });

    test('4. retry backoff suppresses early claims and terminal failure can be requeued', () => {
        const { repos, task } = seedTask(ctx);
        const event = enqueue(repos, task.taskId);
        const now = Date.now();
        repos.outbox.claimBatch({ workerId: 'w1', leaseMs: 60000, now });
        const nextAttemptAt = new Date(now + 5000).toISOString();
        assert.strictEqual(repos.outbox.markRetry(event.outboxId, { errorMessage: 'temporary', nextAttemptAt }), true);

        const pending = repos.outbox.getById(event.outboxId);
        assert.strictEqual(pending.status, 'pending');
        assert.strictEqual(pending.retryCount, 1);
        assert.strictEqual(pending.nextAttemptAt, nextAttemptAt);

        assert.deepStrictEqual(
            repos.outbox.claimBatch({ workerId: 'w2', limit: 5, now: now + 1000 }),
            [],
            'an event with a future next_attempt_at is not claimable'
        );
        assert.strictEqual(repos.outbox.claimBatch({ workerId: 'w2', limit: 5, now: now + 5001 }).length, 1);

        repos.outbox.markFailed(event.outboxId, 'permanent');
        assert.strictEqual(repos.outbox.getById(event.outboxId).status, 'failed');
        assert.strictEqual(repos.outbox.requeueFailed(10), 1);
        assert.strictEqual(repos.outbox.getById(event.outboxId).status, 'pending');
        assert.strictEqual(repos.outbox.getById(event.outboxId).retryCount, 0);
        assert.strictEqual(backoffMs(1, 1000, 60000), 1000);
        assert.strictEqual(backoffMs(10, 1000, 60000), 60000);
    });
});

test.describe('P7.2 Neon sync engine', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('p7-sync'); });
    test.afterEach(() => ctx.cleanup());

    test('5. a clean batch is synced, cursor recorded, and a repeat is a no-op', async () => {
        const { repos, task } = seedTask(ctx);
        enqueue(repos, task.taskId, { step: 1 });
        enqueue(repos, task.taskId, { step: 2 });
        const provider = new MockNeonProvider();
        const sync = service(ctx, provider);

        const result = await sync.syncOnce();
        assert.strictEqual(result.ok, true);
        assert.strictEqual(result.claimed, 2);
        assert.strictEqual(result.synced, 2);
        assert.strictEqual(result.failed, 0);
        assert.strictEqual(result.status, 'completed');
        assert.strictEqual(provider.entityCount(), 1);
        assert.strictEqual(provider.eventCount(), 2);
        assert.strictEqual(repos.outbox.countByStatus('synced'), 2);

        const status = sync.status();
        assert.ok(status.lastSuccessAt);
        assert.strictEqual(status.cursor, '2');
        assert.strictEqual(status.outbox.pending, 0);
        assert.strictEqual(status.lastRun.status, 'completed');

        const repeat = await sync.syncOnce();
        assert.strictEqual(repeat.claimed, 0);
        assert.strictEqual(repeat.status, 'skipped');
        assert.strictEqual(provider.eventCount(), 2);
    });

    test('6. a provider outage never breaks SQLite and sync recovers later', async () => {
        const { repos, task } = seedTask(ctx);
        enqueue(repos, task.taskId);
        const provider = new MockNeonProvider({ failureMode: 'all' });
        let now = Date.now();
        const sync = service(ctx, provider, { clock: () => now });

        const failed = await sync.syncOnce();
        assert.strictEqual(failed.ok, false);
        assert.strictEqual(failed.status, 'failed');
        assert.strictEqual(failed.synced, 0);

        // Local write still works while sync is down.
        const localTask = repos.tasks.createRich({
            taskId: `task_${'b'.repeat(24)}`, projectId: PROJECT,
            workspaceId: WS, ownerId: OWNER, title: 'offline', goal: 'still local'
        });
        assert.ok(localTask.taskId);

        const pending = repos.outbox.listByStatus('pending');
        assert.strictEqual(pending.length, 1);
        assert.strictEqual(pending[0].retryCount, 1);
        assert.ok(pending[0].nextAttemptAt);
        const status = sync.status();
        assert.match(status.lastError, /mock neon unavailable/);

        provider.failureMode = 'none';
        now += 60000;
        const recovered = await sync.syncOnce();
        assert.strictEqual(recovered.ok, true);
        assert.strictEqual(recovered.synced, 1);
        assert.strictEqual(repos.outbox.getById(pending[0].outboxId).status, 'synced');
        assert.strictEqual(sync.status().openConflicts, 0);
    });

    test('7. partial failure only retries the failed event', async () => {
        const { repos, task } = seedTask(ctx);
        const first = enqueue(repos, task.taskId, { step: 1 });
        const second = enqueue(repos, task.taskId, { step: 2 });
        const third = enqueue(repos, task.taskId, { step: 3 });
        const provider = new MockNeonProvider({ failureMode: 'partial', failOutboxIds: [second.outboxId] });
        let now = Date.now();
        const sync = service(ctx, provider, { clock: () => now });

        const result = await sync.syncOnce();
        assert.strictEqual(result.status, 'partial');
        assert.strictEqual(result.synced, 2);
        assert.strictEqual(result.failed, 1);
        assert.strictEqual(repos.outbox.getById(first.outboxId).status, 'synced');
        assert.strictEqual(repos.outbox.getById(third.outboxId).status, 'synced');
        assert.strictEqual(repos.outbox.getById(second.outboxId).status, 'pending');
        assert.strictEqual(repos.outbox.getById(second.outboxId).retryCount, 1);

        provider.failureMode = 'none';
        now += 60000;
        const retried = await sync.syncOnce();
        assert.strictEqual(retried.synced, 1);
        assert.strictEqual(repos.outbox.countByStatus('synced'), 3);
    });

    test('8. a replay after a crash is de-duplicated by idempotency key', async () => {
        const { repos, task } = seedTask(ctx);
        const event = enqueue(repos, task.taskId);
        const provider = new MockNeonProvider();
        const sync = service(ctx, provider);
        await sync.syncOnce();
        assert.strictEqual(provider.eventCount(), 1);

        // Simulate: provider applied the event, but the process died before the
        // local `synced` update committed. The row is replayed.
        ctx.db.prepare("UPDATE sync_outbox SET status = 'pending' WHERE outbox_id = ?").run(event.outboxId);
        const replay = await sync.syncOnce();
        assert.strictEqual(replay.duplicates, 1);
        assert.strictEqual(replay.synced, 0);
        assert.strictEqual(provider.eventCount(), 1, 'provider stores the event once');
        assert.strictEqual(provider.entityCount(), 1);
        assert.strictEqual(repos.outbox.getById(event.outboxId).status, 'synced');
    });

    test('9. a conflict is recorded, local state is untouched, and local_wins force-republishes', async () => {
        const { repos, task } = seedTask(ctx);
        const event = enqueue(repos, task.taskId, { step: 7 });
        const provider = new MockNeonProvider({ conflictEntityIds: [task.taskId] });
        const sync = service(ctx, provider, { clock: () => Date.now() });

        const result = await sync.syncOnce();
        assert.strictEqual(result.conflicts, 1);
        assert.strictEqual(repos.outbox.getById(event.outboxId).status, 'failed');

        const conflicts = sync.listConflicts();
        assert.strictEqual(conflicts.length, 1);
        assert.strictEqual(conflicts[0].reason, 'remote_version_newer');
        assert.strictEqual(conflicts[0].localPayload.step, 7);
        assert.strictEqual(repos.tasks.getById(task.taskId).goal, 'sync me', 'local task is authoritative');

        const resolved = sync.resolveConflict(conflicts[0].conflictId, { resolution: 'local_wins' });
        assert.strictEqual(resolved.status, 'resolved');
        assert.strictEqual(resolved.resolution, 'local_wins');
        const queued = repos.outbox.getById(event.outboxId);
        assert.strictEqual(queued.status, 'pending');
        assert.strictEqual(queued.payload._force, true);
        assert.strictEqual(queued.retryCount, 0);

        const republished = await sync.syncOnce();
        assert.strictEqual(republished.synced, 1);
        assert.strictEqual(provider.entityCount(), 1);
        assert.strictEqual(sync.listConflicts().length, 0);
    });

    test('10. retries stop at the configured maximum and can be manually requeued', async () => {
        const { repos, task } = seedTask(ctx);
        const event = enqueue(repos, task.taskId);
        const provider = new MockNeonProvider({ failureMode: 'all' });
        let now = Date.now();
        const sync = service(ctx, provider, { maxAttempts: 2, clock: () => now });

        await sync.syncOnce();
        assert.strictEqual(repos.outbox.getById(event.outboxId).retryCount, 1);
        now += 60000;
        await sync.syncOnce();
        const terminal = repos.outbox.getById(event.outboxId);
        assert.strictEqual(terminal.status, 'failed');
        assert.match(terminal.lastError, /mock neon unavailable/);
        assert.strictEqual(sync.status().lastRun.status, 'failed');

        provider.failureMode = 'none';
        assert.strictEqual(sync.retryFailed(10), 1);
        now += 60000;
        const after = await sync.syncOnce();
        assert.strictEqual(after.synced, 1);
        assert.strictEqual(repos.outbox.getById(event.outboxId).status, 'synced');
    });
});

test.describe('P7.3 / P7.4 backup and recovery', () => {
    let ctx;
    let backups;
    test.beforeEach(() => {
        ctx = makeTempDb('p7-backup');
        backups = new BackupManager({
            db: ctx.db, dbPath: ctx.dbPath,
            backupDir: path.join(ctx.dir, 'backups'), retention: 5
        });
    });
    test.afterEach(() => {
        if (backups) backups.close();
        ctx.cleanup();
    });

    function seedKnowledge() {
        ctx.db.prepare(`
            INSERT INTO knowledge_sources
                (source_id, owner_id, kind, name, origin_type, status, raw_text, byte_size)
            VALUES (?, ?, 'note', 'P7 runbook', 'note', 'ready', 'backup includes knowledge', 25)
        `).run(`kbs_${'c'.repeat(24)}`, OWNER);
    }

    test('11. backup records integrity, latest migration and Knowledge row counts', () => {
        const { task } = seedTask(ctx);
        seedKnowledge();
        const out = backups.create({ trigger: 'manual', label: 'unit' });

        assert.strictEqual(out.ok, true);
        assert.strictEqual(out.integrity, 'ok');
        assert.strictEqual(out.migrationVersion, 14);
        assert.strictEqual(out.record.status, 'ready');
        assert.strictEqual(out.tableCounts.knowledge_sources, 1);
        assert.strictEqual(out.tableCounts.tasks, 1);
        assert.deepStrictEqual(out.tables.sort(), CORE_TABLES.slice().sort());
        assert.ok(fs.existsSync(out.path));

        const list = backups.list();
        assert.strictEqual(list.length, 1);
        assert.strictEqual(list[0].name, out.name);
        assert.strictEqual(list[0].record.integrity, 'ok');
        assert.strictEqual(backups.summary().latest.name, out.name);

        const verified = backups.verify(out.name);
        assert.strictEqual(verified.ok, true);
        assert.strictEqual(verified.foreignKeyViolations, 0);
        assert.strictEqual(verified.tableCounts.knowledge_sources, 1);
        assert.ok(verified.record.verifiedAt);
        assert.ok(task.taskId);
    });

    test('12. retention keeps the newest N and marks pruned records', () => {
        seedTask(ctx);
        const limited = new BackupManager({
            db: ctx.db, dbPath: ctx.dbPath,
            backupDir: path.join(ctx.dir, 'backups'), retention: 2
        });
        limited.create({ label: 'a' });
        limited.create({ label: 'b' });
        const newest = limited.create({ label: 'c' });
        const list = limited.list();
        assert.strictEqual(list.length, 2);
        assert.ok(list.some((b) => b.name === newest.name));
        const pruned = ctx.db.prepare("SELECT COUNT(*) c FROM backup_records WHERE status = 'pruned'").get().c;
        assert.strictEqual(pruned, 1);
        assert.strictEqual(limited.summary().count, 2);
        limited.close();
    });

    test('13. restore verifies schema/FK/row counts and keeps Knowledge data', () => {
        const { task } = seedTask(ctx);
        seedKnowledge();
        const backup = backups.create({ label: 'restore-point' });

        // Divergence after the backup: a new local task must disappear on restore.
        const repos = repositoriesFor(ctx.db);
        repos.tasks.createRich({
            taskId: `task_${'d'.repeat(24)}`, projectId: PROJECT,
            workspaceId: WS, ownerId: OWNER, title: 'after backup', goal: 'gone'
        });
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 2);

        const restored = backups.restore(backup.name, { confirm: 'RESTORE' });
        assert.strictEqual(restored.restored, true);
        assert.strictEqual(restored.rowCountsMatch, true);
        assert.strictEqual(restored.verification.integrity, 'ok');
        assert.strictEqual(restored.verification.foreignKeyViolations, 0);
        assert.strictEqual(restored.verification.migrationVersion, 14);
        assert.ok(restored.preRestoreBackup, 'a safety snapshot is always taken');
        assert.strictEqual(restored.record.status, 'restored');

        const restoredDb = backups.db;
        assert.strictEqual(restoredDb.prepare('SELECT COUNT(*) c FROM tasks').get().c, 1);
        assert.strictEqual(restoredDb.prepare('SELECT goal FROM tasks WHERE task_id = ?').get(task.taskId).goal, 'sync me');
        assert.strictEqual(restoredDb.prepare('SELECT COUNT(*) c FROM knowledge_sources').get().c, 1);
        assert.deepStrictEqual(restoredDb.pragma('foreign_key_check'), []);
        assert.deepStrictEqual(restoredDb.pragma('integrity_check'), [{ integrity_check: 'ok' }]);
    });

    test('14. restore requires confirmation and unsafe names are rejected', () => {
        seedTask(ctx);
        const backup = backups.create({ label: 'guarded' });
        assert.throws(() => backups.restore(backup.name, { confirm: 'yes' }), /confirmation/);
        assert.throws(() => backups.restore('../outside.db', { confirm: 'RESTORE' }), /invalid backup name/);
        assert.throws(() => backups.verify('..\\outside.db'), /invalid backup name/);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 1, 'data untouched');
    });

    test('15. a failed backup is recorded with its error and automatic retry reports failure', async () => {
        seedTask(ctx);
        const broken = new BackupManager({
            db: ctx.db, dbPath: path.join(ctx.dir, 'missing.db'),
            backupDir: path.join(ctx.dir, 'backups')
        });
        assert.throws(() => broken.create({ trigger: 'automatic' }), /does not exist/);
        const failed = ctx.db.prepare("SELECT * FROM backup_records WHERE status = 'failed'").all();
        assert.strictEqual(failed.length, 1);
        assert.match(failed[0].error_summary, /does not exist/);
        assert.strictEqual(failed[0].trigger, 'automatic');
        assert.match(backups.summary().lastFailure.error, /does not exist/);

        const auto = await broken.createAutomatic({ retries: 1 });
        assert.strictEqual(auto.ok, false);
        assert.match(auto.error, /does not exist/);
        broken.close();
    });
});

test.describe('P7 API', () => {
    let ctx;
    let server;
    let base;
    let sync;
    let backups;
    let provider;

    test.before(async () => {
        ctx = makeTempDb('p7-api');
        seedTask(ctx);
        provider = new MockNeonProvider();
        sync = new SyncService({ db: ctx.db, provider, logger: { log() {}, warn() {}, error() {} } });
        backups = new BackupManager({ db: ctx.db, dbPath: ctx.dbPath, backupDir: path.join(ctx.dir, 'backups') });
        const app = express();
        app.use(express.json());
        app.use((req, res, next) => {
            if (!req.headers['x-test-user']) return res.status(401).json({ error: 'unauthorized' });
            req.user = { username: req.headers['x-test-user'] };
            next();
        });
        app.use(createSyncRouter({ syncService: sync, backupManager: backups }));
        server = http.createServer(app);
        await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
        base = `http://127.0.0.1:${server.address().port}`;
    });

    test.after(async () => {
        if (server) await new Promise((resolve) => server.close(resolve));
        if (backups) backups.close();
        ctx.cleanup();
    });

    const request = async (url, { method = 'GET', body = null, user = OWNER } = {}) => {
        const res = await fetch(`${base}${url}`, {
            method,
            headers: {
                'content-type': 'application/json',
                ...(user ? { 'x-test-user': user } : {})
            },
            body: body === null ? undefined : JSON.stringify(body)
        });
        const text = await res.text();
        return { status: res.status, data: text ? JSON.parse(text) : null };
    };

    test('16. status, sync run and backup lifecycle are owner-authenticated', async () => {
        const { repos, task } = seedTask(ctx, `task_${'e'.repeat(24)}`);
        enqueue(repos, task.taskId);

        assert.strictEqual((await request('/sync/status', { user: null })).status, 401);

        const status = await request('/sync/status');
        assert.strictEqual(status.status, 200);
        assert.strictEqual(status.data.provider.configured, true);
        assert.strictEqual(status.data.outbox.pending, 1);
        assert.strictEqual(status.data.backups.count, 0);
        assert.ok(!JSON.stringify(status.data).includes('DATABASE_URL'));

        const run = await request('/sync/run', { method: 'POST', body: {} });
        assert.strictEqual(run.status, 200);
        assert.strictEqual(run.data.synced, 1);

        const runs = await request('/sync/runs');
        assert.strictEqual(runs.status, 200);
        assert.ok(runs.data.runs.length >= 1);

        const created = await request('/sync/backups', { method: 'POST', body: {} });
        assert.strictEqual(created.status, 201);
        const name = created.data.backup.name;
        assert.strictEqual(created.data.backup.record.status, 'ready');

        const list = await request('/sync/backups');
        assert.strictEqual(list.status, 200);
        assert.ok(list.data.backups.some((b) => b.name === name));

        const verified = await request(`/sync/backups/${encodeURIComponent(name)}/verify`, { method: 'POST', body: {} });
        assert.strictEqual(verified.status, 200);
        assert.strictEqual(verified.data.verification.ok, true);

        const noConfirm = await request(`/sync/backups/${encodeURIComponent(name)}/restore`, { method: 'POST', body: {} });
        assert.strictEqual(noConfirm.status, 400);
        assert.strictEqual(noConfirm.data.code, 'RESTORE_CONFIRMATION_REQUIRED');

        const traversal = await request('/sync/backups/..%2Fescape.db/verify', { method: 'POST', body: {} });
        assert.ok([400, 404].includes(traversal.status));
    });

    test('17. conflict listing/resolution and failed retry are exposed over HTTP', async () => {
        const { repos, task } = seedTask(ctx, `task_${'f'.repeat(24)}`);
        provider.conflictEntityIds.add(task.taskId);
        enqueue(repos, task.taskId, { step: 99 });

        const run = await request('/sync/run', { method: 'POST', body: {} });
        assert.strictEqual(run.status, 200);
        assert.strictEqual(run.data.conflicts, 1);

        const conflicts = await request('/sync/conflicts');
        assert.strictEqual(conflicts.status, 200);
        const conflict = conflicts.data.conflicts.find((row) => row.entityId === task.taskId);
        assert.ok(conflict);

        const resolved = await request(`/sync/conflicts/${conflict.conflictId}/resolve`, {
            method: 'POST', body: { resolution: 'local_wins' }
        });
        assert.strictEqual(resolved.status, 200);
        assert.strictEqual(resolved.data.conflict.status, 'resolved');

        provider.conflictEntityIds.delete(task.taskId);
        const republished = await request('/sync/run', { method: 'POST', body: {} });
        assert.strictEqual(republished.data.synced, 1);

        const retry = await request('/sync/retry-failed', { method: 'POST', body: {} });
        assert.strictEqual(retry.status, 200);
        assert.strictEqual(typeof retry.data.requeued, 'number');
    });
});

test('P7 migration 012 preserves P1 outbox rows while adding processing status', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'todayai-p7-migrate-'));
    const oldDir = path.join(dir, 'old');
    fs.mkdirSync(oldDir);
    const migrationsDir = path.join(__dirname, '..', 'src', 'db', 'migrations');
    for (const file of fs.readdirSync(migrationsDir).filter((f) => /^0(0[1-9]|1[01])_/.test(f))) {
        fs.copyFileSync(path.join(migrationsDir, file), path.join(oldDir, file));
    }
    const db = openDatabase(path.join(dir, 'local.db'));
    try {
        runMigrations(db, oldDir);
        db.prepare(`INSERT INTO sync_outbox (entity_type, entity_id, operation, payload_json, idempotency_key)
                    VALUES ('task', 'task_old', 'UPDATE', '{"step":1}', 'legacy-key')`).run();
        const applied = runMigrations(db);
        assert.deepStrictEqual(applied.map((m) => m.version), [12, 13, 14]);
        const row = db.prepare("SELECT * FROM sync_outbox WHERE idempotency_key = 'legacy-key'").get();
        assert.ok(row, 'legacy outbox row survives the table rebuild');
        assert.strictEqual(row.entity_type, 'task');
        assert.strictEqual(row.status, 'pending');
        assert.strictEqual(row.entity_version, 0);
        assert.ok(db.prepare("SELECT sql FROM sqlite_master WHERE name = 'sync_outbox'").get().sql.includes("'processing'"));
        assert.deepStrictEqual(db.pragma('foreign_key_check'), []);
    } finally {
        db.close();
        fs.rmSync(dir, { recursive: true, force: true });
    }
});
