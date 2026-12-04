// P1.5-B: the orchestrator must persist through repositories, never through the
// old shadow SQL path, and must never swallow a persistence failure.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const path = require('path');
const { makeTempDb } = require('./helpers/p15TestDb');
const { setCustomDbPathForTests, getSqliteDb, closeSqliteDb } = require('../src/db/sqliteDb');
const { runMigrations } = require('../src/db/sqliteMigrator');
const { repositoriesFor } = require('../src/db/sqliteUnitOfWork');
const orchestrator = require('../src/services/agentOrchestrator');

const OWNER = 'owner_p15_orch';

function okRuntime(name) {
    return {
        execute: async () => ({ result: `${name}-ok`, mcpTools: [] }),
        executeStream: async ({ onEvent } = {}) => {
            if (typeof onEvent === 'function') onEvent({ type: 'progress', step: 1 });
            return { result: `${name}-stream-ok`, mcpTools: [] };
        },
        abort: () => {},
        health: () => ({ ok: true })
    };
}

test.describe('P1.5 orchestrator persistence', () => {
    let ctx;
    let dbPath;

    test.beforeEach(() => {
        orchestrator._clearForTests();
        orchestrator.setSqliteSyncForTests(true);
        ctx = makeTempDb('orch');
        dbPath = path.join(ctx.dir, 'orchestrator.db');
        setCustomDbPathForTests(dbPath);
        runMigrations(getSqliteDb());
        orchestrator.registerRuntime('fake15', okRuntime('fake15'));
    });

    test.afterEach(() => {
        orchestrator._clearForTests();
        orchestrator.unregisterRuntime('fake15');
        orchestrator.unregisterRuntime('boom15');
        ctx.cleanup();
    });

    test('1. createTask writes a real Task row, event and outbox record', () => {
        const task = orchestrator.createTask({ prompt: 'persist me', sessionId: 'sess-orch', owner: OWNER, runtime: 'fake15' });
        const repos = repositoriesFor(getSqliteDb());
        const row = repos.tasks.getById(task.id);
        assert.ok(row, 'task must exist in SQLite');
        assert.strictEqual(row.ownerId, OWNER);
        assert.notStrictEqual(row.projectId, 'proj_default');
        assert.strictEqual(row.workspaceId, null, 'no fake workspace may be fabricated for an unknown session');
        assert.strictEqual(repos.events.countByTaskAndType(task.id, 'task_created'), 1);
        assert.strictEqual(getSqliteDb().prepare(`SELECT COUNT(*) c FROM sync_outbox WHERE entity_id = ?`).get(task.id).c, 1);
    });

    test('2. runTask records a TaskRun, a Session and completion events', async () => {
        const task = orchestrator.createTask({ prompt: 'run me', sessionId: 'sess-run', owner: OWNER, runtime: 'fake15' });
        const result = await orchestrator.runTask(task.id);
        assert.strictEqual(result.result, 'fake15-ok');

        const repos = repositoriesFor(getSqliteDb());
        const runs = repos.runs.listByTask(task.id);
        assert.strictEqual(runs.length, 1);
        assert.strictEqual(runs[0].status, 'completed');
        assert.strictEqual(runs[0].attemptNumber, 1);
        assert.ok(runs[0].workerId.startsWith('runtime:'));

        const sessions = repos.sessions.getSessionsForRun(runs[0].runId);
        assert.strictEqual(sessions.length, 1);

        const events = repos.events.listByTask(task.id).map(e => e.eventType);
        assert.ok(events.includes('task_run_started'));
        assert.ok(events.includes('task_run_finished'));
        assert.ok(events.includes('task_completed'));
        assert.strictEqual(repos.tasks.getById(task.id).status, 'completed');
    });

    test('3. a failed runtime marks both TaskRun and Task as failed', async () => {
        orchestrator.registerRuntime('boom15', {
            execute: async () => { throw Object.assign(new Error('runtime exploded'), { code: 'RUNTIME_ERROR' }); },
            executeStream: async () => { throw new Error('stream exploded'); },
            abort: () => {},
            health: () => ({ ok: true })
        });
        const task = orchestrator.createTask({ prompt: 'fail', sessionId: 'sess-fail', owner: OWNER, runtime: 'boom15' });
        await assert.rejects(() => orchestrator.runTask(task.id), /runtime exploded/);

        const repos = repositoriesFor(getSqliteDb());
        const run = repos.runs.listByTask(task.id)[0];
        assert.strictEqual(run.status, 'failed');
        assert.ok(run.failureReason && run.failureReason.includes('runtime exploded'));
        assert.strictEqual(repos.tasks.getById(task.id).status, 'failed');
    });

    test('4. getTask reloads a task from SQLite after the process-local map is lost', async () => {
        const task = orchestrator.createTask({ prompt: 'durable', sessionId: 'sess-dur', owner: OWNER, runtime: 'fake15' });
        await orchestrator.runTask(task.id);
        orchestrator._clearForTests();

        const reloaded = orchestrator.getTask(task.id);
        assert.ok(reloaded, 'task must be recoverable from SQLite');
        assert.strictEqual(reloaded.id, task.id);
        assert.strictEqual(reloaded.status, 'completed');
        assert.strictEqual(reloaded.owner, OWNER);
        assert.strictEqual(reloaded.sessionId, 'sess-dur');
    });

    test('5. streamTask also persists its attempt and events', async () => {
        const task = orchestrator.createTask({ prompt: 'stream', sessionId: 'sess-stream', owner: OWNER, runtime: 'fake15' });
        const seen = [];
        const result = await orchestrator.streamTask(task.id, { onEvent: (e) => seen.push(e) });
        assert.strictEqual(result.result, 'fake15-stream-ok');
        assert.strictEqual(seen.length, 1);
        const repos = repositoriesFor(getSqliteDb());
        assert.strictEqual(repos.runs.listByTask(task.id)[0].status, 'completed');
    });

    test('6. a broken database surfaces instead of being swallowed', () => {
        // Point the local DB at a directory: opening it cannot succeed.
        setCustomDbPathForTests(ctx.dir);
        closeSqliteDb();
        assert.throws(
            () => orchestrator.createTask({ prompt: 'must fail', sessionId: 'sess-broken', owner: OWNER, runtime: 'fake15' }),
            (err) => Boolean(err && err.code),
            'createTask must throw, never return an unpersisted task'
        );
        // Restore a healthy database and prove nothing was left behind.
        setCustomDbPathForTests(dbPath);
        runMigrations(getSqliteDb());
        orchestrator._clearForTests();
        const repos = repositoriesFor(getSqliteDb());
        assert.strictEqual(getSqliteDb().prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
        assert.strictEqual(repos.events.listByTask('sess-broken').length, 0);
        assert.ok(fs.existsSync(dbPath));
    });
});
