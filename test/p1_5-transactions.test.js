// P1.5-C: transactions, outbox atomicity and error governance.
const test = require('node:test');
const assert = require('node:assert');
const { makeTempDb } = require('./helpers/p15TestDb');
const { withUnitOfWork, appendEventAndOutbox, outboxKey } = require('../src/db/sqliteUnitOfWork');
const {
    SqliteTaskStore,
    SqliteCheckpointStore,
    SqliteWorkspaceStore
} = require('../src/services/sqliteStorageAdapters');
const { ProjectRepository, SyncOutboxRepository, TaskRepository } = require('../src/db/sqliteRepositories');
const {
    CODES, DomainError, isDomainError, toHttpStatus, asPersistenceError, conflictError, persistenceError
} = require('../src/services/domainErrors');

const OWNER = 'owner_p15_tx';

function taskInput(hex) {
    return {
        taskId: `task_${hex.repeat(24).slice(0, 24)}`,
        ownerId: OWNER,
        title: 'TX task',
        goal: 'atomic',
        conversationId: 'conversation-tx'
    };
}

test.describe('P1.5 transaction boundary & outbox', () => {
    let ctx;
    test.beforeEach(() => { ctx = makeTempDb('tx'); });
    test.afterEach(() => ctx.cleanup());

    test('1. task + event + outbox commit atomically', async () => {
        const store = new SqliteTaskStore(ctx.db);
        const created = await store.create(taskInput('a'));
        assert.ok(created);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_events').get().c, 1);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c, 1);
    });

    test('2. a failure inside the unit of work rolls everything back', () => {
        assert.throws(() => withUnitOfWork((repos) => {
            const project = repos.projects.create({ name: 'Rollback' });
            repos.tasks.createRich({
                taskId: `task_${'b'.repeat(24)}`,
                projectId: project.projectId,
                ownerId: OWNER,
                title: 'ghost',
                goal: 'ghost'
            });
            appendEventAndOutbox(repos, { taskId: `task_${'b'.repeat(24)}`, eventType: 'task_created', operation: 'INSERT' });
            throw new Error('boom');
        }, { db: ctx.db }));

        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM projects').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_events').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c, 0);
    });

    test('3. outbox idempotency keys prevent duplicate events', () => {
        const outbox = new SyncOutboxRepository(ctx.db);
        const key = outboxKey({
            entityType: 'task', entityId: 'task_x', operation: 'UPDATE', eventType: 'task_completed', ordinal: 1, payload: { to: 'completed' }
        });
        const first = outbox.enqueue({ entityType: 'task', entityId: 'task_x', operation: 'UPDATE', payload: { to: 'completed' }, idempotencyKey: key });
        const second = outbox.enqueue({ entityType: 'task', entityId: 'task_x', operation: 'UPDATE', payload: { to: 'completed' }, idempotencyKey: key });
        assert.strictEqual(first.duplicate, false);
        assert.strictEqual(second.duplicate, true);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c, 1);
        assert.strictEqual(outbox.countByStatus('pending'), 1);
    });

    test('4. a CAS conflict writes no event and no outbox row', async () => {
        const store = new SqliteTaskStore(ctx.db);
        const created = await store.create(taskInput('c'));
        const before = ctx.db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c;
        const eventsBefore = ctx.db.prepare('SELECT COUNT(*) c FROM task_events').get().c;

        const stale = await store.update(created.taskId, OWNER, 'running', { status: 'completed' });
        assert.strictEqual(stale, null, 'stale expected-status update must fail');
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c, before);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM task_events').get().c, eventsBefore);
        const row = new TaskRepository(ctx.db).getById(created.taskId);
        assert.strictEqual(row.status, 'pending');
    });

    test('5. checkpoint create writes its own outbox record atomically', async () => {
        const project = new ProjectRepository(ctx.db).create({ name: 'CP TX' });
        const store = new SqliteCheckpointStore(ctx.db);
        await store.create({
            checkpointId: 'checkpoint_tx0001',
            ownerId: OWNER,
            taskId: null,
            workspaceId: null,
            status: 'running',
            state: { step: 1 }
        });
        const row = ctx.db.prepare(`SELECT * FROM sync_outbox WHERE entity_type = 'checkpoint' AND entity_id = 'checkpoint_tx0001'`).get();
        assert.ok(row, 'checkpoint outbox row must exist');
        assert.strictEqual(JSON.parse(row.payload_json).eventType, 'checkpoint_created');
        void project;
    });

    test('6. workspace create writes an outbox record in the same transaction', async () => {
        const project = new ProjectRepository(ctx.db).create({ name: 'WS TX' });
        const store = new SqliteWorkspaceStore(ctx.db);
        await store.create({ workspaceId: 'ws_tx0000000000001', owner: OWNER, rootPath: 'C:/tmp/tx', projectId: project.projectId });
        assert.strictEqual(ctx.db.prepare(`SELECT COUNT(*) c FROM sync_outbox WHERE entity_type = 'workspace'`).get().c, 1);
    });

    test('7. a failed foreign key never leaves a partial task', async () => {
        const store = new SqliteTaskStore(ctx.db);
        await assert.rejects(() => store.create({
            taskId: `task_${'d'.repeat(24)}`, ownerId: OWNER, title: 'FK', goal: 'fk', conversationId: 'conversation-tx',
            workspaceId: 'ws_missing_for_fk'
        }));
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM tasks').get().c, 0);
        assert.strictEqual(ctx.db.prepare('SELECT COUNT(*) c FROM sync_outbox').get().c, 0);
    });
});

test.describe('P1.5 domain errors', () => {
    test('8. domain errors map to HTTP status without leaking SQL', () => {
        assert.strictEqual(toHttpStatus(new DomainError(CODES.NOT_FOUND, 'nope')), 404);
        assert.strictEqual(toHttpStatus(conflictError('conflict')), 409);
        assert.strictEqual(toHttpStatus(persistenceError('db down')), 500);
        assert.strictEqual(toHttpStatus(new Error('plain')), 500);

        const sqlErr = Object.assign(new Error('SQLITE_CONSTRAINT: INSERT INTO tasks ...'), { code: 'SQLITE_CONSTRAINT' });
        const wrapped = asPersistenceError(sqlErr, 'task create');
        assert.strictEqual(wrapped.code, CODES.PERSISTENCE);
        assert.ok(!wrapped.message.includes('INSERT INTO'), 'client message must not contain SQL');
        assert.ok(!wrapped.message.includes('SQLITE_CONSTRAINT'), 'client message must not expose driver codes');
        assert.ok(wrapped.cause, 'cause is preserved for observability');
    });

    test('9. domain errors survive normalization unchanged', () => {
        const original = conflictError('already running');
        assert.strictEqual(asPersistenceError(original), original);
        assert.ok(isDomainError(original));
        assert.ok(isDomainError(Object.assign(new Error('legacy'), { status: 400, code: 'TASK_INVALID' })));
    });
});
